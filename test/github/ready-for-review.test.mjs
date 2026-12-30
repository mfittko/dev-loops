import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { initSizeBudgetFixtureRepo, makeGhMock, trustGhEntries, repeatedLinesContent, runIdFreeEnv, runNode as runNodeHelper, NO_APPROVAL_KEY_ENV } from "../_helpers.mjs";

// A stub evaluatePrSizeBudget that always passes — for tests exercising
// OTHER readyForReview() logic (board sync, etc.) via direct function calls,
// so they don't need a real git fixture just to clear the size-budget check.
function passingSizeBudget() {
  return { ok: true, outcome: "pass", wholeLogicLoc: 0, t1SliceLoc: 0, reasons: [] };
}

function passingAdrTripwire() {
  return { ok: true, outcome: "pass", satisfiedBy: null, triggers: [], adrFiles: [], waiver: { requested: false, valid: false, reason: null }, reasons: [] };
}

function passingCommentDiscipline() {
  return { ok: true, outcome: "pass", findings: [], reasons: [] };
}

import { COMMENT_DISCIPLINE_RECOVERY, PR_BODY_SPEC_RECOVERY, describeUnresolvedGateThreadReasons, fetchCiStatus, normalizeCheckBucket, parseReadyForReviewCliArgs, readyForReview } from "../../scripts/github/ready-for-review.mts";
import { formatCliError } from "../../scripts/_core-helpers.mts";
import { verifyPolicyChangeApproval as realVerifyPolicyChangeApproval } from "../../scripts/github/_policy-change-approval.mts";
import { renderGateReviewCommentBody } from "../../scripts/github/upsert-checkpoint-verdict.mts";

const scriptPath = path.resolve("scripts/github/ready-for-review.mts");
const GH_RUNNER = Symbol("ready-for-review-gh-runner");
const ghCallsByRoot = new Map();

const runNode = async (args = [], options = {}) => {
  const runner = options.env?.[GH_RUNNER];
  if (!runner) return runNodeHelper(scriptPath, args, options);
  try {
    const parsed = parseReadyForReviewCliArgs(args);
    const env = runIdFreeEnv(options.env);
    delete env[GH_RUNNER];
    const result = await readyForReview(parsed, {
      env,
      ghCommand: "gh",
      repoRoot: options.cwd ?? process.cwd(),
      runChild: runner,
      coordinationSnapshotRoot: options.coordinationSnapshotRoot,
    });
    return { code: 0, stdout: `${JSON.stringify(result)}\n`, stderr: "" };
  } catch (error) {
    const recovery = typeof error?.recovery === "string" ? `recovery: ${error.recovery}\n` : "";
    return { code: 1, stdout: "", stderr: `${error instanceof Error ? error.message : String(error)}\n${recovery}` };
  }
};

async function writeGhStub(tempDir, entries, options = {}) {
  const { runChild, calls } = makeGhMock(trustGhEntries(entries), options);
  ghCallsByRoot.set(tempDir, calls);
  return { env: { DEVLOOPS_RUN_ID: "", [GH_RUNNER]: runChild }, ghLogPath: tempDir };
}

async function readGhCalls(logPath) {
  return (ghCallsByRoot.get(logPath) ?? [])
    .filter(({ command }) => command === "gh")
    .map(({ args }) => args);
}
// #1585: fetchDraftGateEvidence now also fetches the authenticated login
// (api user) + review threads (graphql reviewThreads) to assert 0 unresolved
// gate-authored threads. listPrReviews (fail-open) runs between the
// issue-comments read and these calls, so a stub array that has NO explicit
// reviews entry needs an empty-reviews filler (gateCloseStubs); one that
// already stubs reviews appends only the login + threads (gateThreadLoginStubs).
function gateThreadLoginStubs({ login = "pi-local-run", threads = [] } = {}) {
  return [
    { assertArgs: ["api", "user"], stdout: `${JSON.stringify({ login })}\n` },
    {
      assertArgs: ["api", "graphql"],
      assertArgContains: ["reviewThreads"],
      stdout: `${JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: threads } } } } })}\n`,
    },
  ];
}
function gateCloseStubs(opts = {}) {
  return [{ stdout: "[]" }, ...gateThreadLoginStubs(opts)];
}

// A PR body compliant with the tracker-backed PR-description contract
// (issue #1863): Acceptance criteria + Definition of done checklists, an
// explicit Non-goals section, and a Closes #N reference. Used by fixtures
// below that set a real closingIssuesReferences number, so the new
// validateTrackerBackedPrBodySpec check (wired in ready-for-review.mjs)
// passes and these tests keep exercising board-sync/other behavior, not this
// new check.
const COMPLIANT_TRACKER_BODY = `Closes #55

## Objective
Ship the feature.

## In scope
- the feature

## Explicit non-goals
- unrelated cleanup

## Acceptance criteria
- [ ] the feature works

## Definition of done
- [ ] npm run verify is green
`;


// --- parseReadyForReviewCliArgs unit tests ---

test("parseReadyForReviewCliArgs parses valid repo and pr", () => {
  const result = parseReadyForReviewCliArgs(["--repo", "owner/repo", "--pr", "42"]);
  assert.equal(result.repo, "owner/repo");
  assert.equal(result.pr, 42);
});

test("parseReadyForReviewCliArgs rejects invalid input", () => {
  for (const [args, error] of [
    [[], /requires --repo and --pr/],
    [["--pr", "17"], /requires --repo and --pr/],
    [["--repo", "owner/repo"], /requires --repo and --pr/],
    [["--repo", "invalid", "--pr", "1"], /must match.*owner.*name/i],
    [["--repo", "owner/repo", "--pr", "abc"], /positive integer/],
    [["--repo", "owner/repo", "--pr", "0"], /positive integer/],
    [["--repo", "owner/repo", "--pr", "1", "--unknown"], /Unknown argument/],
  ]) assert.throws(() => parseReadyForReviewCliArgs(args), error);
  for (const flag of ["--help", "-h"]) assert.equal(parseReadyForReviewCliArgs([flag]).help, true);
});

// --- integration tests ---

test("--help prints usage to stdout", async () => {
  const result = await runNode(["--help"]);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /ready-for-review\.mjs/);
  assert.match(result.stdout, /gate-evidence/);
});

