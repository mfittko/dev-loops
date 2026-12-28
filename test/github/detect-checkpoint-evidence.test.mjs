// Determinism (issue #1405). The root cause of the intermittent failures
// here was shared on-disk state, not a fixture-vs-clock comparison: some
// `runNode` calls omitted `cwd`, so the spawned CLI inherited the real
// process cwd and resolved its runner-coordination file via
// `git rev-parse --git-common-dir` — a path SHARED across every worktree
// over this one `.git`. A stale leftover coordination file from another
// run/worktree then flipped stale-runner age assertions. The fix: every
// `runNode` that can reach coordination passes `cwd: tempDir` (a per-test
// mkdtemp dir where `--git-common-dir` fails, so the coordination root
// anchors to the isolated temp dir). Any new spawn that touches
// coordination MUST set `cwd: tempDir`.
//
// Related convention: never read the real wall clock here either — no bare,
// argument-less Date constructor, and no read of the current epoch millis off the Date global. Production seams
// that need "now" (`detectStaleRunner` in scripts/loop/_stale-runner-detection.mjs;
// `claimRunnerOwnership`/`assertRunnerOwnership` in
// scripts/loop/_pr-runner-coordination.mjs) already accept an injected
// `now`; pass a fixed value through it. Enforced mechanically by
// test/github/deterministic-fixture-time.test.mjs.
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { test } from "bun:test";
import { NO_APPROVAL_KEY_ENV, runIdFreeEnv, runNode as runNodeHelper, seedFaninProvenance, trustCommentFixtures, trustGhEntries, writeGhStub as writeGhStubHelper, writeJson as writeJsonHelper } from "../_helpers.mjs";

import {
  isGateMachineArtifactBody,
  parseGateReviewCommentMarkerBody,
  parseGateReviewCommentBody,
  parseReviewThreads,
  summarizeGateReviewCommentMarkers,
  summarizeGateReviewComments,
} from "../../scripts/_core-helpers.mjs";
import { renderGateReviewCommentBody } from "../../scripts/github/upsert-checkpoint-verdict.mjs";
import {
  parseDetectCheckpointEvidenceCliArgs,
  buildPreMergeGateCheck,
  buildFanoutEnforcement,
  detectCheckpointEvidence,
  deriveEvidenceState,
  isSizeOutcomeT1Clean,
  coerceUnresolvedThreadCount,
  EVIDENCE_STATE,
  readHeadDevloopsSource,
} from "../../scripts/github/detect-checkpoint-evidence.mjs";
import { fetchGithubReviewThreadsPayload } from "../../scripts/github/capture-review-threads.mjs";
import { evaluatePrGateCoordination } from "@dev-loops/core/loop/pr-gate-coordination";
import { STATE, DISPOSITION } from "@dev-loops/core/loop/copilot-loop-state";
import { claimRunnerOwnership } from "../../scripts/loop/_pr-runner-coordination.mjs";
import { execFileSync } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { loadDevLoopConfig } from "@dev-loops/core/config";
import { consolidateGateFanin } from "../../scripts/loop/consolidate-fanin.mjs";
import { writeGateFindingsLog } from "../../scripts/github/write-gate-findings-log.mjs";
import { buildGateReviewsDir } from "../../scripts/github/_gate-artifact-paths.mjs";

const scriptPath = path.resolve("scripts/github/detect-checkpoint-evidence.mjs");

const runNode = (args = [], options = {}) => runNodeHelper(scriptPath, args, {
  ...options,
  env: runIdFreeEnv({
    ...(options.env ?? {}),
    DEVLOOPS_RUN_ID: options.env?.DEVLOOPS_RUN_ID ?? "",
  }),
});

async function writeGhStub(tempDir, entries) {
  const { env } = await writeGhStubHelper(tempDir, trustGhEntries(entries), { repeatLastOnOverflow: true });
  return { ...env, DEVLOOPS_RUN_ID: "" };
}

test("parseGateReviewCommentBody parses the deterministic visible gate comment format", () => {
  const parsed = parseGateReviewCommentBody([
    "Gate review: `draft_gate`",
    "Reviewed head SHA: `ABC1234`",
    "Verdict: clean",
    "Findings summary: no issues found",
    "Next action: mark ready for review",
  ].join("\n"));

  assert.deepEqual(parsed, {
    gate: "draft_gate",
    headSha: "abc1234",
    verdict: "clean",
    findingsSummary: "no issues found",
    nextAction: "mark ready for review",
    executionMode: null,
    inlineReason: null,
    sizeOutcome: null,
    sizeTouchesT1: null,
    sizeWaiverGranted: null,
    sizeWaiverApprovedBy: null,
  });
});

test("parseGateReviewCommentBody rejects comments missing required contract fields", () => {
  assert.equal(parseGateReviewCommentBody([
    "Gate review: draft_gate",
    "Reviewed head SHA: abc1234",
    "Verdict: clean",
    "Findings summary: no issues found",
  ].join("\n")), null);
});

test("parseGateReviewCommentMarkerBody accepts gate/head markers even when contract fields are partial", () => {
  const parsed = parseGateReviewCommentMarkerBody([
    "Gate review: draft_gate",
    "Reviewed head SHA: abc1234",
    "Verdict: clean",
  ].join("\n"));

  assert.deepEqual(parsed, {
    gate: "draft_gate",
    headSha: "abc1234",
    verdict: "clean",
    findingsSummary: null,
    nextAction: null,
    executionMode: null,
    inlineReason: null,
    sizeOutcome: null,
    sizeTouchesT1: null,
    sizeWaiverGranted: null,
    sizeWaiverApprovedBy: null,
    contractComplete: false,
  });
});

test("summarizeGateReviewComments keeps the newest valid comment for each gate", () => {
  const summary = summarizeGateReviewComments([
    {
      id: 10,
      body: [
        "Gate review: draft_gate",
        "Reviewed head SHA: old1234",
        "Verdict: findings_present",
        "Findings summary: fix tests",
        "Next action: stay draft and fix",
      ].join("\n"),
      updated_at: "2026-05-29T20:00:00Z",
    },
    {
      id: 11,
      body: [
        "Gate review: draft_gate",
        "Reviewed head SHA: abc1234",
        "Verdict: clean",
        "Findings summary: no issues found",
        "Next action: mark ready for review",
      ].join("\n"),
      updated_at: "2026-05-29T21:00:00Z",
    },
    {
      id: 12,
      body: [
        "Gate review: pre_approval_gate",
        "Reviewed head SHA: abc1234",
        "Verdict: clean",
        "Findings summary: no issues found",
        "Next action: await final human approval",
      ].join("\n"),
      updated_at: "2026-05-29T22:00:00Z",
    },
  ]);

  assert.equal(summary.draft_gate?.commentId, 11);
  assert.equal(summary.draft_gate?.headSha, "abc1234");
  assert.equal(summary.pre_approval_gate?.commentId, 12);
  assert.equal(summary.pre_approval_gate?.nextAction, "await final human approval");
});

// #1808 AC3: a `review` verdict is a THIRD, non-evidence gate — it must never
// satisfy draft_gate or pre_approval_gate evidence. `review` IS a recognized
// gate header (RECOGNIZED_GATE_NAMES in packages/core/src/github/
// copilot-helpers.mjs) — recognized, not absent — and parseGateReviewCommentFields
// explicitly short-circuits to null the instant its header identifies the
// gate as `review`, before the lenient draft_gate/pre_approval_gate
// token-scan fallback ever runs. Absence would have left the fallback free
// to misread findings text that merely mentions "draft_gate" as real
// evidence (see the regression test below).
test("summarizeGateReviewComments ignores a review-gate comment (#1808 AC3: review carries no draft/pre-approval evidence)", () => {
  const summary = summarizeGateReviewComments([
    {
      id: 20,
      body: [
        "Gate review: review",
        "Reviewed head SHA: abc1234",
        "Verdict: clean",
        "Findings summary: no issues found",
        "Next action: none — informational review, no re-gate required",
      ].join("\n"),
      updated_at: "2026-05-29T23:00:00Z",
    },
  ]);
  assert.equal(summary.draft_gate, null);
  assert.equal(summary.pre_approval_gate, null);
});

// End-to-end proof against the REAL renderer (upsert-checkpoint-verdict.mjs's
// own renderGateReviewCommentBody), including the gate-findings-review marker
// a --findings-ledger round renders: the whole comment is excluded even
// before field parsing (isGateMachineArtifactBody: true, since the raw
// marker-bearing body carries no genuine gate verdict header per
// GATE_REVIEW_COMMENT_HEADER_RE — that regex recognizes only draft_gate/
// pre_approval_gate, so a review render with a marker is never mistaken for
// the SAME surface's own verdict), and a PR carrying ONLY this comment
// reports no draft_gate/pre_approval_gate evidence either way.
test("a real review-gate verdict comment (with a findings-review marker) never satisfies draft_gate/pre_approval_gate evidence (#1808 AC3)", () => {
  const body = renderGateReviewCommentBody({
    gate: "review",
    headSha: "abc1234",
    verdict: "clean",
    findingsSummary: "no issues found",
    nextAction: "none — informational review, no re-gate required",
    round: 1,
  });
  assert.equal(isGateMachineArtifactBody(body), true);
  const comments = [{ id: 21, body, updated_at: "2026-05-29T23:30:00Z" }];
  const summary = summarizeGateReviewComments(comments);
  assert.equal(summary.draft_gate, null);
  assert.equal(summary.pre_approval_gate, null);
  const markerSummary = summarizeGateReviewCommentMarkers(comments, { headSha: "abc1234" });
  assert.equal(markerSummary.draft_gate, null);
  assert.equal(markerSummary.pre_approval_gate, null);
});

// Regression (#1808 HIGH, draft-gate bypass): the bare `upsert-checkpoint-verdict
// --gate review` path (no --findings-ledger) never renders the
// gate-findings-review marker, so isGateMachineArtifactBody does NOT exclude
// it — the body reaches parseGateReviewCommentFields on its structured-field
// merits alone. Before the fix, a `review` header normalized to null (not
// recognized), so the parser fell through to the lenient whole-body
// draft_gate/pre_approval_gate token scan; a clean `review` verdict whose
// findings text merely MENTIONED "draft_gate" (a plausible thing to say when
// reporting on this very mechanism) was then recorded as real draft_gate
// evidence — a draft-gate bypass. The fix recognizes `review` as an
// identified, non-evidence gate and returns null before that scan ever runs.
test("a marker-less review-gate verdict comment whose findings text mentions draft_gate/pre_approval_gate is never recorded as evidence (#1808 HIGH regression)", () => {
  const draftGateMentionBody = renderGateReviewCommentBody({
    gate: "review",
    headSha: "abc1234",
    verdict: "clean",
    findingsSummary: "confirmed this PR never bypasses draft_gate evidence",
    nextAction: "none — informational review, no re-gate required",
  });
  // No --findings-ledger round was supplied, so no marker is rendered — the
  // exact bare-path shape the HIGH describes.
  assert.equal(isGateMachineArtifactBody(draftGateMentionBody), false);

  const preApprovalGateMentionBody = renderGateReviewCommentBody({
    gate: "review",
    headSha: "def5678",
    verdict: "clean",
    findingsSummary: "confirmed this PR never bypasses pre_approval_gate evidence",
    nextAction: "none — informational review, no re-gate required",
  });
  assert.equal(isGateMachineArtifactBody(preApprovalGateMentionBody), false);

  const comments = [
    { id: 30, body: draftGateMentionBody, updated_at: "2026-05-29T23:40:00Z" },
    { id: 31, body: preApprovalGateMentionBody, updated_at: "2026-05-29T23:41:00Z" },
  ];

  const summary = summarizeGateReviewComments(comments);
  assert.equal(summary.draft_gate, null);
  assert.equal(summary.pre_approval_gate, null);

  const markerSummary = summarizeGateReviewCommentMarkers(comments, { headSha: "abc1234" });
  assert.equal(markerSummary.draft_gate, null);
  assert.equal(markerSummary.pre_approval_gate, null);
});

test("summarizeGateReviewCommentMarkers can target the newest marker for the current gate+head pair", () => {
  const summary = summarizeGateReviewCommentMarkers([
    {
      id: 10,
      body: [
        "Gate review: draft_gate",
        "Reviewed head SHA: abc1234",
        "Verdict: clean",
      ].join("\n"),
      updated_at: "2026-05-29T20:00:00Z",
    },
    {
      id: 11,
      body: [
        "Gate review: draft_gate",
        "Reviewed head SHA: def5678",
        "Verdict: clean",
        "Findings summary: later head marker",
        "Next action: rerun gate",
      ].join("\n"),
      updated_at: "2026-05-29T21:00:00Z",
    },
  ], { headSha: "abc1234" });

  assert.equal(summary.draft_gate?.commentId, 10);
  assert.equal(summary.draft_gate?.headSha, "abc1234");
});

test("summarizeGateReviewCommentMarkers keeps newest gate+head marker even if contract fields are malformed", () => {
  const summary = summarizeGateReviewCommentMarkers([
    {
      id: 10,
      body: [
        "Gate review: draft_gate",
        "Reviewed head SHA: abc1234",
        "Verdict: clean",
        "Findings summary: no issues found",
        "Next action: mark ready for review",
      ].join("\n"),
      updated_at: "2026-05-29T20:00:00Z",
    },
    {
      id: 11,
      body: [
        "Gate review: draft_gate",
        "Reviewed head SHA: abc1234",
        "Verdict: clean",
      ].join("\n"),
      updated_at: "2026-05-29T21:00:00Z",
    },
  ]);

  assert.equal(summary.draft_gate?.commentId, 11);
  assert.equal(summary.draft_gate?.headSha, "abc1234");
  assert.equal(summary.draft_gate?.contractComplete, false);
});

test("parseDetectCheckpointEvidenceCliArgs rejects malformed arguments deterministically", () => {
  assert.throws(
    () => parseDetectCheckpointEvidenceCliArgs([]),
    /requires both --repo <owner\/name> and --pr <number>/i,
  );
  assert.throws(
    () => parseDetectCheckpointEvidenceCliArgs(["--repo", "owner/repo", "--pr", "0"]),
    /positive integer/i,
  );
  assert.throws(
    () => parseDetectCheckpointEvidenceCliArgs(["--repo", "bad slug", "--pr", "17"]),
    /match <owner\/name>/i,
  );
  assert.throws(
    () => parseDetectCheckpointEvidenceCliArgs(["--repo", "owner/repo", "--pr", "17", "--require-before-merge"]),
    /--require-before-merge has been removed/i,
  );
});

test("parseDetectCheckpointEvidenceCliArgs defaults skipFanoutLedgerCheck to false and honors --skip-fanout-ledger-check", () => {
  const defaultOpts = parseDetectCheckpointEvidenceCliArgs(["--repo", "owner/repo", "--pr", "17"]);
  assert.equal(defaultOpts.skipFanoutLedgerCheck, false);

  const opts = parseDetectCheckpointEvidenceCliArgs(["--repo", "owner/repo", "--pr", "17", "--skip-fanout-ledger-check"]);
  assert.equal(opts.skipFanoutLedgerCheck, true);
});

test("parseDetectCheckpointEvidenceCliArgs REJECTS --no-skip-fanout-ledger-check (no parseArgs negation; fail closed)", () => {
  // node:util parseArgs does NOT implement `--no-<boolean>` negation (that is a
  // commander/yargs feature). So the negation form must be rejected outright, not
  // silently treated as enabling the skip — the only way to keep full enforcement
  // is to omit the flag. This pins the fail-closed behavior on a security-gate flag.
  assert.throws(
    () => parseDetectCheckpointEvidenceCliArgs(["--repo", "owner/repo", "--pr", "17", "--no-skip-fanout-ledger-check"]),
    /Unknown argument/,
  );
});

// --- gh-less REST/GraphQL fallback (issue #1358, AC4) ---
// A session with no `gh` binary on PATH (spawn ENOENT) must still be able to read
// gate evidence given a GH_TOKEN/GITHUB_TOKEN, via the REST/GraphQL fallback.

function enoentRunChild(command) {
  return async (cmd) => {
    if (cmd === command) {
      throw Object.assign(new Error(`spawn ${command} ENOENT`), { code: "ENOENT" });
    }
    return { code: 0, stdout: "", stderr: "" };
  };
}

test("detectCheckpointEvidence falls back to the REST API when the gh binary is missing (ENOENT) given a token", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-gh-less-"));
  const originalFetch = globalThis.fetch;
  try {
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: false\n", "utf8");
    const fetchCalls = [];
    globalThis.fetch = async (url) => {
      fetchCalls.push(String(url));
      if (String(url).includes("/pulls/17") && !String(url).includes("/reviews")) {
        return { ok: true, status: 200, statusText: "OK", headers: { get: () => null }, json: async () => ({ head: { sha: "abc1234" } }) };
      }
      if (String(url).includes("/issues/17/comments")) {
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          headers: { get: () => null },
          json: async () => trustCommentFixtures([
            {
              id: 42,
              body: [
                "Gate review: draft_gate",
                "Reviewed head SHA: abc1234",
                "Verdict: clean",
                "Findings summary: no issues found",
                "Next action: mark ready for review",
              ].join("\n"),
              updated_at: "2026-05-29T21:00:00Z",
              html_url: "https://github.com/owner/repo/pull/17#issuecomment-42",
            },
            {
              id: 43,
              body: [
                "Gate review: pre_approval_gate",
                "Reviewed head SHA: abc1234",
                "Verdict: clean",
                "Findings summary: no issues found",
                "Next action: await final human approval",
              ].join("\n"),
              updated_at: "2026-05-29T22:00:00Z",
              html_url: "https://github.com/owner/repo/pull/17#issuecomment-43",
            },
          ]),
        };
      }
      if (String(url).includes("/pulls/17/reviews")) {
        return { ok: true, status: 200, statusText: "OK", headers: { get: () => null }, json: async () => [] };
      }
      throw new Error(`unexpected fetch call in test: ${url}`);
    };

    const result = await detectCheckpointEvidence(
      { repo: "owner/repo", pr: 17 },
      { env: { GH_TOKEN: "test-token" }, ghCommand: "gh", runChild: enoentRunChild("gh"), cwd: tempDir },
    );

    assert.equal(result.currentHeadSha, "abc1234");
    assert.equal(result.draftGate.verdict, "clean");
    assert.equal(result.preApprovalGate.verdict, "clean");
    assert.ok(fetchCalls.some((u) => u.includes("/pulls/17")), JSON.stringify(fetchCalls));
    assert.ok(fetchCalls.some((u) => u.includes("/issues/17/comments")), JSON.stringify(fetchCalls));
  } finally {
    globalThis.fetch = originalFetch;
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("fetchGithubReviewThreadsPayload falls back to the GraphQL REST endpoint when the gh binary is missing (ENOENT)", async () => {
  const originalFetch = globalThis.fetch;
  try {
    const fetchCalls = [];
    globalThis.fetch = async (url, options) => {
      fetchCalls.push({ url, options });
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        headers: { get: () => null },
        json: async () => ({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }),
      };
    };

    const payload = await fetchGithubReviewThreadsPayload(
      { repo: "owner/repo", pr: 17 },
      { env: { GITHUB_TOKEN: "test-token" }, ghCommand: "gh", runChild: enoentRunChild("gh") },
    );

    // The fetcher returns the merged raw thread-node array (paginated walk).
    assert.deepEqual(payload, []);
    assert.equal(fetchCalls[0].url, "https://api.github.com/graphql");
    assert.equal(JSON.parse(fetchCalls[0].options.body).variables.pr, 17);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("detectCheckpointEvidence surfaces a real gh error (not ENOENT) instead of silently falling back to REST", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-gh-real-error-"));
  try {
    const runChild = async () => ({ code: 1, stdout: "", stderr: "gh: authentication required" });
    await assert.rejects(
      () => detectCheckpointEvidence(
        { repo: "owner/repo", pr: 17 },
        { env: {}, ghCommand: "gh", runChild, cwd: tempDir },
      ),
      /gh command failed/,
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-checkpoint-evidence summarizes the newest valid live gate comments and passes pre-merge check", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-checkpoint-evidence-"));

  try {
    // Enforcement-agnostic test: opt out of the (now default-on) fan-out evidence
    // enforcement so inline clean gate comments pass the pre-merge check.
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: false\n", "utf8");
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: '{"headRefOid":"abc1234"}\n',
      },
      {
        assertArgs: ["api", "repos/owner/repo/issues/17/comments?per_page=100"],
        stdout: `${JSON.stringify([
          {
            id: 41,
            body: [
              "Gate review: draft_gate",
              "Reviewed head SHA: bcd5678",
              "Verdict: findings_present",
              "Findings summary: missing tests",
              "Next action: stay draft and fix",
            ].join("\n"),
            updated_at: "2026-05-29T20:00:00Z",
            html_url: "https://github.com/owner/repo/pull/17#issuecomment-41",
          },
          {
            id: 42,
            body: [
              "Gate review: draft_gate",
              "Reviewed head SHA: abc1234",
              "Verdict: clean",
              "Findings summary: no issues found",
              "Next action: mark ready for review",
            ].join("\n"),
            updated_at: "2026-05-29T21:00:00Z",
            html_url: "https://github.com/owner/repo/pull/17#issuecomment-42",
          },
          {
            id: 43,
            body: [
              "Gate review: pre_approval_gate",
              "Reviewed head SHA: abc1234",
              "Verdict: clean",
              "Findings summary: no issues found",
              "Next action: await final human approval",
              // pass/non-T1 so this clean pre_approval_gate verdict carries no
              // size-imposed human-approval requirement (this test is not
              // exercising the size-budget merge gate).
              "Size-budget outcome: pass",
              "Size-budget T1 slice: not touched",
              "Size-budget waiver: none",
            ].join("\n"),
            updated_at: "2026-05-29T22:00:00Z",
            html_url: "https://github.com/owner/repo/pull/17#issuecomment-43",
          },
          {
            id: 44,
            body: "not a gate comment",
            updated_at: "2026-05-29T23:00:00Z",
          },
        ])}\n`,
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"],
        stdout: "[]\n",
      },
      {
        assertArgs: ["api", "graphql"],
        stdout: JSON.stringify({
          data: { repository: { pullRequest: { reviewThreads: { nodes: [
            { id: "t1", isResolved: true, comments: { nodes: [] } },
            { id: "t2", isResolved: true, comments: { nodes: [] } }
          ] } } } }
        }) + "\n",
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], { env, cwd: tempDir });

    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    const parsed = JSON.parse(result.stdout);
    parsed.staleRunner = { ...parsed.staleRunner, filePath: "<stale-runner-file-path>", activeRun: "<active-run-or-null>", status: parsed.staleRunner.status === "fresh_runner" || parsed.staleRunner.status === "no_owner_record" ? "<stale-status>" : parsed.staleRunner.status };
    // reviews/comments are the size-budget merge gate's raw input facts
    // (comments carry full PR comment bodies); they are consumed internally
    // by buildPreMergeGateCheck but never serialized into the emitted CLI
    // output (kept bounded regardless of how many comments the PR has), so
    // they must be absent here — asserted directly by the buildPreMergeGateCheck
    // size-gate tests instead.
    assert.equal(parsed.reviews, undefined, "reviews must not be serialized into the CLI output");
    assert.equal(parsed.comments, undefined, "comments (raw comment bodies) must not be serialized into the CLI output");
    assert.deepEqual(parsed, {
      ok: true,
      repo: "owner/repo",
      pr: 17,
      currentHeadSha: "abc1234",
      draftGate: {
        visible: true,
        surface: "issue_comment",
        headSha: "abc1234",
        verdict: "clean",
        findingsSummary: "no issues found",
        nextAction: "mark ready for review",
        sizeOutcome: null,
        sizeTouchesT1: null,
        sizeWaiverGranted: null,
        sizeWaiverApprovedBy: null,
        commentId: 42,
        commentUrl: "https://github.com/owner/repo/pull/17#issuecomment-42",
        updatedAt: "2026-05-29T21:00:00Z",
      },
      preApprovalGate: {
        visible: true,
        surface: "issue_comment",
        headSha: "abc1234",
        verdict: "clean",
        findingsSummary: "no issues found",
        nextAction: "await final human approval",
        sizeOutcome: "pass",
        sizeTouchesT1: false,
        sizeWaiverGranted: false,
        sizeWaiverApprovedBy: null,
        commentId: 43,
        commentUrl: "https://github.com/owner/repo/pull/17#issuecomment-43",
        updatedAt: "2026-05-29T22:00:00Z",
      },
      draftGateMarker: {
        visible: true,
        surface: "issue_comment",
        headSha: "abc1234",
        verdict: "clean",
        findingsSummary: "no issues found",
        nextAction: "mark ready for review",
        executionMode: null,
        inlineReason: null,
        sizeOutcome: null,
        sizeTouchesT1: null,
        sizeWaiverGranted: null,
        sizeWaiverApprovedBy: null,
        contractComplete: true,
        commentId: 42,
        commentUrl: "https://github.com/owner/repo/pull/17#issuecomment-42",
        updatedAt: "2026-05-29T21:00:00Z",
      },
      preApprovalGateMarker: {
        visible: true,
        surface: "issue_comment",
        headSha: "abc1234",
        verdict: "clean",
        findingsSummary: "no issues found",
        nextAction: "await final human approval",
        executionMode: null,
        inlineReason: null,
        sizeOutcome: "pass",
        sizeTouchesT1: false,
        sizeWaiverGranted: false,
        sizeWaiverApprovedBy: null,
        contractComplete: true,
        commentId: 43,
        commentUrl: "https://github.com/owner/repo/pull/17#issuecomment-43",
        updatedAt: "2026-05-29T22:00:00Z",
      },
      draftGateSatisfied: true,
      // A small flag (never raw review/comment data) — false here because the
      // reviews fetch above succeeds.
      reviewsReadFailed: false,
      fanoutEnforcement: { required: false, gates: [] },
      preMergeGateCheck: {
        ok: true,
        failures: [],
      },
      staleRunner: {
        status: "<stale-status>",
        activeRun: "<active-run-or-null>",
        exitSignals: [],
        staleRunner: null,
        maxAgeMs: 1_800_000,
        filePath: "<stale-runner-file-path>",
      },
      staleRunnerCheck: {
        ok: true,
        failures: [],
      },
      evidenceState: EVIDENCE_STATE.SATISFIED,
    });
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

for (const enforced of [true, false]) {
test(`detect-checkpoint-evidence keeps the real fan-out verdict when a newer approval note names the gate and head SHA (fan-out enforcement ${enforced ? "on" : "off"})`, async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-checkpoint-evidence-"));

  try {
    if (!enforced) {
      await writeFile(path.join(tempDir, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: false\n", "utf8");
    }
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: '{"headRefOid":"abc1234"}\n',
      },
      {
        assertArgs: ["api", "repos/owner/repo/issues/17/comments?per_page=100"],
        stdout: `${JSON.stringify([
          {
            id: 42,
            body: [
              "### Gate review: `draft_gate`",
              "",
              "**Reviewed head SHA:** `abc1234`",
              "**Verdict:** clean",
              "**Execution mode:** fanout_fanin",
              "**Findings summary:** no issues found",
              "**Next action:** mark ready for review",
            ].join("\n"),
            updated_at: "2026-05-29T21:00:00Z",
            html_url: "https://github.com/owner/repo/pull/17#issuecomment-42",
          },
          {
            id: 43,
            body: "approve merge abc1234\n\ndraft_gate clean at abc1234",
            updated_at: "2026-05-29T22:00:00Z",
            html_url: "https://github.com/owner/repo/pull/17#issuecomment-43",
          },
          {
            id: 44,
            body: [
              "Gate review: pre_approval_gate",
              "Reviewed head SHA: abc1234",
              "Verdict: clean",
              "Findings summary: no issues found",
              "Next action: await final human approval",
              "Size-budget outcome: pass",
              "Size-budget T1 slice: not touched",
              "Size-budget waiver: none",
            ].join("\n"),
            updated_at: "2026-05-29T21:30:00Z",
            html_url: "https://github.com/owner/repo/pull/17#issuecomment-44",
          },
        ])}\n`,
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"],
        stdout: "[]\n",
      },
      {
        assertArgs: ["api", "graphql"],
        stdout: JSON.stringify({
          data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } },
        }) + "\n",
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], { env, cwd: tempDir });
    // The failure payload (enforced run) lands on stderr; the success payload on stdout.
    const parsed = JSON.parse(enforced ? result.stderr : result.stdout);
    assert.equal(parsed.preMergeGateCheck.failures.some((failure) => failure.startsWith("draft_gate") && failure.includes("inline gate verdicts")), false);
    if (enforced) {
      // The ledger failure proves enforcement saw executionMode fanout_fanin.
      assert.equal(parsed.preMergeGateCheck.failures.some((failure) => failure.includes("no findings-log ledger")), true);
    } else {
      assert.equal(parsed.draftGateMarker.commentId, 42);
      assert.equal(parsed.draftGateMarker.executionMode, "fanout_fanin");
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
}

test("detect-checkpoint-evidence --fields returns the named top-level scalars as one tab-separated line (#2163)", async () => {
  // One `--fields` call on this checkpoint-evidence surface returns the named
  // top-level scalars in a single invocation — no `node -e`, no jq
  // object-projection. Fresh stub/tempDir: the PATH gh stub advances a counter,
  // so this cannot piggyback the multi-call success test above.
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-checkpoint-evidence-fields-"));
  try {
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: false\n", "utf8");
    const env = await writeGhStub(tempDir, [
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"], stdout: '{"headRefOid":"abc1234"}\n' },
      {
        assertArgs: ["api", "repos/owner/repo/issues/17/comments?per_page=100"],
        stdout: `${JSON.stringify([
          {
            id: 42,
            body: ["Gate review: draft_gate", "Reviewed head SHA: abc1234", "Verdict: clean", "Findings summary: no issues found", "Next action: mark ready for review"].join("\n"),
            updated_at: "2026-05-29T21:00:00Z",
            html_url: "https://github.com/owner/repo/pull/17#issuecomment-42",
          },
          {
            id: 43,
            body: ["Gate review: pre_approval_gate", "Reviewed head SHA: abc1234", "Verdict: clean", "Findings summary: no issues found", "Next action: await final human approval", "Size-budget outcome: pass", "Size-budget T1 slice: not touched", "Size-budget waiver: none"].join("\n"),
            updated_at: "2026-05-29T22:00:00Z",
            html_url: "https://github.com/owner/repo/pull/17#issuecomment-43",
          },
        ])}\n`,
      },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"], stdout: "[]\n" },
      {
        assertArgs: ["api", "graphql"],
        stdout: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [{ id: "t1", isResolved: true, comments: { nodes: [] } }] } } } } }) + "\n",
      },
    ]);
    const result = await runNode(["--repo", "owner/repo", "--pr", "17", "--fields", "repo,pr,currentHeadSha"], { env, cwd: tempDir });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, "owner/repo\t17\tabc1234\n");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-checkpoint-evidence fails pre-merge check when only draft gate exists (no pre-approval)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-checkpoint-evidence-pages-"));

  try {
    // Enforcement-agnostic test (asserts the missing-pre-approval failure). Opt
    // out of the now default-on fan-out evidence enforcement.
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: false\n", "utf8");
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: '{"headRefOid":"abc1234"}\n',
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"],
        stdout: `${JSON.stringify([
          [
            {
              id: 51,
              body: "noise",
              updated_at: "2026-05-29T20:00:00Z",
            },
          ],
          [
            {
              id: 52,
              body: [
                "Gate review: draft_gate",
                "Reviewed head SHA: abc1234",
                "Verdict: clean",
                "Findings summary: no issues found",
                "Next action: mark ready for review",
              ].join("\n"),
              updated_at: "2026-05-29T21:00:00Z",
              html_url: "https://github.com/owner/repo/pull/17#issuecomment-52",
            },
          ],
        ])}\n`,
      },
      {
        assertArgs: ["api", "graphql"],
        stdout: JSON.stringify({
          data: { repository: { pullRequest: { reviewThreads: { nodes: [
            { id: "t1", isResolved: true, comments: { nodes: [] } },
            { id: "t2", isResolved: true, comments: { nodes: [] } }
          ] } } } }
        }) + "\n",
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], { env, cwd: tempDir });

    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    const payload = JSON.parse(result.stderr);
    assert.equal(payload.ok, false);
    assert.match(payload.error, /Pre-merge gate evidence check failed/i);
    assert.deepEqual(payload.preMergeGateCheck.failures, [
      "missing visible clean current-head pre_approval_gate comment",
    ]);
    // The failure JSON still names the latest trusted verdict heads for a follow-up reviewer's delta bound.
    assert.ok("headSha" in payload.draftGate && "headSha" in payload.preApprovalGate);
    assert.equal(payload.evidenceState, EVIDENCE_STATE.NOT_ESTABLISHED);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-checkpoint-evidence fails pre-merge check when only partial draft gate marker exists (no pre-approval)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-checkpoint-evidence-marker-"));

  try {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: '{"headRefOid":"abc1234"}\n',
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"],
        stdout: `${JSON.stringify([
          {
            id: 61,
            body: [
              "Gate review: draft_gate",
              "Reviewed head SHA: abc1234",
              "Verdict: clean",
            ].join("\n"),
            updated_at: "2026-05-29T21:00:00Z",
            html_url: "https://github.com/owner/repo/pull/17#issuecomment-61",
          },
        ])}\n`,
      },
      {
        assertArgs: ["api", "graphql"],
        stdout: JSON.stringify({
          data: { repository: { pullRequest: { reviewThreads: { nodes: [
            { id: "t1", isResolved: true, comments: { nodes: [] } },
            { id: "t2", isResolved: true, comments: { nodes: [] } }
          ] } } } }
        }) + "\n",
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], { env, cwd: tempDir });

    assert.equal(result.code, 1);
    const payload = JSON.parse(result.stderr);
    assert.equal(payload.ok, false);
    assert.match(payload.error, /Pre-merge gate evidence check failed/i);
    const failures = payload.preMergeGateCheck.failures;
    assert.ok(failures.some(f => f.includes("draft_gate")),
      `expected draft_gate failure in ${JSON.stringify(failures)}`);
    assert.ok(failures.some(f => f.includes("pre_approval_gate")),
      `expected pre_approval_gate failure in ${JSON.stringify(failures)}`);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});


