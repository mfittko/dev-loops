import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { access, mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, it, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { answerCurrentHeadCi, NO_APPROVAL_KEY_ENV,initGitFixture, runGitFixture, makeGhMock, makeRoundGrantEnv, runIdFreeEnv, withLaneRunContext, runMain, runNode as runNodeHelper, trustCommentFixtures, trustGhEntries, writeGhStub as writeGhStubRaw, mergeBaseBranch, rewrittenCommit, initSizeBudgetFixtureRepo, useGhBridge } from "../_helpers.mjs";

const writeGhStubHelper = (tempDir, entries, options) => writeGhStubRaw(tempDir, trustGhEntries(entries), options);
import { runChild as defaultRunChild } from "../../scripts/_cli-primitives.mts";
import { claimRunnerOwnership, loadRunnerCoordinationState } from "../../scripts/loop/_pr-runner-coordination.mts";

import { buildGateContextPath, buildLogPath } from "../../scripts/github/_gate-artifact-paths.mts";
import { renderCliText } from "@dev-loops/core/loop/cli-command";
import { main, detectPrGateCoordinationState, onlyStaleGateRoundThreadsOpen, resolveFixerDispositionInput, loadPrGateCoordinationContext, parseDetectPrGateCoordinationCliArgs, fetchPrFactsWithSettledMergeable, parseGitStatusConflictFiles, extractChangedFiles, deriveUiE2ePassed, deriveUiDesignerReviewExempt, loadRecordedDesignerEvidence, loadRefinementArtifact, resolveRoundCapCleanFallback, fetchCopilotEverFormallyRequested, buildGateCoordinationEvaluatorInput, buildSharedEvaluatorInput, countPrChangedLines, resolveBodyOnlyRetire, resolveCapBrakes, resolveDraftOpenActList, resolveLowOnlyDraftExit, TERMINAL_RUNNER_RELEASE_ACTIONS, writePrGateCoordinationSnapshot, deletePrGateCoordinationSnapshot, loadPrGateCoordinationContextReusingSnapshot,PR_GATE_COORDINATION_SNAPSHOT_MAX_AGE_MS } from "../../scripts/loop/detect-pr-gate-coordination-state.mts";
import { recordUnobservableRequest } from "../../scripts/loop/_unobservable-review-request-record.mts";
import { copilotBodyJudgePath } from "../../scripts/github/_copilot-body-disposition.mts";
import { detectPostConvergenceSignificantChange } from "../../scripts/loop/_post-convergence-change.mts";
import { writeSuppressionMarker } from "../../scripts/loop/_post-convergence-review-suppression.mts";
import { resolvePostConvergenceReviewSuppressed } from "../../scripts/loop/_copilot-convergence-carry.mts";
import { buildFindingMarker, fingerprintFinding } from "../../scripts/github/_gate-finding-text.mts";
import { countUnresolvedGateAuthoredThreadsFromRawNodes } from "../../scripts/github/_round-ledger.mts";
import { resolvedGateThreadsOf } from "../../scripts/github/_finding-markers.mts";
import { parseUpsertCheckpointVerdictCliArgs, renderGateReviewCommentBody, upsertCheckpointVerdict } from "../../scripts/github/upsert-checkpoint-verdict.mts";
import { isRoundCapReachedCleanGrant } from "@dev-loops/core/loop/pr-gate-coordination";
import { prBodySha256 } from "../../scripts/github/_gate-context-reader.mts";
import { main as writeGateContextMain } from "../../scripts/github/write-gate-context.mts";
import { evaluateToolchainAuthority, TOOLCHAIN_ROOT } from "../../scripts/loop/_repo-root-resolver.mts";
import { evaluateMergePreconditions } from "@dev-loops/core/loop/merge-approval";
import { buildAdrTripwireField, buildSizeBudgetField, PR_CHECKPOINT, PR_CHECKPOINT_ACTION, shouldGuardCopilotReviewRequest, evaluatePrGateCoordination } from "@dev-loops/core/loop/pr-gate-coordination";
import { loadDevLoopConfig, resolveGateConfig, resolveRefinementConfig } from "@dev-loops/core/config";
import { evaluateUiDesignerReviewScoping, DESIGNER_REVIEW_SATISFIED_OUTCOME } from "../../packages/core/src/loop/ui-designer-review-scoping.mts";
import { decideCapRound } from "../../packages/core/src/loop/review-round-cap.mts";
import { forecastWlocs } from "@dev-loops/core/loop/size-forecast";
import { buildPlanFilePromotionMarker, buildPromotionPrBody } from "@dev-loops/core/loop/plan-file-promote-contract";
import { pullReceiptPath, templateReceiptPath, workOrderDigest } from "../../scripts/github/_work-order-protocol.mts";
import { sha256Hex } from "@dev-loops/core/loop/sha256";
import { specDigestFromBody } from "@dev-loops/core/loop/spec-authority";
import { renderPrChecklistSections } from "@dev-loops/core/loop/pr-body-spec";
import { OUT_OF_BAND_WRITE, writeSealed } from "../../scripts/github/_gate-artifact-seal.mts";
import { writeFixerDelivery } from "../_fixer-delivery.mjs";
import { CANCELLED_RUN_ID, CI_SCENARIOS, REPLACED_RUNS, scenarioStub } from "../github/_replaced-run-fixture.mjs";

const scriptPath = path.resolve("scripts/loop/detect-pr-gate-coordination-state.mts");

// Config-hermeticity (issue #2055): resolve the Copilot round cap from a fixture
// repoRoot mirroring the real .devloops with maxCopilotRounds pinned to 2, not
// the ambient .devloops (the fixture owns its cap for test
// isolation). Assertions are unchanged.
let capFixtureRepoRoot = null;
beforeAll(async () => {
  capFixtureRepoRoot = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pr-gate-cap-fixture-"));
  const realDevloops = await readFile(path.resolve(".devloops"), "utf8");
  await writeFile(path.join(capFixtureRepoRoot, ".devloops"), realDevloops.replace(/maxCopilotRounds: *\d+/, "maxCopilotRounds: 2"), "utf8");
});
afterAll(async () => {
  if (capFixtureRepoRoot) await rm(capFixtureRepoRoot, { recursive: true, force: true });
});

// Marker keys: the local writeGhStub/writeGitStub stash their gh `entries` and
// git response on the returned env so runNode replays them IN-PROCESS (no gh/git/CLI
// subprocess) via makeGhMock. This is the throughput lever (#1294): each former
// PATH-stub test spawned one CLI node process plus one node process per gh/git call;
// running the exported CLI logic in-process answers every gh/git call from the
// stashed data with zero spawns.
const GH_MOCK_ENTRIES = Symbol.for("dev-loops.ghMockEntries");
const GIT_MOCK = Symbol.for("dev-loops.gitMock");

// Build the in-process runtime for detectPrGateCoordinationState from a stashed env:
// gh calls are answered from GH_MOCK_ENTRIES in order via makeGhMock, git calls from
// the stashed GIT_MOCK response (empty success by default; the conflict-resolution
// case overrides it with porcelain output). `extra` merges in per-call runtime
// overrides (e.g. gitCommand for the missing-git-binary boundary test — a non-gh,
// non-git command is delegated to the real runChild so a genuinely-missing binary
// produces a real ENOENT that fetchLocalConflictFiles tolerates exactly as before).
// Used by both runNode and the direct-function tests; gh/git calls resolve in-process
// via the mocks (no spawn), while that one missing-git boundary stays a real spawn.
function buildMockRuntime(rawEnv = {}, extra = {}) {
  const entries = rawEnv[GH_MOCK_ENTRIES] ?? [];
  const gitMock = rawEnv[GIT_MOCK] ?? { stdout: "" };
  // The second CI read is a typed read, so the mock must also answer the bridge.
  const ghRunChild = useGhBridge(answerCurrentHeadCi(makeGhMock(entries).runChild, entries));
  const runChild = async (cmd, cmdArgs = [], childEnv, stdinText = "") => {
    if (cmd === "git") {
      for (const expected of gitMock.assertArgs ?? []) {
        if (!cmdArgs.includes(expected)) {
          return { code: 98, stdout: "", stderr: `missing expected git arg: ${expected}\nactual: ${cmdArgs.join(" ")}\n` };
        }
      }
      return { code: gitMock.exitCode ?? 0, stdout: gitMock.stdout ?? "", stderr: gitMock.stderr ?? "" };
    }
    if (cmd === "gh") {
      return ghRunChild(cmd, cmdArgs, childEnv, stdinText);
    }
    // Any OTHER command — e.g. the deliberately-missing git binary in the
    // git-boundary smoke — is a REAL spawn, so a genuinely-missing binary
    // produces a real ENOENT that the script's tolerate-a-git-failure catch
    // must handle. This is the one boundary that stays a real subprocess
    // (a mock throw would not distinguish "git missing" from "git present").
    return defaultRunChild(cmd, cmdArgs, childEnv, stdinText);
  };
  // The absent approval directory keeps every test off the host approval directory; a test that signs a grant overrides it through rawEnv.
  // The early-surface and base-freshness checks read real git, so a test that wants a result passes its own.
  const evaluateEarlySurface = async () => ({ adrTripwire: buildAdrTripwireField(null), sizeBudget: buildSizeBudgetField(null) });
  const checkBaseFreshness = async () => ({ ok: true, status: "base_current" });
  // Without its own repoRoot a load would write its snapshot into this checkout's shared tmp root.
  const snapshotRoot = extra.repoRoot ? {} : { coordinationSnapshotRoot: capFixtureRepoRoot };
  return { env: runIdFreeEnv({ ...NO_APPROVAL_KEY_ENV, ...rawEnv, DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, evaluateEarlySurface, checkBaseFreshness, ...snapshotRoot, ...extra };
}

// Run the real main() in-process when gh entries are stashed on the env. Falls back to a
// real CLI spawn when no entries are stashed (help/parse smokes, direct-function tests
// that build env via writeGhStubHelper).
const runNode = async (args = [], options = {}) => {
  const entries = options.env?.[GH_MOCK_ENTRIES];
  const fallback = () => runNodeHelper(scriptPath, args, {
    ...options,
    env: runIdFreeEnv({
      ...(options.env ?? {}),
      DEVLOOPS_RUN_ID: options.env?.DEVLOOPS_RUN_ID ?? "",
    }),
  });
  if (!entries) return fallback();
  return runMain(main, args, buildMockRuntime(options.env, { repoRoot: options.cwd ?? capFixtureRepoRoot }));
};

// The command entry: the claim release is part of `main`, not of the direct call.
const runCommand = async ({ repo, pr }, runtime) => JSON.parse((await runMain(main, ["--repo", repo, "--pr", String(pr)], runtime)).stdout);

// In-process gh stub: stash entries under GH_MOCK_ENTRIES plus an empty default git
// response so runNode replays them via makeGhMock. Replaces the former PATH gh+git
// stub scripts — the CLI never shells out, so no real working tree is inspected.
function writeGhStub(_tempDir, entries) {
  return { DEVLOOPS_RUN_ID: "", [GH_MOCK_ENTRIES]: trustGhEntries(entries), [GIT_MOCK]: { stdout: "" } };
}

// In-process git stub: stash a specific git response (porcelain conflict output for
// the conflict-resolution case) under GIT_MOCK; spread after the gh env to override
// the empty default.
function writeGitStub(_tempDir, { stdout = "", stderr = "", exitCode = 0, assertArgs = [] } = {}) {
  return { [GIT_MOCK]: { stdout, stderr, exitCode, assertArgs } };
}

function jsonLine(value) {
  return `${JSON.stringify(value)}\n`;
}

test("parseDetectPrGateCoordinationCliArgs reports --expected-issue in its own error message, not --pr (#1713)", () => {
  assert.throws(
    () => parseDetectPrGateCoordinationCliArgs(["--repo", "mfittko/dev-loops", "--pr", "1713", "--expected-issue", "abc"]),
    /--expected-issue must be a positive integer/u,
  );
  assert.throws(
    () => parseDetectPrGateCoordinationCliArgs(["--repo", "mfittko/dev-loops", "--pr", "1713", "--expected-issue", "0"]),
    /--expected-issue must be a positive integer/u,
  );
  // A valid value still parses.
  const opts = parseDetectPrGateCoordinationCliArgs(["--repo", "mfittko/dev-loops", "--pr", "1713", "--expected-issue", "1628"]);
  assert.equal(opts.expectedIssue, 1628);
});

test("parseGitStatusConflictFiles parses NUL-delimited porcelain output with deterministic paths", () => {
  const parsed = parseGitStatusConflictFiles([
    "UU config.test.mjs",
    "AA extension/README with spaces.md",
    "UU  spaced-at-both-ends.txt ",
    " M ignored.txt",
    "R  old-name.md",
    "new-name.md",
    "",
  ].join("\0"));

  assert.deepEqual(parsed, ["config.test.mjs", "extension/README with spaces.md", " spaced-at-both-ends.txt "]);
});

// A runChild gh stub that answers each `pr view` from a script and records the --json field list.
function stubPrViewGh(responses) {
  const fieldLists = [];
  const runChild = async (_cmd, args) => {
    fieldLists.push(args[args.indexOf("--json") + 1]);
    return { code: 0, stdout: JSON.stringify(responses[fieldLists.length - 1]), stderr: "" };
  };
  return { fieldLists, runChild: useGhBridge(runChild) };
}
const FULL_FIELDS = "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files";
const NARROW_FIELDS = "headRefOid,mergeable,mergeStateStatus";

test("fetchPrFactsWithSettledMergeable re-polls the narrow fields to a settled value, a new head or the cap", async () => {
  const unknown = { headRefOid: "aaa", mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" };
  const clean = (head, extra = {}) => ({ headRefOid: head, ...extra, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN" });
  const full = { headRefOid: "aaa", body: "b", files: [{ path: "x" }] };
  for (const [responses, maxPolls, expectedFields, expected] of [
    [[{ ...unknown, ...full }, clean("aaa")], 5, [FULL_FIELDS, NARROW_FIELDS], clean("aaa", full)],
    // A new head seen by a re-poll with polls left costs one more full fetch.
    [[{ headRefOid: "aaa", body: "old", mergeable: "UNKNOWN" }, clean("bbb"), clean("bbb", { body: "new" })], 5, [FULL_FIELDS, NARROW_FIELDS, FULL_FIELDS], clean("bbb", { body: "new" })],
    // The cap returns the still-UNKNOWN value (fail closed to a recheck).
    [[unknown, unknown, unknown, unknown, unknown], 2, [FULL_FIELDS, NARROW_FIELDS, NARROW_FIELDS], unknown],
    // A second UNKNOWN re-poll before the value settles.
    [[unknown, unknown, clean("aaa")], 3, [FULL_FIELDS, NARROW_FIELDS, NARROW_FIELDS], clean("aaa")],
    // A narrow payload with a null mergeable keeps UNKNOWN.
    [[unknown, { headRefOid: "aaa", mergeable: null, mergeStateStatus: null }], 1,[FULL_FIELDS, NARROW_FIELDS], unknown],
    // A new head on the last re-poll is marked moved and stale.
    [[{ headRefOid: "aaa", body: "old", files: [{ path: "x" }], mergeable: "UNKNOWN" }, unknown, unknown, clean("bbb")], 3,
      [FULL_FIELDS, NARROW_FIELDS, NARROW_FIELDS, NARROW_FIELDS], { headRefOid: "bbb", headMoved: true, mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN", stale: true }],
  ]) {
    const { fieldLists, runChild } = stubPrViewGh(responses);
    const result = await fetchPrFactsWithSettledMergeable({ repo: "owner/repo", pr: 1 }, { runChild, sleep: async () => {}, maxPolls });
    assert.deepEqual(fieldLists, expectedFields, JSON.stringify(responses));
    // A full fetch answers every field of the detector; the stale result holds only its own fields.
    const empty = { number: null, state: null, isDraft: null, baseRefName: null, body: null, title: null, closingIssuesReferences: [], reviews: [], files: [], statusCheckRollup: [] };
    assert.deepEqual(result, expected.stale ? expected : { ...empty, ...expected }, JSON.stringify(responses));
  }
});

test("loadPrGateCoordinationContext fails closed on the cap-edge stale result before the toolchain guard", async () => {
  const { runChild } = stubPrViewGh([
    { headRefOid: "aaa", state: "OPEN", mergeable: "UNKNOWN" },
    { headRefOid: "bbb", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN" },
  ]);
  await assert.rejects(
    loadPrGateCoordinationContext({ repo: "owner/repo", pr: 1 }, { runChild, sleep: async () => {}, maxPolls: 1, guardToolchain: true }),
    /head moved while mergeable was still UNKNOWN \(new head bbb\)/,
  );
});

// write-gate-context reads through this loader, which records carried heads and writes the judge file.
test("loadPrGateCoordinationContext refuses a broken settings file before any gh call", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "coordination-broken-settings-"));
  try {
    await writeFile(path.join(repoRoot, ".devloops"), "gates: [\n", "utf8");
    const calls = [];
    const runChild = async (...args) => { calls.push(args); return { code: 1, stdout: "", stderr: "unexpected" }; };
    await assert.rejects(loadPrGateCoordinationContext({ repo: "owner/repo", pr: 1 }, { runChild, repoRoot }), { code: "config_load_failed" });
    assert.deepEqual(calls, []);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("fetchPrFactsWithSettledMergeable never exceeds 1 + maxPolls gh calls when the head keeps changing", async () => {
  const unknown = (head) => ({ headRefOid: head, mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" });
  for (const maxPolls of [1, 2, 3]) {
    const { fieldLists, runChild } = stubPrViewGh(Array.from({ length: 20 }, (_, i) => unknown(`h${i}`)));
    const result = await fetchPrFactsWithSettledMergeable({ repo: "owner/repo", pr: 1 }, { runChild, sleep: async () => {}, maxPolls });
    assert.ok(fieldLists.length <= 1 + maxPolls, `maxPolls ${maxPolls}: ${fieldLists.length} calls`);
    assert.equal(result.mergeable, "UNKNOWN");
  }
});

test("detect-pr-gate-coordination-state allows post-draft flow for non-draft PRs with clean draft_gate on a different head (one-time boundary)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pr-gate-state-"));

  try {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "266", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: jsonLine({
          number: 266,
          state: "OPEN",
          isDraft: false,
          headRefOid: "def56789abcdef",
          statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
          reviews: [],
        }),
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/266/requested_reviewers"],
        stdout: jsonLine({ users: [], teams: [] }),
      },
      {
        assertArgs: ["api", "graphql", "pr=266"],
        stdout: jsonLine({
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  nodes: [],
                },
              },
            },
          },
        }),
      },
      {
        assertArgs: ["pr", "view", "266", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: jsonLine({ headRefOid: "def56789abcdef" }),
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/266/comments?per_page=100"],
        stdout: jsonLine([[
          {
            id: 11,
            body: [
              "Gate review: draft_gate",
              "Reviewed head SHA: c94679e",
              "Verdict: clean",
              "Findings summary: no issues found",
              "Next action: mark ready for review",
            ].join("\n"),
            html_url: "https://example.test/comment/11",
            updated_at: "2026-05-31T20:00:00Z",
          },
        ]]),
      },
      {
        assertArgContains: ["api", "--paginate", "--jq", 'event == "review_requested"'],
        stdout: "\n",
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "266"], { env });
    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    assert.deepEqual(JSON.parse(result.stdout), {
      ok: true,
      repo: "owner/repo",
      pr: 266,
      currentHeadSha: "def56789abcdef",
      mergeStateStatus: null,
      conflictFiles: [],
      lifecycleState: "pr_ready_no_feedback",
      loopDisposition: "action_required",
      gateBoundary: "post_draft_external_review",
      draftGate: {
        visible: true,
        markerVisible: false,
        anyVisible: true,
        currentHead: false,
        headSha: "c94679e",
        verdict: "clean",
        findingsSummary: "no issues found",
        nextAction: "mark ready for review",
        contractComplete: false,
        currentHeadClean: false,
        markerCleanThreadsUnresolved: false,
        markerCleanThreadStateUnreadable: false,
        cleanEvidenceExists: true,
      },
      preApprovalGate: {
        visible: false,
        markerVisible: false,
        anyVisible: false,
        currentHead: false,
        headSha: null,
        verdict: null,
        findingsSummary: null,
        nextAction: null,
        contractComplete: false,
        currentHeadClean: false,
        markerCleanThreadsUnresolved: false,
        markerCleanThreadStateUnreadable: false,
        cleanEvidenceExists: false,
      },
      allowedNextActions: ["request_copilot_review"],
      forbiddenActions: [
        "run_draft_gate",
        "mark_ready_for_review",
        "run_pre_approval_gate",
        "declare_merge_ready",
      ],
      nextAction: "request_copilot_review",
      reason: "The PR is ready for review but the post-draft external review cycle has not started yet; request Copilot review before any `pre_approval_gate` entry.",
      draftGateAlreadySatisfied: true,
      copilotReviewRoundCount: 0,
      gateEvidenceRequiredForMerge: true,
      refinementArtifact: {
        status: "unknown",
        linkedIssue: null,
        linkedIssues: [],
        specSource: "pr_body",
        finding: null,
        _onlyEnforcedWhenDraft: false,
        prBodySpecValid: false,
        reason: "Refinement enforcement applies only to draft PRs; the ready PR's spec-of-record validity is reported separately (pr_body, not valid).",
      },
      carriedConvergence: null,
      copilotBodyDisposition: null,
      copilotBodyDispositionRequired: null,
      copilotBodyJudgeFinding: null,
      copilotBodyJudgeFile: null,
      copilotBodyJudgeFileError: null,
      toolchain: { root: TOOLCHAIN_ROOT, headSha: null, selfHosting: false },
    });
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-pr-gate-coordination-state --fields returns the named top-level scalars as one tab-separated line (real CLI)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pr-gate-state-fields-"));

  try {
    const { env } = await writeGhStubHelper(tempDir, [
      {
        assertArgs: ["pr", "view", "266", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: jsonLine({
          number: 266,
          state: "OPEN",
          isDraft: false,
          headRefOid: "def56789abcdef",
          statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
          reviews: [],
        }),
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/266/requested_reviewers"],
        stdout: jsonLine({ users: [], teams: [] }),
      },
      {
        assertArgs: ["api", "graphql", "pr=266"],
        stdout: jsonLine({
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  nodes: [],
                },
              },
            },
          },
        }),
      },
      {
        assertArgs: ["pr", "view", "266", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: jsonLine({ headRefOid: "def56789abcdef" }),
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/266/comments?per_page=100"],
        stdout: jsonLine([[
          {
            id: 11,
            body: [
              "Gate review: draft_gate",
              "Reviewed head SHA: c94679e",
              "Verdict: clean",
              "Findings summary: no issues found",
              "Next action: mark ready for review",
            ].join("\n"),
            html_url: "https://example.test/comment/11",
            updated_at: "2026-05-31T20:00:00Z",
          },
        ]]),
      },
      {
        assertArgContains: ["api", "--paginate", "--jq", 'event == "review_requested"'],
        stdout: "\n",
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "266", "--fields", "lifecycleState,gateBoundary,loopDisposition"], { env, cwd: capFixtureRepoRoot });

    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, "pr_ready_no_feedback\tpost_draft_external_review\taction_required\n");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// #1915: the "don't go ready dirty" invariant must hold regardless of how the
// draft->ready transition happened (wrapper, raw `gh pr ready`, or the GitHub
// UI). This pins that the loop's OWN state detection — not just the caller-side
// ready-for-review.mjs guard — routes a non-draft PR carrying only unresolved
// GATE-AUTHORED finding threads (bot-authored, dev-loops:finding marker) back
// to the fixer/disposition path (unresolved_feedback_present / feedback_resolution),
// never forward to pre_approval_gate, even when draft_gate itself posted clean.
test("detect-pr-gate-coordination-state routes a ready PR with only unresolved gate-authored threads to feedback_resolution, not pre_approval_gate (#1915)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pr-gate-gate-authored-thread-"));

  try {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "266", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: jsonLine({
          number: 266,
          state: "OPEN",
          isDraft: false,
          headRefOid: "def56789abcdef",
          statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
          reviews: [],
        }),
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/266/requested_reviewers"],
        stdout: jsonLine({ users: [], teams: [] }),
      },
      {
        assertArgs: ["api", "graphql", "pr=266"],
        stdout: jsonLine({
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  nodes: [
                    {
                      id: "PRRT_1",
                      isResolved: false,
                      isOutdated: false,
                      path: "scripts/foo.mjs",
                      line: 10,
                      comments: {
                        nodes: [
                          {
                            id: "PRRC_1",
                            databaseId: 111,
                            body: "<!-- dev-loops:finding 0123456789abcdef severity=high angle=correctness round=1 -->\nFix this bug.",
                            viewerDidAuthor: true, author: { login: "dev-loops-gate[bot]", __typename: "Bot" },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          },
        }),
      },
      {
        // ADR 0088: at least one candidate (marker-bearing) thread was found
        // above, so the detector resolves the authenticated login to narrow
        // the count to author identity — same login the gate-authored
        // thread's own comment carries, so the count stays 1.
        assertArgs: ["api", "user"],
        stdout: jsonLine({ login: "dev-loops-gate[bot]" }),
      },
      {
        assertArgs: ["pr", "view", "266", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: jsonLine({ headRefOid: "def56789abcdef" }),
      },
      {
        // #1584/#1585 reproduction shape: draft_gate posted clean on the current
        // head even though gate-authored threads remain unresolved.
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/266/comments?per_page=100"],
        stdout: jsonLine([[
          {
            id: 11,
            body: [
              "Gate review: draft_gate",
              "Reviewed head SHA: def56789abcdef",
              "Verdict: clean",
              "Findings summary: no issues found",
              "Next action: mark ready for review",
            ].join("\n"),
            html_url: "https://example.test/comment/11",
            updated_at: "2026-05-31T20:00:00Z",
          },
        ]]),
      },
      {
        assertArgContains: ["api", "--paginate", "--jq", 'event == "review_requested"'],
        stdout: "\n",
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "266"], { env });
    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.lifecycleState, "unresolved_feedback_present");
    assert.equal(parsed.loopDisposition, "unresolved_feedback");
    assert.equal(parsed.gateBoundary, "feedback_resolution");
    assert.equal(parsed.nextAction, "address_review_feedback");
    assert.ok(parsed.forbiddenActions.includes("run_pre_approval_gate"));
    assert.ok(!parsed.allowedNextActions.includes("run_pre_approval_gate"));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// #2381: the previously deadlocked state — a DRAFT PR with a clean,
// current-head, contract-complete draft_gate marker, but ONE unresolved
// gate-authored thread (a judge-rejected question
// close-gate-findings has not yet reject-closed). Before this fix,
// draftGate.currentHeadClean ignored the thread count entirely, so this
// detector returned mark_ready_for_review while detect-checkpoint-evidence.mjs's
// own unresolved-gate-authored-thread count (countUnresolvedGateAuthoredThreadsFromRawNodes,
// the SAME predicate close-gate-findings.mjs/ready-for-review.mjs assert
// against) reports 1 for the identical raw thread payload.
test("#2381: a DRAFT PR with a clean draft_gate marker but ONE unresolved gate-authored thread does NOT return mark_ready_for_review", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pr-gate-2381-deadlock-"));
  try {
    const headSha = "abc1234567";
    const questionMarker = buildFindingMarker({ fp: "a".repeat(16), severity: "question", angle: "scope", round: 1 });
    const questionThreadNode = {
      id: "PRRT_Q1",
      isResolved: false,
      isOutdated: false,
      path: "src/scope.mjs",
      line: 4,
      comments: {
        nodes: [{
          id: "PRRC_Q1",
          databaseId: 9001,
          body: `${questionMarker}\n**question** (\`scope\`): why this approach?`,
          author: { login: "dev-loops-gate[bot]", __typename: "Bot" },
        }],
      },
    };
    const cleanDraftGateBody = renderGateReviewCommentBody({
      gate: "draft_gate",
      headSha,
      verdict: "clean",
      findingsSummary: "no blocking issues found",
      nextAction: "mark ready for review",
    });
    const env = await writeGhStub(tempDir, [
      {
        stdout: JSON.stringify({
          number: 10,
          state: "OPEN",
          isDraft: true,
          headRefOid: headSha,
          mergeStateStatus: "CLEAN",
          body: "## Objective\n\nShip.\n\n## In scope\n\n- x\n\n## Explicit non-goals\n\n- y\n\n## Acceptance criteria\n\n- [ ] x\n\n## Definition of done\n\n- [ ] tests pass\n\n## Open questions/risks\n\n- none\n",
          closingIssuesReferences: [],
          reviews: [],
          statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
        }) + "\n",
      },
      { stdout: "{\"users\":[]}\n" },
      { stdout: jsonLine({ data: { repository: { pullRequest: { reviewThreads: { nodes: [questionThreadNode], pageInfo: { hasNextPage: false } } } } } }) },
      // ADR 0088: a candidate (marker-bearing) thread was found, so the
      // detector resolves the authenticated login before narrowing the count
      // to author identity — matches the thread's own gate-authored login.
      { assertArgs: ["api", "user"], stdout: jsonLine({ login: "dev-loops-gate[bot]" }) },
      { stdout: jsonLine({ headRefOid: headSha }) },
      { stdout: jsonLine([[{ id: 11, body: cleanDraftGateBody, html_url: "https://example.test/comment/11", updated_at: "2026-05-31T20:00:00Z" }]]) },
      { stdout: "[]\n" }, // detectCheckpointEvidence's own PR-reviews read
      {
        assertArgContains: ["api", "--paginate", "--jq", 'event == "review_requested"'],
        stdout: "\n",
      },
    ]);

    const result = await detectPrGateCoordinationState(
      { repo: "owner/repo", pr: 10 },
      buildMockRuntime(env),
    );
    assert.equal(result.ok, true);
    // The draft_gate marker itself is clean and current-head, so the ONLY
    // reason mark_ready_for_review must not appear is the dangling thread.
    assert.equal(result.draftGate.currentHead, true);
    assert.equal(result.draftGate.verdict, "clean");
    assert.equal(result.draftGate.contractComplete, true);
    assert.equal(result.draftGate.currentHeadClean, false);
    assert.notEqual(result.nextAction, PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW);
    assert.ok(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW));
    // ADR 0088 names the sanctioned remedy directly (reply/resolve the
    // dangling thread) rather than only proving MARK_READY_FOR_REVIEW is
    // absent — a regression that routed this state to some OTHER forbidding
    // action (e.g. report_blocked) would pass the notEqual/ok assertions
    // above but still be wrong.
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPLY_RESOLVE_REVIEW_THREADS);

    // Assert the detector's OWN actual output (the exact predicate
    // detect-checkpoint-evidence.mjs's own thread counter uses,
    // countUnresolvedGateAuthoredThreadsFromRawNodes, run through the real gh
    // pipeline this test already stubbed) — not a redundant direct call with
    // a hand-built single-node array, which would prove nothing about the
    // detector's own wiring. Both detectors now agree: neither reports the
    // PR ready.
    const context = await loadPrGateCoordinationContext({ repo: "owner/repo", pr: 10 }, buildMockRuntime(env));
    assert.equal(context.unresolvedGateThreadCount, 1);

    // detect-checkpoint-evidence.mjs's own gate-authored thread count
    // (countUnresolvedGateAuthoredThreadsFromRawNodes, imported unchanged
    // from _round-ledger.mjs — the same exported function
    // detect-checkpoint-evidence.mjs itself calls) reports the same count 1
    // for this fixture's raw thread nodes, without invoking or changing
    // detect-checkpoint-evidence.mjs itself.
    assert.equal(
      countUnresolvedGateAuthoredThreadsFromRawNodes([questionThreadNode], "dev-loops-gate[bot]"),
      1,
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("the detector routes two prior pre-approval code-act threads after a clean draft review", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "dev-loops-draft-act-verification-"));
  try {
    initGitFixture(repoRoot);
    const repo = "owner/repo";
    const pr = 10;
    const headSha = "a".repeat(40);
    const olderHead = "b".repeat(40);
    const login = "dev-loops-gate[bot]";
    const findings = ["correctness", "pr-checklist"].map((angle) => ({
      severity: "medium", angle, summary: `Missing ${angle} evidence`, judgeDisposition: "act",
    }));
    const nodes = findings.map((finding, i) => ({
      id: `PRRT_${i}`, isResolved: false,
      comments: { nodes: [{
        id: `PRRC_${i}`, databaseId: 9000 + i,
        pullRequestReview: { id: "REVIEW_A", body: renderGateReviewCommentBody({
          gate: "pre_approval_gate", headSha: olderHead, round: 1, verdict: "findings_present", findingsSummary: "code acts", nextAction: "fix",
        }) },
        body: buildFindingMarker({ fp: fingerprintFinding(finding), severity: finding.severity, angle: finding.angle, round: 1 }),
        author: { login, __typename: "Bot" },
      }] },
    }));
    const ledger = buildLogPath({ repo, pr, gate: "pre_approval_gate", headSha: olderHead, tmpRoot: path.join(repoRoot, "tmp") });
    await mkdir(path.dirname(ledger), { recursive: true });
    await writeSealed(ledger, JSON.stringify({ repo, pr, gate: "pre_approval_gate", headSha: olderHead, verdict: "findings_present", findings }));
    const draftBody = renderGateReviewCommentBody({
      gate: "draft_gate", headSha, verdict: "clean", findingsSummary: "no blocking issues", nextAction: "mark ready for review",
    });
    const stubs = (comments, reviews) => [
      { stdout: jsonLine({ number: pr, state: "OPEN", isDraft: true, headRefOid: headSha, mergeStateStatus: "CLEAN",
        body: "## Objective\n\nShip.\n\n## In scope\n\n- x\n\n## Explicit non-goals\n\n- y\n\n## Acceptance criteria\n\n- [ ] x\n\n## Definition of done\n\n- [ ] tests pass\n\n## Open questions/risks\n\n- none\n",
        closingIssuesReferences: [], reviews: [],
        statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }] }) },
      { stdout: "{\"users\":[]}\n" },
      { stdout: jsonLine({ data: { repository: { pullRequest: { reviewThreads: { nodes, pageInfo: { hasNextPage: false } } } } } }) },
      { assertArgs: ["api", "user"], stdout: jsonLine({ login }) },
      { stdout: jsonLine({ headRefOid: headSha }) },
      { stdout: jsonLine([comments]) },
      reviews,
      { assertArgContains: ["api", "--paginate", "--jq", 'event == "review_requested"'], stdout: "\n" },
    ];
    // A failed reviews read with no verdict in the comments: the verdict facts are not read, and the action is that of an empty list.
    const noComments = async (reviews) => {
      const runtime = buildMockRuntime(await writeGhStub(repoRoot, stubs([], reviews)), { repoRoot });
      return detectPrGateCoordinationState({ repo, pr }, runtime);
    };
    const emptyReviews = await noComments({ stdout: "[]\n" });
    const failedReviews = await noComments({ stdout: "", exitCode: 1, stderr: "HTTP 502" });
    assert.equal(failedReviews.nextAction, emptyReviews.nextAction);
    const unreadContext = await loadPrGateCoordinationContext({ repo, pr }, buildMockRuntime(await writeGhStub(repoRoot, stubs([], { stdout: "", exitCode: 1, stderr: "HTTP 502" })), { repoRoot }));
    assert.equal(unreadContext.hasPriorPreApprovalCodeActThreads, "not read");
    const env = await writeGhStub(repoRoot, stubs([{ id: 11, body: draftBody, html_url: "https://example.test/comment/11", updated_at: "2026-05-31T20:00:00Z" }], { stdout: "[]\n" }));
    const result = await detectPrGateCoordinationState({ repo, pr }, buildMockRuntime(env, { repoRoot }));
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPLY_RESOLVE_REVIEW_THREADS, JSON.stringify(result));
    assert.match(result.agentRemedy.command, /gate verify-pre-approval-acts/, JSON.stringify(result));
    assert.ok(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW));
    // An unreadable ledger inside the act lookup is not a "no".
    await writeFile(buildLogPath({ repo, pr, gate: "pre_approval_gate", headSha: "c".repeat(40), tmpRoot: path.join(repoRoot, "tmp") }), "{ not json", "utf8");
    const context = await loadPrGateCoordinationContext({ repo, pr }, buildMockRuntime(env, { repoRoot }));
    assert.equal(context.hasPriorPreApprovalCodeActThreads, "not read");
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

// #2381: the detector-level fail-closed case — reuses the deadlock fixture
// above but makes the `gh api user` login lookup itself fail (after a
// marker-only candidate thread was found). No detector-level test previously
// stubbed a failing login call; a regression here (e.g. falling back to the
// marker-only count, or leaving unresolvedGateThreadCount undefined, which
// maps to currentHeadClean=true) would fail open and go undetected.
test("#2381: a login-resolution failure at the detector level fails closed (-1), not mark_ready_for_review", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pr-gate-2381-login-fail-"));
  try {
    const headSha = "abc1234567";
    const questionMarker = buildFindingMarker({ fp: "b".repeat(16), severity: "question", angle: "scope", round: 1 });
    const questionThreadNode = {
      id: "PRRT_Q2",
      isResolved: false,
      isOutdated: false,
      path: "src/scope.mjs",
      line: 4,
      comments: {
        nodes: [{
          id: "PRRC_Q2",
          databaseId: 9002,
          body: `${questionMarker}\n**question** (\`scope\`): why this approach?`,
          author: { login: "dev-loops-gate[bot]", __typename: "Bot" },
        }],
      },
    };
    const cleanDraftGateBody = renderGateReviewCommentBody({
      gate: "draft_gate",
      headSha,
      verdict: "clean",
      findingsSummary: "no blocking issues found",
      nextAction: "mark ready for review",
    });
    const env = await writeGhStub(tempDir, [
      {
        stdout: JSON.stringify({
          number: 10,
          state: "OPEN",
          isDraft: true,
          headRefOid: headSha,
          mergeStateStatus: "CLEAN",
          body: "## Objective\n\nShip.\n\n## In scope\n\n- x\n\n## Explicit non-goals\n\n- y\n\n## Acceptance criteria\n\n- [ ] x\n\n## Definition of done\n\n- [ ] tests pass\n\n## Open questions/risks\n\n- none\n",
          closingIssuesReferences: [],
          reviews: [],
          statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
        }) + "\n",
      },
      { stdout: "{\"users\":[]}\n" },
      { stdout: jsonLine({ data: { repository: { pullRequest: { reviewThreads: { nodes: [questionThreadNode], pageInfo: { hasNextPage: false } } } } } }) },
      // ADR 0088: a candidate (marker-bearing) thread was found, so the
      // detector resolves the authenticated login before narrowing the
      // count — this call fails, so the count must fail closed to -1
      // rather than fall back to the marker-only count (1).
      { assertArgs: ["api", "user"], stdout: "", exitCode: 1, stderr: "HTTP 500" },
      { stdout: jsonLine({ headRefOid: headSha }) },
      { stdout: jsonLine([[{ id: 11, body: cleanDraftGateBody, html_url: "https://example.test/comment/11", updated_at: "2026-05-31T20:00:00Z" }]]) },
      { stdout: "[]\n" }, // detectCheckpointEvidence's own PR-reviews read
      {
        assertArgContains: ["api", "--paginate", "--jq", 'event == "review_requested"'],
        stdout: "\n",
      },
    ]);

    const result = await detectPrGateCoordinationState(
      { repo: "owner/repo", pr: 10 },
      buildMockRuntime(env),
    );
    assert.equal(result.ok, true);
    assert.equal(result.draftGate.verdict, "clean");
    assert.equal(result.draftGate.markerCleanThreadStateUnreadable, true);
    assert.notEqual(result.nextAction, PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW);
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPLY_RESOLVE_REVIEW_THREADS);
    assert.match(result.reason, /could not read review-thread state/);
    assert.ok(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW));

    const context = await loadPrGateCoordinationContext({ repo: "owner/repo", pr: 10 }, buildMockRuntime(env));
    assert.equal(context.unresolvedGateThreadCount, -1);
    assert.deepEqual([context.staleGateRoundThreadsOnly, context.hasPriorPreApprovalCodeActThreads], ["not read", "not read"]);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// ADR 0088 agreement, paired with detect-checkpoint-evidence-gate-threads.test.mjs's
// "#2381: a foreign marker-quoting thread ... does not block draftGateSatisfied":
// a thread that merely QUOTES a gate finding marker, authored by someone
// OTHER than the resolved gate login, must be narrowed out by BOTH
// detectors — this one via countUnresolvedGateAuthoredThreadsFromRawNodes(...,
// login), detect-checkpoint-evidence.mjs the same way since its own narrowing
// landed alongside this test. Before that narrowing, this detector reported
// mark_ready_for_review (foreign thread excluded here too) while
// detect-checkpoint-evidence.mjs's marker-only count still reported the
// thread as unresolved — a real cross-detector disagreement on this exact
// fixture shape, not just a documentation claim (ADR 0088's now-removed
// Known limitation (2)).
test("#2381: a foreign marker-quoting thread (not the gate's own login) is narrowed out and mark_ready_for_review is allowed (cross-detector agreement)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pr-gate-2381-foreign-"));
  try {
    const headSha = "abc1234567";
    const questionMarker = buildFindingMarker({ fp: "d".repeat(16), severity: "question", angle: "scope", round: 1 });
    const foreignThreadNode = {
      id: "PRRT_F1",
      isResolved: false,
      isOutdated: false,
      path: "src/scope.mjs",
      line: 4,
      comments: {
        nodes: [{
          id: "PRRC_F1",
          databaseId: 9004,
          body: `${questionMarker}\n**question** (\`scope\`): why this approach?`,
          // Quotes a real gate finding marker, but is NOT authored by the
          // gate's own login — a foreign comment forging the marker shape.
          authorAssociation: "OWNER", author: { login: "someone-else", __typename: "User" },
        }],
      },
    };
    const cleanDraftGateBody = renderGateReviewCommentBody({
      gate: "draft_gate",
      headSha,
      verdict: "clean",
      findingsSummary: "no blocking issues found",
      nextAction: "mark ready for review",
    });
    const env = await writeGhStub(tempDir, [
      {
        stdout: JSON.stringify({
          number: 10,
          state: "OPEN",
          isDraft: true,
          baseRefName: "main",
          headRefOid: headSha,
          mergeStateStatus: "CLEAN",
          body: "## Objective\n\nShip.\n\n## In scope\n\n- x\n\n## Explicit non-goals\n\n- y\n\n## Acceptance criteria\n\n- [ ] x\n\n## Definition of done\n\n- [ ] tests pass\n\n## Open questions/risks\n\n- none\n",
          closingIssuesReferences: [],
          reviews: [],
          statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
        }) + "\n",
      },
      { stdout: "{\"users\":[]}\n" },
      { stdout: jsonLine({ data: { repository: { pullRequest: { reviewThreads: { nodes: [foreignThreadNode], pageInfo: { hasNextPage: false } } } } } }) },
      // ADR 0088: the marker-only pass finds one candidate, so the login is
      // resolved to narrow the count — "someone-else" != "dev-loops-gate[bot]",
      // so the narrowed count is 0.
      { assertArgs: ["api", "user"], stdout: jsonLine({ login: "dev-loops-gate[bot]" }) },
      { stdout: jsonLine({ headRefOid: headSha }) },
      { stdout: jsonLine([[{ id: 11, body: cleanDraftGateBody, html_url: "https://example.test/comment/11", updated_at: "2026-05-31T20:00:00Z" }]]) },
      { stdout: "[]\n" }, // detectCheckpointEvidence's own PR-reviews read
      {
        assertArgContains: ["api", "--paginate", "--jq", 'event == "review_requested"'],
        stdout: "\n",
      },
    ]);

    const result = await detectPrGateCoordinationState(
      { repo: "owner/repo", pr: 10 },
      buildMockRuntime(env, { evaluateEarlySurface: PASS_EARLY_SURFACE }),
    );
    assert.equal(result.ok, true);
    assert.equal(result.draftGate.currentHeadClean, true);
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW);
    assert.ok(!result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW));

    // Same predicate detect-checkpoint-evidence.mjs's own narrowed count now
    // uses for this exact fixture shape (see the paired test there): both
    // detectors narrow the same raw thread node by the same login and agree
    // the foreign thread does not count.
    assert.equal(
      countUnresolvedGateAuthoredThreadsFromRawNodes([foreignThreadNode], "dev-loops-gate[bot]"),
      0,
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});


const PASS_EARLY_SURFACE = async () => ({
  adrTripwire: { outcome: "pass", satisfiedBy: null, triggers: [], reasons: [], remedies: [] },
  sizeBudget: { outcome: "pass", wholeLogicLoc: 1, thresholds: null, reasons: [] },
});

// ADR-TRIPWIRE-EARLY-SURFACE: one draft/non-draft PR fixture carrying clean draft_gate evidence.
async function runEarlySurfaceFixture({ isDraft, baseRefName, evaluateEarlySurface, linkedIssues = [], runtimeExtra = {}, headSha = "abc1234567", ci = null, load = detectPrGateCoordinationState, state = "OPEN", reviews = [], files = null }) {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pr-gate-early-surface-"));
  try {
    const cleanDraftGateBody = renderGateReviewCommentBody({ gate: "draft_gate", headSha, verdict: "clean", findingsSummary: "no blocking issues found", nextAction: "mark ready for review" });
    const env = await writeGhStub(tempDir, [
      {
        stdout: JSON.stringify({
          number: 10,
          state,
          isDraft,
          ...(baseRefName === undefined ? {} : { baseRefName }),
          headRefOid: headSha,
          mergeStateStatus: "CLEAN",
          body: "## Objective\n\nShip.\n\n## In scope\n\n- x\n\n## Explicit non-goals\n\n- y\n\n## Acceptance criteria\n\n- [ ] x\n\n## Definition of done\n\n- [ ] tests pass\n\n## Open questions/risks\n\n- none\n",
          closingIssuesReferences: linkedIssues.map(({ number }) => ({ number })),
          reviews,
          ...(files === null ? {} : { files: files.map((path) => ({ path })) }),
          statusCheckRollup: ci?.rollup ?? [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
        }) + "\n",
      },
      { stdout: "{\"users\":[]}\n" },
      { stdout: jsonLine({ data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } } }) },
      { stdout: jsonLine({ headRefOid: headSha }) },
      { stdout: jsonLine([[{ id: 11, body: cleanDraftGateBody, html_url: "https://example.test/comment/11", updated_at: "2026-05-31T20:00:00Z" }]]) },
      { stdout: "[]\n" },
      { stdout: "\n" },
      ...linkedIssues.map(({ body, fail }) => (fail ? { stdout: "", stderr: "issue view failed\n", exitCode: 1 } : { stdout: JSON.stringify({ body }) + "\n" })),
    ]);
    const runtime = buildMockRuntime(env, { evaluateEarlySurface, ...runtimeExtra });
    const base = runtime.runChild;
    if (ci) runtime.runChild = useGhBridge(async (cmd, args, ...rest) => scenarioStub(args, headSha, ci) ?? base(cmd, args, ...rest));
    return await load({ repo: "owner/repo", pr: 10 }, runtime);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

const UI_CHECKS = ["viewer-smoke", "deck-smoke", "article-smoke"];
const BLOCKED_BY_CI = ["report_blocked", "blocked_needs_user_decision"];
const CI_NOT_BLOCKING = ["run_pre_approval_gate", "pr_ready_no_feedback"];
const CI_PENDING = ["wait_for_ci", "waiting_for_ci"];
test("replaced-run rule: gate coordination reads ciStatus success and a passed UI e2e result beside a replaced run with a failed UI e2e check", async () => {
  const context = await runEarlySurfaceFixture({ isDraft: false, baseRefName: "main", evaluateEarlySurface: PASS_EARLY_SURFACE, ci: CI_SCENARIOS.replaced, load: loadPrGateCoordinationContext });
  assert.equal(context.snapshot.ciStatus, "success");
  assert.equal(deriveUiE2ePassed(context.prData, UI_CHECKS), true);
});

test("gate coordination head refresh keeps a check name that only the first rollup holds", async () => {
  // The counted rollup drops the passed check of the replaced run; its name stays PR-visible.
  const check = (name) => ({ name, status: "COMPLETED", conclusion: "SUCCESS" });
  const replacedOnly = { ...check("old-only"), detailsUrl: `https://github.com/owner/repo/actions/runs/${CANCELLED_RUN_ID}/job/1` };
  const checkRuns = { check_runs: [{ name: "ci", status: "completed", conclusion: "success" }, { name: "old-only", status: "completed", conclusion: "failure" }] };
  const context = await runEarlySurfaceFixture({
    isDraft: false, baseRefName: "main", evaluateEarlySurface: PASS_EARLY_SURFACE,
    ci: { rollup: [check("ci"), replacedOnly], runs: REPLACED_RUNS },
    reviews: [{ author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", commit: { oid: "0".repeat(40) }, submittedAt: "2026-05-30T20:00:00Z" }],
    load: async (options, runtime) => {
      const base = runtime.runChild;
      return loadPrGateCoordinationContext(options, { ...runtime, runChild: useGhBridge(async (cmd, args, ...rest) => (String(args.at(-1)).includes("/check-runs?") ? { code: 0, stdout: JSON.stringify([checkRuns]), stderr: "" } : base(cmd, args, ...rest))) });
    },
  });
  assert.equal(context.snapshot.ciStatus, "failure");
});

for (const state of ["MERGED", "CLOSED"]) {
  test(`replaced-run rule: gate coordination makes no further CI read for a ${state} PR`, async () => {
    const calls = [];
    await runEarlySurfaceFixture({ isDraft: false, baseRefName: "main", evaluateEarlySurface: PASS_EARLY_SURFACE, state, load: async (options, runtime) => {
      const base = runtime.runChild;
      return loadPrGateCoordinationContext(options, { ...runtime, runChild: useGhBridge(async (cmd, args, ...rest) => { calls.push(args.join(" ")); return base(cmd, args, ...rest); }) });
    } });
    assert.ok(calls.some((call) => call.startsWith("pr view")), "the recorder saw the reads");
    assert.deepEqual(calls.filter((call) => call.includes("/actions/runs") || call.endsWith("--json headRefOid,statusCheckRollup")), []);
  });
}

for (const [name, expected] of [["replaced", CI_NOT_BLOCKING], ["unfinished", CI_PENDING], ["failed", BLOCKED_BY_CI], ["unreadable", CI_PENDING], ["moved", CI_PENDING]]) {
  test(`replaced-run rule: gate coordination answers ${expected[0]} for the ${name} CI case`, async () => {
    const result = await runEarlySurfaceFixture({ isDraft: false, baseRefName: "main", evaluateEarlySurface: PASS_EARLY_SURFACE, ci: CI_SCENARIOS[name] });
    assert.deepEqual([result.nextAction, result.lifecycleState], expected);
  });
}

test("ADR-TRIPWIRE-EARLY-SURFACE: a draft PR with clean draft evidence and an ADR block stops with resolve_adr_tripwire", async () => {
  const result = await runEarlySurfaceFixture({
    isDraft: true,
    baseRefName: "main",
    evaluateEarlySurface: async () => ({
      adrTripwire: { outcome: "block", satisfiedBy: null, triggers: ["x"], reasons: ["r"], remedies: [] },
      sizeBudget: { outcome: "pass", wholeLogicLoc: 1, thresholds: null, reasons: [] },
    }),
  });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RESOLVE_ADR_TRIPWIRE);
  assert.ok(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW));
});

test("ADR-TRIPWIRE-EARLY-SURFACE: a size-budget escalate with clean draft evidence stays advisory", async () => {
  const result = await runEarlySurfaceFixture({
    isDraft: true,
    baseRefName: "main",
    evaluateEarlySurface: async () => ({
      adrTripwire: { outcome: "pass", satisfiedBy: null, triggers: [], reasons: [], remedies: [] },
      sizeBudget: { outcome: "escalate", wholeLogicLoc: 900, thresholds: null, reasons: [] },
    }),
  });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW);
  assert.equal(result.sizeBudget.outcome, "escalate");
});

test("ADR-TRIPWIRE-EARLY-SURFACE: the detector passes base ref, PR head SHA and PR body to the evaluator", async () => {
  let received;
  await runEarlySurfaceFixture({ isDraft: true, baseRefName: "main", evaluateEarlySurface: async (args) => { received = args; return PASS_EARLY_SURFACE(); } });
  assert.equal(received.baseRefName, "main");
  assert.equal(received.head, "abc1234567");
  assert.match(received.prBody, /## Objective\n\nShip\./u);
});

test("ADR-TRIPWIRE-EARLY-SURFACE: a caller with its own runChild and no evaluator gets the real check", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pr-gate-early-surface-repo-"));
  try {
    const { headSha } = await initSizeBudgetFixtureRepo(repoRoot);
    const result = await runEarlySurfaceFixture({ isDraft: true, baseRefName: "main", headSha, evaluateEarlySurface: undefined, runtimeExtra: { repoRoot } });
    assert.equal(result.adrTripwire.outcome, "pass");
    assert.notEqual(result.sizeBudget.outcome, "unknown");
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("ADR-TRIPWIRE-EARLY-SURFACE: a non-draft PR never evaluates the early surface", async () => {
  let calls = 0;
  const result = await runEarlySurfaceFixture({ isDraft: false, baseRefName: "main", evaluateEarlySurface: async () => { calls += 1; return PASS_EARLY_SURFACE(); } });
  assert.equal(calls, 0);
  assert.equal(result.adrTripwire, undefined);
});

test("ADR-TRIPWIRE-EARLY-SURFACE: a draft PR without baseRefName yields unknown and report_blocked", async () => {
  const result = await runEarlySurfaceFixture({ isDraft: true, evaluateEarlySurface: PASS_EARLY_SURFACE });
  assert.equal(result.adrTripwire.outcome, "unknown");
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
});
test("detect-pr-gate-coordination-state flags draft_gate_needed for non-draft PRs with no draft_gate evidence", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pr-gate-no-draft-evidence-"));

  try {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "266", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: jsonLine({
          number: 266,
          state: "OPEN",
          isDraft: false,
          headRefOid: "def56789abcdef",
          statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
          reviews: [],
        }),
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/266/requested_reviewers"],
        stdout: jsonLine({ users: [], teams: [] }),
      },
      {
        assertArgs: ["api", "graphql", "pr=266"],
        stdout: jsonLine({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }),
      },
      {
        assertArgs: ["pr", "view", "266", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: jsonLine({ headRefOid: "def56789abcdef" }),
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/266/comments?per_page=100"],
        stdout: jsonLine([[]]),
      },
      {
        assertArgContains: ["api", "--paginate", "--jq", 'event == "review_requested"'],
        stdout: "\n",
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "266"], { env });
    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.gateBoundary, "draft_gate_needed");
    assert.equal(parsed.nextAction, "reconcile_draft_gate");
    assert.equal(parsed.draftGateAlreadySatisfied, false);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// The core evaluator owns the missing-draft_gate-evidence rule directly; the
// detector applies no post-pass that rewrites it, so the detector's output
// for a no-draft-evidence state must equal a direct evaluatePrGateCoordination
// call fed the SAME production evaluator input — built via the same exported
// buildGateCoordinationEvaluatorInput wiring detectPrGateCoordinationState
// itself uses, not a hand-reconstructed guess.
test("detect-pr-gate-coordination-state output equals a direct evaluatePrGateCoordination call for the same evaluator input (draft_gate_needed)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pr-gate-parity-"));

  try {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "266", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: jsonLine({
          number: 266,
          state: "OPEN",
          isDraft: false,
          headRefOid: "def56789abcdef",
          statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
          reviews: [],
        }),
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/266/requested_reviewers"],
        stdout: jsonLine({ users: [], teams: [] }),
      },
      {
        assertArgs: ["api", "graphql", "pr=266"],
        stdout: jsonLine({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }),
      },
      {
        assertArgs: ["pr", "view", "266", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: jsonLine({ headRefOid: "def56789abcdef" }),
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/266/comments?per_page=100"],
        stdout: jsonLine([[]]),
      },
      {
        assertArgContains: ["api", "--paginate", "--jq", 'event == "review_requested"'],
        stdout: "\n",
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "266"], { env });
    assert.equal(result.code, 0);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.gateBoundary, "draft_gate_needed");

    const options = { repo: "owner/repo", pr: 266 };
    const runtime = buildMockRuntime(env, { repoRoot: capFixtureRepoRoot });
    const context = await loadPrGateCoordinationContext(options, runtime);
    const configLoadResult = await loadDevLoopConfig({ repoRoot: runtime.repoRoot });
    const config = configLoadResult.config ?? {};
    const draftGateConfig = resolveGateConfig(config, "draft");
    const preApprovalGateConfig = resolveGateConfig(config, "preApproval");
    const maxCopilotRounds = resolveRefinementConfig(config, "maxCopilotRounds");
    const postConvergenceSignificantChange = await detectPostConvergenceSignificantChange(
      {
        repo: context.repo,
        pr: context.pr,
        currentHeadSha: context.currentHeadSha,
        reviews: context.prData?.reviews,
        changedFiles: context.prData?.files,
        roundCapReached: false,
        regularCopilotRounds: (context.snapshot?.copilotReviewRoundCount ?? 0) > 0,
      },
      runtime,
    );
    const directResult = evaluatePrGateCoordination(buildGateCoordinationEvaluatorInput({
      context,
      maxCopilotRounds,
      draftGateConfig,
      preApprovalGateConfig,
      postConvergenceSignificantChange,
      designerReviewExempt: deriveUiDesignerReviewExempt({
        lightweight: false,
        spike: false,
        changedFiles: extractChangedFiles(context.prData),
        changedLines: countPrChangedLines(context.prData),
        config,
      }),
      designerReviewEvidence: null,
    }));

    assert.equal(directResult.gateBoundary, "draft_gate_needed");
    assert.equal(parsed.gateBoundary, directResult.gateBoundary);
    assert.equal(parsed.nextAction, directResult.nextAction);
    assert.deepEqual(parsed.allowedNextActions, directResult.allowedNextActions);
    assert.deepEqual(parsed.forbiddenActions, directResult.forbiddenActions);
    assert.equal(parsed.reason, directResult.reason);

    // Whole-result parity: every field the detector returns must match the
    // core evaluator's result, not just the five spot-checked above, so a
    // detector-only change to any other field (lifecycleState,
    // loopDisposition, draftGateAlreadySatisfied, gateEvidenceNote, ...)
    // fails this test too.
    // copilotReviewRoundCount is the sole detector-owned field: the detector
    // overwrites it after evaluatePrGateCoordination() returns, from its own
    // post-call snapshot read, so it is compared explicitly and then
    // normalized before the full-object diff.
    assert.equal(parsed.copilotReviewRoundCount, directResult.copilotReviewRoundCount);
    assert.equal(parsed.lifecycleState, directResult.lifecycleState);
    assert.equal(parsed.loopDisposition, directResult.loopDisposition);
    assert.equal(parsed.draftGateAlreadySatisfied, directResult.draftGateAlreadySatisfied);
    assert.ok("gateEvidenceNote" in parsed);
    assert.equal(parsed.gateEvidenceNote ?? null, directResult.gateEvidenceNote ?? null);
    // carriedConvergence, copilotBodyDisposition, and
    // copilotBodyDispositionRequired are detector-owned records (null here: no
    // prior-head review and no body finding).
    assert.equal(parsed.carriedConvergence, null);
    assert.equal(parsed.copilotBodyDisposition, null);
    assert.equal(parsed.copilotBodyDispositionRequired, null);
    const { carriedConvergence: _carried, copilotBodyDisposition: _bodyDisposition, copilotBodyDispositionRequired: _dispositionRequired, copilotBodyJudgeFinding: _judgeFinding, copilotBodyJudgeFile: _judgeFile, copilotBodyJudgeFileError: _judgeFileError, toolchain: _toolchain, ...evaluatorOwned } = parsed;
    assert.deepEqual({ ...evaluatorOwned, copilotReviewRoundCount: directResult.copilotReviewRoundCount }, directResult);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-pr-gate-coordination-state flags draft_gate_needed for converged non-draft PRs with no draft_gate evidence", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pr-gate-no-draft-evidence-converged-"));

  try {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "266", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: jsonLine({
          number: 266,
          state: "OPEN",
          isDraft: false,
          headRefOid: "def56789abcdef",
          statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
          reviews: [
            {
              author: { login: "copilot-pull-request-reviewer[bot]" },
              state: "COMMENTED",
              commit: { oid: "def56789abcdef" },
              submittedAt: "2026-05-31T20:00:00Z",
            },
          ],
        }),
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/266/requested_reviewers"],
        stdout: jsonLine({ users: [], teams: [] }),
      },
      {
        assertArgs: ["api", "graphql", "pr=266"],
        stdout: jsonLine({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }),
      },
      {
        assertArgs: ["pr", "view", "266", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: jsonLine({ headRefOid: "def56789abcdef" }),
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/266/comments?per_page=100"],
        stdout: jsonLine([[
          {
            id: 30,
            body: [
              "Gate review: pre_approval_gate",
              "Reviewed head SHA: def56789abcdef",
              "Verdict: findings_present",
              "Findings summary: lint warnings in 3 files",
              "Next action: fix findings and rerun gate",
            ].join("\n"),
            html_url: "https://example.test/comment/30",
            updated_at: "2026-05-31T20:00:00Z",
          },
        ]]),
      },
      {
        assertArgContains: ["api", "--paginate", "--jq", 'event == "review_requested"'],
        stdout: "\n",
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "266"], { env });
    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.lifecycleState, "ready_to_rerequest_review");
    assert.equal(parsed.gateBoundary, "draft_gate_needed");
    assert.equal(parsed.nextAction, "reconcile_draft_gate");
    assert.equal(parsed.draftGateAlreadySatisfied, false);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});


test("detect-pr-gate-coordination-state flags draft_gate_needed when Copilot round cap is exhausted without draft_gate", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pr-gate-round-cap-"));

  try {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "266", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: jsonLine({
          number: 266,
          state: "OPEN",
          isDraft: false,
          headRefOid: "def56789abcdef",
          statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
          reviews: [
            {
              author: { login: "copilot-pull-request-reviewer[bot]" },
              state: "COMMENTED",
              commit: { oid: "1111111111111111111111111111111111111111" },
              submittedAt: "2026-05-31T20:00:00Z",
            },
            {
              author: { login: "copilot-pull-request-reviewer[bot]" },
              state: "COMMENTED",
              commit: { oid: "2222222222222222222222222222222222222222" },
              submittedAt: "2026-05-31T20:05:00Z",
            },
            {
              author: { login: "copilot-pull-request-reviewer[bot]" },
              state: "COMMENTED",
              commit: { oid: "3333333333333333333333333333333333333333" },
              submittedAt: "2026-05-31T20:10:00Z",
            },
            {
              author: { login: "copilot-pull-request-reviewer[bot]" },
              state: "COMMENTED",
              commit: { oid: "4444444444444444444444444444444444444444" },
              submittedAt: "2026-05-31T20:15:00Z",
            },
            {
              author: { login: "copilot-pull-request-reviewer[bot]" },
              state: "COMMENTED",
              commit: { oid: "5555555555555555555555555555555555555555" },
              submittedAt: "2026-05-31T20:20:00Z",
            },
          ],
        }),
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/266/requested_reviewers"],
        stdout: jsonLine({ users: [], teams: [] }),
      },
      {
        assertArgs: ["api", "graphql", "pr=266"],
        stdout: jsonLine({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }),
      },
      {
        assertArgs: ["pr", "view", "266", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: jsonLine({ headRefOid: "def56789abcdef" }),
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/266/comments?per_page=100"],
        stdout: jsonLine([[
          {
            id: 31,
            body: [
              "Gate review: pre_approval_gate",
              "Reviewed head SHA: def56789abcdef",
              "Verdict: findings_present",
              "Findings summary: lint warnings in 3 files",
              "Next action: fix findings and rerun gate",
            ].join("\n"),
            html_url: "https://example.test/comment/31",
            updated_at: "2026-05-31T20:00:00Z",
          },
        ]]),
      },
      {
        assertArgContains: ["api", "--paginate", "--jq", 'event == "review_requested"'],
        stdout: "\n",
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "266"], { env });
    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    const parsed = JSON.parse(result.stdout);
    // #896: a post-cap clean head (rounds exhausted, zero unresolved threads,
    // green CI) is now correctly interpreted as round_cap_clean_fallback rather
    // than dead-ending at ready_to_rerequest_review. Because this PR still lacks
    // any clean draft_gate evidence, the #579 no-exemptions post-pass keeps the
    // gate boundary at draft_gate_needed (reconcile_draft_gate) — never a
    // rerequest dead-end at the round cap.
    assert.equal(parsed.lifecycleState, "round_cap_clean_fallback");
    assert.equal(parsed.gateBoundary, "draft_gate_needed");
    assert.equal(parsed.nextAction, "reconcile_draft_gate");
    assert.equal(parsed.gateEvidenceNote, null);
    assert.deepEqual(parsed.allowedNextActions, ["reconcile_draft_gate"]);
    assert.ok(parsed.forbiddenActions.includes("run_pre_approval_gate"));
    assert.ok(parsed.forbiddenActions.includes("await_final_human_approval"));
    assert.ok(parsed.forbiddenActions.includes("declare_merge_ready"));
    assert.match(parsed.reason, /no gate exemptions, #579/i);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-pr-gate-coordination-state routes a post-cap clean head to pre_approval (round_cap_clean_fallback, #896)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pr-gate-896-fallback-"));

  try {
    // Non-draft PR. Copilot reviewed 5 older heads (cap = built-in default 5).
    // Current head "def567" has NO Copilot review, zero unresolved threads, green
    // CI, and a clean draft_gate comment on the SAME current head (so no round
    // reset). The deadlock (#896) would have produced ready_to_rerequest_review +
    // a forbidden pre_approval; the fix routes to round_cap_clean_fallback and
    // permits run_pre_approval_gate.
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "266", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: jsonLine({
          number: 266,
          state: "OPEN",
          isDraft: false,
          headRefOid: "def56789abcdef",
          statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
          reviews: [
            { author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", commit: { oid: "1111111111111111111111111111111111111111" }, submittedAt: "2026-05-31T20:00:00Z" },
            { author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", commit: { oid: "2222222222222222222222222222222222222222" }, submittedAt: "2026-05-31T20:05:00Z" },
            { author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", commit: { oid: "3333333333333333333333333333333333333333" }, submittedAt: "2026-05-31T20:10:00Z" },
            { author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", commit: { oid: "4444444444444444444444444444444444444444" }, submittedAt: "2026-05-31T20:15:00Z" },
            { author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", commit: { oid: "5555555555555555555555555555555555555555" }, submittedAt: "2026-05-31T20:20:00Z" },
          ],
        }),
      },
      { assertArgs: ["api", "repos/owner/repo/pulls/266/requested_reviewers"], stdout: jsonLine({ users: [], teams: [] }) },
      { assertArgs: ["api", "graphql", "pr=266"], stdout: jsonLine({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }) },
      { assertArgs: ["pr", "view", "266", "--repo", "owner/repo", "--json", "headRefOid"], stdout: jsonLine({ headRefOid: "def56789abcdef" }) },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/266/comments?per_page=100"],
        stdout: jsonLine([[
          {
            id: 21,
            body: ["Gate review: draft_gate", "Reviewed head SHA: def56789abcdef", "Verdict: clean", "Findings summary: no issues found", "Next action: mark ready for review"].join("\n"),
            html_url: "https://example.test/comment/21",
            updated_at: "2026-05-31T19:00:00Z",
          },
        ]]),
      },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/266/reviews?per_page=100"], stdout: '[]\n' },
      {
        assertArgContains: ["api", "--paginate", "--jq", 'event == "review_requested"'],
        stdout: "\n",
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "266"], { env });
    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.lifecycleState, "round_cap_clean_fallback");
    // No contract-complete pre_approval marker exists for the post-cap head yet,
    // so the boundary normalizes to pre_approval_gate_needed — but the key point is
    // run_pre_approval_gate is PERMITTED (the #896 deadlock is gone), not a rerequest
    // the round cap forbids.
    assert.equal(parsed.gateBoundary, "pre_approval_gate_needed");
    assert.equal(parsed.nextAction, "run_pre_approval_gate");
    assert.ok(parsed.allowedNextActions.includes("run_pre_approval_gate"));
    assert.ok(!parsed.forbiddenActions.includes("run_pre_approval_gate"));
    // The cap forbids any further Copilot (re-)request — no rerequest dead-end.
    assert.ok(!parsed.allowedNextActions.includes("request_copilot_review"));
    assert.ok(!parsed.allowedNextActions.includes("rerequest_copilot_review"));
    // request-copilot-review and detect agree on the round count (5) and cap.
    assert.equal(parsed.copilotReviewRoundCount, 5);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// #1387: at the round cap, a significant post-convergence change must NOT
// force an impossible rerequest_copilot_review (the round cap makes a fresh
// Copilot cycle impossible — request-copilot-review.mjs suppresses it). It
// must instead allow run_pre_approval_gate, which reviews the post-cap head
// itself, matching detect-copilot-loop-state's own round_cap_clean_fallback
// guidance. Copilot WAS formally requested in this fixture's timeline (a
// prior round actually ran) so the separate #613 formal-request guard does
// not also fire, isolating the #1387 routing behavior under test.
const postCapComparePath = (head) => `repos/owner/repo/compare/555555555555555555555555555555555555555a...${head}`;
function postCapGhEntries(compare, { head = "def56789abcdef", latestReview = {}, requestedEvents = "copilot-pull-request-reviewer[bot]\n" } = {}) {
  return [
      {
        assertArgs: ["pr", "view", "266", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: jsonLine({
          number: 266,
          state: "OPEN",
          isDraft: false,
          headRefOid: head,
          // A consumer file: an internal-only PR needs no Copilot review at all.
          files: [{ path: "src/resolve-active-board-item.mjs" }],
          statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
          reviews: [
            { author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", commit: { oid: "1111111111111111111111111111111111111111" }, submittedAt: "2026-05-31T20:00:00Z" },
            { author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", commit: { oid: "2222222222222222222222222222222222222222" }, submittedAt: "2026-05-31T20:05:00Z" },
            { author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", commit: { oid: "3333333333333333333333333333333333333333" }, submittedAt: "2026-05-31T20:10:00Z" },
            { author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", commit: { oid: "4444444444444444444444444444444444444444" }, submittedAt: "2026-05-31T20:15:00Z" },
            { author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", commit: { oid: "555555555555555555555555555555555555555a" }, submittedAt: "2026-05-31T20:20:00Z", ...latestReview },
          ],
        }),
      },
      { assertArgs: ["api", "repos/owner/repo/pulls/266/requested_reviewers"], stdout: jsonLine({ users: [], teams: [] }) },
      { assertArgs: ["api", "graphql", "pr=266"], stdout: jsonLine({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }) },
      { assertArgs: ["pr", "view", "266", "--repo", "owner/repo", "--json", "headRefOid"], stdout: jsonLine({ headRefOid: head }) },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/266/comments?per_page=100"],
        stdout: jsonLine([[
          {
            id: 21,
            body: ["Gate review: draft_gate", `Reviewed head SHA: ${head}`, "Verdict: clean", "Findings summary: no issues found", "Next action: mark ready for review"].join("\n"),
            html_url: "https://example.test/comment/21",
            updated_at: "2026-05-31T19:00:00Z",
          },
        ]]),
      },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/266/reviews?per_page=100"], stdout: '[]\n' },
      { assertArgs: ["api", postCapComparePath(head)], ...compare },
      {
        // By default Copilot WAS formally requested (a prior round actually
        // ran), so the durable #613 signal does not also gate the scenario.
        assertArgContains: ["api", "--paginate", "--jq", 'event == "review_requested"'],
        stdout: requestedEvents,
      },
  ];
}

// A full-hex head and no review_requested event, so the answer of the compare
// call alone decides between a new Copilot request and pre_approval_gate.
for (const [name, compare, nextAction, unusable] of [
  ["a failed compare call at the round cap as an open change and names the next command", { exitCode: 1, stderr: "gh: HTTP 502\n" }, "request_copilot_review", true],
  ["a usable doc-only compare answer at the round cap as no open change", { stdout: jsonLine({ files: [{ filename: "docs/guide.md", changes: 670 }] }) }, "run_pre_approval_gate", false],
]) {
  test(`detect-pr-gate-coordination-state treats ${name}`, async () => {
    const head = "def456789def456789def456789def456789def4";
    const env = await writeGhStub(null, postCapGhEntries(compare, {
      head,
      latestReview: { body: "### 🟡 Changes recommended\n\nfix the off-by-one." },
      requestedEvents: "",
    }));

    const result = await runNode(["--repo", "owner/repo", "--pr", "266"], { env });
    assert.equal(result.code, 0);
    assert.equal(result.stderr, unusable ? `Unusable compare answer; the change is treated as open. Check \`gh api ${postCapComparePath(head)}\` and re-run the command. If the answer lists 300 or more files, a re-run at this head gives the same result; continue with the result of the command.\n` : "");
    assert.equal(JSON.parse(result.stdout).nextAction, nextAction);
  });
}

test("detect-pr-gate-coordination-state allows pre_approval_gate (not an impossible rerequest) when significant post-convergence changes land after cap convergence (#1387)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pr-gate-round-cap-significant-"));

  try {
    const env = await writeGhStub(tempDir, postCapGhEntries({ stdout: jsonLine({ files: [{ filename: "scripts/loop/resolve-active-board-item.mjs", changes: 670 }] }) }));

    const result = await runNode(["--repo", "owner/repo", "--pr", "266"], { env });
    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    const parsed = JSON.parse(result.stdout);
    // No contract-complete pre_approval marker exists for the post-cap head yet,
    // so the boundary normalizes to pre_approval_gate_needed (mirrors the #896
    // sibling test above) — the key point is run_pre_approval_gate is permitted.
    assert.equal(parsed.gateBoundary, "pre_approval_gate_needed");
    assert.equal(parsed.nextAction, "run_pre_approval_gate");
    assert.ok(parsed.allowedNextActions.includes("run_pre_approval_gate"));
    assert.ok(!parsed.forbiddenActions.includes("run_pre_approval_gate"));
    // The round cap forbids any further Copilot (re-)request — no dead-end.
    assert.ok(!parsed.allowedNextActions.includes("rerequest_copilot_review"));
    assert.ok(!parsed.allowedNextActions.includes("request_copilot_review"));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// A thread-clean current-head Copilot 🔵 "Needs a closer look" review at the
// round cap must ENTER pre_approval (the merge gate already treats 🔵 as
// conductor-overridable). The gate-ENTRY body-feedback term must not block on
// ANY current-head body finding (🟡 OR 🔵); it blocks only when
// evaluateCopilotConvergence fails. The current head carries the latest
// Copilot review, so no post-convergence compare fires (last-reviewed head
// === current head).
function pathAGhEntries({ reviewBody, threadNodes = [], atCap = true, bodyOnEarlierHead = false, cleanCurrentThenEarlierBody = false }) {
  const currentHead = "def56789abcdef".padEnd(40, "0");
  // At the round cap (default) two submitted rounds are present (cap = 2 in the
  // fixture .devloops); below the cap only the single current-head review exists.
  // bodyOnEarlierHead puts the latest (body-bearing) review on an earlier head.
  const reviews = cleanCurrentThenEarlierBody
    ? [
        { author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", commit: { oid: currentHead }, submittedAt: "2026-05-31T20:00:00Z" },
        { author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", commit: { oid: "1111111111111111111111111111111111111111" }, body: reviewBody, submittedAt: "2026-05-31T20:10:00Z" },
      ]
    : bodyOnEarlierHead
    ? [
        { author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", commit: { oid: "0000000000000000000000000000000000000001" }, submittedAt: "2026-05-31T20:00:00Z" },
        { author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", commit: { oid: "1111111111111111111111111111111111111111" }, body: reviewBody, submittedAt: "2026-05-31T20:10:00Z" },
      ]
    : atCap
    ? [
        { author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", commit: { oid: "1111111111111111111111111111111111111111" }, submittedAt: "2026-05-31T20:00:00Z" },
        { author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", commit: { oid: currentHead }, body: reviewBody, submittedAt: "2026-05-31T20:10:00Z" },
      ]
    : [
        { author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", commit: { oid: currentHead }, body: reviewBody, submittedAt: "2026-05-31T20:10:00Z" },
      ];
  return [
    {
      assertArgs: ["pr", "view", "266", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
      stdout: jsonLine({
        number: 266,
        state: "OPEN",
        isDraft: false,
        headRefOid: currentHead,
        statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
        reviews,
      }),
    },
    { assertArgs: ["api", "repos/owner/repo/pulls/266/requested_reviewers"], stdout: jsonLine({ users: [], teams: [] }) },
    { assertArgs: ["api", "graphql", "pr=266"], stdout: jsonLine({ data: { repository: { pullRequest: { reviewThreads: { nodes: threadNodes } } } } }) },
    { assertArgs: ["pr", "view", "266", "--repo", "owner/repo", "--json", "headRefOid"], stdout: jsonLine({ headRefOid: currentHead }) },
    {
      assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/266/comments?per_page=100"],
      stdout: jsonLine([[
        {
          id: 21,
          body: ["Gate review: draft_gate", `Reviewed head SHA: ${currentHead}`, "Verdict: clean", "Findings summary: no issues found", "Next action: mark ready for review"].join("\n"),
          html_url: "https://example.test/comment/21",
          updated_at: "2026-05-31T19:00:00Z",
        },
      ]]),
    },
    { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/266/reviews?per_page=100"], stdout: "[]\n" },
    { assertArgContains: ["api", "--paginate", "--jq", 'event == "review_requested"'], stdout: "copilot-pull-request-reviewer[bot]\n" },
  ];
}

test("detect-pr-gate-coordination-state ENTERS pre_approval for a thread-clean current-head 🔵 at the round cap (#2345)", async () => {
  const env = writeGhStub(null, pathAGhEntries({ reviewBody: "### 🔵 Needs a closer look\n\nA soft, conductor-overridable non-approval." }));
  const result = await runNode(["--repo", "owner/repo", "--pr", "266"], { env });
  assert.equal(result.code, 0);
  assert.equal(result.stderr, "");
  const parsed = JSON.parse(result.stdout);
  // Gate entry applies the shared convergence result without weakening the
  // loop's existing body-feedback signal.
  assert.equal(parsed.lifecycleState, "round_cap_clean_fallback");
  assert.equal(parsed.nextAction, "run_pre_approval_gate");
  assert.ok(parsed.allowedNextActions.includes("run_pre_approval_gate"));
  assert.ok(!parsed.forbiddenActions.includes("run_pre_approval_gate"));
});

test("copilotBodyDispositionRequired carries the filled ask question, and null for a tie (ADR 3300)", async () => {
  const load = async (ids) => {
    const [prView, ...rest] = pathAGhEntries({ reviewBody: "### 🟡 Changes recommended\n\nFix it.", atCap: false });
    const data = JSON.parse(prView.stdout);
    const [only] = data.reviews;
    data.reviews = ids.map((id) => ({ ...only, id }));
    const env = writeGhStub(null, [{ ...prView, stdout: jsonLine(data) }, ...rest]);
    const context = await loadPrGateCoordinationContext({ repo: "owner/repo", pr: 266 }, buildMockRuntime(env, { repoRoot: capFixtureRepoRoot }));
    return context.copilotBodyDispositionRequired;
  };
  const head = "def56789abcdef".padEnd(40, "0");
  assert.equal((await load(["PRR_one"])).question, `Approve Copilot body disposition for owner/repo PR #266 review PRR_one at head ${head}?`);
  const tied = await load(["PRR_one", "PRR_two"]);
  assert.equal(tied.reviewId, null);
  assert.equal(tied.question, null);
});

test("gate entry routes a current-head 🔵 body finding to the judge instead of the loop body-feedback signal (#2345, #2937)", async () => {
  const env = writeGhStub(null, pathAGhEntries({ reviewBody: "### 🔵 Needs a closer look\n\nA soft, conductor-overridable non-approval.", atCap: false }));
  const context = await loadPrGateCoordinationContext(
    { repo: "owner/repo", pr: 266 },
    buildMockRuntime(env, { repoRoot: capFixtureRepoRoot }),
  );
  assert.equal(context.snapshot.copilotBodyFeedbackUnresolved, false);
  assert.equal(context.copilotBodyConvergence.ok, true);
  assert.equal(context.copilotBodyJudgeFinding.angle, "copilot-body");
  assert.match(context.copilotBodyDispositionRequired.reason, /current-head Copilot review/);
});

test("detect-pr-gate-coordination-state ENTERS pre_approval for a thread-clean current-head 🔵 BELOW the round cap (round 1, non-terminal) (#2345)", async () => {
  // Round-count independence: a below-cap round-1 🔵 (single current-head
  // review, 0 unresolved threads, green CI) must permit pre_approval entry
  // WITHOUT depending on a terminal at-cap state. Recognition keys only off
  // convergence (thread-clean + evaluateCopilotConvergence ok), not round
  // bookkeeping, so the state stays the non-terminal ready_to_rerequest_review
  // rather than any round_cap_* terminal.
  const env = writeGhStub(null, pathAGhEntries({ reviewBody: "### 🔵 Needs a closer look\n\nA soft, conductor-overridable non-approval.\n\nFindings: None", atCap: false }));
  const result = await runNode(["--repo", "owner/repo", "--pr", "266"], { env });
  assert.equal(result.code, 0);
  assert.equal(result.stderr, "");
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.copilotReviewRoundCount, 1);
  // Non-terminal: recognition does not route through a round-cap terminal state.
  assert.notEqual(parsed.lifecycleState, "round_cap_clean_fallback");
  assert.notEqual(parsed.lifecycleState, "round_cap_reached");
  assert.equal(parsed.nextAction, "run_pre_approval_gate");
  assert.ok(parsed.allowedNextActions.includes("run_pre_approval_gate"));
  assert.ok(!parsed.forbiddenActions.includes("run_pre_approval_gate"));
});

test("detect-pr-gate-coordination-state ALLOWS pre_approval for a below-cap current-head 🟡 and routes it to the judge (#2937)", async () => {
  // GATE-EXEC-COPILOT-BODY-TO-JUDGE: no operator marker is required.
  const env = writeGhStub(null, pathAGhEntries({ reviewBody: "### 🟡 Changes recommended\n\nActionable feedback in the body.", atCap: false }));
  const result = await runNode(["--repo", "owner/repo", "--pr", "266"], { env });
  assert.equal(result.code, 0);
  assert.equal(result.stderr, "");
  const parsed = JSON.parse(result.stdout);
  assert.ok(parsed.allowedNextActions.includes("run_pre_approval_gate"));
  assert.ok(!parsed.forbiddenActions.includes("run_pre_approval_gate"));
  assert.match(parsed.copilotBodyDispositionRequired.reason, /current-head Copilot review/);
  assert.equal(parsed.copilotBodyJudgeFinding.angle, "copilot-body");
  assert.equal(parsed.copilotBodyJudgeFinding.findings[0].summary, "Actionable feedback in the body.");
  assert.equal(parsed.copilotBodyJudgeFinding.findings[0].severity, "medium");
  assert.match(parsed.copilotBodyJudgeFinding.findings[0].recommendation, /Actionable feedback in the body\./);
});

test("detect-pr-gate-coordination-state ALLOWS pre_approval for an at-cap current-head 🟡 and routes it to the judge (#2937)", async () => {
  const env = writeGhStub(null, pathAGhEntries({ reviewBody: "### 🟡 Changes recommended\n\nActionable feedback in the body." }));
  const result = await runNode(["--repo", "owner/repo", "--pr", "266"], { env });
  assert.equal(result.code, 0);
  const parsed = JSON.parse(result.stdout);
  assert.ok(parsed.allowedNextActions.includes("run_pre_approval_gate"));
  assert.ok(!parsed.forbiddenActions.includes("run_pre_approval_gate"));
  assert.notEqual(parsed.copilotBodyJudgeFinding, null);
});

test("detect-pr-gate-coordination-state ALLOWS pre_approval for an earlier-head 🟡 at the cap, alone or after a clean current-head review, when the judge file is written (#2937)", async () => {
  for (const shape of [{ bodyOnEarlierHead: true }, { cleanCurrentThenEarlierBody: true }]) {
    const env = writeGhStub(null, pathAGhEntries({ reviewBody: "### 🟡 Changes recommended\n\nActionable feedback in the body.", ...shape }));
    const result = await runNode(["--repo", "owner/repo", "--pr", "266"], { env });
    assert.equal(result.code, 0);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.copilotBodyJudgeFileError, null);
    assert.ok(parsed.allowedNextActions.includes("run_pre_approval_gate"));
  }
});

test("detect-pr-gate-coordination-state still BLOCKS pre_approval for a 🔵 with an unresolved thread (#2345 no regression)", async () => {
  const threadNodes = [
    {
      id: "thread-1",
      isResolved: false,
      comments: {
        nodes: [
          { id: "comment-1", databaseId: 1001, body: "This needs a fix", author: { login: "copilot-pull-request-reviewer", __typename: "Bot" } },
        ],
      },
    },
  ];
  const env = writeGhStub(null, pathAGhEntries({ reviewBody: "### 🔵 Needs a closer look\n\nSoft non-approval.", threadNodes }));
  const result = await runNode(["--repo", "owner/repo", "--pr", "266"], { env });
  assert.equal(result.code, 0);
  assert.equal(result.stderr, "");
  const parsed = JSON.parse(result.stdout);
  // Unresolved THREADS block independently of the body disposition.
  assert.notEqual(parsed.lifecycleState, "round_cap_clean_fallback");
  assert.ok(parsed.forbiddenActions.includes("run_pre_approval_gate"));
  assert.ok(!parsed.allowedNextActions.includes("run_pre_approval_gate"));
});

test("the production gate-entry and merge call sites agree on 🔵 and diverge on 🟡 until S3b (#2345 AC3)", async () => {
  const currentHeadSha = "def56789abcdef";
  for (const { body, disposition, allowed, gateAllowed } of [
    { body: "### 🔵 Needs a closer look", disposition: "needs_closer_look", allowed: true, gateAllowed: true },
    // Gate entry routes a 🟡 body to the judge (#2937); the merge path keeps the marker prerequisite.
    { body: "### 🟡 Changes recommended", disposition: "changes_recommended", allowed: false, gateAllowed: true },
  ]) {
    const env = writeGhStub(null, pathAGhEntries({ reviewBody: body, atCap: false }));
    const gateResult = await runNode(["--repo", "owner/repo", "--pr", "266"], { env });
    assert.equal(gateResult.code, 0);
    const gate = JSON.parse(gateResult.stdout);
    assert.equal(gate.allowedNextActions.includes("run_pre_approval_gate"), gateAllowed);

    const reviews = [{ author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", commit: { oid: currentHeadSha }, body, submittedAt: "2026-05-31T20:10:00Z" }];
    const merge = evaluateMergePreconditions({
      humanApprovedBy: "alice",
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      ciGreen: { green: true },
      title: "fix: align Copilot convergence",
      gateEvidence: { ok: true },
      sizeOutcome: "pass",
      touchesT1: false,
      unresolvedChangesRequestedCount: 0,
      currentHeadSha,
      reviews,
      standingAuthorized: true,
    });
    assert.equal(merge.ok, allowed, JSON.stringify(merge.failures));
    assert.equal(merge.copilotDisposition, disposition);
  }
});

test("detect-pr-gate-coordination-state auto-detects local-fix-without-reply (#464) when unresolved threads exist on older review commit", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pr-gate-464-"));

  try {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "269", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: jsonLine({
          number: 269,
          state: "OPEN",
          isDraft: false,
          headRefOid: "abababababababababababababababababababab",
          statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
          reviews: [
            {
              author: { login: "copilot-pull-request-reviewer[bot]" },
              state: "COMMENTED",
              commit: { oid: "cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd" },
              submittedAt: "2026-06-01T12:00:00Z",
            },
          ],
        }),
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/269/requested_reviewers"],
        stdout: jsonLine({ users: [], teams: [] }),
      },
      {
        assertArgs: ["api", "graphql", "pr=269"],
        stdout: jsonLine({
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  nodes: [
                    {
                      id: "thread-1",
                      isResolved: false,
                      comments: {
                        nodes: [
                          {
                            id: "comment-1",
                            databaseId: 1001,
                            body: "This needs a fix",
                            author: { login: "copilot-pull-request-reviewer", __typename: "Bot" },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          },
        }),
      },
      {
        assertArgs: ["pr", "view", "269", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: jsonLine({ headRefOid: "abababababababababababababababababababab" }),
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/269/comments?per_page=100"],
        stdout: jsonLine([
          [
            {
              id: 50,
              body: [
                "Gate review: draft_gate",
                "Reviewed head SHA: abababababababababababababababababababab",
                "Verdict: clean",
                "Findings summary: Initial draft gate.",
                "Next action: Mark ready for review.",
              ].join("\n"),
              html_url: "https://example.test/comment/50",
              updated_at: "2026-06-01T12:00:00Z",
            },
          ],
        ]),
      },
      {
        assertArgContains: ["api", "--paginate", "--jq", 'event == "review_requested"'],
        stdout: "\n",
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "269"], { env });

    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.lifecycleState, "already_fixed_needs_reply_resolve");
    assert.equal(parsed.nextAction, "reply_resolve_review_threads");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detectPrGateCoordinationState tolerates missing local git binary and falls back to GitHub-only facts", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pr-gate-missing-git-"));

  try {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "266", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: jsonLine({
          number: 266,
          state: "OPEN",
          isDraft: false,
          headRefOid: "fedcba987654",
          mergeStateStatus: "CLEAN",
          statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
          reviews: [],
        }),
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/266/requested_reviewers"],
        stdout: jsonLine({ users: [], teams: [] }),
      },
      {
        assertArgs: ["api", "graphql", "pr=266"],
        stdout: jsonLine({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }),
      },
      {
        assertArgs: ["pr", "view", "266", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: jsonLine({ headRefOid: "fedcba987654" }),
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/266/comments?per_page=100"],
        stdout: jsonLine([[]]),
      },
      {
        assertArgContains: ["api", "--paginate", "--jq", 'event == "review_requested"'],
        stdout: "\n",
      },
    ]);

    const result = await detectPrGateCoordinationState(
      { repo: "owner/repo", pr: 266 },
      buildMockRuntime(env, { gitCommand: "definitely-missing-git" }),
    );

    assert.equal(result.ok, true);
    assert.equal(result.mergeStateStatus, "CLEAN");
    assert.deepEqual(result.conflictFiles, []);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-pr-gate-coordination-state preserves non-conflict mergeStateStatus values in helper output", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pr-gate-merge-state-"));

  try {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "266", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: jsonLine({
          number: 266,
          state: "OPEN",
          isDraft: false,
          headRefOid: "fedcba987654",
          mergeStateStatus: "CLEAN",
          statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
          reviews: [],
        }),
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/266/requested_reviewers"],
        stdout: jsonLine({ users: [], teams: [] }),
      },
      {
        assertArgs: ["api", "graphql", "pr=266"],
        stdout: jsonLine({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }),
      },
      {
        assertArgs: ["pr", "view", "266", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: jsonLine({ headRefOid: "fedcba987654" }),
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/266/comments?per_page=100"],
        stdout: jsonLine([[
          {
            id: 21,
            body: [
              "Gate review: draft_gate",
              "Reviewed head SHA: fedcba9",
              "Verdict: clean",
              "Findings summary: no issues found",
              "Next action: request Copilot review",
            ].join("\n"),
            html_url: "https://example.test/comment/21",
            updated_at: "2026-05-31T20:00:00Z",
          },
        ]]),
      },
      {
        assertArgContains: ["api", "--paginate", "--jq", 'event == "review_requested"'],
        stdout: "\n",
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "266"], { env });
    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.gateBoundary, "post_draft_external_review");
    assert.equal(parsed.nextAction, "request_copilot_review");
    assert.equal(parsed.mergeStateStatus, "CLEAN");
    assert.deepEqual(parsed.conflictFiles, []);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-pr-gate-coordination-state surfaces conflict_resolution for conflicted PRs and reports conflict files", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pr-gate-conflict-"));

  try {
    const ghEnv = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "370", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: jsonLine({
          number: 370,
          state: "OPEN",
          isDraft: false,
          headRefOid: "deadbeef1234",
          mergeStateStatus: "DIRTY",
          statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
          reviews: [],
        }),
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/370/requested_reviewers"],
        stdout: jsonLine({ users: [], teams: [] }),
      },
      {
        assertArgs: ["api", "graphql", "pr=370"],
        stdout: jsonLine({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }),
      },
      {
        assertArgs: ["pr", "view", "370", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: jsonLine({ headRefOid: "deadbeef1234" }),
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/370/comments?per_page=100"],
        stdout: "[]\n",
      },
    ]);
    const gitEnv = await writeGitStub(tempDir, {
      assertArgs: ["-c", "core.quotepath=false", "status", "--porcelain=v1", "-z", "--untracked-files=no"],
      stdout: "UU config.test.mjs\0AA extension/README.md\0",
    });

    const result = await runNode(["--repo", "owner/repo", "--pr", "370"], {
      env: { ...ghEnv, ...gitEnv },
    });

    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.gateBoundary, "conflict_resolution");
    assert.equal(parsed.nextAction, "resolve_merge_conflicts");
    assert.equal(parsed.mergeStateStatus, "DIRTY");
    assert.deepEqual(parsed.conflictFiles, ["config.test.mjs", "extension/README.md"]);
    assert.deepEqual(parsed.allowedNextActions, ["resolve_merge_conflicts"]);
    assert(parsed.forbiddenActions.includes("run_pre_approval_gate"));
    assert(parsed.forbiddenActions.includes("await_final_human_approval"));
    assert(parsed.forbiddenActions.includes("declare_merge_ready"));
    assert.match(parsed.reason, /config\.test\.mjs/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});


test("pre-approval-gate-detector overrides to pre_approval_gate_needed when never entered", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pr-gate-never-"));

  try {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "268", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: jsonLine({
          number: 268,
          state: "OPEN",
          isDraft: false,
          headRefOid: "fedcba987654",
          statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
          reviews: [
            {
              author: { login: "copilot-pull-request-reviewer[bot]" },
              state: "COMMENTED",
              commit: { oid: "fedcba987654" },
              submittedAt: "2026-05-31T20:01:00Z",
            },
          ],
        }),
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/268/requested_reviewers"],
        stdout: jsonLine({ users: [], teams: [] }),
      },
      {
        assertArgs: ["api", "graphql", "pr=268"],
        stdout: jsonLine({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }),
      },
      {
        assertArgs: ["pr", "view", "268", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: jsonLine({ headRefOid: "fedcba987654" }),
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/268/comments?per_page=100"],
        // Clean draft_gate comment present; no pre_approval_gate comment
        stdout: jsonLine([
          [
            {
              id: 60,
              body: [
                "Gate review: draft_gate",
                "Reviewed head SHA: fedcba987654",
                "Verdict: clean",
                "Findings summary: Draft gate passed.",
                "Next action: Mark ready for review.",
              ].join("\n"),
              html_url: "https://example.test/comment/60",
              updated_at: "2026-05-31T20:00:00Z",
            },
          ],
        ]),
      },
      {
        assertArgContains: ["api", "--paginate", "--jq", 'event == "review_requested"'],
        stdout: "\n",
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "268"], { env });

    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.gateBoundary, "post_draft_external_review");
    assert.equal(parsed.nextAction, "request_copilot_review");
    assert.match(parsed.reason, /No formal Copilot review request found/i);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-pr-gate-coordination-state progresses past the removed retrospective gate without an approved checkpoint (#1077 advisory)", async () => {
  // The retrospective merge gate is gone (#1077, Reading B): a green PR with no
  // retrospective checkpoint reaches its normal post-draft review progression
  // (post_draft_external_review / request_copilot_review), never retrospective_gate_pending.
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pr-gate-retro-"));

  try {
    await writeFile(
      path.join(tempDir, ".devloops"),
      [
        "version: 1",
      ].join("\n"),
      "utf8",
    );

    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "271", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: jsonLine({
          number: 271,
          state: "OPEN",
          isDraft: false,
          headRefOid: "abc9876543210",
          mergeStateStatus: "CLEAN",
          statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
          reviews: [
            {
              author: { login: "copilot-pull-request-reviewer[bot]" },
              state: "COMMENTED",
              commit: { oid: "abc9876543210" },
              submittedAt: "2026-05-31T20:01:00Z",
            },
          ],
        }),
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/271/requested_reviewers"],
        stdout: jsonLine({ users: [], teams: [] }),
      },
      {
        assertArgs: ["api", "graphql", "pr=271"],
        stdout: jsonLine({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }),
      },
      {
        assertArgs: ["pr", "view", "271", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: jsonLine({ headRefOid: "abc9876543210" }),
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/271/comments?per_page=100"],
        stdout: jsonLine([[
          {
            id: 71,
            body: [
              "Gate review: draft_gate",
              "Reviewed head SHA: abc9876543210",
              "Verdict: clean",
              "Findings summary: draft gate clean.",
              "Next action: mark ready for review",
            ].join("\n"),
            html_url: "https://example.test/comment/71",
            updated_at: "2026-05-31T20:00:00Z",
          },
          {
            id: 72,
            body: [
              "Gate review: pre_approval_gate",
              "Reviewed head SHA: abc9876543210",
              "Verdict: clean",
              "Findings summary: pre-approval gate clean.",
              "Next action: await final human approval",
            ].join("\n"),
            html_url: "https://example.test/comment/72",
            updated_at: "2026-05-31T20:01:00Z",
          },
        ]]),
      },
      {
        assertArgContains: ["api", "--paginate", "--jq", 'event == "review_requested"'],
        stdout: "\n",
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "271"], { env, cwd: tempDir });

    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    const parsed = JSON.parse(result.stdout);
    // Advisory (#1077): the retrospective merge gate is gone, so a green PR with
    // no retrospective checkpoint reaches its normal post-draft review progression
    // (post_draft_external_review → request_copilot_review), NEVER blocked as
    // retrospective_gate_pending. Assert the exact progressed state, not just
    // "not blocked", so a regression to an unexpected non-blocked state is caught.
    assert.equal(parsed.lifecycleState, "ready_to_rerequest_review");
    assert.equal(parsed.gateBoundary, "post_draft_external_review");
    assert.equal(parsed.nextAction, "request_copilot_review");
    assert.notEqual(parsed.loopDisposition, "blocked");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-pr-gate-coordination-state fails closed when the PR head changes mid-read", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pr-gate-head-drift-"));

  try {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "266", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: jsonLine({
          number: 266,
          state: "OPEN",
          isDraft: false,
          headRefOid: "aaaaaaa1234567",
          statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
          reviews: [],
        }),
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/266/requested_reviewers"],
        stdout: jsonLine({ users: [], teams: [] }),
      },
      {
        assertArgs: ["api", "graphql", "pr=266"],
        stdout: jsonLine({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }),
      },
      {
        assertArgs: ["pr", "view", "266", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: jsonLine({ headRefOid: "bbbbbbb7654321" }),
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/266/comments?per_page=100"],
        stdout: "[]\n",
      },
      {
        assertArgContains: ["api", "--paginate", "--jq", 'event == "review_requested"'],
        stdout: "\n",
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "266"], { env });

    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    const payload = JSON.parse(result.stderr);
    assert.equal(payload.ok, false);
    assert.match(payload.error, /PR head changed while loading gate coordination facts/i);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-pr-gate-coordination-state surfaces linked-issue + refinement via gh pr view", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "gate-coord-test-"));
  try {
    const env = await writeGhStub(tmp, [
      // 1) PR facts (draft, with body + closingIssuesReferences)
      {
        stdout: JSON.stringify({
          number: 10,
          state: "OPEN",
          isDraft: true,
          headRefOid: "abc1234567",
          mergeStateStatus: "CLEAN",
          body: "Closes #527\n\nImplements the fix.\n",
          closingIssuesReferences: [{ number: 527 }],
          reviews: [],
          statusCheckRollup: { state: "SUCCESS" },
        }) + "\n",
      },
      // 2) requested reviewers
      { stdout: "{\"users\":[]}\n" },
      // 3) review threads (no comments)
      { stdout: jsonLine({ data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } } }) },
      // 4) detect-checkpoint-evidence: pr view head SHA
      { stdout: jsonLine({ headRefOid: "abc1234567" }) },
      // 5) detect-checkpoint-evidence: issue comments list
      { stdout: jsonLine([[]]) },
      // 6) issue view for #527 — body has no ACs/DoD
      {
        stdout: JSON.stringify({
          body: "## Problem\n\nProse only.\n\n## Root Cause\n\nBug.\n\n## Fix\n\nChange.\n",
        }) + "\n",
      },
      {
        assertArgContains: ["api", "--paginate", "--jq", 'event == "review_requested"'],
        stdout: "\n",
      },
    ]);

    const result = await detectPrGateCoordinationState(
      { repo: "owner/repo", pr: 10 },
      buildMockRuntime(env),
    );
    assert.equal(result.ok, true);
    assert.equal(result.gateBoundary, PR_CHECKPOINT.BLOCKED);
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
    assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW));
    assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE));
    assert.match(result.reason, /no refinement artifact/i);
    assert.match(result.reason, /#527/);
    assert.equal(result.refinementArtifact?.status, "missing");
    assert.equal(result.refinementArtifact?.linkedIssue, 527);
    assert.equal(result.refinementArtifact?.finding, "missing_refinement_artifact");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("detect-pr-gate-coordination-state leaves refinement=present when linked issue has ACs", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "gate-coord-test-"));
  try {
    const env = await writeGhStub(tmp, [
      {
        stdout: JSON.stringify({
          number: 10,
          state: "OPEN",
          isDraft: true,
          headRefOid: "abc1234567",
          mergeStateStatus: "CLEAN",
          body: "Closes #527\n",
          closingIssuesReferences: [{ number: 527 }],
          reviews: [],
          statusCheckRollup: { state: "SUCCESS" },
        }) + "\n",
      },
      { stdout: "{\"users\":[]}\n" },
      { stdout: jsonLine({ data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } } }) },
      { stdout: jsonLine({ headRefOid: "abc1234567" }) },
      { stdout: jsonLine([[]]) },
      { stdout: '[]\n' },
      {
        stdout: JSON.stringify({
          body: "## Acceptance criteria\n\n- [ ] First AC\n- [x] Second AC\n\n## AC / DoD matrix\n\n| Criterion outcome | Required completion evidence |\n|---|---|\n| the feature works end to end | a focused test proves the feature works |\n\n## Non-goals\n\n- None.\n",
        }) + "\n",
      },
      {
        assertArgContains: ["api", "--paginate", "--jq", 'event == "review_requested"'],
        stdout: "\n",
      },
    ]);

    const result = await detectPrGateCoordinationState(
      { repo: "owner/repo", pr: 10 },
      buildMockRuntime(env),
    );
    assert.equal(result.ok, true);
    assert.notEqual(result.gateBoundary, PR_CHECKPOINT.BLOCKED);
    assert.equal(result.gateBoundary, PR_CHECKPOINT.DRAFT_REVIEW);
    assert.equal(result.refinementArtifact?.status, "present");
    assert.deepEqual(result.refinementArtifact?.acItems, ["First AC", "Second AC"]);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

// ── issue-less / plan-file draft PRs reach RUN_DRAFT_GATE (three-origin model) ──

test("detect-pr-gate-coordination-state: issue-less lightweight draft PR (PR-body-as-spec) reaches RUN_DRAFT_GATE", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "gate-coord-test-"));
  try {
    const body = [
      "## Objective",
      "",
      "Ship the thing.",
      "",
      "## In scope",
      "",
      "- the thing",
      "",
      "## Explicit non-goals",
      "",
      "- not the other thing",
      "",
      "## Acceptance criteria",
      "",
      "- [ ] does the thing",
      "",
      "## Definition of done",
      "",
      "- [ ] tests pass",
      "",
      "## Open questions/risks",
      "",
      "- none",
      "",
    ].join("\n");
    const env = await writeGhStub(tmp, [
      {
        stdout: JSON.stringify({
          number: 10,
          state: "OPEN",
          isDraft: true,
          headRefOid: "abc1234567",
          mergeStateStatus: "CLEAN",
          body,
          closingIssuesReferences: [],
          reviews: [],
          statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
        }) + "\n",
      },
      { stdout: "{\"users\":[]}\n" },
      { stdout: jsonLine({ data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } } }) },
      { stdout: jsonLine({ headRefOid: "abc1234567" }) },
      { stdout: jsonLine([[]]) },
      { stdout: "[]\n" },
    ]);

    const result = await detectPrGateCoordinationState(
      { repo: "owner/repo", pr: 10 },
      buildMockRuntime(env),
    );
    assert.equal(result.ok, true);
    assert.equal(result.gateBoundary, PR_CHECKPOINT.DRAFT_REVIEW);
    assert(result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE));
    assert.equal(result.refinementArtifact?.status, "present");
    assert.equal(result.refinementArtifact?.specSource, "pr_body");
    assert.equal(result.refinementArtifact?.linkedIssue, null);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("detect-pr-gate-coordination-state: promoted plan-file draft PR reaches RUN_DRAFT_GATE", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "gate-coord-test-"));
  try {
    const body = buildPromotionPrBody({
      planDocPath: "docs/phases/phase-9.md",
      acceptanceCriteria: "- [ ] a",
      definitionOfDone: "- [ ] b",
    });
    const env = await writeGhStub(tmp, [
      {
        stdout: JSON.stringify({
          number: 10,
          state: "OPEN",
          isDraft: true,
          headRefOid: "abc1234567",
          mergeStateStatus: "CLEAN",
          body,
          closingIssuesReferences: [],
          reviews: [],
          statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
        }) + "\n",
      },
      { stdout: "{\"users\":[]}\n" },
      { stdout: jsonLine({ data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } } }) },
      { stdout: jsonLine({ headRefOid: "abc1234567" }) },
      { stdout: jsonLine([[]]) },
      { stdout: "[]\n" },
    ]);

    const result = await detectPrGateCoordinationState(
      { repo: "owner/repo", pr: 10 },
      buildMockRuntime(env),
    );
    assert.equal(result.ok, true);
    assert.equal(result.gateBoundary, PR_CHECKPOINT.DRAFT_REVIEW);
    assert(result.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE));
    assert.equal(result.refinementArtifact?.status, "present");
    assert.equal(result.refinementArtifact?.specSource, "plan_file");
    assert.equal(result.refinementArtifact?.planDocPath, "docs/phases/phase-9.md");
    assert.equal(result.refinementArtifact?.linkedIssue, null);
    assert.deepEqual(result.refinementArtifact?.acItems, ["a"]);
    assert.deepEqual(result.refinementArtifact?.dodItems, ["b"]);
    assert(result.refinementArtifact?.sections.includes("Acceptance criteria"));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("detect-pr-gate-coordination-state: spoofed plan-file marker (no AC/DoD) stays BLOCKED (fail closed)", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "gate-coord-test-"));
  try {
    // The marker sentence alone, with no AC/DoD checklist content — any body could
    // paste this to spoof the plan-file branch (root cause of the gate integrity gap).
    const body = `${buildPlanFilePromotionMarker("docs/phases/phase-9.md")}\n\nNo AC/DoD sections at all.\n`;
    const env = await writeGhStub(tmp, [
      {
        stdout: JSON.stringify({
          number: 10,
          state: "OPEN",
          isDraft: true,
          headRefOid: "abc1234567",
          mergeStateStatus: "CLEAN",
          body,
          closingIssuesReferences: [],
          reviews: [],
          statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
        }) + "\n",
      },
      { stdout: "{\"users\":[]}\n" },
      { stdout: jsonLine({ data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } } }) },
      { stdout: jsonLine({ headRefOid: "abc1234567" }) },
      { stdout: jsonLine([[]]) },
      { stdout: "[]\n" },
    ]);

    const result = await detectPrGateCoordinationState(
      { repo: "owner/repo", pr: 10 },
      buildMockRuntime(env),
    );
    assert.equal(result.ok, true);
    assert.equal(result.gateBoundary, PR_CHECKPOINT.BLOCKED);
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
    assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE));
    assert.equal(result.refinementArtifact?.status, "missing");
    assert.equal(result.refinementArtifact?.specSource, "plan_file");
    assert.equal(result.refinementArtifact?.finding, "missing_refinement_artifact");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("detect-pr-gate-coordination-state auto-releases the runner-coordination lock at terminal stop boundaries (#1632)", async () => {
  // A dev-loop run that reaches a gate-coordination terminal stop (approval
  // checkpoint / merge-ready / done / blocked) must release its runner-coordination
  // lock immediately so a fresh re-dispatch acquires the lock without a takeover.
  // The Copilot-loop terminal release in `loop handoff` (#1128) only covers
  // Copilot-loop terminal states; this covers the gate-coordination terminal stops
  // the handoff release misses (e.g. an internal-only / local-impl PR stopped at the
  // approval checkpoint without a terminal handoff).
  const tmp = await mkdtemp(path.join(os.tmpdir(), "gate-coord-runner-release-"));
  try {
    const body = `${buildPlanFilePromotionMarker("docs/phases/phase-9.md")}\n\nNo AC/DoD sections at all.\n`;
    const env = await writeGhStub(tmp, [
      {
        stdout: JSON.stringify({
          number: 10,
          state: "OPEN",
          isDraft: true,
          headRefOid: "abc1234567",
          mergeStateStatus: "CLEAN",
          body,
          closingIssuesReferences: [],
          reviews: [],
          statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
        }) + "\n",
      },
      { stdout: "{\"users\":[]}\n" },
      { stdout: jsonLine({ data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } } }) },
      { stdout: jsonLine({ headRefOid: "abc1234567" }) },
      { stdout: jsonLine([[]]) },
      { stdout: "[]\n" },
    ]);

    const releaseCalls = [];
    const releaseMock = async (args) => {
      releaseCalls.push(args);
      return { ok: true, status: "released" };
    };

    const result = await runCommand(
      { repo: "owner/repo", pr: 10 },
      buildMockRuntime(env, { releaseAsyncRunnerOwnershipImpl: releaseMock }),
    );

    assert.equal(result.ok, true);
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
    assert.equal(releaseCalls.length, 1, "runner lock released exactly once at the terminal stop");
    assert.equal(releaseCalls[0].repo, "owner/repo");
    assert.equal(releaseCalls[0].pr, 10);
    assert.equal(releaseCalls[0].env.DEVLOOPS_RUN_ID, "");
    assert.equal(result.runnerRelease, undefined, "a successful release is not surfaced");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("detect-pr-gate-coordination-state releases the lane's claim from the run-context file with no env var (issue 3224)", async () => {
  await withLaneRunContext(async ({ cwd, runId }) => {
    const body = `${buildPlanFilePromotionMarker("docs/phases/phase-9.md")}\n\nNo AC/DoD sections at all.\n`;
    const env = await writeGhStub(cwd, [
      {
        stdout: JSON.stringify({
          number: 10,
          state: "OPEN",
          isDraft: true,
          headRefOid: "abc1234567",
          mergeStateStatus: "CLEAN",
          body,
          closingIssuesReferences: [],
          reviews: [],
          statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
        }) + "\n",
      },
      { stdout: "{\"users\":[]}\n" },
      { stdout: jsonLine({ data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } } }) },
      { stdout: jsonLine({ headRefOid: "abc1234567" }) },
      { stdout: jsonLine([[]]) },
      { stdout: "[]\n" },
    ]);
    const target = { repo: "owner/repo", pr: 10 };
    await claimRunnerOwnership({ ...target, runId, cwd });
    const result = await runCommand(target, buildMockRuntime(env));
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
    assert.equal(result.runnerRelease, undefined, "the lane's claim was released, not skipped");
    const { state } = await loadRunnerCoordinationState({ ...target, cwd });
    assert.equal(state.activeRun, null);
  });
});

test("detect-pr-gate-coordination-state carries the skipped release at a terminal stop (#2884)", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "gate-coord-runner-release-skipped-"));
  try {
    const body = `${buildPlanFilePromotionMarker("docs/phases/phase-9.md")}\n\nNo AC/DoD sections at all.\n`;
    const env = await writeGhStub(tmp, [
      {
        stdout: JSON.stringify({
          number: 10,
          state: "OPEN",
          isDraft: true,
          headRefOid: "abc1234567",
          mergeStateStatus: "CLEAN",
          body,
          closingIssuesReferences: [],
          reviews: [],
          statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
        }) + "\n",
      },
      { stdout: "{\"users\":[]}\n" },
      { stdout: jsonLine({ data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } } }) },
      { stdout: jsonLine({ headRefOid: "abc1234567" }) },
      { stdout: jsonLine([[]]) },
      { stdout: "[]\n" },
    ]);
    const skipped = { ok: true, status: "skipped_no_async_run_id", remedy: "run handoff" };

    const result = await runCommand(
      { repo: "owner/repo", pr: 10 },
      buildMockRuntime(env, { releaseAsyncRunnerOwnershipImpl: async () => skipped }),
    );

    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
    assert.deepEqual(result.runnerRelease, skipped);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("detect-pr-gate-coordination-state does NOT release the runner-coordination lock at non-terminal boundaries (#1632)", async () => {
  // A non-terminal gate boundary (e.g. draft gate needed) must keep the lock held —
  // the run is still active and mid-gate.
  const tmp = await mkdtemp(path.join(os.tmpdir(), "gate-coord-runner-no-release-"));
  try {
    // A clean plan-file promotion body routes to the draft-gate boundary (non-terminal).
    const cleanBody =
      `${buildPlanFilePromotionMarker("docs/phases/phase-9.md")}\n\n` +
      "## Acceptance criteria\n- [ ] a\n\n## Definition of done\n- [ ] b\n";
    const cleanEnv = await writeGhStub(tmp, [
      {
        stdout: JSON.stringify({
          number: 11,
          state: "OPEN",
          isDraft: true,
          headRefOid: "abc1234567",
          mergeStateStatus: "CLEAN",
          body: cleanBody,
          closingIssuesReferences: [],
          reviews: [],
          statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
        }) + "\n",
      },
      { stdout: "{\"users\":[]}\n" },
      { stdout: jsonLine({ data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } } }) },
      { stdout: jsonLine({ headRefOid: "abc1234567" }) },
      { stdout: jsonLine([[]]) },
      { stdout: "[]\n" },
    ]);

    const releaseCalls = [];
    const releaseMock = async (args) => {
      releaseCalls.push(args);
      return { ok: true, status: "released" };
    };

    const result = await runCommand(
      { repo: "owner/repo", pr: 11 },
      buildMockRuntime(cleanEnv, { releaseAsyncRunnerOwnershipImpl: releaseMock }),
    );

    assert.equal(result.ok, true);
    assert.equal(result.gateBoundary, PR_CHECKPOINT.DRAFT_REVIEW);
    assert.equal(
      [PR_CHECKPOINT_ACTION.AWAIT_FINAL_HUMAN_APPROVAL, PR_CHECKPOINT_ACTION.DECLARE_MERGE_READY, PR_CHECKPOINT_ACTION.REPORT_DONE, PR_CHECKPOINT_ACTION.REPORT_BLOCKED].includes(result.nextAction),
      false,
      "non-terminal boundary must not be a terminal stop action",
    );
    assert.equal(releaseCalls.length, 0, "runner lock NOT released at a non-terminal boundary");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("a forecast line without files= still feeds forecastWlocs, and growth past it still fires growth_past_forecast", () => {
  const body = "## Size forecast\n\n- forecast: slice=A wloc=100";
  const [forecastWloc] = forecastWlocs(body);
  assert.equal(forecastWloc, 100);
  assert.deepEqual(decideCapRound({ round: 1, cap: 3, wholeLogicLoc: 201, forecastWloc }), { action: "operator", reason: "growth_past_forecast", numbers: { wholeLogicLoc: 201, forecastWloc: 100 } });
  assert.equal(decideCapRound({ round: 1, cap: 3, wholeLogicLoc: 200, forecastWloc }).action, "full_round");
  assert.equal(decideCapRound({ round: 1, cap: 3, wholeLogicLoc: 5000, forecastWloc: null }).action, "full_round");
});

test("TERMINAL_RUNNER_RELEASE_ACTIONS covers exactly the five run-completion/stop actions (#1632)", () => {
  // All five gate-coordination terminal stop actions trigger the release; no
  // mid-gate / non-terminal action does. Proves the Set membership that the
  // integration test (REPORT_BLOCKED) exercises for one action holds for all five.
  // Cardinality is asserted so a future accidental 6th member is caught here
  // rather than silently releasing at a non-terminal mid-gate boundary.
  assert.equal(TERMINAL_RUNNER_RELEASE_ACTIONS.size, 5);
  assert.equal(TERMINAL_RUNNER_RELEASE_ACTIONS.has(PR_CHECKPOINT_ACTION.RESOLVE_ADR_TRIPWIRE), true);
  assert.equal("RESOLVE_SIZE_BUDGET" in PR_CHECKPOINT_ACTION, false);
  assert.equal(TERMINAL_RUNNER_RELEASE_ACTIONS.has(PR_CHECKPOINT_ACTION.AWAIT_FINAL_HUMAN_APPROVAL), true);
  assert.equal(TERMINAL_RUNNER_RELEASE_ACTIONS.has(PR_CHECKPOINT_ACTION.DECLARE_MERGE_READY), true);
  assert.equal(TERMINAL_RUNNER_RELEASE_ACTIONS.has(PR_CHECKPOINT_ACTION.REPORT_DONE), true);
  assert.equal(TERMINAL_RUNNER_RELEASE_ACTIONS.has(PR_CHECKPOINT_ACTION.REPORT_BLOCKED), true);
  // Mid-gate / non-terminal actions must NOT release.
  for (const action of [
    PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE,
    PR_CHECKPOINT_ACTION.RECONCILE_DRAFT_GATE,
    PR_CHECKPOINT_ACTION.REQUEST_COPILOT_REVIEW,
    PR_CHECKPOINT_ACTION.WAIT_FOR_COPILOT_REVIEW,
    PR_CHECKPOINT_ACTION.WAIT_FOR_CI,
    PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE,
    PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW,
    PR_CHECKPOINT_ACTION.RESOLVE_MERGE_CONFLICTS,
  ]) {
    assert.equal(TERMINAL_RUNNER_RELEASE_ACTIONS.has(action), false, `${action} must not release`);
  }
});

test("detect-pr-gate-coordination-state is non-fatal when the runner release throws (#1632)", async () => {
  // A release failure (e.g. a corrupt coordination file, or a thrown release)
  // must never block gate-coordination detection — the try/catch swallows it.
  const tmp = await mkdtemp(path.join(os.tmpdir(), "gate-coord-runner-throw-"));
  try {
    const body = `${buildPlanFilePromotionMarker("docs/phases/phase-9.md")}\n\nNo AC/DoD sections at all.\n`;
    const env = await writeGhStub(tmp, [
      {
        stdout: JSON.stringify({
          number: 12,
          state: "OPEN",
          isDraft: true,
          headRefOid: "abc1234567",
          mergeStateStatus: "CLEAN",
          body,
          closingIssuesReferences: [],
          reviews: [],
          statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
        }) + "\n",
      },
      { stdout: "{\"users\":[]}\n" },
      { stdout: jsonLine({ data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } } }) },
      { stdout: jsonLine({ headRefOid: "abc1234567" }) },
      { stdout: jsonLine([[]]) },
      { stdout: "[]\n" },
    ]);

    const throwingRelease = async () => {
      throw new Error("simulated release failure (corrupt coordination file)");
    };

    const result = await runCommand(
      { repo: "owner/repo", pr: 12 },
      buildMockRuntime(env, { releaseAsyncRunnerOwnershipImpl: throwingRelease }),
    );

    // The detector still returns its result despite the release throwing.
    assert.equal(result.ok, true);
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("loadRefinementArtifact: plan-file marker + bare linked-refinement-doc mention (no checklists) stays missing (fail closed)", async () => {
  // A crafted body pairs the plan-file promotion marker with a plain
  // `tmp/refinement/x.md` mention and zero AC/DoD checklist items. That mention
  // alone flips detectIssueRefinementArtifact().hasACs to true (the OR is
  // correct for a linked ISSUE body), but the plan-file branch here must not
  // trust it in place of real checklist content the marker sentence promises.
  const body =
    `${buildPlanFilePromotionMarker("docs/phases/phase-9.md")}\n\n` +
    "See tmp/refinement/spoof.md for details.\n";
  const result = await loadRefinementArtifact({
    repo: "owner/repo",
    prData: { number: 13, closingIssuesReferences: [], body },
    prDraft: true,
    prClosed: false,
    prMerged: false,
  });
  assert.equal(result.status, "missing");
  assert.equal(result.specSource, "plan_file");
  assert.equal(result.finding, "missing_refinement_artifact");
});

test("loadRefinementArtifact: plan-file promotion body carrying a cross-repo closing reference stays missing (fail closed)", async () => {
  // Plan-file promotion is issue-less by design (buildPromotionPrBody neutralizes
  // closing keywords); a body that pairs the marker + real AC/DoD content with a
  // GitHub closing reference — including the cross-repo `owner/repo#N` form
  // validatePrBodySpec also accepts — must still fail closed instead of being
  // treated as a valid plan-file promotion that could auto-close someone else's issue.
  const body =
    `${buildPlanFilePromotionMarker("docs/phases/phase-9.md")}\n\n` +
    "Closes owner/repo#123\n\n" +
    "## Acceptance criteria\n- [ ] a\n\n## Definition of done\n- [ ] b\n";
  const result = await loadRefinementArtifact({
    repo: "owner/repo",
    prData: { number: 14, closingIssuesReferences: [], body },
    prDraft: true,
    prClosed: false,
    prMerged: false,
  });
  assert.equal(result.status, "missing");
  assert.equal(result.specSource, "plan_file");
  assert.equal(result.finding, "missing_refinement_artifact");
  assert.match(result.reason, /closing reference/i);
  assert.match(result.reason, /#123/);
});

test("loadRefinementArtifact: issue-less pr_body branch rejects a cross-repo closing reference too (regression, validatePrBodySpec unexpected_closing_issue_reference)", async () => {
  // No plan-file marker, so this exercises the pr_body branch's validatePrBodySpec({
  // issueLess: true }) call directly with the cross-repo owner/repo#N form the core
  // validator explicitly supports (packages/core/test/pr-body-spec-lightweight.test.mjs).
  const body = `Closes owner/repo#456

## Objective
Ship the lightweight path because reasons.

## In scope
- the lightweight modifier

## Explicit non-goals
- rewriting the phase-doc path

## Acceptance criteria
- [ ] The PR body is the spec-of-record

## Definition of done
- [ ] npm run verify is green

## Open questions / risks
- none
`;
  const result = await loadRefinementArtifact({
    repo: "owner/repo",
    prData: { number: 15, closingIssuesReferences: [], body },
    prDraft: true,
    prClosed: false,
    prMerged: false,
  });
  assert.equal(result.status, "missing");
  assert.equal(result.specSource, "pr_body");
  assert.equal(result.finding, "missing_refinement_artifact");
  assert.match(result.reason, /unexpected_closing_issue_reference/);
});

// Each body is an issue-less draft PR without a usable spec: the detector stays blocked (fail closed).
// The reason names the missing artifacts, never the handoff's Copilot-only draft stop, and a
// cross-repo Closes reference resolves no same-repo issue.
test("detect-pr-gate-coordination-state blocks an issue-less draft PR without a usable spec and names why", async () => {
  for (const [body, matches, excludes] of [
    ["Some notes about the change, no structured sections at all.", [/validate-pr-body-spec/, /missing_acceptance_criteria/], /linked issue/i],
    ["Draft work in progress.", [/closes no resolvable same-repo issue/, /no promoted plan doc/], /closes no issue\b/],
    ["Draft work in progress.\n\nCloses other/repo#5", [/closes no resolvable same-repo issue/], /closes no issue\b/],
  ]) {
    const env = writeGhStub(null, [
      {
        stdout: jsonLine({
          number: 10,
          state: "OPEN",
          isDraft: true,
          headRefOid: "abc1234567",
          mergeStateStatus: "CLEAN",
          body,
          closingIssuesReferences: [],
          reviews: [],
          statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
        }),
      },
      { stdout: "{\"users\":[]}\n" },
      { stdout: jsonLine({ data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } } }) },
      { stdout: jsonLine({ headRefOid: "abc1234567" }) },
      { stdout: jsonLine([[]]) },
      { stdout: "[]\n" },
    ]);

    const result = await detectPrGateCoordinationState({ repo: "owner/repo", pr: 10 }, buildMockRuntime(env));
    assert.equal(result.ok, true, body);
    assert.equal(result.gateBoundary, PR_CHECKPOINT.BLOCKED, body);
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, body);
    assert(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE), body);
    assert.equal(result.refinementArtifact?.status, "missing", body);
    assert.equal(result.refinementArtifact?.finding, "missing_refinement_artifact", body);
    for (const pattern of matches) assert.match(result.refinementArtifact?.reason, pattern, body);
    assert.doesNotMatch(result.refinementArtifact?.reason, excludes, body);
    assert.match(result.reason, matches[0], body);
    assert.doesNotMatch(result.reason, /pr_draft|draft_requires_ready_state_reentry/, body);
  }
});

test("loadRefinementArtifact: non-draft issue-less PR stays unknown (refinement is a draft-gate boundary)", async () => {
  const result = await loadRefinementArtifact({
    repo: "owner/repo",
    prData: { number: 11, closingIssuesReferences: [], body: "Just a description, no ACs, no issue link." },
    prDraft: false,
    prClosed: false,
    prMerged: false,
  });
  assert.equal(result.status, "unknown");
  assert.equal(result.linkedIssue, null);
});

test("loadRefinementArtifact: #1877 allFailed arm still surfaces prBodyUncheckedAcItems/prBodyUncheckedDodItems (PR body is local, not hostage to issue-fetch health)", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "gate-coord-test-"));
  try {
    // Linked-issue body fetch FAILS (non-zero gh exit), but the PR body — the
    // #1877 block's only input — is in hand and carries an unchecked AC box.
    const { env } = await writeGhStubHelper(tmp, [
      { exitCode: 1, stdout: "", stderr: "gh: issue view failed (simulated transient failure)\n" },
    ]);
    const result = await loadRefinementArtifact(
      {
        repo: "owner/repo",
        prData: {
          number: 12,
          closingIssuesReferences: [{ number: 900 }],
          body: "Closes #900\n\n## Acceptance criteria\n\n- [ ] open AC\n\n## Definition of done\n\n- [x] done item\n",
        },
        prDraft: false,
        prClosed: false,
        prMerged: false,
      },
      { env },
    );
    // allFailed arm: status stays unknown, but the #1877 fields must be
    // populated from the PR body so the deterministic pre-approval block
    // stays armed (no fail-open on a transient issue-fetch failure).
    assert.equal(result.status, "unknown");
    assert.match(result.reason, /Failed to fetch issue bodies/);
    assert.deepEqual(result.prBodyUncheckedAcItems, ["open AC"]);
    assert.deepEqual(result.prBodyUncheckedDodItems, []);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("loadRefinementArtifact: #1951 matrix-miss linked issue (checklist-only body) surfaces the detector's finding, not the generic artifact miss — the draft gate is the backstop for the enqueue gate's matrix floor", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "gate-coord-test-"));
  try {
    // AC + DoD checklists + Non-goals present, mapping MATRIX absent: a #1951
    // matrix miss (missing_ac_dod_matrix), not a bare no-artifact miss. The
    // mixed branch must thread the detector's finding through so the draft
    // gate — the unconditional backstop for the enqueue gate's matrix floor
    // (QUEUE-ENQUEUE-REFINEMENT-GATE) — surfaces the same taxonomy.
    const checklistOnlyIssueBody = [
      "## Problem", "", "Fix the thing.", "",
      "## Acceptance criteria", "", "- [ ] AC1", "",
      "## Definition of done", "", "- [ ] DoD1", "",
      "## Non-goals", "", "- none", "",
    ].join("\n");
    const { env } = await writeGhStubHelper(tmp, [
      { stdout: JSON.stringify({ body: checklistOnlyIssueBody }) + "\n" },
    ]);
    const result = await loadRefinementArtifact(
      {
        repo: "owner/repo",
        prData: { number: 12, closingIssuesReferences: [{ number: 900 }], body: "Closes #900\n" },
        prDraft: true,
        prClosed: false,
        prMerged: false,
      },
      { env },
    );
    assert.equal(result.status, "missing");
    assert.equal(result.linkedIssue, 900);
    assert.equal(result.specSource, "linked_issue");
    assert.equal(result.finding, "missing_ac_dod_matrix");
    assert.match(result.reason, /mapping matrix/);
    assert.equal(result._onlyEnforcedWhenDraft, true);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

// Issue 3464 AC5: loadRefinementArtifact returns the largest forecast wloc of the first present linked issue body, for a draft and a ready PR.
test("loadRefinementArtifact: forecastWloc is the largest wloc of the first present linked issue body", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "dev-loops-forecast-wloc-"));
  try {
    const body = "## Acceptance criteria\n\n- [ ] Round count resets on new head\n\n## AC / DoD matrix\n\n| Criterion outcome | Required completion evidence |\n|---|---|\n| the round count resets on a new head | a focused test proves the reset on a new head |\n\n## Non-goals\n\n- None.\n\n## Size forecast\n\n- forecast: slice=1 wloc=120 files=a.mjs\n- forecast: slice=2 wloc=380 files=b.mjs\n";
    for (const prDraft of [true, false]) {
      const { env } = await writeGhStubHelper(tmp, [{ stdout: JSON.stringify({ body }) + "\n" }]);
      const result = await loadRefinementArtifact({ repo: "owner/repo", prData: { number: 12, closingIssuesReferences: [{ number: 900 }], body: "Closes #900\n" }, prDraft, prClosed: false, prMerged: false }, { env });
      assert.equal(result.forecastWloc, 380, `prDraft ${prDraft}`);
    }
    const { env } = await writeGhStubHelper(tmp, [{ stdout: JSON.stringify({ body: body.split("## Size forecast")[0] }) + "\n" }]);
    const none = await loadRefinementArtifact({ repo: "owner/repo", prData: { number: 12, closingIssuesReferences: [{ number: 900 }], body: "Closes #900\n" }, prDraft: true, prClosed: false, prMerged: false }, { env });
    assert.equal(none.forecastWloc, null, "no forecast line gives null");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("loadRefinementArtifact: #1951 malformed-matrix linked issue surfaces malformed_ac_dod_matrix", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "gate-coord-test-"));
  try {
    const malformedMatrixIssueBody = [
      "## AC / DoD matrix", "",
      "| AC | DoD |", "|---|---|", "| AC1 | D1 |", "",
      "## Non-goals", "", "- none", "",
    ].join("\n");
    const { env } = await writeGhStubHelper(tmp, [
      { stdout: JSON.stringify({ body: malformedMatrixIssueBody }) + "\n" },
    ]);
    const result = await loadRefinementArtifact(
      {
        repo: "owner/repo",
        prData: { number: 12, closingIssuesReferences: [{ number: 900 }], body: "Closes #900\n" },
        prDraft: true,
        prClosed: false,
        prMerged: false,
      },
      { env },
    );
    assert.equal(result.status, "missing");
    assert.equal(result.finding, "malformed_ac_dod_matrix");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("loadRefinementArtifact: tracker-backed draft PR with closingIssuesReferences keeps linked-issue behavior (regression)", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "gate-coord-test-"));
  try {
    const { env } = await writeGhStubHelper(tmp, [
      { stdout: JSON.stringify({ body: "## Problem\n\nProse only, no ACs/DoD.\n" }) + "\n" },
    ]);
    const result = await loadRefinementArtifact(
      {
        repo: "owner/repo",
        prData: { number: 12, closingIssuesReferences: [{ number: 900 }], body: "Closes #900\n" },
        prDraft: true,
        prClosed: false,
        prMerged: false,
      },
      { env },
    );
    assert.equal(result.status, "missing");
    assert.equal(result.linkedIssue, 900);
    assert.equal(result.specSource, "linked_issue");
    assert.equal(result.finding, "missing_refinement_artifact");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("loadRefinementArtifact: ARTIFACT-LIGHTWEIGHT-BODY-INVARIANTS — a tracker-backed (expectedIssue) draft PR dropping its Closes #N surfaces missing_refinement_artifact instead of validating clean", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "gate-coord-test-"));
  try {
    const result = await loadRefinementArtifact(
      {
        repo: "owner/repo",
        prData: {
          number: 12,
          closingIssuesReferences: [],
          body: "## Probe\n\nProse only.\n\n## Acceptance criteria\n\n- [ ] the AC\n\n## Definition of done\n\n- [ ] the DoD\n\n## Non-goals\n\n- None.\n",
        },
        prDraft: true,
        prClosed: false,
        prMerged: false,
        expectedIssue: 900,
      },
    );
    // Even though the body carries AC/DoD, a tracker-backed PR that dropped its
    // closing reference must fail closed (missing_closing_issue_reference), not
    // be reclassified as an issue-less lightweight body and validate clean.
    assert.equal(result.status, "missing");
    assert.equal(result.linkedIssues.length, 0);
    assert.equal(result.finding, "missing_refinement_artifact");
    assert.match(result.reason, /missing_closing_issue_reference/);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

// ── draft gate round-count reset (#560) ──────────────────────────────────

test("detect-pr-gate-coordination-state resets Copilot round count when draft_gate re-passed on different head", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pr-gate-round-reset-"));

  try {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "266", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: jsonLine({
          number: 266,
          state: "OPEN",
          isDraft: true,
          headRefOid: "def56789abcdef",
          body: "Closes #527\n\nResets round count.",
          closingIssuesReferences: [{ number: 527 }],
          statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
          reviews: [
            { author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", commit: { oid: "aaa1111111111111111111111111111111111111111" }, submittedAt: "2026-05-30T10:00:00Z" },
            { author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", commit: { oid: "bbb2222222222222222222222222222222222222222" }, submittedAt: "2026-05-30T11:00:00Z" },
            { author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", commit: { oid: "ccc3333333333333333333333333333333333333333" }, submittedAt: "2026-05-30T12:00:00Z" },
            { author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", commit: { oid: "ddd4444444444444444444444444444444444444444" }, submittedAt: "2026-06-01T10:00:00Z" },
            { author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", commit: { oid: "eee5555555555555555555555555555555555555555" }, submittedAt: "2026-06-01T11:00:00Z" },
          ],
        }),
      },
      { assertArgs: ["api", "repos/owner/repo/pulls/266/requested_reviewers"], stdout: jsonLine({ users: [], teams: [] }) },
      { assertArgs: ["api", "graphql", "pr=266"], stdout: jsonLine({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }) },
      { assertArgs: ["pr", "view", "266", "--repo", "owner/repo", "--json", "headRefOid"], stdout: jsonLine({ headRefOid: "def56789abcdef" }) },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/266/comments?per_page=100"], stdout: jsonLine([[
        { id: 11, body: ["Gate review: draft_gate", "Reviewed head SHA: aaa1111111111111111111111111111111111111111", "Verdict: clean", "Findings summary: no issues found", "Next action: mark ready for review"].join("\n"), html_url: "https://example.test/comment/11", updated_at: "2026-05-31T20:00:00Z" }
      ]]) },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/266/reviews?per_page=100"], stdout: '[]\n' },
      // issue view stub for refinement artifact lookup
      {
        assertArgs: ["issue", "view", "527", "--repo", "owner/repo", "--json", "body"],
        stdout: jsonLine({ body: "## Acceptance criteria\n\n- [ ] Round count resets on new head\n- [ ] No reset on same head\n\n## AC / DoD matrix\n\n| Criterion outcome | Required completion evidence |\n|---|---|\n| the round count resets on a new head | a focused test proves the reset on a new head |\n\n## Non-goals\n\n- None.\n" }),
      },
      {
        assertArgContains: ["api", "--paginate", "--jq", 'event == "review_requested"'],
        stdout: "\n",
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "266"], { env });
    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.draftGate.cleanEvidenceExists, true);
    assert.equal(parsed.draftGate.currentHead, false);
    assert.equal(parsed.draftGate.headSha, "aaa1111111111111111111111111111111111111111");
    assert.equal(parsed.draftGate.verdict, "clean");
    assert.equal(parsed.gateBoundary, "draft_review");
    assert.deepEqual(parsed.allowedNextActions, ["run_draft_gate"]);
    // Round count reset: only 2 reviews after draft gate re-pass count
    assert.equal(parsed.copilotReviewRoundCount, 2,
      "copilotReviewRoundCount should be 2 (only reviews after draft gate re-pass)");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-pr-gate-coordination-state does NOT reset round count when draft_gate is on same head", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pr-gate-same-head-"));

  try {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "266", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: jsonLine({
          number: 266,
          state: "OPEN",
          isDraft: true,
          headRefOid: "def56789abcdef",
          body: "Closes #527\n\nResets round count.",
          closingIssuesReferences: [{ number: 527 }],
          statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
          reviews: [
            { author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", commit: { oid: "aaa1111111111111111111111111111111111111111" }, submittedAt: "2026-05-30T10:00:00Z" },
            { author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", commit: { oid: "bbb2222222222222222222222222222222222222222" }, submittedAt: "2026-05-30T11:00:00Z" },
            { author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", commit: { oid: "ccc3333333333333333333333333333333333333333" }, submittedAt: "2026-05-30T12:00:00Z" },
            // Review after draft gate timestamp: proves no reset still counts this
            { author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", commit: { oid: "ddd4444444444444444444444444444444444444444" }, submittedAt: "2026-06-01T10:00:00Z" },
          ],
        }),
      },
      { assertArgs: ["api", "repos/owner/repo/pulls/266/requested_reviewers"], stdout: jsonLine({ users: [], teams: [] }) },
      { assertArgs: ["api", "graphql", "pr=266"], stdout: jsonLine({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }) },
      { assertArgs: ["pr", "view", "266", "--repo", "owner/repo", "--json", "headRefOid"], stdout: jsonLine({ headRefOid: "def56789abcdef" }) },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/266/comments?per_page=100"], stdout: jsonLine([[
        { id: 11, body: ["Gate review: draft_gate", "Reviewed head SHA: def56789abcdef", "Verdict: clean", "Findings summary: no issues found", "Next action: mark ready for review"].join("\n"), html_url: "https://example.test/comment/11", updated_at: "2026-05-31T20:00:00Z" }
      ]]) },
      // issue view stub for refinement artifact lookup
      {
        assertArgs: ["issue", "view", "527", "--repo", "owner/repo", "--json", "body"],
        stdout: jsonLine({ body: "## Acceptance criteria\n\n- [ ] Round count resets on new head\n- [ ] No reset on same head\n\n## AC / DoD matrix\n\n| Criterion outcome | Required completion evidence |\n|---|---|\n| the round count resets on a new head | a focused test proves the reset on a new head |\n\n## Non-goals\n\n- None.\n" }),
      },
      {
        assertArgContains: ["api", "--paginate", "--jq", 'event == "review_requested"'],
        stdout: "\n",
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "266"], { env });
    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.ok, true);
    // Draft gate head SHA matches current head — no reset triggered
    // (currentHead reflects structured marker detection; loose format
    // is read from labeled field lines)
    assert.equal(parsed.draftGate.verdict, "clean");
    assert.equal(parsed.draftGate.headSha, "def56789abcdef");
    // No reset: all 4 reviews count toward round total (3 before + 1 after draft gate)
    assert.equal(parsed.copilotReviewRoundCount, 4,
      "copilotReviewRoundCount should be 4 (draft gate on same head, no reset)");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// UI e2e auto-scoping detect helpers (#976).
test("extractChangedFiles reads paths from the files of the pull request read", () => {
  assert.deepEqual(
    extractChangedFiles({ files: [{ path: "docs/presentations/x.html" }, { path: "README.md" }, {}] }),
    ["docs/presentations/x.html", "README.md"],
  );
  assert.deepEqual(extractChangedFiles({}), []);
  assert.deepEqual(extractChangedFiles(null), []);
});

test("deriveUiE2ePassed reads UI e2e checks from statusCheckRollup", () => {
  const passed = (statusCheckRollup) => deriveUiE2ePassed({ statusCheckRollup }, UI_CHECKS);
  assert.equal(passed([]), null, "no UI e2e check present -> unknown");
  assert.equal(passed([{ name: "viewer-smoke", conclusion: "SUCCESS" }]), true);
  assert.equal(passed([{ name: "viewer-smoke", conclusion: "FAILURE" }]), false);
  assert.equal(passed([{ context: "viewer-smoke", state: "SUCCESS" }]), true);
  // SKIPPED = not applicable to this run (e.g. viewer-smoke when no viewer files changed) — passes.
  assert.equal(
    passed([{ name: "viewer-smoke", conclusion: "SKIPPED" }, { name: "deck-smoke", conclusion: "SUCCESS" }]),
    true,
    "SKIPPED check should not block the gate",
  );
});

// A repository whose origin/main holds `base` (null: no .devloops) and whose head holds `head`.
async function withUiE2eRepo({ base, head }, run) {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "dev-loops-ui-e2e-policy-"));
  const commit = async (settings) => {
    if (settings) await writeFile(path.join(repoRoot, ".devloops"), JSON.stringify(settings), "utf8");
    else await rm(path.join(repoRoot, ".devloops"), { force: true });
    runGitFixture(repoRoot, ["add", "-A"]);
    runGitFixture(repoRoot, ["commit", "-q", "--allow-empty", "-m", "settings"]);
    return runGitFixture(repoRoot, ["rev-parse", "HEAD"]);
  };
  try {
    initGitFixture(repoRoot);
    const publish = async (settings) => runGitFixture(repoRoot, ["update-ref", "refs/remotes/origin/main", await commit(settings)]);
    await publish(base);
    await commit(head);
    const detect = ({ files = ["docs/articles/x.html"], baseRefName = "main", state = "OPEN" } = {}) => runEarlySurfaceFixture({
      isDraft: true, baseRefName: baseRefName ?? undefined, state, files, evaluateEarlySurface: PASS_EARLY_SURFACE, runtimeExtra: { repoRoot },
    });
    await run({ detect, publish, repoRoot });
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
}

const PAGE_POLICY = { version: 1, uiE2e: { pages: ["docs/articles/*.html"], checks: ["article-smoke"] } };

test("the base branch uiE2e lists judge a head that removes a page, changes a check name or removes the key", async () => {
  for (const head of [
    { version: 1, uiE2e: { pages: ["docs/other/*.html"], checks: ["article-smoke"] } },
    { version: 1, uiE2e: { pages: ["docs/articles/*.html"], checks: ["other-check"] } },
    { version: 1 },
  ]) {
    await withUiE2eRepo({ base: PAGE_POLICY, head }, async ({ detect }) => {
      const result = await detect();
      assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_UI_E2E_SUITE, JSON.stringify(head));
      assert.match(result.reason, /docs\/articles\/x\.html.*article-smoke.*`uiE2e`/u);
    });
  }
});

test("a base without the uiE2e key or without a settings file requires no browser test, also when the head adds the key", async () => {
  for (const base of [{ version: 1 }, null]) {
    await withUiE2eRepo({ base, head: PAGE_POLICY }, async ({ detect }) => {
      // One changed file is light, so no designer review is due and the draft goes ready.
      assert.equal((await detect()).nextAction, PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW, JSON.stringify(base));
    });
  }
});

test("an unreadable base refuses an open PR with changed files and the same command runs after the recovery", async () => {
  const broken = { version: 1, uiE2e: { pages: ["docs/articles/*.html"] } };
  await withUiE2eRepo({ base: broken, head: PAGE_POLICY }, async ({ detect, publish, repoRoot }) => {
    const refusal = (pattern) => (error) => error.code === "config_load_failed" && pattern.test(error.message)
      && /run `git fetch origin main` or fix the base .*, then run the command again/u.test(error.recovery);
    await assert.rejects(detect(), refusal(/base config at origin\/main: .*uiE2e/u));
    assert.equal((await detect({ state: "MERGED" })).ok, true);
    assert.equal((await detect({ files: [] })).ok, true);
    // No base branch name: the checkout settings apply.
    assert.equal((await detect({ baseRefName: null })).nextAction, PR_CHECKPOINT_ACTION.RUN_UI_E2E_SUITE);
    runGitFixture(repoRoot, ["update-ref", "-d", "refs/remotes/origin/main"]);
    await assert.rejects(detect(), refusal(/base config at origin\/main: \.devloops could not be read/u));
    await publish(PAGE_POLICY);
    assert.equal((await detect()).nextAction, PR_CHECKPOINT_ACTION.RUN_UI_E2E_SUITE);
  });
});

// #1443: designer/vision recorded-evidence carve-out derives from light/spike relaxed-gate profiles.
test("deriveUiDesignerReviewExempt honors light/spike relaxed-gate carve-outs", () => {
  // Light-dispatched → exempt regardless of scope.
  assert.equal(deriveUiDesignerReviewExempt({ lightweight: true, changedFiles: ["a"], config: {} }), true);
  // Spike → exempt.
  assert.equal(deriveUiDesignerReviewExempt({ spike: true, changedFiles: ["a"], config: {} }), true);
  // Light mode disabled (no threshold) → not exempt.
  assert.equal(deriveUiDesignerReviewExempt({ lightweight: false, changedFiles: ["a"], config: {} }), false);
  // Under configured light threshold → exempt.
  const config = { localImplementation: { lightMode: { enabled: true, maxFiles: 2, maxLines: 20 } } };
  assert.equal(deriveUiDesignerReviewExempt({ lightweight: false, changedFiles: ["a", "b"], config }), true);
  // Over file threshold → not exempt.
  assert.equal(deriveUiDesignerReviewExempt({ lightweight: false, changedFiles: ["a", "b", "c"], config }), false);
  // Line threshold honored when line data is supplied (mirrors the canonical
  // light-mode rule's maxLines dimension).
  assert.equal(deriveUiDesignerReviewExempt({ lightweight: false, changedFiles: ["a", "b"], changedLines: 15, config }), true);
  assert.equal(deriveUiDesignerReviewExempt({ lightweight: false, changedFiles: ["a", "b"], changedLines: 25, config }), false);
  // Files-only callers (no line data) keep the files-only behavior.
  assert.equal(deriveUiDesignerReviewExempt({ lightweight: false, changedFiles: ["a", "b"], config }), true);
});

// #1443: the CLI read-seam flags parse into the detector options.
test("parseDetectPrGateCoordinationCliArgs parses --designer-review-evidence and --spike (#1443)", () => {
  const opts = parseDetectPrGateCoordinationCliArgs([
    "--repo", "owner/repo", "--pr", "1740",
    "--spike",
    "--designer-review-evidence", "tmp/evidence.json",
  ]);
  assert.equal(opts.spike, true);
  assert.equal(opts.designerReviewEvidence, "tmp/evidence.json");
});

// #1443 AC1 end-to-end: a rendered-HTML diff with recorded designer/vision
// evidence (satisfied outcome) PASSES the required recorded-evidence check
// through the builder wiring (the reachable pass branch), while one without
// evidence fails closed.
test("AC1: rendered-HTML diff with satisfied recorded evidence passes the builder, without it blocks (#1443)", () => {
  const context = {
    repo: "owner/repo",
    pr: 1740,
    currentHeadSha: "021ac63deadbeef",
    interpretation: { state: "pr_draft" },
    disposition: { loopDisposition: "action_required" },
    snapshot: {},
    gateEvidence: { draftGate: {}, preApprovalGate: {}, draftGateMarker: {}, preApprovalGateMarker: {} },
    prData: {
      isDraft: true,
      state: "OPEN",
      title: "t",
      files: [{ path: "docs/articles/foo.html" }],
      closingIssuesReferences: [],
    },
  };
  const evidence = [{ artifact: "docs/articles/foo.html", outcome: DESIGNER_REVIEW_SATISFIED_OUTCOME }];
  const input = buildGateCoordinationEvaluatorInput({
    context,
    maxCopilotRounds: 2,
    draftGateConfig: {},
    preApprovalGateConfig: {},
    postConvergenceSignificantChange: false,
    designerReviewEvidence: evidence,
  });
  assert.deepEqual(input.designerReviewEvidence, evidence);
  const scoping = evaluateUiDesignerReviewScoping(extractChangedFiles(context.prData), {
    designerReviewEvidence: input.designerReviewEvidence,
    designerReviewExempt: false,
  });
  assert.equal(scoping.required, true);
  assert.equal(scoping.satisfied, true);
  assert.equal(scoping.missing.length, 0);
  assert.equal(scoping.unsatisfied.length, 0);

  // Fail-closed path: no recorded evidence -> blocks naming the artifact.
  const blocked = buildGateCoordinationEvaluatorInput({
    context,
    maxCopilotRounds: 2,
    draftGateConfig: {},
    preApprovalGateConfig: {},
    postConvergenceSignificantChange: false,
    designerReviewEvidence: null,
  });
  assert.equal(blocked.designerReviewEvidence, null);
  const blockedScoping = evaluateUiDesignerReviewScoping(extractChangedFiles(context.prData), {
    designerReviewEvidence: blocked.designerReviewEvidence,
    designerReviewExempt: false,
  });
  assert.equal(blockedScoping.satisfied, false);
  assert.ok(blockedScoping.missing.includes("docs/articles/foo.html"));
});

// #1443: loadRecordedDesignerEvidence reads a recorded evidence file and
// returns null when no path is supplied.
test("loadRecordedDesignerEvidence reads a recorded evidence file / null when absent (#1443)", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dr-1443-"));
  const evidencePath = path.join(dir, "evidence.json");
  const evidence = [{ artifact: "docs/articles/foo.html", outcome: DESIGNER_REVIEW_SATISFIED_OUTCOME }];
  await writeFile(evidencePath, JSON.stringify(evidence));
  assert.deepEqual(await loadRecordedDesignerEvidence(evidencePath), evidence);
  assert.equal(await loadRecordedDesignerEvidence(undefined), null);
  assert.equal(await loadRecordedDesignerEvidence(""), null);
  // A JSON value whose type cannot describe recorded evidence (e.g. a bare
  // string) must throw a clear error, not surface a misleading "missing
  // evidence" verdict downstream.
  const badPath = path.join(dir, "bad.json");
  await writeFile(badPath, JSON.stringify("not-an-object"));
  await assert.rejects(() => loadRecordedDesignerEvidence(badPath), /must contain a JSON object or array/);
  await rm(dir, { recursive: true, force: true });
});

test("buildGateCoordinationEvaluatorInput lists only the inline verdicts that the merge check refuses for gate:full", () => {
  const build = (fanoutEnforcement) => buildGateCoordinationEvaluatorInput({
    context: { prData: {}, interpretation: {}, disposition: {}, gateEvidence: { fanoutEnforcement } },
    draftGateConfig: {},
    preApprovalGateConfig: {},
  }).gateFullInvalidated;
  const gates = [
    { name: "draft_gate", executionMode: "inline_single_agent" },
    { name: "pre_approval_gate", executionMode: "fanout_fanin" },
  ];
  assert.deepEqual(build({ required: true, hasFullLabel: true, gates }), ["draft_gate"]);
  assert.deepEqual(build({ required: true, hasFullLabel: false, gates }), []);
  // requireFanoutEvidence off (no hasFullLabel) and a verdict with no recorded mode never invalidate.
  assert.deepEqual(build({ required: false, gates: [] }), []);
  assert.deepEqual(build({ required: true, hasFullLabel: true, gates: [{ name: "draft_gate" }] }), []);
  assert.deepEqual(build(undefined), []);
  // A failed gate:full label read is not an empty list.
  assert.equal(build({ required: true, hasFullLabel: false, fullLabelUnread: true, gates }), "not read");
  // Without a verdict marker the label is never read, so an unread marker leaves the empty list unread.
  const unreadMarker = (fanoutEnforcement) => buildGateCoordinationEvaluatorInput({
    context: { prData: {}, interpretation: {}, disposition: {}, gateEvidence: { fanoutEnforcement, unreadVerdicts: ["preApprovalGateMarker"] } },
    draftGateConfig: {},
    preApprovalGateConfig: {},
  }).gateFullInvalidated;
  assert.equal(unreadMarker(undefined), "not read");
  assert.deepEqual(unreadMarker({ required: true, hasFullLabel: true, gates }), ["draft_gate"]);
});

test("buildSharedEvaluatorInput threads every shared context field and fails closed on an absent one", () => {
  const gateEvidence = { draftGate: { verdict: "clean" }, draftGateMarker: { visible: true }, preApprovalGate: { visible: false }, preApprovalGateMarker: { visible: false } };
  const build = (context) => buildSharedEvaluatorInput({ context, maxCopilotRounds: 2, draftGateConfig: { requireCi: true }, preApprovalGateConfig: { requireCi: false } });
  const absent = {
    repo: "owner/repo", pr: 7, currentHeadSha: "abc1234", prData: {}, interpretation: { state: "s", sameHeadCleanConverged: false },
    disposition: { loopDisposition: "blocked" }, gateEvidence, refinementArtifact: null,
  };
  assert.deepEqual(build(absent), {
    repo: "owner/repo", pr: 7, currentHeadSha: "abc1234", prDraft: false, prClosed: false, prMerged: false,
    lifecycleState: "s", loopDisposition: "blocked", ciStatus: null, copilotReviewRoundCount: 0, maxCopilotRounds: 2,
    unresolvedThreadCount: null, staleGateRoundThreadsOnly: false, sameHeadCleanConverged: false, copilotConvergenceOk: false,
    copilotReviewOnCurrentHead: false, copilotRequestNotObservable: false, copilotPriorHeadBodyFeedbackUnresolved: null,
    postConvergenceReviewSuppressed: false, copilotReviewRequestStatus: "none", reviewMode: null, draftGateRequireCi: true, preApprovalRequireCi: false,
    ...gateEvidence, refinementArtifact: null,
  });
  const present = build({
    ...absent,
    prData: { isDraft: true, state: "closed" },
    snapshot: { ciStatus: "success", copilotReviewRoundCount: 3, unresolvedThreadCount: 4, copilotReviewOnCurrentHead: true, copilotRequestNotObservable: true, copilotPriorHeadBodyFeedbackUnresolved: true, copilotReviewRequestStatus: "requested" },
    staleGateRoundThreadsOnly: true, copilotBodyConvergence: { ok: true }, postConvergenceReviewSuppressed: true,
    interpretation: { state: "s", sameHeadCleanConverged: true }, refinementArtifact: { status: "present" },
  });
  assert.equal(present.sameHeadCleanConverged, true);
  assert.deepEqual(present.refinementArtifact, { status: "present" });
  assert.deepEqual(
    [present.prDraft, present.prClosed, present.ciStatus, present.copilotReviewRoundCount, present.unresolvedThreadCount, present.copilotReviewOnCurrentHead, present.copilotRequestNotObservable, present.copilotPriorHeadBodyFeedbackUnresolved, present.copilotReviewRequestStatus, present.staleGateRoundThreadsOnly, present.copilotConvergenceOk, present.postConvergenceReviewSuppressed],
    [true, true, "success", 3, 4, true, true, true, "requested", true, true, true],
  );
  assert.equal(build({ ...absent, prData: { state: "MERGED" } }).prMerged, true);
  const unread = build({ ...absent, staleGateRoundThreadsOnly: "not read", postConvergenceReviewSuppressed: "not read", copilotRequestNotObservableUnread: true });
  assert.deepEqual([unread.staleGateRoundThreadsOnly, unread.postConvergenceReviewSuppressed, unread.copilotRequestNotObservable], ["not read", "not read", "not read"]);
  // A verdict fact that a failed read leaves without a verdict is not read; a fact that the list does not name keeps its value.
  const verdicts = build({ ...absent, gateEvidence: { ...gateEvidence, unreadVerdicts: ["preApprovalGate", "preApprovalGateMarker"] } });
  assert.deepEqual(
    [verdicts.draftGate, verdicts.draftGateMarker, verdicts.preApprovalGate, verdicts.preApprovalGateMarker],
    [{ verdict: "clean" }, { visible: true }, "not read", "not read"],
  );
});

// #1441: resolvePostConvergenceReviewSuppressed is the real function
// loadPrGateCoordinationContext calls to compute postConvergenceReviewSuppressed
// — exercised directly here (real marker read + real live re-verification via a
// stubbed gh compare call) rather than a hand-asserted boolean.
describe("resolvePostConvergenceReviewSuppressed (#1441)", () => {
  async function withTempCheckpointDir(fn) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "gate-coordination-suppression-"));
    try {
      await fn(dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  const snapshot = { copilotReviewRequestStatus: "none", unresolvedThreadCount: 0 };

  // prData carries Copilot's actual last submitted review (commit "oldsha"),
  // matching the marker's claimed lastReviewedHeadSha: resolvePostConvergenceReviewSuppressed
  // re-derives this live rather than trusting the marker's own field.
  const prDataWithLastReview = (sha) => ({
    reviews: [{ author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", commit: { oid: sha } }],
  });

  it("returns true when a marker matches the current head and the delta re-verifies as docs-only", async () => {
    await withTempCheckpointDir(async (checkpointDir) => {
      await writeSuppressionMarker(
        { repo: "owner/repo", pr: 17, headSha: "newsha", lastReviewedHeadSha: "oldsha", reason: "pure doc/prose bump" },
        { checkpointDir },
      );
      const { runChild } = makeGhMock([
        {
          assertArgs: ["api", "repos/owner/repo/compare/oldsha...newsha"],
          stdout: JSON.stringify({ status: "ahead", files: [{ filename: "docs/guide.md", status: "modified" }] }) + "\n",
        },
      ]);
      const suppressed = await resolvePostConvergenceReviewSuppressed(
        { repo: "owner/repo", pr: 17, currentHeadSha: "newsha", ...snapshot, prData: prDataWithLastReview("oldsha") },
        { env: {}, ghCommand: "gh", runChild, checkpointDir },
      );
      assert.equal(suppressed.carried, true);
    });
  });

  it("returns false, without any classification call, when the live last-reviewed head disagrees with the marker's claim", async () => {
    await withTempCheckpointDir(async (checkpointDir) => {
      await writeSuppressionMarker(
        { repo: "owner/repo", pr: 17, headSha: "newsha", lastReviewedHeadSha: "oldsha", reason: "pure doc/prose bump (stale claim)" },
        { checkpointDir },
      );
      const { runChild, calls } = makeGhMock([]);
      const suppressed = await resolvePostConvergenceReviewSuppressed(
        // Copilot's live last submitted review is actually on "othersha", not
        // the marker's claimed "oldsha" — a stale/hand-edited marker must not
        // shrink the compare window it feeds to the classifier.
        { repo: "owner/repo", pr: 17, currentHeadSha: "newsha", ...snapshot, prData: prDataWithLastReview("othersha") },
        { env: {}, ghCommand: "gh", runChild, checkpointDir },
      );
      assert.equal(suppressed.carried, false);
      assert.equal(calls.length, 0, "must not classify a delta from an unverified base");
    });
  });

  it("returns false without any gh call when no marker exists", async () => {
    await withTempCheckpointDir(async (checkpointDir) => {
      const { runChild, calls } = makeGhMock([]);
      const suppressed = await resolvePostConvergenceReviewSuppressed(
        { repo: "owner/repo", pr: 17, currentHeadSha: "newsha", ...snapshot },
        { env: {}, ghCommand: "gh", runChild, checkpointDir },
      );
      assert.equal(suppressed.carried, false);
      assert.equal(calls.length, 0, "must not call gh when no marker is present");
      // A missing marker is a read answer; a marker that cannot be parsed is not.
      let unreadCalls = 0;
      const read = () => resolvePostConvergenceReviewSuppressed(
        { repo: "owner/repo", pr: 17, currentHeadSha: "newsha", ...snapshot },
        { env: {}, ghCommand: "gh", runChild, checkpointDir, onUnread: () => { unreadCalls += 1; } },
      );
      await read();
      assert.equal(unreadCalls, 0);
      await writeFile(path.join(checkpointDir, "post-convergence-review-suppression.json"), "{ not json", "utf8");
      assert.equal((await read()).carried, false);
      assert.equal(unreadCalls, 1);
    });
  });

  it("returns false when the marker's head no longer matches (a further push invalidates it)", async () => {
    await withTempCheckpointDir(async (checkpointDir) => {
      await writeSuppressionMarker(
        { repo: "owner/repo", pr: 17, headSha: "stalesha", lastReviewedHeadSha: "oldsha", reason: "pure doc/prose bump" },
        { checkpointDir },
      );
      const { runChild, calls } = makeGhMock([]);
      const suppressed = await resolvePostConvergenceReviewSuppressed(
        { repo: "owner/repo", pr: 17, currentHeadSha: "newsha", ...snapshot },
        { env: {}, ghCommand: "gh", runChild, checkpointDir },
      );
      assert.equal(suppressed.carried, false);
      assert.equal(calls.length, 0);
    });
  });

  it("returns false when a pending request or unresolved threads exist, without even reading the marker", async () => {
    await withTempCheckpointDir(async (checkpointDir) => {
      await writeSuppressionMarker(
        { repo: "owner/repo", pr: 17, headSha: "newsha", lastReviewedHeadSha: "oldsha", reason: "pure doc/prose bump" },
        { checkpointDir },
      );
      const { runChild } = makeGhMock([]);
      assert.equal(
        (await resolvePostConvergenceReviewSuppressed(
          { repo: "owner/repo", pr: 17, currentHeadSha: "newsha", copilotReviewRequestStatus: "requested", unresolvedThreadCount: 0 },
          { env: {}, ghCommand: "gh", runChild, checkpointDir },
        )).carried,
        false,
      );
      assert.equal(
        (await resolvePostConvergenceReviewSuppressed(
          { repo: "owner/repo", pr: 17, currentHeadSha: "newsha", copilotReviewRequestStatus: "none", unresolvedThreadCount: 1 },
          { env: {}, ghCommand: "gh", runChild, checkpointDir },
        )).carried,
        false,
      );
    });
  });
});

// #1472: isRoundCapReachedCleanGrant names the shape evaluatePrGateCoordination's
// defensive ROUND_CAP_REACHED grant branch settles on (lifecycleState stays
// round_cap_reached — never round_cap_clean_fallback — while gateBoundary is
// pre_approval_gate_window). The formal-request guard in
// detectPrGateCoordinationState widens its round-cap exemption with this
// predicate so that grant is not immediately re-blocked.
test("isRoundCapReachedCleanGrant identifies the round_cap_reached + pre_approval_gate_window grant shape", () => {
  assert.equal(
    isRoundCapReachedCleanGrant({ lifecycleState: "round_cap_reached", gateBoundary: PR_CHECKPOINT.PRE_APPROVAL_GATE_WINDOW }),
    true,
  );
  assert.equal(
    isRoundCapReachedCleanGrant({ lifecycleState: "round_cap_clean_fallback", gateBoundary: PR_CHECKPOINT.PRE_APPROVAL_GATE_WINDOW }),
    false,
    "round_cap_clean_fallback is already covered by roundCapCleanEligible, not this shape",
  );
  assert.equal(
    isRoundCapReachedCleanGrant({ lifecycleState: "round_cap_reached", gateBoundary: PR_CHECKPOINT.PRE_APPROVAL_GATE_NEEDED }),
    false,
    "a different gate boundary is not the grant's own shape",
  );
  assert.equal(isRoundCapReachedCleanGrant(), false);
});

// #1472: resolveRoundCapCleanFallback is the exact exported function
// detectPrGateCoordinationState calls to compose its guard input — not a
// re-implementation of that line. Mutation check: deleting the
// `isRoundCapReachedCleanGrant` widening from resolveRoundCapCleanFallback's
// body would flip this assertion (roundCapCleanEligible is false at
// round_cap_reached; only the grant-shape check makes it true), so this test
// fails if that widening regresses, unlike testing a copy of the expression.
test("resolveRoundCapCleanFallback widens the round-cap exemption for the evaluator's round_cap_reached clean-grant shape (#1472)", () => {
  const evaluatorResult = { lifecycleState: "round_cap_reached", gateBoundary: PR_CHECKPOINT.PRE_APPROVAL_GATE_WINDOW };

  assert.equal(
    resolveRoundCapCleanFallback({ roundCapCleanEligible: false, evaluatorResult }),
    true,
    "the round_cap_reached + pre_approval_gate_window grant shape must widen the exemption even when roundCapCleanEligible (round_cap_clean_fallback) is false",
  );
  assert.equal(
    resolveRoundCapCleanFallback({ roundCapCleanEligible: false, evaluatorResult: { lifecycleState: "round_cap_reached", gateBoundary: PR_CHECKPOINT.PRE_APPROVAL_GATE_NEEDED } }),
    false,
    "a different gate boundary is not the grant's own shape",
  );
  assert.equal(
    resolveRoundCapCleanFallback({ roundCapCleanEligible: true, evaluatorResult: null }),
    true,
    "roundCapCleanEligible alone (round_cap_clean_fallback) still exempts",
  );
});

// #1472: this drives detectPrGateCoordinationState's production wiring
// end-to-end — the formal-request guard must not rewrite the evaluator's
// round_cap_reached clean-grant back to request_copilot_review. Mutation
// check: reverting resolveRoundCapCleanFallback to `roundCapCleanEligible ===
// true` (dropping the isRoundCapReachedCleanGrant widening) makes this fail,
// because it exercises the real composed value shouldGuardCopilotReviewRequest
// sees, not a copy of the expression.
test("formal-request guard does not re-block the round_cap_reached clean-grant shape when Copilot was never formally requested (#1472)", () => {
  const evaluatorResult = { lifecycleState: "round_cap_reached", gateBoundary: PR_CHECKPOINT.PRE_APPROVAL_GATE_WINDOW };
  const guardInputs = {
    copilotReviewRequestStatus: "none",
    copilotReviewRoundCount: 5,
    copilotReviewEverFormallyRequested: false,
    maxCopilotRounds: 5,
    sameHeadCleanConverged: false,
    postConvergenceSignificantChange: false,
    gateBoundary: evaluatorResult.gateBoundary,
  };

  // Sanity: without any round-cap exemption applying, the guard fires and
  // would rewrite the grant to request_copilot_review.
  assert.equal(
    shouldGuardCopilotReviewRequest({ ...guardInputs, roundCapCleanFallback: false }),
    true,
    "sanity: without the #1472 exemption, the guard fires and re-blocks the grant",
  );

  // Production wiring: resolveRoundCapCleanFallback (the function
  // detectPrGateCoordinationState actually calls) composes the exemption.
  const roundCapCleanFallback = resolveRoundCapCleanFallback({
    roundCapCleanEligible: false,
    evaluatorResult,
  });
  assert.equal(roundCapCleanFallback, true);
  assert.equal(
    shouldGuardCopilotReviewRequest({ ...guardInputs, roundCapCleanFallback }),
    false,
    "the round_cap_reached clean grant must not be rewritten to request_copilot_review",
  );
});

test("detect-pr-gate-coordination-state routes to pre_approval_gate when a lingering requested status is settled by a clean current-head review (#1588)", async () => {
  // Reproduces the #1584 trap: all pre_approval_gate preconditions met (CI green,
  // 0 unresolved threads, clean submitted Copilot review on the current head),
  // but GitHub's requested_reviewers still lists Copilot (a lingering `requested`
  // status). Before #1588, detect-pr-gate-coordination-state.mjs mapped
  // `requested → "requested"` unconditionally, and applyUnsettledCopilotReviewEntryGuard
  // (#1190) discarded the RUN_PRE_APPROVAL_GATE grant, dead-ending the loop into
  // `stop`. The shared reconciliation helper settles the stale request (its
  // timestamp predates the latest same-head submitted review) to `none`, so the
  // loop proceeds to pre_approval_gate.
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pr-gate-1588-converged-"));

  try {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "1584", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: jsonLine({
          number: 1584,
          state: "OPEN",
          isDraft: false,
          headRefOid: "deadbeef12345678",
          mergeable: "MERGEABLE",
          mergeStateStatus: "CLEAN",
          statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
          reviews: [
            {
              // Clean submitted Copilot review on the current head
              author: { login: "copilot-pull-request-reviewer[bot]" },
              state: "COMMENTED",
              commit: { oid: "deadbeef12345678" },
              submittedAt: "2026-06-01T10:30:00Z",
            },
          ],
        }),
      },
      {
        // GitHub's requested_reviewers still lists Copilot (lingering — not yet cleared)
        assertArgs: ["api", "repos/owner/repo/pulls/1584/requested_reviewers"],
        stdout: jsonLine({ users: [{ login: "copilot-pull-request-reviewer[bot]" }], teams: [] }),
      },
      {
        // Review threads: 0 unresolved
        assertArgs: ["api", "graphql", "pr=1584"],
        stdout: jsonLine({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }),
      },
      {
        // Head check (detectCheckpointEvidence)
        assertArgs: ["pr", "view", "1584", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: jsonLine({ headRefOid: "deadbeef12345678" }),
      },
      {
        // Clean draft_gate evidence on the current head
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/1584/comments?per_page=100"],
        stdout: jsonLine([[
          {
            id: 70,
            body: [
              "Gate review: draft_gate",
              "Reviewed head SHA: deadbeef12345678",
              "Verdict: clean",
              "Findings summary: Draft gate passed.",
              "Next action: Mark ready for review.",
            ].join("\n"),
            html_url: "https://example.test/comment/70",
            updated_at: "2026-06-01T10:00:00Z",
          },
        ]]),
      },
      {
        // PR reviews stream (detectCheckpointEvidence also fetches reviews)
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/1584/reviews?per_page=100"],
        stdout: jsonLine([]),
      },
      {
        // Timeline for fetchLatestCopilotReviewRequestAt: the review_requested
        // event predates the submitted review (stale request → settles to "none")
        assertArgContains: ["api", "--paginate", "--jq", 'event == "review_requested"'],
        stdout: '{"login":"copilot-pull-request-reviewer[bot]","created_at":"2026-06-01T09:00:00Z"}\n',
      },
      {
        // Timeline for fetchCopilotEverFormallyRequested: Copilot WAS formally
        // requested (so the #613 guard does NOT fire — pre_approval_gate proceeds)
        assertArgContains: ["api", "--paginate", "--jq", 'event == "review_requested"'],
        stdout: 'copilot-pull-request-reviewer[bot]\n',
      },
    ]);

    const result = await runNode(["--repo", "owner/repo", "--pr", "1584"], { env });

    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    const parsed = JSON.parse(result.stdout);

    // The lingering requested status is reconciled to "none" (stale request
    // settled by the clean current-head review), so the interpreter reaches
    // ready_to_rerequest_review (not waiting_for_copilot_review, which is what
    // an unreconciled "requested" status would produce).
    assert.equal(parsed.lifecycleState, "ready_to_rerequest_review");

    // The loop routes to pre_approval_gate, not a dead-end stop.
    assert.equal(parsed.gateBoundary, "pre_approval_gate_needed");
    assert.equal(parsed.nextAction, "run_pre_approval_gate");
    assert.ok(
      parsed.allowedNextActions.includes("run_pre_approval_gate"),
      "run_pre_approval_gate must be an allowed next action",
    );
    assert.ok(
      !parsed.forbiddenActions.includes("run_pre_approval_gate"),
      "run_pre_approval_gate must NOT be forbidden — the settled request must not trap the loop",
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("fetchCopilotEverFormallyRequested treats a copilot-x timeline request as not the sanctioned reviewer", async () => {
  const runChild = useGhBridge(async () => ({ code: 0, stdout: "copilot-x\n", stderr: "" }));
  assert.equal(await fetchCopilotEverFormallyRequested({ repo: "owner/repo", pr: 1 }, { runChild }), false);
});

// ---------------------------------------------------------------------------
// GATE-EXEC-FIXER-DISPOSITION-BOUNDARY (#1988) — surfaced via
// detect-pr-gate-coordination-state.mjs: a durable fixer-disposition
// checkpoint for the CURRENT head is read, re-verified against live thread
// state (never the checkpoint's own claim), and an incomplete result only warns:
// a warning (fixerDispositionWarning) without changing routing (advisory, ADR 0155).
// ---------------------------------------------------------------------------

// The detector runs from a linked worktree. The checkpoint sits in the main
// worktree's tmp/ (as verify-fixer-disposition.mjs anchors it) or, as a legacy
// in-flight checkpoint, only in the linked worktree's own tmp/. With "both",
// a complete main checkpoint and a stale incomplete linked one exist for the
// same head: the main-anchored copy wins, so the gate is not blocked.
for (const [location, step] of [["main", "reply_missing"], ["linked", "reply_missing"], ["both", "reply_missing"], ["main", "commit_not_contained"], ["main", "not_resolved"]]) test(`detect-pr-gate-coordination-state ${location === "both" ? "reads the complete main checkpoint over a stale incomplete linked one" : "warns (does not block) on an incomplete fixer-disposition checkpoint"} for the current head (checkpoint in ${location} worktree, ${step})`, async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pr-gate-fixer-disposition-"));
  const REPO = "owner/repo";
  const PR = 3001;
  const HEAD_SHA = "abc1234567";
  const FIX_SHA = "fed9876543fed9876543fed9876543fed9876543";

  try {
    initGitFixture(tempDir);
    const linked = path.join(tempDir, "tmp/worktrees/dev-loops/pr-3001");
    execFileSync("git", ["worktree", "add", "-q", "-b", "pr-3001", linked], { cwd: tempDir, stdio: "ignore", env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined } });
    const { buildLogPath } = await import("../../scripts/github/write-gate-findings-log.mts");
    const { normalizeFixerDispositionHandoff } = await import("@dev-loops/core/loop/fixer-disposition");
    const logPath = buildLogPath({ repo: REPO, pr: PR, gate: "fixer-disposition", headSha: HEAD_SHA, tmpRoot: "tmp" });
    const fullPath = path.join(location === "main" ? tempDir : linked, logPath);
    await mkdir(path.dirname(fullPath), { recursive: true });
    const handoff = normalizeFixerDispositionHandoff({
      headSha: HEAD_SHA,
      dispositions: [{ threadId: "PRRT_T1", fixingCommitSha: FIX_SHA, disposition: "tackled" }],
    });
    await writeFile(fullPath, `${JSON.stringify(handoff, null, 2)}\n`, "utf8");
    if (location === "both") {
      // Complete: T1 is deferred, so nothing tackled needs live evidence.
      const mainPath = path.join(tempDir, logPath);
      await mkdir(path.dirname(mainPath), { recursive: true });
      const complete = normalizeFixerDispositionHandoff({
        headSha: HEAD_SHA,
        dispositions: [{ threadId: "PRRT_T1", fixingCommitSha: FIX_SHA, disposition: "deferred" }],
      });
      await writeFile(mainPath, `${JSON.stringify(complete, null, 2)}\n`, "utf8");
    }

    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", String(PR), "--repo", REPO, "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: jsonLine({
          number: PR,
          state: "OPEN",
          isDraft: false,
          headRefOid: HEAD_SHA,
          statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
          reviews: [],
        }),
      },
      {
        assertArgs: ["api", `repos/${REPO}/pulls/${PR}/requested_reviewers`],
        stdout: jsonLine({ users: [], teams: [] }),
      },
      {
        assertArgs: ["api", "graphql", `pr=${PR}`],
        stdout: jsonLine({
          data: {
            repository: {
              pullRequest: {
                // T1 is claimed tackled in the checkpoint above but carries no
                // commit-evidenced reply live — an incomplete disposition.
                reviewThreads: { nodes: [{ id: "PRRT_T1", isResolved: false, comments: { nodes: [{ id: "c1", databaseId: 101, body: step === "not_resolved" ? `Fixed in commit ${FIX_SHA}` : "please fix", authorAssociation: "OWNER", author: { login: "reviewer", __typename: "User" } }] } }] },
              },
            },
          },
        }),
      },
      {
        assertArgs: ["pr", "view", String(PR), "--repo", REPO, "--json", "headRefOid"],
        stdout: jsonLine({ headRefOid: HEAD_SHA }),
      },
      {
        // Clean draft_gate evidence for the current head — isolates this
        // test's assertions to the fixer-disposition boundary itself, rather
        // than the pre-existing (unrelated) "no clean draft_gate evidence"
        // override that also applies to a feedback_resolution boundary.
        assertArgs: ["api", "--paginate", "--slurp", `repos/${REPO}/issues/${PR}/comments?per_page=100`],
        stdout: jsonLine([[
          {
            id: 11,
            body: [
              "Gate review: draft_gate",
              `Reviewed head SHA: ${HEAD_SHA}`,
              "Verdict: clean",
              "Findings summary: no issues found",
              "Next action: mark ready for review",
            ].join("\n"),
            html_url: "https://example.test/comment/11",
            updated_at: "2026-05-31T20:00:00Z",
          },
        ]]),
      },
      {
        // Gate-authored-thread reconciliation (dual review/issue_comment
        // evidence surface): fetched because an unresolved actionable thread
        // (T1) is present. Unrelated to the fixer-disposition boundary itself.
        assertArgs: ["api", "--paginate", "--slurp", `repos/${REPO}/pulls/${PR}/reviews?per_page=100`],
        stdout: jsonLine([[]]),
      },
      // No tackled entry in the "both" main checkpoint, so no containment call.
      ...(location === "both" ? [] : [{
        assertArgs: ["api", `repos/${REPO}/compare/${FIX_SHA}...${HEAD_SHA}`],
        stdout: jsonLine({ status: step === "commit_not_contained" ? "diverged" : "ahead" }),
      }]),
      {
        assertArgContains: ["api", "--paginate", "--jq", 'event == "review_requested"'],
        stdout: "\n",
      },
    ]);

    const runtime = buildMockRuntime(env, { repoRoot: linked });
    const result = await detectPrGateCoordinationState({ repo: REPO, pr: PR }, runtime);

    assert.equal(result.ok, true);
    if (location === "both") {
      assert.notEqual(result.nextAction, PR_CHECKPOINT_ACTION.COMPLETE_FIXER_DISPOSITION);
      assert.doesNotMatch(result.reason ?? "", new RegExp(step));
      assert.equal(result.fixerDispositionWarning, undefined);
      return;
    }
    assert.notEqual(result.nextAction, PR_CHECKPOINT_ACTION.COMPLETE_FIXER_DISPOSITION);
    assert(!result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.REQUEST_COPILOT_REVIEW));
    assert(!result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.REREQUEST_COPILOT_REVIEW));
    assert.match(result.fixerDispositionWarning.warning, /T1/);
    assert.match(result.fixerDispositionWarning.warning, new RegExp(step));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

for (const withMarker of [true, false]) test(`detect-pr-gate-coordination-state ${withMarker ? "completes a review-body checkpoint when a trusted marker is live" : "names the review, not 'thread undefined', when no marker is live"}`, async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pr-gate-fixer-disposition-review-"));
  const REPO = "owner/repo";
  const PR = 3001;
  const HEAD_SHA = "abc1234567";
  const FIX_SHA = "fed9876543fed9876543fed9876543fed9876543";

  try {
    initGitFixture(tempDir);
    const { buildLogPath } = await import("../../scripts/github/write-gate-findings-log.mts");
    const { normalizeFixerDispositionHandoff } = await import("@dev-loops/core/loop/fixer-disposition");
    const fullPath = path.join(tempDir, buildLogPath({ repo: REPO, pr: PR, gate: "fixer-disposition", headSha: HEAD_SHA, tmpRoot: "tmp" }));
    await mkdir(path.dirname(fullPath), { recursive: true });
    const handoff = normalizeFixerDispositionHandoff({ headSha: HEAD_SHA, dispositions: [{ reviewId: "PRR_R1", fixingCommitSha: FIX_SHA, disposition: "tackled" }] });
    await writeFile(fullPath, `${JSON.stringify(handoff, null, 2)}\n`, "utf8");
    const marker = JSON.stringify({ id: 5, user: { login: "op", type: "User" }, author_association: "OWNER", body: `<!-- dev-loops:review-body-disposition review=PRR_R1 fix=${FIX_SHA} -->` });

    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", String(PR), "--repo", REPO, "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: jsonLine({ number: PR, state: "OPEN", isDraft: false, headRefOid: HEAD_SHA, statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }], reviews: [] }),
      },
      { assertArgs: ["api", `repos/${REPO}/pulls/${PR}/requested_reviewers`], stdout: jsonLine({ users: [], teams: [] }) },
      {
        assertArgs: ["api", "graphql", `pr=${PR}`],
        stdout: jsonLine({ data: { repository: { pullRequest: { reviewThreads: { nodes: [{ id: "PRRT_T1", isResolved: false, comments: { nodes: [{ id: "c1", databaseId: 101, body: "please fix", authorAssociation: "OWNER", author: { login: "reviewer", __typename: "User" } }] } }] } } } } }),
      },
      { assertArgs: ["pr", "view", String(PR), "--repo", REPO, "--json", "headRefOid"], stdout: jsonLine({ headRefOid: HEAD_SHA }) },
      {
        assertArgs: ["api", "--paginate", "--slurp", `repos/${REPO}/issues/${PR}/comments?per_page=100`],
        stdout: jsonLine([[{
          id: 11,
          body: ["Gate review: draft_gate", `Reviewed head SHA: ${HEAD_SHA}`, "Verdict: clean", "Findings summary: no issues found", "Next action: mark ready for review"].join("\n"),
          html_url: "https://example.test/comment/11",
          updated_at: "2026-05-31T20:00:00Z",
        }]]),
      },
      { assertArgs: ["api", "--paginate", "--slurp", `repos/${REPO}/pulls/${PR}/reviews?per_page=100`], stdout: jsonLine([[]]) },
      { assertArgs: ["api", `repos/${REPO}/compare/${FIX_SHA}...${HEAD_SHA}`], stdout: jsonLine({ status: "ahead" }) },
      { assertArgs: ["api", `repos/${REPO}/issues/${PR}/comments`, "--paginate", "--jq", ".[]"], stdout: withMarker ? `${marker}\n` : "\n" },
      { assertArgContains: ["api", "--paginate", "--jq", 'event == "review_requested"'], stdout: "\n" },
    ]);

    const result = await detectPrGateCoordinationState({ repo: REPO, pr: PR }, buildMockRuntime(env, { repoRoot: tempDir }));
    assert.equal(result.ok, true);
    if (withMarker) {
      assert.equal(result.fixerDispositionWarning, undefined);
    } else {
      assert.match(result.fixerDispositionWarning.warning, /review PRR_R1: reply_missing/);
      assert.doesNotMatch(result.fixerDispositionWarning.warning, /thread undefined/);
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-pr-gate-coordination-state formats a legible reason (no raw null threadId) when the fixer-disposition checkpoint is malformed", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pr-gate-fixer-disposition-malformed-"));
  const REPO = "owner/repo";
  const PR = 3003;
  const HEAD_SHA = "abc1122334";

  try {
    const { buildLogPath } = await import("../../scripts/github/write-gate-findings-log.mts");
    const logPath = buildLogPath({ repo: REPO, pr: PR, gate: "fixer-disposition", headSha: HEAD_SHA, tmpRoot: "tmp" });
    const fullPath = path.join(tempDir, logPath);
    await mkdir(path.dirname(fullPath), { recursive: true });
    // Malformed: not valid JSON at all, so resolveFixerDispositionInput's
    // normalizeFixerDispositionHandoff(JSON.parse(raw)) throws before any
    // threadId is ever known.
    await writeFile(fullPath, "{ not valid json", "utf8");

    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", String(PR), "--repo", REPO, "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: jsonLine({
          number: PR,
          state: "OPEN",
          isDraft: false,
          headRefOid: HEAD_SHA,
          statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
          reviews: [],
        }),
      },
      {
        assertArgs: ["api", `repos/${REPO}/pulls/${PR}/requested_reviewers`],
        stdout: jsonLine({ users: [], teams: [] }),
      },
      {
        assertArgs: ["api", "graphql", `pr=${PR}`],
        stdout: jsonLine({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }),
      },
      {
        assertArgs: ["pr", "view", String(PR), "--repo", REPO, "--json", "headRefOid"],
        stdout: jsonLine({ headRefOid: HEAD_SHA }),
      },
      {
        // Clean draft_gate evidence for the current head — isolates this
        // test's assertions to the fixer-disposition boundary itself, rather
        // than the pre-existing (unrelated) "no clean draft_gate evidence"
        // override that also applies to a feedback_resolution boundary.
        assertArgs: ["api", "--paginate", "--slurp", `repos/${REPO}/issues/${PR}/comments?per_page=100`],
        stdout: jsonLine([[
          {
            id: 11,
            body: [
              "Gate review: draft_gate",
              `Reviewed head SHA: ${HEAD_SHA}`,
              "Verdict: clean",
              "Findings summary: no issues found",
              "Next action: mark ready for review",
            ].join("\n"),
            html_url: "https://example.test/comment/11",
            updated_at: "2026-05-31T20:00:00Z",
          },
        ]]),
      },
      {
        assertArgContains: ["api", "--paginate", "--jq", 'event == "review_requested"'],
        stdout: "\n",
      },
    ]);

    const runtime = buildMockRuntime(env, { repoRoot: tempDir });
    const result = await detectPrGateCoordinationState({ repo: REPO, pr: PR }, runtime);

    assert.equal(result.ok, true);
    assert.notEqual(result.nextAction, PR_CHECKPOINT_ACTION.COMPLETE_FIXER_DISPOSITION);
    assert.match(result.fixerDispositionWarning.warning, /unreadable_checkpoint/);
    assert.doesNotMatch(result.fixerDispositionWarning.warning, /thread null(?!\w)/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-pr-gate-coordination-state fails closed (not silently absent) when the fixer-disposition checkpoint exists but is unreadable", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pr-gate-fixer-disposition-unreadable-"));
  const REPO = "owner/repo";
  const PR = 3004;
  const HEAD_SHA = "abc9998887";

  try {
    const { buildLogPath } = await import("../../scripts/github/write-gate-findings-log.mts");
    const logPath = buildLogPath({ repo: REPO, pr: PR, gate: "fixer-disposition", headSha: HEAD_SHA, tmpRoot: "tmp" });
    const fullPath = path.join(tempDir, logPath);
    // Simulate a genuinely unreadable checkpoint (EACCES/EIO-shaped, not
    // ENOENT) by making the checkpoint path a directory instead of a file:
    // readFile() throws EISDIR, a non-ENOENT error the resolver must fail
    // closed on, distinct from a genuine absence (ENOENT).
    await mkdir(fullPath, { recursive: true });

    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", String(PR), "--repo", REPO, "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: jsonLine({
          number: PR,
          state: "OPEN",
          isDraft: false,
          headRefOid: HEAD_SHA,
          statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
          reviews: [],
        }),
      },
      {
        assertArgs: ["api", `repos/${REPO}/pulls/${PR}/requested_reviewers`],
        stdout: jsonLine({ users: [], teams: [] }),
      },
      {
        assertArgs: ["api", "graphql", `pr=${PR}`],
        stdout: jsonLine({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }),
      },
      {
        assertArgs: ["pr", "view", String(PR), "--repo", REPO, "--json", "headRefOid"],
        stdout: jsonLine({ headRefOid: HEAD_SHA }),
      },
      {
        // Clean draft_gate evidence for the current head — isolates this
        // test's assertions to the fixer-disposition boundary itself, rather
        // than the pre-existing (unrelated) "no clean draft_gate evidence"
        // override that also applies to a feedback_resolution boundary.
        assertArgs: ["api", "--paginate", "--slurp", `repos/${REPO}/issues/${PR}/comments?per_page=100`],
        stdout: jsonLine([[
          {
            id: 12,
            body: [
              "Gate review: draft_gate",
              `Reviewed head SHA: ${HEAD_SHA}`,
              "Verdict: clean",
              "Findings summary: no issues found",
              "Next action: mark ready for review",
            ].join("\n"),
            html_url: "https://example.test/comment/12",
            updated_at: "2026-05-31T20:00:00Z",
          },
        ]]),
      },
      {
        assertArgContains: ["api", "--paginate", "--jq", 'event == "review_requested"'],
        stdout: "\n",
      },
    ]);

    const runtime = buildMockRuntime(env, { repoRoot: tempDir });
    const result = await detectPrGateCoordinationState({ repo: REPO, pr: PR }, runtime);

    assert.equal(result.ok, true);
    assert.notEqual(result.nextAction, PR_CHECKPOINT_ACTION.COMPLETE_FIXER_DISPOSITION);
    assert.match(result.fixerDispositionWarning.warning, /unreadable_checkpoint/);
    assert.doesNotMatch(result.fixerDispositionWarning.warning, /thread null(?!\w)/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-pr-gate-coordination-state behaves exactly as before when no fixer-disposition checkpoint exists for the current head", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pr-gate-no-fixer-disposition-"));
  const REPO = "owner/repo";
  const PR = 3002;
  const HEAD_SHA = "abc7654321";

  try {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", String(PR), "--repo", REPO, "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: jsonLine({
          number: PR,
          state: "OPEN",
          isDraft: false,
          headRefOid: HEAD_SHA,
          statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
          reviews: [],
        }),
      },
      {
        assertArgs: ["api", `repos/${REPO}/pulls/${PR}/requested_reviewers`],
        stdout: jsonLine({ users: [], teams: [] }),
      },
      {
        assertArgs: ["api", "graphql", `pr=${PR}`],
        stdout: jsonLine({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }),
      },
      {
        assertArgs: ["pr", "view", String(PR), "--repo", REPO, "--json", "headRefOid"],
        stdout: jsonLine({ headRefOid: HEAD_SHA }),
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", `repos/${REPO}/issues/${PR}/comments?per_page=100`],
        stdout: jsonLine([[]]),
      },
      {
        assertArgContains: ["api", "--paginate", "--jq", 'event == "review_requested"'],
        stdout: "\n",
      },
    ]);

    const runtime = buildMockRuntime(env, { repoRoot: tempDir });
    const result = await detectPrGateCoordinationState({ repo: REPO, pr: PR }, runtime);

    assert.equal(result.ok, true);
    assert.notEqual(result.nextAction, PR_CHECKPOINT_ACTION.COMPLETE_FIXER_DISPOSITION);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// A full-phase fixer handoff delivered for the live head that lists a tackled thread, with no
// verification checkpoint, means verify-fixer-disposition never completed: the boundary warns (advisory, ADR 0155).
async function runNotVerifiedFixture({ handoffHead, handoffRaw, active, receiptMtime }, assertResult) {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pr-gate-fixer-not-verified-"));
  const REPO = "owner/repo";
  const PR = 3004;
  const HEAD_SHA = active ? "a".repeat(40) : "abc9988776";

  try {
    initGitFixture(tempDir);
    const fixerDir = path.join(tempDir, "tmp", "gate-fixer", "owner-repo", `pr-${PR}`);
    await mkdir(path.join(fixerDir, "f1-0000abcd"), { recursive: true });
    await writeFile(path.join(fixerDir, "f1-0000abcd", "fixer-disposition.json"), handoffRaw ?? JSON.stringify({
      headSha: handoffHead ?? HEAD_SHA,
      dispositions: [{ threadId: "PRRT_T1", fixingCommitSha: "fed9876543fed9876543fed9876543fed9876543", disposition: "tackled" }],
    }));
    if (active) {
      const output = path.join(fixerDir, "f1-0000abcd", "fixer-disposition.json");
      const source = path.join(fixerDir, "source.json");
      const bytes = JSON.stringify({ threads: [{ threadId: "PRRT_T1" }] });
      await writeFile(source, bytes);
      const workOrder = { role: "fixer", phase: "full", target: { repo: REPO, pr: PR }, headSha: HEAD_SHA, outputRefs: [output], requiredReads: [{ kind: "threads", path: source, sha256: createHash("sha256").update(bytes).digest("hex") }] };
      workOrder.authority = { sourceDigest: sha256Hex(JSON.parse(bytes)).slice(7) };
      const planPath = path.join(fixerDir, "fixer-emit-plan.json");
      const plan = { workOrder, workOrderDigest: workOrderDigest(workOrder), workOrderRef: `fixer:${REPO}#${PR}:${HEAD_SHA}:f1-0000abcd`, executionIdentity: "f1-0000abcd" };
      await writeFile(planPath, JSON.stringify(plan));
      const receipt = pullReceiptPath(path.join(tempDir, "tmp"), plan.workOrderRef, plan.executionIdentity);
      await mkdir(path.dirname(receipt), { recursive: true });
      await writeFile(receipt, JSON.stringify({ ...plan, role: "fixer", templateDigest: "sha256:template", pulledAt: new Date().toISOString(), subject: { planPath } }));
      // Acceptance needs the template receipt of the pinned template too (ADR 2482).
      const templateReceipt = templateReceiptPath(path.join(tempDir, "tmp"), plan.workOrderRef, plan.executionIdentity);
      await mkdir(path.dirname(templateReceipt), { recursive: true });
      await writeFile(templateReceipt, JSON.stringify({ role: "fixer", workOrderRef: plan.workOrderRef, workOrderDigest: plan.workOrderDigest, executionIdentity: plan.executionIdentity, templateDigest: "sha256:template" }));
      if (receiptMtime) await utimes(receipt, receiptMtime, receiptMtime);
      if (active === "missing") await rm(output);
      else await writeFile(output, active === "malformed" ? "{" : JSON.stringify({ headSha: active === "stale" ? "b".repeat(40) : HEAD_SHA, dispositions: [] }));
      const checkpoint = path.join(tempDir, "tmp", "gate-findings", "owner-repo", `pr-${PR}`, `fixer-disposition-${HEAD_SHA}.json`);
      await mkdir(path.dirname(checkpoint), { recursive: true });
      await writeFile(checkpoint, JSON.stringify({ headSha: HEAD_SHA, dispositions: [] }));
    }
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", String(PR), "--repo", REPO, "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: jsonLine({ number: PR, state: "OPEN", isDraft: false, headRefOid: HEAD_SHA, statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }], reviews: [] }),
      },
      { assertArgs: ["api", `repos/${REPO}/pulls/${PR}/requested_reviewers`], stdout: jsonLine({ users: [], teams: [] }) },
      {
        assertArgs: ["api", "graphql", `pr=${PR}`],
        stdout: jsonLine({ data: { repository: { pullRequest: { reviewThreads: { nodes: [{ id: "PRRT_T1", isResolved: false, comments: { nodes: [{ id: "c1", databaseId: 101, body: "please fix", authorAssociation: "OWNER", author: { login: "reviewer", __typename: "User" } }] } }] } } } } }),
      },
      { assertArgs: ["pr", "view", String(PR), "--repo", REPO, "--json", "headRefOid"], stdout: jsonLine({ headRefOid: HEAD_SHA }) },
      {
        assertArgs: ["api", "--paginate", "--slurp", `repos/${REPO}/issues/${PR}/comments?per_page=100`],
        stdout: jsonLine([[{
          id: 11,
          body: ["Gate review: draft_gate", `Reviewed head SHA: ${HEAD_SHA}`, "Verdict: clean", "Findings summary: no issues found", "Next action: mark ready for review"].join("\n"),
          html_url: "https://example.test/comment/11",
          updated_at: "2026-05-31T20:00:00Z",
        }]]),
      },
      { assertArgs: ["api", "--paginate", "--slurp", `repos/${REPO}/pulls/${PR}/reviews?per_page=100`], stdout: jsonLine([[]]) },
      { assertArgContains: ["api", "--paginate", "--jq", 'event == "review_requested"'], stdout: "\n" },
    ]);

    const runtime = buildMockRuntime(env, { repoRoot: tempDir });
    const calls = [];
    const run = runtime.runChild;
    runtime.runChild = (...args) => { calls.push(args[1]); return run(...args); };
    const result = await detectPrGateCoordinationState({ repo: REPO, pr: PR }, runtime);
    assert.equal(calls.some((args) => args.includes("POST") || args.some((arg) => String(arg).includes("mutation"))), false);

    assertResult(result);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

for (const [active, failure] of [["missing", /result_missing/], ["empty", /PRRT_T1/], ["malformed", /not valid JSON/], ["stale", /not the observed head/]]) {
  test(`gate warns on active full ${active} output despite an empty complete checkpoint (advisory)`, async () => {
    await runNotVerifiedFixture({ active }, (result) => {
      assert.notEqual(result.nextAction, PR_CHECKPOINT_ACTION.COMPLETE_FIXER_DISPOSITION);
      assert.match(result.fixerDispositionWarning.warning, failure);
      assert(!result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.REQUEST_COPILOT_REVIEW));
    });
  });
}

test("gate proceeds with a warning when the active full output predates the pull (result_predates_pull)", async () => {
  await runNotVerifiedFixture({ active: "empty", receiptMtime: new Date("2999-01-01T00:00:00Z") }, (result) => {
    assert.notEqual(result.nextAction, PR_CHECKPOINT_ACTION.COMPLETE_FIXER_DISPOSITION);
    assert.match(result.fixerDispositionWarning.warning, /result_predates_pull/);
    assert.equal(result.fixerDispositionWarning.incomplete.length, 1);
  });
});

test("detect-pr-gate-coordination-state reports not_verified for a delivered tackled handoff with no checkpoint for the live head", async () => {
  await runNotVerifiedFixture({}, (result) => {
    assert.equal(result.ok, true);
    assert.notEqual(result.nextAction, PR_CHECKPOINT_ACTION.COMPLETE_FIXER_DISPOSITION);
    assert.match(result.fixerDispositionWarning.warning, /PRRT_T1/);
    assert.match(result.fixerDispositionWarning.warning, /not_verified/);
    assert(!result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.REQUEST_COPILOT_REVIEW));
  });
});

test("detect-pr-gate-coordination-state reports not_verified for a tackled review-body handoff, and not for a deferred one", async () => {
  for (const [key, id, disposition, warned] of [["reviewId", "PRR_R1", "tackled", true], ["reviewId", "PRR_R1", "deferred", false], ["threadId", "PRRT_x", "rejected", false]]) {
    const handoffRaw = JSON.stringify({ headSha: "abc9988776", dispositions: [{ [key]: id, fixingCommitSha: "fed9876543fed9876543fed9876543fed9876543", disposition }] });
    await runNotVerifiedFixture({ handoffRaw }, (result) => {
      assert.equal(result.ok, true);
      if (warned) assert.match(result.fixerDispositionWarning.warning, /review PRR_R1: not_verified/);
      else assert.equal(result.fixerDispositionWarning ?? null, null);
    });
  }
});

test("detect-pr-gate-coordination-state fails closed on a malformed delivered handoff", async () => {
  await runNotVerifiedFixture({ handoffRaw: '{"headSha": "abc99887' }, (result) => {
    assert.notEqual(result.nextAction, PR_CHECKPOINT_ACTION.COMPLETE_FIXER_DISPOSITION);
    assert.match(result.fixerDispositionWarning.warning, /unreadable_handoff/);
    assert(!result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.REQUEST_COPILOT_REVIEW));
  });
});

for (const [name, opts] of [["a tackled handoff for an older head", { handoffHead: "0ld1234567" }], ["a malformed handoff for an older head", { handoffRaw: '{"headSha": "0ld1234567", "dispositions": [' }]]) {
  test(`detect-pr-gate-coordination-state does not block on ${name}`, async () => {
    await runNotVerifiedFixture(opts, (result) => {
      assert.equal(result.ok, true);
      assert.notEqual(result.nextAction, PR_CHECKPOINT_ACTION.COMPLETE_FIXER_DISPOSITION);
      assert(!result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.REQUEST_COPILOT_REVIEW));
    });
  });
}

for (const [name, handoffHead] of [["an abbreviated", "abc9988"], ["an upper-case", "ABC9988776"], ["a whitespace-padded", "  abc9988776\n"]]) {
  test(`detect-pr-gate-coordination-state reports not_verified for ${name} handoff headSha`, async () => {
    await runNotVerifiedFixture({ handoffHead }, (result) => {
      assert.notEqual(result.nextAction, PR_CHECKPOINT_ACTION.COMPLETE_FIXER_DISPOSITION);
      assert.match(result.fixerDispositionWarning.warning, /not_verified/);
    });
  });
}

// ---------------------------------------------------------------------------
// #2752 / GATE-EXEC-BASE-MERGE-VERDICT-CARRY: coordination-level behaviour on a git fixture.
// ---------------------------------------------------------------------------
async function runCarryFixture({ nonBaseCommit = false, ci = "SUCCESS", draft = false, runtimeExtra = {}, cliFlags = [] } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-coord-carry-"));
  try {
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_DIR: undefined, GIT_WORK_TREE: undefined };
    const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], { cwd: dir, env, encoding: "utf8" }).trim();
    const put = async (f, c) => { await mkdir(path.dirname(path.join(dir, f)), { recursive: true }); await writeFile(path.join(dir, f), c); };
    git("init", "-q", "-b", "main");
    await put("base.txt", "base\n"); git("add", "-A"); git("commit", "-qm", "base");
    git("checkout", "-qb", "pr");
    await put("src/x.mjs", "x\n"); git("add", "-A"); git("commit", "-qm", "pr");
    const headA = git("rev-parse", "HEAD");
    if (nonBaseCommit) { await put("src/x.mjs", "changed\n"); git("add", "-A"); git("commit", "-qm", "scope change"); }
    git("checkout", "-q", "main");
    await put("docs/a.md", "changed\n"); git("add", "-A"); git("commit", "-qm", "main docs");
    git("update-ref", "refs/remotes/origin/main", "main");
    git("checkout", "-q", "pr"); git("merge", "-q", "--no-edit", "main");
    const headB = git("rev-parse", "HEAD");
    const body = (gate, next) => [`Gate review: ${gate}`, `Reviewed head SHA: ${headA}`, "Verdict: clean", "Findings summary: no issues found", `Next action: ${next}`].join("\n");
    const comments = [
      { id: 1, body: body("draft_gate", "mark ready for review"), updated_at: "2026-05-29T21:00:00Z" },
      { id: 2, body: body("pre_approval_gate", "await final human approval"), updated_at: "2026-05-29T22:00:00Z" },
    ];
    const prView = { number: 2819, state: "OPEN", isDraft: draft, headRefOid: headB, baseRefName: "main", mergeStateStatus: "CLEAN", mergeable: "MERGEABLE", body: draft ? "Closes #527\n" : "", closingIssuesReferences: draft ? [{ number: 527 }] : [], reviews: [{ author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", commit: { oid: headB }, submittedAt: "2026-05-29T23:00:00Z" }], statusCheckRollup: [{ __typename: "CheckRun", status: ci === "PENDING" ? "IN_PROGRESS" : "COMPLETED", conclusion: ci === "PENDING" ? null : ci }] };
    const posts = [];
    const runChild = async (cmd, args) => {
      const joined = args.join(" ");
      if (cmd !== "gh") return { code: 0, stdout: "", stderr: "" };
      if (args.includes("POST") || args.includes("PATCH")) {
        posts.push(joined);
        return { code: 0, stdout: JSON.stringify({ id: 99 }), stderr: "" };
      }
      if (joined.includes("/timeline")) return { code: 0, stdout: "copilot-pull-request-reviewer[bot]\n", stderr: "" };
      let out = null;
      if (joined.startsWith("pr view") && joined.endsWith("--json headRefOid")) out = { headRefOid: headB };
      else if (joined.startsWith("pr view") && joined.includes("baseRefName") && !joined.includes("statusCheckRollup")) out = { baseRefName: "main" };
      else if (joined.startsWith("pr view")) out = prView;
      else if (joined.startsWith("issue view 527")) out = { body: "## Acceptance criteria\n\n- [ ] First AC\n\n## AC / DoD matrix\n\n| Criterion outcome | Required completion evidence |\n|---|---|\n| the feature works end to end | a focused test proves the feature works |\n\n## Non-goals\n\n- None.\n" };
      else if (joined.includes("requested_reviewers")) out = { users: [], teams: [] };
      else if (joined.includes("graphql")) out = { data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } } };
      else if (joined.includes("/issues/") && joined.includes("comments")) out = [comments];
      else if (joined.includes("/reviews")) out = [[]];
      else if (joined.includes("/actions/runs?head_sha=")) out = [{ workflow_runs: [] }];
      return { code: 0, stdout: out === null ? "" : JSON.stringify(trustCommentFixtures(out)), stderr: "" };
    };
    const runtime = buildMockRuntime({ GH_TOKEN: "t" }, { runChild, repoRoot: dir, cwd: dir, ...runtimeExtra });
    useGhBridge(runChild);
    return { headA, headB, posts, result: await detectPrGateCoordinationState(parseDetectPrGateCoordinationCliArgs(["--repo", "owner/repo", "--pr", "2819", ...cliFlags]), runtime) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
const GATE_RUN_ACTIONS = [PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE, PR_CHECKPOINT_ACTION.RECONCILE_DRAFT_GATE];

test("coordination on a recorded base-only carry returns no gate-run action", async () => {
  const { headA, headB, result } = await runCarryFixture();
  assert.equal(result.ok, true);
  assert.equal(result.preApprovalGate.currentHeadClean, true, JSON.stringify(result.preApprovalGate));
  assert.equal(result.preApprovalGate.headSha, headA, "the summary keeps the origin head of the carried verdict");
  assert.equal(result.currentHeadSha, headB);
  assert.notEqual(headA, headB);
  assert.ok(!GATE_RUN_ACTIONS.includes(result.nextAction), `unexpected gate run: ${result.nextAction}`);
});

test("a readOnly runtime posts no carried-heads comment on a base-only merge head", async () => {
  const recording = await runCarryFixture();
  assert.ok(recording.posts.length > 0 && recording.posts.every((call) => call.includes("carried-heads")), recording.posts.join("\n"));
  const readOnly = await runCarryFixture({ runtimeExtra: { readOnly: true } });
  assert.deepEqual(readOnly.posts, []);
});

test("--read-only posts and patches no comment and reports an unrecorded carry at its earlier head", async () => {
  const { headA, posts, result } = await runCarryFixture({ cliFlags: ["--read-only"] });
  assert.deepEqual(posts, []);
  assert.equal(result.preApprovalGate.headSha, headA, JSON.stringify(result.preApprovalGate));
  assert.equal(result.preApprovalGate.currentHead, false);
});

test("--read-only writes no coordination snapshot for a writer to reuse", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dev-loops-coord-readonly-"));
  try {
    const snapshot = path.join(root, "gate-coordination", "owner-repo", "pr-2819", "context-snapshot.json");
    await runCarryFixture({ runtimeExtra: { coordinationSnapshotRoot: root }, cliFlags: ["--read-only"] });
    await assert.rejects(access(snapshot));
    await runCarryFixture({ runtimeExtra: { coordinationSnapshotRoot: root } });
    await access(snapshot);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("coordination after a non-base commit re-dispatches a gate run", async () => {
  const { result } = await runCarryFixture({ nonBaseCommit: true });
  assert.equal(result.ok, true);
  assert.notEqual(result.preApprovalGate.currentHeadClean, true, "a non-base commit invalidates the carry");
  assert.ok(GATE_RUN_ACTIONS.includes(result.nextAction), `a non-base commit must re-dispatch a gate run: ${result.nextAction}`);
});

test("coordination with failing CI at the new head does not treat the carried verdict as merge-ready", async () => {
  const { result } = await runCarryFixture({ ci: "FAILURE" });
  assert.equal(result.ok, true);
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, "red CI at the new head blocks");
  assert.ok(!GATE_RUN_ACTIONS.includes(result.nextAction), `CI red must route to CI, not a gate run: ${result.nextAction}`);
});

// Review thread: a carried draft_gate verdict proves the review, not CI at the new head.
for (const [ci, expected] of [["PENDING", PR_CHECKPOINT_ACTION.WAIT_FOR_CI], ["FAILURE", PR_CHECKPOINT_ACTION.REPORT_BLOCKED]]) {
  test(`draft PR with a carried draft_gate verdict and ${ci} CI selects ${expected}`, async () => {
    const { result } = await runCarryFixture({ draft: true, ci });
    assert.equal(result.ok, true);
    assert.equal(result.draftGate.currentHeadClean, true, JSON.stringify(result.draftGate));
    assert.equal(result.nextAction, expected, result.reason);
    assert.ok(!GATE_RUN_ACTIONS.includes(result.nextAction));
  });
}
test("a failed derived judge file write keeps the finding and keeps gate entry blocked (#2937)", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dev-loops-body-judge-fail-"));
  try {
    await writeFile(path.join(root, ".devloops"), await readFile(path.join(capFixtureRepoRoot, ".devloops"), "utf8"), "utf8");
    await writeFile(path.join(root, "tmp"), "not a directory", "utf8");
    const found = await loadPrGateCoordinationContext(
      { repo: "owner/repo", pr: 266 },
      buildMockRuntime(writeGhStub(null, pathAGhEntries({ reviewBody: "### 🟡 Changes recommended\n\nActionable feedback in the body.", atCap: false })), { repoRoot: root }),
    );
    assert.equal(typeof found.copilotBodyJudgeFileError, "string");
    assert.equal(found.copilotBodyJudgeFile, null);
    assert.notEqual(found.copilotBodyJudgeFinding, null);
    assert.equal(found.copilotBodyConvergence.ok, false);
    const detected = await detectPrGateCoordinationState(
      { repo: "owner/repo", pr: 266 },
      buildMockRuntime(writeGhStub(null, pathAGhEntries({ reviewBody: "### 🟡 Changes recommended\n\nActionable feedback in the body.", atCap: false })), { repoRoot: root }),
    );
    assert.ok(detected.forbiddenActions.includes("run_pre_approval_gate"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a failed derived judge file write keeps gate entry blocked for an earlier-head body finding at the round cap (#2937)", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dev-loops-body-judge-fail-prior-"));
  try {
    await writeFile(path.join(root, ".devloops"), await readFile(path.join(capFixtureRepoRoot, ".devloops"), "utf8"), "utf8");
    await writeFile(path.join(root, "tmp"), "not a directory", "utf8");
    const entries = pathAGhEntries({ reviewBody: "### 🟡 Changes recommended\n\nActionable feedback in the body.", bodyOnEarlierHead: true });
    const found = await detectPrGateCoordinationState({ repo: "owner/repo", pr: 266 }, buildMockRuntime(writeGhStub(null, entries), { repoRoot: root }));
    assert.equal(typeof found.copilotBodyJudgeFileError, "string");
    assert.ok(found.forbiddenActions.includes("run_pre_approval_gate"));
    assert.notEqual(found.nextAction, "run_pre_approval_gate");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a failed derived judge file write keeps gate entry blocked for a clean current-head review plus a later earlier-head body finding at the cap (#2937)", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dev-loops-body-judge-fail-converged-"));
  try {
    await writeFile(path.join(root, ".devloops"), await readFile(path.join(capFixtureRepoRoot, ".devloops"), "utf8"), "utf8");
    await writeFile(path.join(root, "tmp"), "not a directory", "utf8");
    const entries = pathAGhEntries({ reviewBody: "### 🟡 Changes recommended\n\nActionable feedback in the body.", cleanCurrentThenEarlierBody: true });
    const found = await detectPrGateCoordinationState({ repo: "owner/repo", pr: 266 }, buildMockRuntime(writeGhStub(null, entries), { repoRoot: root }));
    assert.equal(typeof found.copilotBodyJudgeFileError, "string");
    assert.ok(found.forbiddenActions.includes("run_pre_approval_gate"));
    assert.notEqual(found.nextAction, "run_pre_approval_gate");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the detector writes the body finding to the derived judge file and removes it when the finding clears (#2937)", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dev-loops-body-judge-"));
  try {
    await writeFile(path.join(root, ".devloops"), await readFile(path.join(capFixtureRepoRoot, ".devloops"), "utf8"), "utf8");
    const load = (reviewBody) => loadPrGateCoordinationContext(
      { repo: "owner/repo", pr: 266 },
      buildMockRuntime(writeGhStub(null, pathAGhEntries({ reviewBody, atCap: false })), { repoRoot: root }),
    );
    const found = await load("### 🟡 Changes recommended\n\nActionable feedback in the body.");
    assert.equal(found.copilotBodyJudgeFile, copilotBodyJudgePath({ tmpRoot: path.join(root, "tmp"), repo: "owner/repo", pr: 266, headSha: found.currentHeadSha }));
    assert.deepEqual(JSON.parse(await readFile(found.copilotBodyJudgeFile, "utf8")), found.copilotBodyJudgeFinding);
    const cleared = await load("### 🟢 Approval recommended\n\nFindings: None");
    assert.equal(cleared.copilotBodyJudgeFinding, null);
    assert.equal(cleared.copilotBodyJudgeFile, null);
    await assert.rejects(readFile(found.copilotBodyJudgeFile, "utf8"), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a readOnly runtime neither writes nor removes the derived judge file", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dev-loops-body-judge-ro-"));
  try {
    await writeFile(path.join(root, ".devloops"), await readFile(path.join(capFixtureRepoRoot, ".devloops"), "utf8"), "utf8");
    const load = (reviewBody, readOnly) => loadPrGateCoordinationContext(
      { repo: "owner/repo", pr: 266 },
      buildMockRuntime(writeGhStub(null, pathAGhEntries({ reviewBody, atCap: false })), { repoRoot: root, readOnly }),
    );
    const body = "### 🟡 Changes recommended\n\nActionable feedback in the body.";
    const found = await load(body, true);
    const file = copilotBodyJudgePath({ tmpRoot: path.join(root, "tmp"), repo: "owner/repo", pr: 266, headSha: found.currentHeadSha });
    assert.equal(found.copilotBodyJudgeFile, null);
    await assert.rejects(readFile(file, "utf8"), { code: "ENOENT" });
    await load(body, false);
    await load("### 🟢 Approval recommended\n\nFindings: None", true);
    assert.ok(await readFile(file, "utf8"), "the stale file stays under readOnly");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ADR 0208 (#2462 slice 8): the PR 2976 shape. Cap round 4 found items, the fixer pass landed, no delta or cover record exists, and a blocked round 5 sits at the head.
// It returns the head and cap-round head the fixture uses.
async function seedCapFixedRepo(repoRoot, { headSha }) {
  initGitFixture(repoRoot, { branch: "main" });
  const capHead = "c".repeat(40);
  const findings = path.join(repoRoot, "tmp", "gate-findings", "owner-repo", "pr-10");
  await mkdir(findings, { recursive: true });
  const ledger = (head, verdict, i, list = []) => writeFile(path.join(findings, `draft_gate-${head}.json`), JSON.stringify({ repo: "owner/repo", pr: 10, gate: "draft_gate", headSha: head, verdict, loggedAt: `2026-11-0${i}T00:00:00.000Z`, findings: list }), "utf8");
  for (const [i, head] of ["1", "2", "3"].entries()) await ledger(head.repeat(40), "findings_present", i + 1);
  await ledger(capHead, "findings_present", 4);
  await ledger(headSha, "blocked", 5);
  return { headSha, capHead };
}

// threads: -1 seeds one gate thread whose login lookup fails, so the gate thread count is unreadable (-1).
const FIXTURE_PR_BODY = "## Objective\n\nShip.\n\n## In scope\n\n- x\n\n## Explicit non-goals\n\n- y\n\n## Acceptance criteria\n\n- [ ] x\n\n## Definition of done\n\n- [ ] tests pass\n\n## Open questions/risks\n\n- none\n";

async function capFixedDetectorEnv(tempDir, { isDraft, headSha, draftGateBody, files, threads = 0, resolvedThreads = [], threadFp, threadExtraFp, threadLogin = "dev-loops-gate[bot]", reviews = [], linkedIssueBody, failedLaterIssue = false, laterIssueBody, prBody = FIXTURE_PR_BODY, ci = { status: "COMPLETED", conclusion: "SUCCESS" } }) {
  const hasLaterIssue = failedLaterIssue || laterIssueBody !== undefined;
  const threadNodes = Array.from({ length: Math.abs(threads) }, (_, i) => ({ id: `PRRT_${i}`, isResolved: false, isOutdated: false, path: "src/scope.mjs", line: 4, comments: { nodes: [{ id: `PRRC_${i}`, databaseId: 9000 + i, body: `${buildFindingMarker({ fp: threadFp ?? String(i).repeat(16), severity: "question", angle: "scope", round: 1 })}\n**question** (\`scope\`): why?${threadExtraFp ? `\n${buildFindingMarker({ fp: threadExtraFp, severity: "question", angle: "scope", round: 1 })}` : ""}`, authorAssociation: "OWNER", author: { login: threadLogin, __typename: threadLogin.endsWith("[bot]") ? "Bot" : "User" } }] } }));
  return writeGhStub(tempDir, [
    {
      stdout: JSON.stringify({
        number: 10, state: "OPEN", isDraft, headRefOid: headSha, baseRefName: "main", mergeStateStatus: "CLEAN", ...(files ? { files: files.map((p) => ({ path: p })) } : {}),
        body: prBody,
        closingIssuesReferences: linkedIssueBody === undefined ? [] : [{ number: 900 }, ...(hasLaterIssue ? [{ number: 901 }] : [])], reviews, statusCheckRollup: [{ __typename: "CheckRun", ...ci }],
      }) + "\n",
    },
    { stdout: "{\"users\":[]}\n" },
    { stdout: jsonLine({ data: { repository: { pullRequest: { reviewThreads: { nodes: [...threadNodes, ...resolvedThreads], pageInfo: { hasNextPage: false } } } } } }) },
    ...(threads ? [threads < 0 ? { assertArgs: ["api", "user"], stdout: "", exitCode: 1, stderr: "HTTP 500" } : { assertArgs: ["api", "user"], stdout: jsonLine({ login: threadLogin }) }] : []),
    { stdout: jsonLine({ headRefOid: headSha }) },
    { stdout: jsonLine([[draftGateBody].flat().map((body, i) => ({ id: 11 + i, body, html_url: `https://example.test/comment/${11 + i}`, updated_at: "2026-05-31T20:00:00Z" }))]) },
    { stdout: "[]\n" },
    { assertArgContains: ["api", "--paginate", "--jq", 'event == "review_requested"'], stdout: "\n" },
    // The detector reads the review-request status before the linked issue body.
    ...(linkedIssueBody === undefined ? [] : [{ assertArgs: ["issue", "view", "900", "--repo", "owner/repo", "--json", "body"], ...(linkedIssueBody === null ? { stdout: "", exitCode: 1, stderr: "HTTP 502" } : { stdout: JSON.stringify({ body: linkedIssueBody }) + "\n" }) }]),
    ...(hasLaterIssue ? [{ assertArgs: ["issue", "view", "901", "--repo", "owner/repo", "--json", "body"], ...(failedLaterIssue ? { stdout: "", exitCode: 1, stderr: "HTTP 502" } : { stdout: JSON.stringify({ body: laterIssueBody }) + "\n" }) }] : []),
    // The decline-closed set resolves the gate login last, once the context holds a resolved marker thread.
    ...(resolvedThreads.length > 0 ? [{ assertArgs: ["api", "user"], stdout: jsonLine({ login: "dev-loops-gate[bot]" }) }] : []),
  ]);
}

// The cap round is reached, its act items are fixed and no clean draft_gate verdict exists at the head: the ready PR reads the draft gate as unsatisfied and reconciles it, with no cap-round exit.
test("detect-pr-gate-coordination-state: a ready PR past the cap with no clean draft_gate evidence reconciles the draft gate", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pr-gate-cap-no-clean-"));
  try {
    const headSha = "abc1234567".repeat(4);
    await seedCapFixedRepo(tempDir, { headSha });
    const body = renderGateReviewCommentBody({ gate: "draft_gate", headSha, verdict: "blocked", findingsSummary: "round_cap_reached", nextAction: "stop" });
    const env = await capFixedDetectorEnv(tempDir, { isDraft: false, headSha, draftGateBody: body });
    const result = await detectPrGateCoordinationState({ repo: "owner/repo", pr: 10 }, buildMockRuntime(env, { repoRoot: tempDir, evaluateEarlySurface: PASS_EARLY_SURFACE }));
    assert.equal(result.draftGateAlreadySatisfied, false);
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RECONCILE_DRAFT_GATE, result.reason);
    assert.equal(result.agentRemedy, undefined);
    assert.equal(result.blockedOn, undefined);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// Issue 2787 C11, issue 2937: a ci-failure, act-list or threads fixer plan hands back only { headSha }, so the ADR 0155 advisory check skips it; a review-body plan keeps the check.
for (const [source, advisory, requiredReads] of [["ci-failure", false, []], ["act-list", false, []], ["threads", false, []], ["review-body", true, []]]) test(`an active full ${source} plan with reads [${requiredReads.map((read) => read.kind)}] ${advisory ? "raises" : "raises no"} unverified_active_fixer advisory`, async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pr-gate-ci-failure-"));
  try {
    initGitFixture(tempDir);
    const head = "a".repeat(40);
    const fixerDir = path.join(tempDir, "tmp", "gate-fixer", "owner-repo", "pr-9");
    await mkdir(path.join(fixerDir, "f1-0000abcd"), { recursive: true });
    const workOrder = { role: "fixer", phase: "full", source, target: { repo: "owner/repo", pr: 9 }, headSha: head, outputRefs: [path.join(fixerDir, "f1-0000abcd", "fixer-disposition.json")], requiredReads };
    await writeFile(path.join(fixerDir, "fixer-emit-plan.json"), JSON.stringify({ workOrder, workOrderDigest: workOrderDigest(workOrder), executionIdentity: "f1-0000abcd" }));
    const result = await resolveFixerDispositionInput({ repo: "owner/repo", pr: 9, currentHeadSha: head, parsedThreads: { threads: [], comments: [] } }, { repoRoot: tempDir });
    if (advisory) assert.match(result.incomplete[0].failedStep, /^unverified_active_fixer/);
    else assert.equal(result, null);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("an active non-headOnly canonical plan with an unknown phase raises the unverified_active_fixer advisory instead of skipping the veto", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pr-gate-bogus-phase-"));
  try {
    initGitFixture(tempDir);
    const head = "a".repeat(40);
    const fixerDir = path.join(tempDir, "tmp", "gate-fixer", "owner-repo", "pr-9");
    await mkdir(path.join(fixerDir, "f1-0000abcd"), { recursive: true });
    const workOrder = { role: "fixer", phase: "bogus", source: "review-body", target: { repo: "owner/repo", pr: 9 }, headSha: head, outputRefs: [], requiredReads: [] };
    await writeFile(path.join(fixerDir, "fixer-emit-plan.json"), JSON.stringify({ workOrder, workOrderDigest: workOrderDigest(workOrder), executionIdentity: "f1-0000abcd" }));
    const result = await resolveFixerDispositionInput({ repo: "owner/repo", pr: 9, currentHeadSha: head, parsedThreads: { threads: [], comments: [] } }, { repoRoot: tempDir });
    assert.match(result.incomplete[0].failedStep, /^unverified_active_fixer/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("detect-pr-gate-coordination-state (#3080): a live current-head draft ledger at the cap round counts toward the round refusal", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pr-gate-live-round-"));
  try {
    const headSha = "abc1234567".repeat(4);
    await seedCapFixedRepo(tempDir, { headSha });
    const findings = path.join(tempDir, "tmp", "gate-findings", "owner-repo", "pr-10");
    await writeFile(path.join(findings, `draft_gate-${headSha}.json`), JSON.stringify({ repo: "owner/repo", pr: 10, gate: "draft_gate", headSha, verdict: "findings_present", loggedAt: "2026-11-05T00:00:00.000Z", findings: [{ severity: "medium", summary: "open act", judgeDisposition: "act", judgeFix: "fix it", file: "a.mjs", line: 1 }] }), "utf8");
    const body = renderGateReviewCommentBody({ gate: "draft_gate", headSha, verdict: "blocked", findingsSummary: "round_cap_reached", nextAction: "stop" });
    const env = await capFixedDetectorEnv(tempDir, { isDraft: true, headSha, draftGateBody: body });
    const result = await detectPrGateCoordinationState({ repo: "owner/repo", pr: 10 }, buildMockRuntime(env, { repoRoot: tempDir, evaluateEarlySurface: PASS_EARLY_SURFACE }));
    assert.equal(result.ok, true);
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, result.reason);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// GATE-EXEC-BASE-REFRESH: a draft PR with no gate evidence sits at run_draft_gate; the injected check decides staleness.
async function runBaseFreshnessFixture({ checkBaseFreshness, isDraft = true, withCleanDraftGate = false, withCleanPreApproval = false, capReached = false, staleClaim = false, readOnly = false, gitStatus = "", releaseAsyncRunnerOwnershipImpl, maxCopilotRounds = 0, copilotReviewedHead = false, prepare = async () => ({}), invoke = (runtime) => detectPrGateCoordinationState({ repo: "owner/repo", pr: 10 }, runtime) }) {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pr-gate-base-fresh-"));
  try {
    const { headSha = "abc1234567", threads = [] } = await prepare(tempDir);
    const cleanBody = renderGateReviewCommentBody({ gate: "draft_gate", headSha, verdict: "clean", findingsSummary: "no blocking issues found", nextAction: "mark ready for review" });
    const cleanPreApprovalBody = renderGateReviewCommentBody({ gate: "pre_approval_gate", headSha, verdict: "clean", findingsSummary: "no blocking issues found", nextAction: "await final approval" });
    const env = await writeGhStub(tempDir, [
      {
        stdout: JSON.stringify({
          number: 10, state: "OPEN", isDraft, baseRefName: "main", headRefOid: headSha, mergeStateStatus: "CLEAN",
          body: "## Objective\n\nShip.\n\n## In scope\n\n- x\n\n## Explicit non-goals\n\n- y\n\n## Acceptance criteria\n\n- [ ] x\n\n## Definition of done\n\n- [ ] tests pass\n\n## Open questions/risks\n\n- none\n",
          closingIssuesReferences: [],
          reviews: copilotReviewedHead ? [{ author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", commit: { oid: headSha }, submittedAt: "2026-05-31T20:01:00Z" }] : capReached ? ["1", "2", "3", "4", "5"].map((n, i) => ({ author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", commit: { oid: n.repeat(40) }, submittedAt: `2026-05-31T20:${String(i * 5).padStart(2, "0")}:00Z` })) : [],
          statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
        }) + "\n",
      },
      { stdout: "{\"users\":[]}\n" },
      { stdout: jsonLine({ data: { repository: { pullRequest: { reviewThreads: { nodes: threads, pageInfo: { hasNextPage: false } } } } } }) },
      { stdout: jsonLine({ headRefOid: headSha }) },
      { stdout: jsonLine(withCleanDraftGate ? [[{ id: 11, body: cleanBody, html_url: "https://example.test/comment/11", updated_at: "2026-05-31T20:00:00Z" }, ...(withCleanPreApproval ? [{ id: 12, body: cleanPreApprovalBody, html_url: "https://example.test/comment/12", updated_at: "2026-05-31T20:05:00Z" }] : [])]] : [[]]) },
      { stdout: "[]\n" },
      { stdout: "\n" },
    ]);
    // Issue 3341: pin the Copilot round cap to 0 so the routing here does not depend on the ambient .devloops cap.
    await writeFile(path.join(tempDir, ".devloops"), (await readFile(path.resolve(".devloops"), "utf8")).replace(/maxCopilotRounds: *\d+/, `maxCopilotRounds: ${maxCopilotRounds}`), "utf8");
    if (staleClaim) await claimRunnerOwnership({ repo: "owner/repo", pr: 10, runId: "run-stale", cwd: tempDir, now: "2000-01-01T00:00:00.000Z" });
    return await invoke(buildMockRuntime({ ...env, ...writeGitStub(tempDir, { stdout: gitStatus }) }, { repoRoot: tempDir, cwd: tempDir, evaluateEarlySurface: PASS_EARLY_SURFACE, checkBaseFreshness, readOnly, releaseAsyncRunnerOwnershipImpl }), tempDir);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

const STALE = { ok: false, error: "base_stale_integrate_first", base: "main", newerCommits: ["abc1 newer"], remedy: "REMEDY-TEXT" };

// Issue 3105 AC15: a fixture with a posted findings_present verdict at a stale draft head; `ledgers` maps a ledger file suffix to its findings and loggedAt.
async function actListFixture(ledgers, { nextAction = "fix", ledgerGate = "draft_gate" } = {}) {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pr-gate-act-list-"));
  initGitFixture(tempDir, { branch: "main" });
  const headSha = "abc1234567".repeat(4);
  const findingsDir = path.join(tempDir, "tmp", "gate-findings", "owner-repo", "pr-10");
  await mkdir(findingsDir, { recursive: true });
  for (const [suffix, { findings, verdict = "findings_present", loggedAt = "2026-11-16T00:00:00.000Z", specAuthority }] of Object.entries(ledgers)) {
    await writeSealed(path.join(findingsDir, `${ledgerGate}-${headSha}${suffix}.json`), JSON.stringify({ repo: "owner/repo", pr: 10, gate: ledgerGate, headSha, verdict, loggedAt, findings, specAuthority }));
  }
  const body = renderGateReviewCommentBody({ gate: "draft_gate", headSha, verdict: "findings_present", findingsSummary: "1 medium", nextAction });
  const detect = async (extra = {}, envExtra = {}, runtimeEnv = null) => {
    const runtime = buildMockRuntime(await capFixedDetectorEnv(tempDir, { isDraft: true, headSha, draftGateBody: body, ...envExtra }), { repoRoot: tempDir, evaluateEarlySurface: PASS_EARLY_SURFACE, checkBaseFreshness: async () => STALE });
    if (runtimeEnv) runtime.env = { ...runtime.env, ...runtimeEnv };
    return detectPrGateCoordinationState({ repo: "owner/repo", pr: 10, ...extra }, runtime);
  };
  const load = async (envExtra = {}) => loadPrGateCoordinationContext({ repo: "owner/repo", pr: 10 }, buildMockRuntime(await capFixedDetectorEnv(tempDir, { isDraft: true, headSha, draftGateBody: body, ...envExtra }), { repoRoot: tempDir, evaluateEarlySurface: PASS_EARLY_SURFACE, checkBaseFreshness: async () => STALE }));
  return { tempDir, headSha, findingsDir, detect, load };
}
const ACT ={ severity: "medium", summary: "fix x", file: "src/x.mjs", line: 3, judgeDisposition: "act" };
const BODY_ACT = { severity: "medium", summary: "PR body lacks non-goals", judgeDisposition: "act", remedyKind: "pr_body" };

for (const gate of ["draft_gate", "pre_approval_gate"]) {
  test(`${gate}: focus past the cap clears a security act but preserves an unrelated rejected high`, async () => {
    const security = { ...ACT, severity: "high", angle: "security" };
    const rejected = { ...ACT, severity: "high", summary: "unrelated", judgeDisposition: "reject" };
    for (const [findings, reasons] of [[[security], []], [[ACT, rejected], ["severity_disagreement"]]]) {
      const fixture = await actListFixture({ "": { findings } }, { ledgerGate: gate });
      try {
        const prior = "1".repeat(40);
        await writeSealed(path.join(fixture.findingsDir, `${gate}-${prior}.json`), JSON.stringify({ repo: "owner/repo", pr: 10, gate, headSha: prior, verdict: "findings_present", loggedAt: "2026-11-11T00:00:00.000Z", findings: [ACT] }));
        const list = await resolveDraftOpenActList({ repo: "owner/repo", pr: 10, currentHeadSha: fixture.headSha }, { repoRoot: fixture.tempDir, cap: 1, gate, operatorCleared: true });
        assert.equal(list.operatorCleared, true);
        assert.deepEqual(list.blockers.map((b) => b.reason), reasons);
      } finally { await rm(fixture.tempDir, { recursive: true, force: true }); }
    }
  });
}

test("3652: resolveDraftOpenActList drops deferred fingerprints and flags an all-deferred list", async () => {
  const second = { ...ACT, summary: "fix y", line: 9 };
  const fixture = await actListFixture({ "": { findings: [ACT, second] } });
  try {
    const context = { repo: "owner/repo", pr: 10, currentHeadSha: fixture.headSha };
    const [a, b] = [ACT, second].map(fingerprintFinding);
    assert.deepEqual(await resolveDraftOpenActList(context, { repoRoot: fixture.tempDir, cap: 0, deferred: new Set([a]) }), { headSha: fixture.headSha, openActCount: 1, blockers: [] });
    assert.deepEqual(await resolveDraftOpenActList(context, { repoRoot: fixture.tempDir, cap: 0, deferred: new Set([a, b]) }), { headSha: fixture.headSha, openActCount: 0, deferredAll: true, operatorClosed: true, blockers: [] });
  } finally { await rm(fixture.tempDir, { recursive: true, force: true }); }
});

const PENDING = { ...ACT, severity: "high", summary: "undecidable", line: 21, pendingHumanDecision: true };

for (const [label, findings, deferred, expected] of [
  ["a nit-only decidable list returns null at round 2", [{ ...ACT, severity: "nit" }, PENDING], [], null],
  ["one medium decidable item counts alone", [ACT, PENDING], [], 1],
  ["every decidable item operator-deferred routes the pending decision, never deferredAll", [ACT, PENDING], [ACT], "pending"],
]) {
  test(`3056: resolveDraftOpenActList leaves a pending human decision out: ${label}`, async () => {
    const fixture = await actListFixture({ "": { findings } });
    try {
      const prior = "1".repeat(40);
      await writeSealed(path.join(fixture.findingsDir, `draft_gate-${prior}.json`), JSON.stringify({ repo: "owner/repo", pr: 10, gate: "draft_gate", headSha: prior, verdict: "findings_present", loggedAt: "2026-11-13T00:00:00.000Z", findings: [] }));
      const context = { repo: "owner/repo", pr: 10, currentHeadSha: fixture.headSha };
      const result = await resolveDraftOpenActList(context, { repoRoot: fixture.tempDir, cap: 0, deferred: new Set(deferred.map(fingerprintFinding)) });
      if (expected === "pending") {
        assert.equal(result.openActCount, 1);
        assert.equal(result.deferredAll, undefined);
        assert.deepEqual(result.blockers.map((b) => b.reason), ["pending_human_decision"]);
      } else assert.deepEqual(result, expected === null ? null : { headSha: fixture.headSha, openActCount: expected, blockers: [] });
    } finally { await rm(fixture.tempDir, { recursive: true, force: true }); }
  });
}

test("3056: a body-only list beside a pending human decision routes to the operator, never to the converged post", async () => {
  const fixture = await actListFixture({ "": { findings: [BODY_ACT, PENDING] } });
  try {
    const list = await resolveDraftOpenActList({ repo: "owner/repo", pr: 10, currentHeadSha: fixture.headSha }, { repoRoot: fixture.tempDir, cap: 0 });
    assert.equal(list.bodyOnly, undefined);
    assert.deepEqual(list.blockers.map((b) => b.reason), ["pending_human_decision"]);
    const result = await fixture.detect();
    assert.equal(result.nextAction, "report_blocked");
    assert.equal(result.blockedOn, "operator_decision");
    assert.equal(result.agentRemedy, undefined);
    assert.ok(result.reason.includes("operator: answer the decision"));
  } finally { await rm(fixture.tempDir, { recursive: true, force: true }); }
});

test("3056: an answered spec at the same head releases the operator route to a new draft_gate round", async () => {
  const specDigest = `sha256:${"d".repeat(64)}`;
  const fixture = await actListFixture({ "": { findings: [BODY_ACT, PENDING], specAuthority: { specDigest } } });
  try {
    const context = { repo: "owner/repo", pr: 10, currentHeadSha: fixture.headSha };
    const open = await resolveDraftOpenActList({ ...context, currentSpecDigests: [specDigest] }, { repoRoot: fixture.tempDir, cap: 0 });
    assert.deepEqual(open.blockers.map((b) => b.reason), ["pending_human_decision"]);
    const result = await fixture.detect();
    assert.equal(result.nextAction, "run_draft_gate");
  } finally { await rm(fixture.tempDir, { recursive: true, force: true }); }
});

test("3056: a failed linked-issue read keeps the pending human decision on the operator route", async () => {
  const fixture = await actListFixture({ "": { findings: [BODY_ACT, PENDING], specAuthority: { specDigest: `sha256:${"d".repeat(64)}` } } });
  try {
    const result = await fixture.detect({}, { linkedIssueBody: null });
    assert.equal(result.nextAction, "report_blocked");
    assert.equal(result.blockedOn, "operator_decision");
    // The growth brake words the final reason on an unread issue, so the route itself is asserted on the loaded context.
    const list = await resolveDraftOpenActList(await fixture.load({ linkedIssueBody: null }), { repoRoot: fixture.tempDir, cap: 0 });
    assert.deepEqual(list?.blockers.map((b) => b.reason), ["pending_human_decision"]);
  } finally { await rm(fixture.tempDir, { recursive: true, force: true }); }
});

// A linked issue whose formal spec differs from the FIXTURE_PR_BODY spec.
const OTHER_ISSUE_BODY = "## Acceptance criteria\n\n- [ ] y\n\n## AC / DoD matrix\n\n| Criterion outcome | Required completion evidence |\n|---|---|\n| y holds | tests pass |\n\n## Non-goals\n\n- y\n";
const PR_SPEC_DIGEST = specDigestFromBody(FIXTURE_PR_BODY, { prDescription: true });
const editNonGoals = (body) => body.replace("- y\n", "- y\n- z\n");
const pendingFixture = (findings = [PENDING], gate = "draft_gate", specDigest = PR_SPEC_DIGEST) => actListFixture({ "": { findings, specAuthority: { specDigest } } }, { ledgerGate: gate });
const assertAsksOperator = (result) => {
  assert.equal(result.nextAction, "report_blocked", result.reason);
  assert.equal(result.blockedOn, "operator_decision", result.reason);
};

for (const [gate, isDraft] of [["draft_gate", true], ["pre_approval_gate", false]]) {
  test(`4832 ${gate}: an unchanged description spec keeps the decision open beside a linked issue with another spec`, async () => {
    const fixture = await pendingFixture([PENDING], gate);
    try {
      const posted = (name, verdict) => renderGateReviewCommentBody({ gate: name, headSha: fixture.headSha, verdict, findingsSummary: verdict, nextAction: "next" });
      const draftGateBody = isDraft ? posted(gate, "findings_present") : [posted("draft_gate", "clean"), posted(gate, "findings_present")];
      const result = await fixture.detect({}, { linkedIssueBody: OTHER_ISSUE_BODY, isDraft, draftGateBody });
      assertAsksOperator(result);
      assert.ok(result.reason.includes("operator: answer the decision"), result.reason);
    } finally { await rm(fixture.tempDir, { recursive: true, force: true }); }
  });
}

test("4832: a non-goals edit of the description answers the decision when the linked issue does not hold the recorded spec", async () => {
  const fixture = await pendingFixture();
  try {
    const result = await fixture.detect({}, { linkedIssueBody: OTHER_ISSUE_BODY, prBody: editNonGoals(FIXTURE_PR_BODY) });
    assert.equal(result.nextAction, "run_draft_gate", result.reason);
  } finally { await rm(fixture.tempDir, { recursive: true, force: true }); }
});

test("4832: with one spec in both texts, the decision stays open until the issue has the same non-goals edit", async () => {
  // One spec in both texts; the issue also holds the matrix that the refinement floor asks for.
  const copy = FIXTURE_PR_BODY.replace("- [ ] x", "- [ ] the route holds");
  const issueBody = `${copy}\n## AC / DoD matrix\n\n| Criterion outcome | Required completion evidence |\n|---|---|\n| the route holds | tests pass |\n`;
  const specDigest = specDigestFromBody(copy, { prDescription: true });
  assert.equal(specDigestFromBody(issueBody), specDigest);
  const fixture = await pendingFixture([PENDING], "draft_gate", specDigest);
  try {
    const prBody = editNonGoals(copy);
    assertAsksOperator(await fixture.detect({}, { linkedIssueBody: issueBody, prBody }));
    const result = await fixture.detect({}, { linkedIssueBody: editNonGoals(issueBody), prBody });
    assert.equal(result.nextAction, "run_draft_gate", result.reason);
  } finally { await rm(fixture.tempDir, { recursive: true, force: true }); }
});

test("4832: an edited linked issue keeps the operator route until the description copy is updated", async () => {
  const fixture = await pendingFixture([BODY_ACT, PENDING]);
  try {
    const stale = await fixture.detect({}, { linkedIssueBody: OTHER_ISSUE_BODY });
    assertAsksOperator(stale);
    for (const step of ["the agent", "`dev-loops-run --repo-root <checkout> scripts/github/edit-pr.mjs --repo owner/repo --pr 10 --sync-checklists`", "the same edit in the issue and in the description", "gate coordination again"]) {
      assert.ok(stale.reason.includes(step), `${step}: ${stale.reason}`);
    }
    const prBody = renderPrChecklistSections({ prBody: FIXTURE_PR_BODY, issueBody: OTHER_ISSUE_BODY, issue: 900 });
    const result = await fixture.detect({}, { linkedIssueBody: OTHER_ISSUE_BODY, prBody });
    assert.equal(result.nextAction, "run_draft_gate", result.reason);
  } finally { await rm(fixture.tempDir, { recursive: true, force: true }); }
});

test("4832: two linked issues keep the decision open", async () => {
  const fixture = await pendingFixture();
  try {
    const envExtra = { linkedIssueBody: OTHER_ISSUE_BODY, laterIssueBody: OTHER_ISSUE_BODY, prBody: editNonGoals(FIXTURE_PR_BODY) };
    const result = await fixture.detect({}, envExtra);
    assertAsksOperator(result);
    assert.ok(result.reason.includes("operator: answer the decision"), result.reason);
  } finally { await rm(fixture.tempDir, { recursive: true, force: true }); }
});

for (const [gate, isDraft] of [["draft_gate", true], ["pre_approval_gate", false]]) {
  test(`${gate}: closed decidable items beside a pending decision route to the operator until the spec changes`, async () => {
    const specDigest = `sha256:${"d".repeat(64)}`;
    const fixture = await actListFixture({ "": { findings: [ACT, PENDING], specAuthority: { specDigest } } }, { ledgerGate: gate });
    try {
      const context = { repo: "owner/repo", pr: 10, currentHeadSha: fixture.headSha };
      const options = { repoRoot: fixture.tempDir, cap: 0, gate, deferred: new Set([fingerprintFinding(ACT)]) };
      const list = await resolveDraftOpenActList({ ...context, currentSpecDigests: [specDigest] }, options);
      assert.equal(list.openActCount, 1);
      assert.deepEqual(list.blockers.map((b) => b.reason), ["pending_human_decision"]);
      assert.equal(await resolveDraftOpenActList({ ...context, currentSpecDigests: [`sha256:${"e".repeat(64)}`] }, options), null);
      const body = renderGateReviewCommentBody({ gate, headSha: fixture.headSha, verdict: "findings_present", findingsSummary: "1 medium", nextAction: "fix" });
      const focus = path.join(fixture.tempDir, "focus.json");
      await writeFile(focus, JSON.stringify({ items: [{ fingerprint: fingerprintFinding(ACT), decision: "defer" }] }), "utf8");
      // A failed linked-issue read keeps the recorded digest in force (see the case above).
      const route = await resolveDraftOpenActList(await fixture.load({ linkedIssueBody: null, isDraft, draftGateBody: body }), { repoRoot: fixture.tempDir, cap: 0, gate, deferred: options.deferred });
      assert.deepEqual(route.blockers.map((b) => b.reason), ["pending_human_decision"]);
      const result = await fixture.detect({ operatorFocusFile: focus }, { linkedIssueBody: null, isDraft, draftGateBody: body });
      assert.equal(result.nextAction, "report_blocked", result.reason);
      assert.equal(result.blockedOn, "operator_decision");
    } finally { await rm(fixture.tempDir, { recursive: true, force: true }); }
  });
}

test("3056: a pre_approval_gate list with a declined decidable item and a pending item routes the pending decision, never deferredAll", async () => {
  const fixture = await actListFixture({ "": { findings: [ACT, PENDING] } }, { ledgerGate: "pre_approval_gate" });
  try {
    const context = { repo: "owner/repo", pr: 10, currentHeadSha: fixture.headSha, resolvedGateThreads: resolvedGateThreadsOf([declinedThread(ACT)], "dev-loops-gate[bot]") };
    const list = await resolveDraftOpenActList(context, { repoRoot: fixture.tempDir, cap: 0, gate: "pre_approval_gate" });
    assert.equal(list.deferredAll, undefined);
    assert.equal(list.openActCount, 1);
    assert.deepEqual(list.blockers.map((b) => b.reason), ["pending_human_decision"]);
  } finally { await rm(fixture.tempDir, { recursive: true, force: true }); }
});

// A resolved gate thread of the fixture ledger's round (logged 2026-11-16); `repliedAt` is the resolving reply's time, `root` the root comment author.
const declinedThread = (finding, { root = "dev-loops-gate[bot]", repliedAt = "2026-11-17T00:00:00.000Z", isResolved = true, replier = "dev-loops-gate[bot]" } = {}) => ({
  id: "PRRT_d", isResolved, isOutdated: false, path: "src/x.mjs", line: 3,
  comments: { nodes: [
    { id: "PRRC_d1", databaseId: 8001, body: buildFindingMarker({ fp: fingerprintFinding(finding), severity: "medium", angle: "correctness", round: 1 }), author: root === null ? null : { login: root, __typename: "Bot" } },
    { id: "PRRC_d2", databaseId: 8002, body: "Not changed: does not reproduce.", createdAt: repliedAt, author: { login: replier, __typename: "Bot" } },
  ] },
});

test("3651: an act item whose gate thread the coordinator declined for this head's round counts as closed for routing", async () => {
  const fixture = await actListFixture({ "": { findings: [ACT] } });
  try {
    const context = { repo: "owner/repo", pr: 10, currentHeadSha: fixture.headSha, resolvedGateThreads: resolvedGateThreadsOf([declinedThread(ACT)], "dev-loops-gate[bot]") };
    assert.deepEqual(await resolveDraftOpenActList(context, { repoRoot: fixture.tempDir, cap: 0 }), { headSha: fixture.headSha, openActCount: 0, deferredAll: true, blockers: [] });
  } finally { await rm(fixture.tempDir, { recursive: true, force: true }); }
});

test("3651: a ready PR distinguishes an all-declined list from open pre_approval_gate items", async () => {
  const fixture = await actListFixture({ "": { findings: [ACT] } }, { ledgerGate: "pre_approval_gate" });
  try {
    const declined = { repo: "owner/repo", pr: 10, currentHeadSha: fixture.headSha, resolvedGateThreads: resolvedGateThreadsOf([declinedThread(ACT)], "dev-loops-gate[bot]") };
    assert.deepEqual(await resolveDraftOpenActList(declined, { repoRoot: fixture.tempDir, cap: 0, gate: "pre_approval_gate" }), { headSha: fixture.headSha, openActCount: 0, deferredAll: true, blockers: [] });
    assert.deepEqual(await resolveDraftOpenActList({ ...declined, resolvedGateThreads: [] }, { repoRoot: fixture.tempDir, cap: 0, gate: "pre_approval_gate" }), { headSha: fixture.headSha, openActCount: 1, blockers: [] });
  } finally { await rm(fixture.tempDir, { recursive: true, force: true }); }
});

test("3651: past the cap with an operator clear and every act item declined, the list is operatorClosed", async () => {
  const fixture = await actListFixture({ "": { findings: [ACT] } });
  try {
    for (const [i, c] of ["1", "2"].entries()) {
      const prior = c.repeat(40);
      await writeSealed(path.join(fixture.findingsDir, `draft_gate-${prior}.json`), JSON.stringify({ repo: "owner/repo", pr: 10, gate: "draft_gate", headSha: prior, verdict: "findings_present", loggedAt: `2026-11-1${i + 3}T00:00:00.000Z`, findings: [] }));
    }
    const context = { repo: "owner/repo", pr: 10, currentHeadSha: fixture.headSha, resolvedGateThreads: resolvedGateThreadsOf([declinedThread(ACT)], "dev-loops-gate[bot]") };
    assert.deepEqual(await resolveDraftOpenActList(context, { repoRoot: fixture.tempDir, cap: 2, operatorCleared: true }), { headSha: fixture.headSha, openActCount: 0, deferredAll: true, operatorClosed: true, blockers: [] });
  } finally { await rm(fixture.tempDir, { recursive: true, force: true }); }
});

test("3651: a thread closed before the round was logged, by a foreign author, without an author or unresolved leaves the act item open", async () => {
  const fixture = await actListFixture({ "": { findings: [ACT] } });
  try {
    const cases = [
      ["an earlier round's close", declinedThread(ACT, { repliedAt: "2026-11-15T00:00:00.000Z" })],
      ["a foreign root author", declinedThread(ACT, { root: "someone-else" })],
      ["a missing root author", declinedThread(ACT, { root: null })],
      ["a foreign-author reply after the round", declinedThread(ACT, { replier: "someone-else" })],
      ["an unresolved thread", declinedThread(ACT, { isResolved: false })],
    ];
    for (const [label, node] of cases) {
      const context = { repo: "owner/repo", pr: 10, currentHeadSha: fixture.headSha, resolvedGateThreads: resolvedGateThreadsOf([node], "dev-loops-gate[bot]") };
      assert.deepEqual(await resolveDraftOpenActList(context, { repoRoot: fixture.tempDir, cap: 0 }), { headSha: fixture.headSha, openActCount: 1, blockers: [] }, label);
    }
  } finally { await rm(fixture.tempDir, { recursive: true, force: true }); }
});

test("3651: the detector builds the decline-closed set from the live threads and names the clean post without an operator focus file", async () => {
  const fixture = await actListFixture({ "": { findings: [ACT] } });
  try {
    const env = await capFixedDetectorEnv(fixture.tempDir, { isDraft: true, headSha: fixture.headSha, draftGateBody: renderGateReviewCommentBody({ gate: "draft_gate", headSha: fixture.headSha, verdict: "findings_present", findingsSummary: "1 medium", nextAction: "fix" }), resolvedThreads: [declinedThread(ACT)] });
    const result = await detectPrGateCoordinationState({ repo: "owner/repo", pr: 10 }, buildMockRuntime(env, { repoRoot: fixture.tempDir, evaluateEarlySurface: PASS_EARLY_SURFACE, checkBaseFreshness: async () => STALE }));
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, result.reason);
    assert.match(result.agentRemedy.command, /gate upsert-verdict .*--verdict clean /);
    assert.doesNotMatch(result.agentRemedy.command, /--operator-focus-file/);
    assert.doesNotMatch(result.reason, /operator focus file/);
  } finally { await rm(fixture.tempDir, { recursive: true, force: true }); }
});

test("3749: one loadPrGateCoordinationContext run resolves the authenticated login once for every reader", async () => {
  const fixture = await actListFixture({ "": { findings: [ACT] } });
  try {
    const env = await capFixedDetectorEnv(fixture.tempDir, { isDraft: true, headSha: fixture.headSha, draftGateBody: renderGateReviewCommentBody({ gate: "draft_gate", headSha: fixture.headSha, verdict: "findings_present", findingsSummary: "1 medium", nextAction: "fix" }), threads: 1, resolvedThreads: [declinedThread(ACT)] });
    const runtime = buildMockRuntime(env, { repoRoot: fixture.tempDir, evaluateEarlySurface: PASS_EARLY_SURFACE, checkBaseFreshness: async () => STALE });
    let loginLookups = 0;
    const runChild = async (cmd, args, ...rest) => {
      if (cmd === "gh" && args[0] === "api" && args[1] === "user") loginLookups += 1;
      return runtime.runChild(cmd, args, ...rest);
    };
    const context = await loadPrGateCoordinationContext({ repo: "owner/repo", pr: 10 }, { ...runtime, runChild: useGhBridge(runChild) });
    assert.equal(context.resolvedGateThreads.length, 1, "the resolved marker thread reached the second login reader");
    assert.equal(loginLookups, 1);
    assert.equal(context.resolvedGateThreadsUnread, false);
    // A failed lookup is reported: the declined set was not read.
    const failing = buildMockRuntime(await capFixedDetectorEnv(fixture.tempDir, { isDraft: true, headSha: fixture.headSha, draftGateBody: "no verdict", resolvedThreads: [declinedThread(ACT)] }), { repoRoot: fixture.tempDir });
    const unread = await loadPrGateCoordinationContext({ repo: "owner/repo", pr: 10 }, { ...failing, runChild: useGhBridge(async (cmd, args, ...rest) => cmd === "gh" && args[0] === "api" && args[1] === "user" ? { code: 1, stdout: "", stderr: "HTTP 500" } : failing.runChild(cmd, args, ...rest)) });
    assert.deepEqual([unread.resolvedGateThreads, unread.resolvedGateThreadsUnread], [[], true]);
  } finally { await rm(fixture.tempDir, { recursive: true, force: true }); }
});

test("3652, 3577: a focus file that defers or rejects the only act item names the clean-verdict poster, not the fixer", async () => {
  for (const decision of ["Defer", "reject: keep Closes"]) {
    const fixture = await actListFixture({ "": { findings: [ACT] } });
    try {
      const focusFile = path.join(fixture.tempDir, "focus.json");
      await writeFile(focusFile, JSON.stringify({ items: [{ fingerprint: fingerprintFinding(ACT), decision }] }), "utf8");
      const result = await fixture.detect({ operatorFocusFile: focusFile });
      assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, result.reason);
      assert.match(result.agentRemedy.command, /gate upsert-verdict .*--verdict clean .*--operator-focus-file/);
    } finally { await rm(fixture.tempDir, { recursive: true, force: true }); }
  }
});

test("3652: a deferred locatable act item with its own open gate thread still names the clean-verdict poster", async () => {
  const fixture = await actListFixture({ "": { findings: [ACT] } });
  try {
    const focusFile = path.join(fixture.tempDir, "focus.json");
    const fingerprint = fingerprintFinding(ACT);
    await writeFile(focusFile, JSON.stringify({ items: [{ fingerprint, decision: "defer" }] }), "utf8");
    const result = await fixture.detect({ operatorFocusFile: focusFile }, { threads: 1, threadFp: fingerprint });
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, result.reason);
    assert.match(result.agentRemedy.command, /gate upsert-verdict .*--verdict clean .*--operator-focus-file/);
  } finally { await rm(fixture.tempDir, { recursive: true, force: true }); }
});

test("3652: a merged gate thread with a deferred and an undeferred fingerprint withholds the clean-verdict poster", async () => {
  const fixture = await actListFixture({ "": { findings: [ACT] } });
  try {
    const focusFile = path.join(fixture.tempDir, "focus.json");
    await writeFile(focusFile, JSON.stringify({ items: [{ fingerprint: fingerprintFinding(ACT), decision: "defer" }] }), "utf8");
    const result = await fixture.detect({ operatorFocusFile: focusFile }, { threads: 1, threadFp: fingerprintFinding(ACT), threadExtraFp: "20f6d24370c05022" });
    assert.doesNotMatch(result.agentRemedy?.command ?? "", /--verdict clean/);
  } finally { await rm(fixture.tempDir, { recursive: true, force: true }); }
});

test("3652 AC2: a focus item decided fix keeps the act item open and routes the fixer", async () => {
  const fixture = await actListFixture({ "": { findings: [ACT] } });
  try {
    const focusFile = path.join(fixture.tempDir, "focus.json");
    await writeFile(focusFile, JSON.stringify({ items: [{ fingerprint: fingerprintFinding(ACT), decision: "fix with remedy 1" }] }), "utf8");
    const result = await fixture.detect({ operatorFocusFile: focusFile });
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK, result.reason);
  } finally { await rm(fixture.tempDir, { recursive: true, force: true }); }
});

test("agentRemedy renders for the harness: bare under Pi, dev-loops-run under Claude Code", async () => {
  const fixture = await actListFixture({ "": { findings: [ACT] } });
  try {
    const pi = await fixture.detect({}, {}, { CLAUDECODE: "" });
    const claude = await fixture.detect({}, {}, { CLAUDECODE: "1" });
    assert.match(pi.agentRemedy.command, /^node <dev-loops-package-root>\/scripts\/loop\/emit-fixer-work-order\.mjs /);
    assert.match(claude.agentRemedy.command, /^dev-loops-run --repo-root <checkout> scripts\/loop\/emit-fixer-work-order\.mjs /);
  } finally { await rm(fixture.tempDir, { recursive: true, force: true }); }
});

// The PR 3234 shape: the open act list at a stale head goes to the fixer before base integration.
test("3105 AC15: the detector derives the open act list from the current-head ledger and routes the fixer before base integration", async () => {
  const fixture = await actListFixture({ "": { findings: [ACT] } });
  try {
    const result = await fixture.detect();
    assert.equal(result.ok, true);
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK, result.reason);
    assert.equal(result.agentRemedy.command, `node <dev-loops-package-root>/scripts/loop/emit-fixer-work-order.mjs --repo owner/repo --pr 10 --head-sha ${fixture.headSha} --phase full --act-list-file <judge-pass --out> --gate draft_gate --harness <claude|pi|codex>`);
  } finally {
    await rm(fixture.tempDir, { recursive: true, force: true });
  }
});

test("GATE-EXEC-CAP-BRAKES: a draft round forced by a base merge never counts, so the real round after it is the cap round the detector routes to the fixer", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-draft-forced-"));
  try {
    initGitFixture(dir, { branch: "main" });
    const git = (...a) => runGitFixture(dir, a).trim();
    const commit = async (file, msg) => { await writeFile(path.join(dir, file), msg, "utf8"); git("add", "-A"); git("commit", "-q", "-m", msg); return git("rev-parse", "HEAD"); };
    git("checkout", "-q", "-b", "pr");
    const h1 = await commit("b.txt", "b");
    git("checkout", "-q", "main");
    const main = await commit("c.txt", "c");
    git("checkout", "-q", "pr");
    git("merge", "-q", "--no-ff", "-m", "merge main", "main");
    const h2 = git("rev-parse", "HEAD");
    git("update-ref", "refs/remotes/origin/main", main);
    const h3 = await commit("d.txt", "d");
    const findingsDir = path.join(dir, "tmp", "gate-findings", "owner-repo", "pr-10");
    await mkdir(findingsDir, { recursive: true });
    for (const [head, day] of [[h1, 1], [h2, 2], [h3, 3]]) {
      await writeSealed(path.join(findingsDir, `draft_gate-${head}.json`), JSON.stringify({ repo: "owner/repo", pr: 10, gate: "draft_gate", headSha: head, verdict: "findings_present", loggedAt: `2026-11-0${day}T00:00:00.000Z`, findings: head === h3 ? [ACT] : [ACT, { ...ACT, summary: "fix y", line: 9 }] }));
    }
    const body = renderGateReviewCommentBody({ gate: "draft_gate", headSha: h3, verdict: "findings_present", findingsSummary: "1 medium", nextAction: "fix" });
    const result = await detectPrGateCoordinationState({ repo: "owner/repo", pr: 10 }, buildMockRuntime(await capFixedDetectorEnv(dir, { isDraft: true, headSha: h3, draftGateBody: body }), { repoRoot: dir, evaluateEarlySurface: PASS_EARLY_SURFACE, checkBaseFreshness: async () => STALE }));
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK, result.reason);
    assert.match(result.agentRemedy.command, new RegExp(`--head-sha ${h3} `));
    assert.deepEqual(await resolveDraftOpenActList({ repo: "owner/repo", pr: 10, currentHeadSha: h3, prData: { baseRefName: "main" } }, { repoRoot: dir, cap: 2 }), { headSha: h3, openActCount: 1, blockers: [] });
    assert.equal((await resolveDraftOpenActList({ repo: "owner/repo", pr: 10, currentHeadSha: h3 }, { repoRoot: dir, cap: 2 }))?.openActCount, 1, "without the PR base the raw round 3 is the first scoped round, which also routes to the fixer");
    assert.equal(await resolveDraftOpenActList({ repo: "owner/repo", pr: 10, currentHeadSha: h3 }, { repoRoot: dir, cap: 0 }).then((l) => l?.openActCount), 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("3105 AC15: a head-matching marker without a next action reruns the draft gate at the stale head", async () => {
  const fixture = await actListFixture({ "": { findings: [ACT] } }, { nextAction: "" });
  try {
    assert.equal((await fixture.detect()).nextAction, PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE);
  } finally { await rm(fixture.tempDir, { recursive: true, force: true }); }
});

test("3105 AC15: a legacy ledger with verdict clean and an open act item goes to the fixer", async () => {
  const fixture = await actListFixture({ "": { findings: [ACT], verdict: "clean" } });
  try {
    assert.equal((await fixture.detect()).nextAction, PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK);
  } finally { await rm(fixture.tempDir, { recursive: true, force: true }); }
});

test("3105 AC15 / 3611: an all-PR-body act list is a body-only list below the cap and at cap 0; a mixed list goes to the fixer", async () => {
  const body = await actListFixture({ "": { findings: [BODY_ACT] } });
  try {
    const context = { repo: "owner/repo", pr: 10, currentHeadSha: body.headSha };
    const expected = { headSha: body.headSha, openActCount: 1, blockers: [], bodyOnly: true };
    assert.deepEqual(await resolveDraftOpenActList(context, { repoRoot: body.tempDir, cap: 0 }), expected);
    assert.deepEqual(await resolveDraftOpenActList(context, { repoRoot: body.tempDir, cap: 4 }), expected);
    assert.equal(await resolveDraftOpenActList(context, { repoRoot: body.tempDir, cap: 1 }).then((l) => l?.bodyOnly), true);
  } finally { await rm(body.tempDir, { recursive: true, force: true }); }
  const mixed = await actListFixture({ "": { findings: [BODY_ACT, ACT] } });
  try {
    assert.equal((await mixed.detect()).nextAction, PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK);
  } finally { await rm(mixed.tempDir, { recursive: true, force: true }); }
});

test("3611: an all-PR-body act list is a body-only list through the scoped rounds and null past the ceiling", async () => {
  const fixture = await actListFixture({ "": { findings: [BODY_ACT] } });
  try {
    const context = { repo: "owner/repo", pr: 10, currentHeadSha: fixture.headSha };
    const prior = (c) => c.repeat(40);
    // Cap 1: the ledger at the head is round 2 (cap+1), then 3 (cap+2): both are scoped rounds below the ceiling.
    for (const c of ["1"]) await writeSealed(path.join(fixture.findingsDir, `draft_gate-${prior(c)}.json`), JSON.stringify({ repo: "owner/repo", pr: 10, gate: "draft_gate", headSha: prior(c), verdict: "findings_present", loggedAt: `2026-11-1${c}T00:00:00.000Z`, findings: [{ ...ACT, summary: "earlier" }] }));
    assert.equal((await resolveDraftOpenActList(context, { repoRoot: fixture.tempDir, cap: 1 }))?.bodyOnly, true, "round cap+1");
    await writeSealed(path.join(fixture.findingsDir, `draft_gate-${prior("2")}.json`), JSON.stringify({ repo: "owner/repo", pr: 10, gate: "draft_gate", headSha: prior("2"), verdict: "findings_present", loggedAt: "2026-11-12T00:00:00.000Z", findings: [{ ...ACT, summary: "earlier 2" }] }));
    assert.equal((await resolveDraftOpenActList(context, { repoRoot: fixture.tempDir, cap: 1 }))?.bodyOnly, true, "round cap+2");
    await writeSealed(path.join(fixture.findingsDir, `draft_gate-${prior("3")}.json`), JSON.stringify({ repo: "owner/repo", pr: 10, gate: "draft_gate", headSha: prior("3"), verdict: "findings_present", loggedAt: "2026-11-13T00:00:00.000Z", findings: [{ ...ACT, summary: "earlier 3" }] }));
    assert.equal(await resolveDraftOpenActList(context, { repoRoot: fixture.tempDir, cap: 1 }), null, "round cap+3 is past the ceiling");
  } finally { await rm(fixture.tempDir, { recursive: true, force: true }); }
});

test("3309: a base-only merge head keeps the cap-round body-only list of the cap head, a code merge does not", async () => {
  const fixture = await actListFixture({ "": { findings: [BODY_ACT] } });
  try {
    const merged = "fe".repeat(20);
    const context = { repo: "owner/repo", pr: 10, currentHeadSha: merged, prData: { baseRefName: "main" } };
    const seen = [];
    const merge = (result) => async (args) => { seen.push(args.fromHead); return result; };
    const list = await resolveDraftOpenActList(context, { repoRoot: fixture.tempDir, cap: 1, baseOnlyMerge: merge(true) });
    assert.deepEqual(list, { headSha: fixture.headSha, carriedToHead: merged, openActCount: 1, blockers: [], bodyOnly: true });
    assert.deepEqual(seen, [fixture.headSha]);
    // Merge-then-post: the detector's list plus the findings_present marker still at the cap head A name the post at the merge head (the marker never carries).
    const marker = { visible: true, headSha: fixture.headSha, verdict: "findings_present", contractComplete: true };
    const result = evaluatePrGateCoordination({ pr: 10, repo: "owner/repo", currentHeadSha: merged, prDraft: true, lifecycleState: "pr_draft", loopDisposition: "action_required", ciStatus: "success", mergeStateStatus: "CLEAN", mergeable: "MERGEABLE", draftGate: marker, draftGateMarker: marker, draftOpenActList: list });
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, result.reason);
    assert.match(result.agentRemedy.command, new RegExp(`--head-sha ${fixture.headSha} .*fixerCommit \\(${fixture.headSha}\\)`));
    assert.equal(await resolveDraftOpenActList(context, { repoRoot: fixture.tempDir, cap: 1, baseOnlyMerge: merge(false) }), null);
    // The production merge test fails on the unknown heads, so the empty answer counts as not read.
    let unread = false;
    assert.equal(await resolveDraftOpenActList(context, { repoRoot: fixture.tempDir, cap: 1, onUnread: () => { unread = true; } }), null);
    assert.equal(unread, true);
  } finally { await rm(fixture.tempDir, { recursive: true, force: true }); }
});

test("3691: a merges-only head after a decided round past the cap carries the round's act list with the operator clear, and only then", async () => {
  const fixture = await actListFixture({ "": { findings: [ACT] } });
  try {
    for (const [i, c] of ["1", "2"].entries()) {
      const prior = c.repeat(40);
      await writeSealed(path.join(fixture.findingsDir, `draft_gate-${prior}.json`), JSON.stringify({ repo: "owner/repo", pr: 10, gate: "draft_gate", headSha: prior, verdict: "findings_present", loggedAt: `2026-11-1${i + 3}T00:00:00.000Z`, findings: [] }));
    }
    const merged = "fe".repeat(20);
    const context = { repo: "owner/repo", pr: 10, currentHeadSha: merged, prData: { baseRefName: "main" } };
    const seen = [];
    const stub = (result) => async (args) => { seen.push(args.fromHead); return result; };
    const resolve = (extra) => resolveDraftOpenActList(context, { repoRoot: fixture.tempDir, cap: 2, operatorCleared: true, baseOnlyMerge: stub(false), ...extra });
    assert.deepEqual(await resolve({ baseMergeRound: stub(true) }), { headSha: fixture.headSha, carriedToHead: merged, openActCount: 1, blockers: [], operatorCleared: true });
    assert.ok(seen.every((from) => from === fixture.headSha));
    // No merges-only round (a non-merge commit since the round head, or a merge that does not advance the base): the new round stands.
    assert.equal(await resolve({ baseMergeRound: stub(false) }), null);
    // A git error in the merges-only test reaches the caller, so the empty answer counts as not read.
    let unread = false;
    assert.equal(await resolve({ baseMergeRound: async ({ onUnread }) => { onUnread(); return false; }, onUnread: () => { unread = true; } }), null);
    assert.equal(unread, true);
    // The operator has not decided the list: the forced round stands.
    assert.equal(await resolve({ operatorCleared: false, baseMergeRound: stub(true) }), null);
    // Below the cap the list is not carried.
    assert.equal(await resolve({ cap: 4, baseMergeRound: stub(true) }), null);
    // A head with a ledger of its own keeps its own list.
    assert.deepEqual(await resolveDraftOpenActList({ ...context, currentHeadSha: fixture.headSha }, { repoRoot: fixture.tempDir, cap: 2, operatorCleared: true, baseMergeRound: stub(true) }), { headSha: fixture.headSha, openActCount: 1, blockers: [], operatorCleared: true });
  } finally { await rm(fixture.tempDir, { recursive: true, force: true }); }
});

// Issue 3691: a real conflicted merge (resolved by hand) follows the decided round head by merges only, so the cap brakes read that round's facts and the focus decisions clear them.
test("3691: resolveCapBrakes reads the latest round at a ledgerless conflicted-merge head, and keeps its result for the other four inputs", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cap-brakes-conflicted-"));
  try {
    const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined } }).trim();
    const commit = async (file, msg) => { await writeFile(path.join(dir, file), msg, "utf8"); git("add", "-A"); git("commit", "-q", "-m", msg); return git("rev-parse", "HEAD"); };
    git("init", "-q", "-b", "main");
    // The ledgers and focus files stay untracked, so no commit or checkout removes them.
    await writeFile(path.join(dir, ".git", "info", "exclude"), "tmp/\n*.json\n", "utf8");
    await commit("a.txt", "a");
    git("checkout", "-q", "-b", "pr");
    const round = await commit("a.txt", "pr side");
    git("checkout", "-q", "main");
    const main = await commit("a.txt", "main side");
    git("update-ref", "refs/remotes/origin/main", main);
    git("checkout", "-q", "pr");
    assert.throws(() => git("merge", "-q", "--no-ff", "-m", "merge main", "main"), "the merge conflicts");
    await writeFile(path.join(dir, "a.txt"), "resolved", "utf8");
    git("add", "-A");
    git("commit", "-q", "--no-edit");
    const merged = git("rev-parse", "HEAD");
    const act = (k) => ({ severity: "medium", angle: "correctness", summary: `defect ${k}`, files: [`src/${k}.mjs`], line: 1, judgeDisposition: "act", judgeTitle: `defect ${k}`, judgeFix: "fix it" });
    const ledger = async (head, day) => {
      const file = path.join(dir, "tmp", "gate-findings", "owner-repo", "pr-10", `draft_gate-${head}.json`);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, JSON.stringify({ repo: "owner/repo", pr: 10, gate: "draft_gate", headSha: head, verdict: "findings_present", loggedAt: `2026-11-0${day}T00:00:00.000Z`, findings: ["a", "b"].map(act) }), "utf8");
    };
    await ledger(round, 1);
    const ctx = (head) => ({ repo: "owner/repo", pr: 10, currentHeadSha: head, prData: { isDraft: true, baseRefName: "main" } });
    const brakes = (head, operatorFocusFile) => resolveCapBrakes(ctx(head), { repoRoot: dir, config: { version: 1 }, operatorFocusFile });
    const fingerprints = (await brakes(round)).items.map((item) => item.slice(0, 16));
    const focus = async (fps, name) => { const f = path.join(dir, name); await writeFile(f, JSON.stringify({ items: fps.map((fingerprint) => ({ fingerprint, decision: "fix it" })) }), "utf8"); return f; };
    const full = await focus(fingerprints, "full.json");
    const carried = await brakes(merged, full);
    assert.deepEqual(carried.items, (await brakes(round)).items);
    assert.equal(carried.operatorCleared, true);
    assert.equal(carried.round, 1, "the merge-forced head does not count");
    // A focus file that misses one fingerprint clears nothing, and an undecided merges-only head keeps the forced round.
    assert.equal(await brakes(merged, await focus(fingerprints.slice(0, 1), "partial.json")), null);
    assert.equal(await brakes(merged), null);
    // A "no" from git reports no failed read; a base ref that git cannot resolve does.
    for (const [baseRefName, expected] of [["main", 0], ["missing", 1]]) {
      let unreadCalls = 0;
      await resolveCapBrakes({ ...ctx(merged), prData: { isDraft: true, baseRefName } }, { repoRoot: dir, config: { version: 1 }, onUnread: () => { unreadCalls += 1; } });
      assert.equal(unreadCalls, expected, baseRefName);
    }
    // A non-merge commit since the round head: no merges-only round, so no facts.
    git("checkout", "-q", "-b", "later", merged);
    const later = await commit("own.txt", "own change");
    assert.equal(await brakes(later, full), null);
    // A merge of the already merged main after a round at `merged` does not advance the merged base: no merges-only round.
    await ledger(merged, 2);
    const remerge = git("commit-tree", `${merged}^{tree}`, "-p", merged, "-p", "main", "-m", "re-merge main");
    await access(full);
    assert.equal((await brakes(merged, full)).operatorCleared, true, "the round head itself is carried");
    assert.equal(await brakes(remerge, full), null);
    // A head with a ledger of its own keeps its own facts.
    await ledger(later, 3);
    assert.equal((await brakes(later, full)).items.length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Issue 3691 (GATE-EXEC-CAP-BRAKES): the once-per-set rule is deleted, so a repeated act set is cleared by a full focus file at the round head and at a merges-only head.
test("3691: a repeated act set reports no notClearable fact, and a full focus file clears it at the round head and at a ledgerless merges-only head", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cap-brakes-held-"));
  try {
    const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined } }).trim();
    const commit = async (file, msg) => { await writeFile(path.join(dir, file), msg, "utf8"); git("add", "-A"); git("commit", "-q", "-m", msg); return git("rev-parse", "HEAD"); };
    git("init", "-q", "-b", "main");
    await writeFile(path.join(dir, ".git", "info", "exclude"), "tmp/\n*.json\n", "utf8");
    await commit("a.txt", "a");
    git("checkout", "-q", "-b", "pr");
    const rounds = [];
    for (const n of [1, 2, 3, 4]) rounds.push(await commit(`r${n}.txt`, `round ${n}`));
    git("checkout", "-q", "main");
    const main = await commit("b.txt", "main side");
    git("update-ref", "refs/remotes/origin/main", main);
    git("checkout", "-q", "pr");
    git("merge", "-q", "--no-ff", "-m", "merge main", "main");
    const merged = git("rev-parse", "HEAD");
    const act = (k) => ({ severity: "medium", angle: "correctness", summary: `defect ${k}`, files: [`src/${k}.mjs`], line: 1, judgeDisposition: "act", judgeTitle: `defect ${k}`, judgeFix: "fix it" });
    for (const [i, head] of rounds.entries()) {
      const file = path.join(dir, "tmp", "gate-findings", "owner-repo", "pr-10", `pre_approval_gate-${head}.json`);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, JSON.stringify({ repo: "owner/repo", pr: 10, gate: "pre_approval_gate", headSha: head, verdict: "findings_present", loggedAt: `2026-11-0${i + 1}T00:00:00.000Z`, findings: ["a", "b"].map(act) }), "utf8");
    }
    const brakes = (head, operatorFocusFile) => resolveCapBrakes({ repo: "owner/repo", pr: 10, currentHeadSha: head, prData: { isDraft: false, baseRefName: "main" } }, { repoRoot: dir, config: { version: 1 }, operatorFocusFile });
    const facts = await brakes(rounds.at(-1));
    const full = path.join(dir, "full.json");
    await writeFile(full, JSON.stringify({ items: facts.items.map((item) => ({ fingerprint: item.slice(0, 16), decision: "fix it" })) }), "utf8");
    const atHead = await brakes(rounds.at(-1), full);
    assert.equal(atHead.notClearable, undefined, "no once-per-set fact");
    assert.equal(atHead.operatorCleared, true);
    const carried = await brakes(merged, full);
    assert.equal(carried.operatorCleared, true, "the merges-only head carries the decided round");
    assert.equal(carried.round, atHead.round, "a merge-forced head is the same round");
    assert.equal(await brakes(merged), null, "an undecided merges-only head keeps the forced round");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("3611: a base-only merge head carries the body-only list below the cap (round 2 of cap 4)", async () => {
  const fixture = await actListFixture({ "": { findings: [BODY_ACT] } });
  try {
    const prior = "1".repeat(40);
    await writeSealed(path.join(fixture.findingsDir, `draft_gate-${prior}.json`), JSON.stringify({ repo: "owner/repo", pr: 10, gate: "draft_gate", headSha: prior, verdict: "findings_present", loggedAt: "2026-11-15T00:00:00.000Z", findings: [] }));
    const merged = "fe".repeat(20);
    const context = { repo: "owner/repo", pr: 10, currentHeadSha: merged, prData: { baseRefName: "main" } };
    const list = await resolveDraftOpenActList(context, { repoRoot: fixture.tempDir, cap: 4, baseOnlyMerge: async () => true });
    assert.deepEqual(list, { headSha: fixture.headSha, carriedToHead: merged, openActCount: 1, blockers: [], bodyOnly: true });
  } finally { await rm(fixture.tempDir, { recursive: true, force: true }); }
});

test("3309: the base-only merge carry reads the cap head's live ledger, never a retained all-PR-body round under a mixed live round", async () => {
  const fixture = await actListFixture({
    ".round-3": { findings: [BODY_ACT], loggedAt: "2026-11-15T00:00:00.000Z" },
    "": { findings: [BODY_ACT, ACT], loggedAt: "2026-11-16T00:00:00.000Z" },
  });
  try {
    const context = { repo: "owner/repo", pr: 10, currentHeadSha: "fe".repeat(20), prData: { baseRefName: "main" } };
    assert.equal(await resolveDraftOpenActList(context, { repoRoot: fixture.tempDir, cap: 2, baseOnlyMerge: async () => true }), null);
  } finally { await rm(fixture.tempDir, { recursive: true, force: true }); }
});

test("3309: the base-only merge carry picks the newest prior head, so an older all-PR-body head never wins and a mixed newest head carries nothing", async () => {
  const olderHead = "dc".repeat(20);
  for (const { name, newest, expected } of [
    { name: "all-PR-body", newest: [BODY_ACT], expected: "newest" },
    { name: "mixed", newest: [BODY_ACT, ACT], expected: null },
  ]) {
    const fixture = await actListFixture({ "": { findings: newest, loggedAt: "2026-11-16T00:00:00.000Z" } });
    try {
      await writeSealed(path.join(fixture.findingsDir, `draft_gate-${olderHead}.json`), JSON.stringify({ repo: "owner/repo", pr: 10, gate: "draft_gate", headSha: olderHead, verdict: "findings_present", loggedAt: "2026-11-15T00:00:00.000Z", findings: [BODY_ACT] }));
      const context = { repo: "owner/repo", pr: 10, currentHeadSha: "fe".repeat(20), prData: { baseRefName: "main" } };
      // Two completed rounds (older head, then newest head): the newest head is the cap round.
      const list = await resolveDraftOpenActList(context, { repoRoot: fixture.tempDir, cap: 2, baseOnlyMerge: async () => true });
      assert.equal(list?.headSha ?? null, expected === "newest" ? fixture.headSha : null, name);
    } finally { await rm(fixture.tempDir, { recursive: true, force: true }); }
  }
});

// #3309: the cap-round body-only list carries every blocker the body-only poster refuses (isBlockedActItem), so coordination never names a refused remedy.
test("3309: a cap-round all-PR-body act list blocks on a high item with a judgeFix and on a security-angle item", async () => {
  const resolve = async (findings) => {
    const fixture = await actListFixture({ "": { findings } });
    try {
      return await resolveDraftOpenActList({ repo: "owner/repo", pr: 10, currentHeadSha: fixture.headSha }, { repoRoot: fixture.tempDir, cap: 1 });
    } finally { await rm(fixture.tempDir, { recursive: true, force: true }); }
  };
  const clean = await resolve([BODY_ACT]);
  assert.deepEqual({ bodyOnly: clean?.bodyOnly, blockers: clean?.blockers }, { bodyOnly: true, blockers: [] });
  for (const item of [{ ...BODY_ACT, severity: "high", judgeFix: "edit the body" }, { ...BODY_ACT, angle: "security" }]) {
    const result = await resolve([item]);
    assert.equal(result?.bodyOnly, true);
    assert.equal(result.blockers.length, 1, JSON.stringify(item));
  }
});

// The live ledger is the current head's latest round, even when a retained same-head round sorts after it by loggedAt.
test("3105 AC15: the act list comes from the current head's live ledger, never a retained earlier round", async () => {
  const later = "2026-11-17T00:00:00.000Z";
  const closed = await actListFixture({ "": { findings: [], verdict: "clean" }, ".round-1": { findings: [ACT], loggedAt: later } });
  try {
    assert.equal(await resolveDraftOpenActList({ repo: "owner/repo", pr: 10, currentHeadSha: closed.headSha }, { repoRoot: closed.tempDir, cap: 0 }), null);
  } finally { await rm(closed.tempDir, { recursive: true, force: true }); }
  const open = await actListFixture({ "": { findings: [ACT, { ...ACT, line: 9 }] }, ".round-1": { findings: [], verdict: "clean", loggedAt: later } });
  try {
    assert.deepEqual(await resolveDraftOpenActList({ repo: "owner/repo", pr: 10, currentHeadSha: open.headSha }, { repoRoot: open.tempDir, cap: 0 }), { headSha: open.headSha, openActCount: 2, blockers: [] });
  } finally { await rm(open.tempDir, { recursive: true, force: true }); }
});

test("3105 AC15: a hand-edited sealed ledger at the current head throws OUT_OF_BAND_WRITE", async () => {
  const fixture = await actListFixture({ "": { findings: [ACT] } });
  try {
    const file = path.join(fixture.findingsDir, `draft_gate-${fixture.headSha}.json`);
    await writeFile(file, (await readFile(file, "utf8")).replace("fix x", "fix y"));
    await assert.rejects(resolveDraftOpenActList({ repo: "owner/repo", pr: 10, currentHeadSha: fixture.headSha }, { repoRoot: fixture.tempDir, cap: 0 }), (error) => error.code === OUT_OF_BAND_WRITE && error.file.endsWith(path.relative(fixture.tempDir, file)));
    await assert.rejects(fixture.detect(), (error) => error.code === OUT_OF_BAND_WRITE);
  } finally {
    await rm(fixture.tempDir, { recursive: true, force: true });
  }
});

// Issue 3105 AC15: at the cap round, a high act item without a judgeFix is a named human decision, so the act list keeps report_blocked.
// `priorRounds` closed ledgers precede the current head's ledger, so the current head's round is priorRounds + 1.
async function detectCapFixture({ cap, priorRounds, finding, extraFindings = [], twice = false, priorActs = 3, verdict = "findings_present" }) {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pr-gate-act-list-cap-"));
  try {
    initGitFixture(tempDir, { branch: "main" });
    await writeFile(path.join(tempDir, ".devloops.json"), JSON.stringify({ version: 1, gates: { draft: { maxReviewRounds: cap } } }));
    const headSha = "abc1234567".repeat(4);
    const findings = path.join(tempDir, "tmp", "gate-findings", "owner-repo", "pr-10");
    await mkdir(findings, { recursive: true });
    const ledger = (head, loggedAt, list) => writeFile(path.join(findings, `draft_gate-${head}.json`), JSON.stringify({ repo: "owner/repo", pr: 10, gate: "draft_gate", headSha: head, verdict: "findings_present", loggedAt, findings: list }), "utf8");
    for (let i = 1; i <= priorRounds; i += 1) await ledger(String(i).repeat(40), `2026-11-15T00:0${i}:00.000Z`, [{ severity: "medium", summary: `round ${i}`, file: "src/a.mjs", line: 1, judgeDisposition: "act", judgeFix: "fix a" }, { severity: "medium", summary: `round ${i} other`, file: "src/b.mjs", line: 2, judgeDisposition: "act", judgeFix: "fix b" }, { severity: "medium", summary: `round ${i} third`, file: "src/c.mjs", line: 3, judgeDisposition: "act", judgeFix: "fix c" }].slice(0, priorActs)); // `priorActs` sets the act count of each prior round
    await ledger(headSha, "2026-11-16T00:00:00.000Z", [{ file: "src/x.mjs", line: 3, judgeDisposition: "act", ...finding }, ...extraFindings]);
    const body = renderGateReviewCommentBody({ gate: "draft_gate", headSha, verdict, findingsSummary: "1 finding", nextAction: "fix" });
    const env = await capFixedDetectorEnv(tempDir, { isDraft: true, headSha, draftGateBody: body });
    const detect = () => detectPrGateCoordinationState({ repo: "owner/repo", pr: 10 }, buildMockRuntime(env, { repoRoot: tempDir, evaluateEarlySurface: PASS_EARLY_SURFACE }));
    const first = await detect();
    // `twice` reruns the detector on the same fixture directory, so the second run sees any state the first wrote.
    return twice ? [first, await detect()] : first;
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

test("3105 AC15: a security high act item past the cap round reports blocked on an operator decision, and a non-security high goes to the fixer", async () => {
  for (const priorRounds of [2, 3]) {
    // The poster composes blocked for a round with a security-floor blocker, and a findings_present post at the same head takes the same exit.
    for (const verdict of ["blocked", "findings_present"]) {
      const result = await detectCapFixture({ cap: 2, priorRounds, verdict, finding: { severity: "high", angle: "threat-model", summary: "decide the auth model", judgeFix: "add the check" } });
      assert.equal(result.ok, true);
      assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, result.reason);
      assert.equal(result.blockedOn, "operator_decision");
      assert.match(result.reason, /decide the auth model/);
      assert.match(result.reason, /Open act fingerprints: [0-9a-f]+/);
    }
    const other = await detectCapFixture({ cap: 2, priorRounds, finding: { severity: "high", angle: "holistic", summary: "decide the auth model" } });
    assert.equal(other.nextAction, PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK, other.reason);
  }
  // At the cap round itself the floor does not apply yet, and a high without a judgeFix goes to the fixer.
  const atCap = await detectCapFixture({ cap: 2, priorRounds: 1, finding: { severity: "high", angle: "threat-model", summary: "decide the auth model" } });
  assert.equal(atCap.nextAction, PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK, atCap.reason);
});

// Pins the round offset: the cap round is the one at which a high without judgeFix blocks.
test("3105 AC15: a high act item goes to the fixer at the cap round with judgeFix and one round below the cap without it", async () => {
  for (const { cap, finding } of [
    { cap: 2, finding: { severity: "high", summary: "fix the auth check", judgeFix: "add the check" } },
    { cap: 3, finding: { severity: "high", summary: "decide the auth model" } },
  ]) {
    const result = await detectCapFixture({ cap, priorRounds: 1, finding });
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK, result.reason);
  }
});

// The two scoped rounds route to the fixer; the emitter refuses every act list past the ceiling (round_cap_reached), so no fixer route follows it.
test("3105 AC15: the scoped rounds cap+1 and cap+2 route to the fixer, and a round past the ceiling keeps the refusal", async () => {
  for (const priorRounds of [2, 3]) {
    const result = await detectCapFixture({ cap: 2, priorRounds, finding: { severity: "medium", summary: "fix x", judgeFix: "fix x" } });
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK, result.reason);
    assert.match(result.agentRemedy?.command ?? "", /emit-fixer-work-order/);
  }
  const result = await detectCapFixture({ cap: 2, priorRounds: 4, finding: { severity: "medium", summary: "fix x", judgeFix: "fix x" } });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, result.reason);
  assert.match(result.reason, /round_cap_reached/);
  assert.doesNotMatch(result.agentRemedy?.command ?? "", /emit-fixer-work-order/);
});

// A round of PR-body items only has no fixer route; the refusal names the ADR 0271 body-only converged post.
test("3309: a cap-round act list of PR-body items only names the body-only converged post", async () => {
  const result = await detectCapFixture({ cap: 2, priorRounds: 1, finding: { ...BODY_ACT, file: undefined, severity: "low" } });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, result.reason);
  assert.match(result.agentRemedy?.command ?? "", /gate upsert-verdict .*--converged-json/);
  assert.doesNotMatch(result.agentRemedy?.command ?? "", /emit-fixer-work-order/);
});

// Issue 3611 (ADR 0332): the same route applies below the cap and at cap 0; run_draft_gate is forbidden and the detector is stable on a rerun.
test("3611: a below-cap and a cap-0 all-PR-body act list routes to the body-only post, never run_draft_gate", async () => {
  const finding = { ...BODY_ACT, file: undefined };
  for (const { cap, priorRounds } of [{ cap: 4, priorRounds: 1 }, { cap: 0, priorRounds: 0 }]) {
    const [first, second] = await detectCapFixture({ cap, priorRounds, finding, extraFindings: [{ ...BODY_ACT, severity: "low", summary: "PR body lacks a validation section" }], twice: true });
    assert.equal(first.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, first.reason);
    assert.equal(second.nextAction, first.nextAction);
    assert.deepEqual(second.agentRemedy, first.agentRemedy);    assert.ok(first.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE));
    assert.ok(!first.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE));
    assert.match(first.agentRemedy?.command ?? "", /gate upsert-verdict .*bodyOnly: true/);
    assert.match(first.agentRemedy?.summary ?? "", /edit-pr\.mjs/);
    assert.match(first.reason, /at or below the round cap[^]*ADR 0271[^]*ADR 0332/);
  }
});

// Issue 3611 (ADR 0332): equal prior and current act counts trip no brake, so a blocker-free all-PR-body list gets the body-only route.
test("3611: equal act counts with an all-PR-body act list still return the body-only agentRemedy", async () => {
  const finding = { ...BODY_ACT, file: undefined };
  const result = await detectCapFixture({ cap: 4, priorRounds: 1, priorActs: 2, finding, extraFindings: [{ ...BODY_ACT, severity: "low", summary: "PR body lacks a validation section" }] });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, result.reason);
  assert.doesNotMatch(result.reason, /did not shrink|round_cap_reached/);
  assert.match(result.agentRemedy?.command ?? "", /gate upsert-verdict .*bodyOnly: true/);
});

test("3611: a below-cap all-PR-body act list with a high item reports blocked on an operator decision", async () => {
  const result = await detectCapFixture({ cap: 4, priorRounds: 1, finding: { ...BODY_ACT, file: undefined, severity: "high", summary: "decide the auth model" } });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, result.reason);
  assert.equal(result.blockedOn, "operator_decision");
  assert.equal(result.agentRemedy, undefined);
  assert.match(result.reason, /names a human decision/);
  assert.doesNotMatch(result.reason, /Round N\+1 never runs/);
});

// The emitter refuses a nit-only act list outside draft round 1 (low_floor), so no fixer route follows it.
test("3105 AC15: a nit-only act list in draft round 2 keeps the earlier routing", async () => {
  const result = await detectCapFixture({ cap: 4, priorRounds: 1, finding: { severity: "nit", summary: "rename x" } });
  assert.notEqual(result.nextAction, PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK, result.reason);
});

const PRE_APPROVAL_FIXTURE = { isDraft: false, withCleanDraftGate: true, capReached: true };

describe("GATE-EXEC-BASE-REFRESH coordination", () => {
  const TERMINAL_FIXTURE = { isDraft: false, withCleanDraftGate: true, withCleanPreApproval: true, capReached: true, checkBaseFreshness: async () => ({ ok: true, status: "base_current", base: "main" }) };
  const TARGET = { repo: "owner/repo", pr: 10 };
  const claimAsLane = async (runtime, cwd) => {
    await claimRunnerOwnership({ ...TARGET, runId: "run-lane", cwd });
    runtime.env = { ...runtime.env, DEVLOOPS_RUN_ID: "run-lane" };
  };
  const claimHolder = async (cwd) => (await loadRunnerCoordinationState({ ...TARGET, cwd })).state.activeRun?.runId ?? null;

  it("a direct call returns the final action and leaves the claim unchanged; the command releases it", async () => {
    await runBaseFreshnessFixture({ ...TERMINAL_FIXTURE, invoke: async (runtime, cwd) => {
      await claimAsLane(runtime, cwd);
      const result = await detectPrGateCoordinationState(TARGET, runtime);
      assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.AWAIT_FINAL_HUMAN_APPROVAL, result.reason);
      assert.equal(await claimHolder(cwd), "run-lane");
    } });
    await runBaseFreshnessFixture({ ...TERMINAL_FIXTURE, invoke: async (runtime, cwd) => {
      await claimAsLane(runtime, cwd);
      await runCommand(TARGET, runtime);
      assert.equal(await claimHolder(cwd), null);
    } });
  });

  it("a read-only call changes no file, no GitHub state and no claim", async () => {
    await runBaseFreshnessFixture({ ...TERMINAL_FIXTURE, invoke: async (runtime, cwd) => {
      await claimAsLane(runtime, cwd);
      const tree = async () => Promise.all((await readdir(cwd, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile())
        .map((entry) => path.join(entry.parentPath, entry.name)).sort().map(async (file) => [file, await readFile(file, "utf8")]));
      const ghCalls = [];
      const inner = runtime.runChild;
      runtime.runChild = (cmd, args = [], ...rest) => { if (cmd === "gh") ghCalls.push(args.join(" ")); return inner(cmd, args, ...rest); };
      const before = await tree();
      const result = await detectPrGateCoordinationState({ ...TARGET, readOnly: true }, runtime);
      assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.AWAIT_FINAL_HUMAN_APPROVAL, result.reason);
      assert.deepEqual(await tree(), before);
      assert.ok(ghCalls.length > 0);
      assert.deepEqual(ghCalls.filter((call) => /(^| )(-X|--method|-f|-F|--field|--input)( |=)|mutation|^pr (edit|comment|ready|merge)/.test(call) && !(call.startsWith("api graphql") && !call.includes("mutation"))), []);
      assert.equal(await claimHolder(cwd), "run-lane");
    } });
  });

  it("applies the three rewrites in order: Copilot request guard, missing pre-approval marker, stale base", async () => {
    let fetches = 0;
    const checkBaseFreshness = async () => { fetches += 1; return STALE; };
    const guarded = await runBaseFreshnessFixture({ isDraft: false, withCleanDraftGate: true, withCleanPreApproval: true, maxCopilotRounds: 2, copilotReviewedHead: true, checkBaseFreshness });
    assert.equal(guarded.nextAction, PR_CHECKPOINT_ACTION.REQUEST_COPILOT_REVIEW, guarded.reason);
    assert.match(guarded.reason, /No formal Copilot review request found/);
    assert.equal(guarded.baseFreshness, undefined, "the guard runs before the stale-base check");
    assert.equal(fetches, 0);
    const entered = await runBaseFreshnessFixture({ ...PRE_APPROVAL_FIXTURE, checkBaseFreshness });
    assert.equal(entered.nextAction, PR_CHECKPOINT_ACTION.RESOLVE_MERGE_CONFLICTS, entered.reason);
    assert.deepEqual(entered.allowedNextActions, [PR_CHECKPOINT_ACTION.RESOLVE_MERGE_CONFLICTS]);
    assert.equal(fetches, 1);
    // The same fixture on a current base shows the missing-marker rewrite that ran before the stale-base check.
    const current = await runBaseFreshnessFixture({ ...PRE_APPROVAL_FIXTURE, checkBaseFreshness: async () => ({ ok: true, status: "base_current", base: "main" }) });
    assert.equal(current.gateBoundary, "pre_approval_gate_needed", current.reason);
    assert.match(current.reason, /No contract-complete pre_approval_gate marker/);
    assert.equal(current.baseFreshness.status, "base_current");
    // A round-cap grant with no formal request: the guard exempts it only while it runs before the missing-marker rewrite.
    // Stale judge-act threads keep roundCapCleanEligible false, so the grant shape alone carries the exemption.
    const login = "dev-loops-gate[bot]";
    const finding = { severity: "medium", angle: "perf", summary: "stale cache not invalidated" };
    const body = `${buildFindingMarker({ fp: fingerprintFinding(finding), severity: "medium", angle: "perf", round: 1 })}\n**medium** (\`perf\`): ${finding.summary}`;
    const capped = await runBaseFreshnessFixture({
      ...PRE_APPROVAL_FIXTURE,
      maxCopilotRounds: 2,
      checkBaseFreshness: async () => ({ ok: true, status: "base_current", base: "main" }),
      prepare: async (repoRoot) => {
        initGitFixture(repoRoot);
        const actHead = runGitFixture(repoRoot, ["rev-parse", "HEAD"]);
        runGitFixture(repoRoot, ["commit", "-q", "--allow-empty", "-m", "fix"]);
        const file = buildLogPath({ repo: "owner/repo", pr: 10, gate: "pre_approval_gate", headSha: actHead, tmpRoot: path.join(repoRoot, "tmp") });
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, JSON.stringify({ repo: "owner/repo", pr: 10, gate: "pre_approval_gate", headSha: actHead, verdict: "findings_present", findings: [{ ...finding, judgeDisposition: "act", judgeRationale: "fix it" }] }), "utf8");
        return {
          headSha: runGitFixture(repoRoot, ["rev-parse", "HEAD"]),
          threads: [{ id: "thread-1", isResolved: false, comments: { nodes: [{ author: { login }, viewerDidAuthor: true, body }] } }],
        };
      },
      invoke: (runtime) => {
        const inner = runtime.runChild;
        runtime.runChild = async (cmd, args = [], ...rest) => (cmd === "gh" && args[0] === "api" && args[1] === "user"
          ? { code: 0, stdout: JSON.stringify({ login }), stderr: "" }
          : inner(cmd, args, ...rest));
        useGhBridge(runtime.runChild);
        return detectPrGateCoordinationState({ repo: "owner/repo", pr: 10 }, runtime);
      },
    });
    assert.equal(capped.lifecycleState, "round_cap_reached", capped.reason);
    assert.equal(capped.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE, capped.reason);
    assert.match(capped.reason, /No contract-complete pre_approval_gate marker/);
  });

  it("stale head at run_draft_gate keeps the action and never calls the check", async () => {
    let calls = 0;
    const result = await runBaseFreshnessFixture({ checkBaseFreshness: async () => { calls += 1; return STALE; } });
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE);
    assert.equal(calls, 0);
    assert.equal(result.baseFreshness, undefined);
  });

  it("stale head at run_pre_approval_gate routes to resolve_merge_conflicts", async () => {
    let args;
    const result = await runBaseFreshnessFixture({ isDraft: false, withCleanDraftGate: true, capReached: true, checkBaseFreshness: async (a) => { args = a; return STALE; } });
    assert.equal(args.head, "abc1234567");
    assert.equal(args.base, "main");
    assert.equal(args.trusted, true);
    assert.match(result.reason, /base_stale_integrate_first/);
    assert.deepEqual(result.allowedNextActions, [PR_CHECKPOINT_ACTION.RESOLVE_MERGE_CONFLICTS]);
    assert.deepEqual(result.baseFreshness, { status: "base_stale_integrate_first", base: "main", newerCommits: ["abc1 newer"] });
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RESOLVE_MERGE_CONFLICTS);
    assert.match(result.reason, /REMEDY-TEXT/);
    assert.ok(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE));
    assert.ok(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE));
    assert.equal(result.gateBoundary, PR_CHECKPOINT.CONFLICT_RESOLUTION);
    assert.equal(result.loopDisposition, "action_required");
    const baseline = await runBaseFreshnessFixture({ isDraft: false, withCleanDraftGate: true, capReached: true, checkBaseFreshness: async () => ({ ok: true, status: "base_current", base: "main" }) });
    assert.equal(baseline.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
  });

  it("a stale runner claim throws, but not under a readOnly runtime", async () => {
    const fixture = { isDraft: false, withCleanDraftGate: true, withCleanPreApproval: true, capReached: true, staleClaim: true, checkBaseFreshness: async () => ({ ok: true, status: "base_current", base: "main" }) };
    await assert.rejects(runBaseFreshnessFixture(fixture), /is stale/);
    const result = await runBaseFreshnessFixture({ ...fixture, readOnly: true });
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.AWAIT_FINAL_HUMAN_APPROVAL, result.reason);
  });

  it("a terminal next action releases no runner claim under a readOnly runtime", async () => {
    const releaseCalls = [];
    const fixture = { isDraft: false, withCleanDraftGate: true, withCleanPreApproval: true, capReached: true, checkBaseFreshness: async () => ({ ok: true, status: "base_current", base: "main" }), releaseAsyncRunnerOwnershipImpl: async (args) => { releaseCalls.push(args); return { ok: true, status: "released" }; }, invoke: (runtime) => runCommand({ repo: "owner/repo", pr: 10 }, runtime) };
    const result = await runBaseFreshnessFixture({ ...fixture, readOnly: true });
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.AWAIT_FINAL_HUMAN_APPROVAL, result.reason);
    assert.equal(releaseCalls.length, 0);
    await runBaseFreshnessFixture(fixture);
    assert.equal(releaseCalls.length, 1);
  });

  it("a local unmerged file marks the PR conflicted, but not under a readOnly runtime", async () => {
    const fixture = { isDraft: false, withCleanDraftGate: true, withCleanPreApproval: true, capReached: true, gitStatus: "UU config.test.mjs\0", checkBaseFreshness: async () => ({ ok: true, status: "base_current", base: "main" }) };
    const local = await runBaseFreshnessFixture(fixture);
    assert.equal(local.nextAction, PR_CHECKPOINT_ACTION.RESOLVE_MERGE_CONFLICTS);
    const result = await runBaseFreshnessFixture({ ...fixture, readOnly: true });
    assert.deepEqual(result.conflictFiles, []);
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.AWAIT_FINAL_HUMAN_APPROVAL, result.reason);
    // A failed git status is not a read without conflicts.
    for (const failedStatus of [async () => ({ code: 1, stdout: "", stderr: "" }), async () => { throw new Error("spawn failed"); }]) {
      const context = await runBaseFreshnessFixture({ ...fixture, invoke: (runtime) => loadPrGateCoordinationContext({ repo: "owner/repo", pr: 10 }, { ...runtime, runChild: (cmd, args, ...rest) => cmd === "git" && args.includes("status") ? failedStatus() : runtime.runChild(cmd, args, ...rest) }) });
      assert.equal(context.conflictFiles, "not read");
    }
  });

  it("base_current leaves the action unchanged", async () => {
    const result = await runBaseFreshnessFixture({ ...PRE_APPROVAL_FIXTURE, checkBaseFreshness: async () => ({ ok: true, status: "base_current", base: "main" }) });
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
    assert.deepEqual(result.baseFreshness, { status: "base_current", base: "main" });
  });

  it("base_fetch_failed keeps the action and records the status", async () => {
    const result = await runBaseFreshnessFixture({ ...PRE_APPROVAL_FIXTURE, checkBaseFreshness: async () => ({ ok: false, error: "base_fetch_failed" }) });
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
    assert.equal(result.baseFreshness.status, "base_fetch_failed");
  });

  it("a failed fetch keeps the action and records the recovery", async () => {
    const result = await runBaseFreshnessFixture({ ...PRE_APPROVAL_FIXTURE, checkBaseFreshness: async () => ({ ok: false, error: "base_fetch_failed", recovery: "allow the sandbox write" }) });
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
    assert.deepEqual(result.baseFreshness, { status: "base_fetch_failed", base: "main", recovery: "allow the sandbox write" });
  });

  it("base_head_unresolved keeps the action and records the status", async () => {
    const result = await runBaseFreshnessFixture({ ...PRE_APPROVAL_FIXTURE, checkBaseFreshness: async () => ({ ok: false, error: "base_head_unresolved" }) });
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
    assert.equal(result.baseFreshness.status, "base_head_unresolved");
  });

  it("a thrown check keeps the action and records base_fetch_failed", async () => {
    const result = await runBaseFreshnessFixture({ ...PRE_APPROVAL_FIXTURE, checkBaseFreshness: async () => { throw new Error("boom"); } });
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE);
    assert.equal(result.baseFreshness.status, "base_fetch_failed");
  });

  it("stale head at await_final_human_approval routes to resolve_merge_conflicts", async () => {
    const baseline = await runBaseFreshnessFixture({ isDraft: false, withCleanDraftGate: true, withCleanPreApproval: true, checkBaseFreshness: async () => ({ ok: true, status: "base_current", base: "main" }) });
    assert.equal(baseline.nextAction, PR_CHECKPOINT_ACTION.AWAIT_FINAL_HUMAN_APPROVAL);
    const result = await runBaseFreshnessFixture({ isDraft: false, withCleanDraftGate: true, withCleanPreApproval: true, checkBaseFreshness: async () => STALE });
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RESOLVE_MERGE_CONFLICTS);
    assert.match(result.reason, /base_stale_integrate_first/);
  });

  it("an action outside the guarded list never calls the check", async () => {
    let calls = 0;
    const result = await runBaseFreshnessFixture({ isDraft: false, checkBaseFreshness: async () => { calls += 1; return STALE; } });
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RECONCILE_DRAFT_GATE);
    assert.equal(calls, 0);
    assert.equal(result.baseFreshness, undefined);
  });
  it("stale head at mark_ready_for_review keeps the action and never calls the check", async () => {
    let calls = 0;
    const result = await runBaseFreshnessFixture({ withCleanDraftGate: true, checkBaseFreshness: async () => { calls += 1; return STALE; } });
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.MARK_READY_FOR_REVIEW);
    assert.equal(calls, 0);
  });
});

// Issue 3139 AC4: a self-hosting PR is answered by its own head's toolchain.
async function toolchainFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "dev-loops-toolchain-"));
  await mkdir(path.join(root, "scripts"), { recursive: true });
  await writeFile(path.join(root, "package.json"), JSON.stringify({ name: "dev-loops" }), "utf8");
  return root;
}
const PR_HEAD = "abc1234567".repeat(4);
const toolchainSeams = (root, { rootHead = "d".repeat(40), contains = false, worktrees = [] } = {}) => ({
  toolchainRoot: root,
  originSlug: () => "owner/repo",
  git: (_cwd, args) => {
    if (args[0] === "rev-parse") return args[1] === "--show-toplevel" ? root : rootHead;
    if (args.join(" ") !== `merge-base --is-ancestor ${PR_HEAD} HEAD`) throw new Error(`unexpected git call: ${args.join(" ")}`);
    if (contains) return "";
    throw new Error("not an ancestor");
  },
  worktrees: () => [{ path: root, head: rootHead }, ...worktrees],
});

test("evaluateToolchainAuthority (issue 3139 AC4): refuses from another checkout, names the worktree, and never refuses the negative cases", async () => {
  const root = await toolchainFixture();
  const consumer = await mkdtemp(path.join(os.tmpdir(), "dev-loops-consumer-"));
  try {
    const input = { repo: "owner/repo", pr: 10, prState: "OPEN", prHeadSha: PR_HEAD, changedFiles: ["scripts/x.mjs"] };
    const named = evaluateToolchainAuthority(input, toolchainSeams(root, { worktrees: [{ path: "/w/issue-1", head: PR_HEAD }] }));
    assert.equal(named.selfHosting, true);
    assert.ok(named.refusal.startsWith("toolchain_head_mismatch:"));
    assert.ok(named.refusal.includes("dev-loops-run --repo-root /w/issue-1 scripts/loop/detect-pr-gate-coordination-state.mjs --repo owner/repo --pr 10"), named.refusal);
    // A worktree path with a space stays one argument of the printed command.
    const spaced = evaluateToolchainAuthority(input, toolchainSeams(root, { worktrees: [{ path: "/Users/a/My Repos/dev-loops/tmp/worktrees/x", head: PR_HEAD }] }));
    assert.ok(spaced.refusal.includes("dev-loops-run --repo-root '/Users/a/My Repos/dev-loops/tmp/worktrees/x' scripts/loop/detect-pr-gate-coordination-state.mjs"), spaced.refusal);
    const unnamed = evaluateToolchainAuthority(input, toolchainSeams(root));
    assert.match(unnamed.refusal, /git fetch origin.*dev-loops-run --repo-root <worktree>.*worktree-guidance\.md/);
    for (const [label, change, seams] of [
      ["a consumer install", {}, { ...toolchainSeams(root), toolchainRoot: consumer }],
      ["a docs-only PR", { changedFiles: ["docs/x.md", "skills/y.md"] }, toolchainSeams(root)],
      ["a closed PR", { prState: "CLOSED" }, toolchainSeams(root)],
      ["another repository", { repo: "other/repo" }, toolchainSeams(root)],
      ["a run from the PR head's worktree", {}, toolchainSeams(root, { rootHead: PR_HEAD })],
      ["a toolchain that contains the PR head", {}, toolchainSeams(root, { contains: true })],
    ]) {
      const result = evaluateToolchainAuthority({ ...input, ...change }, seams);
      assert.equal(result.refusal, null, label);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(consumer, { recursive: true, force: true });
  }
});

test("detect-pr-gate-coordination-state (issue 3139 AC4): emits the toolchain field, and refuses toolchain_head_mismatch from the wrong checkout", async () => {
  const root = await toolchainFixture();
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pr-gate-toolchain-"));
  try {
    await seedCapFixedRepo(tempDir, { headSha: PR_HEAD });
    // An open PR with changed files reads the base branch settings.
    runGitFixture(tempDir, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    const body = renderGateReviewCommentBody({ gate: "draft_gate", headSha: PR_HEAD, verdict: "clean", findingsSummary: "no blocking issues found", nextAction: "mark ready for review" });
    const run = async (toolchain) => detectPrGateCoordinationState({ repo: "owner/repo", pr: 10 }, buildMockRuntime(
      await capFixedDetectorEnv(tempDir, { isDraft: true, headSha: PR_HEAD, draftGateBody: body, files: ["scripts/x.mjs"] }),
      { repoRoot: tempDir, evaluateEarlySurface: PASS_EARLY_SURFACE, toolchain },
    ));
    const fromHead = await run(toolchainSeams(root, { rootHead: PR_HEAD }));
    assert.deepEqual(fromHead.toolchain, { root, headSha: PR_HEAD, selfHosting: true });
    // A refused run writes and removes nothing: an existing Copilot body judge file for the head stays byte-identical.
    const judgeFile = copilotBodyJudgePath({ tmpRoot: path.join(tempDir, "tmp"), repo: "owner/repo", pr: 10, headSha: PR_HEAD });
    await mkdir(path.dirname(judgeFile), { recursive: true });
    await writeFile(judgeFile, '{"sentinel":"judge finding"}\n');
    await assert.rejects(run(toolchainSeams(root)), /toolchain_head_mismatch: .*dev-loops-run --repo-root <worktree> scripts\/loop\/detect-pr-gate-coordination-state\.mjs --repo owner\/repo --pr 10/);
    assert.equal(await readFile(judgeFile, "utf8"), '{"sentinel":"judge finding"}\n');
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("evaluateToolchainAuthority (issue 3139 AC4): a dev-loops package nested in a consumer git repository whose origin matches the PR repository never refuses", async () => {
  const consumer = await mkdtemp(path.join(os.tmpdir(), "dev-loops-nested-"));
  try {
    initGitFixture(consumer, { remote: "https://github.com/owner/repo.git" });
    const nested = path.join(consumer, "node_modules", "dev-loops");
    await mkdir(path.join(nested, "scripts"), { recursive: true });
    await writeFile(path.join(nested, "package.json"), JSON.stringify({ name: "dev-loops" }), "utf8");
    const result = evaluateToolchainAuthority(
      { repo: "owner/repo", pr: 10, prState: "OPEN", prHeadSha: PR_HEAD, changedFiles: ["scripts/x.mjs"] },
      { toolchainRoot: nested, originSlug: () => "owner/repo" },
    );
    assert.equal(result.selfHosting, false);
    assert.equal(result.refusal, null);
  } finally {
    await rm(consumer, { recursive: true, force: true });
  }
});

// Issue 3139 AC1: the three draft-gate satisfaction readers agree on one seeded fixture per state.
// A ready PR with no clean evidence reconciles the draft gate whatever its cap round state.
for (const { name, isDraft, verdict, threads = 0, seed = true, satisfied } of [
  { name: "draft", isDraft: true, verdict: "blocked", satisfied: false },
  { name: "ready with clean evidence", isDraft: false, verdict: "clean", satisfied: true },
  { name: "ready with clean evidence and open gate threads", isDraft: false, verdict: "clean", threads: 1, satisfied: true },
  { name: "ready with clean evidence and an unreadable thread count (-1)", isDraft: false, verdict: "clean", threads: -1, satisfied: true },
  { name: "ready with a cap round reached and no clean evidence", isDraft: false, verdict: "blocked", satisfied: false },
  { name: "ready with no cap-round ledger (below the cap, no failure)", isDraft: false, verdict: "blocked", seed: false, satisfied: false },
]) {
  test(`issue 3139 AC1: detector, write-gate-context and upsert-checkpoint-verdict agree on draftGateSatisfied for ${name}`, async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pr-gate-ac1-"));
    const priorExitCode = process.exitCode;
    const origErr = process.stderr.write;
    try {
      let headSha = "abc1234567".repeat(4);
      if (seed) ({ headSha } = await seedCapFixedRepo(tempDir, { headSha }));
      else initGitFixture(tempDir, { branch: "main" });
      const body = renderGateReviewCommentBody({ gate: "draft_gate", headSha, verdict, findingsSummary: verdict === "clean" ? "no blocking issues found" : "round_cap_reached", nextAction: verdict === "clean" ? "mark ready for review" : "stop" });
      const runtime = async () => buildMockRuntime(await capFixedDetectorEnv(tempDir, { isDraft, headSha, draftGateBody: body, threads }), { repoRoot: tempDir, evaluateEarlySurface: PASS_EARLY_SURFACE });

      const detectedResult = await detectPrGateCoordinationState({ repo: "owner/repo", pr: 10 }, await runtime());
      const detected = detectedResult.draftGateAlreadySatisfied;

      const chunks = [];
      let reachedRun = false;
      process.exitCode = 0;
      process.stderr.write = (chunk) => { chunks.push(String(chunk)); return true; };
      await writeGateContextMain(["--repo", "owner/repo", "--pr", "10", "--gate", "pre_approval_gate", "--head-sha", headSha, "--angles", '["scope"]', "--base", "main"], {
        repoRoot: tempDir,
        run: useGhBridge(async () => { reachedRun = true; throw new Error("stop after the ordering check"); }),
        loadCoordination: async () => ({ currentHeadSha: headSha, prData: { isDraft, baseRefName: "main" }, gateEvidence: { draftGate: verdict === "clean" ? { visible: true, verdict: "clean", headSha } : null, draftGateSatisfied: verdict === "clean" && threads === 0 } }),
      });
      process.stderr.write = origErr;
      const refusalText = chunks.join("");
      const ordering = !/Refusing to build gate context for pre_approval_gate/.test(refusalText);
      // The satisfied path reached the run seam (past the ordering check); the other path stopped at the refusal naming run_draft_gate.
      assert.equal(reachedRun, satisfied, refusalText);
      if (!satisfied) assert.ok(refusalText.includes("run_draft_gate"), refusalText);

      const rt = await runtime();
      let upsertError = null;
      const upserted = await upsertCheckpointVerdict(
        parseUpsertCheckpointVerdictCliArgs(["--repo", "owner/repo", "--pr", "10", "--gate", "draft_gate", "--head-sha", headSha, "--verdict", "clean", "--findings-summary", "no issues found", "--next-action", "mark ready for review", "--inline-reason", "ac1 fixture", "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}']),
        // Its own snapshot root: the poster loads GitHub itself and does not reuse the detector's snapshot above.
        { env: {}, repoRoot: tempDir, runChild: rt.runChild, coordinationSnapshotRoot: path.join(tempDir, "upsert-snapshots") },
      ).then((result) => result.draftGateAlreadySatisfied === true, (error) => { upsertError = error; return false; });
      // A not-satisfied post fails for the gate reason: a draft PR is refused by the draft_gate post path, and a ready PR takes the draft transition (its first gh call, which the stub has no entry for).
      // Any other error (a config load failure, a changed call order) fails the test.
      if (!satisfied) assert.match(String(upsertError?.message), isDraft ? /draft_gate|cap round|round_cap/i : /Failed to resolve PR node ID for #10: unexpected extra gh call/, `${upsertError?.stack}`);
      else assert.equal(upsertError, null);
      assert.deepEqual({ detected, ordering, upserted }, { detected: satisfied, ordering: satisfied, upserted: satisfied });
    } finally {
      process.stderr.write = origErr;
      // Bun ignores `process.exitCode = undefined`, so a leaked 1 would survive; restore 0 when none was set.
      process.exitCode = priorExitCode ?? 0;
      await rm(tempDir, { recursive: true, force: true });
    }
  });
}

test("loadPrGateCoordinationContext reads the unobservable-request record into the snapshot and reports copilot_unavailable", async () => {
  const checkpointDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-gate-unobservable-"));
  try {
    const headSha = "def56789abcdef".padEnd(40, "0");
    const key = { repo: "owner/repo", pr: 266, headSha };
    for (let i = 0; i < 2; i += 1) {
      await recordUnobservableRequest(key, { checkpointDir });
    }
    // No Copilot review and no review_requested event on the head: the record is the only signal.
    const entries = pathAGhEntries({ reviewBody: "unused" }).map((entry) => {
      if (entry.assertArgs?.includes("pr") && entry.assertArgs.includes("number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files")) {
        return { ...entry, stdout: jsonLine({ ...JSON.parse(entry.stdout), reviews: [] }) };
      }
      if (entry.assertArgs?.some((arg) => String(arg).includes("issues/266/comments"))) {
        const body = ["Gate review: pre_approval_gate", `Reviewed head SHA: ${headSha}`, "Verdict: clean", "Findings summary: no issues found", "Next action: await final approval"].join("\n");
        return { ...entry, stdout: jsonLine([[{ id: 22, body, html_url: "https://example.test/comment/22", updated_at: "2026-05-31T19:00:00Z" }]]) };
      }
      return entry.assertArgContains ? { ...entry, stdout: "" } : entry;
    });
    const env = writeGhStub(null, entries);
    const context = await loadPrGateCoordinationContext(
      { repo: "owner/repo", pr: 266 },
      buildMockRuntime(env, { repoRoot: capFixtureRepoRoot, checkpointDir }),
    );
    assert.equal(context.snapshot.copilotRequestNotObservable, true);
    assert.equal(context.interpretation.state, "copilot_unavailable");
    // Clean pre_approval_gate without draft_gate evidence: the reason names copilot_unavailable, not the round cap.
    const result = evaluatePrGateCoordination(buildGateCoordinationEvaluatorInput({
      context,
      maxCopilotRounds: 2,
      draftGateConfig: { requireCi: true },
      preApprovalGateConfig: { requireCi: true },
      postConvergenceSignificantChange: false,
    }));
    assert.equal(result.gateBoundary, "draft_gate_needed");
    assert.equal(result.lifecycleState, "copilot_unavailable");
    assert.doesNotMatch(result.reason, /Round-cap/);
  } finally {
    await rm(checkpointDir, { recursive: true, force: true });
  }
});

test("loadPrGateCoordinationContext carries the unobservable-request record across a base-only merge", async () => {
  const checkpointDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-gate-unobservable-"));
  try {
    const headSha = "def56789abcdef".padEnd(40, "0");
    const key = { repo: "owner/repo", pr: 266, headSha: "a".repeat(40) };
    for (let i = 0; i < 2; i += 1) {
      await recordUnobservableRequest(key, { checkpointDir });
    }
    const entries = pathAGhEntries({ reviewBody: "unused" }).map((entry) => {
      if (entry.assertArgs?.includes("pr") && entry.assertArgs.includes("number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files")) {
        return { ...entry, stdout: jsonLine({ ...JSON.parse(entry.stdout), reviews: [], baseRefName: "main" }) };
      }
      return entry.assertArgContains ? { ...entry, stdout: "" } : entry;
    });
    const carried = [];
    const baseOnlyMerge = async (args) => { carried.push(args); return true; };
    const context = await loadPrGateCoordinationContext(
      { repo: "owner/repo", pr: 266 },
      buildMockRuntime(writeGhStub(null, entries), { repoRoot: capFixtureRepoRoot, checkpointDir, baseOnlyMerge }),
    );
    assert.equal(context.currentHeadSha, headSha);
    assert.equal(context.snapshot.copilotRequestNotObservable, true);
    assert.equal(context.interpretation.state, "copilot_unavailable");
    assert.equal(carried[0].originHead, "a".repeat(40));
    assert.equal(carried[0].headSha, headSha);
    assert.equal(carried[0].baseRef, "origin/main");
    // Base current, CI green, zero unresolved threads, clean draft_gate at head B: coordination runs pre_approval_gate.
    const result = evaluatePrGateCoordination(buildGateCoordinationEvaluatorInput({
      context,
      maxCopilotRounds: 2,
      draftGateConfig: { requireCi: true },
      preApprovalGateConfig: { requireCi: true },
      postConvergenceSignificantChange: false,
    }));
    assert.equal(result.nextAction, "run_pre_approval_gate");
  } finally {
    await rm(checkpointDir, { recursive: true, force: true });
  }
});

describe("pull-request coordination snapshot", () => {
  const HEAD = "a".repeat(40);
  const options = { repo: "owner/repo", pr: 10 };
  const context = { repo: "owner/repo", pr: 10, currentHeadSha: HEAD, prData: { isDraft: true }, gateEvidence: { draftGateSatisfied: false } };
  const failingRuntime = (root) => {
    const calls = [];
    return { calls, runtime: { coordinationSnapshotRoot: root, repoRoot: root, env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild: useGhBridge(async (cmd, args) => { calls.push(args); throw new Error("fresh fetch attempted"); }) } };
  };
  const withRoot = async (fn) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dev-loops-coordination-snapshot-"));
    try { await fn(root); } finally { await rm(root, { recursive: true, force: true }); }
  };
  const snapshotFile = (root) => path.join(root, "gate-coordination", "owner-repo", "pr-10", "context-snapshot.json");

  it("writes the head SHA, lightweight flag and fetch time with the context", async () => {
    await withRoot(async (root) => {
      await writePrGateCoordinationSnapshot({ ...options, lightweight: true }, { coordinationSnapshotRoot: root }, context, 1234);
      assert.deepEqual(JSON.parse(await readFile(snapshotFile(root), "utf8")), { repo: "owner/repo", pr: 10, headSha: HEAD, lightweight: true, fetchedAtMs: 1234, context });
    });
  });

  it("reuses a fresh snapshot for the same PR and head without fetching", async () => {
    await withRoot(async (root) => {
      await writePrGateCoordinationSnapshot(options, { coordinationSnapshotRoot: root }, context, 1000);
      const { runtime, calls } = failingRuntime(root);
      const loaded = await loadPrGateCoordinationContextReusingSnapshot(options, runtime, { expectedHeadSha: HEAD, nowMs: 1000 + PR_GATE_COORDINATION_SNAPSHOT_MAX_AGE_MS - 1 });
      assert.deepEqual(loaded, { context, reused: true });
      assert.equal(calls.length, 0);
    });
  });

  for (const [name, expected, reuseOptions, nowMs] of [
    ["is stale", HEAD, options, 1000 + PR_GATE_COORDINATION_SNAPSHOT_MAX_AGE_MS],
    ["has another head", "b".repeat(40), options, 1001],
    ["has an abbreviated expected head", HEAD.slice(0, 7), options, 1001],
    ["has a missing expected head", undefined, options, 1001],
    ["has another lightweight value", HEAD, { ...options, lightweight: true }, 1001],
    ["is for another PR", HEAD, { ...options, pr: 11 }, 1001],
  ]) {
    it(`fetches fresh when the snapshot ${name}`, async () => {
      await withRoot(async (root) => {
        await writePrGateCoordinationSnapshot(options, { coordinationSnapshotRoot: root }, context, 1000);
        const { runtime, calls } = failingRuntime(root);
        await assert.rejects(loadPrGateCoordinationContextReusingSnapshot(reuseOptions, runtime, { expectedHeadSha: expected, nowMs }), /fresh fetch attempted/);
        assert.ok(calls.length > 0);
      });
    });
  }

  it("fetches fresh when the snapshot file is missing or unparsable", async () => {
    await withRoot(async (root) => {
      const { runtime } = failingRuntime(root);
      await assert.rejects(loadPrGateCoordinationContextReusingSnapshot(options, runtime, { expectedHeadSha: HEAD }), /fresh fetch attempted/);
      await mkdir(path.dirname(snapshotFile(root)), { recursive: true });
      await writeFile(snapshotFile(root), "{not json");
      await assert.rejects(loadPrGateCoordinationContextReusingSnapshot(options, runtime, { expectedHeadSha: HEAD }), /fresh fetch attempted/);
    });
  });

  it("does not write a snapshot on a miss", async () => {
    await withRoot(async (root) => {
      const env = { [GH_MOCK_ENTRIES]: pathAGhEntries({ reviewBody: "ok", atCap: false }) };
      const runtime = buildMockRuntime(env, { repoRoot: capFixtureRepoRoot, coordinationSnapshotRoot: root });
      const { reused } = await loadPrGateCoordinationContextReusingSnapshot({ repo: "owner/repo", pr: 266 }, runtime, { expectedHeadSha: "a".repeat(40) });
      assert.equal(reused, false);
      assert.equal(await readFile(snapshotFile(root).replace("pr-10", "pr-266"), "utf8").catch(() => null), null);
    });
  });

  it("reuses a snapshot of either lightweight value when matchLightweight is false", async () => {
    await withRoot(async (root) => {
      await writePrGateCoordinationSnapshot({ ...options, lightweight: true }, { coordinationSnapshotRoot: root }, context, 1000);
      const { runtime, calls } = failingRuntime(root);
      const loaded = await loadPrGateCoordinationContextReusingSnapshot(options, runtime, { expectedHeadSha: HEAD, matchLightweight: false, nowMs: 1001 });
      assert.deepEqual(loaded, { context, reused: true });
      assert.equal(calls.length, 0);
    });
  });

  it("the pre-flight writes a sealed snapshot with the loaded head and the pre-load fetch time", async () => {
    await withRoot(async (root) => {
      const env = { [GH_MOCK_ENTRIES]: pathAGhEntries({ reviewBody: "ok", atCap: false }) };
      const base = buildMockRuntime(env, { repoRoot: capFixtureRepoRoot, coordinationSnapshotRoot: root });
      let firstCallAtMs = null;
      const runtime = { ...base, runChild: async (...args) => { if (firstCallAtMs === null) { firstCallAtMs = Date.now(); await new Promise((r) => setTimeout(r, 5)); } return base.runChild(...args); } };
      await detectPrGateCoordinationState({ repo: "owner/repo", pr: 266 }, runtime);
      const file = snapshotFile(root).replace("pr-10", "pr-266");
      const snap = JSON.parse(await readFile(file, "utf8"));
      assert.equal(snap.headSha, snap.context.currentHeadSha);
      assert.equal(typeof snap.headSha, "string");
      assert.ok(snap.fetchedAtMs <= firstCallAtMs, "fetchedAtMs is captured before the load");
      assert.match(await readFile(`${file}.seal`, "utf8"), /^[0-9a-f]{64}\n$/);
    });
  });

  it("a tampered snapshot fails its seal and the reader fetches fresh", async () => {
    await withRoot(async (root) => {
      await writePrGateCoordinationSnapshot(options, { coordinationSnapshotRoot: root }, context, 1000);
      const file = snapshotFile(root);
      await writeFile(file, (await readFile(file, "utf8")).replace("false", "true"));
      const { runtime, calls } = failingRuntime(root);
      await assert.rejects(loadPrGateCoordinationContextReusingSnapshot(options, runtime, { expectedHeadSha: HEAD, nowMs: 1001 }), /fresh fetch attempted/);
      assert.ok(calls.length > 0);
    });
  });

  it("a delete between the load and the write leaves no snapshot", async () => {
    await withRoot(async (root) => {
      const runtime = { coordinationSnapshotRoot: root };
      const fetchedAtMs = Date.now();
      await deletePrGateCoordinationSnapshot(options, runtime);
      await writePrGateCoordinationSnapshot(options, runtime, context, fetchedAtMs);
      assert.equal(await readFile(snapshotFile(root), "utf8").catch(() => null), null);
      await writePrGateCoordinationSnapshot(options, runtime, context, Date.now() + 10);
      assert.notEqual(await readFile(snapshotFile(root), "utf8").catch(() => null), null);
    });
  });

  it("a delete between the stamp check and the write leaves no snapshot", async () => {
    await withRoot(async (root) => {
      // JSON.stringify runs after the stamp check and before the write, so the delete lands exactly between them.
      const racing = { toJSON: () => { writeFileSync(`${snapshotFile(root)}.deleted`, String(Date.now())); return context; } };
      await writePrGateCoordinationSnapshot(options, { coordinationSnapshotRoot: root }, racing, Date.now() - 5);
      assert.equal(await readFile(snapshotFile(root), "utf8").catch(() => null), null);
    });
  });

  it("a real loaded context survives the JSON round trip through the snapshot", async () => {
    await withRoot(async (root) => {
      const env = { [GH_MOCK_ENTRIES]: pathAGhEntries({ reviewBody: "ok", atCap: false }) };
      const runtime = buildMockRuntime(env, { repoRoot: capFixtureRepoRoot, coordinationSnapshotRoot: root });
      const real = { repo: "owner/repo", pr: 266 };
      const live = await loadPrGateCoordinationContext(real, runtime);
      await writePrGateCoordinationSnapshot(real, runtime, live);
      const snap = JSON.parse(await readFile(snapshotFile(root).replace("pr-10", "pr-266"), "utf8"));
      assert.equal(snap.headSha, live.currentHeadSha);
      assert.deepEqual(snap.context, live);
      assert.equal(typeof snap.fetchedAtMs, "number");
    });
  });
});

// GATE-EXEC-CAP-BRAKES: the detector hands the evaluator the round facts of the gate posted at the current head.
test("resolveCapBrakes returns the round facts and the named items of the head's round, per gate", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "cap-brakes-"));
  try {
    const acts = (n) => Array.from({ length: n }, (_, i) => ({ severity: "medium", angle: "correctness", summary: `defect ${i}`, files: [`src/f${i}.mjs`], line: i + 1, judgeDisposition: "act", judgeTitle: `defect ${i}`, judgeFix: "fix it" }));
    const write = async (gate, head, n, day) => {
      const file = path.join(tempDir, "tmp", "gate-findings", "owner-repo", "pr-10", `${gate}-${head}.json`);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, JSON.stringify({ repo: "owner/repo", pr: 10, gate, headSha: head, verdict: "findings_present", loggedAt: `2026-11-0${day}T00:00:00.000Z`, findings: acts(n) }), "utf8");
    };
    const heads = ["1", "2", "3"].map((c) => c.repeat(40));
    await write("pre_approval_gate", heads[0], 3, 1);
    await write("pre_approval_gate", heads[1], 3, 2);
    await write("pre_approval_gate", heads[2], 2, 3);
    await write("draft_gate", heads[0], 4, 1);
    await write("draft_gate", heads[1], 4, 2);
    const ctx = (head, isDraft) => ({ repo: "owner/repo", pr: 10, currentHeadSha: head, prData: { isDraft } });
    const pre = await resolveCapBrakes(ctx(heads[2], false), { repoRoot: tempDir, config: { version: 1 } });
    assert.deepEqual({ gate: pre.gate, round: pre.round, cap: pre.cap, items: pre.items.length }, { gate: "pre_approval_gate", round: 3, cap: 2, items: 2 }, "round is the posted round of the head");
    assert.match(pre.items[0], /^[0-9a-f]{16} \[medium\] defect \d$/);
    const draft = await resolveCapBrakes(ctx(heads[1], true), { repoRoot: tempDir, config: { version: 1 } });
    assert.deepEqual({ gate: draft.gate, round: draft.round, cap: draft.cap }, { gate: "draft_gate", round: 2, cap: 2 });
    // A head with no judged round of its own carries no facts.
    assert.equal(await resolveCapBrakes(ctx("9".repeat(40), false), { repoRoot: tempDir, config: { version: 1 } }), null);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// Issue 3604: bodyOnlyRetire is true only when the latest round at the head (live, or retained after the automatic retirement) holds PR-body act items and read another PR body.
test("resolveBodyOnlyRetire reads the gate of the PR state, the live and the retained ledger, and refuses every other case", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "body-only-retire-"));
  try {
    const oldBody = "Original body";
    const bodyItem = { severity: "medium", angle: "scope", summary: "body", judgeDisposition: "act", remedyKind: "pr_body" };
    const codeItem = { severity: "medium", angle: "correctness", summary: "code", files: ["src/a.mjs"], line: 1, judgeDisposition: "act" };
    const head = "1".repeat(40);
    const write = async (gate, h, findings, name = `${gate}-${h}.json`) => {
      const file = path.join(tempDir, "tmp", "gate-findings", "owner-repo", "pr-10", name);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, JSON.stringify({ repo: "owner/repo", pr: 10, gate, headSha: h, verdict: "findings_present", loggedAt: "2026-11-01T00:00:00.000Z", prBodySha256: prBodySha256(oldBody), findings }), "utf8");
    };
    const ctx = (h, isDraft, body) => ({ repo: "owner/repo", pr: 10, currentHeadSha: h, prData: { isDraft, body } });
    await write("draft_gate", head, [bodyItem]);
    assert.equal(await resolveBodyOnlyRetire(ctx(head, true, "Edited body"), { repoRoot: tempDir }), true);
    // The gate follows the PR state: a ready PR reads pre_approval_gate, which holds no ledger.
    assert.equal(await resolveBodyOnlyRetire(ctx(head, false, "Edited body"), { repoRoot: tempDir }), false);
    await write("pre_approval_gate", head, [bodyItem]);
    assert.equal(await resolveBodyOnlyRetire(ctx(head, false, "Edited body"), { repoRoot: tempDir }), true);
    // An unchanged body, a non-string body, a malformed head and a ledger at another head each keep the earlier routing.
    assert.equal(await resolveBodyOnlyRetire(ctx(head, true, oldBody), { repoRoot: tempDir }), false);
    assert.equal(await resolveBodyOnlyRetire(ctx(head, true, undefined), { repoRoot: tempDir }), false);
    assert.equal(await resolveBodyOnlyRetire(ctx("not-a-sha", true, "Edited body"), { repoRoot: tempDir }), false);
    assert.equal(await resolveBodyOnlyRetire(ctx("2".repeat(40), true, "Edited body"), { repoRoot: tempDir }), false);
    // A probe that throws is not read.
    const sealed = path.join(tempDir, "tmp", "gate-findings", "owner-repo", "pr-10", `draft_gate-${"7".repeat(40)}.json`);
    await writeSealed(sealed, "{}");
    await writeFile(sealed, "tampered", "utf8");
    assert.equal(await resolveBodyOnlyRetire(ctx("7".repeat(40), true, "Edited body"), { repoRoot: tempDir }), "not read");
    await rm(sealed);
    // A code act item keeps the fixer route.
    await write("draft_gate", "3".repeat(40), [bodyItem, codeItem]);
    assert.equal(await resolveBodyOnlyRetire(ctx("3".repeat(40), true, "Edited body"), { repoRoot: tempDir }), false);
    // Crash-resume (AC5): only the retained ledger remains once the emitter moved the live one.
    await write("draft_gate", "4".repeat(40), [bodyItem], `draft_gate-${"4".repeat(40)}.round-1.json`);
    assert.equal(await resolveBodyOnlyRetire(ctx("4".repeat(40), true, "Edited body"), { repoRoot: tempDir }), true);
    // A later ledger at another head does not hide the current head's body-only round.
    await write("draft_gate", "5".repeat(40), [bodyItem]);
    await write("draft_gate", "6".repeat(40), [codeItem]);
    assert.equal(await resolveBodyOnlyRetire(ctx("5".repeat(40), true, "Edited body"), { repoRoot: tempDir }), true);
    // Issue 3667: with a config, the round's context must hold a body-reading angle; none keeps the earlier routing.
    const config = { version: 1 };
    const writeContext = async (angles) => {
      const file = path.join(tempDir, buildGateContextPath({ repo: "owner/repo", pr: 10, gate: "draft_gate", headSha: head, tmpRoot: "tmp" }));
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, JSON.stringify({ resolvedAngles: angles }), "utf8");
    };
    assert.equal(await resolveBodyOnlyRetire(ctx(head, true, "Edited body"), { repoRoot: tempDir, config }), false, "no context");
    const brokenContext = path.join(tempDir, buildGateContextPath({ repo: "owner/repo", pr: 10, gate: "draft_gate", headSha: head, tmpRoot: "tmp" }));
    await mkdir(path.dirname(brokenContext), { recursive: true });
    await writeFile(brokenContext, "{ not json", "utf8");
    assert.equal(await resolveBodyOnlyRetire(ctx(head, true, "Edited body"), { repoRoot: tempDir, config }), "not read", "unreadable context");
    await writeContext(["pr-description"]);
    assert.equal(await resolveBodyOnlyRetire(ctx(head, true, "Edited body"), { repoRoot: tempDir, config }), true);
    await writeContext([]);
    assert.equal(await resolveBodyOnlyRetire(ctx(head, true, "Edited body"), { repoRoot: tempDir, config }), false, "zero body-reading angles");
    // A configured angle without a PR-body prompt does not read the body.
    const nonBodyConfig = { version: 1, gates: { draft: { angles: [{ name: "link-check", prompt: "Check links." }] } } };
    await writeContext(["link-check"]);
    assert.equal(await resolveBodyOnlyRetire(ctx(head, true, "Edited body"), { repoRoot: tempDir, config: nonBodyConfig }), false, "only non-body-reading angles");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// Issue 4819: a ready PR at its pre_approval_gate cap with a posted ledger of `items` that read an older PR body; `decisions` is the operator focus file (null: none).
async function detectMixedAtCap(items, decisions, openThreadItem = null, { retainedOnly = false } = {}) {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "body-only-mixed-"));
  try {
    initGitFixture(tempDir, { branch: "main" });
    await writeFile(path.join(tempDir, ".devloops.json"), JSON.stringify({ version: 1, refinement: { maxCopilotRounds: 0 }, gates: { preApproval: { maxReviewRounds: 1 } } }));
    const headSha = "abc1234567".repeat(4);
    const ledger = path.join(tempDir, "tmp", "gate-findings", "owner-repo", "pr-10", `pre_approval_gate-${headSha}.json`);
    await mkdir(path.dirname(ledger), { recursive: true });
    await writeFile(retainedOnly ? ledger.replace(".json", ".round-1.json") : ledger, JSON.stringify({ repo: "owner/repo", pr: 10, gate: "pre_approval_gate", headSha, verdict: "findings_present", loggedAt: "2026-11-16T00:00:00.000Z", prBodySha256: "a".repeat(64), findings: items }), "utf8");
    // Two earlier rounds put the posted round at the ceiling (cap 1 and its two scoped rounds).
    for (const [i, prior] of ["1", "2"].entries()) {
      await writeFile(ledger.replace(headSha, prior.repeat(40)), JSON.stringify({ repo: "owner/repo", pr: 10, gate: "pre_approval_gate", headSha: prior.repeat(40), verdict: "findings_present", loggedAt: `2026-11-1${i}T00:00:00.000Z`, findings: [] }), "utf8");
    }
    const context = path.join(tempDir, buildGateContextPath({ repo: "owner/repo", pr: 10, gate: "pre_approval_gate", headSha, tmpRoot: "tmp" }));
    await mkdir(path.dirname(context), { recursive: true });
    await writeFile(context, JSON.stringify({ resolvedAngles: ["pr-description"] }), "utf8");
    const bodies = [["draft_gate", "clean"], ["pre_approval_gate", "findings_present"]].map(([gate, verdict]) => renderGateReviewCommentBody({ gate, headSha, verdict, findingsSummary: "findings", nextAction: "fix" }));
    // A non-bot gate login makes the open thread trusted and actionable, as the real gate login's threads are.
    const thread = openThreadItem ? { threads: 1, threadFp: fingerprintFinding(openThreadItem), threadLogin: "gate-user" } : {};
    const env = await capFixedDetectorEnv(tempDir, { isDraft: false, headSha, draftGateBody: bodies, ...thread });
    let operatorFocusFile;
    if (decisions) {
      operatorFocusFile = path.join(tempDir, "focus.json");
      await writeFile(operatorFocusFile, JSON.stringify({ items: decisions.map(([item, decision]) => ({ fingerprint: fingerprintFinding(item), decision })) }), "utf8");
    }
    return await detectPrGateCoordinationState({ repo: "owner/repo", pr: 10, operatorFocusFile }, buildMockRuntime(env, { repoRoot: tempDir, evaluateEarlySurface: PASS_EARLY_SURFACE, checkBaseFreshness: async () => ({ ok: true }) }));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

const MIXED_BODY = { ...BODY_ACT, angle: "pr-description" };
const MIXED_CODE = { ...ACT, angle: "correctness" };

for (const decision of ["defer", "reject: not a defect"]) {
  test(`4819: at the cap an operator ${decision.split(":")[0]} of the code item returns the pre_approval_gate round at the same head`, async () => {
    const without = await detectMixedAtCap([MIXED_BODY, MIXED_CODE], null);
    assert.notEqual(without.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE, without.reason);
    const result = await detectMixedAtCap([MIXED_BODY, MIXED_CODE], [[MIXED_CODE, decision]]);
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE, result.reason);
  });

  test(`4819: the open thread of the ${decision.split(":")[0]} code item does not block the mixed-list rerun, an open PR-body thread does`, async () => {
    const closed = await detectMixedAtCap([MIXED_BODY, MIXED_CODE], [[MIXED_CODE, decision]], MIXED_CODE);
    assert.equal(closed.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE, closed.reason);
    const open = await detectMixedAtCap([MIXED_BODY, MIXED_CODE], [[MIXED_CODE, decision]], MIXED_BODY);
    assert.equal(open.nextAction, PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK, open.reason);
  });

  test(`4819: with only the retained ledger the open thread of the ${decision.split(":")[0]} code item does not block the rerun, an open PR-body thread does`, async () => {
    const closed = await detectMixedAtCap([MIXED_BODY, MIXED_CODE], [[MIXED_CODE, decision]], MIXED_CODE, { retainedOnly: true });
    assert.equal(closed.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE, closed.reason);
    const open = await detectMixedAtCap([MIXED_BODY, MIXED_CODE], [[MIXED_CODE, decision]], MIXED_BODY, { retainedOnly: true });
    assert.equal(open.nextAction, PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK, open.reason);
  });
}

for (const [label, item] of [["high", { ...MIXED_CODE, severity: "high" }], ["fail-open", { ...MIXED_CODE, failOpen: true }]]) {
  test(`4819: past the cap a mixed list with a ${label} item the operator closed with every other item keeps the clean post`, async () => {
    const result = await detectMixedAtCap([MIXED_BODY, item], [[MIXED_BODY, "defer"], [item, "defer"]]);
    assert.notEqual(result.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE, result.reason);
    assert.match(result.reason, /Post the clean pre_approval_gate verdict/);
  });
}

// Issue 3667: the writer keeps the context under the tmp of the linked worktree it ran in, while the ledger is main-anchored.
test("resolveBodyOnlyRetire reads the context from a linked worktree tmp while the ledger lives in the main tmp", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "body-only-retire-wt-"));
  try {
    const main = path.join(tempDir, "main");
    const linked = path.join(tempDir, "linked");
    await mkdir(main, { recursive: true });
    const git = (...args) => execFileSync("git", args, { cwd: main, stdio: "ignore", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "init");
    git("worktree", "add", "-q", linked, "-b", "linked");
    const head = "1".repeat(40);
    const ledger = path.join(main, "tmp", "gate-findings", "owner-repo", "pr-10", `draft_gate-${head}.json`);
    await mkdir(path.dirname(ledger), { recursive: true });
    await writeFile(ledger, JSON.stringify({ repo: "owner/repo", pr: 10, gate: "draft_gate", headSha: head, verdict: "findings_present", loggedAt: "2026-11-01T00:00:00.000Z", prBodySha256: prBodySha256("Original body"), findings: [{ severity: "medium", angle: "scope", summary: "body", judgeDisposition: "act", remedyKind: "pr_body" }] }), "utf8");
    const context = path.join(linked, buildGateContextPath({ repo: "owner/repo", pr: 10, gate: "draft_gate", headSha: head, tmpRoot: "tmp" }));
    await mkdir(path.dirname(context), { recursive: true });
    await writeFile(context, JSON.stringify({ resolvedAngles: ["pr-description"] }), "utf8");
    const ctx = { repo: "owner/repo", pr: 10, currentHeadSha: head, prData: { isDraft: true, body: "Edited body" } };
    for (const repoRoot of [main, linked]) {
      assert.equal(await resolveBodyOnlyRetire(ctx, { repoRoot, config: { version: 1 } }), true, repoRoot);
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// Issue 3464 AC5, AC6: the growth numbers ride the brake facts only with a forecast; no forecast gives a warning and no wholeLogicLoc read.
test("resolveCapBrakes carries forecastWloc and the wholeLogicLoc of the head, and reads no size without a forecast", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "cap-brakes-growth-"));
  try {
    const head = "1".repeat(40);
    const file = path.join(tempDir, "tmp", "gate-findings", "owner-repo", "pr-12", `draft_gate-${head}.json`);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ repo: "owner/repo", pr: 12, gate: "draft_gate", headSha: head, verdict: "findings_present", loggedAt: "2026-11-01T00:00:00.000Z", findings: [{ severity: "medium", angle: "correctness", summary: "d", files: ["a.mjs"], line: 1, judgeDisposition: "act", judgeTitle: "d", judgeFix: "f" }] }), "utf8");
    const reads = [];
    const evaluateSize = async (args) => { reads.push(args); return { wholeLogicLoc: 761 }; };
    const ctx = (refinementArtifact) => ({ repo: "owner/repo", pr: 12, currentHeadSha: head, prData: { isDraft: true, baseRefName: "main" }, refinementArtifact });
    const refreshBase = async () => ({ ok: true });
    const grown = await resolveCapBrakes(ctx({ forecastWloc: 380 }), { repoRoot: tempDir, config: { version: 1 }, evaluateSize, refreshBase });
    assert.deepEqual({ forecastWloc: grown.forecastWloc, wholeLogicLoc: grown.wholeLogicLoc }, { forecastWloc: 380, wholeLogicLoc: 761 });
    assert.deepEqual(reads, [{ base: "origin/main", head, repoRoot: tempDir }]);
    // A failed growth read keeps the other brake facts and names the failure instead of dropping every brake.
    const failed = await resolveCapBrakes(ctx({ forecastWloc: 380 }), { repoRoot: tempDir, config: { version: 1 }, evaluateSize: async () => { throw new Error("git diff failed"); }, refreshBase });
    assert.deepEqual({ round: failed.round, hasLoc: "wholeLogicLoc" in failed, growthReadError: failed.growthReadError }, { round: grown.round, hasLoc: false, growthReadError: "git diff failed" });
    const bare =await resolveCapBrakes(ctx({ linkedIssue: null }), { repoRoot: tempDir, config: { version: 1 }, evaluateSize });
    assert.deepEqual({ forecastWloc: bare.forecastWloc, hasLoc: "wholeLogicLoc" in bare, reads: reads.length }, { forecastWloc: null, hasLoc: false, reads: 1 });
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("resolveCapBrakes names one item per acted cluster: a two-member cluster yields the one fingerprint the emitter accepts", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "cap-brakes-cluster-"));
  try {
    const head = "1".repeat(40);
    const act = (k) => ({ severity: "medium", angle: "correctness", summary: `defect ${k}`, files: [`src/f${k}.mjs`], line: 1, judgeDisposition: "act", judgeTitle: `defect ${k}`, judgeFix: "fix it", clusterId: 0 });
    const file = path.join(tempDir, "tmp", "gate-findings", "owner-repo", "pr-11", `pre_approval_gate-${head}.json`);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ repo: "owner/repo", pr: 11, gate: "pre_approval_gate", headSha: head, verdict: "findings_present", loggedAt: "2026-11-01T00:00:00.000Z", findings: [act("a"), act("b")] }), "utf8");
    const facts = await resolveCapBrakes({ repo: "owner/repo", pr: 11, currentHeadSha: head, prData: { isDraft: false } }, { repoRoot: tempDir, config: { version: 1 } });
    assert.equal(facts.items.length, 1);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("resolveCapBrakes does not count a pre_approval_gate round forced by a base merge", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cap-brakes-forced-"));
  try {
    const prHead = "1".repeat(40);
    const merged = "2".repeat(40);
    const acts = [{ severity: "medium", angle: "correctness", summary: "defect", files: ["src/f.mjs"], line: 1, judgeDisposition: "act", judgeTitle: "defect", judgeFix: "fix it" }];
    for (const [head, day] of [[prHead, 1], [merged, 2]]) {
      const file = path.join(dir, "tmp", "gate-findings", "owner-repo", "pr-10", `pre_approval_gate-${head}.json`);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, JSON.stringify({ repo: "owner/repo", pr: 10, gate: "pre_approval_gate", headSha: head, roundCause: head === merged ? "base_refresh" : "first", verdict: "findings_present", loggedAt: `2026-11-0${day}T00:00:00.000Z`, findings: acts }), "utf8");
    }
    const ctx = (baseRefName) => ({ repo: "owner/repo", pr: 10, currentHeadSha: merged, prData: { isDraft: false, baseRefName } });
    const forced = await resolveCapBrakes(ctx("main"), { repoRoot: dir, config: { version: 1 } });
    assert.equal(forced.round, 1, "the merge-forced round does not count: the posted round is the one before it");
    assert.equal((await resolveCapBrakes(ctx(undefined), { repoRoot: dir, config: { version: 1 } })).round, 1, "the closed stamp applies even without the PR base");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// GATE-EXEC-CAP-BRAKES (AC7): an unreadable cap-brakes ledger read is advisory; a sealed-ledger tamper still propagates.
// The approval-directory entries of a makeRoundGrantEnv() env, spread into the raw env that buildMockRuntime turns into the runtime env.
const grantEnvOf = (grantEnv) => ({ DEVLOOPS_APPROVAL_TEST_MODE: "1", DEVLOOPS_APPROVAL_DIR: grantEnv.DEVLOOPS_APPROVAL_DIR });

async function detectWithPriorLedger(headSummary, { tamper = false, corrupt = false, pastCap = false, freshRounds = 0, withFocusFile = false, grant = null, noFindings = null, truncateNewest = false } = {}) {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-cap-brakes-warning-"));
  try {
    initGitFixture(tempDir, { branch: "main" });
    await writeFile(path.join(tempDir, ".devloops.json"), JSON.stringify(freshRounds ? { version: 1, refinement: { maxCopilotRounds: 0 } } : { version: 1 }));
    const headSha = "abc1234567".repeat(4);
    const findings = path.join(tempDir, "tmp", "gate-findings", "owner-repo", "pr-10");
    await mkdir(findings, { recursive: true });
    const gate = pastCap ? "pre_approval_gate" : "draft_gate";
    const ledger = (head, loggedAt, list) => writeSealed(path.join(findings, `${gate}-${head}.json`), JSON.stringify({ repo: "owner/repo", pr: 10, gate, headSha: head, verdict: "findings_present", loggedAt, findings: list }));
    const act = { severity: "medium", summary: headSummary, file: "src/x.mjs", line: 1, judgeDisposition: "act", judgeFix: "fix x" };
    if (corrupt) await writeFile(path.join(findings, `draft_gate-${"1".repeat(40)}.json`), "{ not json");
    // Past the pre_approval_gate ceiling (cap 2 plus two scoped rounds): four prior rounds with distinct act summaries, then the current head.
    else if (freshRounds) {
      for (let i = 1; i <= freshRounds; i++) await ledger(String(i).repeat(40), `2026-11-15T00:0${i}:00.000Z`, [act]);
    } else for (const [i, c] of (pastCap ? ["1", "2", "3", "4"] : ["1"]).entries()) await ledger(c.repeat(40), `2026-11-15T00:0${i + 1}:00.000Z`, pastCap ? [{ ...act, summary: `prior ${i}` }] : []);
    if (!freshRounds) await ledger(headSha, "2026-11-16T00:00:00.000Z", [act]);
    let operatorFocusFile;
    if (withFocusFile) {
      const { items } = await resolveCapBrakes({ repo: "owner/repo", pr: 10, currentHeadSha: freshRounds ? String(freshRounds).repeat(40) : headSha, prData: { isDraft: !pastCap } }, { repoRoot: tempDir, config: { version: 1 } });
      operatorFocusFile = path.join(tempDir, "focus.json");
      await writeFile(operatorFocusFile, JSON.stringify({ items: items.map((item) => ({ fingerprint: item.slice(0, 16), decision: "fix it" })) }), "utf8");
    }
    if (tamper) {
      const file = path.join(findings, `draft_gate-${"1".repeat(40)}.json`);
      await writeFile(file, (await readFile(file, "utf8")).replace("2026-11-15", "2026-11-14"));
    }
    // Sealed, so the newest ledger reads as unparseable and never as an out-of-band edit.
    if (truncateNewest) await writeSealed(path.join(findings, `${gate}-${String(freshRounds).repeat(40)}.json`), "{ not json");
    // No findings directory: `"file"` puts a file in its place (readdir fails with ENOTDIR), `"absent"` removes it.
    if (noFindings) await rm(findings, { recursive: true, force: true });
    if (noFindings === "file") await writeFile(findings, "not a directory");
    const body = renderGateReviewCommentBody({ gate: freshRounds ? "draft_gate" : gate, headSha, verdict: freshRounds ? "clean" : "findings_present", findingsSummary: "1 finding", nextAction: "fix" });
    const env = await capFixedDetectorEnv(tempDir, { isDraft: !pastCap, headSha, draftGateBody: body });
    // `grant` ({ env, grant, round }) signs the operator grant of `round` of the gate for the head the detector reads.
    if (grant) grant.grant({ gate, round: grant.round, repo: "owner/repo", pr: 10, headSha });
    return await detectPrGateCoordinationState({ repo: "owner/repo", pr: 10, operatorFocusFile }, buildMockRuntime({ ...env, ...(grant ? grantEnvOf(grant.env) : {}) }, { repoRoot: tempDir, evaluateEarlySurface: PASS_EARLY_SURFACE }));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

// Issue 3464 AC6: a linked issue with no forecast line gets a warning that names it, and no cap brake stops the lane.
test("a linked issue without a forecast line sets capBrakesWarning naming the issue and does not stop the lane", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-cap-brakes-no-forecast-"));
  try {
    initGitFixture(tempDir, { branch: "main" });
    await writeFile(path.join(tempDir, ".devloops.json"), JSON.stringify({ version: 1 }));
    const headSha = "abc1234567".repeat(4);
    const findings = path.join(tempDir, "tmp", "gate-findings", "owner-repo", "pr-10");
    await mkdir(findings, { recursive: true });
    await writeSealed(path.join(findings, `draft_gate-${headSha}.json`), JSON.stringify({ repo: "owner/repo", pr: 10, gate: "draft_gate", headSha, verdict: "findings_present", loggedAt: "2026-11-16T00:00:00.000Z", findings: [{ severity: "medium", summary: "x", file: "src/x.mjs", line: 1, judgeDisposition: "act", judgeFix: "fix x" }] }));
    const issueBody = "## Acceptance criteria\n\n- [ ] Round count resets on new head\n- [ ] No reset on same head\n\n## AC / DoD matrix\n\n| Criterion outcome | Required completion evidence |\n|---|---|\n| the round count resets on a new head | a focused test proves the reset on a new head |\n\n## Non-goals\n\n- None.\n";
    const body = renderGateReviewCommentBody({ gate: "draft_gate", headSha, verdict: "findings_present", findingsSummary: "1 finding", nextAction: "fix" });
    const env = await capFixedDetectorEnv(tempDir, { isDraft: true, headSha, draftGateBody: body, linkedIssueBody: issueBody });
    const result = await detectPrGateCoordinationState({ repo: "owner/repo", pr: 10 }, buildMockRuntime(env, { repoRoot: tempDir, evaluateEarlySurface: PASS_EARLY_SURFACE }));
    assert.match(result.capBrakesWarning, /linked issue #900 has no `- forecast: slice=<id> wloc=<n> files=<paths>` line with wloc above 0 under `## Size forecast`/);
    assert.doesNotMatch(result.reason, /growth_past_forecast|round_cap_reached/, "no cap-brake stop");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// Issue 3464 AC5: the linked issue's `## Size forecast` lines reach resolveCapBrakes through the detector, which stops at twice the largest forecast wloc.
async function detectWithForecast({ evaluateSize, checkBaseFreshness }) {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-cap-brakes-growth-"));
  try {
    initGitFixture(tempDir, { branch: "main" });
    await writeFile(path.join(tempDir, ".devloops.json"), JSON.stringify({ version: 1 }));
    const headSha = "abc1234567".repeat(4);
    const findings = path.join(tempDir, "tmp", "gate-findings", "owner-repo", "pr-10");
    await mkdir(findings, { recursive: true });
    await writeSealed(path.join(findings, `draft_gate-${headSha}.json`), JSON.stringify({ repo: "owner/repo", pr: 10, gate: "draft_gate", headSha, verdict: "findings_present", loggedAt: "2026-11-16T00:00:00.000Z", findings: [{ severity: "medium", summary: "x", file: "src/x.mjs", line: 1, judgeDisposition: "act", judgeFix: "fix x" }] }));
    const issueBody = "## Acceptance criteria\n\n- [ ] Round count resets on new head\n\n## AC / DoD matrix\n\n| Criterion outcome | Required completion evidence |\n|---|---|\n| the round count resets on a new head | a focused test proves the reset on a new head |\n\n## Non-goals\n\n- None.\n\n## Simplest design\n\nMinimal.\n\n## Size forecast\n\n- forecast: slice=1 wloc=120 files=a.mjs\n- forecast: slice=2 wloc=380 files=b.mjs\n";
    const body = renderGateReviewCommentBody({ gate: "draft_gate", headSha, verdict: "findings_present", findingsSummary: "1 finding", nextAction: "fix" });
    const env = await capFixedDetectorEnv(tempDir, { isDraft: true, headSha, draftGateBody: body, linkedIssueBody: issueBody });
    return await detectPrGateCoordinationState({ repo: "owner/repo", pr: 10 }, buildMockRuntime(env, { repoRoot: tempDir, evaluateEarlySurface: PASS_EARLY_SURFACE, evaluateSize, ...(checkBaseFreshness ? { checkBaseFreshness } : {}) }));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

test("a linked issue forecast of wloc 120 and 380 stops the lane at wholeLogicLoc 761 with growth_past_forecast and does not stop at 760", async () => {
  const stopped = await detectWithForecast({ evaluateSize: async () => ({ wholeLogicLoc: 761 }) });  assert.equal(stopped.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert.match(stopped.reason, /growth_past_forecast: wholeLogicLoc 761 is above 2 times the forecast wloc 380/);
  const atThreshold = await detectWithForecast({ evaluateSize: async () => ({ wholeLogicLoc: 760 }) });
  assert.notEqual(atThreshold.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, atThreshold.reason);
  assert.doesNotMatch(atThreshold.reason, /growth_past_forecast/);
});

test("the growth read refreshes origin/<base> first: a stale ref that reads 761 does not stop once the fetch refreshed it, and a failed fetch leaves the limit unevaluated", async () => {
  const calls = [];
  let fresh = false;
  const refreshed = await detectWithForecast({
    checkBaseFreshness: async ({ base }) => { calls.push(`fetch ${base}`); fresh = true; return { ok: true, status: "base_current", base }; },
    evaluateSize: async () => { calls.push("size"); return { wholeLogicLoc: fresh ? 700 : 761 }; },
  });
  assert.deepEqual(calls, ["fetch main", "size"]);
  assert.doesNotMatch(refreshed.reason, /growth_past_forecast/);
  const failed = await detectWithForecast({
    checkBaseFreshness: async () => ({ ok: false, error: "base_fetch_failed", message: "network down" }),
    evaluateSize: async () => { throw new Error("the size read must not run after a failed fetch"); },
  });
  assert.match(failed.capBrakesWarning, /the growth limit could not be evaluated \(base_fetch_failed: network down\)/);
  assert.doesNotMatch(failed.capBrakesWarning, /next gate round is still refused by write-gate-context/, "write-gate-context does not enforce growth");
  // AC7: with a forecast, a failed read stops the lane; no fixer pass follows and only a rerun or an operator decision clears it.
  assert.equal(failed.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert.equal(failed.blockedOn, "operator_decision");
  assert.match(failed.reason, /growth_unread: .*could not be read \(base_fetch_failed: network down\).*rerun.*--operator-focus-file/);
  assert.doesNotMatch(failed.reason, /growth_past_forecast/);
});

test("a failed growth fetch names its recovery in capBrakesWarning and in the growth_unread reason", async () => {
  const evaluateSize = async () => { throw new Error("the size read must not run after a failed fetch"); };
  const failed = await detectWithForecast({
    checkBaseFreshness: async () => ({ ok: false, error: "base_fetch_failed", message: "network down", recovery: "allow the sandbox write" }),
    evaluateSize,
  });
  assert.match(failed.capBrakesWarning, /\(base_fetch_failed: network down; recovery: allow the sandbox write\)/);
  assert.match(failed.reason, /growth_unread: .*\(base_fetch_failed: network down; recovery: allow the sandbox write\)/);
  const thrown = await detectWithForecast({ checkBaseFreshness: async () => { throw new Error("boom"); }, evaluateSize });
  assert.match(thrown.capBrakesWarning, /; recovery: retry the detector; fix the network or git remote access/);
});

test("a growth size read that throws with a forecast stops the lane instead of routing the fixer", async () => {
  const failed = await detectWithForecast({ evaluateSize: async () => { throw new Error("git diff failed"); } });
  assert.equal(failed.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert.match(failed.reason, /growth_unread: .*\(git diff failed\)/);
});

// Issue 3464 AC5/AC6/AC9: a failed linked-issue body fetch (null body) leaves the forecast unread, so the lane stops with growth_unread instead of warning "no forecast line".
{
  const isDraft = false;
  test(`a failed linked-issue body fetch on a ready PR stops the lane with growth_unread and names the failed read`, async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-cap-brakes-forecast-unread-"));
    try {
      initGitFixture(tempDir, { branch: "main" });
      await writeFile(path.join(tempDir, ".devloops.json"), JSON.stringify({ version: 1 }));
      const headSha = "abc1234567".repeat(4);
      const gate = isDraft ? "draft_gate" : "pre_approval_gate";
      const findings = path.join(tempDir, "tmp", "gate-findings", "owner-repo", "pr-10");
      await mkdir(findings, { recursive: true });
      await writeSealed(path.join(findings, `${gate}-${headSha}.json`), JSON.stringify({ repo: "owner/repo", pr: 10, gate, headSha, verdict: "findings_present", loggedAt: "2026-11-16T00:00:00.000Z", findings: [{ severity: "medium", summary: "x", file: "src/x.mjs", line: 1, judgeDisposition: "act", judgeFix: "fix x" }] }));
      const body = renderGateReviewCommentBody({ gate, headSha, verdict: "findings_present", findingsSummary: "1 finding", nextAction: "fix" });
      const env = await capFixedDetectorEnv(tempDir, { isDraft, headSha, draftGateBody: body, linkedIssueBody: null });
      const result = await detectPrGateCoordinationState({ repo: "owner/repo", pr: 10 }, buildMockRuntime(env, { repoRoot: tempDir, evaluateEarlySurface: PASS_EARLY_SURFACE, evaluateSize: async () => { throw new Error("no size read without a forecast"); } }));
      assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, result.reason);
      assert.match(result.reason, /growth_unread: .*could not be read \(.*linked issue #900 could not be fetched\)/);
      assert.match(result.capBrakesWarning, /linked issue #900 could not be fetched/);
      assert.doesNotMatch(result.capBrakesWarning, /has no `- forecast:/);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
}

// A failed fetch of issue #901 listed after the fetched #900 (ACs, no forecast line) cannot be the forecast source: AC6 warns and does not stop.
test("a failed linked-issue fetch listed after a fetched issue with ACs and no forecast line warns and does not stop with growth_unread", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-cap-brakes-later-failed-"));
  try {
    initGitFixture(tempDir, { branch: "main" });
    await writeFile(path.join(tempDir, ".devloops.json"), JSON.stringify({ version: 1 }));
    const headSha = "abc1234567".repeat(4);
    const findings = path.join(tempDir, "tmp", "gate-findings", "owner-repo", "pr-10");
    await mkdir(findings, { recursive: true });
    await writeSealed(path.join(findings, `pre_approval_gate-${headSha}.json`), JSON.stringify({ repo: "owner/repo", pr: 10, gate: "pre_approval_gate", headSha, verdict: "findings_present", loggedAt: "2026-11-16T00:00:00.000Z", findings: [{ severity: "medium", summary: "x", file: "src/x.mjs", line: 1, judgeDisposition: "act", judgeFix: "fix x" }] }));
    const issueBody = "## Acceptance criteria\n\n- [ ] Round count resets on new head\n\n## AC / DoD matrix\n\n| Criterion outcome | Required completion evidence |\n|---|---|\n| the round count resets on a new head | a focused test proves the reset on a new head |\n\n## Non-goals\n\n- None.\n";
    const body = renderGateReviewCommentBody({ gate: "pre_approval_gate", headSha, verdict: "findings_present", findingsSummary: "1 finding", nextAction: "fix" });
    const env = await capFixedDetectorEnv(tempDir, { isDraft: false, headSha, draftGateBody: body, linkedIssueBody: issueBody, failedLaterIssue: true });
    const result = await detectPrGateCoordinationState({ repo: "owner/repo", pr: 10 }, buildMockRuntime(env, { repoRoot: tempDir, evaluateEarlySurface: PASS_EARLY_SURFACE }));
    assert.doesNotMatch(result.reason, /growth_unread/, result.reason);
    assert.match(result.capBrakesWarning, /linked issue #900 has no `- forecast:/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// GATE-EXEC-CAP-BRAKES (AC4): a ready PR whose posted pre_approval_gate round past the cap holds an open threat-model high stops for the operator; a high of another angle goes to the fixer.
async function detectReadyPastCap({ angle, cleared = false, severity = "high", priorRounds = 2 }) {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pre-floor-"));
  try {
    initGitFixture(tempDir, { branch: "main" });
    await writeFile(path.join(tempDir, ".devloops.json"), JSON.stringify({ version: 1, refinement: { maxCopilotRounds: 0 }, gates: { preApproval: { maxReviewRounds: 2 } } }));
    const headSha = "abc1234567".repeat(4);
    const findings = path.join(tempDir, "tmp", "gate-findings", "owner-repo", "pr-10");
    await mkdir(findings, { recursive: true });
    const ledger = (head, loggedAt, list) => writeSealed(path.join(findings, `pre_approval_gate-${head}.json`), JSON.stringify({ repo: "owner/repo", pr: 10, gate: "pre_approval_gate", headSha: head, verdict: "findings_present", loggedAt, findings: list }));
    // Two closed prior rounds, so the posted round at the head is past the cap (cap 2, round 3).
    for (const [i, c] of ["1", "2", "3", "4"].slice(0, priorRounds).entries()) await ledger(c.repeat(40), `2026-11-15T00:0${i + 1}:00.000Z`, [{ severity: "medium", summary: `prior ${i}`, file: "src/x.mjs", line: 1, judgeDisposition: "act", judgeFix: "fix x" }]);
    const finding = { severity, angle, summary: "forged approval", file: "src/x.mjs", line: 3, judgeDisposition: "act", judgeFix: "verify the signer" };
    await ledger(headSha, "2026-11-16T00:00:00.000Z", [finding]);
    const operatorFocusFile = cleared ? path.join(tempDir, "focus.json") : undefined;
    if (cleared) await writeFile(operatorFocusFile, JSON.stringify({ items: [{ fingerprint: fingerprintFinding(finding), decision: "fix it" }] }));
    const draft = renderGateReviewCommentBody({ gate: "draft_gate", headSha, verdict: "clean", findingsSummary: "clean", nextAction: "ready" });
    const body = renderGateReviewCommentBody({ gate: "pre_approval_gate", headSha, verdict: "findings_present", findingsSummary: "1 finding", nextAction: "fix" });
    const env = await capFixedDetectorEnv(tempDir, { isDraft: false, headSha, draftGateBody: [draft, body] });
    return await detectPrGateCoordinationState({ repo: "owner/repo", pr: 10, operatorFocusFile }, buildMockRuntime(env, { repoRoot: tempDir, evaluateEarlySurface: PASS_EARLY_SURFACE }));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

test("a ready PR past the pre_approval_gate cap with an open threat-model high reports blocked on an operator decision, and a holistic high goes to the fixer", async () => {
  const stopped = await detectReadyPastCap({ angle: "threat-model" });
  assert.equal(stopped.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, stopped.reason);
  assert.equal(stopped.blockedOn, "operator_decision");
  assert.match(stopped.reason, /forged approval/);
  const other = await detectReadyPastCap({ angle: "holistic" });
  assert.equal(other.nextAction, PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK, other.reason);
  assert.match(other.agentRemedy.command, /--gate pre_approval_gate/);
  assert.doesNotMatch(other.agentRemedy.command, /--operator-focus-file/);
  const cleared = await detectReadyPastCap({ angle: "threat-model", cleared: true });
  assert.equal(cleared.nextAction, PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK, cleared.reason);
  assert.match(cleared.agentRemedy.command, /--gate pre_approval_gate.*--operator-focus-file/);
  const low = await detectReadyPastCap({ angle: "holistic", severity: "low" });
  assert.equal(low.nextAction, PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK, low.reason);
  const nit = await detectReadyPastCap({ angle: "holistic", severity: "nit" });
  assert.notEqual(nit.nextAction, PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK);
});

test("the stop after a posted round 5 at cap 2 offers no focus file as the keyless exit of round 6", async () => {
  const stopped = await detectReadyPastCap({ angle: "threat-model", priorRounds: 4 });
  assert.equal(stopped.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, stopped.reason);
  assert.match(stopped.recovery, /Grant pre_approval_gate round 6 /);
  assert.match(stopped.recovery, /Keyless exit: /);
  assert.doesNotMatch(stopped.recovery, /or passes an operator focus file/);
});

test("detectPrGateCoordinationState forwards --operator-focus-file into the cap brakes: a full file clears the round_cap_reached stop", async () => {
  const stopped = await detectWithPriorLedger("x", { pastCap: true });
  assert.equal(stopped.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert.match(stopped.reason, /round_cap_reached/);
  assertCeilingRecovery(stopped);
  const cleared = await detectWithPriorLedger("x", { pastCap: true, withFocusFile: true });
  assert.doesNotMatch(cleared.reason, /round_cap_reached/, cleared.reason);
  assert.notEqual(cleared.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, cleared.reason);
});

// Issue 3464: a draft PR past the scoped final round is cleared by a focus file deciding every act fingerprint of the latest judged round.
async function detectPastScopedRound({ withFocusFile }) {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-scoped-final-clear-"));
  try {
    initGitFixture(tempDir, { branch: "main" });
    await writeFile(path.join(tempDir, ".devloops.json"), JSON.stringify({ version: 1, gates: { draft: { maxReviewRounds: 1 } } }));
    const headSha = "abc1234567".repeat(4);
    const findings = path.join(tempDir, "tmp", "gate-findings", "owner-repo", "pr-10");
    await mkdir(findings, { recursive: true });
    const act = (k) => ({ severity: "medium", summary: `defect ${k}`, file: `src/${k}.mjs`, line: 1, judgeDisposition: "act", judgeFix: "fix it" });
    const ledger = (head, loggedAt, list) => writeSealed(path.join(findings, `draft_gate-${head}.json`), JSON.stringify({ repo: "owner/repo", pr: 10, gate: "draft_gate", headSha: head, verdict: "findings_present", loggedAt, findings: list }));
    // Cap 1: the head's ledger is round 4, past the ceiling of 3.
    await ledger("1".repeat(40), "2026-11-14T00:00:00.000Z", [act("a")]);
    await ledger("2".repeat(40), "2026-11-15T00:00:00.000Z", [act("b")]);
    await ledger("3".repeat(40), "2026-11-15T12:00:00.000Z", [act("d")]);
    await ledger(headSha, "2026-11-16T00:00:00.000Z", [act("c")]);
    let operatorFocusFile;
    if (withFocusFile) {
      const { items } = await resolveCapBrakes({ repo: "owner/repo", pr: 10, currentHeadSha: headSha, prData: { isDraft: true } }, { repoRoot: tempDir, config: { version: 1, gates: { draft: { maxReviewRounds: 1 } } } });
      operatorFocusFile = path.join(tempDir, "focus.json");
      await writeFile(operatorFocusFile, JSON.stringify({ items: items.map((item) => ({ fingerprint: item.slice(0, 16), decision: "fix it" })) }), "utf8");
    }
    // The poster composes blocked for a scoped round with act items.
    const body = renderGateReviewCommentBody({ gate: "draft_gate", headSha, verdict: "blocked", findingsSummary: "1 finding", nextAction: "stop" });
    const env = await capFixedDetectorEnv(tempDir, { isDraft: true, headSha, draftGateBody: body });
    return await detectPrGateCoordinationState({ repo: "owner/repo", pr: 10, operatorFocusFile }, buildMockRuntime(env, { repoRoot: tempDir, evaluateEarlySurface: PASS_EARLY_SURFACE }));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

test("an operator focus file deciding every act fingerprint clears the scoped-final-round stop of a draft PR", async () => {
  const stopped = await detectPastScopedRound({ withFocusFile: false });
  assert.equal(stopped.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  const cleared = await detectPastScopedRound({ withFocusFile: true });
  assert.equal(cleared.nextAction, PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK, cleared.reason);  assert.match(JSON.stringify(cleared.agentRemedy), /emit-fixer-work-order\.mjs.* --operator-focus-file <operator focus file>/);
});

// GATE-EXEC-CAP-BRAKES: one operator-clear predicate feeds the refusal and the fixer route of a draft PR.
// `sets` are the act keys of each round, one head per entry; with `forcedLast` the last head is a pure base merge of the one before, so it is a forced round (effective latest set: the one before).
async function detectDraftPastScope({ sets, fresh = false, forcedLast = false, decide, grant = null, truncateNewest = false }) {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-draft-past-scope-"));
  try {
    initGitFixture(tempDir, { branch: "main", commit: null });
    await writeFile(path.join(tempDir, ".devloops.json"), JSON.stringify({ version: 1, gates: { draft: { maxReviewRounds: 1 } } }));
    const commit = async (file, text, msg) => {
      await mkdir(path.dirname(path.join(tempDir, file)), { recursive: true });
      await writeFile(path.join(tempDir, file), text, "utf8");
      runGitFixture(tempDir, ["add", "-A"]);
      runGitFixture(tempDir, ["commit", "-q", "-m", msg]);
      return runGitFixture(tempDir, ["rev-parse", "HEAD"]).trim();
    };
    const baseSha = await commit("src/base.mjs", "export const b = 0;\n", "base");
    const heads = [];
    for (let i = 0; i < sets.length - (forcedLast ? 1 : 0); i += 1) heads.push(await commit("src/changed.mjs", `export const a = ${i + 1};\n`, `pr change ${i}`));
    if (forcedLast) {
      const prHead = heads.at(-1);
      runGitFixture(tempDir, ["checkout", "-q", "-b", "mainline", baseSha]);
      const mainSha = await commit("src/other.mjs", "export const o = 1;\n", "main advances");
      runGitFixture(tempDir, ["checkout", "-q", "--detach", prHead]);
      runGitFixture(tempDir, ["merge", "--no-ff", "--no-commit", mainSha]);
      runGitFixture(tempDir, ["commit", "-q", "-m", "merge main"]);
      heads.push(runGitFixture(tempDir, ["rev-parse", "HEAD"]).trim());
      runGitFixture(tempDir, ["update-ref", "refs/remotes/origin/main", mainSha]);
    }
    const headSha = heads.at(-1);
    const findings = path.join(tempDir, "tmp", "gate-findings", "owner-repo", "pr-10");
    await mkdir(findings, { recursive: true });
    const act = (k) => ({ severity: "medium", angle: "correctness", summary: `defect ${k}`, files: [`src/${k}.mjs`], line: 1, judgeDisposition: "act", judgeTitle: `defect ${k}`, judgeFix: "fix it" });
    for (const [i, head] of heads.entries()) await writeSealed(path.join(findings, `draft_gate-${head}.json`), JSON.stringify({ repo: "owner/repo", pr: 10, gate: "draft_gate", headSha: head, verdict: "findings_present", loggedAt: `2026-11-${10 + i}T00:00:00.000Z`, findings: sets[i].map(act) }));
    const ctx = { repo: "owner/repo", pr: 10, currentHeadSha: headSha, prData: { isDraft: true, baseRefName: "main" } };
    const brakes = await resolveCapBrakes(ctx, { repoRoot: tempDir, config: { version: 1, gates: { draft: { maxReviewRounds: 1 } } } });
    const fingerprints = brakes.items.map((item) => item.slice(0, 16));
    if (truncateNewest) await writeSealed(path.join(findings, `draft_gate-${headSha}.json`), "{ not json");
    let operatorFocusFile;
    if (decide) {
      operatorFocusFile = path.join(tempDir, "focus.json");
      await writeFile(operatorFocusFile, JSON.stringify({ items: decide(fingerprints).map((fingerprint) => ({ fingerprint, decision: "fix it" })) }), "utf8");
    }
    const body = renderGateReviewCommentBody({ gate: "draft_gate", headSha, verdict: "blocked", findingsSummary: "1 finding", nextAction: "stop" });
    const currentHead = fresh ? await commit("src/fixed.mjs", "export const fixed = true;", "fix") : headSha;
    // `grant` ({ env, grant, round }) signs the operator grant of `round` for the head the detector reads.
    if (grant) grant.grant({ gate: "draft_gate", round: grant.round, repo: "owner/repo", pr: 10, headSha: currentHead });
    const env = await capFixedDetectorEnv(tempDir, { isDraft: true, headSha: currentHead, draftGateBody: body });
    return { result: await detectPrGateCoordinationState({ repo: "owner/repo", pr: 10, operatorFocusFile }, buildMockRuntime({ ...env, ...(grant ? grantEnvOf(grant.env) : {}) }, { repoRoot: tempDir, evaluateEarlySurface: PASS_EARLY_SURFACE })), fingerprints, headSha: currentHead };
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

function assertCeilingRecovery(result) {
  assert.match(result.recovery, /[a-f0-9]{16}/);
  assert.match(result.recovery, /--operator-focus-file.*loop gate-coordination, write-gate-context\.mjs, upsert-checkpoint-verdict\.mjs and emit-fixer-work-order\.mjs/);
}

test("the draft detector reports recovery at cap+3 and an exhausted focus file after cap+3", async () => {
  const stopped = await detectDraftPastScope({ fresh: true, sets: [["a"], ["b"], ["c"]] });
  assertCeilingRecovery(stopped.result);
  const { result } = await detectDraftPastScope({ fresh: true, sets: [["a"], ["b"], ["c"], ["d"]] });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert.match(result.reason, /no longer clears/);
  assertCeilingRecovery(result);
  assert.match(result.recovery, /no longer clears.*maxReviewRounds.*retiring/);
  // A truncated newest ledger still counts, so the refusal stays; it names no act item of an older round (AC8).
  const truncated = (await detectDraftPastScope({ fresh: true, sets: [["a"], ["b"], ["c"]], truncateNewest: true })).result;
  assert.equal(truncated.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, truncated.reason);
  assert.doesNotMatch(truncated.reason, /Open act items:/);
  assert.match(truncated.reason, /open act items could not be read/);
  assert.doesNotMatch(truncated.reason, /no longer clears/);
});

test("a fresh ready head after cap+2 requires a covering focus file for one more pre-approval round", async () => {
  const options = { pastCap: true, freshRounds: 4 };
  const stopped = await detectWithPriorLedger("x", options);
  assert.equal(stopped.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, stopped.reason);
  assert.match(stopped.reason, /pre_approval_gate.*round_cap_reached.*Open act items: [a-f0-9]{16}/);
  assertCeilingRecovery(stopped);
  const truncated = await detectWithPriorLedger("x", { ...options, truncateNewest: true });
  assert.equal(truncated.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, truncated.reason);
  assert.doesNotMatch(truncated.reason, /Open act items:/);
  assert.match(truncated.reason, /open act items could not be read/);
  assert.doesNotMatch(truncated.reason, /no longer clears/);
  const cleared = await detectWithPriorLedger("x", { ...options, withFocusFile: true });
  assert.equal(cleared.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE, cleared.reason);
  const spent = await detectWithPriorLedger("x", { ...options, freshRounds: 5, withFocusFile: true });
  assert.match(spent.reason, /no longer clears/);
  assertCeilingRecovery(spent);
  assert.match(spent.recovery, /no longer clears.*maxReviewRounds.*retiring/);
});

// GATE-EXEC-CAP-BRAKES: a signed operator grant of exactly the refused round routes that round; the next round is refused again with its own question.
test("a draft round past the ceiling routes with a grant of that round and is refused again for the next round with the same env, and a refusal names the filled grant question", async () => {
  // Cap 1: the closed-round counts 3, 4 and 10 make rounds cap+3, cap+4 and cap+10.
  for (const sets of [[["a"], ["b"], ["c"]], [["a"], ["b"], ["c"], ["d"]], [["a"], ["b"], ["c"], ["d"], ["e"], ["f"], ["g"], ["h"], ["i"], ["j"]]]) {
    const round = sets.length + 1;
    const refused = await detectDraftPastScope({ fresh: true, sets });
    assert.equal(refused.result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, `round ${round}`);
    assert.equal(refused.result.blockedOn, "operator_decision");
    assert.ok(refused.result.recovery.includes(`\`Grant draft_gate round ${round} for owner/repo PR #10 at head ${refused.headSha}?\``), refused.result.recovery);
    assert.match(refused.result.recovery, /Keyless exit: without the hook key \(a keyless Pi or Codex host, the CI gate-evidence runner\) the operator raises `gates\.<draft\|preApproval>\.maxReviewRounds`/);
    const grantEnv = makeRoundGrantEnv();
    const granted = await detectDraftPastScope({ fresh: true, sets, grant: { ...grantEnv, round } });
    assert.notEqual(granted.result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, granted.result.reason);
    assert.doesNotMatch(String(granted.result.reason), /round_cap_reached/);
    // One more closed round with the same env, which signs only round r: the next round is refused again with its own question.
    const next = await detectDraftPastScope({ fresh: true, sets: [...sets, ["z"]], grant: { ...grantEnv, round } });
    assert.equal(next.result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, `a grant of round ${round} grants nothing at round ${round + 1}`);
    assert.equal(next.result.blockedOn, "operator_decision");
    assert.ok(next.result.recovery.includes(`\`Grant draft_gate round ${round + 1} for owner/repo PR #10 at head ${next.headSha}?\``), next.result.recovery);
  }
});

test("a pre_approval_gate round past the ceiling routes with a grant of that round only, and a keyless refusal keeps the exits", async () => {
  const options = { pastCap: true, freshRounds: 4 };
  const head = "abc1234567".repeat(4);
  const refused = await detectWithPriorLedger("x", options);
  assert.equal(refused.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, refused.reason);
  assert.equal(refused.blockedOn, "operator_decision");
  assert.ok(refused.recovery.includes(`\`Grant pre_approval_gate round 5 for owner/repo PR #10 at head ${head}?\``), refused.recovery);
  assert.match(refused.recovery, /Keyless exit: .*maxReviewRounds.*, or passes an operator focus file/);
  const grantEnv = makeRoundGrantEnv();
  const granted = await detectWithPriorLedger("x", { ...options, grant: { ...grantEnv, round: 5 } });
  assert.equal(granted.nextAction, PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE, granted.reason);
  const spent = await detectWithPriorLedger("x", { pastCap: true, freshRounds: 5, grant: { ...grantEnv, round: 5 } });
  assert.equal(spent.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, "the grant of round 5 does not open round 6");
  assert.ok(spent.recovery.includes(`\`Grant pre_approval_gate round 6 for owner/repo PR #10 at head ${head}?\``), spent.recovery);
  // A keyless runtime (no key in its approval directory) refuses the same round the granted runtime opened.
  const keyless = await detectWithPriorLedger("x", { ...options, grant: { ...makeRoundGrantEnv(), grant: () => {}, round: 5 } });
  assert.equal(keyless.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, keyless.reason);
});

test("the detector warns when it cannot fingerprint the latest refused round", async () => {
  const result = await detectWithPriorLedger({ toString: 1 }, { pastCap: true, freshRounds: 5 });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert.match(result.capBrakesWarning, /could not read open act fingerprints: [^)]+\)/);
});

test("a repeated draft act set past the ceiling is refused without a focus file and cleared by a full one, with no once-per-set reason", async () => {
  const sets = [["a"], ["c"], ["c"], ["c"]];
  const refused = await detectDraftPastScope({ sets });
  assert.equal(refused.result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, refused.result.reason);
  assert.match(refused.result.reason, /round_cap_reached/);
  assert.doesNotMatch(refused.result.reason, /already had its one re-open/);
  const { result } = await detectDraftPastScope({ sets, decide: (fps) => fps });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK, result.reason);
});

test("a base-merge-forced latest draft round past the ceiling is cleared when the focus file decides the latest closed round's set alone, with no union", async () => {
  const sets = [["a"], ["b"], ["c"], ["d"], ["e"]];
  // The forced latest head holds the set e; the effective rounds are four, past the ceiling of cap 1.
  const undecided = await detectDraftPastScope({ sets, forcedLast: true, decide: () => [] });
  assert.equal(undecided.result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, undecided.result.reason);
  assert.match(undecided.result.reason, /round_cap_reached/);
  assert.equal(undecided.fingerprints.length, 1, "only the latest closed round's set is named");
  const decided = await detectDraftPastScope({ sets, forcedLast: true, decide: (fps) => fps });
  assert.equal(decided.result.nextAction, PR_CHECKPOINT_ACTION.ADDRESS_REVIEW_FEEDBACK, decided.result.reason);
});

test("a cap-brakes read that throws a non-tamper error sets capBrakesWarning and keeps the route", async () => {
  const healthy = await detectWithPriorLedger("x");
  assert.match(healthy.capBrakesWarning, /the growth limit is not evaluated because the PR has no linked issue/);
  assert.doesNotMatch(healthy.capBrakesWarning, /could not be evaluated/);
  // A summary object whose own `toString` is not callable makes the brakes read throw while formatting the item text.
  const broken = await detectWithPriorLedger({ toString: 1 });
  assert.match(broken.capBrakesWarning, /^GATE-EXEC-CAP-BRAKES \(advisory\): the cap brakes could not be evaluated \(/);
  assert.equal(broken.nextAction, healthy.nextAction, "the route is unchanged");
});

test("a cap-brakes read over an unreadable prior ledger leaves the brakes unevaluated and sets capBrakesWarning (AC7)", async () => {
  const healthy = await detectWithPriorLedger("x");
  const corrupt = await detectWithPriorLedger("x", { corrupt: true });
  assert.match(corrupt.capBrakesWarning, /^GATE-EXEC-CAP-BRAKES \(advisory\): .*prior round ledger draft_gate-1+\.json is unreadable/);
  assert.equal(corrupt.nextAction, healthy.nextAction, "the route is unchanged");
  // An unreadable ledger directory is not an empty one (AC8).
  const absent = await detectWithPriorLedger("x", { noFindings: "absent" });
  const notDir = await detectWithPriorLedger("x", { noFindings: "file" });
  assert.match(notDir.capBrakesWarning, /^GATE-EXEC-CAP-BRAKES \(advisory\): .*prior round ledger directory is unreadable/);
  assert.equal(notDir.nextAction, absent.nextAction, "the route is unchanged");
});

test("a cap-brakes read that meets a tampered sealed ledger propagates OUT_OF_BAND_WRITE", async () => {
  await assert.rejects(detectWithPriorLedger("x", { tamper: true }), (error) => error.code === OUT_OF_BAND_WRITE);
});

// Issue 3589: an operator decision on every act fingerprint of the latest judged round marks the cap brakes operatorCleared.
async function capBrakesLedgers(gate, heads, { sets = heads.map(() => ["a", "b"]) } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cap-brakes-operator-"));
  const act = (k) => ({ severity: "medium", angle: "correctness", summary: `defect ${k}`, files: [`src/${k}.mjs`], line: 1, judgeDisposition: "act", judgeTitle: `defect ${k}`, judgeFix: "fix it" });
  for (const [i, head] of heads.entries()) {
    const file = path.join(dir, "tmp", "gate-findings", "owner-repo", "pr-10", `${gate}-${head}.json`);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ repo: "owner/repo", pr: 10, gate, headSha: head, verdict: "findings_present", loggedAt: `2026-11-0${i + 1}T00:00:00.000Z`, findings: sets[i].map(act) }), "utf8");
  }
  const head = heads.at(-1);
  const ctx = { repo: "owner/repo", pr: 10, currentHeadSha: head, prData: { isDraft: gate === "draft_gate" } };
  const brakes = (operatorFocusFile) => resolveCapBrakes(ctx, { repoRoot: dir, config: { version: 1 }, operatorFocusFile });
  const fingerprints = (await brakes()).items.map((item) => item.slice(0, 16));
  const focus = async (fps, name = "focus.json") => { const f = path.join(dir, name); await writeFile(f, JSON.stringify({ items: fps.map((fingerprint) => ({ fingerprint, decision: "fix it" })) }), "utf8"); return f; };
  return { dir, head, brakes, fingerprints, focus };
}

test("resolveCapBrakes sets operatorCleared only when every act fingerprint has a decision in the direct focus file; an issued fixer plan alone clears nothing", async () => {
  const heads = ["1", "2", "3"].map((c) => c.repeat(40));
  const t = await capBrakesLedgers("pre_approval_gate", heads, { sets: [["a", "b", "c"], ["a", "b"], ["a", "b"]] });
  try {
    assert.equal((await t.brakes()).operatorCleared, undefined, "no file");
    assert.equal((await t.brakes(await t.focus(t.fingerprints.slice(0, 1)))).operatorCleared, undefined, "a partial file");
    assert.equal((await t.brakes(await t.focus(t.fingerprints))).operatorCleared, true, "a full file");
    const workOrder = { gate: "pre_approval_gate", headSha: t.head, operatorFocus: { items: t.fingerprints.map((fingerprint) => ({ fingerprint, decision: "fix it" })) } };
    const plan = path.join(t.dir, "tmp", "gate-fixer", "owner-repo", "pr-10", "fixer-emit-plan.json");
    await mkdir(path.dirname(plan), { recursive: true });
    await writeFile(plan, JSON.stringify({ workOrder, workOrderDigest: workOrderDigest(workOrder) }), "utf8");
    assert.equal((await t.brakes()).operatorCleared, undefined, "a decision only in the issued fixer plan clears nothing");
  } finally {
    await rm(t.dir, { recursive: true, force: true });
  }
});

test("resolveCapBrakes keeps the cap stop (no operatorCleared) when the focus file fails to read", async () => {
  const t = await capBrakesLedgers("pre_approval_gate", ["1", "2", "3"].map((c) => c.repeat(40)), { sets: [["a", "b"], ["a", "b"], ["a", "b"]] });
  try {
    const file = path.join(t.dir, "bad-focus.json");
    await writeFile(file, "{ not json", "utf8");
    const facts = await t.brakes(file);
    assert.ok(facts?.items.length > 0, "the cap stop facts survive");
    assert.equal(facts.operatorCleared, undefined);
  } finally {
    await rm(t.dir, { recursive: true, force: true });
  }
});

test("resolveCapBrakes: a repeat that sits only at the cap round is outside the once-per-set window and still clears", async () => {
  const t = await capBrakesLedgers("pre_approval_gate", ["1", "2", "3", "4"].map((c) => c.repeat(40)), { sets: [["x"], ["a", "b"], ["c"], ["a", "b"]] });
  try {
    assert.equal((await t.brakes(await t.focus(t.fingerprints))).operatorCleared, true);
  } finally {
    await rm(t.dir, { recursive: true, force: true });
  }
});

test("resolveCapBrakes: the once-per-set rule is deleted, so a repeated act set clears on both gates and carries no notClearable fact", async () => {
  const pre = await capBrakesLedgers("pre_approval_gate", ["1", "2", "3", "4"].map((c) => c.repeat(40)));
  const draft = await capBrakesLedgers("draft_gate", ["1", "2", "3"].map((c) => c.repeat(40)));
  try {
    assert.equal((await pre.brakes(await pre.focus(pre.fingerprints))).operatorCleared, true, "the set repeats past the ceiling and still clears");
    assert.equal((await pre.brakes(await pre.focus(pre.fingerprints))).notClearable, undefined, "no notClearable fact");
    assert.equal((await draft.brakes(await draft.focus(draft.fingerprints))).notClearable, undefined, "no notClearable fact");
    assert.equal((await draft.brakes(await draft.focus(draft.fingerprints))).operatorCleared, true);
  } finally {
    await rm(pre.dir, { recursive: true, force: true });
    await rm(draft.dir, { recursive: true, force: true });
  }
});

// The direct file decides the latest closed round's set alone. The pre_approval_gate round holds two items and a decision on one clears nothing; the draft_gate round holds one item, so its decision clears.
// The third case runs at cap 1 (round_cap_reached): the forced latest round clears from the full file there too.
for (const [gate, expected, config] of [["pre_approval_gate", undefined, { version: 1 }], ["draft_gate", true, { version: 1 }], ["pre_approval_gate", undefined, { version: 1, gates: { preApproval: { maxReviewRounds: 1 } } }]]) test(`resolveCapBrakes: a focus file that decides only a base-merge current-head round ${expected ? "clears" : "does not clear"} the ${gate} stop at cap ${config.gates?.preApproval?.maxReviewRounds ?? "default"}`, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cap-brakes-forced-"));
  try {
    initGitFixture(dir, { branch: "main", commit: null });
    const commit = async (file, text, msg) => {
      await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
      await writeFile(path.join(dir, file), text, "utf8");
      runGitFixture(dir, ["add", "-A"]);
      runGitFixture(dir, ["commit", "-q", "-m", msg]);
      return runGitFixture(dir, ["rev-parse", "HEAD"]).trim();
    };
    const baseSha = await commit("src/changed.mjs", "export const a = 1;\n", "base");
    const prHead = await commit("src/changed.mjs", "export const a = 2;\n", "pr change");
    runGitFixture(dir, ["checkout", "-q", "-b", "mainline", baseSha]);
    const mainSha = await commit("src/other.mjs", "export const o = 1;\n", "main advances");
    runGitFixture(dir, ["checkout", "-q", "--detach", prHead]);
    runGitFixture(dir, ["merge", "--no-ff", "--no-commit", mainSha]);
    runGitFixture(dir, ["commit", "-q", "-m", "merge main"]);
    const mergedHead = runGitFixture(dir, ["rev-parse", "HEAD"]).trim();
    runGitFixture(dir, ["update-ref", "refs/remotes/origin/main", mainSha]);
    const act = (k) => ({ severity: "medium", angle: "correctness", summary: `defect ${k}`, files: [`src/${k}.mjs`], line: 1, judgeDisposition: "act", judgeTitle: `defect ${k}`, judgeFix: "fix it" });
    const ledgerDir = path.join(dir, "tmp", "gate-findings", "owner-repo", "pr-10");
    await mkdir(ledgerDir, { recursive: true });
    for (const [i, [head, keys]] of [[baseSha, ["a", "b"]], [prHead, ["a", "b"]], [mergedHead, gate === "pre_approval_gate" ? ["c", "a"] : ["c"]]].entries()) {
      await writeFile(path.join(ledgerDir, `${gate}-${head}.json`), JSON.stringify({ repo: "owner/repo", pr: 10, gate, headSha: head, verdict: "findings_present", loggedAt: `2026-11-0${i + 1}T00:00:00.000Z`, findings: keys.map(act) }), "utf8");
    }
    const ctx = { repo: "owner/repo", pr: 10, currentHeadSha: mergedHead, prData: { isDraft: gate === "draft_gate", baseRefName: "main" } };
    const brakes = (operatorFocusFile) => resolveCapBrakes(ctx, { repoRoot: dir, config, operatorFocusFile });
    const fingerprints = (await brakes()).items.map((item) => item.slice(0, 16));
    const [forced] = fingerprints;
    const focus = path.join(dir, "focus.json");
    await writeFile(focus, JSON.stringify({ items: [{ fingerprint: forced, decision: "fix it" }] }), "utf8");
    assert.equal((await brakes(focus)).operatorCleared, expected);
    // Only the latest closed round's set is listed and decided; there is no union with an earlier effective round.
    if (gate === "pre_approval_gate") {
      assert.equal(fingerprints.length, 2, "the latest closed round's two items are listed");
      await writeFile(focus, JSON.stringify({ items: fingerprints.map((fingerprint) => ({ fingerprint, decision: "fix it" })) }), "utf8");
      assert.equal((await brakes(focus)).operatorCleared, true);
      // An issued fixer plan alone clears nothing (GATE-EXEC-CAP-BRAKES).
      const workOrder = { gate, headSha: mergedHead, operatorFocus: { items: fingerprints.map((fingerprint) => ({ fingerprint, decision: "fix it" })) } };
      const plan = path.join(dir, "tmp", "gate-fixer", "owner-repo", "pr-10", "fixer-emit-plan.json");
      await mkdir(path.dirname(plan), { recursive: true });
      await writeFile(plan, JSON.stringify({ workOrder, workOrderDigest: workOrderDigest(workOrder) }), "utf8");
      assert.equal((await brakes()).operatorCleared, undefined, "a plan alone clears nothing");
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("loop gate-coordination resolves a relative --operator-focus-file against cwd, as the emitter does", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cap-brakes-relative-"));
  const origCwd = process.cwd();
  try {
    await mkdir(path.join(dir, "sub"));
    await writeFile(path.join(dir, "sub", "focus.json"), JSON.stringify({ items: [{ fingerprint: "a".repeat(16), decision: "fix it" }] }), "utf8");
    process.chdir(path.join(dir, "sub"));
    const runChild = useGhBridge(async () => { throw new Error("GitHub was read"); });
    // The file exists only under the subdirectory cwd: validation passes and the run reaches the first GitHub read.
    await assert.rejects(detectPrGateCoordinationState({ repo: "o/r", pr: 1, operatorFocusFile: "focus.json" }, { repoRoot: dir, runChild }), /GitHub was read/);
  } finally {
    process.chdir(origCwd);
    await rm(dir, { recursive: true, force: true });
  }
});

test("loop gate-coordination refuses a malformed --operator-focus-file before any GitHub read", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cap-brakes-malformed-"));
  try {
    assert.equal(parseDetectPrGateCoordinationCliArgs(["--repo", "o/r", "--pr", "1", "--operator-focus-file", "f.json"]).operatorFocusFile, "f.json");
    assert.equal(parseDetectPrGateCoordinationCliArgs(["--repo", "o/r", "--pr", "1", "--operator-focus-file", "/abs/path/focus.json"]).operatorFocusFile, "/abs/path/focus.json");
    for (const bad of ["", " ", "\t"]) assert.throws(() => parseDetectPrGateCoordinationCliArgs(["--repo", "o/r", "--pr", "1", "--operator-focus-file", bad]), /--operator-focus-file/);
    const file = path.join(dir, "focus.json");
    await writeFile(file, "{ not json", "utf8");
    const runChild = async () => { throw new Error("GitHub was read"); };
    await assert.rejects(detectPrGateCoordinationState({ repo: "o/r", pr: 1, operatorFocusFile: file }, { repoRoot: dir, runChild }), /GATE-EXEC-OPERATOR-FOCUS|operator focus/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// GATE-EXEC-THREAD-DISPOSITION: the stale-thread route reads the same ledgers the next pre_approval_gate round's fixed-act close reads.
describe("onlyStaleGateRoundThreadsOpen", () => {
  const REPO = "owner/repo";
  const PR = 77;
  const GATE_LOGIN = "dev-loops-gate[bot]";
  const FINDING = { severity: "medium", angle: "perf", summary: "stale cache not invalidated" };

  const threadNode = ({ severity = "medium", author = GATE_LOGIN } = {}) => ({
    isResolved: false,
    comments: { nodes: [{ author: { login: author }, body: `${buildFindingMarker({ fp: fingerprintFinding(FINDING), severity, angle: "perf", round: 1 })}\n**${severity}** (\`perf\`): ${FINDING.summary}` }] },
  });

  async function staleCase(ledgers, { threads = [threadNode()], postedAtCurrentHead = false, postedVerdict = "clean", history = ["fix"], unreadable = false } = {}) {
    const repoRoot = await mkdtemp(path.join(os.tmpdir(), "dev-loops-stale-threads-"));
    try {
      initGitFixture(repoRoot);
      const a = runGitFixture(repoRoot, ["rev-parse", "HEAD"]);
      for (const step of history) {
        if (step === "merge") mergeBaseBranch(repoRoot);
        else runGitFixture(repoRoot, ["commit", "-q", "--allow-empty", "-m", step]);
      }
      const b = runGitFixture(repoRoot, ["rev-parse", "HEAD"]);
      const heads = { A: a, B: b, R: rewrittenCommit(repoRoot), X: "c".repeat(40) };
      const tmpRoot = path.join(repoRoot, "tmp");
      for (const { gate, head, findings = [{ ...FINDING, judgeDisposition: "act", judgeRationale: "fix it" }], verdict = "findings_present", loggedAt } of ledgers) {
        const file = buildLogPath({ repo: REPO, pr: PR, gate, headSha: heads[head], tmpRoot });
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, JSON.stringify({ repo: REPO, pr: PR, gate, headSha: heads[head], verdict, loggedAt, findings }), "utf8");
        if (unreadable) await writeFile(file, "{ not json", "utf8");
      }
      const runChild = useGhBridge(async () => ({ code: 0, stdout: JSON.stringify({ login: GATE_LOGIN }), stderr: "" }));
      return await onlyStaleGateRoundThreadsOpen({ threadsPayload: threads, repo: REPO, pr: PR, currentHeadSha: b, preApprovalGate: postedAtCurrentHead ? { visible: true, headSha: b.slice(0, 7), verdict: postedVerdict } : { visible: false }, runtime: { repoRoot, env: {}, ghCommand: "gh", runChild } });
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  }

  const ACT_AT_A = { gate: "pre_approval_gate", head: "A", loggedAt: "2026-09-10T00:00:00.000Z" };

  it("is true for a judge-act thread whose pre_approval_gate round ran at an ancestor head", async () => {
    assert.equal(await staleCase([ACT_AT_A]), true);
  });

  it("is true for a judge-act thread whose round ran at a head that is no ancestor of the current head", async () => {
    assert.equal(await staleCase([{ ...ACT_AT_A, head: "R" }]), true);
  });

  it("is false when only a base merge follows the act head", async () => {
    assert.equal(await staleCase([ACT_AT_A], { history: ["merge"] }), false);
  });

  it("is true when a PR commit follows a base merge", async () => {
    assert.equal(await staleCase([ACT_AT_A], { history: ["merge", "fix"] }), true);
  });

  it("is not read when git cannot read the range from the act head", async () => {
    assert.equal(await staleCase([{ ...ACT_AT_A, head: "X" }]), "not read");
    assert.equal(await staleCase([ACT_AT_A], { unreadable: true }), "not read", "nor when its ledger is unreadable");
  });

  it("is false for a question thread", async () => {
    assert.equal(await staleCase([ACT_AT_A], { threads: [threadNode({ severity: "question" })] }), false);
  });

  it("is false when only the other gate's ledger holds the ancestor act", async () => {
    assert.equal(await staleCase([{ ...ACT_AT_A, gate: "draft_gate" }]), false);
  });

  it("is false when a newer pre_approval_gate ledger rejected the finding, whatever the other gate holds", async () => {
    const reject = [{ ...FINDING, judgeDisposition: "reject", judgeRationale: "no" }];
    assert.equal(await staleCase([{ ...ACT_AT_A, findings: reject, loggedAt: "2026-09-11T00:00:00.000Z" }, { ...ACT_AT_A, gate: "draft_gate" }]), false);
  });

  const CLEAN_AT_B = { gate: "pre_approval_gate", head: "B", findings: [], verdict: "clean", loggedAt: "2026-09-12T00:00:00.000Z" };

  it("stays true when the round just run at the current head has a ledger but no posted verdict", async () => {
    assert.equal(await staleCase([ACT_AT_A, CLEAN_AT_B]), true);
  });

  it("is false when a pre_approval_gate verdict is already posted at the current head", async () => {
    assert.equal(await staleCase([ACT_AT_A, CLEAN_AT_B], { postedAtCurrentHead: true }), false);
  });

  it("is true when only a blocked pre_approval_gate verdict is posted at the current head", async () => {
    assert.equal(await staleCase([ACT_AT_A, CLEAN_AT_B], { postedAtCurrentHead: true, postedVerdict: "blocked" }), true);
  });

  it("is false when a findings_present pre_approval_gate verdict is posted at the current head", async () => {
    assert.equal(await staleCase([ACT_AT_A, CLEAN_AT_B], { postedAtCurrentHead: true, postedVerdict: "findings_present" }), false);
  });

  it("is false when the current head raised the finding again", async () => {
    assert.equal(await staleCase([ACT_AT_A, { gate: "pre_approval_gate", head: "B", loggedAt: "2026-09-12T00:00:00.000Z" }]), false);
  });

  it("is false when the open thread is not authored by the gate login", async () => {
    assert.equal(await staleCase([ACT_AT_A], { threads: [threadNode({ author: "someone-else" })] }), false);
  });

  it("is true when the only open thread has an unreadable finding marker, so the round runs and names it", async () => {
    const unreadable = threadNode();
    unreadable.comments.nodes[0].body = unreadable.comments.nodes[0].body.replace(" round=1", "");
    assert.equal(await staleCase([ACT_AT_A], { threads: [unreadable] }), true);
    // A comment that only quotes a broken marker on a later line is not skipped.
    unreadable.comments.nodes[0].body = `a note\n${unreadable.comments.nodes[0].body}`;
    assert.equal(await staleCase([ACT_AT_A], { threads: [unreadable] }), false);
  });

  // The ledger rejects the finding, so a marker that counts gives false and a skipped thread gives true.
  it.each([
    ["no judge comment", "round=1 -->", false],
    ["a known judge word", "round=1 --><!-- dev-loops:judge act -->", false],
    ["round=0", "round=0 -->", true],
    ["an unknown judge word", "round=1 --><!-- dev-loops:judge rejct -->", true],
  ])("a marker with %s", async (_form, tail, skipped) => {
    const thread = threadNode();
    thread.comments.nodes[0].body = thread.comments.nodes[0].body.replace(/round=1 -->(<!-- dev-loops:judge [a-z]+ -->)?/, tail);
    const reject = [{ ...FINDING, judgeDisposition: "reject", judgeRationale: "no" }];
    assert.equal(await staleCase([{ ...ACT_AT_A, findings: reject }], { threads: [thread] }), skipped);
  });

  it("checks the readable finding of a merged thread beside an unreadable marker", async () => {
    const merged = threadNode();
    merged.comments.nodes[0].body += "\n<!-- dev-loops:finding bbbbbbbbbbbbbbbb severity=low angle=perf -->";
    assert.equal(await staleCase([ACT_AT_A], { threads: [merged], history: ["merge"] }), false);
    assert.equal(await staleCase([ACT_AT_A], { threads: [merged] }), true);
    // The severity of a damaged first marker is not read.
    const damagedFirst = threadNode();
    damagedFirst.comments.nodes[0].body = `<!-- dev-loops:finding bbbbbbbbbbbbbbbb severity=question angle=perf round=0 -->\n${damagedFirst.comments.nodes[0].body}`;
    assert.equal(await staleCase([ACT_AT_A], { threads: [damagedFirst] }), true);
  });
});

test("renderCliText renders the launcher but keeps a quoted --title value byte-identical", () => {
  const cmd = "node <dev-loops-package-root>/cli/index.mjs pr edit --repo o/r --pr 7 --title 'docs: explain dev-loops loop startup'";
  assert.equal(renderCliText(cmd, { env: { CLAUDECODE: "1" } }), "dev-loops-run --repo-root <checkout> cli/index.mjs pr edit --repo o/r --pr 7 --title 'docs: explain dev-loops loop startup'");
  assert.equal(renderCliText(cmd, { env: {} }), cmd);
});

// GATE-EXEC-NO-DEAD-END low-only draft exit: round head A posted findings_present, fixed head F without a draft round of its own.
const LOW_ACT = { severity: "low", summary: "rename x", file: "src/x.mjs", line: 3, judgeDisposition: "act" };
async function detectLowOnly({ earlierRounds = 0, findings = [LOW_ACT], postedVerdict = "findings_present", fixed = true, ci, converged = false, laterHead = false, resolvedThreads = [], openRecord = false, retainedAtReviewed = false, focus, exitOnly = false, corrupt, compareFails = false, unreadDraftGate = false } = {}) {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pr-gate-low-only-"));
  try {
    initGitFixture(tempDir, { branch: "main" });
    const reviewed = "a1".repeat(20);
    const head = "f1".repeat(20);
    const findingsDir = path.join(tempDir, "tmp", "gate-findings", "owner-repo", "pr-10");
    await mkdir(findingsDir, { recursive: true });
    for (let n = 0; n <= earlierRounds; n += 1) {
      const sha = n === earlierRounds ? reviewed : String(n + 1).repeat(40);
      await writeSealed(path.join(findingsDir, `draft_gate-${sha}.json`), JSON.stringify({ repo: "owner/repo", pr: 10, gate: "draft_gate", headSha: sha, verdict: "findings_present", loggedAt: `2026-11-1${n}T00:00:00.000Z`, findings: n === earlierRounds ? findings : [] }));
    }
    if (retainedAtReviewed) {
      await writeSealed(path.join(findingsDir, `draft_gate-${reviewed}.round-1.json`), JSON.stringify({ repo: "owner/repo", pr: 10, gate: "draft_gate", headSha: reviewed, verdict: "findings_present", loggedAt: "2026-11-01T00:00:00.000Z", findings }));
    }
    // Without a delivery the plan is absent: an unrelated commit moved the head and no fixer handoff names it.
    if (fixed) await writeFixerDelivery(tempDir, { repo: "owner/repo", pr: 10, reviewed, fixed: head, actList: findings });
    // A human decision record of another round of this PR.
    if (openRecord) {
      const record = path.join(tempDir, "tmp", "gate-human-decisions", "owner-repo", "pr-10", `pre_approval_gate-${"9".repeat(40)}.json`);
      await mkdir(path.dirname(record), { recursive: true });
      await writeFile(record, JSON.stringify({ gate: "pre_approval_gate", headSha: "9".repeat(40), specDigest: "x", findings: [{ fingerprint: "f".repeat(16), rationale: "r" }] }));
    }
    const body = renderGateReviewCommentBody({ gate: "draft_gate", headSha: reviewed, verdict: postedVerdict, findingsSummary: "1 low", nextAction: "fix", ...(converged ? { converged: { fixerCommit: head, deltaDigest: `sha256:${"c".repeat(64)}` } } : {}) });
    const env = await capFixedDetectorEnv(tempDir, { isDraft: true, headSha: laterHead ? "e7".repeat(20) : head, draftGateBody: body, resolvedThreads, ...(ci ? { ci } : {}) });
    const runtime = buildMockRuntime(env, { repoRoot: tempDir, evaluateEarlySurface: PASS_EARLY_SURFACE, checkBaseFreshness: async () => ({ ok: true }) });
    const inner = runtime.runChild;
    runtime.runChild = async (cmd, args, ...rest) => {
      if (cmd === "gh" && args.join(" ").includes("/compare/")) return compareFails ? { code: 1, stdout: "", stderr: "boom" } : { code: 0, stdout: '{"status":"ahead"}\n', stderr: "" };
      // The login lookup is order-independent here: its position moves with the resolved threads.
      if (cmd === "gh" && args.join(" ") === "api user") return { code: 0, stdout: '{"login":"dev-loops-gate[bot]"}\n', stderr: "" };
      return inner(cmd, args, ...rest);
    };
    useGhBridge(runtime.runChild);
    let operatorFocusFile;
    if (focus) {
      operatorFocusFile = path.join(tempDir, "focus.json");
      await writeFile(operatorFocusFile, JSON.stringify({ items: focus }), "utf8");
    }
    if (corrupt) {
      const file = path.join(tempDir, "tmp", corrupt);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, "{");
    }
    if (exitOnly) {
      const gateEvidence = unreadDraftGate ? { draftGate: { visible: false }, unreadVerdicts: ["draftGate"] } : { draftGate: { verdict: postedVerdict, headSha: reviewed } };
      const context = { repo: "owner/repo", pr: 10, currentHeadSha: head, prData: { isDraft: true }, gateEvidence };
      return { reviewed, head, exit: await resolveLowOnlyDraftExit(context, { repoRoot: tempDir, runtime }) };
    }
    return { reviewed, head, result: await detectPrGateCoordinationState({ repo: "owner/repo", pr: 10, operatorFocusFile }, runtime) };
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

test("the low-only draft exit is not read after a failed compare, delivery or context read, and null without one", async () => {
  const exitOf = async (opts) => (await detectLowOnly({ ...opts, exitOnly: true })).exit;
  const delivery = "gate-fixer/owner-repo/pr-10";
  const body = { ...LOW_ACT, summary: "body", remedyKind: "pr_body" };
  assert.equal(await exitOf({ fixed: false }), null, "a missing plan is an answer");
  assert.equal(await exitOf({ findings: [LOW_ACT, body] }), null, "a missing context is an answer");
  for (const [label, opts] of [
    ["compare", { compareFails: true }],
    ["plan", { corrupt: `${delivery}/fixer-emit-plan.json` }],
    ["handoff", { corrupt: `${delivery}/f1-0000abcd/fixer-disposition.json` }],
    ["receipt", { corrupt: path.relative("tmp", pullReceiptPath("tmp", "gate-fixer/f1-0000abcd", "f1-0000abcd")) }],
    ["context", { findings: [LOW_ACT, body], corrupt: path.relative("tmp", buildGateContextPath({ repo: "owner/repo", pr: 10, gate: "draft_gate", headSha: "a1".repeat(20), tmpRoot: "tmp" })) }],
    ["reviews", { unreadDraftGate: true }],
  ]) {
    assert.equal(await exitOf(opts), "not read", label);
  }
});

test("a low-only round with an operator-deferred medium names the converged post with the focus file", async () => {
  const medium = { ...LOW_ACT, summary: "deferred medium", severity: "medium" };
  const { result } = await detectLowOnly({ findings: [LOW_ACT, medium], focus: [{ fingerprint: fingerprintFinding(medium), decision: "defer" }] });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, result.reason);
  assert.match(result.agentRemedy.command, /--operator-focus-file .*--converged-json /);
});

for (const [label, earlierRounds] of [["round 1", 0], ["the last round before the ceiling", 3]]) {
  test(`low-only draft round at ${label} with a delivered fix names the converged post and forbids run_draft_gate`, async () => {
    const { reviewed, head, result } = await detectLowOnly({ earlierRounds });
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, result.reason);
    assert.ok(result.forbiddenActions.includes(PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE));
    assert.ok(result.agentRemedy.command.includes(`--head-sha ${reviewed} `), result.agentRemedy?.command);
    assert.ok(result.agentRemedy.command.includes(`{"fixerCommit":"${head}"}`));
  });
}

for (const [label, opts] of [
  ["a medium accepted finding", { findings: [{ ...LOW_ACT, severity: "medium" }] }],
  ["a posted blocked verdict", { postedVerdict: "blocked" }],
  ["a pending human decision", { findings: [LOW_ACT, { ...LOW_ACT, summary: "undecidable", severity: "high", pendingHumanDecision: true }] }],
  ["an unrelated commit and no handoff", { fixed: false }],
]) {
  test(`low-only draft exit keeps run_draft_gate for ${label}`, async () => {
    const { result } = await detectLowOnly(opts);
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE, result.reason);
  });
}

test("a low-only round with a declined medium names the converged post", async () => {
  const medium = { ...LOW_ACT, summary: "declined medium", severity: "medium" };
  const { result } = await detectLowOnly({ findings: [LOW_ACT, medium], resolvedThreads: [declinedThread(medium)] });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, result.reason);
  assert.match(result.agentRemedy.command, /--converged-json/);
});

for (const [label, opts] of [
  ["an open human decision record of the PR", { openRecord: true }],
  ["a PR-body item whose reviewed body is unrecorded", { findings: [LOW_ACT, { ...LOW_ACT, summary: "body", remedyKind: "pr_body" }] }],
]) {
  test(`low-only draft exit keeps run_draft_gate for ${label}`, async () => {
    const { result } = await detectLowOnly(opts);
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE, result.reason);
  });
}

test("a decline reply older than the live ledger of A stays open beside a retained round ledger of A", async () => {
  const medium = { ...LOW_ACT, summary: "declined earlier", severity: "medium" };
  // The reply follows the retained round (11-01) and precedes the live ledger (11-10).
  const { result } = await detectLowOnly({ findings: [LOW_ACT, medium], retainedAtReviewed: true, resolvedThreads: [declinedThread(medium, { repliedAt: "2026-11-05T00:00:00.000Z" })] });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE, result.reason);
});

test("a later commit after a converged verdict at A with the delivered fix F returns to the draft round", async () => {
  const { result } = await detectLowOnly({ postedVerdict: "clean", converged: true, laterHead: true });
  assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE, result.reason);
});

test("low-only draft exit waits for CI at F and routes red CI to the CI fix", async () => {
  const pending = await detectLowOnly({ ci: { status: "IN_PROGRESS", conclusion: null } });
  assert.equal(pending.result.nextAction, PR_CHECKPOINT_ACTION.WAIT_FOR_CI, pending.result.reason);
  const failed = await detectLowOnly({ ci: { status: "COMPLETED", conclusion: "FAILURE" } });
  assert.equal(failed.result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED);
  assert.match(failed.result.recovery, /fix_ci_failure/);
});

test("a later commit after a converged post returns to the draft round, and past the ceiling to the operator with the accepted findings of A", async () => {
  const converged = { postedVerdict: "clean", fixed: false, converged: true, laterHead: true };
  const past = await detectLowOnly({ ...converged, earlierRounds: 6 });
  assert.equal(past.result.nextAction, PR_CHECKPOINT_ACTION.REPORT_BLOCKED, past.result.reason);
  assert.equal(past.result.blockedOn, "operator_decision");
  assert.match(past.result.recovery, new RegExp(`Open act items: ${fingerprintFinding(LOW_ACT)}`));
});

// GATE-EXEC-THREAD-DISPOSITION: a ready PR with a Copilot review on an earlier head and a stale judge-act gate thread after a fix commit.
describe("stale gate threads with a Copilot review on an earlier head", () => {
  const GATE_LOGIN = "dev-loops-gate[bot]";
  const FINDING = { severity: "medium", angle: "perf", summary: "stale cache not invalidated" };
  const node = (id, login, body) => ({ id, isResolved: false, comments: { nodes: [{ id: `${id}-c`, databaseId: id.length, body, authorAssociation: "OWNER", viewerDidAuthor: login === GATE_LOGIN, author: { login, __typename: login === "someone-else" ? "User" : "Bot" } }] } });
  const GATE_THREAD = node("gate-thread", GATE_LOGIN, `${buildFindingMarker({ fp: fingerprintFinding(FINDING), severity: "medium", angle: "perf", round: 1 })}\n**medium** (\`perf\`): ${FINDING.summary}`);

  async function detect(otherThreads = []) {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pr-gate-stale-thread-"));
    try {
      initGitFixture(tempDir, { branch: "main" });
      const actHead = runGitFixture(tempDir, ["rev-parse", "HEAD"]);
      runGitFixture(tempDir, ["commit", "-q", "--allow-empty", "-m", "fix"]);
      const head = runGitFixture(tempDir, ["rev-parse", "HEAD"]);
      const file = buildLogPath({ repo: "owner/repo", pr: 10, gate: "pre_approval_gate", headSha: actHead, tmpRoot: path.join(tempDir, "tmp") });
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, JSON.stringify({ repo: "owner/repo", pr: 10, gate: "pre_approval_gate", headSha: actHead, verdict: "findings_present", loggedAt: "2026-09-10T00:00:00.000Z", findings: [{ ...FINDING, judgeDisposition: "act", judgeRationale: "fix it" }] }));
      const env = await capFixedDetectorEnv(tempDir, {
        isDraft: false,
        headSha: head,
        draftGateBody: renderGateReviewCommentBody({ gate: "draft_gate", headSha: head, verdict: "clean", findingsSummary: "clean", nextAction: "mark ready for review" }),
        resolvedThreads: [GATE_THREAD, ...otherThreads],
        reviews: [{ author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", commit: { oid: actHead }, submittedAt: "2026-06-01T12:00:00Z" }],
      });
      const runtime = buildMockRuntime(env, { repoRoot: tempDir, evaluateEarlySurface: PASS_EARLY_SURFACE, checkBaseFreshness: async () => ({ ok: true }) });
      const inner = runtime.runChild;
      // The login lookup is order-independent here.
      runtime.runChild = useGhBridge(async (cmd, args, ...rest) => (cmd === "gh" && args.join(" ") === "api user"
        ? { code: 0, stdout: JSON.stringify({ login: GATE_LOGIN }), stderr: "" }
        : inner(cmd, args, ...rest)));
      return await detectPrGateCoordinationState({ repo: "owner/repo", pr: 10 }, runtime);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }

  it("requests the due Copilot round when only stale gate threads are open", async () => {
    const result = await detect();
    assert.equal(result.lifecycleState, "already_fixed_needs_reply_resolve", result.reason);
    assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REREQUEST_COPILOT_REVIEW, result.reason);
  });

  for (const [label, login] of [["Copilot", "copilot-pull-request-reviewer"], ["a person", "someone-else"]]) {
    it(`keeps reply/resolve with one more open thread from ${label}`, async () => {
      const result = await detect([node("other", login, "This needs a fix")]);
      assert.equal(result.nextAction, PR_CHECKPOINT_ACTION.REPLY_RESOLVE_REVIEW_THREADS, result.reason);
    });
  }
});

// The gate state record of `loop board`: written by main, read by no gate.
async function runRecordingMain(root, { head = "def56789abcdef", args = [], recordIo } = {}) {
  const env = await writeGhStub(root, [
    { stdout: jsonLine({ number: 266, state: "OPEN", isDraft: false, headRefOid: head, mergeStateStatus: "CLEAN", statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }], reviews: [] }) },
    { stdout: jsonLine({ users: [], teams: [] }) },
    { stdout: jsonLine({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }) },
    { stdout: jsonLine({ headRefOid: head }) },
    { stdout: jsonLine([[]]) },
    { stdout: "\n" },
  ]);
  let out = "";
  let err = "";
  const priorExitCode = process.exitCode;
  process.exitCode = 0;
  await main(["--repo", "owner/repo", "--pr", "266", ...args], {
    stdout: { write: (chunk) => { out += String(chunk); return true; } },
    stderr: { write: (chunk) => { err += String(chunk); return true; } },
    ...buildMockRuntime(env, { repoRoot: capFixtureRepoRoot, coordinationSnapshotRoot: root, recordIo }),
  });
  const code = process.exitCode;
  process.exitCode = priorExitCode ?? 0;
  assert.equal(err, "");
  return { code, out };
}
const withRecordRoot = async (fn) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dev-loops-gate-record-"));
  try {
    await fn(root, path.join(root, "gate-coordination", "owner-repo", "pr-266", "result.json"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};
const readRecord = async (file) => JSON.parse(await readFile(file, "utf8"));

test("gate state record: main records its result", () => withRecordRoot(async (root, file) => {
  const result = JSON.parse((await runRecordingMain(root)).out);
  const record = await readRecord(file);
  assert.ok(Date.parse(record.readAt));
  assert.deepEqual(record, { headSha: "def56789abcdef", readAt: record.readAt, lifecycleState: result.lifecycleState, nextAction: result.nextAction, reason: result.reason, blockedOn: result.blockedOn ?? null, mergeStateStatus: "CLEAN" });
}));

test("gate state record: --read-only records nothing", () => withRecordRoot(async (root, file) => {
  assert.equal((await runRecordingMain(root, { args: ["--read-only"] })).code, 0);
  await assert.rejects(access(file), { code: "ENOENT" });
}));

test("gate state record: a failed write removes the old record and changes neither output nor exit code", () => withRecordRoot(async (root, file) => {
  const written = await runRecordingMain(root);
  const failed = await runRecordingMain(root, { recordIo: { write: async () => { throw new Error("disk full"); } } });
  await assert.rejects(access(file), { code: "ENOENT" });
  assert.deepEqual(failed, written);
}));

test("gate state record: a later evaluation at the same or a new head replaces the record", () => withRecordRoot(async (root, file) => {
  await runRecordingMain(root);
  await writeFile(file, JSON.stringify({ headSha: "def56789abcdef", readAt: "2020-01-01T00:00:00.000Z" }));
  await runRecordingMain(root);
  assert.notEqual((await readRecord(file)).readAt, "2020-01-01T00:00:00.000Z");
  await runRecordingMain(root, { head: "0123456789abcd" });
  assert.equal((await readRecord(file)).headSha, "0123456789abcd");
}));