test("fails when PR is not in draft state", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-ready-not-draft-"));

  try {
    const { env, ghLogPath } = await writeGhStub(tempDir, [
      {
        stdout: JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                id: "PR_abc123",
                isDraft: false,
                headRefOid: "abc123def456",
                state: "OPEN",
                mergeStateStatus: "CLEAN",
              },
            },
          },
        }),
      },
    ]);

    const result = await runNode(
      ["--repo", "owner/repo", "--pr", "17"],
      { env },
    );

    assert.equal(result.code, 1);
    assert.match(result.stderr, /not in draft state/i);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("fails when draft_gate evidence is missing (fail-closed)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-ready-no-gate-"));

  try {
    const { env, ghLogPath } = await writeGhStub(tempDir, [
      {
        stdout: JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                id: "PR_abc123",
                isDraft: true,
                headRefOid: "abc123def456",
                state: "OPEN",
                mergeStateStatus: "CLEAN",
              },
            },
          },
        }),
      },
      { stdout: "[]" }, // no PR comments = no gate evidence
      { stdout: "[]" }, // the comments are read a second time on the fail-closed path
    ]);

    const result = await runNode(
      ["--repo", "owner/repo", "--pr", "17"],
      { env },
    );

    assert.equal(result.code, 1);
    assert.match(result.stderr, /no visible clean draft_gate/i);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("fails when CI is blocked", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-ready-ci-blocked-"));

  try {
    const { env, ghLogPath } = await writeGhStub(tempDir, [
      {
        stdout: JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                id: "PR_abc123",
                isDraft: true,
                headRefOid: "abc123def456",
                state: "OPEN",
                mergeStateStatus: "CLEAN",
              },
            },
          },
        }),
      },
      {
        stdout: JSON.stringify([
          { name: "test", state: "failure", bucket: "fail" },
        ]),
      },
    ]);

    const result = await runNode(
      ["--repo", "owner/repo", "--pr", "17"],
      { env },
    );

    assert.equal(result.code, 1);
    assert.match(result.stderr, /blocking CI/i);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("succeeds when draft gate evidence exists and CI is green", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-ready-success-"));

  try {
    const { headSha, baseBranch } = await initSizeBudgetFixtureRepo(tempDir);
    const { env, ghLogPath } = await writeGhStub(tempDir, [
      {
        stdout: JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                id: "PR_abc123",
                isDraft: true,
                headRefOid: headSha,
                baseRefName: baseBranch,
                state: "OPEN",
                mergeStateStatus: "CLEAN",
              },
            },
          },
        }),
      },
      {
        stdout: JSON.stringify([
          { name: "test", state: "success", bucket: "pass" },
        ]),
      },
      {
        stdout: JSON.stringify([
          {
            body: `Gate review: draft_gate\nReviewed head SHA: ${headSha}\nVerdict: clean\nFindings summary: no issues found\nNext action: mark ready for review`,
            id: 101,
            html_url: "https://github.com/owner/repo/pull/17#issuecomment-101",
            created_at: "2026-06-05T00:00:00Z",
            updated_at: "2026-06-05T00:00:00Z",
          },
          {
            body: `Gate review: draft_gate\nReviewed head SHA: ${headSha}\nVerdict: clean\nFindings summary: no issues found\nNext action: mark ready for review`,
            id: 102,
            html_url: "https://github.com/owner/repo/pull/17#issuecomment-102",
            created_at: "2026-06-05T00:00:00Z",
            updated_at: "2026-06-05T00:00:00Z",
          },
        ]),
      },
      ...gateCloseStubs(),
      { stdout: "" }, // gh pr ready
    ]);

    const result = await runNode(
      ["--repo", "owner/repo", "--pr", "17"],
      { env, cwd: tempDir },
    );

    assert.equal(result.code, 0, `Expected exit code 0, got ${result.code}. Stderr: ${result.stderr}`);
    const output = JSON.parse(result.stdout);
    assert.equal(output.ok, true, `Script returned ok=false: ${result.stderr}`);
    assert.equal(output.action, "marked_ready");
    assert.equal(output.pr, 17);
    assert.equal(output.sizeBudget.outcome, "pass");

    // Verify gh pr ready was called
    const calls = await readGhCalls(ghLogPath);
    const readyCall = calls.find((c) => Array.isArray(c) && c[0] === "pr" && c[1] === "ready");
    assert.ok(readyCall, `gh pr ready should have been called. Calls: ${JSON.stringify(calls)}`);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("a ready flip deletes the pull-request coordination snapshot", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-ready-snapshot-"));
  try {
    const { headSha, baseBranch } = await initSizeBudgetFixtureRepo(tempDir);
    const snapshotFile = path.join(tempDir, "snapshots", "gate-coordination", "owner-repo", "pr-17", "context-snapshot.json");
    await mkdir(path.dirname(snapshotFile), { recursive: true });
    await writeFile(snapshotFile, "{}");
    const verdict = `Gate review: draft_gate\nReviewed head SHA: ${headSha}\nVerdict: clean\nFindings summary: no issues found\nNext action: mark ready for review`;
    const comment = (id) => ({ body: verdict, id, html_url: `https://github.com/owner/repo/pull/17#issuecomment-${id}`, created_at: "2026-06-05T00:00:00Z", updated_at: "2026-06-05T00:00:00Z" });
    const { env } = await writeGhStub(tempDir, [
      { stdout: JSON.stringify({ data: { repository: { pullRequest: { id: "PR_abc123", isDraft: true, headRefOid: headSha, baseRefName: baseBranch, state: "OPEN", mergeStateStatus: "CLEAN" } } } }) },
      { stdout: JSON.stringify([{ name: "test", state: "success", bucket: "pass" }]) },
      { stdout: JSON.stringify([comment(101), comment(102)]) },
      ...gateCloseStubs(),
      { stdout: "" }, // gh pr ready
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], { env, cwd: tempDir, coordinationSnapshotRoot: path.join(tempDir, "snapshots") });

    assert.equal(result.code, 0, `Stderr: ${result.stderr}`);
    assert.equal(JSON.parse(result.stdout).action, "marked_ready");
    assert.equal(await readFile(snapshotFile, "utf8").catch(() => null), null);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("refuses to mark ready when PR title contains a WIP marker", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-ready-wip-title-"));

  try {
    const { env, ghLogPath } = await writeGhStub(tempDir, [
      {
        stdout: JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                id: "PR_abc123",
                isDraft: true,
                headRefOid: "abc123def456",
                state: "OPEN",
                mergeStateStatus: "CLEAN",
                title: "[WIP] add authentication flow",
              },
            },
          },
        }),
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], { env });

    assert.equal(result.code, 1);
    assert.match(result.stderr, /title contains merge-blocking marker/i);
    assert.match(result.stderr, /WIP/);

    // gh pr ready must NOT have been called.
    const calls = await readGhCalls(ghLogPath);
    const readyCall = calls.find((c) => Array.isArray(c) && c[0] === "pr" && c[1] === "ready");
    assert.ok(!readyCall, `gh pr ready should not be called for a WIP title. Calls: ${JSON.stringify(calls)}`);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("marking ready on a repo with no board configured makes no board call and returns no boardSync field", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-ready-board-sync-"));

  try {
    // No .devloops in tempDir. The real size-budget fixture repo lives at the
    // same cwd (also used as the size-budget diff's local checkout).
    const { headSha, baseBranch } = await initSizeBudgetFixtureRepo(tempDir);
    const { env, ghLogPath } = await writeGhStub(tempDir, [
      {
        stdout: JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                id: "PR_abc123",
                isDraft: true,
                headRefOid: headSha,
                baseRefName: baseBranch,
                state: "OPEN",
                mergeStateStatus: "CLEAN",
                body: COMPLIANT_TRACKER_BODY,
                closingIssuesReferences: { nodes: [{ number: 55 }] },
              },
            },
          },
        }),
      },
      { stdout: JSON.stringify([{ name: "test", state: "success", bucket: "pass" }]) },
      {
        stdout: JSON.stringify([
          {
            body: `Gate review: draft_gate\nReviewed head SHA: ${headSha}\nVerdict: clean\nFindings summary: no issues found\nNext action: mark ready for review`,
            id: 101,
            html_url: "https://github.com/owner/repo/pull/17#issuecomment-101",
            created_at: "2026-06-05T00:00:00Z",
            updated_at: "2026-06-05T00:00:00Z",
          },
        ]),
      },
      ...gateCloseStubs(),
      { stdout: "" }, // gh pr ready
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], { env, cwd: tempDir });

    assert.equal(result.code, 0, `Expected exit 0, got ${result.code}. Stderr: ${result.stderr}`);
    const output = JSON.parse(result.stdout);
    assert.equal(output.ok, true);
    assert.equal(output.action, "marked_ready");
    assert.equal("boardSync" in output, false, "ready-for-review returns no boardSync field");

    // The closingIssuesReferences selection is issued as part of the PR view query.
    const calls = await readGhCalls(ghLogPath);
    const closingQuery = calls.find(
      (c) => Array.isArray(c) && c.some((a) => typeof a === "string" && a.includes("closingIssuesReferences")),
    );
    assert.ok(closingQuery, `PR view query should request closingIssuesReferences. Calls: ${JSON.stringify(calls)}`);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// Drive readyForReview directly with the gh stub (via injected env/ghCommand).