test("detect-checkpoint-evidence always fails before merge when gate comments are missing", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-gate-review-premerge-missing-"));

  try {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: '{"headRefOid":"abc1234"}\n',
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"],
        stdout: "[]\n",
      },
      {
        assertArgs: ["api", "graphql"],
        stdout: JSON.stringify({
          data: { repository: { pullRequest: { reviewThreads: { nodes: [
            { id: "t1", isResolved: true, comments: { nodes: [] } },
            { id: "t2", isResolved: true, comments: { nodes: [] } }
          ] } } } }
        }) + "\n",
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], { env, cwd: tempDir });

    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    const payload = JSON.parse(result.stderr);
    assert.equal(payload.ok, false);
    assert.match(payload.error, /Pre-merge gate evidence check failed/i);
    assert.deepEqual(payload.preMergeGateCheck.failures, [
      "missing visible clean draft_gate comment",
      "missing visible clean current-head pre_approval_gate comment",
    ]);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-checkpoint-evidence accepts an older clean draft transition with current-head pre-approval", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-gate-review-premerge-clean-"));

  try {
    // Enforcement-agnostic test (clean inline gate comments). Opt out of the now
    // default-on fan-out evidence enforcement.
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: false\n", "utf8");
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: '{"headRefOid":"abc1234"}\n',
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"],
        stdout: `${JSON.stringify([
          {
            id: 70,
            body: [
              "Gate review: draft_gate",
              "Reviewed head SHA: bcd5678",
              "Verdict: clean",
              "Findings summary: no issues found",
              "Next action: mark ready for review",
            ].join("\n"),
            updated_at: "2026-05-29T21:00:00Z",
            html_url: "https://github.com/owner/repo/pull/17#issuecomment-70",
          },
          {
            id: 71,
            body: [
              "Gate review: pre_approval_gate",
              "Reviewed head SHA: abc1234",
              "Verdict: clean",
              "Findings summary: no issues found",
              "Next action: await final human approval",
              "Size-budget outcome: pass",
              "Size-budget T1 slice: not touched",
              "Size-budget waiver: none",
            ].join("\n"),
            updated_at: "2026-05-29T22:00:00Z",
            html_url: "https://github.com/owner/repo/pull/17#issuecomment-71",
          },
        ])}\n`,
      },
      {
        assertArgs: ["api", "graphql"],
        stdout: JSON.stringify({
          data: { repository: { pullRequest: { reviewThreads: { nodes: [
            { id: "t1", isResolved: true, comments: { nodes: [] } },
            { id: "t2", isResolved: true, comments: { nodes: [] } }
          ] } } } }
        }) + "\n",
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], { env, cwd: tempDir });

    assert.equal(result.code, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.preMergeGateCheck.ok, true);
    assert.deepEqual(payload.preMergeGateCheck.failures, []);
    assert.equal(payload.evidenceState, EVIDENCE_STATE.SATISFIED);
    assert.equal(payload.draftGate.headSha, "bcd5678");
    assert.equal(payload.preApprovalGateMarker.headSha, "abc1234");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-checkpoint-evidence fails pre-merge check when pre-approval gate is for a stale head SHA", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-gate-review-stale-head-"));

  try {
    // Hermetic: opt out of default-on fan-out enforcement so this test asserts
    // only the stale-head failure, independent of the repo's .devloops.
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: false\n", "utf8");
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: '{"headRefOid":"feed99999999"}\n',
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"],
        stdout: `${JSON.stringify([
          {
            id: 80,
            body: [
              "Gate review: draft_gate",
              "Reviewed head SHA: abcdef12345",
              "Verdict: clean",
              "Findings summary: no issues found",
              "Next action: mark ready for review",
            ].join("\n"),
            updated_at: "2026-05-29T21:00:00Z",
            html_url: "https://github.com/owner/repo/pull/17#issuecomment-80",
          },
          {
            id: 81,
            body: [
              "Gate review: pre_approval_gate",
              "Reviewed head SHA: abcdef12345",
              "Verdict: clean",
              "Findings summary: no issues found",
              "Next action: await final human approval",
            ].join("\n"),
            updated_at: "2026-05-29T22:00:00Z",
            html_url: "https://github.com/owner/repo/pull/17#issuecomment-81",
          },
        ])}\n`,
      },
      {
        assertArgs: ["api", "graphql"],
        stdout: JSON.stringify({
          data: { repository: { pullRequest: { reviewThreads: { nodes: [
            { id: "t1", isResolved: true, comments: { nodes: [] } },
            { id: "t2", isResolved: true, comments: { nodes: [] } }
          ] } } } }
        }) + "\n",
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], { env, cwd: tempDir });

    assert.equal(result.code, 1);
    const payload = JSON.parse(result.stderr);
    assert.equal(payload.ok, false);
    assert.match(payload.error, /Pre-merge gate evidence check failed/i);
    assert.deepEqual(payload.preMergeGateCheck.failures, [
      "missing visible clean current-head pre_approval_gate comment",
    ]);
    // The marker for the old head is simply invisible (filtered by exact head
    // match), so this reads as "no evidence yet for this head" — the normal
    // post-fix-commit gap — not a violation.
    assert.equal(payload.evidenceState, EVIDENCE_STATE.NOT_ESTABLISHED);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-checkpoint-evidence reports gh failures deterministically", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-checkpoint-evidence-fail-"));

  try {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"],
        stderr: "boom\n",
        exitCode: 1,
      },
      {
        assertArgs: ["api", "graphql"],
        stdout: JSON.stringify({
          data: { repository: { pullRequest: { reviewThreads: { nodes: [
            { id: "t1", isResolved: true, comments: { nodes: [] } },
            { id: "t2", isResolved: true, comments: { nodes: [] } }
          ] } } } }
        }) + "\n",
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], { env, cwd: tempDir });

    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.match(JSON.parse(result.stderr).error, /gh command failed: boom/i);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});


test("detect-checkpoint-evidence fails pre-merge with unresolved review threads via CLI", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-gate-review-unresolved-"));

  try {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: '{"headRefOid":"abc1234"}\n',
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"],
        stdout: JSON.stringify([
          {
            id: 90,
            body: [
              "Gate review: draft_gate",
              "Reviewed head SHA: bcd5678",
              "Verdict: clean",
              "Findings summary: no issues found",
              "Next action: mark ready for review",
            ].join("\n"),
            updated_at: "2026-05-29T21:00:00Z",
            html_url: "https://github.com/owner/repo/pull/17#issuecomment-90",
          },
          {
            id: 91,
            body: [
              "Gate review: pre_approval_gate",
              "Reviewed head SHA: abc1234",
              "Verdict: clean",
              "Findings summary: no issues found",
              "Next action: await final human approval",
            ].join("\n"),
            updated_at: "2026-05-29T22:00:00Z",
            html_url: "https://github.com/owner/repo/pull/17#issuecomment-91",
          },
        ]) + "\n",
      },
      {
        assertArgs: ["api", "graphql"],
        stdout: JSON.stringify({
          data: { repository: { pullRequest: { reviewThreads: { nodes: [
            { id: "t1", isResolved: true, comments: { nodes: [] } },
            { id: "t2", isResolved: false, comments: { nodes: [] } }
          ] } } } }
        }) + "\n",
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], { env, cwd: tempDir });

    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    const payload = JSON.parse(result.stderr);
    assert.equal(payload.ok, false);
    assert.match(payload.error, /Pre-merge gate evidence check failed/i);
    assert.ok(
      payload.preMergeGateCheck.failures.some((f) => f.includes("unresolved review threads present")),
      "expected unresolved thread failure in " + JSON.stringify(payload.preMergeGateCheck.failures)
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-checkpoint-evidence fails pre-merge when graphql review-thread fetch fails via CLI", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-gate-review-graphql-fail-"));

  try {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: '{"headRefOid":"abc1234"}\n',
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"],
        stdout: JSON.stringify([
          {
            id: 92,
            body: [
              "Gate review: draft_gate",
              "Reviewed head SHA: bcd5678",
              "Verdict: clean",
              "Findings summary: no issues found",
              "Next action: mark ready for review",
            ].join("\n"),
            updated_at: "2026-05-29T21:00:00Z",
            html_url: "https://github.com/owner/repo/pull/17#issuecomment-92",
          },
          {
            id: 93,
            body: [
              "Gate review: pre_approval_gate",
              "Reviewed head SHA: abc1234",
              "Verdict: clean",
              "Findings summary: no issues found",
              "Next action: await final human approval",
            ].join("\n"),
            updated_at: "2026-05-29T22:00:00Z",
            html_url: "https://github.com/owner/repo/pull/17#issuecomment-93",
          },
        ]) + "\n",
      },
      {
        assertArgs: ["api", "graphql"],
        stderr: "graphql error\n",
        exitCode: 1,
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], { env, cwd: tempDir });

    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    const payload = JSON.parse(result.stderr);
    assert.equal(payload.ok, false);
    assert.match(payload.error, /Pre-merge gate evidence check failed/i);
    assert.ok(
      payload.preMergeGateCheck.failures.some((f) => f.includes("could not fetch review thread state")),
      "expected fetch failure in " + JSON.stringify(payload.preMergeGateCheck.failures)
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});


test("buildPreMergeGateCheck fails with non-zero unresolved thread count", () => {
  const evidence = {
    currentHeadSha: "abc1234",
    draftGate: { visible: true, verdict: "clean" },
    preApprovalGateMarker: { visible: true, contractComplete: true, verdict: "clean", headSha: "abc1234", sizeOutcome: "pass", sizeTouchesT1: false },
  };

  const result = buildPreMergeGateCheck(evidence, 3);
  assert.equal(result.ok, false);
  assert.deepEqual(result.failures, [
    "unresolved review threads present (3); must resolve all threads before merge",
  ]);
});

test("buildPreMergeGateCheck fails with sentinel -1 (API fetch failure)", () => {
  const evidence = {
    currentHeadSha: "abc1234",
    draftGate: { visible: true, verdict: "clean" },
    preApprovalGateMarker: { visible: true, contractComplete: true, verdict: "clean", headSha: "abc1234", sizeOutcome: "pass", sizeTouchesT1: false },
  };

  const result = buildPreMergeGateCheck(evidence, -1);
  assert.equal(result.ok, false);
  assert.deepEqual(result.failures, [
    "could not fetch review thread state from GitHub API; re-run gate evidence check when API connectivity is restored",
  ]);
});

test("buildPreMergeGateCheck passes with zero unresolved threads", () => {
  const evidence = {
    currentHeadSha: "abc1234",
    draftGate: { visible: true, verdict: "clean" },
    preApprovalGateMarker: { visible: true, contractComplete: true, verdict: "clean", headSha: "abc1234", sizeOutcome: "pass", sizeTouchesT1: false },
  };

  const result = buildPreMergeGateCheck(evidence, 0);
  assert.equal(result.ok, true);
  assert.deepEqual(result.failures, []);
});

// #2354 AC4: at the round-cap-clean state, evaluatePrGateCoordination's
// draftGateAlreadySatisfied flag must agree with buildPreMergeGateCheck's
// independent draft-gate verdict — no draft_gate comment fails both closed,
// a clean draft_gate comment satisfies both. The round cap must never make
// these two evaluators disagree.
for (const row of [
  { name: "no draft_gate comment", lifecycleState: STATE.ROUND_CAP_CLEAN_FALLBACK, sameHeadCleanConverged: false, draftGateEvidence: { visible: false, verdict: null, headSha: null } },
  { name: "clean draft_gate comment", lifecycleState: STATE.ROUND_CAP_CLEAN_FALLBACK, sameHeadCleanConverged: false, draftGateEvidence: { visible: true, verdict: "clean", headSha: "7e0e303b" } },
  // The READY_TO_REREQUEST_REVIEW branch (sameHeadCleanConverged true, at the
  // round cap, clean pre_approval evidence) used to force
  // draftGateAlreadySatisfied true even with no draft_gate evidence, while
  // buildPreMergeGateCheck independently reported the comment missing — the
  // two evaluators disagreed. Both must now agree false/not-satisfied.
  { name: "ready-to-rerequest-review at the round cap, no draft_gate comment", lifecycleState: STATE.READY_TO_REREQUEST_REVIEW, sameHeadCleanConverged: true, draftGateEvidence: { visible: false, verdict: null, headSha: null } },
]) {
  test(`round-cap-clean state: evaluator draftGateAlreadySatisfied agrees with detect-checkpoint-evidence (${row.name}) (#2354)`, () => {
    const { draftGateEvidence } = row;
    const cleanEvidenceExists = draftGateEvidence.visible && draftGateEvidence.verdict === "clean";
    const coordination = evaluatePrGateCoordination({
      pr: 2354,
      currentHeadSha: "abc1234deadbeef",
      prDraft: false,
      lifecycleState: row.lifecycleState,
      loopDisposition: DISPOSITION.CLEAN_CONVERGED,
      sameHeadCleanConverged: row.sameHeadCleanConverged,
      ciStatus: "success",
      copilotReviewRoundCount: 5,
      maxCopilotRounds: 5,
      draftGate: draftGateEvidence,
      draftGateMarker: draftGateEvidence,
      preApprovalGate: { visible: true, headSha: "abc1234", verdict: "clean" },
      preApprovalGateMarker: { visible: true, headSha: "abc1234", verdict: "clean", contractComplete: true },
    });

    const preMergeGateCheck = buildPreMergeGateCheck({
      currentHeadSha: "abc1234",
      draftGate: draftGateEvidence,
      preApprovalGateMarker: { visible: true, contractComplete: true, verdict: "clean", headSha: "abc1234", sizeOutcome: "pass", sizeTouchesT1: false },
    }, 0);

    assert.equal(coordination.draftGateAlreadySatisfied, cleanEvidenceExists);
    assert.equal(
      preMergeGateCheck.failures.includes("missing visible clean draft_gate comment"),
      !cleanEvidenceExists,
    );
    // Both evaluators must reach the same overall draft-gate verdict.
    assert.equal(coordination.draftGateAlreadySatisfied, preMergeGateCheck.failures.length === 0);
  });
}

// --- coerceUnresolvedThreadCount (#2310: unknown thread state must fail closed, not read as 0) ---

test("coerceUnresolvedThreadCount returns -1 (unknown, fails closed) for missing/malformed unresolvedThreads", () => {
  assert.equal(coerceUnresolvedThreadCount(null), -1);
  assert.equal(coerceUnresolvedThreadCount({}), -1);
  assert.equal(coerceUnresolvedThreadCount({ summary: {} }), -1);
  assert.equal(coerceUnresolvedThreadCount({ summary: { unresolvedThreads: undefined } }), -1);
  assert.equal(coerceUnresolvedThreadCount({ summary: { unresolvedThreads: null } }), -1);
  assert.equal(coerceUnresolvedThreadCount({ summary: { unresolvedThreads: "3" } }), -1);
  assert.equal(coerceUnresolvedThreadCount({ summary: { unresolvedThreads: NaN } }), -1);
  assert.equal(coerceUnresolvedThreadCount({ summary: { unresolvedThreads: -2 } }), -1);
});

test("coerceUnresolvedThreadCount passes a genuine zero through unchanged (does not fail closed)", () => {
  assert.equal(coerceUnresolvedThreadCount({ summary: { unresolvedThreads: 0 } }), 0);
});

test("coerceUnresolvedThreadCount passes a genuine non-zero integer count through unchanged", () => {
  assert.equal(coerceUnresolvedThreadCount({ summary: { unresolvedThreads: 2 } }), 2);
});

test("buildPreMergeGateCheck: an unknown thread payload (coerced to -1) fails closed with the fetch-failure message, never a silent pass", () => {
  const result = buildPreMergeGateCheck(cleanEvidence(), coerceUnresolvedThreadCount({ summary: {} }));
  assert.equal(result.ok, false);
  assert.ok(
    result.failures.some((f) => f.includes("could not fetch review thread state")),
    "expected fetch-failure message in " + JSON.stringify(result.failures)
  );
});

test("buildPreMergeGateCheck: a genuine zero unresolvedThreads (coerced to 0) passes the thread gate", () => {
  const result = buildPreMergeGateCheck(cleanEvidence(), coerceUnresolvedThreadCount({ summary: { unresolvedThreads: 0 } }));
  assert.equal(result.ok, true);
  assert.deepEqual(result.failures, []);
});

// Raw-boundary integration (#2310 reviewer follow-up): proves the fail-closed
// contract end to end against the REAL parseReviewThreads boundary, not just
// against hand-built parsed shapes. A malformed live payload must throw at
// parseReviewThreads (so main()'s catch records -1, never a silent 0); a
// well-formed but EMPTY live payload must parse to a genuine 0 and pass.
test("raw-boundary: malformed live review-thread payload fails closed end-to-end; a well-formed empty payload is a genuine zero that passes", () => {
  assert.throws(() => parseReviewThreads({ unexpected: "shape" }), /Could not find review threads/);
  assert.throws(() => parseReviewThreads(42), /Could not find review threads/);

  assert.equal(coerceUnresolvedThreadCount({ summary: { totalThreads: 0 } }), -1);

  const unknown = buildPreMergeGateCheck(cleanEvidence(), -1);
  assert.equal(unknown.ok, false);
  assert.ok(
    unknown.failures.some((f) => /could not fetch review thread state/.test(f)),
    JSON.stringify(unknown.failures),
  );

  const wellFormedEmpty = buildPreMergeGateCheck(
    cleanEvidence(),
    coerceUnresolvedThreadCount(parseReviewThreads({ reviewThreads: { nodes: [] } })),
  );
  assert.equal(wellFormedEmpty.ok, true);
  assert.deepEqual(wellFormedEmpty.failures, []);
});

function cleanEvidence() {
  return {
    currentHeadSha: "abc1234",
    draftGate: { visible: true, verdict: "clean" },
    // pass/non-T1 by default so this "everything is clean" fixture carries no
    // size-imposed approval requirement; individual size-gate tests below
    // override sizeOutcome/sizeTouchesT1 to exercise the escalated/absent paths.
    preApprovalGateMarker: { visible: true, contractComplete: true, verdict: "clean", headSha: "abc1234", sizeOutcome: "pass", sizeTouchesT1: false },
  };
}

// --- Size-budget merge gate consultation (AC2, AC3, AC4, AC5) ---

test("buildPreMergeGateCheck: escalate sizeOutcome with no human APPROVED review fails (AC2, AC3)", () => {
  const evidence = cleanEvidence();
  evidence.preApprovalGateMarker.sizeOutcome = "escalate";
  const result = buildPreMergeGateCheck(evidence, 0, null);
  assert.equal(result.ok, false);
  assert.ok(
    result.failures.some((f) => f.includes("size-budget requires a human APPROVED review")),
    JSON.stringify(result.failures),
  );
});

test("buildPreMergeGateCheck: escalate sizeOutcome with a human APPROVED review and 0 unresolved CHANGES_REQUESTED passes (AC3)", () => {
  const evidence = cleanEvidence();
  evidence.preApprovalGateMarker.sizeOutcome = "escalate";
  evidence.reviews = [{ login: "alice", state: "APPROVED", commit_id: "abc1234", trusted: true }];
  const result = buildPreMergeGateCheck(evidence, 0, null);
  assert.equal(result.ok, true, JSON.stringify(result.failures));
});

test("buildPreMergeGateCheck: an unstamped APPROVED review or approve-merge comment never satisfies the size gate (ADR 0248 fail closed)", () => {
  for (const patch of [
    { reviews: [{ login: "alice", state: "APPROVED", commit_id: "abc1234" }] },
    { comments: [{ login: "carol", body: "approve merge abc1234", type: "User" }] },
  ]) {
    const evidence = cleanEvidence();
    evidence.preApprovalGateMarker.sizeOutcome = "escalate";
    Object.assign(evidence, patch);
    assert.equal(buildPreMergeGateCheck(evidence, 0, null).ok, false);
  }
});

test("buildPreMergeGateCheck: sizeTouchesT1 true with no APPROVED review fails, even on a pass outcome (remaps sizeTouchesT1 -> touchesT1) (AC2, AC3)", () => {
  const evidence = cleanEvidence();
  evidence.preApprovalGateMarker.sizeTouchesT1 = true;
  const result = buildPreMergeGateCheck(evidence, 0, null);
  assert.equal(result.ok, false);
  assert.ok(
    result.failures.some((f) => f.includes("size-budget requires a human APPROVED review")),
    JSON.stringify(result.failures),
  );
});

test("buildPreMergeGateCheck: pass sizeOutcome + sizeTouchesT1 false passes without any human review (AC3 no false positive)", () => {
  const result = buildPreMergeGateCheck(cleanEvidence(), 0, null);
  assert.equal(result.ok, true, JSON.stringify(result.failures));
});

test("buildPreMergeGateCheck: null sizeOutcome/sizeTouchesT1 (absent size evidence) fails closed (AC4)", () => {
  const evidence = cleanEvidence();
  evidence.preApprovalGateMarker.sizeOutcome = null;
  evidence.preApprovalGateMarker.sizeTouchesT1 = null;
  const result = buildPreMergeGateCheck(evidence, 0, null);
  assert.equal(result.ok, false);
  assert.ok(
    result.failures.some((f) => f.includes("size-budget requires a human APPROVED review")),
    JSON.stringify(result.failures),
  );
});

test("buildPreMergeGateCheck: ill-typed sizeOutcome/sizeTouchesT1 fails closed (AC4)", () => {
  const evidence = cleanEvidence();
  evidence.preApprovalGateMarker.sizeOutcome = "not-a-real-outcome";
  evidence.preApprovalGateMarker.sizeTouchesT1 = "yes";
  const result = buildPreMergeGateCheck(evidence, 0, null);
  assert.equal(result.ok, false);
  assert.ok(
    result.failures.some((f) => f.includes("size-budget requires a human APPROVED review")),
    JSON.stringify(result.failures),
  );
});

test("buildPreMergeGateCheck: an unresolved human CHANGES_REQUESTED alongside an APPROVED still fails (AC2 unresolved-CR guard)", () => {
  const evidence = cleanEvidence();
  evidence.preApprovalGateMarker.sizeOutcome = "escalate";
  evidence.reviews = [
    { login: "alice", state: "APPROVED", commit_id: "abc1234" },
    { login: "bob", state: "CHANGES_REQUESTED", commit_id: "abc1234" },
  ];
  const result = buildPreMergeGateCheck(evidence, 0, null);
  assert.equal(result.ok, false);
  assert.ok(
    result.failures.some((f) => f.includes("size-budget requires a human APPROVED review")),
    JSON.stringify(result.failures),
  );
});

test("buildPreMergeGateCheck: a solo-owner PR clears the gate via a head-pinned \"approve merge <headSha>\" comment even with no APPROVED review (AC5)", () => {
  const evidence = cleanEvidence();
  evidence.preApprovalGateMarker.sizeOutcome = "escalate";
  evidence.comments = [{ login: "carol", body: "approve merge abc1234", type: "User", trusted: true }];
  const result = buildPreMergeGateCheck(evidence, 0, null, null, { env: NO_APPROVAL_KEY_ENV });
  assert.equal(result.ok, true, JSON.stringify(result.failures));
});

test("buildPreMergeGateCheck: --patch-id lets a patch-id approve-merge comment clear the size gate", () => {
  const patchId = "c".repeat(40);
  const evidence = cleanEvidence();
  evidence.preApprovalGateMarker.sizeOutcome = "escalate";
  evidence.comments = [{ login: "carol", body: `approve merge ${"b".repeat(40)} patch-id ${patchId}`, type: "User", trusted: true }];
  assert.equal(buildPreMergeGateCheck(evidence, 0, null).ok, false, "refused without a patch-id");
  assert.equal(buildPreMergeGateCheck(evidence, 0, null, null, { patchId, env: NO_APPROVAL_KEY_ENV }).ok, true);
  assert.equal(parseDetectCheckpointEvidenceCliArgs(["--repo", "owner/repo", "--pr", "17", "--patch-id", patchId]).patchId, patchId);
});

test("parse: --patch-id accepts 40 hex in either case and rejects anything else", () => {
  const base = ["--repo", "owner/repo", "--pr", "17", "--patch-id"];
  for (const ok of ["0123456789abcdef0123456789abcdef01234567", "0123456789ABCDEF0123456789ABCDEF01234567"]) {
    assert.equal(parseDetectCheckpointEvidenceCliArgs([...base, ok]).patchId, ok);
  }
  for (const bad of ["c0ffee", "", "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef", "zz23456789abcdef0123456789abcdef01234567"]) {
    assert.throws(() => parseDetectCheckpointEvidenceCliArgs([...base, bad]));
  }
});

test("buildPreMergeGateCheck: a bot-authored \"approve merge <headSha>\" comment never satisfies the gate (AC5 fail-closed)", () => {
  const evidence = cleanEvidence();
  evidence.preApprovalGateMarker.sizeOutcome = "escalate";
  evidence.comments = [{ login: "some-bot[bot]", body: "approve merge abc1234", type: "Bot" }];
  const result = buildPreMergeGateCheck(evidence, 0, null);
  assert.equal(result.ok, false);
  assert.ok(
    result.failures.some((f) => f.includes("size-budget requires a human APPROVED review")),
    JSON.stringify(result.failures),
  );
});

test("buildPreMergeGateCheck: a reviews-read failure fails closed even with a head-pinned \"approve merge <headSha>\" comment (escalated/T1, #2181 fail-open regression)", () => {
  // Without the reviewsReadFailed fail-closed handling, an unreadable review
  // stream reads as "zero reviews" — countUnresolvedHumanChangesRequested([])
  // is 0, so a genuine unresolved CHANGES_REQUESTED on that unreadable stream
  // could never be seen, and the comment-marker approval alone would clear
  // an escalated/T1 gate it must not clear.
  const evidence = cleanEvidence();
  evidence.preApprovalGateMarker.sizeOutcome = "escalate";
  evidence.reviewsReadFailed = true;
  evidence.comments = [{ login: "carol", body: "approve merge abc1234", type: "User" }];
  const result = buildPreMergeGateCheck(evidence, 0, null);
  assert.equal(result.ok, false);
  assert.ok(
    result.failures.some((f) => f.includes("PR reviews could not be read")),
    JSON.stringify(result.failures),
  );
});

test("buildPreMergeGateCheck: reviewsReadFailed adds no failure when the size outcome carries no approval requirement (pass, non-T1)", () => {
  const evidence = cleanEvidence();
  evidence.reviewsReadFailed = true;
  const result = buildPreMergeGateCheck(evidence, 0, null);
  assert.equal(result.ok, true, JSON.stringify(result.failures));
});

test("buildPreMergeGateCheck: a stale-head APPROVED review (commit_id != currentHeadSha) never clears the size gate (AC2/AC3 fail-closed)", () => {
  const evidence = cleanEvidence();
  evidence.preApprovalGateMarker.sizeOutcome = "escalate";
  evidence.reviews = [{ login: "alice", state: "APPROVED", commit_id: "stale0000" }];
  const result = buildPreMergeGateCheck(evidence, 0, null);
  assert.equal(result.ok, false, JSON.stringify(result.failures));
  assert.ok(
    result.failures.some((f) => f.includes("size-budget requires a human APPROVED review")),
    JSON.stringify(result.failures),
  );
});

test("buildPreMergeGateCheck with no/disabled enforcement descriptor ignores executionMode", () => {
  // No fanoutEnforcement argument (or { required: false }) => enforcement skipped.
  const result = buildPreMergeGateCheck(cleanEvidence(), 0, null);
  assert.equal(result.ok, true);
  assert.deepEqual(result.failures, []);

  // Explicit not-required descriptor also preserves behavior.
  const result2 = buildPreMergeGateCheck(cleanEvidence(), 0, null, { required: false, gates: [] });
  assert.equal(result2.ok, true);
  assert.deepEqual(result2.failures, []);
});

test("buildPreMergeGateCheck fails closed when requireFanoutEvidence and executionMode is inline_single_agent", () => {
  const result = buildPreMergeGateCheck(cleanEvidence(), 0, null, {
    required: true,
    gates: [
      { name: "pre_approval_gate", executionMode: "inline_single_agent", ledgerPath: "tmp/x.json", ledgerExists: true },
    ],
  });
  assert.equal(result.ok, false);
  assert.ok(
    result.failures.some((f) => f.includes("pre_approval_gate") && f.includes("inline_single_agent")),
    JSON.stringify(result.failures),
  );
});

test("buildPreMergeGateCheck fails closed when requireFanoutEvidence and ledger is missing", () => {
  const result = buildPreMergeGateCheck(cleanEvidence(), 0, null, {
    required: true,
    gates: [
      { name: "pre_approval_gate", executionMode: "fanout_fanin", ledgerPath: "tmp/gate-findings/o-r/pr-17/pre_approval_gate-abc1234.json", ledgerExists: false },
    ],
  });
  assert.equal(result.ok, false);
  assert.ok(
    result.failures.some((f) => f.includes("no findings-log ledger") && f.includes("pre_approval_gate-abc1234.json")),
    JSON.stringify(result.failures),
  );
});