function preReadyGhStub(tempDir, { closingIssueNodes = [], readyResult = { stdout: "" }, headSha = "abc123def456", baseSha } = {}) {
  return writeGhStub(tempDir, [
    {
      stdout: JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              id: "PR_abc123",
              isDraft: true,
              headRefOid: headSha,
              baseRefOid: baseSha,
              baseRefName: "main",
              state: "OPEN",
              mergeStateStatus: "CLEAN",
              title: "Add feature",
              body: COMPLIANT_TRACKER_BODY,
              closingIssuesReferences: { nodes: closingIssueNodes },
            },
          },
        },
      }),
    },
    { stdout: JSON.stringify([{ name: "test", state: "success", bucket: "pass" }]) },
    {
      stdout: JSON.stringify([
        {
          body: `Gate review: draft_gate\nReviewed head SHA: ${headSha}\nVerdict: clean\nFindings summary: no issues found\nNext action: mark ready for review`,
          id: 101,
          html_url: "https://github.com/owner/repo/pull/17#issuecomment-101",
          created_at: "2026-06-05T00:00:00Z",
          updated_at: "2026-06-05T00:00:00Z",
        },
      ]),
    },
    ...gateCloseStubs(),
    readyResult,
  ]);
}

test("final ready failure preserves stderr or an honest exit fallback", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-ready-stderr-"));
  try {
    for (const [stderr, expected] of [["  hook refused this head\n", /hook refused this head/], [" \n", /exit code 2/]]) {
      const { env } = await preReadyGhStub(tempDir, { readyResult: { exitCode: 2, stdout: "", stderr } });
      await assert.rejects(() => readyForReview({ repo: "owner/repo", pr: 17 }, {
        env, repoRoot: tempDir, runChild: env[GH_RUNNER],
        evaluatePrSizeBudget: passingSizeBudget, evaluateAdrTripwire: passingAdrTripwire, evaluateCommentDiscipline: passingCommentDiscipline,
      }), expected);
    }
  } finally { await rm(tempDir, { recursive: true, force: true }); }
});

test("a flagged comment refuses the ready flip with a named recovery and marks nothing ready (ADR 4129)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-ready-comment-discipline-"));
  try {
    const { env } = await preReadyGhStub(tempDir, { closingIssueNodes: [{ number: 55 }] });
    await assert.rejects(() => readyForReview({ repo: "owner/repo", pr: 17 }, {
      env, repoRoot: tempDir, runChild: env[GH_RUNNER],
      evaluatePrSizeBudget: passingSizeBudget, evaluateAdrTripwire: passingAdrTripwire,
      evaluateCommentDiscipline: async () => ({ outcome: "block", reasons: ["scripts/sample.mjs:1 cites an issue"] }),
    }), (error) => {
      // The CLI main() catch prints formatCliError(error) to stderr; assert that envelope.
      const printed = JSON.parse(formatCliError(error));
      return /blocked by comment discipline: scripts\/sample\.mjs:1/.test(printed.error) && printed.recovery === COMMENT_DISCIPLINE_RECOVERY;
    });
    const calls = await readGhCalls(tempDir);
    assert.ok(!calls.some((call) => call[0] === "pr" && call[1] === "ready"));
  } finally { await rm(tempDir, { recursive: true, force: true }); }
});

test("marking ready with a board configured makes no board call and returns no boardSync field", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-ready-board-none-"));
  try {
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\ntracker:\n  board:\n    number: 7\n", "utf8");
    const { env } = await preReadyGhStub(tempDir, { closingIssueNodes: [{ number: 55 }] });
    const result = await readyForReview(
      { repo: "owner/repo", pr: 17 },
      { env, repoRoot: tempDir, runChild: env[GH_RUNNER], evaluatePrSizeBudget: passingSizeBudget, evaluateAdrTripwire: passingAdrTripwire, evaluateCommentDiscipline: passingCommentDiscipline },
    );
    assert.equal(result.action, "marked_ready");
    assert.equal("boardSync" in result, false);
    const calls = await readGhCalls(tempDir);
    assert.equal(calls.some((c) => JSON.stringify(c).includes("projectV2")), false, JSON.stringify(calls));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// #1585: ready-for-review backstop — 0 unresolved gate-authored threads
// ---------------------------------------------------------------------------

import { buildFindingMarker } from "../../scripts/github/_gate-finding-surface.mts";

function reviewThreadsResponse(nodes) {
  return `${JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } } })}\n`;
}

function niceToHaveThreadNode() {
  const marker = buildFindingMarker({ fp: "f".repeat(16), severity: "nice-to-have", angle: "naming", round: 1 });
  return {
    id: "THREAD_NTH",
    isResolved: false,
    isOutdated: false,
    path: "src/naming.mjs",
    line: 4,
    comments: { nodes: [{ id: "gid-9001", databaseId: 9001, body: `${marker}\n**nice-to-have** (\`naming\`): casing nit`, authorAssociation: "OWNER", author: { login: "pi-local-run", __typename: "User" } }] },
  };
}

test("#1585: ready-for-review refuses to mark ready when an unresolved gate-authored thread remains (the #1584 bug, caught at the ready boundary)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-ready-1585-threads-"));
  try {
    const { env, ghLogPath } = await writeGhStub(tempDir, [
      { stdout: JSON.stringify({ data: { repository: { pullRequest: { id: "PR_abc123", isDraft: true, headRefOid: "abc123def456", state: "OPEN", mergeStateStatus: "CLEAN" } } } }) },
      { stdout: JSON.stringify([{ name: "test", state: "success", bucket: "pass" }]) },
      { stdout: JSON.stringify([{ body: "Gate review: draft_gate\nReviewed head SHA: abc123def456\nVerdict: clean\nFindings summary: no issues found\nNext action: mark ready for review", id: 101, html_url: "x", created_at: "2026-06-05T00:00:00Z", updated_at: "2026-06-05T00:00:00Z" }]) },
      { stdout: "[]" }, // listPrReviews (fail-open)
      { assertArgs: ["api", "user"], stdout: `${JSON.stringify({ login: "pi-local-run" })}\n` },
      { assertArgs: ["api", "graphql"], assertArgContains: ["reviewThreads"], stdout: reviewThreadsResponse([niceToHaveThreadNode()]) },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], { env });

    assert.equal(result.code, 1);
    assert.match(result.stderr, /unresolved gate-authored review thread/i);
    // gh pr ready must NOT have been called.
    const calls = await readGhCalls(ghLogPath);
    assert.ok(!calls.some((c) => Array.isArray(c) && c[0] === "pr" && c[1] === "ready"), "gh pr ready should not be called when threads remain unresolved");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// #2381: the refusal text names a remedy PER blocking reason, not one
// generic instruction that cannot clear every case.
test("#2381: the refusal text for an open defect (non-question) thread names the fixer/disposition-pass remedy", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-ready-2381-defect-reason-"));
  try {
    const { env } = await writeGhStub(tempDir, [
      { stdout: JSON.stringify({ data: { repository: { pullRequest: { id: "PR_abc123", isDraft: true, headRefOid: "abc123def456", state: "OPEN", mergeStateStatus: "CLEAN" } } } }) },
      { stdout: JSON.stringify([{ name: "test", state: "success", bucket: "pass" }]) },
      { stdout: JSON.stringify([{ body: "Gate review: draft_gate\nReviewed head SHA: abc123def456\nVerdict: clean\nFindings summary: no issues found\nNext action: mark ready for review", id: 101, html_url: "x", created_at: "2026-06-05T00:00:00Z", updated_at: "2026-06-05T00:00:00Z" }]) },
      { stdout: "[]" },
      { assertArgs: ["api", "user"], stdout: `${JSON.stringify({ login: "pi-local-run" })}\n` },
      { assertArgs: ["api", "graphql"], assertArgContains: ["reviewThreads"], stdout: reviewThreadsResponse([niceToHaveThreadNode()]) },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], { env });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /1 open defect thread\(s\).*same-head clean gate verdict post runs through the dev-loop gate route closes it once the judge has deferred.*fixed-act close of a fixed act thread runs at the next clean gate verdict post after a new PR commit/i);
    assert.doesNotMatch(result.stderr, /rerun close-gate-findings/i);
    assert.doesNotMatch(result.stderr, /question thread\(s\)/i);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

function nitThreadNode({ commentId = 9003, fp = "7".repeat(16) } = {}) {
  const marker = buildFindingMarker({ fp, severity: "nit", angle: "style", round: 1 });
  return {
    id: "THREAD_NIT",
    isResolved: false,
    isOutdated: false,
    path: "src/naming.mjs",
    line: 4,
    comments: { nodes: [{ id: `gid-${commentId}`, databaseId: commentId, body: `${marker}\n**nit** (\`style\`): trailing whitespace`, authorAssociation: "OWNER", author: { login: "pi-local-run", __typename: "User" } }] },
  };
}

// Copilot review (PR 2402): the refusal text for a nit names close-gate-findings'
// resolve-with-rationale remedy and the fixed-act close for a fixed act nit,
// never the defect text (that applies to high/medium/low).
test("#2381: the refusal text for an open nit thread names the close-gate-findings unconditional-resolve remedy, distinct from the defect and question remedies", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-ready-2381-nit-reason-"));
  try {
    // A merged comment whose second marker line crosses the 200 characters of a listing excerpt.
    const thread = nitThreadNode();
    const comment = thread.comments.nodes[0];
    const second = buildFindingMarker({ fp: "8".repeat(16), severity: "nit", angle: "style", round: 1 });
    comment.body = `${comment.body.padEnd(150, ".")}\n${second}`;
    const { env } = await writeGhStub(tempDir, [
      { stdout: JSON.stringify({ data: { repository: { pullRequest: { id: "PR_abc123", isDraft: true, headRefOid: "abc123def456", state: "OPEN", mergeStateStatus: "CLEAN" } } } }) },
      { stdout: JSON.stringify([{ name: "test", state: "success", bucket: "pass" }]) },
      { stdout: JSON.stringify([{ body: "Gate review: draft_gate\nReviewed head SHA: abc123def456\nVerdict: clean\nFindings summary: no issues found\nNext action: mark ready for review", id: 101, html_url: "x", created_at: "2026-06-05T00:00:00Z", updated_at: "2026-06-05T00:00:00Z" }]) },
      { stdout: "[]" },
      { assertArgs: ["api", "user"], stdout: `${JSON.stringify({ login: "pi-local-run" })}\n` },
      { assertArgs: ["api", "graphql"], assertArgContains: ["reviewThreads"], stdout: reviewThreadsResponse([thread]) },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], { env });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /1 open nit thread\(s\): the close that the same-head clean gate verdict post runs through the dev-loop gate route closes it once the judge has rejected or deferred it/i);
    assert.doesNotMatch(result.stderr, /rerun close-gate-findings/i);
    assert.match(result.stderr, /a fixed act nit closes through the fixed-act close at the next clean gate verdict post after a new PR commit/);
    assert.doesNotMatch(result.stderr, /open defect thread\(s\)/i);
    assert.doesNotMatch(result.stderr, /question thread\(s\)/i);
    assert.doesNotMatch(result.stderr, /unreadable/i);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

function questionThreadNode({ commentId = 9002, fp = "9".repeat(16) } = {}) {
  const marker = buildFindingMarker({ fp, severity: "question", angle: "scope", round: 1 });
  return {
    id: "THREAD_Q",
    isResolved: false,
    isOutdated: false,
    path: null,
    line: null,
    comments: { nodes: [{ id: `gid-${commentId}`, databaseId: commentId, body: `${marker}\n**question** (\`scope\`): why this approach?`, authorAssociation: "OWNER", author: { login: "pi-local-run", __typename: "User" } }] },
  };
}

test("#2381: the refusal text for a question thread names the answer-reply/reject-close remedy, distinct from the defect remedy", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-ready-2381-question-reason-"));
  try {
    const { env } = await writeGhStub(tempDir, [
      { stdout: JSON.stringify({ data: { repository: { pullRequest: { id: "PR_abc123", isDraft: true, headRefOid: "abc123def456", state: "OPEN", mergeStateStatus: "CLEAN" } } } }) },
      { stdout: JSON.stringify([{ name: "test", state: "success", bucket: "pass" }]) },
      { stdout: JSON.stringify([{ body: "Gate review: draft_gate\nReviewed head SHA: abc123def456\nVerdict: clean\nFindings summary: no issues found\nNext action: mark ready for review", id: 101, html_url: "x", created_at: "2026-06-05T00:00:00Z", updated_at: "2026-06-05T00:00:00Z" }]) },
      { stdout: "[]" },
      { assertArgs: ["api", "user"], stdout: `${JSON.stringify({ login: "pi-local-run" })}\n` },
      { assertArgs: ["api", "graphql"], assertArgContains: ["reviewThreads"], stdout: reviewThreadsResponse([questionThreadNode()]) },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], { env });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /1 question thread\(s\).*same-head clean gate verdict post runs through the dev-loop gate route reject-closes/i);
    assert.doesNotMatch(result.stderr, /rerun close-gate-findings/i);
    assert.doesNotMatch(result.stderr, /open defect thread\(s\)/i);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("describeUnresolvedGateThreadReasons: names all three remedies when all buckets are non-zero, and falls back on an all-zero breakdown", () => {
  const all = describeUnresolvedGateThreadReasons({ question: 1, nit: 4, other: 2, unreadable: [501, 502] }, 9);
  assert.match(all, /2 thread\(s\) with a finding marker that cannot be read \(review comment 501, 502\): correct that marker line in the comment on GitHub, then the close that the same-head clean gate verdict post/);
  assert.match(all, /1 question thread\(s\)/);
  assert.match(all, /4 open nit thread\(s\): the close that the same-head clean gate verdict post runs through the dev-loop gate route closes it once the judge has rejected or deferred it/);
  assert.doesNotMatch(all, /close-gate-findings/i);
  assert.match(all, /2 open defect thread\(s\)/);
  assert.match(all, /whose judge disposition is ambiguous or unrecorded needs an operator decision/);
  assert.match(all, /a question the judge deferred \(ADR 0345\) is closed by that same close/);
  assert.match(all, /disposed act with an evidence-only remedy, or with a pr_body remedy once the PR-body edit is applied; a question act thread that the next clean gate verdict post after a new PR commit does not raise again is closed by the fixed-act close, and any other judge-disposed act question stays open until a judge rerun at the current head changes its disposition/);
  assert.match(all, /a fixed act nit closes through the fixed-act close at the next clean gate verdict post after a new PR commit; an unjudged nit needs a judge rerun, except a pr_body act thread, which that close closes after the PR-body edit once the PR body differs, checkbox state ignored/);
  assert.match(all, /an unjudged thread needs a judge rerun; a judge-rejected high/);
  assert.doesNotMatch(all, /left undisposed/);
  const fallback = describeUnresolvedGateThreadReasons({ question: 0, nit: 0, other: 0 }, 5);
  assert.match(fallback, /5 unresolved gate-authored review thread\(s\)/);
  assert.match(fallback, /same-head clean gate verdict post/);
  assert.doesNotMatch(fallback, /close-gate-findings/);
});

test("#1585: ready-for-review fails closed (-1) when review-thread state is unreadable", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-ready-1585-unreadable-"));
  try {
    const { env } = await writeGhStub(tempDir, [
      { stdout: JSON.stringify({ data: { repository: { pullRequest: { id: "PR_abc123", isDraft: true, headRefOid: "abc123def456", state: "OPEN", mergeStateStatus: "CLEAN" } } } }) },
      { stdout: JSON.stringify([{ name: "test", state: "success", bucket: "pass" }]) },
      { stdout: JSON.stringify([{ body: "Gate review: draft_gate\nReviewed head SHA: abc123def456\nVerdict: clean\nFindings summary: no issues found\nNext action: mark ready for review", id: 101, html_url: "x", created_at: "2026-06-05T00:00:00Z", updated_at: "2026-06-05T00:00:00Z" }]) },
      { stdout: "[]" },
      { assertArgs: ["api", "user"], stdout: "", code: 1, stderr: "HTTP 500" }, // login read fails → -1
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], { env });

    assert.equal(result.code, 1);
    assert.match(result.stderr, /could not read review-thread state/i);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// #2263: a clean draft_gate verdict whose findings are ALL folded (below the
// inline severity floor) creates no gate-authored review thread of its own —
// the folded low/nit are recorded only in the verdict body's collapsed
// <details> block — so ready-for-review must not block on them.
test("#2263: ready-for-review succeeds when the clean draft_gate verdict carries only folded low/nit findings (no unresolved gate-authored thread)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-ready-2263-folded-"));
  try {
    const { headSha, baseBranch } = await initSizeBudgetFixtureRepo(tempDir);
    const foldedVerdictBody = renderGateReviewCommentBody({
      gate: "draft_gate",
      headSha,
      verdict: "clean",
      findingsSummary: "no blocking issues found",
      nextAction: "mark ready for review",
      blockCleanOnFindingSeverities: ["high"],
      round: 1,
      nonLocatableFindings: [],
      locatableFindings: [],
      foldedFindings: [
        { severity: "low", angle: "naming", summary: "casing nit in a local constant" },
        { severity: "nit", angle: "style", summary: "trailing whitespace" },
      ],
    });
    const { env, ghLogPath } = await writeGhStub(tempDir, [
      {
        stdout: JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                id: "PR_abc123",
                isDraft: true,
                headRefOid: headSha,
                baseRefName: baseBranch,
                state: "OPEN",
                mergeStateStatus: "CLEAN",
              },
            },
          },
        }),
      },
      { stdout: JSON.stringify([{ name: "test", state: "success", bucket: "pass" }]) },
      { stdout: "[]" }, // listIssueComments: no legacy verdict there
      // The round's ONE visible surface — a submitted PR review, carrying the
      // folded <details> block, never an inline/gate-authored comment.
      {
        stdout: JSON.stringify([[{
          id: 501,
          body: foldedVerdictBody,
          state: "COMMENTED",
          submitted_at: "2026-06-05T00:00:00Z",
          html_url: "https://github.com/owner/repo/pull/17#pullrequestreview-501",
        }]]),
      },
      // No gate-authored thread exists for either folded finding.
      ...gateThreadLoginStubs({ threads: [] }),
      { stdout: "" }, // gh pr ready
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], { env, cwd: tempDir });

    assert.equal(result.code, 0, `Expected exit code 0, got ${result.code}. Stderr: ${result.stderr}`);
    const output = JSON.parse(result.stdout);
    assert.equal(output.ok, true, `Script returned ok=false: ${result.stderr}`);
    assert.equal(output.action, "marked_ready");
    const calls = await readGhCalls(ghLogPath);
    assert.ok(calls.some((c) => Array.isArray(c) && c[0] === "pr" && c[1] === "ready"), "gh pr ready should have been called");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Fail-closed PR size budget (gates.size) — phase 2 wiring: real git diff +
// config, one gh stub sequence shared by every scenario below (PR view, CI,
// draft_gate evidence, gate-close), so only the size-budget outcome differs
// per test. gh pr ready and gh pr comment are appended per-test depending on
// whether the size check is expected to let the draft exit proceed.
// ---------------------------------------------------------------------------

function sizeBudgetGhStubEntries({ headSha, baseBranch, extraEntries = [], body = undefined, closingIssueNodes = [] }) {
  return [
    {
      stdout: JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              id: "PR_abc123",
              isDraft: true,
              headRefOid: headSha,
              baseRefName: baseBranch,
              state: "OPEN",
              mergeStateStatus: "CLEAN",
              ...(body !== undefined ? { body } : {}),
              closingIssuesReferences: { nodes: closingIssueNodes },
            },
          },
        },
      }),
    },
    { stdout: JSON.stringify([{ name: "test", state: "success", bucket: "pass" }]) },
    {
      stdout: JSON.stringify([
        {
          body: `Gate review: draft_gate\nReviewed head SHA: ${headSha}\nVerdict: clean\nFindings summary: no issues found\nNext action: mark ready for review`,
          id: 101,
          html_url: "https://github.com/owner/repo/pull/17#issuecomment-101",
          created_at: "2026-06-05T00:00:00Z",
          updated_at: "2026-06-05T00:00:00Z",
        },
      ]),
    },
    ...gateCloseStubs(),
    ...extraEntries,
  ];
}