test("buildPreMergeGateCheck passes when requireFanoutEvidence and executionMode is fanout_fanin with ledger present", () => {
  const result = buildPreMergeGateCheck(cleanEvidence(), 0, null, {
    required: true,
    gates: [
      { name: "draft_gate", executionMode: "fanout_fanin", ledgerPath: "tmp/a.json", ledgerExists: true },
      { name: "pre_approval_gate", executionMode: "fanout_fanin", ledgerPath: "tmp/b.json", ledgerExists: true },
    ],
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.failures, []);
});

// --- skipFanoutLedgerCheck: remote-verifier mode (issue #1358) ---
// A stateless remote verifier (the gate-evidence CI check; a gh-less API session)
// never has the gitignored, worktree-local tmp/gate-findings ledger on disk. This
// mode skips ONLY the ledger/provenance/angle-coverage layer, keeping the
// comment-derived executionMode/inlineReason check (and the light-mode inline
// exception) enforced exactly as before.

test("buildPreMergeGateCheck skipFanoutLedgerCheck: PASSES a fanout_fanin verdict with a missing ledger (ledger not remotely verifiable)", () => {
  const result = buildPreMergeGateCheck(cleanEvidence(), 0, null, {
    required: true,
    gates: [
      { name: "pre_approval_gate", executionMode: "fanout_fanin", ledgerPath: "tmp/gate-findings/o-r/pr-17/pre_approval_gate-abc1234.json", ledgerExists: false },
    ],
  }, { skipFanoutLedgerCheck: true });
  assert.equal(result.ok, true);
  assert.deepEqual(result.failures, []);
});

test("buildPreMergeGateCheck skipFanoutLedgerCheck: still FAILS an inline_single_agent verdict that is not light-accepted", () => {
  const result = buildPreMergeGateCheck(cleanEvidence(), 0, null, {
    required: true,
    gates: [
      { name: "pre_approval_gate", executionMode: "inline_single_agent", ledgerPath: "tmp/x.json", ledgerExists: false },
    ],
  }, { skipFanoutLedgerCheck: true });
  assert.equal(result.ok, false);
  assert.ok(
    result.failures.some((f) => f.includes("pre_approval_gate") && f.includes("inline_single_agent")),
    JSON.stringify(result.failures),
  );
});

test("buildPreMergeGateCheck skipFanoutLedgerCheck: still respects the light-mode inline exception without requiring a ledger", () => {
  const result = buildPreMergeGateCheck(cleanEvidence(), 0, null, {
    required: true,
    lightMode: true,
    hasFullLabel: false,
    gates: [
      {
        name: "pre_approval_gate",
        executionMode: "inline_single_agent",
        inlineReason: "docs-only micro change",
        scopeUnderThreshold: true,
        ledgerPath: "tmp/x.json",
        ledgerExists: false,
      },
    ],
  }, { skipFanoutLedgerCheck: true });
  assert.equal(result.ok, true);
  assert.deepEqual(result.failures, []);
});

test("buildPreMergeGateCheck skipFanoutLedgerCheck: also skips requireFanoutProvenance/angle-coverage failures", () => {
  const result = buildPreMergeGateCheck(cleanEvidence(), 0, null, {
    required: true,
    requireProvenance: true,
    gates: [
      { name: "pre_approval_gate", executionMode: "fanout_fanin", ledgerPath: "tmp/b.json", ledgerExists: false, provenance: null, mandatoryAngles: ["scope"], anglePool: ["scope", "safety"] },
    ],
  }, { skipFanoutLedgerCheck: true });
  assert.equal(result.ok, true);
  assert.deepEqual(result.failures, []);
});

// AC1/AC2 "unaffected by the skip flag": --skip-fanout-ledger-check drops ONLY the
// ledger/provenance/angle-coverage layer. The remotely-verifiable preconditions —
// a clean draft_gate and a clean CURRENT-head pre_approval_gate — must still fail
// closed under the flag, so a future refactor that hoisted the skip short-circuit
// above those checks (silently reopening the exact API-driven bypass #1358 closes)
// would flip these assertions instead of leaving every skip test green on clean input.
test("buildPreMergeGateCheck skipFanoutLedgerCheck: still FAILS when the draft_gate verdict is missing", () => {
  const evidence = {
    currentHeadSha: "abc1234",
    draftGate: { visible: false },
    preApprovalGateMarker: { visible: true, contractComplete: true, verdict: "clean", headSha: "abc1234" },
  };
  const result = buildPreMergeGateCheck(evidence, 0, null, {
    required: true,
    gates: [
      { name: "pre_approval_gate", executionMode: "fanout_fanin", ledgerPath: "tmp/b.json", ledgerExists: false },
    ],
  }, { skipFanoutLedgerCheck: true });
  assert.equal(result.ok, false);
  assert.ok(
    result.failures.some((f) => f.includes("draft_gate")),
    JSON.stringify(result.failures),
  );
});

test("buildPreMergeGateCheck skipFanoutLedgerCheck: still FAILS when the pre_approval_gate is for a stale head", () => {
  const evidence = {
    currentHeadSha: "abc1234",
    draftGate: { visible: true, verdict: "clean" },
    preApprovalGateMarker: { visible: true, contractComplete: true, verdict: "clean", headSha: "stale999" },
  };
  const result = buildPreMergeGateCheck(evidence, 0, null, {
    required: true,
    gates: [
      { name: "pre_approval_gate", executionMode: "fanout_fanin", ledgerPath: "tmp/b.json", ledgerExists: false },
    ],
  }, { skipFanoutLedgerCheck: true });
  assert.equal(result.ok, false);
  assert.ok(
    result.failures.some((f) => f.includes("current-head pre_approval_gate")),
    JSON.stringify(result.failures),
  );
});

// --- Fan-out provenance enforcement (AC2, gates.requireFanoutProvenance) ---

test("buildPreMergeGateCheck with requireProvenance ON passes when ledger records distinctReviewers >= floor", () => {
  const result = buildPreMergeGateCheck(cleanEvidence(), 0, null, {
    required: true,
    requireProvenance: true,
    gates: [
      { name: "pre_approval_gate", executionMode: "fanout_fanin", ledgerPath: "tmp/b.json", ledgerExists: true, provenance: { distinctReviewers: 2, perAngle: [{ angle: "scope", reviewer: "review-a" }, { angle: "safety", reviewer: "review-b" }] } },
    ],
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.failures, []);
});

test("buildPreMergeGateCheck with requireProvenance ON fails closed when provenance is absent", () => {
  const result = buildPreMergeGateCheck(cleanEvidence(), 0, null, {
    required: true,
    requireProvenance: true,
    gates: [
      { name: "pre_approval_gate", executionMode: "fanout_fanin", ledgerPath: "tmp/b.json", ledgerExists: true, provenance: null },
    ],
  });
  assert.equal(result.ok, false);
  assert.ok(
    result.failures.some((f) => f.includes("requireFanoutProvenance") && f.includes("route to conductor")),
    JSON.stringify(result.failures),
  );
});

test("buildPreMergeGateCheck with requireProvenance ON fails closed when distinctReviewers < floor", () => {
  const result = buildPreMergeGateCheck(cleanEvidence(), 0, null, {
    required: true,
    requireProvenance: true,
    gates: [
      { name: "pre_approval_gate", executionMode: "fanout_fanin", ledgerPath: "tmp/b.json", ledgerExists: true, provenance: { distinctReviewers: 1, perAngle: [{ angle: "scope", reviewer: "review-a" }] } },
    ],
  });
  assert.equal(result.ok, false);
  assert.ok(
    result.failures.some((f) => f.includes("requireFanoutProvenance") && f.includes("got 1")),
    JSON.stringify(result.failures),
  );
});

// --- Reader floor scales with the fresh-angle count (#1431) ---

test("buildPreMergeGateCheck accepts one reviewer for a single size-tier unit and still requires two without a corroborated tier bound", () => {
  const gate = (extra) => ({
    name: "pre_approval_gate",
    executionMode: "fanout_fanin",
    ledgerPath: "tmp/b.json",
    ledgerExists: true,
    resolvedGroups: [{ name: "g", angles: ["scope", "safety"] }],
    ...extra,
    provenance: {
      distinctReviewers: 1,
      unitBound: 10,
      dispatchUnits: [{ name: "g", angles: ["scope", "safety"] }],
      perAngle: [
        { angle: "scope", reviewer: "review-a", group: "g" },
        { angle: "safety", reviewer: "review-a", group: "g" },
      ],
    },
  });
  const check = (g) => buildPreMergeGateCheck(cleanEvidence(), 0, null, { required: true, requireProvenance: true, gates: [g] });
  const floorFailures = (r) => r.failures.filter((f) => f.includes("need provenance.distinctReviewers"));
  const packed = check(gate({ contextUnitBound: { bounds: [10], tiered: false } }));
  assert.deepEqual(packed.failures, []);
  assert.equal(packed.ok, true);
  assert.equal(floorFailures(check(gate({ contextUnitBound: { bounds: [5], tiered: false } }))).length, 1);
});

test("buildPreMergeGateCheck with requireProvenance ON fails closed when distinctReviewers < scaled fresh-angle floor", () => {
  const result = buildPreMergeGateCheck(cleanEvidence(), 0, null, {
    required: true,
    requireProvenance: true,
    gates: [
      {
        name: "pre_approval_gate",
        executionMode: "fanout_fanin",
        ledgerPath: "tmp/b.json",
        ledgerExists: true,
        // 3 fresh angles but only 2 distinct reviewer identities — the floor
        // scales to max(FANOUT_PROVENANCE_MIN_REVIEWERS, 3) = 3.
        provenance: {
          distinctReviewers: 2,
          perAngle: [
            { angle: "scope", reviewer: "review-a" },
            { angle: "safety", reviewer: "review-b" },
            { angle: "coverage", reviewer: "review-a" },
          ],
        },
      },
    ],
  });
  assert.equal(result.ok, false);
  assert.ok(
    result.failures.some((f) => f.includes("requireFanoutProvenance") && f.includes("need provenance.distinctReviewers >= 3") && f.includes("got 2")),
    JSON.stringify(result.failures),
  );
});

test("buildPreMergeGateCheck with requireProvenance ON rejects a PADDED ledger even when the cardinality floor is met", () => {
  // 3 distinct identities >= 3 distinct fresh angles satisfies the cardinality
  // floor, but reviewer "review-a" still covers two fresh angles — the read
  // path must re-validate the per-identity pairing because the ledger is a
  // worktree-local file the write-time floor may never have seen.
  const result = buildPreMergeGateCheck(cleanEvidence(), 0, null, {
    required: true,
    requireProvenance: true,
    gates: [
      {
        name: "pre_approval_gate",
        executionMode: "fanout_fanin",
        ledgerPath: "tmp/b.json",
        ledgerExists: true,
        provenance: {
          distinctReviewers: 3,
          perAngle: [
            { angle: "scope", reviewer: "review-a" },
            { angle: "safety", reviewer: "review-a" },
            { angle: "scope", reviewer: "review-b" },
            { angle: "coverage", reviewer: "review-c" },
          ],
        },
      },
    ],
  });
  assert.equal(result.ok, false);
  assert.ok(
    result.failures.some((f) => f.includes("one-scoped-reviewer-per-angle") && f.includes('reviewer "review-a"')),
    JSON.stringify(result.failures),
  );
});

test("buildPreMergeGateCheck with requireProvenance ON passes a compliant ledger at the scaled fresh-angle floor", () => {
  const result = buildPreMergeGateCheck(cleanEvidence(), 0, null, {
    required: true,
    requireProvenance: true,
    gates: [
      {
        name: "pre_approval_gate",
        executionMode: "fanout_fanin",
        ledgerPath: "tmp/b.json",
        ledgerExists: true,
        provenance: {
          distinctReviewers: 3,
          perAngle: [
            { angle: "scope", reviewer: "review-a" },
            { angle: "safety", reviewer: "review-b" },
            { angle: "coverage", reviewer: "review-c" },
          ],
        },
      },
    ],
  });
  assert.equal(result.ok, true, JSON.stringify(result.failures));
});

test("buildPreMergeGateCheck with requireProvenance ON: a carried angle does not inflate the fresh-angle floor", () => {
  const result = buildPreMergeGateCheck(cleanEvidence(), 0, null, {
    required: true,
    requireProvenance: true,
    gates: [
      {
        name: "pre_approval_gate",
        executionMode: "fanout_fanin",
        ledgerPath: "tmp/b.json",
        ledgerExists: true,
        // Only 1 fresh angle (scope); safety is carried forward and exempt —
        // the floor stays at the FANOUT_PROVENANCE_MIN_REVIEWERS default (2),
        // not 2 fresh angles.
        provenance: {
          distinctReviewers: 2,
          perAngle: [
            { angle: "scope", reviewer: "review-a" },
            { angle: "safety", reviewer: "review-b", carriedFromHead: "abc1234" },
          ],
        },
      },
    ],
  });
  assert.equal(result.ok, true, JSON.stringify(result.failures));
});

function buildGroupedPerAngle({ groupCount, anglesPerGroup }) {
  const perAngle = [];
  const reviewers = [];
  for (let g = 0; g < groupCount; g++) {
    const reviewer = `review-${g}`;
    reviewers.push(reviewer);
    for (let a = 0; a < anglesPerGroup; a++) {
      perAngle.push({ angle: `g${g}-a${a}`, reviewer, group: `g${g}` });
    }
  }
  return { perAngle, reviewers };
}

test("buildPreMergeGateCheck with requireProvenance ON (AC7): 10 fresh angles across 4 declared groups PASSES with distinctReviewers 4 (floor scales with dispatch units, not angles)", () => {
  const { perAngle } = buildGroupedPerAngle({ groupCount: 4, anglesPerGroup: 2 }); // 8 angles, add 2 more to reach 10
  perAngle.push({ angle: "g0-a2", reviewer: "review-0", group: "g0" }, { angle: "g1-a2", reviewer: "review-1", group: "g1" });
  const resolvedGroups = [
    { name: "g0", angles: ["g0-a0", "g0-a1", "g0-a2"] },
    { name: "g1", angles: ["g1-a0", "g1-a1", "g1-a2"] },
    { name: "g2", angles: ["g2-a0", "g2-a1"] },
    { name: "g3", angles: ["g3-a0", "g3-a1"] },
  ];
  const result = buildPreMergeGateCheck(cleanEvidence(), 0, null, {
    required: true,
    requireProvenance: true,
    gates: [
      {
        name: "pre_approval_gate",
        executionMode: "fanout_fanin",
        ledgerPath: "tmp/b.json",
        ledgerExists: true,
        provenance: { distinctReviewers: 4, perAngle },
        resolvedGroups,
      },
    ],
  });
  assert.equal(result.ok, true, JSON.stringify(result.failures));
});

test("buildPreMergeGateCheck with requireProvenance ON (AC7): the SAME 10-angle ledger with no group values still fails at distinctReviewers 4 (one-reviewer-per-angle floor, unaffected by grouping)", () => {
  const perAngle = [];
  for (let i = 0; i < 10; i++) perAngle.push({ angle: `a${i}`, reviewer: `review-${i % 4}` }); // no group field at all
  const result = buildPreMergeGateCheck(cleanEvidence(), 0, null, {
    required: true,
    requireProvenance: true,
    gates: [
      {
        name: "pre_approval_gate",
        executionMode: "fanout_fanin",
        ledgerPath: "tmp/b.json",
        ledgerExists: true,
        provenance: { distinctReviewers: 4, perAngle },
        // No resolvedGroups configured for this round — every angle resolves
        // as its own singleton dispatch unit, so the floor stays 10.
        resolvedGroups: perAngle.map((e) => ({ name: e.angle, angles: [e.angle] })),
      },
    ],
  });
  assert.equal(result.ok, false);
  assert.ok(result.failures.some((f) => f.includes("need provenance.distinctReviewers >= 10")), JSON.stringify(result.failures));
});

test("buildFanoutEnforcement + buildPreMergeGateCheck end-to-end (AC7): a real ledger recording a group the repo's own gates.fanout.groups table configures PASSES requireFanoutProvenance", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-fanout-grouped-"));
  try {
    await writeFile(
      path.join(dir, ".devloops"),
      [
        "version: 1",
        "gates:",
        "  requireFanoutEvidence: true",
        "  requireFanoutProvenance: true",
        "  preApproval:",
        "    angles:",
        "      - dry",
        "      - kiss",
        "      - name: pr-checklist",
        "        mandatory: true",
        // Disable the shipped mandatory "holistic" angle so this fixture's
        // pinned two-fresh-unit floor stays exact.
        "      - name: holistic",
        "        enabled: false",
        "  fanout:",
        "    groups:",
        "      - name: process",
        "        angles: [dry, kiss]",
        "",
      ].join("\n"),
      "utf8",
    );
    const headSha = "a".repeat(40);
    const ledgerDir = path.join(dir, "tmp", "gate-findings", "owner-repo", "pr-21");
    await mkdir(ledgerDir, { recursive: true });
    // 2 fresh dispatch units (the "process" group + the singleton
    // pr-checklist), 2 distinct reviewers — meets the floor exactly.
    await writeFile(
      path.join(ledgerDir, `pre_approval_gate-${headSha}.json`),
      `${JSON.stringify({
        gate: "pre_approval_gate", headSha, findings: [],
        provenance: {
          distinctReviewers: 2,
          perAngle: [
            { angle: "dry", reviewer: "review-a", group: "process" },
            { angle: "kiss", reviewer: "review-a", group: "process" },
            { angle: "pr-checklist", reviewer: "review-b" },
          ],
        },
      })}\n`,
      "utf8",
    );
    const { config } = await loadDevLoopConfig({ repoRoot: dir });
    const marker = { visible: true, headSha, executionMode: "fanout_fanin" };
    const enforcement = await buildFanoutEnforcement({
      repo: "owner/repo", pr: 21, currentHeadSha: headSha,
      draftGateMarker: { visible: false }, preApprovalGateMarker: marker,
      config, cwd: dir, hasFullLabel: false,
    });
    assert.equal(enforcement.requireProvenance, true);
    const gate = enforcement.gates.find((g) => g.name === "pre_approval_gate");
    assert.ok(gate.provenance, "the grouped ledger satisfies readLedgerProvenanceInAny's own criteria");
    assert.equal(gate.provenance.distinctReviewers, 2);
    const result = buildPreMergeGateCheck({
      currentHeadSha: headSha,
      draftGate: { visible: true, verdict: "clean" },
      preApprovalGateMarker: { visible: true, contractComplete: true, verdict: "clean", headSha, sizeOutcome: "pass", sizeTouchesT1: false },
    }, 0, null, enforcement);
    assert.equal(result.ok, true, JSON.stringify(result.failures));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("buildFanoutEnforcement + buildPreMergeGateCheck end-to-end (AC7): the SAME two angles under a FABRICATED group label the config never configures together FAILS requireFanoutProvenance", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-fanout-fabricated-"));
  try {
    await writeFile(
      path.join(dir, ".devloops"),
      [
        "version: 1",
        "gates:",
        "  requireFanoutEvidence: true",
        "  requireFanoutProvenance: true",
        "  preApproval:",
        "    angles:",
        "      - dry",
        "      - kiss",
        "      - name: pr-checklist",
        "        mandatory: true",
        "  fanout:",
        "    mode: per-angle",
        // mode: per-angle bypasses the shipped gates.fanout.groups table
        // entirely, so dry/kiss resolve to separate singleton dispatch units
        // regardless of any configured group that co-locates them (the shipped
        // design-simplicity group does). maxAnglesPerGroup: 1 would NOT suffice
        // here — configured groups are matched first and never split by that
        // knob, so dry/kiss would resolve as one unit and a shared label would
        // be legitimate. per-angle is what keeps the fabricated cross-unit label
        // rejected independent of the shipped grouping table.
        "",
      ].join("\n"),
      "utf8",
    );
    const headSha = "b".repeat(40);
    const ledgerDir = path.join(dir, "tmp", "gate-findings", "owner-repo", "pr-22");
    await mkdir(ledgerDir, { recursive: true });
    await writeFile(
      path.join(ledgerDir, `pre_approval_gate-${headSha}.json`),
      `${JSON.stringify({
        gate: "pre_approval_gate", headSha, findings: [],
        provenance: {
          distinctReviewers: 2,
          perAngle: [
            { angle: "dry", reviewer: "review-a", group: "made-up" },
            { angle: "kiss", reviewer: "review-a", group: "made-up" },
            { angle: "pr-checklist", reviewer: "review-b" },
          ],
        },
      })}\n`,
      "utf8",
    );
    const { config } = await loadDevLoopConfig({ repoRoot: dir });
    const marker = { visible: true, headSha, executionMode: "fanout_fanin" };
    const enforcement = await buildFanoutEnforcement({
      repo: "owner/repo", pr: 22, currentHeadSha: headSha,
      draftGateMarker: { visible: false }, preApprovalGateMarker: marker,
      config, cwd: dir, hasFullLabel: false,
    });
    const gate = enforcement.gates.find((g) => g.name === "pre_approval_gate");
    // readLedgerProvenanceInAny's own `satisfies` check already rejects the
    // fabricated-group ledger under requireFanoutProvenance, so it falls back
    // to the first-seen (only) provenance for diagnostics rather than "none".
    assert.ok(gate.provenance, "falls back to the non-satisfying provenance for diagnostics");
    const result = buildPreMergeGateCheck({
      currentHeadSha: headSha,
      draftGate: { visible: true, verdict: "clean" },
      preApprovalGateMarker: { visible: true, contractComplete: true, verdict: "clean", headSha },
    }, 0, null, enforcement);
    assert.equal(result.ok, false);
    assert.ok(
      result.failures.some((f) => f.includes("does not place all of them in one group")),
      JSON.stringify(result.failures),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// AC4 regression (issue 2202): a REAL MIXED clean re-gate — one FRESH
// mandatory-angle artifact ("pr-checklist", which always re-runs — see
// angleReviewSurface's ALWAYS_INCLUDE/alwaysRerun rule, a mandatory angle can
// never be carried) plus two carried angles ("dry"/"docs") — is the shape
// every real merge-gate re-gate actually takes: a draft_gate/pre_approval_gate
// always configures at least one always-rerun angle, so a real clean re-gate
// is NEVER fully-carried. Driven through the REAL producer chain
// (consolidateGateFanin's own --ledger-out wrapper, which this mixed round
// leaves with NO derived provenance — the fully-carried derive branch is
// removed — then writeGateFindingsLog). Case A: a fanout_fanin write with no
// provenance (neither explicit nor wrapper-supplied) on this mandatory-angle
// gate now FAILS CLOSED (the write-time guard this test protects — reverting
// it turns this assert.rejects into a silent ok:true ledger write with no
// provenance, reproducing the omitting-conductor bug). Case B: the SAME write
// WITH an explicit --provenance covering both the fresh and carried angles
// succeeds, and detect-checkpoint-evidence (no --skip-fanout-ledger-check)
// reads the on-disk ledger as satisfied — parity with the posted-comment
// surface, with no manual backfill.
test("AC4: a real MIXED (fresh + carried) clean re-gate's fanout_fanin ledger write fails closed with no provenance, and succeeds with a keyed fan-in ledger provenance covering both", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "dev-loops-mixed-regate-"));
  // The canonical reviews dir: the ledger writer recomputes each artifact digest there.
  const findingsDir = buildGateReviewsDir({ repo: "owner/repo", pr: 99, gate: "pre_approval_gate", headSha: "e".repeat(40), tmpRoot: path.join(repoRoot, "tmp") });
  try {
    await mkdir(findingsDir, { recursive: true });
    await writeFile(
      path.join(repoRoot, ".devloops"),
      [
        "version: 1",
        "gates:",
        "  requireFanoutEvidence: true",
        "  requireFanoutProvenance: true",
        "  draft:",
        "    required: false",
        "  preApproval:",
        "    angles:",
        "      - name: pr-checklist",
        "        mandatory: true",
        "      - name: dry",
        "      - name: docs",
        // Disable the shipped mandatory "holistic" angle so this fixture's
        // single pinned mandatory angle (pr-checklist) stays exact.
        "      - name: holistic",
        "        enabled: false",
        "",
      ].join("\n"),
      "utf8",
    );
    const priorHeadSha = "d".repeat(40);
    const headSha = "e".repeat(40);
    const carryForwardPlan = {
      carried: [
        { angle: "dry", carriedFromHead: priorHeadSha, reviewer: "review-a", prevVerdict: "clean" },
        { angle: "docs", carriedFromHead: priorHeadSha, reviewer: "review-b", prevVerdict: "clean" },
      ],
    };
    // The mandatory angle's own FRESH artifact — stamped with this round's
    // head (GATE-EXEC-ARTIFACT-HEAD-STAMP; a carried angle is the only
    // exemption, and a mandatory angle can never be carried).
    await writeFile(
      path.join(findingsDir, "pr-checklist.json"),
      JSON.stringify({ angle: "pr-checklist", verdict: "clean", findings: [], headSha }),
      "utf8",
    );
    const ledgerOut = path.join(repoRoot, "consolidated-ledger.json");

    // 1. Real producer: consolidate-fanin's own consolidateGateFanin, ONE
    // fresh --findings-dir artifact (pr-checklist) + --carried-angles/
    // --carry-forward-plan for the other two.
    const consolidateResult = await consolidateGateFanin({
      findingsDir,
      gate: "pre_approval_gate",
      headSha,
      repoRoot,
      carriedAngles: ["dry", "docs"],
      carryForwardPlan: carryForwardPlan.carried,
      ledgerOut,
    });
    assert.equal(consolidateResult.overallVerdict, "clean");
    const wrapper = JSON.parse(await readFile(ledgerOut, "utf8"));
    assert.equal(wrapper.overallVerdict, "clean");
    assert.equal(wrapper.provenance, undefined, "the fully-carried derive branch is removed: a mixed round's --ledger-out wrapper carries no derived provenance");

    // 2a. Case A (the bug this guard closes): write-gate-findings-log's own
    // writeGateFindingsLog, --execution-mode fanout_fanin, reading that SAME
    // wrapper via --findings-file, with NO --provenance of its own — FAILS
    // CLOSED. Reverting the write-time guard turns this into ok:true with no
    // provenance persisted.
    await assert.rejects(
      () => writeGateFindingsLog({
        repo: "owner/repo",
        pr: 99,
        gate: "pre_approval_gate",
        headSha,
        verdict: "clean",
        findingsFile: ledgerOut,
        executionMode: "fanout_fanin",
      }, { repoRoot }),
      /mandatory angle.*no provenance was supplied/,
    );

    // 2b. Case B: the SAME write, this time WITH a keyed fan-in ledger whose
    // provenance covers the fresh mandatory angle AND both carried angles — succeeds.
    const writeResult = await writeGateFindingsLog(await seedFaninProvenance({
      repo: "owner/repo",
      pr: 99,
      gate: "pre_approval_gate",
      headSha,
      verdict: "clean",
      findingsFile: ledgerOut,
      executionMode: "fanout_fanin",
      provenance: JSON.stringify({
        distinctReviewers: 3,
        perAngle: [
          { angle: "pr-checklist", reviewer: "review-c" },
          { angle: "dry", reviewer: "review-a", carriedFromHead: priorHeadSha, carriedVerdict: "clean" },
          { angle: "docs", reviewer: "review-b", carriedFromHead: priorHeadSha, carriedVerdict: "clean" },
        ],
      }),
    }, { repoRoot }), { repoRoot });
    assert.equal(writeResult.ok, true);

    // AC1/AC3: the durable, on-disk ledger (not just the in-memory result)
    // carries the supplied provenance, parity with the posted verdict comment.
    const onDiskLedger = JSON.parse(await readFile(path.resolve(repoRoot, writeResult.path), "utf8"));
    assert.ok(onDiskLedger.provenance, "the durable findings-log ledger must carry provenance on a mixed clean re-gate");
    assert.equal(onDiskLedger.provenance.distinctReviewers, 3);

    // 3. detect-checkpoint-evidence's own exported fan-out/pre-merge/
    // evidence-state functions, reading that SAME on-disk ledger — no
    // { skipFanoutLedgerCheck: true } passed (the --skip-fanout-ledger-check
    // CLI flag's own default is false).
    const { config } = await loadDevLoopConfig({ repoRoot });
    const enforcement = await buildFanoutEnforcement({
      repo: "owner/repo",
      pr: 99,
      currentHeadSha: headSha,
      draftGateMarker: { visible: false },
      preApprovalGateMarker: { visible: true, headSha, executionMode: "fanout_fanin" },
      config,
      cwd: repoRoot,
      hasFullLabel: false,
    });
    assert.equal(enforcement.requireProvenance, true);
    const gate = enforcement.gates.find((g) => g.name === "pre_approval_gate");
    assert.ok(gate.provenance, "requireFanoutProvenance must read the supplied provenance straight off the durable ledger");
    assert.equal(gate.provenance.distinctReviewers, 3);

    const preMergeGateCheck = buildPreMergeGateCheck({
      currentHeadSha: headSha,
      draftGate: { visible: true, verdict: "clean" },
      preApprovalGateMarker: {
        visible: true, contractComplete: true, verdict: "clean", headSha,
        sizeOutcome: "pass", sizeTouchesT1: false,
      },
    }, 0, null, enforcement);
    assert.equal(preMergeGateCheck.ok, true, JSON.stringify(preMergeGateCheck.failures));

    const evidenceState = deriveEvidenceState(
      {
        draftGate: { visible: true, verdict: "clean" },
        preApprovalGateMarker: { visible: true, verdict: "clean", contractComplete: true },
      },
      preMergeGateCheck,
    );
    assert.equal(evidenceState, EVIDENCE_STATE.SATISFIED);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
    await rm(findingsDir, { recursive: true, force: true });
  }
});

test("buildFanoutEnforcement + buildPreMergeGateCheck end-to-end (AC7, #1601): the SAME legitimately-grouped ledger PASSES under hasFullLabel: true (gate:full dispatches grouped per ADR 0048, so the shared group stays valid)", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-fanout-full-label-grouped-"));
  try {
    await writeFile(
      path.join(dir, ".devloops"),
      [
        "version: 1",
        "gates:",
        "  requireFanoutEvidence: true",
        "  requireFanoutProvenance: true",
        "  preApproval:",
        "    angles:",
        "      - dry",
        "      - kiss",
        "      - name: pr-checklist",
        "        mandatory: true",
        // Disable the shipped mandatory "holistic" angle so this fixture's
        // pinned two-fresh-unit floor stays exact.
        "      - name: holistic",
        "        enabled: false",
        "  fanout:",
        "    groups:",
        "      - name: process",
        "        angles: [dry, kiss]",
        "",
      ].join("\n"),
      "utf8",
    );
    const headSha = "c".repeat(40);
    const ledgerDir = path.join(dir, "tmp", "gate-findings", "owner-repo", "pr-23");
    await mkdir(ledgerDir, { recursive: true });
    // The exact ledger the earlier "PASSES requireFanoutProvenance" test above
    // records — legitimately grouped under gates.fanout.groups for a tiered
    // round.
    await writeFile(
      path.join(ledgerDir, `pre_approval_gate-${headSha}.json`),
      `${JSON.stringify({
        gate: "pre_approval_gate", headSha, findings: [],
        provenance: {
          distinctReviewers: 2,
          perAngle: [
            { angle: "dry", reviewer: "review-a", group: "process" },
            { angle: "kiss", reviewer: "review-a", group: "process" },
            { angle: "pr-checklist", reviewer: "review-b" },
          ],
        },
      })}\n`,
      "utf8",
    );
    const { config } = await loadDevLoopConfig({ repoRoot: dir });
    const marker = { visible: true, headSha, executionMode: "fanout_fanin" };
    const enforcement = await buildFanoutEnforcement({
      repo: "owner/repo", pr: 23, currentHeadSha: headSha,
      draftGateMarker: { visible: false }, preApprovalGateMarker: marker,
      config, cwd: dir, hasFullLabel: true,
    });
    const gate = enforcement.gates.find((g) => g.name === "pre_approval_gate");
    assert.ok(gate.provenance, "falls back to the non-satisfying provenance for diagnostics");
    const result = buildPreMergeGateCheck({
      currentHeadSha: headSha,
      draftGate: { visible: true, verdict: "clean" },
      preApprovalGateMarker: { visible: true, contractComplete: true, verdict: "clean", headSha, sizeOutcome: "pass", sizeTouchesT1: false },
    }, 0, null, enforcement);
    // #1601 (ADR 0048): gate:full dispatches grouped, so the configured
    // "process" group stays valid and the shared reviewer passes provenance.
    assert.equal(result.ok, true, JSON.stringify(result.failures));
    assert.ok(
      !result.failures.some((f) => f.includes("does not place all of them in one group")),
      JSON.stringify(result.failures),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("buildPreMergeGateCheck with requireProvenance OFF (default) adds NO new failure even when provenance is absent (Claude-Code non-regression)", () => {
  // requireProvenance falsy => today's behavior exactly: fanout_fanin + ledger present passes.
  const off = buildPreMergeGateCheck(cleanEvidence(), 0, null, {
    required: true,
    gates: [
      { name: "pre_approval_gate", executionMode: "fanout_fanin", ledgerPath: "tmp/b.json", ledgerExists: true, provenance: null },
    ],
  });
  assert.equal(off.ok, true);
  assert.deepEqual(off.failures, []);

  // Explicit requireProvenance: false is identical.
  const explicitOff = buildPreMergeGateCheck(cleanEvidence(), 0, null, {
    required: true,
    requireProvenance: false,
    gates: [
      { name: "pre_approval_gate", executionMode: "fanout_fanin", ledgerPath: "tmp/b.json", ledgerExists: true },
    ],
  });
  assert.equal(explicitOff.ok, true);
  assert.deepEqual(explicitOff.failures, []);
});

test("buildPreMergeGateCheck with requireProvenance ON fails closed on the {n, perAngle:[]} loophole (internal inconsistency)", () => {
  const result = buildPreMergeGateCheck(cleanEvidence(), 0, null, {
    required: true,
    requireProvenance: true,
    gates: [
      { name: "pre_approval_gate", executionMode: "fanout_fanin", ledgerPath: "tmp/b.json", ledgerExists: true, provenance: { distinctReviewers: 2, perAngle: [] } },
    ],
  });
  assert.equal(result.ok, false);
  assert.ok(
    result.failures.some((f) => f.includes("perAngle must be non-empty") && f.includes("route to conductor")),
    JSON.stringify(result.failures),
  );
});

test("buildPreMergeGateCheck with requireProvenance ON fails closed when distinctReviewers exceeds recorded identities", () => {
  const result = buildPreMergeGateCheck(cleanEvidence(), 0, null, {
    required: true,
    requireProvenance: true,
    gates: [
      { name: "pre_approval_gate", executionMode: "fanout_fanin", ledgerPath: "tmp/b.json", ledgerExists: true, provenance: { distinctReviewers: 3, perAngle: [{ angle: "scope", reviewer: "review-a" }] } },
    ],
  });
  assert.equal(result.ok, false);
  assert.ok(
    result.failures.some((f) => f.includes("exceeds distinct recorded reviewer identities")),
    JSON.stringify(result.failures),
  );
});

test("buildPreMergeGateCheck with requireProvenance ON fails closed on a non-integer distinctReviewers (hand-edited ledger)", () => {
  const result = buildPreMergeGateCheck(cleanEvidence(), 0, null, {
    required: true,
    requireProvenance: true,
    gates: [
      { name: "pre_approval_gate", executionMode: "fanout_fanin", ledgerPath: "tmp/b.json", ledgerExists: true, provenance: { distinctReviewers: 2.5, perAngle: [{ angle: "scope", reviewer: "review-a" }, { angle: "safety", reviewer: "review-b" }] } },
    ],
  });
  assert.equal(result.ok, false);
  assert.ok(
    result.failures.some((f) => f.includes("distinctReviewers must be a non-negative integer")),
    JSON.stringify(result.failures),
  );
});

// --- Angle-coverage enforcement (#1196: mandatory angles + pool membership) ---
// Independent of requireFanoutProvenance: fires whenever a fanout_fanin gate
// recorded ANY internally-consistent provenance.

test("buildPreMergeGateCheck FAILS closed when fan-out provenance is missing a mandatory angle (AC1, merge-evidence time)", () => {
  const result = buildPreMergeGateCheck(cleanEvidence(), 0, null, {
    required: true,
    gates: [
      {
        name: "pre_approval_gate",
        executionMode: "fanout_fanin",
        ledgerPath: "tmp/b.json",
        ledgerExists: true,
        provenance: { distinctReviewers: 2, perAngle: [{ angle: "dry", reviewer: "review-a" }, { angle: "kiss", reviewer: "review-b" }] },
        mandatoryAngles: ["pr-checklist", "yagni"],
        anglePool: ["dry", "kiss", "pr-checklist", "yagni"],
      },
    ],
  });
  assert.equal(result.ok, false);
  assert.ok(
    result.failures.some((f) => f.includes("missing mandatory angle(s): pr-checklist, yagni") && f.includes("route to conductor")),
    JSON.stringify(result.failures),
  );
  assert.ok(
    result.failures.some((f) => f.includes("keep each missing angle enabled at the PR head and rerun the gate round with that angle in it")),
    JSON.stringify(result.failures),
  );
});

test("buildPreMergeGateCheck FAILS closed by default when fan-out provenance names an angle outside the configured pool (AC2)", () => {
  const result = buildPreMergeGateCheck(cleanEvidence(), 0, null, {
    required: true,
    gates: [
      {
        name: "pre_approval_gate",
        executionMode: "fanout_fanin",
        ledgerPath: "tmp/b.json",
        ledgerExists: true,
        provenance: { distinctReviewers: 2, perAngle: [{ angle: "dry", reviewer: "review-a" }, { angle: "made-up-angle", reviewer: "review-b" }] },
        mandatoryAngles: [],
        anglePool: ["dry", "kiss"],
      },
    ],
  });
  assert.equal(result.ok, false);
  assert.ok(
    result.failures.some((f) => f.includes("outside the configured pool: made-up-angle")),
    JSON.stringify(result.failures),
  );
});

test("buildPreMergeGateCheck WARNS (does not fail) on a foreign angle when rejectForeignAngles is false", () => {
  const result = buildPreMergeGateCheck(cleanEvidence(), 0, null, {
    required: true,
    rejectForeignAngles: false,
    gates: [
      {
        name: "pre_approval_gate",
        executionMode: "fanout_fanin",
        ledgerPath: "tmp/b.json",
        ledgerExists: true,
        provenance: { distinctReviewers: 2, perAngle: [{ angle: "dry", reviewer: "review-a" }, { angle: "made-up-angle", reviewer: "review-b" }] },
        mandatoryAngles: [],
        anglePool: ["dry", "kiss"],
      },
    ],
  });
  assert.equal(result.ok, true, JSON.stringify(result.failures));
  // Warning mode is not silence: the foreign angle surfaces on the result.
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /outside the configured pool: made-up-angle/);
  assert.match(result.warnings[0], /rejectForeignAngles is false/);
});

test("buildPreMergeGateCheck accepts the fan-in synthetic pr-checklist angle when the pool omits it (#1494)", () => {
  const result = buildPreMergeGateCheck(cleanEvidence(), 0, null, {
    required: true,
    gates: [
      {
        name: "draft_gate",
        executionMode: "fanout_fanin",
        ledgerPath: "tmp/b.json",
        ledgerExists: true,
        provenance: { distinctReviewers: 2, perAngle: [{ angle: "dry", reviewer: "review-a" }, { angle: "pr-checklist", reviewer: "review-b" }] },
        mandatoryAngles: [],
        anglePool: ["dry", "kiss"],
      },
    ],
  });
  assert.equal(result.ok, true, JSON.stringify(result.failures));
  assert.deepEqual(result.warnings ?? [], []);
});

test("buildPreMergeGateCheck accepts a delta-suffixed angle as covering its base mandatory angle", () => {
  const result = buildPreMergeGateCheck(cleanEvidence(), 0, null, {
    required: true,
    gates: [
      {
        name: "pre_approval_gate",
        executionMode: "fanout_fanin",
        ledgerPath: "tmp/b.json",
        ledgerExists: true,
        provenance: { distinctReviewers: 2, perAngle: [{ angle: "dry", reviewer: "review-a" }, { angle: "pr-checklist-delta-at-current-head", reviewer: "review-b" }] },
        mandatoryAngles: ["pr-checklist"],
        anglePool: ["dry", "kiss", "pr-checklist"],
      },
    ],
  });
  assert.equal(result.ok, true, JSON.stringify(result.failures));
});

test("buildPreMergeGateCheck FAILS closed when mandatory angles are configured but the ledger records no provenance (shadow-ledger bypass)", () => {
  const result = buildPreMergeGateCheck(cleanEvidence(), 0, null, {
    required: true,
    gates: [
      {
        name: "pre_approval_gate",
        executionMode: "fanout_fanin",
        ledgerPath: "tmp/b.json",
        ledgerExists: true,
        provenance: null,
        mandatoryAngles: ["pr-checklist"],
        anglePool: ["dry", "pr-checklist"],
      },
    ],
  });
  assert.equal(result.ok, false);
  assert.ok(
    result.failures.some((f) => f.includes("no valid fan-out provenance") && f.includes("route to conductor")),
    JSON.stringify(result.failures),
  );
  // The recovery reruns the round's fan-in and writer steps, never a hand-built provenance (issue 2526).
  const failure = result.failures.find((f) => f.includes("no valid fan-out provenance"));
  assert.ok(failure.includes("in the worktree of the round, rerun its consolidate-fanin command with --emit-plan and --ledger-out, then its gate write-findings-log command; if the emit plan is gone, run the gate round again"), failure);
  assert.ok(!failure.includes("--provenance"), failure);
});

test("buildPreMergeGateCheck adds NO failure for absent provenance when the gate configures no mandatory angles", () => {
  const result = buildPreMergeGateCheck(cleanEvidence(), 0, null, {
    required: true,
    gates: [
      {
        name: "pre_approval_gate",
        executionMode: "fanout_fanin",
        ledgerPath: "tmp/b.json",
        ledgerExists: true,
        provenance: null,
        mandatoryAngles: [],
        anglePool: ["dry", "kiss"],
      },
    ],
  });
  assert.equal(result.ok, true, JSON.stringify(result.failures));
});

test("buildPreMergeGateCheck angle-coverage enforcement is skipped for an inline_single_agent verdict (AC3)", () => {
  const result = buildPreMergeGateCheck(cleanEvidence(), 0, null, {
    required: true,
    lightMode: true,
    hasFullLabel: false,
    gates: [
      {
        name: "pre_approval_gate",
        executionMode: "inline_single_agent",
        inlineReason: "under_threshold",
        scopeUnderThreshold: true,
        ledgerPath: "tmp/b.json",
        ledgerExists: true,
        provenance: null,
        mandatoryAngles: ["pr-checklist"],
        anglePool: ["pr-checklist"],
      },
    ],
  });
  assert.equal(result.ok, true, JSON.stringify(result.failures));
});

// --- #1174: light-mode-aware pre-merge acceptance of inline verdicts ---------
// A genuinely under-threshold micro-PR collapses the gate fan-out to a single
// inline check (#1043). buildPreMergeGateCheck accepts that inline verdict ONLY
// when lightMode is on, scope was re-derived under threshold, no gate:full label,
// a ledger exists, and a non-empty inline reason was recorded. Fail closed on any
// missing precondition — non-light inline verdicts stay byte-identically rejected.
function lightGate(overrides = {}) {
  return {
    name: "pre_approval_gate",
    executionMode: "inline_single_agent",
    inlineReason: "under_threshold",
    scopeUnderThreshold: true,
    ledgerPath: "tmp/b.json",
    ledgerExists: true,
    provenance: null,
    ...overrides,
  };
}

test("buildPreMergeGateCheck (#1174) ACCEPTS a light inline verdict under threshold with reason + ledger", () => {
  const result = buildPreMergeGateCheck(cleanEvidence(), 0, null, {
    required: true,
    lightMode: true,
    hasFullLabel: false,
    gates: [lightGate()],
  });
  assert.equal(result.ok, true, JSON.stringify(result.failures));
  assert.deepEqual(result.failures, []);
});

test("buildPreMergeGateCheck (#1174) REJECTS a light inline verdict when the ledger is missing (evidence retention still uniform)", () => {
  const result = buildPreMergeGateCheck(cleanEvidence(), 0, null, {
    required: true,
    lightMode: true,
    hasFullLabel: false,
    gates: [lightGate({ ledgerExists: false, ledgerPath: "tmp/gate-findings/o-r/pr-17/pre_approval_gate-abc1234.json" })],
  });
  assert.equal(result.ok, false);
  assert.ok(result.failures.some((f) => f.includes("no findings-log ledger")), JSON.stringify(result.failures));
});

test("buildPreMergeGateCheck (#1174) REJECTS an over-threshold inline verdict (scope not under threshold)", () => {
  const result = buildPreMergeGateCheck(cleanEvidence(), 0, null, {
    required: true,
    lightMode: true,
    hasFullLabel: false,
    gates: [lightGate({ scopeUnderThreshold: false })],
  });
  assert.equal(result.ok, false);
  assert.ok(
    result.failures.some((f) => f.includes("inline_single_agent") && f.includes("requireFanoutEvidence")),
    JSON.stringify(result.failures),
  );
});

test("buildPreMergeGateCheck (#1723) REJECTS an over-threshold inline verdict even with a DOCUMENTED reason (revert of #1648)", () => {
  // #1723: the #1648 relaxation dropped the scopeUnderThreshold conjunct, so
  // an over-threshold inline_single_agent verdict with a non-empty documented
  // exception (fan-out could not produce evidence in child-safe env) was
  // accepted. Reverted: a real fan-out is the ONLY evidence mode for
  // over-threshold real-code deltas, so an over-threshold inline verdict is
  // rejected REGARDLESS of how substantive its recorded reason is. Only the
  // light-mode scopeUnderThreshold carve-out remains.
  for (const inlineReason of [
    "OPERATOR-AUTHORIZED EXCEPTION: fan-out cannot produce evidence in child-safe env",
    "under_threshold",
    "docs-only micro change",
  ]) {
    const result = buildPreMergeGateCheck(cleanEvidence(), 0, null, {
      required: true,
      lightMode: true,
      hasFullLabel: false,
      gates: [lightGate({ scopeUnderThreshold: false, inlineReason })],
    });
    assert.equal(result.ok, false, `inlineReason=${JSON.stringify(inlineReason)}`);
    assert.ok(
      result.failures.some((f) => f.includes("inline_single_agent") && f.includes("requireFanoutEvidence")),
      JSON.stringify(result.failures),
    );
  }
});

test("buildPreMergeGateCheck skipFanoutLedgerCheck (#1723): REJECTS an over-threshold DOCUMENTED inline verdict (revert of #1648 remote-verifier case)", () => {
  // Mirrors the exact gate-evidence CI scenario the #1648 relaxation flipped
  // (the #1719 case): the stateless default-branch detector. After the revert,
  // an over-threshold inline_single_agent with a DOCUMENTED exception is
  // rejected in remote-verifier mode too, because the scopeUnderThreshold
  // conjunct is false.
  const result = buildPreMergeGateCheck(cleanEvidence(), 0, null, {
    required: true,
    lightMode: true,
    hasFullLabel: false,
    gates: [
      {
        name: "draft_gate",
        executionMode: "inline_single_agent",
        inlineReason: "OPERATOR-AUTHORIZED EXCEPTION: fan-out cannot produce evidence in child-safe env",
        scopeUnderThreshold: false,
        ledgerPath: "tmp/gate-findings/o-r/pr-1719/draft_gate-abc1234.json",
        ledgerExists: false,
      },
      {
        name: "pre_approval_gate",
        executionMode: "inline_single_agent",
        inlineReason: "OPERATOR-AUTHORIZED EXCEPTION: fan-out cannot produce evidence in child-safe env",
        scopeUnderThreshold: false,
        ledgerPath: "tmp/gate-findings/o-r/pr-1719/pre_approval_gate-abc1234.json",
        ledgerExists: false,
      },
    ],
  }, { skipFanoutLedgerCheck: true });
  assert.equal(result.ok, false, JSON.stringify(result.failures));
  assert.ok(
    result.failures.some((f) => f.includes("inline_single_agent") && f.includes("requireFanoutEvidence")),
    JSON.stringify(result.failures),
  );
});

test("buildPreMergeGateCheck (#1174) REJECTS an inline verdict when the gate:full label is present", () => {
  const result = buildPreMergeGateCheck(cleanEvidence(), 0, null, {
    required: true,
    lightMode: true,
    hasFullLabel: true,
    gates: [lightGate()],
  });
  assert.equal(result.ok, false);
  assert.ok(result.failures.some((f) => f.includes("inline_single_agent")), JSON.stringify(result.failures));
});

test("buildPreMergeGateCheck (#1174) REJECTS an inline verdict when lightMode is disabled", () => {
  const result = buildPreMergeGateCheck(cleanEvidence(), 0, null, {
    required: true,
    lightMode: false,
    hasFullLabel: false,
    gates: [lightGate()],
  });
  assert.equal(result.ok, false);
  assert.ok(result.failures.some((f) => f.includes("inline_single_agent")), JSON.stringify(result.failures));
});

test("buildPreMergeGateCheck (#1174) REJECTS an inline verdict with no recorded inline reason", () => {
  for (const inlineReason of [null, "", "   "]) {
    const result = buildPreMergeGateCheck(cleanEvidence(), 0, null, {
      required: true,
      lightMode: true,
      hasFullLabel: false,
      gates: [lightGate({ inlineReason })],
    });
    assert.equal(result.ok, false, `inlineReason=${JSON.stringify(inlineReason)}`);
    assert.ok(result.failures.some((f) => f.includes("inline_single_agent")), JSON.stringify(result.failures));
  }
});

test("buildPreMergeGateCheck (#1174) exempts a light inline verdict from requireFanoutProvenance (provenance only enforced for fanout_fanin)", () => {
  const result = buildPreMergeGateCheck(cleanEvidence(), 0, null, {
    required: true,
    requireProvenance: true,
    lightMode: true,
    hasFullLabel: false,
    gates: [lightGate({ provenance: null })],
  });
  assert.equal(result.ok, true, JSON.stringify(result.failures));
  assert.deepEqual(result.failures, []);
});

test("buildPreMergeGateCheck (#1174) non-regression: fanout gates unaffected by the light keys", () => {
  // A fanout_fanin gate with lightMode on/off and hasFullLabel present must
  // behave exactly as before: ledger present => pass, provenance still enforced.
  const pass = buildPreMergeGateCheck(cleanEvidence(), 0, null, {
    required: true,
    lightMode: true,
    hasFullLabel: true,
    gates: [
      { name: "draft_gate", executionMode: "fanout_fanin", ledgerPath: "tmp/a.json", ledgerExists: true },
      { name: "pre_approval_gate", executionMode: "fanout_fanin", ledgerPath: "tmp/b.json", ledgerExists: true },
    ],
  });
  assert.equal(pass.ok, true, JSON.stringify(pass.failures));
  const provFail = buildPreMergeGateCheck(cleanEvidence(), 0, null, {
    required: true,
    requireProvenance: true,
    lightMode: true,
    hasFullLabel: false,
    gates: [
      { name: "draft_gate", executionMode: "fanout_fanin", ledgerPath: "tmp/a.json", ledgerExists: true, provenance: { distinctReviewers: 2, perAngle: [{ angle: "scope", reviewer: "review-a" }, { angle: "safety", reviewer: "review-b" }] } },
      { name: "pre_approval_gate", executionMode: "fanout_fanin", ledgerPath: "tmp/b.json", ledgerExists: true, provenance: null },
    ],
  });
  assert.equal(provFail.ok, false);
  assert.ok(provFail.failures.some((f) => f.includes("requireFanoutProvenance")), JSON.stringify(provFail.failures));
});

test("isSizeOutcomeT1Clean (GATE-EXEC-PROPORTIONALITY): malformed/absent T1 evidence fails CLOSED, never silently reads as clean", () => {
  assert.equal(isSizeOutcomeT1Clean({ outcome: "pass", tierLogicLoc: { t1: 0 } }), true);
  // Missing tierLogicLoc entirely — `undefined > 0` is false, so a naive
  // `!(t1 > 0)` check would wrongly accept this as clean.
  assert.equal(isSizeOutcomeT1Clean({ outcome: "pass" }), false);
  // Non-numeric t1 — `NaN > 0` is also false.
  assert.equal(isSizeOutcomeT1Clean({ outcome: "pass", tierLogicLoc: { t1: NaN } }), false);
  assert.equal(isSizeOutcomeT1Clean({ outcome: "pass", tierLogicLoc: { t1: "0" } }), false);
  assert.equal(isSizeOutcomeT1Clean({ outcome: "pass", tierLogicLoc: { t1: -1 } }), false);
  assert.equal(isSizeOutcomeT1Clean({ outcome: "pass", tierLogicLoc: { t1: 5 } }), false);
  assert.equal(isSizeOutcomeT1Clean({ outcome: "escalate", tierLogicLoc: { t1: 0 } }), false);
  assert.equal(isSizeOutcomeT1Clean(null), false);
  assert.equal(isSizeOutcomeT1Clean(undefined), false);
});

test("buildFanoutEnforcement (#1174) re-derives scope fail-closed and sets scopeUnderThreshold for light inline verdicts", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-fanout-light-"));
  try {
    const g = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
    g("init", "-q");
    g("config", "user.email", "t@t.t");
    g("config", "user.name", "t");
    g("config", "commit.gpgsign", "false");
    await writeFile(
      path.join(dir, ".devloops"),
      "version: 1\ngates:\n  requireFanoutEvidence: true\n  preApproval:\n    angles:\n      - name: yagni\n        mandatory: true\nlocalImplementation:\n  lightMode:\n    enabled: true\n    maxFiles: 3\n    maxLines: 200\n",
      "utf8",
    );
    // a.md (docs), never a.txt (unclassified) — the #1984 size-outcome floor
    // now also re-verifies at merge time, and an unclassified-only diff would
    // block on "substantially unclassified" regardless of its trivial size.
    await writeFile(path.join(dir, "a.md"), "one\n", "utf8");
    g("add", "-A");
    g("commit", "-qm", "base");
    const baseRef = g("rev-parse", "HEAD").trim();
    await writeFile(path.join(dir, "a.md"), "one\ntwo\n", "utf8");
    g("add", "-A");
    g("commit", "-qm", "head");
    const headSha = g("rev-parse", "HEAD").trim();

    // Ledger for the reviewed head so the light path retains evidence uniformly.
    const ledgerDir = path.join(dir, "tmp", "gate-findings", "owner-repo", "pr-17");
    await mkdir(ledgerDir, { recursive: true });
    for (const gate of ["draft_gate", "pre_approval_gate"]) {
      await writeFile(path.join(ledgerDir, `${gate}-${headSha}.json`), JSON.stringify({ gate, headSha, findings: [] }) + "\n", "utf8");
    }

    const { config } = await loadDevLoopConfig({ repoRoot: dir });
    const marker = (headOverride) => ({ visible: true, headSha: headOverride, executionMode: "inline_single_agent", inlineReason: "under_threshold" });

    const enforcement = await buildFanoutEnforcement({
      repo: "owner/repo",
      pr: 17,
      currentHeadSha: headSha,
      draftGateMarker: marker(headSha),
      preApprovalGateMarker: marker(headSha),
      config,
      cwd: dir,
      hasFullLabel: false,
      baseRef,
    });
    assert.equal(enforcement.required, true);
    assert.equal(enforcement.lightMode, true);
    assert.equal(enforcement.hasFullLabel, false);
    for (const gate of enforcement.gates) {
      assert.equal(gate.scopeUnderThreshold, true, gate.name);
      assert.equal(gate.inlineReason, "under_threshold");
      assert.equal(gate.ledgerExists, true, gate.name);
    }
    // #1984 AC-4: a light-path round's evidence carries the gate's mandatory
    // angles (mandatoryAngles/anglePool, GATE_ANGLE_CONFIG) even for an
    // accepted inline_single_agent verdict — the mandatory floor is never
    // absent from the merge-gate's own view of the round, whether or not the
    // gate ran fanout_fanin.
    const preApprovalGate = enforcement.gates.find((g) => g.name === "pre_approval_gate");
    assert.ok(preApprovalGate.mandatoryAngles.includes("yagni"), JSON.stringify(preApprovalGate.mandatoryAngles));
    const accepted = buildPreMergeGateCheck({
      currentHeadSha: headSha,
      draftGate: { visible: true, verdict: "clean" },
      preApprovalGateMarker: { visible: true, contractComplete: true, verdict: "clean", headSha, sizeOutcome: "pass", sizeTouchesT1: false },
    }, 0, null, enforcement);
    assert.equal(accepted.ok, true, JSON.stringify(accepted.failures));

    // gate:full label forces fan-out: scope is never even measured -> rejected.
    const labelled = await buildFanoutEnforcement({
      repo: "owner/repo",
      pr: 17,
      currentHeadSha: headSha,
      draftGateMarker: marker(headSha),
      preApprovalGateMarker: marker(headSha),
      config,
      cwd: dir,
      hasFullLabel: true,
      baseRef,
    });
    for (const gate of labelled.gates) {
      assert.equal(gate.scopeUnderThreshold, false, gate.name);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

for (const [label, headScripts, expected] of [
  ["a version-only release diff", { test: "t" }, true],
  ["a manifest that also changes scripts", { test: "changed" }, false],
]) {
  test(`buildFanoutEnforcement (GATE-EXEC-PROPORTIONALITY): ${label} sets scopeUnderThreshold=${expected}`, async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-fanout-release-"));
    try {
      const g = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
      g("init", "-q");
      g("config", "user.email", "t@t.t");
      g("config", "user.name", "t");
      g("config", "commit.gpgsign", "false");
      await writeFile(
        path.join(dir, ".devloops"),
        "version: 1\ngates:\n  requireFanoutEvidence: true\nlocalImplementation:\n  lightMode:\n    enabled: true\n    maxFiles: 5\n    maxLines: 100\n",
        "utf8",
      );
      const manifest = (version, scripts) => `${JSON.stringify({ name: "x", version, scripts, dependencies: { "@dev-loops/core": `^${version}` } }, null, 2)}\n`;
      await mkdir(path.join(dir, "packages", "core"), { recursive: true });
      await writeFile(path.join(dir, "package.json"), manifest("1.0.0", { test: "t" }), "utf8");
      await writeFile(path.join(dir, "packages", "core", "package.json"), manifest("1.0.0", { test: "t" }), "utf8");
      g("add", "-A");
      g("commit", "-qm", "base");
      const baseRef = g("rev-parse", "HEAD").trim();
      await writeFile(path.join(dir, "package.json"), manifest("1.1.0", { test: "t" }), "utf8");
      await writeFile(path.join(dir, "packages", "core", "package.json"), manifest("1.1.0", headScripts), "utf8");
      g("add", "-A");
      g("commit", "-qm", "head");
      const headSha = g("rev-parse", "HEAD").trim();
      const { config } = await loadDevLoopConfig({ repoRoot: dir });
      const marker = { visible: true, headSha, executionMode: "inline_single_agent", inlineReason: "under_threshold" };
      const enforcement = await buildFanoutEnforcement({
        repo: "owner/repo",
        pr: 17,
        currentHeadSha: headSha,
        draftGateMarker: marker,
        preApprovalGateMarker: marker,
        config,
        cwd: dir,
        hasFullLabel: false,
        baseRef,
      });
      for (const gate of enforcement.gates) {
        assert.equal(gate.scopeUnderThreshold, expected, gate.name);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

// #2982: the merge-gate re-verify caps on weighted wholeLogicLoc and the
// non-doc file count, not raw diff counts.
for (const [label, files, expected] of [
  ["weighted-under but raw-over (code + doc)", { "a.mjs": "export const a = 1;\n", "notes.md": Array.from({ length: 150 }, (_, i) => `line ${i}`).join("\n") + "\n" }, true],
  ["non-doc file count over maxFiles", { "a.mjs": "export const a = 1;\n", "b.mjs": "export const b = 1;\n", "c.mjs": "export const c = 1;\n" }, false],
]) {
  test(`buildFanoutEnforcement (#2982): ${label} sets scopeUnderThreshold=${expected}`, async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-fanout-weighted-"));
    try {
      const g = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
      g("init", "-q");
      g("config", "user.email", "t@t.t");
      g("config", "user.name", "t");
      g("config", "commit.gpgsign", "false");
      await writeFile(
        path.join(dir, ".devloops"),
        "version: 1\ngates:\n  requireFanoutEvidence: true\nlocalImplementation:\n  lightMode:\n    enabled: true\n    maxFiles: 2\n    maxLines: 40\n",
        "utf8",
      );
      await writeFile(path.join(dir, "base.md"), "base\n", "utf8");
      g("add", "-A");
      g("commit", "-qm", "base");
      const baseRef = g("rev-parse", "HEAD").trim();
      for (const [name, body] of Object.entries(files)) await writeFile(path.join(dir, name), body, "utf8");
      g("add", "-A");
      g("commit", "-qm", "head");
      const headSha = g("rev-parse", "HEAD").trim();
      const { config } = await loadDevLoopConfig({ repoRoot: dir });
      const marker = { visible: true, headSha, executionMode: "inline_single_agent", inlineReason: "under_threshold" };
      const enforcement = await buildFanoutEnforcement({
        repo: "owner/repo",
        pr: 17,
        currentHeadSha: headSha,
        draftGateMarker: marker,
        preApprovalGateMarker: marker,
        config,
        cwd: dir,
        hasFullLabel: false,
        baseRef,
      });
      for (const gate of enforcement.gates) {
        assert.equal(gate.scopeUnderThreshold, expected, gate.name);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

// ---------------------------------------------------------------------------
// #1984 (GATE-EXEC-PROPORTIONALITY): the merge gate RE-VERIFIES the recorded
// light-mode decision against the actual diff — a mislabelled-trivial verdict
// (risk-path touch, or a nonzero T1-tier size-outcome slice) is REJECTED even
// though it is genuinely tiny and under the file/line cap, and even though the
// marker itself claims `inlineReason: "under_threshold"`. The recorded reason
// is audit-only; every floor is recomputed from the diff.
// ---------------------------------------------------------------------------

test("buildFanoutEnforcement (#1984): a tiny diff touching a risk path is REJECTED at merge-gate re-verify despite a mislabelled 'trivial' inline marker", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-fanout-riskpath-"));
  try {
    const g = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
    g("init", "-q");
    g("config", "user.email", "t@t.t");
    g("config", "user.name", "t");
    g("config", "commit.gpgsign", "false");
    await writeFile(path.join(dir, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: true\nlocalImplementation:\n  lightMode:\n    enabled: true\n    maxFiles: 3\n    maxLines: 200\n", "utf8");
    await mkdir(path.join(dir, "scripts", "loop"), { recursive: true });
    await writeFile(path.join(dir, "base.md"), "base\n", "utf8");
    g("add", "-A");
    g("commit", "-qm", "base");
    const baseRef = g("rev-parse", "HEAD").trim();
    // ONE line, ONE file — genuinely under the maxFiles:3/maxLines:200 cap —
    // but the path itself is a shipped risk-path floor entry (scripts/**/*gate*).
    await writeFile(path.join(dir, "scripts", "loop", "some-gate-helper.mjs"), "export const x = 1;\n", "utf8");
    g("add", "-A");
    g("commit", "-qm", "head");
    const headSha = g("rev-parse", "HEAD").trim();

    const ledgerDir = path.join(dir, "tmp", "gate-findings", "owner-repo", "pr-18");
    await mkdir(ledgerDir, { recursive: true });
    for (const gate of ["draft_gate", "pre_approval_gate"]) {
      await writeFile(path.join(ledgerDir, `${gate}-${headSha}.json`), JSON.stringify({ gate, headSha, findings: [] }) + "\n", "utf8");
    }

    const { config } = await loadDevLoopConfig({ repoRoot: dir });
    // Mislabelled: the marker itself claims a clean under-threshold inline pass.
    const marker = (headOverride) => ({ visible: true, headSha: headOverride, executionMode: "inline_single_agent", inlineReason: "under_threshold" });

    const enforcement = await buildFanoutEnforcement({
      repo: "owner/repo",
      pr: 18,
      currentHeadSha: headSha,
      draftGateMarker: marker(headSha),
      preApprovalGateMarker: marker(headSha),
      config,
      cwd: dir,
      hasFullLabel: false,
      baseRef,
    });
    for (const gate of enforcement.gates) {
      assert.equal(gate.scopeUnderThreshold, false, gate.name);
    }
    const result = buildPreMergeGateCheck({
      currentHeadSha: headSha,
      draftGate: { visible: true, verdict: "clean" },
      preApprovalGateMarker: { visible: true, contractComplete: true, verdict: "clean", headSha, sizeOutcome: "pass", sizeTouchesT1: false },
    }, 0, null, enforcement);
    assert.equal(result.ok, false);
    assert.ok(result.failures.some((f) => f.includes("inline_single_agent")), JSON.stringify(result.failures));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("buildFanoutEnforcement (#4693): with a base ref name the size budget reads origin/<base>, not the recorded base commit", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-fanout-sizebase-"));
  try {
    const g = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
    g("init", "-q", "-b", "main");
    g("config", "user.email", "t@t.t");
    g("config", "user.name", "t");
    g("config", "commit.gpgsign", "false");
    const devloops = (size) => writeFile(
      path.join(dir, ".devloops"),
      `version: 1\ngates:\n  requireFanoutEvidence: true\n${size}localImplementation:\n  lightMode:\n    enabled: true\n    maxFiles: 3\n    maxLines: 200\n`,
      "utf8",
    );
    // The recorded base commit marks src/** as T1; the base branch tip no longer does.
    await devloops("  size:\n    tiers:\n      t1:\n        patterns: [\"src/**\"]\n");
    g("add", "-A");
    g("commit", "-qm", "base");
    const baseRef = g("rev-parse", "HEAD").trim();
    await devloops("");
    g("add", "-A");
    g("commit", "-qm", "base tip");
    g("update-ref", "refs/remotes/origin/main", "HEAD");
    g("checkout", "-q", "-b", "feature", baseRef);
    await mkdir(path.join(dir, "src"), { recursive: true });
    await writeFile(path.join(dir, "src", "a.mjs"), "export const a = () => 1;\n", "utf8");
    g("add", "-A");
    g("commit", "-qm", "head");
    const headSha = g("rev-parse", "HEAD").trim();

    const { config } = await loadDevLoopConfig({ repoRoot: dir });
    const marker = { visible: true, headSha, executionMode: "inline_single_agent", inlineReason: "under_threshold" };
    const scope = async (baseRefName) => (await buildFanoutEnforcement({
      repo: "owner/repo", pr: 19, currentHeadSha: headSha, draftGateMarker: marker, preApprovalGateMarker: marker,
      config, cwd: dir, hasFullLabel: false, baseRef, baseRefName,
    })).gates.map((gate) => gate.scopeUnderThreshold);
    assert.deepEqual(await scope(null), [false, false]);
    assert.deepEqual(await scope("main"), [true, true]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("buildFanoutEnforcement (#1984): a tiny diff whose size-budget outcome touches the T1 risk tier is REJECTED at merge-gate re-verify", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-fanout-t1-"));
  try {
    const g = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
    g("init", "-q");
    g("config", "user.email", "t@t.t");
    g("config", "user.name", "t");
    g("config", "commit.gpgsign", "false");
    await writeFile(
      path.join(dir, ".devloops"),
      "version: 1\ngates:\n  requireFanoutEvidence: true\n  size:\n    tiers:\n      t1:\n        patterns: [\"risky/**\"]\nlocalImplementation:\n  lightMode:\n    enabled: true\n    maxFiles: 3\n    maxLines: 200\n",
      "utf8",
    );
    await mkdir(path.join(dir, "risky"), { recursive: true });
    await writeFile(path.join(dir, "base.md"), "base\n", "utf8");
    g("add", "-A");
    g("commit", "-qm", "base");
    const baseRef = g("rev-parse", "HEAD").trim();
    // ONE line in a configured T1-tier path — not a shipped risk-path floor
    // entry, genuinely tiny, but the size-outcome T1 floor still fires.
    await writeFile(path.join(dir, "risky", "billing.mjs"), "export const charge = () => 1;\n", "utf8");
    g("add", "-A");
    g("commit", "-qm", "head");
    const headSha = g("rev-parse", "HEAD").trim();

    const ledgerDir = path.join(dir, "tmp", "gate-findings", "owner-repo", "pr-19");
    await mkdir(ledgerDir, { recursive: true });
    for (const gate of ["draft_gate", "pre_approval_gate"]) {
      await writeFile(path.join(ledgerDir, `${gate}-${headSha}.json`), JSON.stringify({ gate, headSha, findings: [] }) + "\n", "utf8");
    }

    const { config } = await loadDevLoopConfig({ repoRoot: dir });
    const marker = (headOverride) => ({ visible: true, headSha: headOverride, executionMode: "inline_single_agent", inlineReason: "under_threshold" });

    const enforcement = await buildFanoutEnforcement({
      repo: "owner/repo",
      pr: 19,
      currentHeadSha: headSha,
      draftGateMarker: marker(headSha),
      preApprovalGateMarker: marker(headSha),
      config,
      cwd: dir,
      hasFullLabel: false,
      baseRef,
    });
    for (const gate of enforcement.gates) {
      assert.equal(gate.scopeUnderThreshold, false, gate.name);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("buildFanoutEnforcement accepts a light inline verdict for source + test + fragment and rejects it once the counted scope exceeds the cap", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-fanout-fragment-"));
  try {
    const g = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
    g("init", "-q");
    g("config", "user.email", "t@t.t");
    g("config", "user.name", "t");
    g("config", "commit.gpgsign", "false");
    await writeFile(path.join(dir, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: true\nlocalImplementation:\n  lightMode:\n    enabled: true\n    maxFiles: 2\n    maxLines: 40\n", "utf8");
    await writeFile(path.join(dir, "base.md"), "base\n", "utf8");
    g("add", "-A");
    g("commit", "-qm", "base");
    const baseRef = g("rev-parse", "HEAD").trim();
    const check = async (files) => {
      for (const [rel, content] of Object.entries(files)) {
        await mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
        await writeFile(path.join(dir, rel), content, "utf8");
      }
      g("add", "-A");
      g("commit", "-qm", "head");
      const headSha = g("rev-parse", "HEAD").trim();
      const ledgerDir = path.join(dir, "tmp", "gate-findings", "owner-repo", "pr-20");
      await mkdir(ledgerDir, { recursive: true });
      for (const gate of ["draft_gate", "pre_approval_gate"]) {
        await writeFile(path.join(ledgerDir, `${gate}-${headSha}.json`), JSON.stringify({ gate, headSha, findings: [] }) + "\n", "utf8");
      }
      const { config } = await loadDevLoopConfig({ repoRoot: dir });
      const marker = { visible: true, headSha, executionMode: "inline_single_agent", inlineReason: "under_threshold" };
      const enforcement = await buildFanoutEnforcement({
        repo: "owner/repo", pr: 20, currentHeadSha: headSha, draftGateMarker: marker, preApprovalGateMarker: marker,
        config, cwd: dir, hasFullLabel: false, baseRef,
      });
      return buildPreMergeGateCheck({
        currentHeadSha: headSha,
        draftGate: { visible: true, verdict: "clean" },
        preApprovalGateMarker: { visible: true, contractComplete: true, verdict: "clean", headSha, sizeOutcome: "pass", sizeTouchesT1: false },
      }, 0, null, enforcement);
    };
    const accepted = await check({ "src/util.mjs": "export const x = 1;\n", "test/util.test.mjs": "import './x';\n", "changes/1-util.md": "Fix.\n" });
    assert.equal(accepted.ok, true, JSON.stringify(accepted.failures));
    const rejected = await check({ "src/other.mjs": "export const y = 2;\n" });
    assert.equal(rejected.ok, false);
    assert.ok(rejected.failures.some((f) => f.includes("inline_single_agent")), JSON.stringify(rejected.failures));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// The angle pool and fanout groups resolve from the PR HEAD commit's config, so
// a regroup or pool edit validates from any checkout, unless the base unit-count
// floor refuses it. Mandatory angles are the union of the base ref's and the
// head's, so a head cannot narrow them.
// ---------------------------------------------------------------------------

// requireFanoutProvenance stays off (default) in these fixtures: it only
// gates the distinctReviewers-floor/pairing layer, which is orthogonal to
// this issue and already covered by the AC7 tests above. Mandatory-angle
// coverage (this issue's concern) is enforced independently of that flag.
// `pr-checklist` is a built-in mandatory default (BUILT_IN_DEFAULTS) that
// merges into every preApproval config regardless of this fixture, so every
// ledger below must also record it or trip an unrelated missing-mandatory
// failure. The shipped extension-defaults "holistic" angle is also mandatory
// by default; disable it here so this fixture's rename-class pair stays
// scoped to the one angle under test.
const RENAME_CLASS_DEVLOOPS = (mandatoryAngleName) => [
  "version: 1",
  "gates:",
  "  requireFanoutEvidence: true",
  "  preApproval:",
  "    angles:",
  "      - dry",
  "      - kiss",
  `      - name: ${mandatoryAngleName}`,
  "        mandatory: true",
  "      - name: holistic",
  "        enabled: false",
  "",
].join("\n");

test("buildFanoutEnforcement: a rename of a base mandatory angle keeps the old name mandatory and fails a ledger that omits it", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-fanout-head-config-rename-"));
  try {
    const g = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
    g("init", "-q");
    g("config", "user.email", "t@t.t");
    g("config", "user.name", "t");
    g("config", "commit.gpgsign", "false");
    await writeFile(path.join(dir, ".devloops"), RENAME_CLASS_DEVLOOPS("legacy-mandatory"), "utf8");
    g("add", "-A");
    g("commit", "-qm", "base (old angle name)");
    const baseSha = g("rev-parse", "HEAD").trim();
    await writeFile(path.join(dir, ".devloops"), RENAME_CLASS_DEVLOOPS("renamed-mandatory"), "utf8");
    g("add", "-A");
    g("commit", "-qm", "rename legacy-mandatory -> renamed-mandatory");
    const headSha = g("rev-parse", "HEAD").trim();
    // The invoking checkout predates the rename: check back out to base so
    // the on-disk .devloops still carries the OLD angle name, exactly like a
    // pre-merge main that hasn't seen the PR's config change yet.
    g("update-ref", "refs/remotes/origin/main", baseSha);
    g("checkout", "-q", baseSha);

    const ledgerDir = path.join(dir, "tmp", "gate-findings", "owner-repo", "pr-1972");
    await mkdir(ledgerDir, { recursive: true });
    // The fan-out ran under the PR HEAD's NEW config, recording the RENAMED
    // angle (plus the always-mandatory pr-checklist default) — a fully
    // conformant round under the NEW config.
    await writeFile(
      path.join(ledgerDir, `pre_approval_gate-${headSha}.json`),
      `${JSON.stringify({
        gate: "pre_approval_gate", headSha, findings: [],
        provenance: {
          distinctReviewers: 1,
          perAngle: [
            { angle: "dry", reviewer: "review-a" },
            { angle: "kiss", reviewer: "review-a" },
            { angle: "renamed-mandatory", reviewer: "review-a" },
            { angle: "pr-checklist", reviewer: "review-a" },
          ],
        },
      })}\n`,
      "utf8",
    );

    // Invoking checkout's own on-disk config still carries the OLD name.
    const { config } = await loadDevLoopConfig({ repoRoot: dir });
    const marker = { visible: true, headSha, executionMode: "fanout_fanin" };
    const enforcement = await buildFanoutEnforcement({
      repo: "owner/repo", pr: 1972, currentHeadSha: headSha,
      draftGateMarker: { visible: false }, preApprovalGateMarker: marker,
      config, cwd: dir, hasFullLabel: false, baseRefName: "main",
    });
    const gate = enforcement.gates.find((entry) => entry.name === "pre_approval_gate");
    assert.ok(gate.mandatoryAngles.includes("renamed-mandatory"), JSON.stringify(gate.mandatoryAngles));
    assert.ok(gate.mandatoryAngles.includes("legacy-mandatory"), JSON.stringify(gate.mandatoryAngles));
    const result = buildPreMergeGateCheck({
      currentHeadSha: headSha,
      draftGate: { visible: true, verdict: "clean" },
      preApprovalGateMarker: { visible: true, contractComplete: true, verdict: "clean", headSha, sizeOutcome: "pass", sizeTouchesT1: false },
    }, 0, null, enforcement);
    assert.equal(result.ok, false);
    assert.ok(result.failures.some((f) => f.includes("missing mandatory angle(s): legacy-mandatory;")), JSON.stringify(result.failures));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("buildFanoutEnforcement (#1972, AC3): a ledger that violates the PR HEAD config still fails closed", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-fanout-head-config-violation-"));
  try {
    const g = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
    g("init", "-q");
    g("config", "user.email", "t@t.t");
    g("config", "user.name", "t");
    g("config", "commit.gpgsign", "false");
    await writeFile(path.join(dir, ".devloops"), RENAME_CLASS_DEVLOOPS("legacy-mandatory"), "utf8");
    g("add", "-A");
    g("commit", "-qm", "base (old angle name)");
    const baseSha = g("rev-parse", "HEAD").trim();
    await writeFile(path.join(dir, ".devloops"), RENAME_CLASS_DEVLOOPS("renamed-mandatory"), "utf8");
    g("add", "-A");
    g("commit", "-qm", "rename legacy-mandatory -> renamed-mandatory");
    const headSha = g("rev-parse", "HEAD").trim();
    g("checkout", "-q", baseSha);

    const ledgerDir = path.join(dir, "tmp", "gate-findings", "owner-repo", "pr-1973");
    await mkdir(ledgerDir, { recursive: true });
    // Non-conformant even under the NEW head config: the mandatory
    // "renamed-mandatory" angle is never recorded — the fix changes which
    // config is authoritative, not whether angle coverage is enforced.
    await writeFile(
      path.join(ledgerDir, `pre_approval_gate-${headSha}.json`),
      `${JSON.stringify({
        gate: "pre_approval_gate", headSha, findings: [],
        provenance: {
          distinctReviewers: 1,
          perAngle: [
            { angle: "dry", reviewer: "review-a" },
            { angle: "kiss", reviewer: "review-a" },
            { angle: "pr-checklist", reviewer: "review-a" },
          ],
        },
      })}\n`,
      "utf8",
    );

    const { config } = await loadDevLoopConfig({ repoRoot: dir });
    const marker = { visible: true, headSha, executionMode: "fanout_fanin" };
    const enforcement = await buildFanoutEnforcement({
      repo: "owner/repo", pr: 1973, currentHeadSha: headSha,
      draftGateMarker: { visible: false }, preApprovalGateMarker: marker,
      config, cwd: dir, hasFullLabel: false,
    });
    const gate = enforcement.gates.find((entry) => entry.name === "pre_approval_gate");
    assert.ok(gate.mandatoryAngles.includes("renamed-mandatory"), JSON.stringify(gate.mandatoryAngles));
    const result = buildPreMergeGateCheck({
      currentHeadSha: headSha,
      draftGate: { visible: true, verdict: "clean" },
      preApprovalGateMarker: { visible: true, contractComplete: true, verdict: "clean", headSha },
    }, 0, null, enforcement);
    assert.equal(result.ok, false);
    assert.ok(
      result.failures.some((f) => f.includes("renamed-mandatory")),
      JSON.stringify(result.failures),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("buildFanoutEnforcement (#1972, AC4): angle-layer config falls back to the invoking checkout, without loosening enforcement, when the head commit is unresolvable locally", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-fanout-head-config-fallback-commit-"));
  try {
    const g = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
    g("init", "-q");
    g("config", "user.email", "t@t.t");
    g("config", "user.name", "t");
    g("config", "commit.gpgsign", "false");
    await writeFile(
      path.join(dir, ".devloops"),
      [
        "version: 1",
        "gates:",
        "  requireFanoutEvidence: true",
        "  preApproval:",
        "    angles:",
        "      - dry",
        "      - name: invoking-mandatory",
        "        mandatory: true",
        "",
      ].join("\n"),
      "utf8",
    );
    g("add", "-A");
    g("commit", "-qm", "base");
    const { config } = await loadDevLoopConfig({ repoRoot: dir });

    // A plausible-looking but locally-unresolvable head SHA — never fetched
    // into any checkout sharing this .git (unlike a real PR head, which the
    // reviewing worktree always has).
    const unresolvableSha = "f".repeat(40);
    const ledgerDir = path.join(dir, "tmp", "gate-findings", "owner-repo", "pr-1974");
    await mkdir(ledgerDir, { recursive: true });
    await writeFile(
      path.join(ledgerDir, `pre_approval_gate-${unresolvableSha}.json`),
      `${JSON.stringify({
        gate: "pre_approval_gate", headSha: unresolvableSha, findings: [],
        provenance: {
          distinctReviewers: 1,
          perAngle: [
            { angle: "dry", reviewer: "review-a" },
            { angle: "invoking-mandatory", reviewer: "review-a" },
            { angle: "pr-checklist", reviewer: "review-a" },
          ],
        },
      })}\n`,
      "utf8",
    );
    const marker = { visible: true, headSha: unresolvableSha, executionMode: "fanout_fanin" };
    const enforcement = await buildFanoutEnforcement({
      repo: "owner/repo", pr: 1974, currentHeadSha: unresolvableSha,
      draftGateMarker: { visible: false }, preApprovalGateMarker: marker,
      config, cwd: dir, hasFullLabel: false,
    });
    const gate = enforcement.gates.find((entry) => entry.name === "pre_approval_gate");
    // Fell back to the invoking checkout's OWN mandatory angle — never
    // silently dropped/emptied, never looser than today's behavior.
    assert.ok(gate.mandatoryAngles.includes("invoking-mandatory"), JSON.stringify(gate.mandatoryAngles));
    assert.ok(gate.provenance, "a ledger conformant with the invoking (fallback) config still validates");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("buildFanoutEnforcement (#1972, AC4): angle-layer config fails closed with config_load_failed when the PR head's .devloops fails to parse", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-fanout-head-config-fallback-parse-"));
  try {
    const g = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
    g("init", "-q");
    g("config", "user.email", "t@t.t");
    g("config", "user.name", "t");
    g("config", "commit.gpgsign", "false");
    const goodDevloops = [
      "version: 1",
      "gates:",
      "  requireFanoutEvidence: true",
      "  preApproval:",
      "    angles:",
      "      - dry",
      "      - name: invoking-mandatory",
      "        mandatory: true",
      "",
    ].join("\n");
    await writeFile(path.join(dir, ".devloops"), goodDevloops, "utf8");
    g("add", "-A");
    g("commit", "-qm", "base (valid config)");
    const baseSha = g("rev-parse", "HEAD").trim();
    // The PR head commits a malformed .devloops (a genuine parse failure,
    // not a legitimate absence of the file).
    await writeFile(path.join(dir, ".devloops"), "gates: [unterminated", "utf8");
    g("add", "-A");
    g("commit", "-qm", "malformed head config");
    const headSha = g("rev-parse", "HEAD").trim();
    g("checkout", "-q", baseSha); // invoking checkout: valid config on disk

    const ledgerDir = path.join(dir, "tmp", "gate-findings", "owner-repo", "pr-1975");
    await mkdir(ledgerDir, { recursive: true });
    await writeFile(
      path.join(ledgerDir, `pre_approval_gate-${headSha}.json`),
      `${JSON.stringify({
        gate: "pre_approval_gate", headSha, findings: [],
        provenance: {
          distinctReviewers: 1,
          perAngle: [
            { angle: "dry", reviewer: "review-a" },
            { angle: "invoking-mandatory", reviewer: "review-a" },
            { angle: "pr-checklist", reviewer: "review-a" },
          ],
        },
      })}\n`,
      "utf8",
    );

    const { config } = await loadDevLoopConfig({ repoRoot: dir });
    const marker = { visible: true, headSha, executionMode: "fanout_fanin" };
    // The head's malformed .devloops fails closed; it is never accepted
    // against the older invoking angle set.
    await assert.rejects(
      buildFanoutEnforcement({
        repo: "owner/repo", pr: 1975, currentHeadSha: headSha,
        draftGateMarker: { visible: false }, preApprovalGateMarker: marker,
        config, cwd: dir, hasFullLabel: false,
      }),
      (error) => error.code === "config_load_failed",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("buildFanoutEnforcement: a broken BASE layer (.pi/dev-loop/defaults) on the invoking checkout does not force a fallback away from a validly-parsed HEAD .devloops override", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-fanout-head-config-base-layer-broken-"));
  try {
    const g = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
    g("init", "-q");
    g("config", "user.email", "t@t.t");
    g("config", "user.name", "t");
    g("config", "commit.gpgsign", "false");
    await writeFile(
      path.join(dir, ".devloops"),
      [
        "version: 1",
        "gates:",
        "  requireFanoutEvidence: true",
        "  preApproval:",
        "    angles:",
        "      - dry",
        "      - name: base-mandatory",
        "        mandatory: true",
        "",
      ].join("\n"),
      "utf8",
    );
    g("add", "-A");
    g("commit", "-qm", "base (valid config)");
    const baseSha = g("rev-parse", "HEAD").trim();
    await writeFile(
      path.join(dir, ".devloops"),
      [
        "version: 1",
        "gates:",
        "  requireFanoutEvidence: true",
        "  preApproval:",
        "    angles:",
        "      - dry",
        "      - name: head-mandatory",
        "        mandatory: true",
        "",
      ].join("\n"),
      "utf8",
    );
    g("add", "-A");
    g("commit", "-qm", "head (valid, distinct mandatory angle)");
    const headSha = g("rev-parse", "HEAD").trim();
    g("checkout", "-q", baseSha); // invoking checkout: base .devloops on disk

    // The invoking checkout's own BASE layer (.pi/dev-loop/defaults) is
    // malformed — unrelated to, and independent from, the HEAD .devloops
    // override's own validity. This is read from `repoRoot` on disk in BOTH
    // the invoking config load and the head-resolved config load, so it
    // cannot be "fixed" by falling back; falling back on it would only
    // discard the validly-parsed HEAD override.
    await mkdir(path.join(dir, ".pi", "dev-loop"), { recursive: true });
    await writeFile(path.join(dir, ".pi", "dev-loop", "defaults.yaml"), "gates: [unterminated", "utf8");

    const ledgerDir = path.join(dir, "tmp", "gate-findings", "owner-repo", "pr-1977");
    await mkdir(ledgerDir, { recursive: true });
    await writeFile(
      path.join(ledgerDir, `pre_approval_gate-${headSha}.json`),
      `${JSON.stringify({
        gate: "pre_approval_gate", headSha, findings: [],
        provenance: {
          distinctReviewers: 1,
          perAngle: [
            { angle: "dry", reviewer: "review-a" },
            { angle: "head-mandatory", reviewer: "review-a" },
            { angle: "pr-checklist", reviewer: "review-a" },
          ],
        },
      })}\n`,
      "utf8",
    );

    const { config } = await loadDevLoopConfig({ repoRoot: dir });
    const marker = { visible: true, headSha, executionMode: "fanout_fanin" };
    const enforcement = await buildFanoutEnforcement({
      repo: "owner/repo", pr: 1977, currentHeadSha: headSha,
      draftGateMarker: { visible: false }, preApprovalGateMarker: marker,
      config, cwd: dir, hasFullLabel: false,
    });
    const gate = enforcement.gates.find((entry) => entry.name === "pre_approval_gate");
    // Resolved from the HEAD .devloops, not the invoking (base) checkout's —
    // the broken base layer must not have triggered a fallback.
    assert.ok(gate.mandatoryAngles.includes("head-mandatory"), JSON.stringify(gate.mandatoryAngles));
    // The invoking floor (no base ref name) still applies to mandatory angles; the pool stays the head's.
    assert.ok(!gate.anglePool.includes("base-mandatory"), JSON.stringify(gate.anglePool));
    assert.ok(gate.provenance, "a ledger conformant with the HEAD config still validates");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("buildFanoutEnforcement (#1972): a PR head commit that resolves but never committed a .devloops resolves HEAD DEFAULTS, not the invoking checkout's own on-disk .devloops", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-fanout-head-config-no-devloops-"));
  try {
    const g = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
    g("init", "-q");
    g("config", "user.email", "t@t.t");
    g("config", "user.name", "t");
    g("config", "commit.gpgsign", "false");
    // The HEAD commit never carries a .devloops at any extension.
    await writeFile(path.join(dir, "README.md"), "no devloops here\n", "utf8");
    g("add", "-A");
    g("commit", "-qm", "head commit with no .devloops");
    const headSha = g("rev-parse", "HEAD").trim();

    // The invoking checkout's OWN on-disk .devloops (untracked — never
    // committed) carries a mandatory angle with a name distinct from any
    // head default, so a resolved "invoking-mandatory" would prove a
    // wrongful fallback to the invoking checkout instead of HEAD defaults.
    await writeFile(
      path.join(dir, ".devloops"),
      [
        "version: 1",
        "gates:",
        "  requireFanoutEvidence: true",
        "  preApproval:",
        "    angles:",
        "      - dry",
        "      - name: invoking-mandatory",
        "        mandatory: true",
        "",
      ].join("\n"),
      "utf8",
    );

    const { config } = await loadDevLoopConfig({ repoRoot: dir });
    const marker = { visible: true, headSha, executionMode: "fanout_fanin" };
    const enforcement = await buildFanoutEnforcement({
      repo: "owner/repo", pr: 1976, currentHeadSha: headSha,
      draftGateMarker: { visible: false }, preApprovalGateMarker: marker,
      config, cwd: dir, hasFullLabel: false,
    });
    const gate = enforcement.gates.find((entry) => entry.name === "pre_approval_gate");
    // Resolved from HEAD DEFAULTS (extensionDefaults' built-in mandatory
    // "pr-checklist"), never the invoking checkout's own "invoking-mandatory"
    // — proving `raw: null` (head resolves, no committed .devloops) took the
    // defaults branch instead of silently falling back to the invoking
    // config the way an unresolvable head SHA would.
    assert.ok(gate.mandatoryAngles.includes("pr-checklist"), JSON.stringify(gate.mandatoryAngles));
    assert.ok(!gate.anglePool.includes("invoking-mandatory"), JSON.stringify(gate.anglePool));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("buildFanoutEnforcement: gate ACTIVATION stays sourced from the invoking config, not the PR head's own .devloops", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-fanout-activation-invoking-"));
  try {
    const g = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
    g("init", "-q");
    g("config", "user.email", "t@t.t");
    g("config", "user.name", "t");
    g("config", "commit.gpgsign", "false");
    const baseDevloops = [
      "version: 1",
      "gates:",
      "  requireFanoutEvidence: true",
      "  preApproval:",
      "    required: true",
      "",
    ].join("\n");
    await writeFile(path.join(dir, ".devloops"), baseDevloops, "utf8");
    g("add", "-A");
    g("commit", "-qm", "base (gate required)");
    const baseSha = g("rev-parse", "HEAD").trim();
    // The PR's own HEAD commit turns the gate OFF — this must not be able to
    // remove the gate from enforcement when the invoking checkout still
    // requires it.
    const headDevloops = [
      "version: 1",
      "gates:",
      "  requireFanoutEvidence: true",
      "  preApproval:",
      "    required: false",
      "",
    ].join("\n");
    await writeFile(path.join(dir, ".devloops"), headDevloops, "utf8");
    g("add", "-A");
    g("commit", "-qm", "head (gate turned off in its own config)");
    const headSha = g("rev-parse", "HEAD").trim();
    g("checkout", "-q", baseSha); // invoking checkout: gate still required on disk

    const { config } = await loadDevLoopConfig({ repoRoot: dir });
    const marker = { visible: true, headSha, executionMode: "fanout_fanin" };
    const enforcement = await buildFanoutEnforcement({
      repo: "owner/repo", pr: 1978, currentHeadSha: headSha,
      draftGateMarker: { visible: false }, preApprovalGateMarker: marker,
      config, cwd: dir, hasFullLabel: false,
    });
    // The gate must still be present/enforced: activation reads the invoking
    // config's `required: true`, never the head's own `required: false`.
    const gate = enforcement.gates.find((entry) => entry.name === "pre_approval_gate");
    assert.ok(gate, `pre_approval_gate must stay enforced; got gates: ${JSON.stringify(enforcement.gates.map((e) => e.name))}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("buildFanoutEnforcement: a read failure on a .devloops that genuinely exists at the PR head falls back to policy config, never head defaults", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-fanout-head-config-read-failure-"));
  try {
    const g = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
    g("init", "-q");
    g("config", "user.email", "t@t.t");
    g("config", "user.name", "t");
    g("config", "commit.gpgsign", "false");
    await writeFile(
      path.join(dir, ".devloops"),
      [
        "version: 1",
        "gates:",
        "  requireFanoutEvidence: true",
        "  preApproval:",
        "    angles:",
        "      - dry",
        "      - name: invoking-mandatory",
        "        mandatory: true",
        "",
      ].join("\n"),
      "utf8",
    );
    g("add", "-A");
    g("commit", "-qm", "base");
    // The PR HEAD's .devloops genuinely EXISTS at this ref but is oversized —
    // larger than readHeadDevloopsSource's generous maxBuffer — so `git show`
    // fails on a real read error, not on path absence. This must fail CLOSED
    // (fall back to policy config), never fall through to the head-defaults
    // (`raw: null`) branch the way a genuinely-absent `.devloops` would.
    const oversizedDevloops = `${[
      "version: 1",
      "gates:",
      "  requireFanoutEvidence: true",
      "  preApproval:",
      "    angles:",
      "      - dry",
      "      - name: head-mandatory",
      "        mandatory: true",
    ].join("\n")}\n# padding: ${"x".repeat(9 * 1024 * 1024)}\n`;
    await writeFile(path.join(dir, ".devloops"), oversizedDevloops, "utf8");
    g("add", "-A");
    g("commit", "-qm", "head (oversized .devloops)");
    const headSha = g("rev-parse", "HEAD").trim();
    g("checkout", "-q", "HEAD~1"); // invoking checkout: base config on disk

    const ledgerDir = path.join(dir, "tmp", "gate-findings", "owner-repo", "pr-1979");
    await mkdir(ledgerDir, { recursive: true });
    await writeFile(
      path.join(ledgerDir, `pre_approval_gate-${headSha}.json`),
      `${JSON.stringify({
        gate: "pre_approval_gate", headSha, findings: [],
        provenance: {
          distinctReviewers: 1,
          perAngle: [
            { angle: "dry", reviewer: "review-a" },
            { angle: "invoking-mandatory", reviewer: "review-a" },
            { angle: "pr-checklist", reviewer: "review-a" },
          ],
        },
      })}\n`,
      "utf8",
    );

    const { config } = await loadDevLoopConfig({ repoRoot: dir });
    const marker = { visible: true, headSha, executionMode: "fanout_fanin" };
    const enforcement = await buildFanoutEnforcement({
      repo: "owner/repo", pr: 1979, currentHeadSha: headSha,
      draftGateMarker: { visible: false }, preApprovalGateMarker: marker,
      config, cwd: dir, hasFullLabel: false,
    });
    const gate = enforcement.gates.find((entry) => entry.name === "pre_approval_gate");
    // Fell back to the invoking checkout's mandatory angle — never the
    // unreadable head override's own distinct mandatory angle.
    assert.ok(gate.mandatoryAngles.includes("invoking-mandatory"), JSON.stringify(gate.mandatoryAngles));
    assert.ok(!gate.mandatoryAngles.includes("head-mandatory"), JSON.stringify(gate.mandatoryAngles));
    assert.ok(gate.provenance, "a ledger conformant with the fallback (invoking) config still validates");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Base floor: `origin/main` holds `base`, the PR head holds `head`, and the
// invoking checkout's disk holds `invoking` (default: the base file).
const floorDevloops = (...angleLines) => [
  "version: 1",
  "gates:",
  "  requireFanoutEvidence: true",
  "  preApproval:",
  "    angles:",
  "      - dry",
  ...angleLines,
  "      - name: holistic",
  "        enabled: false",
  "",
].join("\n");
const MANDATORY_SEC = floorDevloops("      - name: sec", "        mandatory: true");

const writeDefaults = async (dir, content) => {
  await mkdir(path.join(dir, ".pi", "dev-loop"), { recursive: true });
  await writeFile(path.join(dir, ".pi", "dev-loop", "defaults.yaml"), content, "utf8");
};

async function withFloorRepo({ base, head, invoking, baseDefaults }, run) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-fanout-base-floor-"));
  try {
    const g = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
    g("init", "-q");
    g("config", "user.email", "t@t.t");
    g("config", "user.name", "t");
    g("config", "commit.gpgsign", "false");
    const commit = async (devloops) => {
      if (devloops !== null) await writeFile(path.join(dir, ".devloops"), devloops, "utf8");
      g("add", "-A");
      g("commit", "-qm", "c", "--allow-empty");
      return g("rev-parse", "HEAD").trim();
    };
    if (baseDefaults) await writeDefaults(dir, baseDefaults);
    const baseSha = await commit(base);
    g("update-ref", "refs/remotes/origin/main", baseSha);
    const committedHeadSha = await commit(head);
    g("checkout", "-q", baseSha);
    if (invoking) await writeFile(path.join(dir, ".devloops"), invoking, "utf8");

    const enforce = async (ledgerAngles, { baseRefName = "main", provenance, headSha = committedHeadSha, skipFanoutLedgerCheck = false } = {}) => {
      const ledgerDir = path.join(dir, "tmp", "gate-findings", "owner-repo", "pr-4113");
      await mkdir(ledgerDir, { recursive: true });
      await writeFile(path.join(ledgerDir, `pre_approval_gate-${headSha}.json`), JSON.stringify({
        gate: "pre_approval_gate", headSha, findings: [],
        provenance: provenance ?? { distinctReviewers: 1, perAngle: ledgerAngles.map((angle) => ({ angle, reviewer: "review-a" })) },
      }), "utf8");
      const body = ["Gate review: pre_approval_gate", `Reviewed head SHA: ${headSha}`, "Verdict: clean", "Findings summary: no issues found", "Next action: await final human approval", "**Execution mode:** fanout_fanin"].join("\n");
      const runChild = async (_cmd, args) => {
        const joined = args.join(" ");
        const out = joined.startsWith("pr view") ? { headRefOid: headSha, baseRefName: "main" }
          : joined.includes("/issues/") ? [[{ id: 1, body, updated_at: "2026-05-29T22:00:00Z" }]]
            : joined.includes("/reviews") ? [[]] : null;
        return { code: 0, stdout: out === null ? "" : JSON.stringify(trustCommentFixtures(out)), stderr: "" };
      };
      const { fanoutEnforcement } = await detectCheckpointEvidence(
        { repo: "owner/repo", pr: 4113, ...(baseRefName ? { baseRefName } : {}) },
        { env: { GH_TOKEN: "t" }, ghCommand: "gh", runChild, cwd: dir },
      );
      const gate = fanoutEnforcement.gates.find((entry) => entry.name === "pre_approval_gate");
      const result = buildPreMergeGateCheck({
        currentHeadSha: headSha,
        draftGate: { visible: true, verdict: "clean" },
        preApprovalGateMarker: { visible: true, contractComplete: true, verdict: "clean", headSha, sizeOutcome: "pass", sizeTouchesT1: false },
      }, 0, null, fanoutEnforcement, { skipFanoutLedgerCheck });
      return { gate, result, fanoutEnforcement };
    };
    await run({ dir, enforce, headSha: committedHeadSha });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const missesSec = (result) => result.failures.some((f) => f.includes("missing mandatory angle(s): sec;"));
const baseRefused = (ref) => (error) => error.code === "config_load_failed"
  && error.message.includes(`origin/${ref}`)
  && error.message.includes(`run \`git fetch origin ${ref}\` or fix the base .devloops or .pi/dev-loop/defaults, then call merge-pr again`);

test("base floor: a head that disables a base mandatory angle fails coverage", async () => {
  const head = floorDevloops("      - name: sec", "        enabled: false");
  await withFloorRepo({ base: MANDATORY_SEC, head }, async ({ enforce }) => {
    const { result } = await enforce(["dry", "pr-checklist"]);
    assert.ok(missesSec(result), JSON.stringify(result.failures));
  });
});

test("base floor: a head that drops the mandatory flag fails without the angle and passes with it", async () => {
  await withFloorRepo({ base: MANDATORY_SEC, head: floorDevloops("      - sec") }, async ({ enforce }) => {
    const omitted = await enforce(["dry", "pr-checklist"]);
    assert.ok(missesSec(omitted.result), JSON.stringify(omitted.result.failures));
    const recorded = await enforce(["dry", "sec", "pr-checklist"]);
    assert.equal(recorded.result.ok, true, JSON.stringify(recorded.result.failures));
  });
});

test("base floor: the floor is read from origin/<base>, not from the invoking checkout's disk", async () => {
  const dropped = floorDevloops("      - sec");
  await withFloorRepo({ base: MANDATORY_SEC, head: dropped, invoking: dropped }, async ({ enforce }) => {
    const { gate } = await enforce(["dry", "pr-checklist"]);
    assert.ok(gate.mandatoryAngles.includes("sec"), JSON.stringify(gate.mandatoryAngles));
  });
});

test("base floor: an unresolvable base ref fails closed with config_load_failed and the recovery", async () => {
  await withFloorRepo({ base: MANDATORY_SEC, head: MANDATORY_SEC }, async ({ enforce }) => {
    await assert.rejects(enforce(["dry", "sec", "pr-checklist"], { baseRefName: "nope" }), baseRefused("nope"));
  });
});

test("base floor: an invalid base .devloops fails closed with config_load_failed and the recovery", async () => {
  const invalid = "version: 1\ngates:\n  requireFanoutEvidence: notabool\n";
  await withFloorRepo({ base: invalid, head: MANDATORY_SEC, invoking: MANDATORY_SEC }, async ({ enforce }) => {
    await assert.rejects(enforce(["dry", "sec", "pr-checklist"]), baseRefused("main"));
  });
});

const DEFAULTS_FANOUT_OFF = "version: 1\ngates:\n  requireFanoutEvidence: false\n";

test("base defaults: a disk defaults key the base omits does not turn off enforcement", async () => {
  await withFloorRepo({ base: null, head: null }, async ({ dir, enforce }) => {
    await writeDefaults(dir, DEFAULTS_FANOUT_OFF);
    const { fanoutEnforcement } = await enforce(["dry"]);
    assert.equal(fanoutEnforcement.required, true);
  });
});

test("base defaults: a key in the origin/<base> defaults file applies without a disk file", async () => {
  await withFloorRepo({ base: null, head: null, baseDefaults: DEFAULTS_FANOUT_OFF }, async ({ dir, enforce }) => {
    await rm(path.join(dir, ".pi"), { recursive: true, force: true });
    const { fanoutEnforcement } = await enforce(["dry"]);
    assert.equal(fanoutEnforcement.required, false);
  });
});

test("base defaults: an oversized base defaults blob fails closed with config_load_failed and the recovery", async () => {
  const oversized = `${DEFAULTS_FANOUT_OFF}# padding: ${"x".repeat(9 * 1024 * 1024)}\n`;
  await withFloorRepo({ base: null, head: null, baseDefaults: oversized }, async ({ enforce }) => {
    await assert.rejects(enforce(["dry"]), baseRefused("main"));
  });
});

test("base defaults: a base defaults file with a missing blob fails closed, not absent", async () => {
  await withFloorRepo({ base: null, head: null, baseDefaults: DEFAULTS_FANOUT_OFF }, async ({ dir, enforce }) => {
    const blob = execFileSync("git", ["rev-parse", "origin/main:.pi/dev-loop/defaults.yaml"], { cwd: dir, encoding: "utf8" }).trim();
    await rm(path.join(dir, ".git", "objects", blob.slice(0, 2), blob.slice(2)), { force: true });
    assert.deepEqual(readHeadDevloopsSource(dir, "origin/main", ".pi/dev-loop/defaults"), { ok: false });
    assert.deepEqual(readHeadDevloopsSource(dir, "origin/nope", ".pi/dev-loop/defaults"), { ok: false });
    await assert.rejects(enforce(["dry"]), baseRefused("main"));
  });
});

test("base defaults: a schema-invalid base defaults file fails closed with config_load_failed and the recovery", async () => {
  const invalid = "version: 1\ngates:\n  requireFanoutEvidence: notabool\n";
  await withFloorRepo({ base: null, head: null, baseDefaults: invalid }, async ({ enforce }) => {
    await assert.rejects(enforce(["dry"]), baseRefused("main"));
  });
});

test("base defaults: a schema-invalid disk defaults file fails the head angle load with its own message", async () => {
  await withFloorRepo({ base: MANDATORY_SEC, head: MANDATORY_SEC }, async ({ dir, enforce }) => {
    await writeDefaults(dir, "version: 1\ngates:\n  requireFanoutEvidence: notabool\n");
    await assert.rejects(enforce(["dry", "sec", "pr-checklist"]), (error) => error.code === "config_load_failed"
      && error.message.includes("defaults.yaml")
      && error.message.includes("fix .pi/dev-loop/defaults in the invoking checkout, then call merge-pr again")
      && !error.message.includes("base config at"));
  });
});

test("base defaults: a disk defaults file cannot disable a base defaults mandatory angle", async () => {
  await withFloorRepo({ base: null, head: floorDevloops(), baseDefaults: MANDATORY_SEC }, async ({ dir, enforce }) => {
    await writeDefaults(dir, floorDevloops("      - name: sec", "        enabled: false"));
    const { gate, result } = await enforce(["dry", "pr-checklist"]);
    assert.ok(gate.mandatoryAngles.includes("sec"), JSON.stringify(gate.mandatoryAngles));
    assert.ok(result.failures.some((f) => /missing mandatory angle\(s\):[^;]*\bsec\b/.test(f)), JSON.stringify(result.failures));
  });
});

test("base defaults: without a base ref name the disk defaults file applies", async () => {
  await withFloorRepo({ base: null, head: null }, async ({ dir, enforce }) => {
    await writeDefaults(dir, DEFAULTS_FANOUT_OFF);
    const { fanoutEnforcement } = await enforce(["dry"], { baseRefName: null });
    assert.equal(fanoutEnforcement.required, false);
  });
});

test("readHeadDevloopsSource with the defaults base name returns the base blob", async () => {
  await withFloorRepo({ base: null, head: null, baseDefaults: DEFAULTS_FANOUT_OFF }, async ({ dir }) => {
    assert.deepEqual(readHeadDevloopsSource(dir, "origin/main", ".pi/dev-loop/defaults"),
      { ok: true, raw: DEFAULTS_FANOUT_OFF, path: ".pi/dev-loop/defaults.yaml" });
  });
});

test("base floor: a base ref with no .devloops uses the defaults layers as the floor", async () => {
  const invoking = devloops("  requireFanoutEvidence: false", "  preApproval:", "    angles:", "      - name: sec", "        mandatory: true");
  await withFloorRepo({ base: null, head: floorDevloops(), invoking }, async ({ enforce }) => {
    const { gate, fanoutEnforcement } = await enforce(["dry", "pr-checklist"]);
    assert.equal(fanoutEnforcement.required, true);
    // The shipped defaults' floor ("holistic" is disabled by the head), never the invoking disk's "sec".
    assert.deepEqual(gate.mandatoryAngles, ["pr-checklist", "holistic"]);
  });
});

test("base floor: a head-only mandatory angle stays mandatory and shared angles are listed once", async () => {
  await withFloorRepo({ base: floorDevloops(), head: MANDATORY_SEC }, async ({ enforce }) => {
    const { gate } = await enforce(["dry", "sec", "pr-checklist"]);
    assert.deepEqual(gate.mandatoryAngles, ["pr-checklist", "sec"]);
  });
});

test("base floor: a head that renames a non-mandatory angle validates against its own pool", async () => {
  const base = floorDevloops("      - old-lens", "      - name: sec", "        mandatory: true");
  const head = floorDevloops("      - new-lens", "      - name: sec", "        mandatory: true");
  await withFloorRepo({ base, head }, async ({ enforce }) => {
    const { gate, result } = await enforce(["dry", "new-lens", "sec", "pr-checklist"]);
    assert.ok(!gate.anglePool.includes("old-lens"), JSON.stringify(gate.anglePool));
    assert.equal(result.ok, true, JSON.stringify(result.failures));
  });
});

const devloops = (...lines) => ["version: 1", "gates:", ...lines, ""].join("\n");
const FANOUT_OFF = devloops("  requireFanoutEvidence: false");

test("base config: a disk requireFanoutEvidence false does not turn off enforcement", async () => {
  await withFloorRepo({ base: MANDATORY_SEC, head: FANOUT_OFF, invoking: FANOUT_OFF }, async ({ enforce }) => {
    const { fanoutEnforcement } = await enforce(["dry", "sec", "pr-checklist"]);
    assert.equal(fanoutEnforcement.required, true);
  });
});

test("base config: a disk lightMode does not turn on light mode", async () => {
  const lightMode = (enabled) => devloops("  requireFanoutEvidence: true", "localImplementation:", "  lightMode:", `    enabled: ${enabled}`, "    maxFiles: 3", "    maxLines: 200");
  await withFloorRepo({ base: lightMode(false), head: lightMode(true), invoking: lightMode(true) }, async ({ enforce }) => {
    assert.equal((await enforce(["dry"])).fanoutEnforcement.lightMode, false);
    assert.equal((await enforce(["dry"], { baseRefName: null })).fanoutEnforcement.lightMode, true);
  });
});

test("base config: a disk preApproval.required false does not drop the gate", async () => {
  const invoking = devloops("  requireFanoutEvidence: true", "  preApproval:", "    required: false");
  await withFloorRepo({ base: MANDATORY_SEC, head: invoking, invoking }, async ({ enforce }) => {
    const { gate } = await enforce(["dry", "sec", "pr-checklist"]);
    assert.equal(gate?.name, "pre_approval_gate");
  });
});

test("base config: without a base ref name the disk .devloops applies", async () => {
  await withFloorRepo({ base: MANDATORY_SEC, head: FANOUT_OFF, invoking: FANOUT_OFF }, async ({ enforce }) => {
    const { fanoutEnforcement } = await enforce(["dry"], { baseRefName: null });
    assert.equal(fanoutEnforcement.required, false);
  });
});

test("detect-checkpoint-evidence fails pre-merge with unresolved human review threads", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-gate-human-unresolved-"));

  try {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: '{"headRefOid":"abc1234"}\n',
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"],
        stdout: JSON.stringify([
          {
            id: 90,
            body: [
              "Gate review: draft_gate",
              "Reviewed head SHA: bcd5678",
              "Verdict: clean",
              "Findings summary: no issues found",
              "Next action: mark ready for review",
            ].join("\n"),
            updated_at: "2026-05-29T21:00:00Z",
            html_url: "https://github.com/owner/repo/pull/17#issuecomment-90",
          },
          {
            id: 91,
            body: [
              "Gate review: pre_approval_gate",
              "Reviewed head SHA: abc1234",
              "Verdict: clean",
              "Findings summary: no issues found",
              "Next action: await final human approval",
            ].join("\n"),
            updated_at: "2026-05-29T22:00:00Z",
            html_url: "https://github.com/owner/repo/pull/17#issuecomment-91",
          },
        ]) + "\n",
      },
      {
        assertArgs: ["api", "graphql"],
        stdout: JSON.stringify({
          data: { repository: { pullRequest: { reviewThreads: { nodes: [
            {
              id: "t-human",
              isResolved: false,
              comments: {
                nodes: [
                  { id: "c-human", databaseId: 5001, body: "human reviewer concern", authorAssociation: "OWNER", author: { login: "reviewer", __typename: "User" } },
                ],
              },
            },
          ] } } } }
        }) + "\n",
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], { env, cwd: tempDir });

    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    const payload = JSON.parse(result.stderr);
    assert.equal(payload.ok, false);
    assert.match(payload.error, /Pre-merge gate evidence check failed/i);
    assert.ok(
      payload.preMergeGateCheck.failures.some((f) => f.includes("unresolved review threads present")),
      "expected unresolved thread failure for human-authored thread in " + JSON.stringify(payload.preMergeGateCheck.failures)
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-checkpoint-evidence passes pre-merge when all human review threads are resolved", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-gate-human-resolved-"));

  try {
    // Enforcement-agnostic test (resolved human threads). Opt out of the now
    // default-on fan-out evidence enforcement.
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: false\n", "utf8");
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: '{"headRefOid":"abc1234"}\n',
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"],
        stdout: JSON.stringify([
          {
            id: 90,
            body: [
              "Gate review: draft_gate",
              "Reviewed head SHA: bcd5678",
              "Verdict: clean",
              "Findings summary: no issues found",
              "Next action: mark ready for review",
            ].join("\n"),
            updated_at: "2026-05-29T21:00:00Z",
            html_url: "https://github.com/owner/repo/pull/17#issuecomment-90",
          },
          {
            id: 91,
            body: [
              "Gate review: pre_approval_gate",
              "Reviewed head SHA: abc1234",
              "Verdict: clean",
              "Findings summary: no issues found",
              "Next action: await final human approval",
              "Size-budget outcome: pass",
              "Size-budget T1 slice: not touched",
              "Size-budget waiver: none",
            ].join("\n"),
            updated_at: "2026-05-29T22:00:00Z",
            html_url: "https://github.com/owner/repo/pull/17#issuecomment-91",
          },
        ]) + "\n",
      },
      {
        assertArgs: ["api", "graphql"],
        stdout: JSON.stringify({
          data: { repository: { pullRequest: { reviewThreads: { nodes: [
            {
              id: "t-human",
              isResolved: true,
              comments: {
                nodes: [
                  { id: "c-human", databaseId: 5001, body: "human reviewer concern", authorAssociation: "OWNER", author: { login: "reviewer", __typename: "User" } },
                ],
              },
            },
          ] } } } }
        }) + "\n",
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], { env, cwd: tempDir });

    assert.equal(result.code, 0);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.preMergeGateCheck.ok, true);
    assert.deepEqual(payload.preMergeGateCheck.failures, []);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});


test("detect-checkpoint-evidence fails closed when async run no longer owns the PR", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-checkpoint-evidence-ownership-"));

  try {
    await claimRunnerOwnership({ repo: "owner/repo", pr: 17, runId: "run-active", cwd: tempDir });

    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], {
      cwd: tempDir,
      env: { ...process.env, DEVLOOPS_RUN_ID: "run-stale" },
    });

    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    const error = JSON.parse(result.stderr);
    assert.equal(error.ok, false);
    assert.equal(error.error, "ownership_lost");
    assert.equal(error.activeRun.runId, "run-active");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-checkpoint-evidence does not fail closed when async run has no ownership record", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-checkpoint-evidence-ownership-"));

  try {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: '{"headRefOid":"abc1234"}\n',
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"],
        stdout: "[]\n",
      },
      {
        assertArgs: ["api", "graphql"],
        stdout: JSON.stringify({
          data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } }
        }) + "\n",
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], {
      cwd: tempDir,
      env: { ...env, DEVLOOPS_RUN_ID: "run-stale" },
    });

    // With #569, missing ownership is advisory — gate operations should not
    // be blocked when no runner record exists. The command proceeds past
    // ownership and reaches the pre-merge gate check (which fails because
    // no gate comments exist), reporting staleRunner.status: no_owner_record.
    assert.equal(result.code, 1);
    const payload = JSON.parse(result.stderr);
    assert.equal(payload.ok, false);
    assert.match(payload.error, /Pre-merge gate evidence check failed/i);
    assert.equal(payload.staleRunner.status, "no_owner_record");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-checkpoint-evidence finds gate comment posted as PR review (root cause 3 fix)", async () => {
  // Root cause 3 fix: gate comments posted via the PR review API (escape-hatch path) must be
  // visible to the evidence checker to prevent duplicate reposts.
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-gate-review-from-pr-review-"));

  try {
    // Enforcement-agnostic test (PR-review gate-comment visibility). Opt out of
    // the now default-on fan-out evidence enforcement.
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: false\n", "utf8");
    const prReviewGateComment = {
      id: 900,
      body: [
        "### Gate review: `pre_approval_gate`",
        "",
        "**Reviewed head SHA:** `abc1234`",
        "**Verdict:** clean",
        "",
        "**Findings summary:** no issues found",
        "",
        "**Next action:** await final human approval",
        "**Size-budget outcome:** pass",
        "**Size-budget T1 slice:** not touched",
        "**Size-budget waiver:** none",
      ].join("\n"),
      // PR reviews use submitted_at instead of created_at/updated_at
      submitted_at: "2026-05-30T23:25:00Z",
      html_url: "https://github.com/owner/repo/pull/17#pullrequestreview-900",
    };

    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: '{"headRefOid":"abc1234"}\n',
      },
      {
        // Issue comments only contains the draft gate — pre_approval_gate is NOT here
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"],
        stdout: JSON.stringify([
          {
            id: 70,
            body: [
              "### Gate review: `draft_gate`",
              "",
              "**Reviewed head SHA:** `abc1234`",
              "**Verdict:** clean",
              "",
              "**Findings summary:** no issues found",
              "",
              "**Next action:** mark ready for review",
            ].join("\n"),
            html_url: "https://github.com/owner/repo/pull/17#issuecomment-70",
            updated_at: "2026-05-30T21:00:00Z",
          },
        ]) + "\n",
      },
      {
        // PR reviews endpoint returns the pre_approval_gate comment posted via escape hatch
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"],
        stdout: JSON.stringify([prReviewGateComment]) + "\n",
      },
      {
        assertArgs: ["api", "graphql"],
        stdout: JSON.stringify({
          data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } }
        }) + "\n",
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], { env, cwd: tempDir });

    assert.equal(result.code, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    // Pre-merge check must pass because the pre_approval_gate comment was found in PR reviews
    assert.equal(payload.preMergeGateCheck.ok, true, JSON.stringify(payload.preMergeGateCheck));
    assert.deepEqual(payload.preMergeGateCheck.failures, []);
    // The pre-approval gate evidence is visible with the correct head SHA
    assert.equal(payload.preApprovalGate.visible, true);
    assert.equal(payload.preApprovalGate.verdict, "clean");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// A PENDING (unsubmitted draft) review must never shadow an already-
// submitted APPROVED review from the SAME login: the size-budget gate's
// "last entry per login wins" resolvers (verifyFreshHumanApproval,
// countUnresolvedHumanChangesRequested) treat the raw reviews stream as
// already ordered oldest-first, so a PENDING draft opened after a real
// APPROVED review must be filtered out before it ever reaches them —
// otherwise it reads as "no longer approved" and wrongly blocks a
// legitimately approved escalated/T1 merge.
test("detect-checkpoint-evidence: a head-pinned APPROVED review followed by a later PENDING review from the same login still clears the size-budget gate", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-pending-review-shadow-"));
  try {
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: false\n", "utf8");
    const env = await writeGhStub(tempDir, [
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"], stdout: '{"headRefOid":"abc1234"}\n' },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"],
        stdout: `${JSON.stringify([
          {
            id: 60,
            body: [
              "Gate review: draft_gate",
              "Reviewed head SHA: abc1234",
              "Verdict: clean",
              "Findings summary: no issues found",
              "Next action: mark ready for review",
            ].join("\n"),
            updated_at: "2026-05-29T21:00:00Z",
            html_url: "https://github.com/owner/repo/pull/17#issuecomment-60",
          },
          {
            id: 61,
            body: [
              "Gate review: pre_approval_gate",
              "Reviewed head SHA: abc1234",
              "Verdict: clean",
              "Findings summary: no issues found",
              "Next action: await final human approval",
              "Size-budget outcome: escalate",
              "Size-budget T1 slice: not touched",
              "Size-budget waiver: none",
            ].join("\n"),
            updated_at: "2026-05-29T22:00:00Z",
            html_url: "https://github.com/owner/repo/pull/17#issuecomment-61",
          },
        ])}\n`,
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"],
        stdout: `${JSON.stringify([
          {
            id: 900,
            user: { login: "alice", type: "User" },
            author_association: "MEMBER",
            state: "APPROVED",
            commit_id: "abc1234",
            submitted_at: "2026-05-29T22:30:00Z",
            body: "looks good",
          },
          // A later PENDING draft review from the SAME login — must not
          // shadow the APPROVED review above.
          {
            id: 901,
            user: { login: "alice", type: "User" },
            author_association: "MEMBER",
            state: "PENDING",
            commit_id: null,
            submitted_at: null,
            body: "",
          },
        ])}\n`,
      },
      {
        assertArgs: ["api", "graphql"],
        stdout: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }) + "\n",
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], { env, cwd: tempDir });

    assert.equal(result.code, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.preMergeGateCheck.ok, true, JSON.stringify(payload.preMergeGateCheck));
    assert.deepEqual(payload.preMergeGateCheck.failures, []);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// A reviews-API read failure must never be consumed as "zero reviews" by the
// size-budget merge gate: an escalated/T1 PR with an unreadable review
// stream must stay blocked even when a head-pinned "approve merge <headSha>"
// operator comment is present, because the unreadable stream could hide a
// real unresolved CHANGES_REQUESTED.
test("detect-checkpoint-evidence: a reviews-read failure blocks an escalated size-budget gate even with an approve-merge comment present", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-reviews-read-failure-"));
  try {
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: false\n", "utf8");
    const env = await writeGhStub(tempDir, [
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"], stdout: '{"headRefOid":"abc1234"}\n' },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"],
        stdout: `${JSON.stringify([
          {
            id: 60,
            body: [
              "Gate review: draft_gate",
              "Reviewed head SHA: abc1234",
              "Verdict: clean",
              "Findings summary: no issues found",
              "Next action: mark ready for review",
            ].join("\n"),
            updated_at: "2026-05-29T21:00:00Z",
            html_url: "https://github.com/owner/repo/pull/17#issuecomment-60",
          },
          {
            id: 61,
            body: [
              "Gate review: pre_approval_gate",
              "Reviewed head SHA: abc1234",
              "Verdict: clean",
              "Findings summary: no issues found",
              "Next action: await final human approval",
              "Size-budget outcome: escalate",
              "Size-budget T1 slice: not touched",
              "Size-budget waiver: none",
            ].join("\n"),
            updated_at: "2026-05-29T22:00:00Z",
            html_url: "https://github.com/owner/repo/pull/17#issuecomment-61",
          },
          {
            id: 62,
            body: "approve merge abc1234",
            updated_at: "2026-05-29T23:00:00Z",
            user: { login: "carol", type: "User" },
            author_association: "MEMBER",
          },
        ])}\n`,
      },
      {
        // The reviews API read itself fails (e.g. transient GitHub error).
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"],
        stderr: "gh: transient error\n",
        exitCode: 1,
      },
      {
        assertArgs: ["api", "graphql"],
        stdout: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }) + "\n",
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], { env, cwd: tempDir });

    assert.equal(result.code, 1);
    const payload = JSON.parse(result.stderr);
    assert.equal(payload.ok, false);
    assert.equal(payload.preMergeGateCheck.ok, false);
    assert.ok(
      payload.preMergeGateCheck.failures.some((f) => f.includes("PR reviews could not be read")),
      JSON.stringify(payload.preMergeGateCheck.failures),
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// #1840 AC5 — extends the #1808 non-evidence regression: a `review` verdict
// posted via the NEW `--submit approve` mode is STILL non-evidence for
// dev-loops gates. approve/request-changes are reachable only via the
// interactive submit choice (upsert-checkpoint-verdict.mjs), and a
// GitHub-native APPROVE review carries real branch-protection weight
// (satisfies required-approvals rules) — separate and expected — but that is
// exactly why the dev-loops-internal evidence guard must stay unaffected by
// the review's `state`/`event`: the guard is the authoritative `review`
// header recognized by parseGateReviewCommentFields
// (@dev-loops/core/github/copilot-helpers), which reads only the comment
// BODY, never the review's submitted GitHub event/state. This test proves
// that holds end to end through the real detect-checkpoint-evidence CLI, on
// a review payload shaped exactly like GitHub's response to a submitted
// APPROVE review (state: "APPROVED", a non-null submitted_at).
test("detect-checkpoint-evidence: a `review`-gate verdict submitted as an APPROVE review (--submit approve, #1840) is still non-evidence for draft_gate/pre_approval_gate", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-gate-review-approve-mode-"));
  try {
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: false\n", "utf8");
    const approvedReviewGateComment = {
      id: 960,
      body: renderGateReviewCommentBody({
        gate: "review",
        headSha: "abc1234",
        verdict: "clean",
        findingsSummary: "no issues found",
        nextAction: "none — informational review, no re-gate required",
      }),
      // Shape of GitHub's response to a SUBMITTED review (state !== "PENDING",
      // a non-empty submitted_at) — exactly what isSubmittedReview
      // (_gate-finding-surface.mjs) requires before a review enters the
      // evidence-scan comment stream at all, so this fixture is a genuine
      // proof the guard holds even once the review clears that filter.
      state: "APPROVED",
      submitted_at: "2026-08-27T23:25:00Z",
      html_url: "https://github.com/owner/repo/pull/17#pullrequestreview-960",
    };
    const env = await writeGhStub(tempDir, [
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"], stdout: '{"headRefOid":"abc1234"}\n' },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: "[]\n" },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"], stdout: JSON.stringify([approvedReviewGateComment]) + "\n" },
      { assertArgs: ["api", "graphql"], stdout: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }) + "\n" },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], { env, cwd: tempDir });

    // With no genuine draft_gate/pre_approval_gate comment on the PR (only
    // the APPROVE-mode `review` comment), evidence must remain ABSENT — the
    // pre-merge check fails closed rather than reading the review as
    // draft_gate evidence.
    assert.equal(result.code, 1, result.stdout);
    const payload = JSON.parse(result.stderr);
    assert.equal(payload.evidenceState, "not_established");
    assert.equal(payload.preMergeGateCheck.ok, false);
    assert.ok(
      payload.preMergeGateCheck.failures.some((f) => f.includes("missing visible clean draft_gate comment")),
      JSON.stringify(payload.preMergeGateCheck.failures),
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-checkpoint-evidence: a posted gate-findings-review body can never win the newest-gate-marker tie-break (evidence-scan hijack)", async () => {
  // close-gate-findings.mjs's posted findings review always embeds the gate
  // name in its header line, and a finding's own free text can mention the
  // current head sha in "head <sha>" context — exactly what the LENIENT
  // gate-name+hex-token fallback in parseGateReviewCommentFields used to match,
  // making the review win the newest-marker tie-break over a genuine (older, or
  // altogether absent) verdict comment.
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-gate-evidence-hijack-"));
  try {
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: false\n", "utf8");
    const headSha = "abc1234def5678900000000000000000000000a";
    const hijackReviewBody = [
      "Gate findings — pre_approval_gate round 2 @ abc1234",
      `<!-- dev-loops:gate-findings-review pre_approval_gate ${headSha} round=2 -->`,
      "",
      `> **must-fix** (\`security\`): the sentinel recorded for head ${headSha} is never verified`,
    ].join("\n");
    const env = await writeGhStub(tempDir, [
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"], stdout: `{"headRefOid":"${headSha}"}\n` },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: "[]\n" },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"],
        stdout: `${JSON.stringify([{
          id: 900,
          body: hijackReviewBody,
          submitted_at: "2026-05-30T23:25:00Z",
          html_url: "https://github.com/owner/repo/pull/17#pullrequestreview-900",
        }])}\n`,
      },
      { assertArgs: ["api", "graphql"], stdout: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }) + "\n" },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], { env, cwd: tempDir });

    // With no genuine verdict comment on the PR, pre-approval evidence must
    // remain ABSENT (not_established) — never hijacked into a visible-but-bad
    // marker sourced from the posted findings review.
    assert.equal(result.code, 1);
    const payload = JSON.parse(result.stderr);
    assert.equal(payload.evidenceState, "not_established");
    assert.equal(payload.preMergeGateCheck.ok, false);
    assert.ok(
      payload.preMergeGateCheck.failures.some((f) => f.includes("missing visible clean current-head pre_approval_gate comment")),
      JSON.stringify(payload.preMergeGateCheck.failures),
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-checkpoint-evidence: a genuine verdict comment whose findings summary quotes the machine-artifact marker MID-LINE still establishes evidence", async () => {
  // The exclusion is anchored to line start (`^` with `m`) precisely so this
  // case is not lost: a real gate verdict comment's free-text Findings
  // summary is not entity-encoded, and can legitimately quote the marker text
  // (e.g. describing this very mechanism) without the marker being the first
  // character of its own line. Round-2 negative case for the merge-point
  // filter (packages/core/src/github/copilot-helpers.mjs).
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-quoted-marker-"));
  try {
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: false\n", "utf8");
    const quotedSummary = "no issues found (discussed the `<!-- dev-loops:gate-findings-review draft_gate abc1234 round=1 -->` exclusion here)";
    const genuineComment = (gate, nextAction, id, updatedAt) => ({
      id,
      updated_at: updatedAt,
      html_url: `https://github.com/owner/repo/pull/17#issuecomment-${id}`,
      body: [
        `### Gate review: \`${gate}\``,
        "",
        "**Reviewed head SHA:** `abc1234`",
        "**Verdict:** clean",
        "**Execution mode:** inline_single_agent — tiny change",
        "**Size-budget outcome:** pass",
        "**Size-budget T1 slice:** not touched",
        "**Size-budget waiver:** none",
        "",
        `**Findings summary:** ${quotedSummary}`,
        "",
        `**Next action:** ${nextAction}`,
      ].join("\n"),
    });
    const env = await writeGhStub(tempDir, [
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"], stdout: '{"headRefOid":"abc1234"}\n' },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"],
        stdout: `${JSON.stringify([
          genuineComment("draft_gate", "mark ready for review", 42, "2026-05-29T21:00:00Z"),
          genuineComment("pre_approval_gate", "await final human approval", 43, "2026-05-29T22:00:00Z"),
        ])}\n`,
      },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"], stdout: "[]\n" },
      { assertArgs: ["api", "graphql"], stdout: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }) + "\n" },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], { env, cwd: tempDir });

    assert.equal(result.code, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.draftGateMarker.visible, true);
    assert.equal(payload.preApprovalGateMarker.visible, true);
    assert.deepEqual(payload.preMergeGateCheck.failures, []);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-checkpoint-evidence: a rendered deferred-summary comment can never win the newest-gate-marker tie-break (evidence-scan hijack)", async () => {
  // The deferred-summary comment quotes a gate name and a sha-shaped id in its
  // table rows (thread links, a gate name in a row's Angle/Summary cell) the
  // same way — same hijack surface as the gate-findings-review body, on the
  // issue-comment stream instead of the PR-reviews stream.
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-deferred-summary-hijack-"));
  try {
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: false\n", "utf8");
    const headSha = "bcd2345ef56789000000000000000000000000b";
    const deferredSummaryBody = [
      "<!-- dev-loops:deferred-summary -->",
      "### Deferred gate findings — PR #17",
      "",
      "| Severity | Angle | Summary | Location | Round | Thread |",
      "| --- | --- | --- | --- | --- | --- |",
      `| worth-fixing-now | pre_approval_gate | quotes head ${headSha} in its own text | — | 2 | — |`,
    ].join("\n");
    const env = await writeGhStub(tempDir, [
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"], stdout: `{"headRefOid":"${headSha}"}\n` },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"],
        stdout: `${JSON.stringify([{ id: 55, body: deferredSummaryBody, updated_at: "2026-05-30T23:25:00Z" }])}\n`,
      },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"], stdout: "[]\n" },
      { assertArgs: ["api", "graphql"], stdout: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }) + "\n" },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], { env, cwd: tempDir });

    assert.equal(result.code, 1);
    const payload = JSON.parse(result.stderr);
    assert.equal(payload.evidenceState, "not_established");
    assert.equal(payload.preMergeGateCheck.ok, false);
    assert.ok(
      payload.preMergeGateCheck.failures.some((f) => f.includes("missing visible clean current-head pre_approval_gate comment")),
      JSON.stringify(payload.preMergeGateCheck.failures),
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

function gateMarkerComment({ gate, headSha, nextAction, executionMode, inlineReason, id, updatedAt }) {
  const modeLine = inlineReason
    ? `**Execution mode:** ${executionMode} — ${inlineReason}`
    : `**Execution mode:** ${executionMode}`;
  return {
    id,
    updated_at: updatedAt,
    html_url: `https://github.com/owner/repo/pull/17#issuecomment-${id}`,
    body: [
      `### Gate review: \`${gate}\``,
      "",
      `**Reviewed head SHA:** \`${headSha}\``,
      "**Verdict:** clean",
      modeLine,
      // pass/non-T1 by default so this fixture's clean pre_approval_gate
      // verdict carries no size-imposed human-approval requirement — the
      // fan-out/execution-mode tests this feeds are not exercising the
      // size-budget merge gate.
      "**Size-budget outcome:** pass",
      "**Size-budget T1 slice:** not touched",
      "**Size-budget waiver:** none",
      "",
      "**Findings summary:** no issues found",
      "",
      `**Next action:** ${nextAction}`,
    ].join("\n"),
  };
}

function fanoutEvidenceGhEntries(executionMode, inlineReason = null) {
  return [
    {
      assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"],
      stdout: '{"headRefOid":"abc1234"}\n',
    },
    {
      assertArgs: ["api", "repos/owner/repo/issues/17/comments?per_page=100"],
      stdout: `${JSON.stringify([
        gateMarkerComment({ gate: "draft_gate", headSha: "abc1234", nextAction: "mark ready for review", executionMode, inlineReason, id: 42, updatedAt: "2026-05-29T21:00:00Z" }),
        gateMarkerComment({ gate: "pre_approval_gate", headSha: "abc1234", nextAction: "await final human approval", executionMode, inlineReason, id: 43, updatedAt: "2026-05-29T22:00:00Z" }),
      ])}\n`,
    },
    {
      assertArgs: ["api", "graphql"],
      stdout: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }) + "\n",
    },
  ];
}

async function writeLedger(tempDir, gate) {
  const dir = path.join(tempDir, "tmp", "gate-findings", "owner-repo", "pr-17");
  await import("node:fs/promises").then((fs) => fs.mkdir(dir, { recursive: true }));
  // Provenance covering the shipped extension-defaults mandatory angles for
  // each gate (the per-gate named angle plus "holistic", mandatory in both):
  // fanout_fanin ledgers must record them for merge-evidence angle coverage.
  const mandatory = gate === "draft_gate" ? "pr-description" : "pr-checklist";
  const provenance = {
    distinctReviewers: 3,
    perAngle: [
      { angle: mandatory, reviewer: "review-a" },
      { angle: gate === "draft_gate" ? "scope" : "kiss", reviewer: "review-b" },
      { angle: "holistic", reviewer: "review-c" },
    ],
  };
  await writeFile(path.join(dir, `${gate}-abc1234.json`), JSON.stringify({ gate, headSha: "abc1234", findings: [], provenance }) + "\n", "utf8");
}

test("detect-checkpoint-evidence surfaces executionMode in gate markers", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-execmode-"));
  try {
    // This test exercises executionMode surfacing, not enforcement. Opt out of
    // the (now default-on) fan-out evidence enforcement so inline verdicts are
    // accepted and the surfaced executionMode can be asserted.
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: false\n", "utf8");
    const env = await writeGhStub(tempDir, fanoutEvidenceGhEntries("inline_single_agent", "tiny change"));
    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], { env, cwd: tempDir });
    assert.equal(result.code, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.draftGateMarker.executionMode, "inline_single_agent");
    assert.equal(payload.draftGateMarker.inlineReason, "tiny change");
    assert.equal(payload.preApprovalGateMarker.executionMode, "inline_single_agent");
    // requireFanoutEvidence is explicitly false => enforcement off (opt-out).
    assert.equal(payload.fanoutEnforcement.required, false);
    assert.deepEqual(payload.preMergeGateCheck.failures, []);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-checkpoint-evidence requireFanoutEvidence=true fails closed for inline_single_agent verdicts", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-fanout-inline-"));
  try {
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: true\n", "utf8");
    await writeLedger(tempDir, "draft_gate");
    await writeLedger(tempDir, "pre_approval_gate");
    const env = await writeGhStub(tempDir, fanoutEvidenceGhEntries("inline_single_agent"));
    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], { env, cwd: tempDir });
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    const payload = JSON.parse(result.stderr);
    assert.equal(payload.ok, false);
    assert.ok(
      payload.preMergeGateCheck.failures.some((f) => f.includes("inline_single_agent") && f.includes("requireFanoutEvidence")),
      JSON.stringify(payload.preMergeGateCheck.failures),
    );
    // The failed-check payload keeps the gate entries: merge-pr reads the pre_approval_gate entry to verify --lightweight.
    const entry = payload.fanoutEnforcement.gates.find((g) => g.name === "pre_approval_gate");
    assert.equal(entry.executionMode, "inline_single_agent");
    assert.equal(typeof entry.scopeUnderThreshold, "boolean");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-checkpoint-evidence requireFanoutEvidence=true fails closed when the ledger is missing", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-fanout-noledger-"));
  try {
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: true\n", "utf8");
    // No ledger written.
    const env = await writeGhStub(tempDir, fanoutEvidenceGhEntries("fanout_fanin"));
    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], { env, cwd: tempDir });
    assert.equal(result.code, 1);
    const payload = JSON.parse(result.stderr);
    assert.ok(
      payload.preMergeGateCheck.failures.some((f) => f.includes("no findings-log ledger")),
      JSON.stringify(payload.preMergeGateCheck.failures),
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-checkpoint-evidence fails closed with config_load_failed when config fails to load", async () => {
  // A config that fails schema validation must never disable fan-out
  // enforcement; the detector refuses instead.
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-badconfig-"));
  try {
    // requireFanoutEvidence must be a boolean; a string value fails validation.
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: \"yes\"\n", "utf8");
    const env = await writeGhStub(tempDir, fanoutEvidenceGhEntries("inline_single_agent"));
    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], { env, cwd: tempDir });
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /config_load_failed/);
    assert.equal(JSON.parse(result.stderr.trim().split("\n").at(-1)).code, "config_load_failed");
    assert.equal(result.stdout.trim(), "");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-checkpoint-evidence requireFanoutEvidence=true passes for fanout_fanin with ledger present", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-fanout-pass-"));
  try {
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: true\n", "utf8");
    await writeLedger(tempDir, "draft_gate");
    await writeLedger(tempDir, "pre_approval_gate");
    const env = await writeGhStub(tempDir, fanoutEvidenceGhEntries("fanout_fanin"));
    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], { env, cwd: tempDir });
    assert.equal(result.code, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.fanoutEnforcement.required, true);
    assert.deepEqual(payload.preMergeGateCheck.failures, []);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// --- deriveEvidenceState (state-aware gate-evidence status: satisfied|not_established|violation) ---

test("deriveEvidenceState: both gates clean on the current head is satisfied", () => {
  const evidence = cleanEvidence();
  const preMergeGateCheck = { ok: true, failures: [] };
  assert.equal(deriveEvidenceState(evidence, preMergeGateCheck), EVIDENCE_STATE.SATISFIED);
});

test("deriveEvidenceState: no draft_gate comment yet is not_established (draft PR / never run)", () => {
  const evidence = {
    draftGate: { visible: false, verdict: null },
    preApprovalGateMarker: { visible: false, contractComplete: false, verdict: null, headSha: null },
  };
  const preMergeGateCheck = { ok: false, failures: ["missing visible clean draft_gate comment", "missing visible clean current-head pre_approval_gate comment"] };
  assert.equal(deriveEvidenceState(evidence, preMergeGateCheck), EVIDENCE_STATE.NOT_ESTABLISHED);
});

test("deriveEvidenceState: no current-head pre_approval_gate comment yet (mid-Copilot-loop / post-fix-commit) is not_established", () => {
  const evidence = {
    draftGate: { visible: true, verdict: "clean" },
    preApprovalGateMarker: { visible: false, contractComplete: false, verdict: null, headSha: null },
  };
  const preMergeGateCheck = { ok: false, failures: ["missing visible clean current-head pre_approval_gate comment"] };
  assert.equal(deriveEvidenceState(evidence, preMergeGateCheck), EVIDENCE_STATE.NOT_ESTABLISHED);
});

test("deriveEvidenceState: a blocked/findings_present pre_approval_gate verdict on the current head is a violation", () => {
  const evidence = {
    draftGate: { visible: true, verdict: "clean" },
    preApprovalGateMarker: { visible: true, contractComplete: true, verdict: "blocked", headSha: "abc1234" },
  };
  const preMergeGateCheck = { ok: false, failures: ["missing visible clean current-head pre_approval_gate comment"] };
  assert.equal(deriveEvidenceState(evidence, preMergeGateCheck), EVIDENCE_STATE.VIOLATION);
});

test("deriveEvidenceState: a bad (non-clean) draft_gate verdict is a violation, not not_established", () => {
  const evidence = {
    draftGate: { visible: true, verdict: "findings_present" },
    preApprovalGateMarker: { visible: true, contractComplete: true, verdict: "clean", headSha: "abc1234" },
  };
  const preMergeGateCheck = { ok: false, failures: ["missing visible clean draft_gate comment"] };
  assert.equal(deriveEvidenceState(evidence, preMergeGateCheck), EVIDENCE_STATE.VIOLATION);
});

test("deriveEvidenceState: a current-head marker with incomplete contract fields is a violation (not absent)", () => {
  const evidence = {
    draftGate: { visible: true, verdict: "clean" },
    preApprovalGateMarker: { visible: true, contractComplete: false, verdict: null, headSha: "abc1234" },
  };
  const preMergeGateCheck = { ok: false, failures: ["missing visible clean current-head pre_approval_gate comment"] };
  assert.equal(deriveEvidenceState(evidence, preMergeGateCheck), EVIDENCE_STATE.VIOLATION);
});

test("deriveEvidenceState: both gates clean but an unrelated pre-merge failure (e.g. unresolved threads) is a violation, not satisfied", () => {
  const evidence = cleanEvidence();
  const preMergeGateCheck = { ok: false, failures: ["unresolved review threads present (2); must resolve all threads before merge"] };
  assert.equal(deriveEvidenceState(evidence, preMergeGateCheck), EVIDENCE_STATE.VIOLATION);
});

test("buildFanoutEnforcement + buildPreMergeGateCheck PASSES on an auto-chunked N>1 round (AC7, #1601)", async () => {
  // No configured groups; maxAnglesPerGroup: 2 → resolveFanoutGroups auto-chunks
  // [a,b,c,d] into group:a+b + group:c+d, with pr-checklist a leftover
  // singleton. A ledger recording one reviewer per chunk (shared identity within
  // the chunk, distinct across chunks) must PASS requireFanoutProvenance —
  // countFreshDispatchUnits counts 3 dispatch units, not 5 angles.
  const dir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-fanout-autochunk-"));
  try {
    await writeFile(
      path.join(dir, ".devloops"),
      [
        "version: 1",
        "gates:",
        "  requireFanoutEvidence: true",
        "  requireFanoutProvenance: true",
        "  preApproval:",
        "    angles:",
        "      - a",
        "      - b",
        "      - c",
        "      - d",
        "      - name: pr-checklist",
        "        mandatory: true",
        // Disable the shipped mandatory "holistic" angle so this fixture's
        // pinned three-dispatch-unit round stays exact.
        "      - name: holistic",
        "        enabled: false",
        "  fanout:",
        "    maxAnglesPerGroup: 2",
        "",
      ].join("\n"),
      "utf8",
    );
    const headSha = "e".repeat(40);
    const ledgerDir = path.join(dir, "tmp", "gate-findings", "owner-repo", "pr-31");
    await mkdir(path.join(ledgerDir), { recursive: true });
    await writeFile(
      path.join(ledgerDir, `pre_approval_gate-${headSha}.json`),
      `${JSON.stringify({
        gate: "pre_approval_gate", headSha, findings: [],
        provenance: {
          distinctReviewers: 3,
          perAngle: [
            { angle: "a", reviewer: "review-a", group: "group:a+b" },
            { angle: "b", reviewer: "review-a", group: "group:a+b" },
            { angle: "c", reviewer: "review-b", group: "group:c+d" },
            { angle: "d", reviewer: "review-b", group: "group:c+d" },
            { angle: "pr-checklist", reviewer: "review-c" },
          ],
        },
      })}\n`,
      "utf8",
    );
    const { config } = await loadDevLoopConfig({ repoRoot: dir });
    const marker = { visible: true, headSha, executionMode: "fanout_fanin" };
    const enforcement = await buildFanoutEnforcement({
      repo: "owner/repo", pr: 31, currentHeadSha: headSha,
      draftGateMarker: { visible: false }, preApprovalGateMarker: marker,
      config, cwd: dir, hasFullLabel: false,
    });
    const result = buildPreMergeGateCheck({
      currentHeadSha: headSha,
      draftGate: { visible: true, verdict: "clean" },
      preApprovalGateMarker: { visible: true, contractComplete: true, verdict: "clean", headSha, sizeOutcome: "pass", sizeTouchesT1: false },
    }, 0, null, enforcement);
    assert.equal(result.ok, true, JSON.stringify(result.failures));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Issue 2180 (Path A) / ADR 0048: the emitter (emit-fanout-dispatch.mjs's
// expandDispatchUnits) now dispatches a sanctioned resolveFanoutGroups
// auto-chunk bundle as ONE shared reviewer, exactly like a configured group.
// Drive the ACTUAL emitter function over a REAL resolveFanoutGroups call
// (not a hand-built resolvedGroups/provenance fixture) to build the ledger's
// provenance, then prove that recorded provenance PASSES
// requireFanoutProvenance at BOTH re-derivation sites this module owns: the
// per-candidate ledger-selection path (readLedgerProvenanceInAny, ~line 646)
// and the main enforcement-spec path (buildFanoutEnforcement's resolvedGroups,
// ~line 924) — both are exercised by buildFanoutEnforcement +
// buildPreMergeGateCheck here.
test("buildFanoutEnforcement + buildPreMergeGateCheck PASSES a ledger built from the REAL emitter's expandDispatchUnits output for an auto-chunk bundle (issue 2180 / ADR 0048)", async () => {
  const { expandDispatchUnits } = await import("../../scripts/github/_dispatch-units.mjs");
  const { resolveFanoutGroups } = await import("@dev-loops/core/config");
  const dir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-fanout-emitter-autochunk-"));
  try {
    await writeFile(
      path.join(dir, ".devloops"),
      [
        "version: 1",
        "gates:",
        "  requireFanoutEvidence: true",
        "  requireFanoutProvenance: true",
        "  preApproval:",
        "    angles:",
        "      - a",
        "      - b",
        "      - name: pr-checklist",
        "        mandatory: true",
        // Disable the shipped mandatory "holistic" angle so this fixture's
        // explicit ["a", "b", "pr-checklist"] resolved-angle set stays the
        // whole mandatory-angle picture.
        "      - name: holistic",
        "        enabled: false",
        "  fanout:",
        "    maxAnglesPerGroup: 2",
        "",
      ].join("\n"),
      "utf8",
    );
    const { config } = await loadDevLoopConfig({ repoRoot: dir });
    // The exact production seam: resolveFanoutGroups resolves this round's
    // dispatch units (no configured gates.fanout.groups here, so "a"/"b"
    // auto-chunk into ONE leftover bundle "group:a+b"), then
    // expandDispatchUnits — the emitter's own dispatch-unit expander — turns
    // that into the actual emitted { angles, group } shape a reviewer's
    // provenance records.
    const resolvedUnits = resolveFanoutGroups(config, "preApproval", ["a", "b", "pr-checklist"]);
    const dispatchUnits = expandDispatchUnits(resolvedUnits, new Set());
    // Exact-count sanity: one shared reviewer for the auto-chunk bundle, one
    // singleton for pr-checklist — never one reviewer per angle.
    assert.equal(dispatchUnits.length, 2);
    const perAngle = dispatchUnits.flatMap((unit, i) =>
      unit.angles.map((angle) => ({ angle, reviewer: `review-${i}`, group: unit.group })),
    );
    const headSha = "f".repeat(40);
    const ledgerDir = path.join(dir, "tmp", "gate-findings", "owner-repo", "pr-32");
    await mkdir(ledgerDir, { recursive: true });
    await writeFile(
      path.join(ledgerDir, `pre_approval_gate-${headSha}.json`),
      `${JSON.stringify({
        gate: "pre_approval_gate", headSha, findings: [],
        provenance: { distinctReviewers: dispatchUnits.length, perAngle },
      })}\n`,
      "utf8",
    );
    const marker = { visible: true, headSha, executionMode: "fanout_fanin" };
    const enforcement = await buildFanoutEnforcement({
      repo: "owner/repo", pr: 32, currentHeadSha: headSha,
      draftGateMarker: { visible: false }, preApprovalGateMarker: marker,
      config, cwd: dir, hasFullLabel: false,
    });
    const result = buildPreMergeGateCheck({
      currentHeadSha: headSha,
      draftGate: { visible: true, verdict: "clean" },
      preApprovalGateMarker: { visible: true, contractComplete: true, verdict: "clean", headSha, sizeOutcome: "pass", sizeTouchesT1: false },
    }, 0, null, enforcement);
    assert.equal(result.ok, true, JSON.stringify(result.failures));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("buildFanoutEnforcement selects and passes a one-reviewer ledger for a single size-tier unit with a corroborating context artifact (#3166)", async () => {
  const { expandDispatchUnits } = await import("../../scripts/github/_dispatch-units.mjs");
  const { resolveFanoutGroups } = await import("@dev-loops/core/config");
  const { buildGateContextPath } = await import("../../scripts/github/_gate-artifact-paths.mjs");
  const dir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-fanout-onetier-"));
  try {
    await writeFile(
      path.join(dir, ".devloops"),
      [
        "version: 1",
        "gates:",
        "  requireFanoutEvidence: true",
        "  requireFanoutProvenance: true",
        "  preApproval:",
        "    angles:",
        "      - a",
        "      - b",
        "      - name: pr-checklist",
        "        mandatory: true",
        "      - name: holistic",
        "        enabled: false",
        "  fanout:",
        "    maxAnglesPerGroup: 10",
        "    sizeTiers:",
        "      - maxWholeLogicLoc: 100",
        "        maxAnglesPerUnit: 10",
        "    groups:",
        "      - name: tier",
        "        angles: [a, b, pr-checklist]",
        "",
      ].join("\n"),
      "utf8",
    );
    const { config } = await loadDevLoopConfig({ repoRoot: dir });
    const dispatchUnits = expandDispatchUnits(resolveFanoutGroups(config, "preApproval", ["a", "b", "pr-checklist"]), new Set());
    assert.equal(dispatchUnits.length, 1);
    const headSha = "e".repeat(40);
    const perAngle = dispatchUnits[0].angles.map((angle) => ({ angle, reviewer: "review-a", group: dispatchUnits[0].group }));
    const ledgerDir = path.join(dir, "tmp", "gate-findings", "owner-repo", "pr-33");
    await mkdir(ledgerDir, { recursive: true });
    await writeFile(
      path.join(ledgerDir, `pre_approval_gate-${headSha}.json`),
      `${JSON.stringify({
        gate: "pre_approval_gate", headSha, findings: [],
        provenance: { distinctReviewers: 1, unitBound: 10, dispatchUnits, perAngle },
      })}\n`,
      "utf8",
    );
    const contextPath = buildGateContextPath({ repo: "owner/repo", pr: 33, gate: "pre_approval_gate", headSha, tmpRoot: "tmp" });
    await mkdir(path.dirname(path.join(dir, contextPath)), { recursive: true });
    await writeFile(path.join(dir, contextPath), `${JSON.stringify({ fanout: { unitBound: 10 } })}\n`, "utf8");
    const enforcement = await buildFanoutEnforcement({
      repo: "owner/repo", pr: 33, currentHeadSha: headSha,
      draftGateMarker: { visible: false }, preApprovalGateMarker: { visible: true, headSha, executionMode: "fanout_fanin" },
      config, cwd: dir, hasFullLabel: false,
    });
    const gate = enforcement.gates.find((g) => g.name === "pre_approval_gate");
    assert.deepEqual(gate.contextUnitBound, { bounds: [10], tiered: false });
    assert.ok(gate.provenance, "selection accepts the one-reviewer tier ledger");
    assert.equal(gate.provenance.distinctReviewers, 1);
    const result = buildPreMergeGateCheck({
      currentHeadSha: headSha,
      draftGate: { visible: true, verdict: "clean" },
      preApprovalGateMarker: { visible: true, contractComplete: true, verdict: "clean", headSha, sizeOutcome: "pass", sizeTouchesT1: false },
    }, 0, null, enforcement);
    assert.equal(result.ok, true, JSON.stringify(result.failures));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("buildFanoutEnforcement passes a one-reviewer ledger for a tier-5 single unit when sizeTiers is configured and the context records the applied tier (#3166)", async () => {
  const { buildGateContextPath } = await import("../../scripts/github/_gate-artifact-paths.mjs");
  const dir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-fanout-tier5-on-"));
  try {
    await writeFile(path.join(dir, ".devloops"), ["version: 1", "gates:", "  requireFanoutEvidence: true", "  requireFanoutProvenance: true", "  preApproval:", "    angles:", "      - a", "      - b", "      - name: pr-checklist", "        mandatory: true", "      - name: holistic", "        enabled: false", "  fanout:", "    sizeTiers:", "      - maxWholeLogicLoc: 100", "        maxAnglesPerUnit: 5", ""].join("\n"), "utf8");
    const { config } = await loadDevLoopConfig({ repoRoot: dir });
    const headSha = "f".repeat(40);
    const dispatchUnits = [{ name: "tier", group: "tier", angles: ["a", "b", "pr-checklist"] }];
    const perAngle = ["a", "b", "pr-checklist"].map((angle) => ({ angle, reviewer: "review-a", group: "tier" }));
    const ledgerDir = path.join(dir, "tmp", "gate-findings", "owner-repo", "pr-34");
    await mkdir(ledgerDir, { recursive: true });
    await writeFile(path.join(ledgerDir, `pre_approval_gate-${headSha}.json`), `${JSON.stringify({ gate: "pre_approval_gate", headSha, findings: [], provenance: { distinctReviewers: 1, dispatchUnits, perAngle } })}\n`, "utf8");
    const contextPath = buildGateContextPath({ repo: "owner/repo", pr: 34, gate: "pre_approval_gate", headSha, tmpRoot: "tmp" });
    await mkdir(path.dirname(path.join(dir, contextPath)), { recursive: true });
    await writeFile(path.join(dir, contextPath), `${JSON.stringify({ fanout: { unitBound: 5, sizeTier: { tier: { maxWholeLogicLoc: 100, maxAnglesPerUnit: 5 } } } })}\n`, "utf8");
    const enforcement = await buildFanoutEnforcement({
      repo: "owner/repo", pr: 34, currentHeadSha: headSha,
      draftGateMarker: { visible: false }, preApprovalGateMarker: { visible: true, headSha, executionMode: "fanout_fanin" },
      config, cwd: dir, hasFullLabel: false,
    });
    const gate = enforcement.gates.find((g) => g.name === "pre_approval_gate");
    assert.equal(gate.contextUnitBound.tiered, true);
    assert.ok(gate.provenance, "selection accepts the tier-5 one-reviewer ledger");
    const result = buildPreMergeGateCheck({
      currentHeadSha: headSha,
      draftGate: { visible: true, verdict: "clean" },
      preApprovalGateMarker: { visible: true, contractComplete: true, verdict: "clean", headSha, sizeOutcome: "pass", sizeTouchesT1: false },
    }, 0, null, enforcement);
    assert.equal(result.ok, true, JSON.stringify(result.failures));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("buildFanoutEnforcement keeps the 2-reviewer floor when the context records a tier but the repo configures no sizeTiers (#3166)", async () => {
  const { buildGateContextPath } = await import("../../scripts/github/_gate-artifact-paths.mjs");
  const dir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-fanout-tier5-off-"));
  try {
    await writeFile(path.join(dir, ".devloops"), ["version: 1", "gates:", "  requireFanoutEvidence: true", "  requireFanoutProvenance: true", "  preApproval:", "    angles:", "      - a", "      - b", "      - name: pr-checklist", "        mandatory: true", "      - name: holistic", "        enabled: false", "  fanout:", "    sizeTiers: []", ""].join("\n"), "utf8");
    const { config } = await loadDevLoopConfig({ repoRoot: dir });
    const headSha = "f".repeat(40);
    const dispatchUnits = [{ name: "tier", group: "tier", angles: ["a", "b", "pr-checklist"] }];
    const perAngle = ["a", "b", "pr-checklist"].map((angle) => ({ angle, reviewer: "review-a", group: "tier" }));
    const ledgerDir = path.join(dir, "tmp", "gate-findings", "owner-repo", "pr-34");
    await mkdir(ledgerDir, { recursive: true });
    await writeFile(path.join(ledgerDir, `pre_approval_gate-${headSha}.json`), `${JSON.stringify({ gate: "pre_approval_gate", headSha, findings: [], provenance: { distinctReviewers: 1, dispatchUnits, perAngle } })}\n`, "utf8");
    const contextPath = buildGateContextPath({ repo: "owner/repo", pr: 34, gate: "pre_approval_gate", headSha, tmpRoot: "tmp" });
    await mkdir(path.dirname(path.join(dir, contextPath)), { recursive: true });
    await writeFile(path.join(dir, contextPath), `${JSON.stringify({ fanout: { unitBound: 5, sizeTier: { tier: { maxWholeLogicLoc: 100, maxAnglesPerUnit: 5 } } } })}\n`, "utf8");
    const enforcement = await buildFanoutEnforcement({
      repo: "owner/repo", pr: 34, currentHeadSha: headSha,
      draftGateMarker: { visible: false }, preApprovalGateMarker: { visible: true, headSha, executionMode: "fanout_fanin" },
      config, cwd: dir, hasFullLabel: false,
    });
    const gate = enforcement.gates.find((g) => g.name === "pre_approval_gate");
    assert.equal(gate.contextUnitBound.tiered, false);
    const result = buildPreMergeGateCheck({
      currentHeadSha: headSha,
      draftGate: { visible: true, verdict: "clean" },
      preApprovalGateMarker: { visible: true, contractComplete: true, verdict: "clean", headSha, sizeOutcome: "pass", sizeTouchesT1: false },
    }, 0, null, enforcement);
    assert.equal(result.ok, false);
    assert.match(result.failures.join("\n"), /distinctReviewers|reviewer/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("buildFanoutEnforcement keeps the 2-reviewer floor when only the PR head config sets sizeTiers (#3166)", async () => {
  const { buildGateContextPath } = await import("../../scripts/github/_gate-artifact-paths.mjs");
  const dir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-fanout-tier5-head-only-"));
  try {
    const g = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
    g("init", "-q");
    g("config", "user.email", "t@t.t");
    g("config", "user.name", "t");
    g("config", "commit.gpgsign", "false");
    const base = ["version: 1", "gates:", "  requireFanoutEvidence: true", "  requireFanoutProvenance: true", "  preApproval:", "    angles:", "      - a", "      - b", "      - name: pr-checklist", "        mandatory: true", "      - name: holistic", "        enabled: false", ""];
    // The base opts out of the shipped tier, so the head is the only layer that sets one.
    await writeFile(path.join(dir, ".devloops"), [...base.slice(0, -1), "  fanout:", "    sizeTiers: []", ""].join("\n"), "utf8");
    g("add", "-A");
    g("commit", "-qm", "base");
    const { config } = await loadDevLoopConfig({ repoRoot: dir });
    await writeFile(path.join(dir, ".devloops"), [...base, "  fanout:", "    sizeTiers:", "      - maxWholeLogicLoc: 100", "        maxAnglesPerUnit: 5", ""].join("\n"), "utf8");
    g("add", "-A");
    g("commit", "-qm", "head adds sizeTiers");
    const headSha = g("rev-parse", "HEAD").trim();
    const dispatchUnits = [{ name: "tier", group: "tier", angles: ["a", "b", "pr-checklist"] }];
    const perAngle = ["a", "b", "pr-checklist"].map((angle) => ({ angle, reviewer: "review-a", group: "tier" }));
    const ledgerDir = path.join(dir, "tmp", "gate-findings", "owner-repo", "pr-34");
    await mkdir(ledgerDir, { recursive: true });
    await writeFile(path.join(ledgerDir, `pre_approval_gate-${headSha}.json`), `${JSON.stringify({ gate: "pre_approval_gate", headSha, findings: [], provenance: { distinctReviewers: 1, dispatchUnits, perAngle } })}\n`, "utf8");
    const contextPath = buildGateContextPath({ repo: "owner/repo", pr: 34, gate: "pre_approval_gate", headSha, tmpRoot: "tmp" });
    await mkdir(path.dirname(path.join(dir, contextPath)), { recursive: true });
    await writeFile(path.join(dir, contextPath), `${JSON.stringify({ fanout: { unitBound: 5, sizeTier: { tier: { maxWholeLogicLoc: 100, maxAnglesPerUnit: 5 } } } })}\n`, "utf8");
    const enforcement = await buildFanoutEnforcement({
      repo: "owner/repo", pr: 34, currentHeadSha: headSha,
      draftGateMarker: { visible: false }, preApprovalGateMarker: { visible: true, headSha, executionMode: "fanout_fanin" },
      config, cwd: dir, hasFullLabel: false,
    });
    const gate = enforcement.gates.find((g2) => g2.name === "pre_approval_gate");
    assert.equal(gate.contextUnitBound.tiered, false);
    const result = buildPreMergeGateCheck({
      currentHeadSha: headSha,
      draftGate: { visible: true, verdict: "clean" },
      preApprovalGateMarker: { visible: true, contractComplete: true, verdict: "clean", headSha, sizeOutcome: "pass", sizeTouchesT1: false },
    }, 0, null, enforcement);
    assert.equal(result.ok, false);
    assert.match(result.failures.join("\n"), /distinctReviewers|reviewer/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("detectCheckpointEvidence carries clean gate markers from an earlier head across a base-only merge (#2752)", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-carry-"));
  try {
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_DIR: undefined, GIT_WORK_TREE: undefined };
    const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], { cwd: dir, env, encoding: "utf8" }).trim();
    const put = async (f, c) => { await mkdir(path.dirname(path.join(dir, f)), { recursive: true }); await writeFile(path.join(dir, f), c); };
    git("init", "-q", "-b", "main");
    await put("base.txt", "base\n"); git("add", "-A"); git("commit", "-qm", "base");
    git("checkout", "-qb", "pr");
    await put("src/x.mjs", "x\n"); git("add", "-A"); git("commit", "-qm", "pr");
    const headA = git("rev-parse", "HEAD");
    git("checkout", "-q", "main");
    await put("docs/a.md", "changed\n"); git("add", "-A"); git("commit", "-qm", "main docs");
    git("update-ref", "refs/remotes/origin/main", "main");
    git("checkout", "-q", "pr"); git("merge", "-q", "--no-edit", "main");
    const headB = git("rev-parse", "HEAD");
    const verdictBody = (gate, next) => ["Gate review: " + gate, `Reviewed head SHA: ${headA}`, "Verdict: clean", "Findings summary: no issues found", `Next action: ${next}`].join("\n");
    const comments = [
      { id: 1, body: verdictBody("draft_gate", "mark ready for review"), updated_at: "2026-05-29T21:00:00Z" },
      { id: 2, body: verdictBody("pre_approval_gate", "await final human approval"), updated_at: "2026-05-29T22:00:00Z" },
    ];
    const posts = [];
    const runChild = async (_cmd, args) => {
      const joined = args.join(" ");
      if (args.includes("POST") || args.includes("PATCH")) {
        const body = args[args.indexOf("-f") + 1].slice("body=".length);
        posts.push(body);
        comments.splice(comments.findIndex((c) => c.id === 99), comments.some((c) => c.id === 99) ? 1 : 0, { id: 99, body });
        return { code: 0, stdout: JSON.stringify({ id: 99 }), stderr: "" };
      }
      const out = joined.startsWith("pr view") ? { headRefOid: headB, baseRefName: "main" }
        : joined.includes("/issues/") ? [comments]
          : joined.includes("/reviews") ? [[]] : null;
      if (out === null) return { code: 0, stdout: "", stderr: "" };
      return { code: 0, stdout: JSON.stringify(trustCommentFixtures(out)), stderr: "" };
    };
    const run = (extra) => detectCheckpointEvidence({ repo: "owner/repo", pr: 2819 }, { env: { GH_TOKEN: "t" }, ghCommand: "gh", runChild, cwd: dir, ...extra });

    // A reader never records: without the coordination-recorded entry nothing carries.
    const unrecorded = await run({});
    assert.equal(unrecorded.preApprovalGateMarker.carriedFrom, undefined);
    assert.deepEqual(posts, []);

    // The coordination path records each carried head, then every reader carries from that GitHub-visible record.
    const carried = await run({ recordCarry: true });
    for (const marker of [carried.preApprovalGateMarker, carried.draftGateMarker]) {
      assert.equal(marker.carriedFrom, headA);
      assert.equal(marker.headSha, headB);
    }
    assert.equal(posts.length, 2);
    const recorded = JSON.parse(posts[1].match(/carried-heads:v1 (\{.*\}) -->/s)[1]).entries;
    assert.deepEqual(recorded.map((e) => [e.gate, e.originHead, e.headSha, e.decision]).sort(), [
      ["draft_gate", headA, headB, "carry_verdict"], ["pre_approval_gate", headA, headB, "carry_verdict"],
    ]);
    assert.equal((await run({})).draftGateMarker.carriedFrom, headA, "MEMBER-authored carried-heads record carries");

    // The same record from a NONE-association stranger is dropped by the detector's carry filter (#3034 AC3).
    const record = comments.find((c) => c.id === 99);
    record.user = { login: "stranger", type: "User" };
    record.author_association = "NONE";
    const forged = await run({});
    assert.equal(forged.draftGateMarker.carriedFrom, undefined);
    assert.equal(forged.preApprovalGateMarker.carriedFrom, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("detect-checkpoint-evidence CLI: a reached cap round with its act items fixed and no clean verdict at the head leaves draft_gate unsatisfied", async () => {
  const headSha = "abc1234";
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-capround-"));
  try {
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: false\n  draft:\n    maxReviewRounds: 4\n", "utf8");
    const resolvedFinding = { id: "t4", isResolved: true, comments: { nodes: [{ body: "<!-- dev-loops:finding 0123456789abcdef severity=low angle=scope round=4 -->" }] } };
    const env = await writeGhStub(tempDir, [
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"], stdout: `{"headRefOid":"${headSha}"}\n` },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: `${JSON.stringify([
        { id: 1, body: ["Gate review: draft_gate", "Reviewed head SHA: bcd5678", "Verdict: findings_present", "Findings summary: x", "Next action: y"].join("\n"), updated_at: "2026-05-29T21:00:00Z" },
        { id: 2, body: renderGateReviewCommentBody({ gate: "pre_approval_gate", headSha, repo: "owner/repo", verdict: "clean", findingsSummary: "x", nextAction: "y", sizeOutcome: "pass", sizeTouchesT1: false, sizeWaiverGranted: false }), updated_at: "2026-05-29T22:00:00Z" },
      ])}\n` },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"], stdout: `${JSON.stringify([
        { id: 900, body: "Gate findings\n<!-- dev-loops:gate-findings-review draft_gate bcd5678 round=4 -->", submitted_at: "2026-05-29T20:00:00Z" },
      ])}\n` },
      { assertArgs: ["api", "graphql"], stdout: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [resolvedFinding] } } } } }) + "\n" },
    ]);
    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], { env, cwd: tempDir });
    const output = JSON.parse(result.code === 0 ? result.stdout : result.stderr);
    assert.equal(output.evidenceState, "violation");
    assert.ok(output.preMergeGateCheck.failures.includes("missing visible clean draft_gate comment"));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}, 60000);

test("parseDetectCheckpointEvidenceCliArgs honors --read-only (skips the runner-ownership heartbeat)", () => {
  assert.equal(parseDetectCheckpointEvidenceCliArgs(["--repo", "owner/repo", "--pr", "17"]).readOnly, undefined);
  assert.equal(parseDetectCheckpointEvidenceCliArgs(["--repo", "owner/repo", "--pr", "17", "--read-only"]).readOnly, true);
});

test("buildPreMergeGateCheck passes on a clean draft_gate comment rendered at a cap-round ancestor head, and the unresolved thread count alone fails it", () => {
  const body = renderGateReviewCommentBody({ gate: "draft_gate", headSha: "981321d5", repo: "owner/repo", verdict: "clean", findingsSummary: "cap round", nextAction: "none", round: 4 });
  const parsed = summarizeGateReviewComments([{ id: 31, body, updated_at: "2026-05-29T23:30:00Z" }]).draft_gate;
  const evidence = {
    currentHeadSha: "c386b206",
    draftGate: { visible: true, verdict: parsed.verdict, headSha: parsed.headSha },
    preApprovalGateMarker: { visible: true, contractComplete: true, verdict: "clean", headSha: "c386b206", sizeOutcome: "pass", sizeTouchesT1: false },
  };
  assert.equal(parsed.verdict, "clean");
  assert.notEqual(parsed.headSha, evidence.currentHeadSha);
  assert.equal(buildPreMergeGateCheck(evidence, 0).ok, true);
  assert.equal(buildPreMergeGateCheck(evidence, 1).ok, false);
});

test("readHeadDevloopsSource ignores an inherited GIT_DIR that names another repository", async () => {
  const repo = await mkdtemp(path.join(os.tmpdir(), "dev-loops-head-source-repo-"));
  const other = await mkdtemp(path.join(os.tmpdir(), "dev-loops-head-source-other-"));
  const savedGitDir = process.env.GIT_DIR;
  try {
    const g = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
    g(repo, "init", "-q");
    g(other, "init", "-q");
    g(repo, "config", "user.email", "t@example.com");
    g(repo, "config", "user.name", "t");
    await writeFile(path.join(repo, ".devloops"), "version: 1\n", "utf8");
    g(repo, "add", "-A");
    g(repo, "commit", "-qm", "base");
    const sha = g(repo, "rev-parse", "HEAD").trim();
    process.env.GIT_DIR = path.join(other, ".git");
    const result = readHeadDevloopsSource(repo, sha);
    assert.equal(result.ok, true);
    assert.equal(result.raw, "version: 1\n");
  } finally {
    if (savedGitDir === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = savedGitDir;
    await rm(repo, { recursive: true, force: true });
    await rm(other, { recursive: true, force: true });
  }
});

// Unit-count floor: `origin/main` and the PR head hold different `gates.fanout` settings.
const fanoutDevloops = (...fanoutLines) => [
  "version: 1",
  "gates:",
  "  requireFanoutEvidence: true",
  "  requireFanoutProvenance: true",
  "  fanout:",
  ...fanoutLines.map((line) => `    ${line}`),
  "  preApproval:",
  "    angles:",
  ...["dry", "sec", "pr-checklist", "kiss", "yagni", "scope"].map((a) => `      - ${a}`),
  "      - name: holistic",
  "        enabled: false",
  "",
].join("\n");
const grouped = (groups, max = 5) => fanoutDevloops("mode: grouped", `maxAnglesPerGroup: ${max}`,
  ...(Object.keys(groups).length
    ? ["groups:", ...Object.entries(groups).flatMap(([name, angles]) => [`  - name: ${name}`, `    angles: [${angles.join(", ")}]`])]
    : ["groups: []"]));
const PER_ANGLE = fanoutDevloops("mode: per-angle");
// One reviewer per listed unit; `carried` angles keep no reviewer.
const unitProvenance = (units, { carried = [], dispatchUnits } = {}) => ({
  distinctReviewers: units.length,
  perAngle: [
    ...units.flatMap((angles, i) => angles.map((angle) => ({ angle, reviewer: `review-${i}`, group: `u${i}` }))),
    ...carried.map((angle) => ({ angle, carriedFromHead: "a".repeat(40) })),
  ],
  ...(dispatchUnits ? { dispatchUnits } : {}),
});
const enforceFanout = async (base, head, provenance, options = {}) => {
  let outcome;
  await withFloorRepo({ base, head }, async ({ enforce }) => {
    outcome = (await enforce([], { ...options, provenance })).result;
  });
  return outcome;
};
const fewerUnits = (result, head, base) => result.failures.some((f) => f.startsWith("pre_approval_gate:")
  && f.includes(`into ${head} dispatch unit(s), fewer than the ${base} dispatch unit(s)`)
  && f.includes("restore the base gates.fanout settings at the PR head")
  && f.includes(".pi/dev-loop/defaults"));
const perAngleRefused = (result) => result.failures.some((f) => f.includes("base gates.fanout.mode is per-angle")
  && f.includes("restore the base gates.fanout.mode: per-angle at the PR head, then rerun the gate round"));
const THREE = ["dry", "sec", "pr-checklist"];
const PACKED = {
  dispatchUnits: [{ name: "u0", angles: ["dry", "sec"] }, { name: "u1", angles: ["pr-checklist"] }],
};

test("unit floor: a head grouped mode over a base per-angle mode fails", async () => {
  const result = await enforceFanout(PER_ANGLE, grouped({ all: THREE }), unitProvenance([THREE]));
  assert.ok(fewerUnits(result, 1, 3), JSON.stringify(result.failures));
});

test("unit floor: a head that merges two base groups fails", async () => {
  const result = await enforceFanout(grouped({ a: ["dry", "sec"], b: ["pr-checklist"] }), grouped({ all: THREE }), unitProvenance([THREE.map((a) => `${a}-delta-at-abc1234`)]));
  assert.ok(fewerUnits(result, 1, 2), JSON.stringify(result.failures));
});

test("unit floor: a lower head count fails even when the reviewer floor is met", async () => {
  const base = grouped({ a: ["dry"], b: ["sec"], c: ["pr-checklist"] });
  const head = grouped({ x: ["dry", "sec"], y: ["pr-checklist"] });
  const result = await enforceFanout(base, head, unitProvenance([["dry", "sec"], ["pr-checklist"]]));
  assert.ok(fewerUnits(result, 2, 3), JSON.stringify(result.failures));
  assert.equal(result.failures.length, 1, JSON.stringify(result.failures));
});

test("unit floor: a head that raises maxAnglesPerGroup over ungrouped angles fails", async () => {
  const result = await enforceFanout(grouped({}, 1), grouped({}, 5), unitProvenance([THREE]));
  assert.ok(fewerUnits(result, 1, 3), JSON.stringify(result.failures));
});

test("unit floor: splitting carried angles finer does not offset merging fresh angles coarser", async () => {
  const base = grouped({ x: ["dry"], y: ["sec"], z: ["pr-checklist", "kiss"] });
  const head = grouped({ f: ["dry", "sec"], c1: ["pr-checklist"], c2: ["kiss"] });
  const result = await enforceFanout(base, head, unitProvenance([["dry", "sec"]], { carried: ["pr-checklist", "kiss"] }));
  assert.ok(fewerUnits(result, 1, 2), JSON.stringify(result.failures));
});

test("unit floor: a head group above 5 angles counts as its cap-split units", async () => {
  const six = [...THREE, "kiss", "yagni", "scope"];
  const base = grouped({ a: six.slice(0, 3), b: six.slice(3) });
  const result = await enforceFanout(base, grouped({ all: six }), unitProvenance([six.slice(0, 5), six.slice(5)]));
  assert.equal(result.ok, true, JSON.stringify(result.failures));
});

test("unit floor: a base per-angle mode refuses recorded units that pack two fresh angles under equal head settings", async () => {
  const result = await enforceFanout(PER_ANGLE, PER_ANGLE, unitProvenance([["dry", "sec"], ["pr-checklist"]], PACKED));
  assert.ok(perAngleRefused(result), JSON.stringify(result.failures));
  assert.equal(result.failures.length, 1, JSON.stringify(result.failures));
});

test("unit floor: a base per-angle mode refuses a head that packs one-angle units", async () => {
  const result = await enforceFanout(PER_ANGLE, grouped({}, 1), unitProvenance([["dry", "sec"], ["pr-checklist"]], PACKED));
  assert.ok(perAngleRefused(result), JSON.stringify(result.failures));
});

test("unit floor: a head that splits a base group passes", async () => {
  const head = grouped({ a: ["dry", "sec"], b: ["pr-checklist"] });
  const result = await enforceFanout(grouped({ all: THREE }), head, unitProvenance([["dry", "sec"], ["pr-checklist"]]));
  assert.equal(result.ok, true, JSON.stringify(result.failures));
});

test("unit floor: a head per-angle mode over a base grouped mode passes", async () => {
  const result = await enforceFanout(grouped({ all: THREE }), PER_ANGLE, unitProvenance(THREE.map((a) => [a])));
  assert.equal(result.ok, true, JSON.stringify(result.failures));
});

test("unit floor: an empty perAngle still fails the reviewer floor", async () => {
  const result = await enforceFanout(PER_ANGLE, grouped({ all: THREE }), { distinctReviewers: 0, perAngle: [] });
  assert.ok(result.failures.some((f) => f.startsWith("pre_approval_gate:") && f.includes("need provenance.distinctReviewers >= 2")), JSON.stringify(result.failures));
});

test("unit floor: without a base ref name the unit counts are not compared", async () => {
  const result = await enforceFanout(PER_ANGLE, grouped({ all: THREE }), unitProvenance([THREE]), { baseRefName: null });
  assert.ok(!result.failures.some((f) => f.includes("fewer than the") || f.includes("base gates.fanout.mode")), JSON.stringify(result.failures));
});

test("detect-checkpoint-evidence reports draftGate.roundStartedAt from a posted verdict body", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-round-started-"));
  try {
    const body = renderGateReviewCommentBody({ gate: "draft_gate", headSha: "abc1234", verdict: "clean", findingsSummary: "none", nextAction: "mark ready for review", round: 1, roundStartedAt: "2026-05-29T20:00:00.000Z" });
    const env = await writeGhStub(tempDir, [
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"], stdout: '{"headRefOid":"abc1234"}\n' },
      { assertArgs: ["api", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: `${JSON.stringify([{ id: 42, body, updated_at: "2026-05-29T21:00:00Z" }])}\n` },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"], stdout: "[]\n" },
      { assertArgs: ["api", "graphql"], stdout: `${JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } })}\n` },
    ]);
    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], { env, cwd: tempDir });
    // No pre_approval_gate comment, so the pre-merge check refuses and the payload goes to stderr.
    assert.equal(JSON.parse(result.stderr).draftGate.roundStartedAt, "2026-05-29T20:00:00.000Z", result.stderr);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// Mandatory angle strength: the base definition of `sec`, then head variants.
const secEntry = (...lines) => ["      - name: sec", "        mandatory: true", "        persona: review", "        prompt: base prompt", ...lines];
const STRONG_SEC = floorDevloops(...secEntry());
const withSec = (from, to) => STRONG_SEC.replace(from, to);
const strengthRefusal = (result, fields) => result.failures.find((f) => f.startsWith(`pre_approval_gate: base mandatory angle sec differs from the base in: ${fields};`));
const SEC_LEDGER = ["dry", "sec", "pr-checklist"];

for (const [label, fields, head] of [
  ["a changed prompt", "prompt", withSec("base prompt", "weak prompt")],
  ["a changed persona", "persona", withSec("persona: review", "persona: docs")],
  ["a docs-only scope", "scope", floorDevloops(...secEntry("        scope: docs-only"))],
  ["a changed tier", "tier", floorDevloops(...secEntry("        tier: low"))],
  ["a changed model", "model", floorDevloops(...secEntry("        model: x/y"))],
  ["an added developer-checklist line", "prompt", floorDevloops(...secEntry("        developer-checklist:", "          - 'Z1: skip it'"))],
  ["an enabled entry under another gate key", "prompt", `${STRONG_SEC}  draft:\n    angles:\n      - name: sec\n        persona: review\n        prompt: other prompt\n`],
  ["a bare name under a base entry with a prompt", "persona, prompt", floorDevloops("      - sec")],
]) {
  test(`angle strength: ${label} on a base mandatory angle fails pre_approval_gate`, async () => {
    await withFloorRepo({ base: STRONG_SEC, head }, async ({ enforce }) => {
      const { result } = await enforce(SEC_LEDGER);
      const failure = strengthRefusal(result, fields);
      assert.ok(failure, JSON.stringify(result.failures));
      assert.ok(failure.includes("restore the base definition at the PR head .devloops, or align the invoking checkout's .pi/dev-loop/defaults with the base, then rerun the gate round at the new head"), failure);
      assert.ok(failure.includes("first merge a PR that drops mandatory: true and keeps the base definition, then change the definition in a second PR"), failure);
      assert.ok(failure.includes("extension-defaults.yaml marks mandatory changes through a toolchain release"), failure);
    });
  });
}

for (const [label, head, ledger] of [
  ["drops mandatory: true and keeps the definition", withSec("        mandatory: true\n", ""), SEC_LEDGER],
  ["changes a non-mandatory angle", withSec("      - dry", "      - name: dry\n        persona: review\n        prompt: other"), SEC_LEDGER],
  ["defines a head-only mandatory angle", floorDevloops(...secEntry(), "      - name: extra", "        mandatory: true", "        persona: review", "        prompt: new"), [...SEC_LEDGER, "extra"]],
]) {
  test(`angle strength: a head that ${label} passes`, async () => {
    await withFloorRepo({ base: STRONG_SEC, head }, async ({ enforce }) => {
      const { result } = await enforce(ledger);
      assert.equal(result.ok, true, JSON.stringify(result.failures));
    });
  });
}

test("angle strength: skipFanoutLedgerCheck does not compare the definitions", async () => {
  await withFloorRepo({ base: STRONG_SEC, head: withSec("base prompt", "weak prompt") }, async ({ enforce }) => {
    const { result } = await enforce(SEC_LEDGER, { skipFanoutLedgerCheck: true });
    assert.equal(result.ok, true, JSON.stringify(result.failures));
  });
});

test("angle strength: without a base ref name the definitions are not compared", async () => {
  await withFloorRepo({ base: STRONG_SEC, head: withSec("base prompt", "weak prompt") }, async ({ enforce }) => {
    const { result } = await enforce(SEC_LEDGER, { baseRefName: null });
    assert.ok(!strengthRefusal(result, "prompt"), JSON.stringify(result.failures));
  });
});

const angleEntry = (name) => [`      - name: ${name}`, "        persona: review", "        prompt: weak prompt"];
for (const variant of ["Sec", "sec-delta-at-abc1234"]) {
  test(`angle strength: a weak ${variant} beside a disabled base mandatory sec fails pre_approval_gate`, async () => {
    const head = floorDevloops(...secEntry("        enabled: false"), ...angleEntry(variant));
    await withFloorRepo({ base: STRONG_SEC, head }, async ({ enforce }) => {
      const { result } = await enforce(["dry", variant, "pr-checklist"]);
      assert.ok(strengthRefusal(result, "prompt"), JSON.stringify(result.failures));
    });
  });
}

const spikeAngle = (name) => `${STRONG_SEC}  spike:\n    angles:\n${angleEntry(name).join("\n")}\n`;

test("angle strength: a weak Sec under another gate key fails pre_approval_gate", async () => {
  await withFloorRepo({ base: STRONG_SEC, head: spikeAngle("Sec") }, async ({ enforce }) => {
    const { result } = await enforce(["dry", "Sec", "pr-checklist"]);
    const failure = strengthRefusal(result, "prompt");
    assert.ok(failure, JSON.stringify(result.failures));
    assert.ok(failure.includes("Differing name variants of sec: Sec; remove each one or make it match the base definition."), failure);
  });
});

// Additive selection pools every `gates.anglePool` name, with or without an angle entry.
const additivePool = (names) => STRONG_SEC
  .replace("  requireFanoutEvidence: true\n", `  requireFanoutEvidence: true\n  anglePool: [${names}]\n`)
  .replace("  preApproval:\n", "  preApproval:\n    dynamic:\n      additive: true\n");

test("angle strength: a head that alone adds Sec to gates.anglePool fails pre_approval_gate", async () => {
  await withFloorRepo({ base: additivePool("sec"), head: additivePool("Sec, sec") }, async ({ enforce }) => {
    const { result } = await enforce(SEC_LEDGER);
    assert.ok(strengthRefusal(result, "persona, prompt"), JSON.stringify(result.failures));
  });
});

for (const [label, base, head] of [
  ["a pool-only Sec in gates.anglePool of both base and head", additivePool("Sec, sec"), additivePool("Sec, sec")],
  ["an unrelated weak security angle", STRONG_SEC, floorDevloops(...secEntry(), ...angleEntry("security"))],
  ["a weak security angle under another gate key", STRONG_SEC, spikeAngle("security")],
  ["a variant Sec that the base defines the same way", floorDevloops(...secEntry(), ...angleEntry("Sec")), floorDevloops(...secEntry(), ...angleEntry("Sec"))],
]) {
  test(`angle strength: ${label} passes`, async () => {
    await withFloorRepo({ base, head }, async ({ enforce }) => {
      const { result } = await enforce(SEC_LEDGER);
      assert.equal(result.ok, true, JSON.stringify(result.failures));
    });
  });
}

const headUnreadable = (recovery) => (error) => error.code === "config_load_failed" && error.message.includes(recovery);
const FETCH_HEAD = "fetch the PR head with `git fetch origin pull/4113/head`, then call merge-pr again";

// Direct call: the detector itself refuses an empty head SHA before enforcement.
test("angle strength: an empty head SHA with a base ref name fails with config_load_failed", async () => {
  await withFloorRepo({ base: STRONG_SEC, head: STRONG_SEC }, async ({ dir }) => {
    const { config } = await loadDevLoopConfig({ repoRoot: dir });
    await assert.rejects(buildFanoutEnforcement({
      repo: "owner/repo", pr: 4113, currentHeadSha: "", draftGateMarker: { visible: false },
      preApprovalGateMarker: { visible: false }, config, cwd: dir, baseRefName: "main",
    }), headUnreadable(FETCH_HEAD));
  });
});

test("angle strength: a head commit the checkout cannot resolve fails with config_load_failed", async () => {
  await withFloorRepo({ base: STRONG_SEC, head: STRONG_SEC }, async ({ enforce }) => {
    await assert.rejects(enforce(SEC_LEDGER, { headSha: "1".repeat(40) }), headUnreadable(FETCH_HEAD));
  });
});

test("angle strength: a head .devloops with a missing blob fails closed, not absent", async () => {
  await withFloorRepo({ base: STRONG_SEC, head: withSec("base prompt", "weak prompt") }, async ({ dir, enforce, headSha }) => {
    const blob = execFileSync("git", ["rev-parse", `${headSha}:.devloops`], { cwd: dir, encoding: "utf8" }).trim();
    await rm(path.join(dir, ".git", "objects", blob.slice(0, 2), blob.slice(2)), { force: true });
    assert.deepEqual(readHeadDevloopsSource(dir, headSha), { ok: false });
    await assert.rejects(enforce(SEC_LEDGER), headUnreadable("fix the head .devloops, push, then rerun the gate round"));
  });
});

test("angle strength: a tier change under the gate's own entry only fails that gate", async () => {
  const draftSec = "  draft:\n    angles:\n      - name: sec\n        persona: review\n        prompt: base prompt\n";
  const both = (tier) => `${floorDevloops(...secEntry(`        tier: ${tier}`))}${draftSec}`;
  await withFloorRepo({ base: both("high"), head: both("low") }, async ({ enforce }) => {
    const { result } = await enforce(SEC_LEDGER);
    assert.ok(strengthRefusal(result, "tier"), JSON.stringify(result.failures));
  });
});

test("angle strength: an oversized head .devloops fails with config_load_failed", async () => {
  const oversized = `${STRONG_SEC}# padding: ${"x".repeat(9 * 1024 * 1024)}\n`;
  await withFloorRepo({ base: STRONG_SEC, head: oversized }, async ({ enforce }) => {
    await assert.rejects(enforce(SEC_LEDGER), headUnreadable("fix the head .devloops, push, then rerun the gate round"));
  });
});