async function runSizeCase({ config, file = "src/big.mjs", args = [], allow = false, stubOptions = {} }) {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-ready-size-"));
  try {
    const { headSha, baseBranch } = await initSizeBudgetFixtureRepo(tempDir, {
      devloopsYaml: config,
      headFiles: [{ path: file, content: repeatedLinesContent(10) }],
    });
    const { env, ghLogPath } = await writeGhStub(tempDir, sizeBudgetGhStubEntries({
      headSha, baseBranch, extraEntries: allow ? [{ stdout: "" }, { stdout: "" }] : [], ...stubOptions,
    }));
    const result = await runNode(["--repo", "owner/repo", "--pr", "17", ...args], { env, cwd: tempDir });
    const calls = await readGhCalls(ghLogPath);
    return { result, calls };
  } finally { await rm(tempDir, { recursive: true, force: true }); }
}

const OVER_WAIVER_LOC = "version: 1\ngates:\n  size:\n    tiers:\n      default:\n        waiverLoc: 2\n";
const OVER_ABSOLUTE_LOC = "version: 1\ngates:\n  size:\n    absoluteHardLoc: 2\n";
const T1_OVER_SLICE = 'version: 1\ngates:\n  size:\n    tiers:\n      t1:\n        patterns:\n          - "src/money/**"\n        sliceHardLoc: 2\n';
const T1_PATTERN_DROPS_TO_ZERO = 'version: 1\ngates:\n  size:\n    tiers:\n      t1:\n        patterns:\n          - "docs/**"\n        sliceHardLoc: 1000\n';

test("a size escalate proceeds to gh pr ready with no waiver comment (waiverLoc, absoluteHardLoc, t1.sliceHardLoc)", async () => {
  for (const fixture of [
    { config: OVER_WAIVER_LOC },
    { config: OVER_ABSOLUTE_LOC },
    { config: T1_OVER_SLICE, file: "src/money/pay.mjs" },
  ]) {
    const { result, calls } = await runSizeCase({ ...fixture, allow: true });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).sizeBudget.outcome, "escalate");
    assert.ok(calls.some((call) => call[0] === "pr" && call[1] === "ready"));
    assert.ok(!calls.some((call) => call[0] === "pr" && call[1] === "comment"));
  }
});

test("a size block (an evidence failure) still refuses and calls neither gh pr ready nor gh pr comment", async () => {
  const { result, calls } = await runSizeCase({ config: T1_PATTERN_DROPS_TO_ZERO, file: "docs/x.md" });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /blocked by size budget/);
  assert.ok(!calls.some((call) => call[0] === "pr" && ["ready", "comment"].includes(call[1])));
});

test("an escalated PR whose body fails the PR-description check still refuses (issue 3471)", async () => {
  const { result, calls } = await runSizeCase({
    config: OVER_WAIVER_LOC,
    stubOptions: { body: "no spec here", closingIssueNodes: [{ number: 55 }] },
  });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /PR-description contract/);
  assert.ok(result.stderr.includes(`recovery: ${PR_BODY_SPEC_RECOVERY}`), result.stderr);
  assert.ok(!calls.some((call) => call[0] === "pr" && ["ready", "comment"].includes(call[1])));
});

test("a check in state expected counts as pending and blocks (issue 3471)", async () => {
  assert.equal(normalizeCheckBucket({ state: "expected" }), "pending");
  const runChild = async () => ({ code: 8, stdout: JSON.stringify([{ name: "ci", state: "expected" }]), stderr: "" });
  const ci = await fetchCiStatus({ repo: "owner/repo", pr: 17 }, { env: {}, ghCommand: "gh", runChild });
  assert.equal(ci.status, "blocked");
});

test("a gate refusal prints no usage hint; a parse error still does (issue 3471)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-ready-hint-"));
  try {
    const gh = path.join(tempDir, "gh");
    await writeFile(gh, `#!/usr/bin/env sh\nprintf '%s' '${JSON.stringify({ data: { repository: { pullRequest: { id: "PR_x", isDraft: false, headRefOid: "abc123def456", state: "OPEN", closingIssuesReferences: { nodes: [] } } } } })}'\n`, { mode: 0o755 });
    const env = { ...process.env, PATH: `${tempDir}${path.delimiter}${process.env.PATH}` };
    const refusal = await runNodeHelper(scriptPath, ["--repo", "owner/repo", "--pr", "17"], { env, cwd: tempDir });
    assert.equal(refusal.code, 1);
    const refused = JSON.parse(refusal.stderr.trim());
    assert.equal(refused.ok, false);
    assert.match(refused.error, /not in draft state/);
    assert.equal(refused.hint, undefined);
    const parseFailure = await runNodeHelper(scriptPath, ["--bogus"], { env, cwd: tempDir });
    assert.ok(JSON.parse(parseFailure.stderr.trim()).hint);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("the removed size waiver flags fail as unknown arguments before any GitHub write", async () => {
  for (const args of [["--waive-size-budget", "--reason", "override"], ["--reason", "x"], ["--approved-by", "someone"]]) {
    assert.throws(() => parseReadyForReviewCliArgs(["--repo", "owner/repo", "--pr", "1", ...args]), /Unknown argument: --(waive-size-budget|reason|approved-by)/);
    const { result, calls } = await runSizeCase({ config: OVER_WAIVER_LOC, args });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /Unknown argument/);
    assert.deepEqual(calls, []);
  }
});

// --- ADR-TRIPWIRE-STANDING-WAIVER: a standingAuthorizations change needs a fresh owner approval ---

function policyChangeTripwire() {
  return {
    ...passingAdrTripwire(),
    satisfiedBy: "adr",
    triggers: [{ type: "standing-authorizations-change", path: ".devloops" }],
    adrFiles: ["docs/decisions/0999-standing-authorization-policy.md"],
  };
}

function approvalReadsRunChild(comments) {
  return async (_cmd, args) => {
    const apiPath = args.find((a) => typeof a === "string" && a.startsWith("repos/")) ?? "";
    return { code: 0, stdout: JSON.stringify([apiPath.includes("/reviews") ? [] : comments]), stderr: "" };
  };
}

async function readyWithPolicyChange(comments) {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-ready-policy-"));
  try {
    const { env } = await preReadyGhStub(tempDir);
    return await readyForReview(
      { repo: "owner/repo", pr: 17 },
      {
        env,
        repoRoot: tempDir,
        runChild: env[GH_RUNNER],
        evaluatePrSizeBudget: passingSizeBudget,
        evaluateAdrTripwire: policyChangeTripwire,
        evaluateCommentDiscipline: passingCommentDiscipline,
        verifyPolicyChangeApproval: (a, rt) => realVerifyPolicyChangeApproval(a, { ...rt, env: { ...rt.env, ...NO_APPROVAL_KEY_ENV }, runChild: approvalReadsRunChild(comments) }),
      },
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

test("a standingAuthorizations change cannot be marked ready without a fresh owner approval at the current head", async () => {
  await assert.rejects(() => readyWithPolicyChange([]), /standingAuthorizations.*fresh human approval/s);
});

test("the Codex policy-ready refusal carries a handoff for ready and leaves the draft unchanged", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-ready-handoff-"));
  try {
    const headSha = "a".repeat(40);
    const baseSha = "b".repeat(40);
    const { env, ghLogPath } = await preReadyGhStub(tempDir, { headSha, baseSha });
    await assert.rejects(
      () => readyForReview({ repo: "owner/repo", pr: 17 }, {
        env, repoRoot: tempDir, runChild: env[GH_RUNNER],
        evaluatePrSizeBudget: () => ({ ...passingSizeBudget(), outcome: "escalate" }),
        evaluateAdrTripwire: policyChangeTripwire,
        verifyPolicyChangeApproval: async () => ({
          satisfied: false, approvedBy: "owner", codexRecovery: "The ready reader requires independently verified evidence.",
        }),
      }),
      ({ approvalHandoff }) => {
        assert.match(approvalHandoff.text, /https:\/\/github\.com\/owner\/repo\/pull\/17/);
        assert.match(approvalHandoff.text, /Operation: Mark ready for review/);
        assert.match(approvalHandoff.text, /Size outcome: escalate/);
        assert.doesNotMatch(approvalHandoff.text, /Approve merge|Patch ID/);
        assert.equal(approvalHandoff.watch, `owner/repo,17,ready,${headSha},${baseSha},owner`);
        return true;
      },
    );
    assert.ok(!(await readGhCalls(ghLogPath)).some(([area, op]) => area === "pr" && op === "ready"));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("the ADR tripwire refusal names ADR-OVER-WAIVER and the decision-record contract in its recovery", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-ready-tripwire-"));
  try {
    const { env } = await preReadyGhStub(tempDir, { headSha: "a".repeat(40), baseSha: "b".repeat(40) });
    await assert.rejects(
      () => readyForReview({ repo: "owner/repo", pr: 17 }, {
        env, repoRoot: tempDir, runChild: env[GH_RUNNER],
        evaluatePrSizeBudget: passingSizeBudget,
        evaluateAdrTripwire: () => ({ ...passingAdrTripwire(), outcome: "block", reasons: ["no record"] }),
      }),
      (error) => {
        assert.match(error.message, /blocked by the ADR tripwire: no record/);
        assert.match(error.recovery, /ADR-OVER-WAIVER/);
        assert.match(error.recovery, /skills\/docs\/decision-record-contract\.md/);
        assert.match(error.recovery, /then run node <dev-loops-package-root>\/cli\/index\.mjs pr ready-for-review --repo owner\/repo --pr 17$/);
        return true;
      },
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("a standingAuthorizations change is marked ready with an approve merge <headSha> comment from the repo owner", async () => {
  const result = await readyWithPolicyChange([{ user: { login: "owner", type: "User" }, body: "approve merge abc123def456" }]);
  assert.equal(result.ok, true);
  assert.equal(result.action, "marked_ready");
});

test("a differently cased --repo owner resolves the canonical owner login for the approval check", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-ready-policy-case-"));
  try {
    const { env } = await preReadyGhStub(tempDir);
    const comments = [{ user: { login: "owner", type: "User" }, body: "approve merge abc123def4561234567890abcdef1234567890ab" }];
    const runChild = async (_cmd, args) => {
      const apiPath = args.find((a) => typeof a === "string" && a.startsWith("repos/")) ?? "";
      if (/^repos\/[^/]+\/[^/]+$/.test(apiPath)) return { code: 0, stdout: JSON.stringify({ owner: { login: "owner" } }), stderr: "" };
      return { code: 0, stdout: JSON.stringify([apiPath.includes("/reviews") ? [] : comments]), stderr: "" };
    };
    const approval = await realVerifyPolicyChangeApproval(
      { repo: "OWNER/repo", pr: 17, headSha: "abc123def4561234567890abcdef1234567890ab", adrTripwire: policyChangeTripwire() },
      { env: { ...env, ...NO_APPROVAL_KEY_ENV }, runChild },
    );
    assert.equal(approval.satisfied, true);
    assert.equal(approval.approvedBy, "owner");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// ADR 0208: a draft PR whose last draft verdict is the cap round's findings_present and whose fix pass is complete goes ready.
function capRoundGhStub(tempDir, { bucket, withCi = true, head = "abc123def456", comment = {} }) {
  return writeGhStub(tempDir, [
    { stdout: JSON.stringify({ data: { repository: { pullRequest: { id: "PR_abc123", isDraft: true, headRefOid: head, baseRefName: "main", state: "OPEN", mergeStateStatus: "CLEAN", title: "Add feature", body: "", closingIssuesReferences: { nodes: [] } } } } }) },
    ...(withCi ? [{ stdout: JSON.stringify([{ name: "test", state: bucket === "pass" ? "success" : "failure", bucket }]) }] : []),
    { stdout: JSON.stringify([{ body: "Gate review: draft_gate\nReviewed head SHA: abc123def456\nVerdict: findings_present\nFindings summary: 3 act items\nNext action: fix", id: 101, html_url: "https://github.com/owner/repo/pull/17#issuecomment-101", created_at: "2026-06-05T00:00:00Z", updated_at: "2026-06-05T00:00:00Z", ...comment }]) },
    ...gateCloseStubs(),
    { stdout: "" },
  ]);
}
const draftRuntime = (env, tempDir) => ({ env, repoRoot: tempDir, runChild: env[GH_RUNNER], evaluatePrSizeBudget: passingSizeBudget, evaluateAdrTripwire: passingAdrTripwire, evaluateCommentDiscipline: passingCommentDiscipline });

// ADR 0324 (AC3): a draft PR goes ready only on clean current-head draft_gate evidence; the draft_gate review at the stubbed head is findings_present, so no cap-round proof flips it.
test("ready-for-review refuses a draft PR with no clean current-head draft_gate verdict and never flips it", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-ready-no-clean-"));
  try {
    const stub = await capRoundGhStub(tempDir, { bucket: "pass" });
    await assert.rejects(() => readyForReview({ repo: "owner/repo", pr: 17 }, draftRuntime(stub.env, tempDir)), /draft_gate marker does not match|No visible clean draft_gate/);
    const ghCalls = await readGhCalls(stub.ghLogPath);
    assert.equal(ghCalls.filter((c) => c[0] === "pr" && c[1] === "ready").length, 0, `gh pr ready never runs: ${JSON.stringify(ghCalls)}`);
  } finally { await rm(tempDir, { recursive: true, force: true }); }
});

test("refuses a PR carrying the spike no-merge marker (ADR 0293)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-ready-spike-"));
  try {
    const { env } = await writeGhStub(tempDir, [
      {
        stdout: JSON.stringify({
          data: { repository: { pullRequest: {
            id: "PR_abc123", isDraft: true, headRefOid: "abc123def456", state: "OPEN", mergeStateStatus: "CLEAN",
            body: "spike\n\n<!-- dev-loops:spike-pr no-merge -->\n",
          } } },
        }),
      },
    ]);
    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], { env });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /spike size exemption/u);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});


