import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { afterAll as after, beforeAll as before, test } from "bun:test";
import { evaluatePrSizeBudget as realEvaluatePrSizeBudget } from "../../scripts/loop/check-size-budget.mjs";
import { readyForReview } from "../../scripts/github/ready-for-review.mjs";
import { DEFAULT_TEST_PR_BODY, initGitFixture, initSizeBudgetFixtureRepo, repeatedLinesContent, makeGhMock as makeGhMockRaw, runGitFixture, runIdFreeEnv, runNode as runNodeHelper, trustCommentFixtures, trustGhEntries, withTempDir, writeGhStub as writeGhStubHelper, writeJson as writeJsonHelper } from "../_helpers.mjs";

import {
  assertGateValidationArtifact,
  assertJudgeSpecSourceMatchesLedger,
  buildCoordinationEvaluatorInput,
  buildInlineExecutionWarning,
  collectPreApprovalGateBlockers,
  composeBlockedBy,
  composeCheckpointVerdict,
  parseUpsertCheckpointVerdictCliArgs,
  normalizeStructuredFindings,
  renderAngleVerdictDigest,
  deriveEffectiveNextAction,
  renderGateReviewCommentBody,
  renderStructuredFindings,
  summarizeCheckpointVerdictText,
  summarizeExistingComment,
  main as mainUnderTest,
  upsertCheckpointVerdict as upsertWithCap,
} from "../../scripts/github/upsert-checkpoint-verdict.mjs";
import { formatCliError } from "../../scripts/lib/format-cli-error.mjs";
import { recordUnobservableRequest } from "../../scripts/loop/_unobservable-review-request-record.mjs";
import { claimRunnerOwnership } from "../../scripts/loop/_pr-runner-coordination.mjs";
import { detectStaleRunner } from "../../scripts/loop/_stale-runner-detection.mjs";
import { writeRunContext } from "@dev-loops/core/loop/run-context";
import { buildFanoutEnforcement, buildPreMergeGateCheck, deriveEvidenceState, detectCheckpointEvidence, EVIDENCE_STATE, evaluateInlineFanoutMode } from "../../scripts/github/detect-checkpoint-evidence.mjs";
import { buildLogPath, writeGateFindingsLog } from "../../scripts/github/write-gate-findings-log.mjs";
import { buildGateEmitPlanPath, buildGateFaninLedgerPath } from "../../scripts/github/_gate-artifact-paths.mjs";
import { writeSealed } from "../../scripts/github/_gate-artifact-seal.mjs";
import { buildGateContextPath, buildValidationResultsPath } from "../../scripts/github/write-gate-context.mjs";
import { loadPrGateCoordinationContext, writePrGateCoordinationSnapshot } from "../../scripts/loop/detect-pr-gate-coordination-state.mjs";
import { loadDevLoopConfig } from "@dev-loops/core/config";
import { evaluatePrGateCoordination, PR_CHECKPOINT_ACTION } from "@dev-loops/core/loop/pr-gate-coordination";
import { renderFallbackGateReviewCommentBody } from "../../skills/dev-loop/scripts/post-gate-verdict-fallback.mjs";
import { computeSpecDigest, extractSpecFromBody } from "@dev-loops/core/loop/spec-authority";
import { QUESTION_DEFER_REASON } from "@dev-loops/core/loop/gate-fanin";
import { collectFingerprints } from "../../scripts/github/_gate-finding-surface.mjs";

// The legacy input shapes in this file predate the round cap. A fixture repo root that does not set the cap gets
// maxReviewRounds: 0 (the cap has its own tests in upsert-checkpoint-verdict-round-cap.test.mjs).
async function capOff(dir) {
  if (!dir || path.resolve(dir) === process.cwd()) return;
  const file = path.join(dir, ".devloops");
  const text = await readFile(file, "utf8").catch(() => "version: 1\n");
  if (/maxReviewRounds/.test(text)) return;
  const draft = "  draft:\n    maxReviewRounds: 0\n";
  const patched = /^  draft:.*\n/m.test(text) ? text.replace(/^  draft:.*\n/m, (m) => `${m}    maxReviewRounds: 0\n`)
    : /^gates:.*\n/m.test(text) ? text.replace(/^gates:.*\n/m, (m) => `${m}${draft}`)
      : `${text.replace(/\n?$/, "\n")}gates:\n${draft}`;
  await writeFile(file, patched, "utf8");
}
const upsertCheckpointVerdict = async (options, deps = {}) => {
  await capOff(deps.repoRoot);
  return upsertWithCap(options, deps);
};
// #1592: several fixtures below deliberately keep pre-rename severity
// spellings ("must-fix"/"worth-fixing-now"/"nice-to-have") as INPUT — this is
// intentional backward-compat coverage (normalizeSeverity normalizes them on
// read), not stale fixture drift; do not mass-rewrite them to the canonical
// spelling.
// The header literal and its matcher are OWNED by packages/core: the shared
// summarizers' machine-artifact filter has to recognize the same line the
// producer renders.
import { GATE_REVIEW_COMMENT_HEADER_RE, isGateMachineArtifactBody, matchGateReviewCommentHeader, parseGateReviewCommentBody, summarizeGateReviewComments } from "@dev-loops/core/github/copilot-helpers";
import { buildFindingMarker, collectSuppressedFingerprints, FINDING_MARKER_RE, findOwnPendingReview, findOwnSubmittedReview, fingerprintFinding } from "../../scripts/github/_gate-finding-surface.mjs";

const scriptPath = path.resolve("scripts/github/upsert-checkpoint-verdict.mjs");

// Hermetic in-process runtime: the cascade (repo-root/ledger/coordination
// resolution) shells read-only `git` metadata reads via execFileSync, which
// bypass the injected runChild. Shadow `git` on PATH with a no-op stub so NO
// real git binary runs during the in-process tests; every read gracefully falls
// back (empty stdout → toplevel resolves to cwd, no worktrees, no coordination
// record). gh calls and the porcelain conflict-status read route through
// makeGhMock's runChild instead (a real subprocess is impossible there).
let gitStubDir = null;
let originalPath = null;
// This repo's own .devloops dogfoods gates.requireFanoutEvidence: true. Most
// tests below exercise behavior orthogonal to fan-out evidence (comment
// rendering, marker updates, blocking-severity checks — one test
// even pins "draft_gate blocks on high only" as a live regression guard on
// this repo's own config) against the ambient repoRoot (process.cwd(), the
// worktree root) on purpose. Rather than substituting a bare fixture config
// that would silently drop that coverage, mirror the real .devloops into an
// isolated repoRoot with ONLY requireFanoutEvidence flipped off — every other
// setting (angle pools, tiers, blocking severities) stays byte-identical to
// what upsertCheckpointVerdict resolves from the real repo. Used as the
// default repoRoot for tests that do not stage their own per-test config.
let fanoutDisabledRepoRoot = null;
before(async () => {
  gitStubDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-upsert-gitstub-"));
  const gitStubPath = path.join(gitStubDir, "git");
  // symbolic-ref answers the default-branch lookup of the trust-config load; ls-tree prints nothing, so the built-in trust defaults apply.
  // The all-zero base oid of the gh mocks resolves as a commit that holds no config file.
  await writeFile(gitStubPath, "#!/bin/sh\n[ \"$1\" = cat-file ] && case \"$3\" in *0000000000000000000000000000000000000000'^{commit}') exit 0;; *) exit 1;; esac\n[ \"$1\" = symbolic-ref ] && { echo refs/remotes/origin/main; exit 0; }\nexit 0\n", "utf8");
  await chmod(gitStubPath, 0o755);
  originalPath = process.env.PATH;
  process.env.PATH = [gitStubDir, process.env.PATH ?? ""].filter(Boolean).join(path.delimiter);

  fanoutDisabledRepoRoot = await mkdtemp(path.join(os.tmpdir(), "dev-loops-upsert-fanout-disabled-"));
  const realDevloops = await readFile(path.resolve(".devloops"), "utf8");
  const fanoutOff = realDevloops.replace("requireFanoutEvidence: true", "requireFanoutEvidence: false");
  assert.notEqual(fanoutOff, realDevloops, "expected to find gates.requireFanoutEvidence: true in the repo's own .devloops to patch for test isolation");
  // Config-hermeticity (issue #2055): pin the round cap to 2 so these tests own
  // their cap instead of inheriting the ambient .devloops refinement.maxCopilotRounds
  // (the fixture pins the cap to 2 regardless of the ambient value).
  // Assertions are unchanged.
  // The legacy input shapes below predate the round cap, so the default fixture turns it off (the cap has its own tests).
  const patched = fanoutOff.replace(/maxCopilotRounds: *\d+/, "maxCopilotRounds: 2").replace("\n  draft:\n", "\n  draft:\n    maxReviewRounds: 0\n");
  assert.match(patched, /maxCopilotRounds: 2/, "expected refinement.maxCopilotRounds in the repo's own .devloops to pin for test isolation");
  await writeFile(path.join(fanoutDisabledRepoRoot, ".devloops"), patched, "utf8");
});
after(async () => {
  if (originalPath !== null) process.env.PATH = originalPath;
  if (gitStubDir) await rm(gitStubDir, { recursive: true, force: true });
  if (fanoutDisabledRepoRoot) await rm(fanoutDisabledRepoRoot, { recursive: true, force: true });
});

// Inline mode is the default execution mode and now requires a non-empty
// --inline-reason (see FIX B). For tests that do not explicitly exercise the
// execution-mode flags, auto-append a default inline reason so the existing
// scenarios keep covering their original behavior. Tests that pass their own
// --execution-mode / --inline-reason (or that expect an argument error before
// the parser reaches the inline-reason check) are left untouched.
const DEFAULT_TEST_INLINE_REASON = "single-agent inline review (test)";
const augmentInlineReason = (args) => {
  if (args.includes("--execution-mode") || args.includes("--inline-reason")) {
    return args;
  }
  return [...args, "--inline-reason", DEFAULT_TEST_INLINE_REASON];
};

// Gate-formatted fixture comments/reviews need a maintainer identity (ADR 0248).
// Trusts in place so entries a test pushes after creating the mock stay visible.
const makeGhMock = (entries, options) => {
  entries.splice(0, entries.length, ...trustGhEntries(entries));
  return makeGhMockRaw(entries, options);
};

// Marker key: the local writeGhStub returns an env carrying its gh `entries` so
// runNode can replay them in-process (no gh/CLI subprocess) via makeGhMock.
const GH_MOCK_ENTRIES = Symbol.for("dev-loops.ghMockEntries");

// Run the CLI in-process when gh entries are stashed on the env (the common
// gate-coordination tests), mirroring main()'s output contract so the existing
// { code, stdout, stderr } assertions keep working unchanged: on success stdout
// is the emitResult JSON line and stderr carries any warnings the entry fn wrote
// PLUS the inline-execution warning main() appends; on a thrown error, exit 1
// with the same { ok:false, error } stderr envelope. Falls back to a real CLI
// spawn when no entries are stashed (parse-error / --force smokes with no env,
// and the claims/log-mode boundary tests that build env via writeGhStubHelper).
const runNode = async (args = [], options = {}) => {
  const augmented = augmentInlineReason(args);
  const entries = options.env?.[GH_MOCK_ENTRIES];
  if (!entries) {
    return runNodeHelper(scriptPath, augmented, {
      ...options,
      cwd: options.cwd ?? fanoutDisabledRepoRoot,
      env: runIdFreeEnv({
        ...(options.env ?? {}),
        DEVLOOPS_RUN_ID: options.env?.DEVLOOPS_RUN_ID ?? "",
      }),
    });
  }
  const { runChild, calls } = makeGhMock(entries, { repeatLastOnOverflow: true });
  // gh-only invocation count, for tests that asserted the PATH stub's counter
  // file (git conflict-status reads also route through runChild and are excluded).
  const ghCallCount = () => calls.filter((c) => c.command === "gh").length;
  let options_;
  try {
    options_ = parseUpsertCheckpointVerdictCliArgs(augmented);
  } catch (error) {
    return { code: 1, stdout: "", stderr: `${JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) })}\n`, ghCallCount };
  }
  const env = runIdFreeEnv({ ...options.env, DEVLOOPS_RUN_ID: options.env?.DEVLOOPS_RUN_ID ?? "" });
  delete env[GH_MOCK_ENTRIES];
  // Mirror the subprocess cwd: tests that stage a per-test .devloops pass
  // { cwd: tempDir }, so config (gate angle contract, rejectForeignAngles) must
  // resolve from there rather than the worktree root. Defaults to
  // fanoutDisabledRepoRoot (the worktree's own config, minus fan-out
  // enforcement) rather than the bare worktree root, so a test that does not
  // care about fan-out evidence is not incidentally subject to it.
  const repoRoot = options.cwd ?? fanoutDisabledRepoRoot;
  // Capture stderr the entry fn writes directly (e.g. foreign-angle warnings) so
  // the assembled stderr matches what the CLI subprocess would have emitted.
  const stderrChunks = [];
  const originalWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk, encoding, cb) => {
    stderrChunks.push(String(chunk));
    const done = typeof encoding === "function" ? encoding : cb;
    if (typeof done === "function") done();
    return true;
  };
  try {
    const result = await upsertCheckpointVerdict(options_, {
      env,
      ghCommand: "gh",
      repoRoot,
      runChild,
      // Injection seam for the pre_approval_gate size-budget auto-derive path
      // (#2185): a test may pass a fake evaluatePrSizeBudget to assert the
      // derived fields without a real git diff.
      ...(options.evaluatePrSizeBudget ? { evaluatePrSizeBudget: options.evaluatePrSizeBudget } : {}),
      ...(options.coordinationSnapshotRoot ? { coordinationSnapshotRoot: options.coordinationSnapshotRoot } : {}),
      ...(options.checkpointDir ? { checkpointDir: options.checkpointDir } : {}),
    });
    process.stderr.write = originalWrite;
    const inlineWarning = buildInlineExecutionWarning(result, options_);
    if (inlineWarning && !options_.silent) {
      stderrChunks.push(`${inlineWarning}\n`);
    }
    return { code: 0, stdout: `${JSON.stringify(result)}\n`, stderr: stderrChunks.join(""), ghCallCount, calls };
  } catch (error) {
    process.stderr.write = originalWrite;
    return {
      code: 1,
      stdout: "",
      stderr: `${stderrChunks.join("")}${formatCliError(error)}\n`,
      ghCallCount,
      calls,
    };
  }
};

// In-process gh stub: stash the entries on the returned env under GH_MOCK_ENTRIES
// so runNode replays them via makeGhMock. No PATH gh-stub files are written —
// the CLI logic runs in-process and every gh call is answered from `entries`
// (repeatLastOnOverflow mirrors the former PATH stub's sequential semantics).
async function writeGhStub(_tempDir, entries) {
  return { DEVLOOPS_RUN_ID: "", [GH_MOCK_ENTRIES]: entries };
}

function buildGateCoordinationEntries({
  repo = "owner/repo",
  pr = 17,
  headSha = "abc1234000000000000000000000000000000000",
  isDraft = true,
  state = "OPEN",
  statusCheckRollup = [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "FAILURE" }],
  reviews = [],
  reviewThreadsPayload = { data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } },
  issueComments = [],
  body = DEFAULT_TEST_PR_BODY,
  baseRefName,
}) {
  return [
    {
      assertArgs: ["pr", "view", String(pr), "--repo", repo, "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
      stdout: JSON.stringify({
        number: pr,
        state,
        isDraft,
        headRefOid: headSha,
        baseRefName,
        body,
        closingIssuesReferences: [],
        reviews,
        statusCheckRollup,
      }) + "\n",
    },
    {
      assertArgs: ["api", `repos/${repo}/pulls/${pr}/requested_reviewers`],
      stdout: '{"users":[],"teams":[]}\n',
    },
    {
      assertArgs: ["api", "graphql", `pr=${pr}`],
      stdout: JSON.stringify(reviewThreadsPayload) + "\n",
    },
    {
      assertArgs: ["pr", "view", String(pr), "--repo", repo, "--json", "headRefOid"],
      stdout: JSON.stringify({ headRefOid: headSha }) + "\n",
    },
    {
      assertArgs: ["api", "--paginate", "--slurp", `repos/${repo}/issues/${pr}/comments?per_page=100`],
      stdout: JSON.stringify(issueComments) + "\n",
    },
  ];
}

function buildGateComment({
  gate = "draft_gate",
  headSha = "abc1234000000000000000000000000000000000",
  verdict = "clean",
  findingsSummary = "no issues found",
  nextAction = "mark ready for review",
  commentId = 101,
  pr = 17,
  updatedAt = "2026-05-30T17:00:00Z",
}) {
  return {
    id: commentId,
    body: [
      `### Gate review: \`${gate}\``,
      "",
      `**Reviewed head SHA:** \`${headSha}\``,
      `**Verdict:** ${verdict}`,
      "",
      `**Findings summary:** ${findingsSummary}`,
      "",
      `**Next action:** ${nextAction}`,
    ].join("\n"),
    html_url: `https://github.com/owner/repo/pull/${pr}#issuecomment-${commentId}`,
    updated_at: updatedAt,
  };
}

test("buildInlineExecutionWarning reads the post result mode, not the parse-time default (#3573)", () => {
  const inlineOptions = { executionMode: "inline_single_agent", inlineReason: "tiny doc change" };
  assert.equal(buildInlineExecutionWarning({ executionMode: "fanout_fanin" }, inlineOptions), null);
  assert.equal(
    buildInlineExecutionWarning({ executionMode: "inline_single_agent" }, inlineOptions),
    "WARNING: gate ran inline_single_agent (not via the fan-out/fan-in review sub-loop). Reason: tiny doc change",
  );
  assert.equal(buildInlineExecutionWarning({}, { executionMode: "fanout_fanin" }), null);
});

// #1472: buildCoordinationEvaluatorInput is the exact function
// upsertCheckpointVerdict calls to assemble evaluatePrGateCoordination's
// input — not a re-implementation. Mutation check: replacing
// `coordinationContext.snapshot?.unresolvedThreadCount ?? null` with a
// hardcoded `null` in that function fails this assertion, unlike a test that
// reproduces the object literal independently.
test("summarizeExistingComment: a carried marker at the posting head is not the existing verdict, so upsert posts a new surface and leaves the origin comment alone", () => {
  const origin = "a".repeat(40);
  const head = "b".repeat(40);
  const base = { visible: true, verdict: "clean", contractComplete: true, commentId: 11, surface: "comment" };
  const plain = summarizeExistingComment({ strict: null, marker: { ...base, headSha: head }, headSha: head });
  assert.equal(plain?.commentId, 11, "an uncarried same-head marker still matches");
  const carried = summarizeExistingComment({ strict: null, marker: { ...base, headSha: head, carriedFrom: origin }, headSha: head });
  assert.equal(carried, null, "no existing surface: the origin comment is neither edited nor noop-ed");
});

test("buildCoordinationEvaluatorInput threads unresolvedThreadCount from coordinationContext.snapshot (#1472)", () => {
  const coordinationContext = {
    repo: "owner/repo",
    pr: 1460,
    currentHeadSha: "29aa40b7deadbeef",
    prData: { isDraft: false, state: "OPEN" },
    interpretation: { state: "round_cap_reached", sameHeadCleanConverged: false },
    disposition: { loopDisposition: "blocked" },
    snapshot: { ciStatus: "success", copilotReviewRoundCount: 2, unresolvedThreadCount: 0, copilotReviewRequestStatus: "none" },
    gateEvidence: {
      draftGate: { visible: true, headSha: "29aa40b7", verdict: "clean" },
      draftGateMarker: { visible: true, headSha: "29aa40b7", verdict: "clean", contractComplete: true },
      preApprovalGate: { visible: false },
      preApprovalGateMarker: { visible: false },
    },
    refinementArtifact: null,
  };
  const input = buildCoordinationEvaluatorInput({
    coordinationContext,
    maxCopilotRounds: 2,
    draftGateConfig: { requireCi: true },
    preApprovalGateConfig: { requireCi: true },
    reviewMode: null,
  });
  assert.equal(input.unresolvedThreadCount, 0);

  const nonZeroContext = { ...coordinationContext, snapshot: { ...coordinationContext.snapshot, unresolvedThreadCount: 4 } };
  const nonZeroInput = buildCoordinationEvaluatorInput({
    coordinationContext: nonZeroContext,
    maxCopilotRounds: 2,
    draftGateConfig: { requireCi: true },
    preApprovalGateConfig: { requireCi: true },
    reviewMode: null,
  });
  assert.equal(nonZeroInput.unresolvedThreadCount, 4);
});

// #1441: buildCoordinationEvaluatorInput is the exact function
// upsertCheckpointVerdict calls to assemble evaluatePrGateCoordination's
// input for the pre_approval_gate verdict that a stranded head-advanced
// Copilot review request deadlocks — the component whose refusal IS the
// reported deadlock. Mirrors the unresolvedThreadCount threading test above.
test("buildCoordinationEvaluatorInput threads postConvergenceReviewSuppressed from coordinationContext (#1441)", () => {
  const coordinationContext = {
    repo: "owner/repo",
    pr: 1460,
    currentHeadSha: "29aa40b7deadbeef",
    prData: { isDraft: false, state: "OPEN" },
    interpretation: { state: "round_cap_reached", sameHeadCleanConverged: false },
    disposition: { loopDisposition: "blocked" },
    snapshot: { ciStatus: "success", copilotReviewRoundCount: 2, unresolvedThreadCount: 0, copilotReviewRequestStatus: "none" },
    gateEvidence: {
      draftGate: { visible: true, headSha: "29aa40b7", verdict: "clean" },
      draftGateMarker: { visible: true, headSha: "29aa40b7", verdict: "clean", contractComplete: true },
      preApprovalGate: { visible: false },
      preApprovalGateMarker: { visible: false },
    },
    refinementArtifact: null,
    postConvergenceReviewSuppressed: true,
  };
  const input = buildCoordinationEvaluatorInput({
    coordinationContext,
    maxCopilotRounds: 2,
    draftGateConfig: { requireCi: true },
    preApprovalGateConfig: { requireCi: true },
    reviewMode: null,
  });
  assert.equal(input.postConvergenceReviewSuppressed, true);

  const unsuppressedContext = { ...coordinationContext, postConvergenceReviewSuppressed: false };
  const unsuppressedInput = buildCoordinationEvaluatorInput({
    coordinationContext: unsuppressedContext,
    maxCopilotRounds: 2,
    draftGateConfig: { requireCi: true },
    preApprovalGateConfig: { requireCi: true },
    reviewMode: null,
  });
  assert.equal(unsuppressedInput.postConvergenceReviewSuppressed, false);

  // A missing field (an older/unrelated coordinationContext shape) must coerce
  // to false rather than leaking `undefined` into the evaluator input.
  const missingFieldContext = { ...coordinationContext };
  delete missingFieldContext.postConvergenceReviewSuppressed;
  const missingFieldInput = buildCoordinationEvaluatorInput({
    coordinationContext: missingFieldContext,
    maxCopilotRounds: 2,
    draftGateConfig: { requireCi: true },
    preApprovalGateConfig: { requireCi: true },
    reviewMode: null,
  });
  assert.equal(missingFieldInput.postConvergenceReviewSuppressed, false);
});

test("buildCoordinationEvaluatorInput threads Copilot convergence and fails closed when it is absent (#2345)", () => {
  const coordinationContext = {
    repo: "owner/repo",
    pr: 2346,
    currentHeadSha: "29aa40b7deadbeef",
    prData: { isDraft: false, state: "OPEN" },
    interpretation: { state: "unresolved_feedback_present", sameHeadCleanConverged: false },
    disposition: { loopDisposition: "action_required" },
    snapshot: { ciStatus: "success", copilotReviewRoundCount: 1, unresolvedThreadCount: 0, copilotReviewOnCurrentHead: true },
    gateEvidence: {
      draftGate: { visible: true, headSha: "29aa40b7", verdict: "clean" },
      draftGateMarker: { visible: true, headSha: "29aa40b7", verdict: "clean", contractComplete: true },
      preApprovalGate: { visible: false },
      preApprovalGateMarker: { visible: false },
    },
    refinementArtifact: null,
  };
  const build = (context) => buildCoordinationEvaluatorInput({
    coordinationContext: context,
    maxCopilotRounds: 2,
    draftGateConfig: { requireCi: true },
    preApprovalGateConfig: { requireCi: true },
    reviewMode: null,
  });

  assert.equal(build({ ...coordinationContext, copilotBodyConvergence: { ok: true } }).copilotConvergenceOk, true);
  assert.equal(build({ ...coordinationContext, copilotBodyConvergence: { ok: false } }).copilotConvergenceOk, false);
  assert.equal(build(coordinationContext).copilotConvergenceOk, false);
});

// The poster is the artifact that WRITES the verdict; like its sibling
// severity consumers (consolidate-fanin, close-gate-findings,
// detect-checkpoint-evidence) it must fail closed on a config that failed
// schema validation instead of resolving gate config from the raw merged
// object. The refusal happens before any gh read, so no stub is needed.
test("upsert refuses to post when the worktree config failed schema validation", async () => {
  await withTempDir(async (tempDir) => {
    await writeFile(
      path.join(tempDir, ".devloops"),
      "version: 1\ngates:\n  draft:\n    blockCleanOnFindingSeverity:\n      - high\n",
      "utf8",
    );
    const result = await runNodeHelper(scriptPath, [
      "--repo", "owner/repo",
      "--pr", "17",
      "--gate", "draft_gate",
      "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean",
      "--findings-summary", "no issues found",
      "--next-action", "n/a",
      "--inline-reason", "config refusal test",
    ], { cwd: tempDir, env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }) });
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /could not be fully loaded\/validated; refusing to post a gate verdict/);
  }, { prefix: "dev-loops-upsert-invalid-config-" });
});

test("parseUpsertCheckpointVerdictCliArgs requires --next-action except on --gate review", () => {
  const base = ["--repo", "owner/repo", "--pr", "7", "--head-sha", "a".repeat(40), "--verdict", "clean", "--findings-summary", "none", "--inline-reason", "test"];
  assert.doesNotThrow(() => parseUpsertCheckpointVerdictCliArgs([...base, "--gate", "review"]));
  assert.throws(() => parseUpsertCheckpointVerdictCliArgs([...base, "--gate", "draft_gate"]), /--next-action/);
});

test("4819: --converged-json on pre_approval_gate is refused with a recovery that names the PR body edit and gate coordination with the focus file", () => {
  const base = ["--repo", "owner/repo", "--pr", "7", "--head-sha", "a".repeat(40), "--verdict", "clean", "--findings-summary", "none", "--next-action", "n", "--inline-reason", "test", "--converged-json", "c.json"];
  for (const [extra, focus] of [[[], "<path>"], [["--operator-focus-file", "my focus.json"], "'my focus.json'"]]) {
    assert.throws(() => parseUpsertCheckpointVerdictCliArgs([...base, "--gate", "pre_approval_gate", ...extra]), (error) => {
      assert.match(error.message, /--converged-json requires --gate draft_gate/);
      assert.equal(error.recovery, `edit the PR body with scripts/github/edit-pr.mjs, then run \`loop gate-coordination --repo owner/repo --pr 7 --operator-focus-file ${focus}\` and follow its \`nextAction\``);
      return true;
    });
  }
  // Every other refusal of the flag keeps no recovery.
  assert.throws(() => parseUpsertCheckpointVerdictCliArgs([...base, "--gate", "review"]), (error) => error.recovery === undefined);
});

test("parseUpsertCheckpointVerdictCliArgs lists every gate name in the --gate refusal", () => {
  assert.throws(() => parseUpsertCheckpointVerdictCliArgs(["--gate", "bogus"]), /--gate must be one of: draft_gate, pre_approval_gate, review/);
});

test("parseUpsertCheckpointVerdictCliArgs rejects malformed arguments deterministically", () => {
  assert.throws(
    () => parseUpsertCheckpointVerdictCliArgs([]),
    /requires --repo, --pr, --head-sha, --verdict .* --findings-summary .* and --next-action/i,
  );

  const parsed = parseUpsertCheckpointVerdictCliArgs([
    "--repo", "owner/repo",
    "--pr", "17",
    "--gate", "draft_gate",
    "--head-sha", "ABC1234000000000000000000000000000000000",
    "--verdict", "clean",
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
    "--findings-summary", "no issues found",
    "--next-action", "mark ready for review",
    "--inline-reason", "tiny docs change",
  ]);
  assert.equal(parsed.headSha, "abc1234000000000000000000000000000000000");

  assert.throws(
    () => parseUpsertCheckpointVerdictCliArgs([
      "--repo", "owner/repo",
      "--pr", "17",
      "--gate", "draft_gate",
      "--head-sha", "not-a-sha",
      "--verdict", "clean",
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--findings-summary", "no issues found",
      "--next-action", "mark ready for review",
    ]),
    /FULL head commit SHA|40 or 64 hex/i,
  );
});

test("parseUpsertCheckpointVerdictCliArgs accepts --findings-file without --findings-summary", async () => {
  // ponytail: pure arg-parse; the path only round-trips, so a per-test mkdtemp
  // path (issue #2055, no fixed shared /tmp fixture) needs no file on disk.
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-upsert-findings-file-"));
  const findingsFile = path.join(tempDir, "findings.md");
  const parsed = parseUpsertCheckpointVerdictCliArgs([
    "--repo", "owner/repo",
    "--pr", "17",
    "--gate", "draft_gate",
    "--head-sha", "abc1234000000000000000000000000000000000",
    "--verdict", "findings_present",
    "--findings-file", findingsFile,
    "--next-action", "stay draft and fix",
    "--inline-reason", "tiny docs change",
  ]);
  assert.equal(parsed.findingsFile, findingsFile);
  assert.equal(parsed.findingsSummary, undefined);
  assert.equal(parsed.verdict, "findings_present");
  await rm(tempDir, { recursive: true, force: true });
});

test("parseUpsertCheckpointVerdictCliArgs accepts --findings-file with --findings-summary", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-upsert-findings-file-"));
  const findingsFile = path.join(tempDir, "findings.md");
  const parsed = parseUpsertCheckpointVerdictCliArgs([
    "--repo", "owner/repo",
    "--pr", "17",
    "--gate", "draft_gate",
    "--head-sha", "abc1234000000000000000000000000000000000",
    "--verdict", "findings_present",
    "--findings-summary", "fallback text",
    "--findings-file", findingsFile,
    "--next-action", "stay draft and fix",
    "--inline-reason", "tiny docs change",
  ]);
  assert.equal(parsed.findingsFile, findingsFile);
  assert.equal(parsed.findingsSummary, "fallback text");
  await rm(tempDir, { recursive: true, force: true });
});

test("parseUpsertCheckpointVerdictCliArgs rejects --force as a removed policy flag", () => {
  assert.throws(
    () => parseUpsertCheckpointVerdictCliArgs(["--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000", "--verdict", "clean", "--findings-summary", "ok", "--next-action", "merge", "--force", "--force-reason", "  CI\ncancelled  "]),
    /--force has been removed/,
  );
});

test("parseUpsertCheckpointVerdictCliArgs rejects --force without --force-reason as removed flag", () => {
  assert.throws(
    () => parseUpsertCheckpointVerdictCliArgs(["--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000", "--verdict", "clean", "--findings-summary", "ok", "--next-action", "merge", "--force"]),
    /--force has been removed/,
  );
});

test("parseUpsertCheckpointVerdictCliArgs rejects --force-reason without --force as removed flag", () => {
  assert.throws(
    () => parseUpsertCheckpointVerdictCliArgs(["--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000", "--verdict", "clean", "--findings-summary", "ok", "--next-action", "merge", "--force-reason", "CI cancelled due to infra"]),
    /--force-reason has been removed/,
  );
});

test("upsertCheckpointVerdict ignores force/forceReason in programmatic API", async () => {
  await withTempDir(async (tempDir) => {
    const { runChild } = makeGhMock([
      ...buildGateCoordinationEntries({ isDraft: true, statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }] }),
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-101"}\n',
      },
    ], { repeatLastOnOverflow: true });
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo",
      pr: 17,
      gate: "draft_gate",
      headSha: "abc1234000000000000000000000000000000000",
      verdict: "clean",
      findingsSeverityCounts: { "must-fix": 0, "worth-fixing-now": 0 },
      findingsSummary: "all good",
      nextAction: "next",
      force: true,
      forceReason: "test",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: fanoutDisabledRepoRoot });
    assert.equal(result.ok, true);
    assert.equal(result.action, "created");
    // force metadata no longer included
    assert.equal(result.forced, undefined);
    assert.equal(result.forceReason, undefined);
  }, { prefix: "dev-loops-upsert-gate-force-programmatic-" });
});
test("upsertCheckpointVerdict refuses draft_gate for a tracker-backed draft PR whose linked issue has no AC/DoD (poster agrees with detector)", async () => {
  await withTempDir(async (tempDir) => {
    const { env: logEnvRaw } = await writeGhStubHelper(tempDir, [
      {
        assertArgs: ["pr", "view", "50", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: JSON.stringify({
          number: 50,
          state: "OPEN",
          isDraft: true,
          headRefOid: "abc1234000000000000000000000000000000000",
          mergeStateStatus: "CLEAN",
          body: "Closes #900\n\nTracker-backed PR; see linked issue for spec.",
          closingIssuesReferences: [{ number: 900 }],
          reviews: [],
          statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
        }) + "\n",
      },
      { assertArgs: ["api", "repos/owner/repo/pulls/50/requested_reviewers"], stdout: '{"users":[],"teams":[]}\n' },
      { assertArgs: ["api", "graphql", "pr=50"], stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n' },
      { assertArgs: ["pr", "view", "50", "--repo", "owner/repo", "--json", "headRefOid"], stdout: '{"headRefOid":"abc1234000000000000000000000000000000000"}\n' },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/50/comments?per_page=100"], stdout: "[]\n" },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/50/reviews?per_page=100"], stdout: "[]\n" },
      // No Acceptance criteria / DoD section — the linked issue fails the refinement check.
      { assertArgs: ["issue", "view", "900", "--repo", "owner/repo", "--json", "body"], stdout: JSON.stringify({ body: "## Problem\n\nProse only, no Acceptance criteria or DoD section at all." }) + "\n" },
      { assertArgs: ["pr", "view", "50", "--repo", "owner/repo", "--json", "files", "--jq", ".files[].path"], stdout: "src/index.ts\n" },
    ], { matchMode: "claims" });
    const env = { ...logEnvRaw, DEVLOOPS_RUN_ID: "" };

    await assert.rejects(
      () => upsertCheckpointVerdict({
        repo: "owner/repo",
        pr: 50,
        gate: "draft_gate",
        headSha: "abc1234000000000000000000000000000000000",
        verdict: "clean",
        findingsSeverityCounts: { "must-fix": 0, "worth-fixing-now": 0, "nice-to-have": 0 },
        findingsSummary: "no issues found",
        nextAction: "mark ready for review",
      }, { env, repoRoot: tempDir }),
      /missing_refinement_artifact/,
    );
  }, { prefix: "dev-loops-upsert-gate-tracker-refinement-missing-" });
});

test("parseUpsertCheckpointVerdictCliArgs rejects --force with blank --force-reason as removed flag", () => {
  assert.throws(
    () => parseUpsertCheckpointVerdictCliArgs(["--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000", "--verdict", "clean", "--findings-summary", "ok", "--next-action", "merge", "--force", "--force-reason", "\n"]),
    /--force has been removed/,
  );
});

test("summarizeCheckpointVerdictText compacts verbose validation success logs deterministically", () => {
  assert.equal(
    summarizeCheckpointVerdictText([
      "Validation: verbose local logs follow",
      "> npm test",
      "ℹ tests 46",
      "ℹ pass 46",
      "ℹ fail 0",
      "GitHub CI test passed on the current head.",
      "stdout: this raw passing output should not appear in the visible gate comment body.",
    ].join("\n")),
    "commands: npm test; tests: 46, pass: 46, fail: 0; ci: GitHub CI test passed on the current head.",
  );
});

test("summarizeCheckpointVerdictText keeps failing validation to a concise excerpt", () => {
  assert.equal(
    summarizeCheckpointVerdictText([
      "> npm test",
      "ℹ tests 46",
      "ℹ pass 45",
      "ℹ fail 1",
      "✖ test/github/upsert-checkpoint-verdict.test.mjs",
      "AssertionError: Expected values to be strictly equal: 1 !== 2",
      "at TestContext.<anonymous> (/tmp/workspace/mfittko/dev-loops/test/github/upsert-checkpoint-verdict.test.mjs:42:10)",
    ].join("\n")),
    "commands: npm test; tests: 46, pass: 45, fail: 1; failure excerpt: test/github/upsert-checkpoint-verdict.test.mjs",
  );
});


test("a long failure/CI excerpt bounds with a plain ellipsis — never the forbidden truncated-marker — in a posted comment", () => {
  // The digest excerpt is lossy-by-design condensation of captured log output;
  // it bounds (not fails closed) so a long error message never blocks posting a
  // findings verdict — but it must NEVER emit the `…[truncated N chars]` marker,
  // which the posted-comment contract forbids from any posted comment.
  const longFailure = `AssertionError: ${"x".repeat(300)}`;
  const summary = summarizeCheckpointVerdictText([
    "> npm test",
    "ℹ fail 1",
    `✖ ${longFailure}`,
  ].join("\n"));
  assert.doesNotMatch(summary, /\[truncated/, "posted excerpt must not carry the forbidden truncated-marker");
  assert.match(summary, /…/, "over-length excerpt is bounded with a plain ellipsis");
  // The excerpt is bounded (not the full 300 chars) yet the whole summary posts.
  assert.ok(summary.length < longFailure.length, "the long line is condensed, not posted verbatim");
});

test("summarizeCheckpointVerdictText fails closed instead of truncating a long single-line narrative", () => {
  // Pre-fix, this rendered `summarized` ending in a `…[truncated N chars]`
  // marker — audit-trail corruption in a posted gate comment. Content over the
  // limit must now fail closed with an actionable error naming the field/limit.
  const narrative = "Passed reviewer note: keep the operator-facing summary readable even when Error and passed appear in the same explanatory sentence, because this is narrative text rather than a multiline validation log. ".repeat(3).trim();
  assert.throws(
    () => summarizeCheckpointVerdictText(narrative, 140),
    /findings summary exceeds 140 chars \(\d+ chars\)/,
  );
});

test("summarizeCheckpointVerdictText renders at-limit content in full with no truncation marker", () => {
  const narrative = "Passed reviewer note: keep the operator-facing summary readable even when Error and passed appear in the same explanatory sentence, because this is narrative text rather than a multiline validation log. ".repeat(3).trim();
  const atLimit = narrative.slice(0, 140);
  const summarized = summarizeCheckpointVerdictText(atLimit, 140);

  assert.equal(summarized, atLimit.trim());
  assert.doesNotMatch(summarized, /…\[truncated/);
});

test("an over-limit posted-comment arg (--inline-reason) fails closed with the usage payload, like every other arg error", () => {
  // enforcePostedCommentLimit throws via parseError (carrying .usage), not a bare
  // Error — so formatCliError renders the same { ok:false, error, usage } envelope
  // as any other argument-validation failure instead of a usage-less one.
  const args = [
    "--repo", "o/n", "--pr", "7", "--head-sha", "abc1234000000000000000000000000000000000",
    "--verdict", "clean", "--findings-summary", "ok", "--next-action", "done",
    "--execution-mode", "inline_single_agent",
    "--inline-reason", "x".repeat(2001),
  ];
  let thrown;
  assert.throws(
    () => parseUpsertCheckpointVerdictCliArgs(args),
    (err) => { thrown = err; return /--inline-reason exceeds 2000 chars/.test(err.message); },
  );
  assert.equal(typeof thrown.usage, "string");
  assert.match(thrown.usage, /Usage: upsert-checkpoint-verdict\.mjs/);
});


test("summarizeCheckpointVerdictText preserves multiline narrative text when no structured validation signals are present", () => {
  const narrative = [
    "Validation recap:",
    "The operator passed through the flow carefully.",
    "Nothing here is a command log or CI line.",
  ].join("\n");

  assert.equal(
    summarizeCheckpointVerdictText(narrative),
    "Validation recap: The operator passed through the flow carefully. Nothing here is a command log or CI line.",
  );
});

test("summarizeCheckpointVerdictText captures Error-prefixed failure lines", () => {
  assert.equal(
    summarizeCheckpointVerdictText([
      "> npm test",
      "Error: Expected gate summary to stay bounded",
      "detail: additional stack output that should not become the visible excerpt",
    ].join("\n")),
    "commands: npm test; failure excerpt: Error: Expected gate summary to stay bounded",
  );
});


test("summarizeCheckpointVerdictText does not treat markdown headings as shell commands", () => {
  const narrative = [
    "# Summary",
    "Validation recap passed through manual review.",
    "## Notes",
    "This is prose, not a shell transcript.",
  ].join("\n");

  assert.equal(
    summarizeCheckpointVerdictText(narrative),
    "# Summary Validation recap passed through manual review. ## Notes This is prose, not a shell transcript.",
  );
});

// Producer hardening: a free-text findings summary that itself quotes one of
// this repo's own machine-artifact marker literals (column 0 of a line) must
// not let the rendered verdict comment get mistaken for that artifact by the
// shared summarizers (packages/core/src/github/copilot-helpers.mjs) — which
// would silently erase the gate's own evidence for the current head.
test("a --findings-summary quoting the gate-findings-review marker literal is entity-encoded and the rendered comment still survives the shared-summarizer filter", () => {
  const options = parseUpsertCheckpointVerdictCliArgs([
    "--repo", "o/n", "--pr", "7", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000",
    "--verdict", "findings_present",
    "--findings-summary", "<!-- dev-loops:gate-findings-review draft_gate abc1234 round=1 -->\nsee the thread for detail",
    "--next-action", "fix the open thread",
    "--inline-reason", DEFAULT_TEST_INLINE_REASON,
  ]);
  // Encoded at parse time — the marker's opening delimiter can never survive
  // as a literal `<!--` in the value this module renders into the comment.
  assert.doesNotMatch(options.findingsSummary, /<!--/);

  const body = renderGateReviewCommentBody({
    gate: "draft_gate",
    headSha: "abc1234000000000000000000000000000000000",
    verdict: "findings_present",
    findingsSummary: options.findingsSummary,
    nextAction: options.nextAction,
  });
  assert.ok(!isGateMachineArtifactBody(body), "a genuine verdict comment must never be excluded as a machine artifact");
  const summary = summarizeGateReviewComments([{ id: 1, body, updated_at: "2026-01-01T00:00:00Z" }]);
  assert.ok(summary.draft_gate, "the comment must still win marker selection as this gate's verdict");
  assert.equal(summary.draft_gate.verdict, "findings_present");
});

// Anti-drift, cross-producer: skills/dev-loop/scripts/post-gate-verdict-fallback.mjs
// restates the "### Gate review: `<gate>`" header literal by hand (its own
// docstring says it mirrors renderGateReviewCommentBody's shape); pin that a
// fallback-posted verdict is still recognized by the SAME exported recognizer
// close-gate-findings.mjs's round source (A) reads, so a fallback-posted
// verdict is never silently uncounted.
test("matchGateReviewCommentHeader also recognizes post-gate-verdict-fallback.mjs's hand-rendered header", () => {
  const body = renderFallbackGateReviewCommentBody({
    gate: "draft_gate",
    headSha: "abc1234000000000000000000000000000000000",
    verdict: "clean",
    findingsSummary: "all clear",
    nextAction: "merge",
  });
  assert.match(body, GATE_REVIEW_COMMENT_HEADER_RE);
  assert.equal(matchGateReviewCommentHeader(body), "draft_gate");
});

// Anti-drift, cross-producer: the fallback poster's own findings-summary/next-action
// render paths must entity-encode the machine-artifact marker delimiters the same way
// the primary producer's encodeMachineArtifactMarkerDelimiters does (see the parity
// test above for --findings-summary), so a findings summary quoting the marker at
// column 0 cannot make a fallback-posted verdict disappear from the evidence scan.
test("a fallback-rendered comment whose findings summary quotes the gate-findings-review marker literal is entity-encoded and still survives the shared-summarizer filter", () => {
  const body = renderFallbackGateReviewCommentBody({
    gate: "draft_gate",
    headSha: "abc1234000000000000000000000000000000000",
    verdict: "findings_present",
    findingsSummary: "<!-- dev-loops:gate-findings-review draft_gate abc1234 round=1 -->\nsee the thread for detail",
    nextAction: "fix the open thread",
  });
  assert.ok(!isGateMachineArtifactBody(body), "a genuine fallback-posted verdict must never be excluded as a machine artifact");
  const summary = summarizeGateReviewComments([{ id: 1, body, updated_at: "2026-01-01T00:00:00Z" }]);
  assert.ok(summary.draft_gate, "the fallback comment must still win marker selection as this gate's verdict");
  assert.equal(summary.draft_gate.verdict, "findings_present");
});

test("upsert-checkpoint-verdict rejects --force on draft_gate create", async () => {
  await withTempDir(async (tempDir) => {
    const result = await runNode(["--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000", "--verdict", "clean", "--findings-summary", "Tests pass", "--next-action", "Mark ready for review", "--force", "--force-reason", "CI cancelled due to infrastructure"]);
    assert.equal(result.code, 1);
    const error = JSON.parse(result.stderr);
    assert.match(error.error, /--force has been removed/);
  }, { prefix: "dev-loops-upsert-gate-review-force-draft-" });
});

test("upsert-checkpoint-verdict rejects --force on pre_approval_gate create", async () => {
  await withTempDir(async (tempDir) => {
    const result = await runNode(["--repo", "owner/repo", "--pr", "17", "--gate", "pre_approval_gate", "--head-sha", "abc1234000000000000000000000000000000000", "--verdict", "clean", "--findings-summary", "Tests pass.", "--findings-severity-counts", JSON.stringify({"must-fix":0,"worth-fixing-now":0}), "--next-action", "Approve and merge", "--force", "--force-reason", "CI cancelled due to infrastructure"]);
    assert.equal(result.code, 1);
    const error = JSON.parse(result.stderr);
    assert.match(error.error, /--force has been removed/);
  }, { prefix: "dev-loops-upsert-gate-review-force-preapproval-" });
});

test("upsert-checkpoint-verdict keeps CI-blocked gate upserts fail-closed", async () => {
  const scenarios = [
    { gate: "draft_gate", isDraft: true, headSha: "abc1234000000000000000000000000000000000", verdict: "clean", findingsSummary: "Tests pass", nextAction: "Mark ready for review", findingsSeverityCounts: { "must-fix": 0, "worth-fixing-now": 0 } },
    { gate: "pre_approval_gate", isDraft: false, headSha: "abc1234000000000000000000000000000000000", verdict: "findings_present", findingsSummary: "CI failed", nextAction: "Fix CI and re-run", findingsSeverityCounts: { "must-fix": 0, "worth-fixing-now": 1 } },
  ];
  for (const scenario of scenarios) {
    await withTempDir(async (tempDir) => {
      const env = await writeGhStub(tempDir, buildGateCoordinationEntries({
        isDraft: scenario.isDraft,
        statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "FAILURE" }],
      }));
      const args = ["--repo", "owner/repo", "--pr", "17", "--gate", scenario.gate, "--head-sha", scenario.headSha, "--verdict", scenario.verdict, "--findings-summary", scenario.findingsSummary, "--next-action", scenario.nextAction];
      if (scenario.findingsSeverityCounts) {
        args.push("--findings-severity-counts", JSON.stringify(scenario.findingsSeverityCounts));
      }
      const result = await runNode(args, { env });
      assert.equal(result.code, 1);
      const payload = JSON.parse(result.stderr);
      assert.match(payload.error, /Cannot enter/);
    }, { prefix: `dev-loops-upsert-gate-review-fail-closed-${scenario.gate}-` });
  }
});
test("upsert-checkpoint-verdict --force rejected before update", async () => {
  await withTempDir(async (tempDir) => {
    const result = await runNode(["--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000", "--verdict", "clean", "--findings-summary", "CI green", "--next-action", "merge", "--force", "--force-reason", "CI cancelled"]);
    assert.equal(result.code, 1);
    const error = JSON.parse(result.stderr);
    assert.match(error.error, /--force has been removed/);
  }, { prefix: "dev-loops-upsert-gate-review-force-update-" });
});

test("upsert-checkpoint-verdict --force rejected before noop", async () => {
  await withTempDir(async (tempDir) => {
    const result = await runNode(["--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000", "--verdict", "clean", "--findings-summary", "Tests pass", "--next-action", "merge", "--force", "--force-reason", "CI cancelled"]);
    assert.equal(result.code, 1);
    const error = JSON.parse(result.stderr);
    assert.match(error.error, /--force has been removed/);
  }, { prefix: "dev-loops-upsert-gate-review-force-noop-" });
});

test("upsert-checkpoint-verdict rejects --force for non-CI pre_approval_gate refusal", async () => {
  await withTempDir(async (tempDir) => {
    const result = await runNode(["--repo", "owner/repo", "--pr", "17", "--gate", "pre_approval_gate", "--head-sha", "abc1234000000000000000000000000000000000", "--verdict", "findings_present", "--findings-summary", "Some issues", "--next-action", "Fix issues", "--force", "--force-reason", "forced"]);
    assert.equal(result.code, 1);
    const error = JSON.parse(result.stderr);
    assert.match(error.error, /--force has been removed/);
  }, { prefix: "dev-loops-upsert-gate-force-non-ci-preapproval-" });
});

test("upsert-checkpoint-verdict rejects --force for draft_gate on non-draft PR", async () => {
  await withTempDir(async (tempDir) => {
    const result = await runNode(["--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000", "--verdict", "findings_present", "--findings-summary", "Some issues", "--next-action", "Fix issues", "--force", "--force-reason", "forced"]);
    assert.equal(result.code, 1);
    const error = JSON.parse(result.stderr);
    assert.match(error.error, /--force has been removed/);
  }, { prefix: "dev-loops-upsert-gate-force-non-draft-" });
});

test("upsert-checkpoint-verdict --force rejected before stale-head check", async () => {
  await withTempDir(async (tempDir) => {
    const result = await runNode(["--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000", "--verdict", "clean", "--findings-summary", "n/a", "--next-action", "merge", "--force", "--force-reason", "forced"]);
    assert.equal(result.code, 1);
    const error = JSON.parse(result.stderr);
    assert.match(error.error, /--force has been removed/);
  }, { prefix: "dev-loops-upsert-gate-force-stale-" });
});

test("upsert-checkpoint-verdict creates a new comment when no same-head marker exists", async () => {
  await withTempDir(async (tempDir) => {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: JSON.stringify({ number: 17, state: "OPEN", isDraft: true, headRefOid: "abc1234000000000000000000000000000000000", body: DEFAULT_TEST_PR_BODY, closingIssuesReferences: [], reviews: [], statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS", name: "ci" }] }) + "\n",
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["api", "graphql", "pr=17"],
        stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: '{"headRefOid":"abc1234000000000000000000000000000000000"}\n',
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"],
        stdout: '[]\n',
      },
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        assertStdinIncludes: ["### Gate review: `draft_gate`", "**Reviewed head SHA:** `abc1234000000000000000000000000000000000`", "**Next action:** mark ready for review"],
        stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-101"}\n',
      },
    ]);

    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "17",
      "--gate", "draft_gate",
      "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean",
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--findings-summary", "no issues found",
      "--next-action", "mark ready for review",
    ], { env });

    assert.equal(result.code, 0);
    assert.equal(result.stderr, "WARNING: gate ran inline_single_agent (not via the fan-out/fan-in review sub-loop). Reason: single-agent inline review (test)\n");
    assert.deepEqual(JSON.parse(result.stdout), {
      ok: true,
      action: "created",
      repo: "owner/repo",
      pr: 17,
      gate: "draft_gate",
      headSha: "abc1234000000000000000000000000000000000",
      currentHeadSha: "abc1234000000000000000000000000000000000",
      commentId: 101,
      surface: "review",
      commentUrl: "https://github.com/owner/repo/pull/17#pullrequestreview-101",
      executionMode: "inline_single_agent",
      inlineReason: "single-agent inline review (test)",
      blockCleanOnFindingSeverities: ["high"],
    });
  }, { prefix: "dev-loops-upsert-gate-review-create-" });
});

const SNAPSHOT_HEAD = "abc1234000000000000000000000000000000000";
const snapshotCoordinationEntries = (headRefOid = SNAPSHOT_HEAD) => [
  { assertArgs: ["pr", "view", "17", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"], stdout: JSON.stringify({ number: 17, state: "OPEN", isDraft: true, headRefOid, body: DEFAULT_TEST_PR_BODY, closingIssuesReferences: [], reviews: [], statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS", name: "ci" }] }) + "\n" },
  { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[],"teams":[]}\n' },
  { assertArgs: ["api", "graphql", "pr=17"], stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n' },
  { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"], stdout: JSON.stringify({ headRefOid }) + "\n" },
  { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: "[]\n" },
];
const snapshotLiveHeadEntry = (headRefOid = SNAPSHOT_HEAD, isDraft = true, extra = {}) => ({ assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid,isDraft,state,mergeable,mergeStateStatus,body,closingIssuesReferences,statusCheckRollup"], stdout: JSON.stringify({ headRefOid, isDraft, state: "OPEN", body: DEFAULT_TEST_PR_BODY, closingIssuesReferences: [], statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS", name: "ci" }], ...extra }) + "\n" });
const snapshotThreadsEntry = (nodes = []) => ({ assertArgs: ["api", "graphql", "pr=17"], stdout: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes } } } } }) + "\n" });
const snapshotThread = (author, body) => ({ id: "THREAD_1", isResolved: false, isOutdated: false, path: "a.mjs", line: 1, comments: { nodes: [{ id: "gid-1", databaseId: 601, body, authorAssociation: "OWNER", author: { login: author, __typename: "User" } }] } });
const snapshotPostEntries = () => [
  { assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"], stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-101"}\n' },
];
const snapshotVerdictArgs = ["--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", SNAPSHOT_HEAD, "--verdict", "clean", "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}', "--findings-summary", "no issues found", "--next-action", "mark ready for review"];
const seedCoordinationSnapshot = async (root) => {
  const { runChild } = makeGhMockRaw(snapshotCoordinationEntries());
  const seedOptions = { repo: "owner/repo", pr: 17, lightweight: false };
  const seedRuntime = { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot: fanoutDisabledRepoRoot, runChild, coordinationSnapshotRoot: root };
  await writePrGateCoordinationSnapshot(seedOptions, seedRuntime, await loadPrGateCoordinationContext(seedOptions, seedRuntime));
  return path.join(root, "gate-coordination", "owner-repo", "pr-17", "context-snapshot.json");
};

test("upsert-checkpoint-verdict reuses the coordination snapshot, re-reads the live head and verdict comments, and deletes the snapshot after posting", async () => {
  await withTempDir(async (tempDir) => {
    const snapshotFile = await seedCoordinationSnapshot(tempDir);
    const env = await writeGhStub(tempDir, [snapshotLiveHeadEntry(), snapshotThreadsEntry(), ...snapshotCoordinationEntries().slice(3), ...snapshotPostEntries()]);
    const result = await runNode(snapshotVerdictArgs, { env, coordinationSnapshotRoot: tempDir });
    assert.equal(result.code, 0, result.stderr);
    const ghArgs = result.calls.filter((c) => c.command === "gh").map((c) => c.args.join(" "));
    assert.match(ghArgs[0], /pr view 17 --repo owner\/repo --json headRefOid,isDraft,state,mergeable,mergeStateStatus,body,closingIssuesReferences,statusCheckRollup$/);
    assert.equal(ghArgs.filter((a) => a.endsWith("--json headRefOid,isDraft,state,mergeable,mergeStateStatus,body,closingIssuesReferences,statusCheckRollup")).length, 1, "the live write-guard read runs once");
    assert.equal(ghArgs.some((a) => a.includes("--json number,state,isDraft")), false, "the coordination context is not refetched");
    assert.equal(ghArgs.some((a) => a.includes("issues/17/comments")), true, "the verdict comments are re-read live");
    assert.match(ghArgs.at(-1), /pulls\/17\/reviews/);
    assert.equal(await readFile(snapshotFile, "utf8").catch(() => null), null);
  }, { prefix: "dev-loops-upsert-snapshot-reuse-" });
});

test("upsert-checkpoint-verdict deletes the snapshot when the post fails", async () => {
  await withTempDir(async (tempDir) => {
    const snapshotFile = await seedCoordinationSnapshot(tempDir);
    const env = await writeGhStub(tempDir, [snapshotLiveHeadEntry(), snapshotThreadsEntry(), ...snapshotCoordinationEntries().slice(3)]);
    const result = await runNode(snapshotVerdictArgs, { env, coordinationSnapshotRoot: tempDir });
    assert.notEqual(result.code, 0);
    assert.equal(await readFile(snapshotFile, "utf8").catch(() => null), null);
  }, { prefix: "dev-loops-upsert-snapshot-failed-post-" });
});

test("upsert-checkpoint-verdict discards a reused snapshot whose head moved and loads fresh", async () => {
  await withTempDir(async (tempDir) => {
    await seedCoordinationSnapshot(tempDir);
    const env = await writeGhStub(tempDir, [
      snapshotLiveHeadEntry("def4567000000000000000000000000000000000"),
      ...snapshotCoordinationEntries(),
      ...snapshotPostEntries(),
    ]);
    const result = await runNode(snapshotVerdictArgs, { env, coordinationSnapshotRoot: tempDir });
    const ghArgs = result.calls.filter((c) => c.command === "gh").map((c) => c.args.join(" "));
    assert.match(ghArgs[0], /--json headRefOid,isDraft,state,mergeable,mergeStateStatus,body,closingIssuesReferences,statusCheckRollup$/);
    assert.match(ghArgs[1], /--json number,state,isDraft,headRefOid/);
  }, { prefix: "dev-loops-upsert-snapshot-moved-" });
});

test("upsert-checkpoint-verdict discards a reused snapshot whose live draft state changed and loads fresh", async () => {
  await withTempDir(async (tempDir) => {
    await seedCoordinationSnapshot(tempDir);
    const env = await writeGhStub(tempDir, [snapshotLiveHeadEntry(SNAPSHOT_HEAD, false), ...snapshotCoordinationEntries(), ...snapshotPostEntries()]);
    const result = await runNode(snapshotVerdictArgs, { env, coordinationSnapshotRoot: tempDir });
    const ghArgs = result.calls.filter((c) => c.command === "gh").map((c) => c.args.join(" "));
    assert.match(ghArgs[1], /--json number,state,isDraft,headRefOid/);
  }, { prefix: "dev-loops-upsert-snapshot-draft-moved-" });
});

for (const [name, live] of [["PR state became MERGED", { state: "MERGED" }], ["PR state became CLOSED", { state: "CLOSED" }], ["live mergeable became CONFLICTING", { mergeable: "CONFLICTING" }], ["live mergeStateStatus became DIRTY", { mergeStateStatus: "DIRTY" }], ["PR body changed", { body: "## Summary\nedited after the pre-flight\n" }], ["closing issue set changed with an equal body", { closingIssuesReferences: [{ number: 42 }] }], ["CI rollup turned failing at the same head", { statusCheckRollup: [{ status: "COMPLETED", conclusion: "FAILURE", name: "ci" }] }]]) {
  test(`upsert-checkpoint-verdict discards a reused snapshot when the live ${name} and loads fresh`, async () => {
    await withTempDir(async (tempDir) => {
      await seedCoordinationSnapshot(tempDir);
      const env = await writeGhStub(tempDir, [snapshotLiveHeadEntry(SNAPSHOT_HEAD, true, live), ...snapshotCoordinationEntries(), ...snapshotPostEntries()]);
      const result = await runNode(snapshotVerdictArgs, { env, coordinationSnapshotRoot: tempDir });
      const ghArgs = result.calls.filter((c) => c.command === "gh").map((c) => c.args.join(" "));
      assert.match(ghArgs[0], /--json headRefOid,isDraft,state,mergeable,mergeStateStatus,body,closingIssuesReferences,statusCheckRollup$/);
      assert.match(ghArgs[1], /--json number,state,isDraft,headRefOid/, result.stderr);
    }, { prefix: "dev-loops-upsert-snapshot-live-field-" });
  });
}

test("upsert-checkpoint-verdict discards a reused snapshot when the live unresolved thread count differs and loads fresh", async () => {
  await withTempDir(async (tempDir) => {
    await seedCoordinationSnapshot(tempDir);
    const env = await writeGhStub(tempDir, [snapshotLiveHeadEntry(), snapshotThreadsEntry([snapshotThread("someone", "please rename this")]), ...snapshotCoordinationEntries(), ...snapshotPostEntries()]);
    const result = await runNode(snapshotVerdictArgs, { env, coordinationSnapshotRoot: tempDir });
    const ghArgs = result.calls.filter((c) => c.command === "gh").map((c) => c.args.join(" "));
    assert.match(ghArgs[2], /--json number,state,isDraft,headRefOid/, result.stderr);
  }, { prefix: "dev-loops-upsert-snapshot-threads-moved-" });
});

test("upsert-checkpoint-verdict discards a reused snapshot when the live gate-authored thread count differs and loads fresh", async () => {
  await withTempDir(async (tempDir) => {
    await seedCoordinationSnapshot(tempDir);
    const gateThread = snapshotThread("gate-bot", buildFindingMarker({ fp: "e95771ac1b533743", severity: "medium", angle: "correctness", round: 1 }));
    const env = await writeGhStub(tempDir, [
      snapshotLiveHeadEntry(),
      snapshotThreadsEntry([gateThread]),
      { assertArgs: ["api", "user"], stdout: '{"login":"gate-bot"}\n' },
      ...snapshotCoordinationEntries(),
      ...snapshotPostEntries(),
    ]);
    const result = await runNode(snapshotVerdictArgs, { env, coordinationSnapshotRoot: tempDir });
    const ghArgs = result.calls.filter((c) => c.command === "gh").map((c) => c.args.join(" "));
    assert.match(ghArgs[3], /--json number,state,isDraft,headRefOid/, result.stderr);
  }, { prefix: "dev-loops-upsert-snapshot-gate-threads-moved-" });
});

test("upsert-checkpoint-verdict discards a reused snapshot when the head moves between the live reads", async () => {
  await withTempDir(async (tempDir) => {
    await seedCoordinationSnapshot(tempDir);
    const moved = "def4567000000000000000000000000000000000";
    const env = await writeGhStub(tempDir, [
      snapshotLiveHeadEntry(), snapshotThreadsEntry(),
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"], stdout: JSON.stringify({ headRefOid: moved }) + "\n" },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: "[]\n" },
      ...snapshotCoordinationEntries(moved),
      ...snapshotPostEntries(),
    ]);
    const result = await runNode(snapshotVerdictArgs, { env, coordinationSnapshotRoot: tempDir });
    const ghArgs = result.calls.filter((c) => c.command === "gh").map((c) => c.args.join(" "));
    assert.equal(ghArgs.some((a) => a.includes("--json number,state,isDraft,headRefOid")), true);
  }, { prefix: "dev-loops-upsert-snapshot-evidence-head-" });
});

test("upsert-checkpoint-verdict discards a reused snapshot when the live draft_gate evidence changed", async () => {
  await withTempDir(async (tempDir) => {
    await seedCoordinationSnapshot(tempDir);
    const comment = buildGateComment({ commentId: 7 });
    const env = await writeGhStub(tempDir, [
      snapshotLiveHeadEntry(), snapshotThreadsEntry(),
      ...snapshotCoordinationEntries().slice(3, 4),
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: JSON.stringify([[comment]]) + "\n" },
      ...snapshotCoordinationEntries(),
      ...snapshotPostEntries(),
    ]);
    const result = await runNode(snapshotVerdictArgs, { env, coordinationSnapshotRoot: tempDir });
    const ghArgs = result.calls.filter((c) => c.command === "gh").map((c) => c.args.join(" "));
    assert.equal(ghArgs.some((a) => a.includes("--json number,state,isDraft,headRefOid")), true, result.stderr);
  }, { prefix: "dev-loops-upsert-snapshot-draftgate-" });
});

test("upsert-checkpoint-verdict ignores a caller next action on a clean draft_gate (#3197)", async () => {
  await withTempDir(async (tempDir) => {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: JSON.stringify({ number: 17, state: "OPEN", isDraft: true, headRefOid: "abc1234000000000000000000000000000000000", body: DEFAULT_TEST_PR_BODY, closingIssuesReferences: [], reviews: [], statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS", name: "ci" }] }) + "\n",
      },
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[],"teams":[]}\n' },
      { assertArgs: ["api", "graphql", "pr=17"], stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n' },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"], stdout: '{"headRefOid":"abc1234000000000000000000000000000000000"}\n' },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: "[]\n" },
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        assertStdinIncludes: ["**Next action:** mark ready for review"],
        stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-101"}\n',
      },
    ]);
    const result = await runNode([
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate",
      "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean",
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--findings-summary", "no issues found",
      "--next-action", "Request Copilot review while the PR stays draft",
    ], { env });
    assert.equal(result.code, 0);
  }, { prefix: "dev-loops-upsert-gate-clean-draft-next-action-" });
});

test("renderGateReviewCommentBody marks an evidence-only act finding (#3197)", () => {
  const body = renderGateReviewCommentBody({
    gate: "draft_gate",
    headSha: "abc1234000000000000000000000000000000000",
    verdict: "clean",
    findingsSummary: "no issues found",
    nextAction: "mark ready for review",
    nonLocatableFindings: [{ severity: "nice-to-have", summary: "evidence only note", judgeDisposition: "act", remedyKind: "evidence_only" }],
  });
  assert.match(body, /judge: _`act`_.*\(evidence only, no file change; its criterion stays unproven until the evidence lands\)/);
});

test("renderGateReviewCommentBody shows no evidence-only label on a rejected finding (#3197)", () => {
  const body = renderGateReviewCommentBody({
    gate: "draft_gate",
    headSha: "abc1234000000000000000000000000000000000",
    verdict: "clean",
    findingsSummary: "no issues found",
    nextAction: "mark ready for review",
    nonLocatableFindings: [{ severity: "nice-to-have", summary: "evidence only note", judgeDisposition: "reject", remedyKind: "evidence_only" }],
  });
  assert.doesNotMatch(body, /no file change/);
});

// #2163: real-subprocess guard for main()'s `fields: options.fields` passthrough
// (upsert-checkpoint-verdict.mjs:3186). writeGhStubHelper + the runNode fallback
// spawn the ACTUAL CLI (no GH_MOCK_ENTRIES stashed, so the in-process branch above
// is not exercised), so a regression dropping that passthrough would fail this
// test even though it stays invisible to the in-process harness.
test("upsert-checkpoint-verdict --fields returns the named top-level scalars as one tab-separated line (real CLI)", async () => {
  await withTempDir(async (tempDir) => {
    const { env } = await writeGhStubHelper(tempDir, [
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: JSON.stringify({ number: 17, state: "OPEN", isDraft: true, headRefOid: "abc1234000000000000000000000000000000000", body: DEFAULT_TEST_PR_BODY, closingIssuesReferences: [], reviews: [], statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS", name: "ci" }] }) + "\n",
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["api", "graphql", "pr=17"],
        stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: '{"headRefOid":"abc1234000000000000000000000000000000000"}\n',
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"],
        stdout: '[]\n',
      },
      // main() (real CLI) resolves the inline-execution mode itself, unlike the
      // in-process harness above (which is handed an already-resolved
      // executionMode), so it fetches the PR reviews list and changed-files list
      // to auto-detect fanout vs inline before posting.
      {
        matchByClaims: true, // the best-effort untrusted-skip-note reads (ADR 0247) are unmatched and rejected
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"],
        stdout: '[]\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "files", "--jq", ".files[].path"],
        stdout: "src/index.ts\n",
      },
      // The untrusted-skip-note reads (ADR 0247): login, issue comments, review threads; nothing skipped, no note.
      { assertArgs: ["api", "user"], stdout: '{"login":"gate-bot"}\n' },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: "[]\n" },
      { assertArgs: ["api", "graphql"], stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n' },
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        assertStdinIncludes: ["### Gate review: `draft_gate`", "**Reviewed head SHA:** `abc1234000000000000000000000000000000000`", "**Next action:** mark ready for review"],
        stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-101"}\n',
      },
    ]);

    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "17",
      "--gate", "draft_gate",
      "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean",
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--findings-summary", "no issues found",
      "--next-action", "mark ready for review",
      "--fields", "action,gate,commentId",
    ], { env, cwd: fanoutDisabledRepoRoot });

    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, "created\tdraft_gate\t101\n");
  }, { prefix: "dev-loops-upsert-gate-review-fields-" });
});

test("upsert-checkpoint-verdict refuses the removed --size-budget-json before any gh call and says to omit it", async () => {
  await withTempDir(async (tempDir) => {
    const env = await writeGhStub(tempDir, []);
    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "17",
      "--gate", "pre_approval_gate",
      "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean",
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--findings-summary", "no issues found",
      "--next-action", "await final human approval",
      "--size-budget-json", path.join(tempDir, "size-budget.json"),
    ], { env });

    assert.equal(result.code, 1);
    assert.match(result.stderr, /--size-budget-json has been removed\. The poster derives the size evidence from the PR diff\. Omit the flag\./);
    assert.equal(result.ghCallCount(), 0);
  }, { prefix: "dev-loops-upsert-size-budget-removed-" });
});

test("upsert-checkpoint-verdict refuses the removed --size-budget-json=value spelling before any gh call", async () => {
  await withTempDir(async (tempDir) => {
    const env = await writeGhStub(tempDir, []);
    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "17",
      "--gate", "pre_approval_gate",
      "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean",
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--findings-summary", "no issues found",
      "--next-action", "await final human approval",
      `--size-budget-json=${path.join(tempDir, "size-budget.json")}`,
    ], { env });

    assert.equal(result.code, 1);
    assert.match(result.stderr, /--size-budget-json has been removed\./);
    assert.equal(result.ghCallCount(), 0);
  }, { prefix: "dev-loops-upsert-size-budget-removed-eq-" });
});

// Pre_approval_gate derives the size budget in-process (via the injected
// evaluatePrSizeBudget), so a pre-approval verdict never posts with null size
// evidence (the fail-open-to-hard-block hole at the merge gate).
// 5 completed Copilot reviews against fanoutDisabledRepoRoot's pinned
// maxCopilotRounds: 2 (see the file's `before()` hook) drives coordination
// into the round-cap fallback, allowing pre_approval_gate entry — the same
// fixture the "round-cap fallback note" test above uses.
const PRE_APPROVAL_READY_REVIEWS = [1, 2, 3, 4, 5].map((i) => ({
  author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED",
  submittedAt: `2026-06-01T20:0${i}:00Z`, commit: { oid: `${i}`.repeat(40) },
}));
test("upsert-checkpoint-verdict posts pre_approval for a thread-clean current-head 🔵 at the round cap (#2345)", async () => {
  await withTempDir(async (tempDir) => {
    const headSha = "abc1234000000000000000000000000000000000";
    const env = await writeGhStub(tempDir, [
      ...buildGateCoordinationEntries({
        isDraft: false,
        statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
        reviews: [
          {
            author: { login: "copilot-pull-request-reviewer[bot]" },
            state: "COMMENTED",
            submittedAt: "2026-06-01T20:00:00Z",
            commit: { oid: "1".repeat(40) },
          },
          {
            author: { login: "copilot-pull-request-reviewer[bot]" },
            state: "COMMENTED",
            submittedAt: "2026-06-01T20:01:00Z",
            commit: { oid: headSha },
            body: "### 🔵 Needs a closer look\n\nFindings: None",
          },
        ],
        issueComments: [buildGateComment({ headSha })],
      }).map((entry) => ({ ...entry, matchByClaims: true })),
      {
        matchByClaims: true,
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "baseRefOid,labels"],
        stdout: '{"baseRefOid":"0000000000000000000000000000000000000000","labels":[]}\n',
      },
      {
        matchByClaims: true,
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        assertStdinIncludes: ["### Gate review: `pre_approval_gate`"],
        stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-101"}\n',
      },
    ]);

    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "17",
      "--gate", "pre_approval_gate",
      "--head-sha", headSha,
      "--verdict", "clean",
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--findings-summary", "no issues found",
      "--next-action", "await final human approval",
    ], {
      env,
      evaluatePrSizeBudget: async () => ({ outcome: "pass", t1SliceLoc: 0 }),
    });

    assert.equal(result.code, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).action, "created");
  }, { prefix: "dev-loops-upsert-preapproval-blue-" });
});

test("upsert-checkpoint-verdict derives the size budget for pre_approval_gate from the PR base ref and head", async () => {
  await withTempDir(async (tempDir) => {
    const env = await writeGhStub(tempDir, [
      ...buildGateCoordinationEntries({
        isDraft: false,
        statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
        reviews: PRE_APPROVAL_READY_REVIEWS,
        issueComments: [buildGateComment({})],
      }).map((entry) => ({ ...entry, matchByClaims: true })),
      {
        matchByClaims: true,
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "baseRefOid,labels"],
        stdout: '{"baseRefOid":"0000000000000000000000000000000000000000","labels":[]}\n',
      },
      {
        matchByClaims: true,
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        assertStdinIncludes: [
          "**Size-budget outcome:** pass",
          "**Size-budget T1 slice:** not touched",
        ],
        stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-101"}\n',
      },
    ]);

    // Fake evaluatePrSizeBudget: a pass/non-T1 budget, mirroring
    // computeSizeBudget's real output shape — proves the auto-derive path
    // reuses the injected evaluatePrSizeBudget rather than a second
    // implementation, AND reuses the repo/head-sha the command already holds
    // (AC2) rather than recomputing or mis-threading either.
    let baseSeen = null;
    let headSeen = null;
    let repoRootSeen = null;
    const evaluatePrSizeBudget = async ({ base, head, repoRoot }) => {
      baseSeen = base;
      headSeen = head;
      repoRootSeen = repoRoot;
      return { outcome: "pass", t1SliceLoc: 0 };
    };

    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "17",
      "--gate", "pre_approval_gate",
      "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean",
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--findings-summary", "no issues found",
      "--next-action", "await final human approval",
    ], { env, evaluatePrSizeBudget });

    assert.equal(result.code, 0, result.stderr);
    assert.equal(baseSeen, "0000000000000000000000000000000000000000");
    assert.equal(headSeen, "abc1234000000000000000000000000000000000");
    assert.equal(repoRootSeen, fanoutDisabledRepoRoot);
  }, { prefix: "dev-loops-upsert-size-budget-autoderive-" });
});

// Through the real main(), which owns the stderr write. An empty `post` list makes the review POST fail.
async function postSizeBlockViaMain({ post, extraArgs = [] }) {
  const entries = preApprovalDeriveEntries(post, { baseRefName: "main" });
  const { runChild } = makeGhMock(entries, { repeatLastOnOverflow: true });
  let baseSeen = null;
  const result = await runMain([...augmentInlineReason(preApprovalDeriveArgs), ...extraArgs], {
    env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: fanoutDisabledRepoRoot,
    evaluatePrSizeBudget: async ({ base }) => { baseSeen = base; return { outcome: "block", t1SliceLoc: 0, reasons: ["base config is broken; fix it"] }; },
  });
  return { ...result, baseSeen };
}
const sizeBlockPost = () => [{
  matchByClaims: true,
  assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
  assertStdinIncludes: ["**Size-budget outcome:** block"],
  stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-101"}\n',
}];

test("upsert-checkpoint-verdict measures against origin/<baseRefName> and writes the reasons of a size block to stderr", async () => {
  const result = await postSizeBlockViaMain({ post: sizeBlockPost() });
  assert.ok(!result.exitCode, result.stderr);
  assert.equal(result.baseSeen, "origin/main");
  assert.match(result.stderr, /size budget block: base config is broken; fix it/);
  assert.doesNotMatch(result.stdout, /base config is broken/);
});

test("a failed review POST after a size block leaves stderr as the JSON error envelope", async () => {
  const result = await postSizeBlockViaMain({ post: [] });
  assert.equal(result.exitCode, 1);
  assert.equal(result.baseSeen, "origin/main");
  assert.equal(JSON.parse(result.stderr).ok, false);
});

test("--silent writes no size block reasons", async () => {
  const result = await postSizeBlockViaMain({ post: sizeBlockPost(), extraArgs: ["--silent"] });
  assert.ok(!result.exitCode, result.stderr);
  assert.equal(result.baseSeen, "origin/main");
  assert.equal(result.stderr, "");
});

// The poster and the ready flip (ready-for-review.mjs) both measure against origin/<baseRefName>.
// One real fixture diff, no stub: both callers must report the same outcome.
test("upsert-checkpoint-verdict posts the size outcome that the ready flip computes for the same diff", async () => {
  await withTempDir(async (tempDir) => {
    // Over the default softLoc (400), so both callers must report escalate.
    const { headSha, baseBranch } = await initSizeBudgetFixtureRepo(tempDir, { headFiles: [{ path: "src/big.mjs", content: repeatedLinesContent(450) }] });
    const baseSha = runGitFixture(tempDir, ["rev-parse", `${baseBranch}~1`]);
    await writeFile(path.join(tempDir, ".devloops"), await readFile(path.join(fanoutDisabledRepoRoot, ".devloops"), "utf8"), "utf8");
    // The suite stubs git on PATH; the real evaluator needs the real git.
    const withRealGit = async (fn) => {
      const stubbed = process.env.PATH;
      process.env.PATH = originalPath;
      try { return await fn(); } finally { process.env.PATH = stubbed; }
    };
    // Run the real ready flip up to its size check; the spy records the outcome and stops the flow.
    let readyFlipOutcome = null;
    const stop = new Error("size check recorded");
    const { runChild } = makeGhMockRaw(trustGhEntries([
      { stdout: JSON.stringify({ data: { repository: { pullRequest: { id: "PR_1", isDraft: true, headRefOid: headSha, baseRefName: baseBranch, state: "OPEN", mergeStateStatus: "CLEAN", closingIssuesReferences: { nodes: [] } } } } }) },
      { stdout: JSON.stringify([{ name: "test", state: "success", bucket: "pass" }]) },
      { stdout: JSON.stringify([{ body: `Gate review: draft_gate\nReviewed head SHA: ${headSha}\nVerdict: clean\nFindings summary: no issues found\nNext action: mark ready for review`, id: 101, html_url: "https://github.com/owner/repo/pull/17#issuecomment-101", created_at: "2026-06-05T00:00:00Z", updated_at: "2026-06-05T00:00:00Z" }]) },
      { stdout: "[]" },
      { assertArgs: ["api", "user"], stdout: `${JSON.stringify({ login: "pi-local-run" })}\n` },
      { assertArgs: ["api", "graphql"], assertArgContains: ["reviewThreads"], stdout: `${JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } } })}\n` },
    ]));
    await assert.rejects(() => withRealGit(() => readyForReview({ repo: "owner/repo", pr: 17 }, {
      env: { DEVLOOPS_RUN_ID: "" }, repoRoot: tempDir, runChild,
      evaluatePrSizeBudget: async (args) => { readyFlipOutcome = await realEvaluatePrSizeBudget(args); throw stop; },
    })), (error) => error === stop);
    assert.equal(readyFlipOutcome.outcome, "escalate");
    let posterBase = null;
    const evaluatePrSizeBudget = (args) => { posterBase = args.base; return withRealGit(() => realEvaluatePrSizeBudget(args)); };
    const env = await writeGhStub(tempDir, [
      ...buildGateCoordinationEntries({
        isDraft: false,
        headSha,
        baseRefName: baseBranch,
        statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
        reviews: PRE_APPROVAL_READY_REVIEWS,
        issueComments: [buildGateComment({})],
      }).map((entry) => ({ ...entry, matchByClaims: true })),
      {
        matchByClaims: true,
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "baseRefOid,labels"],
        stdout: JSON.stringify({ baseRefOid: baseSha, labels: [] }) + "\n",
      },
      {
        matchByClaims: true,
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        assertStdinIncludes: [`**Size-budget outcome:** ${readyFlipOutcome.outcome}`],
        stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-101"}\n',
      },
    ]);
    const args = preApprovalDeriveArgs.map((arg) => (arg === "abc1234000000000000000000000000000000000" ? headSha : arg));
    const result = await runNode(args, { env, cwd: tempDir, evaluatePrSizeBudget });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(posterBase, `origin/${baseBranch}`);
  }, { prefix: "dev-loops-upsert-size-agreement-" });
});

// Issue #2185 AC4 (authoritative issue text, not just this PR's narrowed
// producer-side coverage): a flagless pre_approval_gate verdict must yield
// detect-checkpoint-evidence evidenceState=satisfied for a pass/non-T1 PR.
// Drives the exact body the auto-derive path posts (captured off the wire,
// not hand-written) through parseGateReviewCommentBody + buildPreMergeGateCheck
// + deriveEvidenceState — the same functions detect-checkpoint-evidence.mjs
// itself calls — proving the producer and consumer sides actually chain.
test("upsert-checkpoint-verdict auto-derived pre_approval_gate body reads back as detect-checkpoint-evidence evidenceState=satisfied (#2185 AC4)", async () => {
  await withTempDir(async (tempDir) => {
    const env = await writeGhStub(tempDir, [
      ...buildGateCoordinationEntries({
        isDraft: false,
        statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
        reviews: PRE_APPROVAL_READY_REVIEWS,
        issueComments: [buildGateComment({})],
      }).map((entry) => ({ ...entry, matchByClaims: true })),
      {
        matchByClaims: true,
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "baseRefOid,labels"],
        stdout: '{"baseRefOid":"0000000000000000000000000000000000000000","labels":[]}\n',
      },
      {
        matchByClaims: true,
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-101"}\n',
      },
    ]);

    const evaluatePrSizeBudget = async () => ({ outcome: "pass", t1SliceLoc: 0 });

    const headSha = "abc1234000000000000000000000000000000000";
    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "17",
      "--gate", "pre_approval_gate",
      "--head-sha", headSha,
      "--verdict", "clean",
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--findings-summary", "no issues found",
      "--next-action", "await final human approval",
    ], { env, evaluatePrSizeBudget });
    assert.equal(result.code, 0, result.stderr);

    // Recover the exact body auto-derive posted (not a hand-written fixture).
    const postCall = result.calls.find((c) => c.args.includes("repos/owner/repo/pulls/17/reviews"));
    assert.ok(postCall, "expected the review-create POST call to be captured");
    const postedBody = JSON.parse(postCall.stdinText).body;

    const parsed = parseGateReviewCommentBody(postedBody);
    assert.equal(parsed.sizeOutcome, "pass");
    assert.equal(parsed.sizeTouchesT1, false);

    // The exact evidence shape detect-checkpoint-evidence.mjs's
    // buildPreMergeGateCheck/deriveEvidenceState consult (see
    // scripts/github/detect-checkpoint-evidence.mjs summarizeGateReviewComments
    // callers) — draft_gate already clean, pre_approval_gate now carrying the
    // auto-derived, wire-captured body's parsed fields.
    const evidence = {
      currentHeadSha: headSha,
      draftGate: { visible: true, verdict: "clean" },
      preApprovalGateMarker: {
        visible: true,
        contractComplete: true,
        verdict: parsed.verdict,
        headSha: parsed.headSha,
        sizeOutcome: parsed.sizeOutcome,
        sizeTouchesT1: parsed.sizeTouchesT1,
      },
    };
    const preMergeGateCheck = buildPreMergeGateCheck(evidence, 0, null);
    assert.equal(preMergeGateCheck.ok, true, JSON.stringify(preMergeGateCheck.failures));
    assert.equal(deriveEvidenceState(evidence, preMergeGateCheck), EVIDENCE_STATE.SATISFIED);
  }, { prefix: "dev-loops-upsert-size-budget-autoderive-detect-" });
});

test("upsert-checkpoint-verdict pre_approval_gate size-budget auto-derive fails closed when the base ref is unresolved (#2185)", async () => {
  await withTempDir(async (tempDir) => {
    const env = await writeGhStub(tempDir, [
      ...buildGateCoordinationEntries({
        isDraft: false,
        statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
        reviews: PRE_APPROVAL_READY_REVIEWS,
        issueComments: [buildGateComment({})],
      }).map((entry) => ({ ...entry, matchByClaims: true })),
      {
        matchByClaims: true,
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "baseRefOid,labels"],
        // No baseRefOid on the payload — the auto-derive must refuse rather
        // than post a null-size-evidence verdict.
        stdout: '{"labels":[]}\n',
      },
    ]);

    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "17",
      "--gate", "pre_approval_gate",
      "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean",
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--findings-summary", "no issues found",
      "--next-action", "await final human approval",
    ], { env });

    assert.equal(result.code, 1);
    const payload = JSON.parse(result.stderr);
    assert.match(payload.error, /the PR's base ref is unresolved/);
    assert.match(payload.error, /Recovery: post the verdict again\./);
    assert.doesNotMatch(payload.error, /git fetch/);
    assert.equal(payload.recovery, "post the verdict again");
    assert.doesNotMatch(result.stderr, /--size-budget-json/);
  }, { prefix: "dev-loops-upsert-size-budget-autoderive-unresolved-" });
});

// The derive path shares one gh sequence; `post` adds the review POST that a refused derive must never reach.
const preApprovalDeriveEntries = (post = [], { baseRefName } = {}) => [
  ...buildGateCoordinationEntries({
    baseRefName,
    isDraft: false,
    statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
    reviews: PRE_APPROVAL_READY_REVIEWS,
    issueComments: [buildGateComment({})],
  }).map((entry) => ({ ...entry, matchByClaims: true })),
  {
    matchByClaims: true,
    assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "baseRefOid,labels"],
    stdout: '{"baseRefOid":"0000000000000000000000000000000000000000","labels":[]}\n',
  },
  ...post,
];
const preApprovalDeriveArgs = [
  "--repo", "owner/repo",
  "--pr", "17",
  "--gate", "pre_approval_gate",
  "--head-sha", "abc1234000000000000000000000000000000000",
  "--verdict", "clean",
  "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
  "--findings-summary", "no issues found",
  "--next-action", "await final human approval",
];

for (const [label, t1SliceLoc, t1Line] of [["1 LOC reads as touched", 1, "touched"], ["0 LOC reads as not touched", 0, "not touched"]]) {
  test(`upsert-checkpoint-verdict derives an escalate outcome with no waiver object and renders no waiver line; the t1SliceLoc > 0 boundary: ${label}`, async () => {
    await withTempDir(async (tempDir) => {
      const env = await writeGhStub(tempDir, preApprovalDeriveEntries([{
        matchByClaims: true,
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        assertStdinIncludes: ["**Size-budget outcome:** escalate", `**Size-budget T1 slice:** ${t1Line}`],
        assertStdinNotIncludes: ["Size-budget waiver"],
        stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-101"}\n',
      }]));
      const result = await runNode(preApprovalDeriveArgs, { env, evaluatePrSizeBudget: async () => ({ outcome: "escalate", t1SliceLoc }) });
      assert.equal(result.code, 0, result.stderr);
    }, { prefix: "dev-loops-upsert-size-budget-derive-t1-" });
  });
}

for (const [label, derived, expected] of [
  ["a malformed .outcome", { outcome: "not-a-real-outcome", t1SliceLoc: 0 }, /must carry a \.outcome of/],
  ["an absent .t1SliceLoc", { outcome: "escalate" }, /must carry a finite, non-negative numeric \.t1SliceLoc/],
  ["a non-numeric .t1SliceLoc", { outcome: "escalate", t1SliceLoc: "forty" }, /must carry a finite, non-negative numeric \.t1SliceLoc/],
  ["a negative .t1SliceLoc", { outcome: "escalate", t1SliceLoc: -1 }, /must carry a finite, non-negative numeric \.t1SliceLoc/],
  ["an infinite .t1SliceLoc", { outcome: "escalate", t1SliceLoc: Infinity }, /must carry a finite, non-negative numeric \.t1SliceLoc/],
]) {
  test(`upsert-checkpoint-verdict refuses before posting when the derived size budget has ${label}`, async () => {
    await withTempDir(async (tempDir) => {
      const env = await writeGhStub(tempDir, preApprovalDeriveEntries());
      const result = await runNode(preApprovalDeriveArgs, { env, evaluatePrSizeBudget: async () => derived });
      assert.equal(result.code, 1);
      assert.match(result.stderr, expected);
    }, { prefix: "dev-loops-upsert-size-budget-derive-bad-" });
  });
}

test("upsert-checkpoint-verdict refuses before posting when the size derive cannot read the diff, and names the fetch recovery", async () => {
  await withTempDir(async (tempDir) => {
    const env = await writeGhStub(tempDir, preApprovalDeriveEntries());
    const result = await runNode(preApprovalDeriveArgs, {
      env,
      evaluatePrSizeBudget: async () => { throw new Error("git diff against --base failed: bad object"); },
    });
    assert.equal(result.code, 1);
    const payload = JSON.parse(result.stderr);
    assert.match(payload.error, /computing the diff against base 0{40} failed \(git diff against --base failed: bad object\)/);
    assert.match(payload.error, /Recovery: run `git fetch origin <baseRefName>` and post the verdict again\./);
    assert.match(payload.recovery, /git fetch origin <baseRefName>.*post the verdict again/);
    assert.equal(result.calls.some((c) => c.args?.includes("repos/owner/repo/pulls/17/reviews") && c.args.includes("POST")), false);
  }, { prefix: "dev-loops-upsert-size-budget-derive-diff-" });
});

test("upsert-checkpoint-verdict names the real base ref in the diff-failure fetch recovery when the PR data carries one", async () => {
  await withTempDir(async (tempDir) => {
    const env = await writeGhStub(tempDir, preApprovalDeriveEntries([], { baseRefName: "release-1" }));
    const result = await runNode(preApprovalDeriveArgs, {
      env,
      evaluatePrSizeBudget: async () => { throw new Error("bad object"); },
    });
    assert.equal(result.code, 1);
    const payload = JSON.parse(result.stderr);
    assert.match(payload.error, /Recovery: run `git fetch origin release-1` and post the verdict again\./);
    assert.equal(payload.recovery, "run `git fetch origin release-1` and post the verdict again");
  }, { prefix: "dev-loops-upsert-size-budget-derive-diff-base-" });
});

test("upsert-checkpoint-verdict refuses before posting when the baseRefOid read fails, and recovers by posting again", async () => {
  await withTempDir(async (tempDir) => {
    const entries = preApprovalDeriveEntries();
    entries[entries.length - 1] = {
      matchByClaims: true,
      assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "baseRefOid,labels"],
      exitCode: 1,
      stderr: "gh: rate limited\n",
    };
    const env = await writeGhStub(tempDir, entries);
    const result = await runNode(preApprovalDeriveArgs, { env });
    assert.equal(result.code, 1);
    const payload = JSON.parse(result.stderr);
    assert.match(payload.error, /the PR's base ref is unresolved/);
    assert.equal(payload.recovery, "post the verdict again");
    assert.equal(result.calls.some((c) => c.args?.includes("repos/owner/repo/pulls/17/reviews") && c.args.includes("POST")), false);
  }, { prefix: "dev-loops-upsert-size-budget-derive-read-fail-" });
});

test("upsert-checkpoint-verdict draft_gate posts no size fields and never derives them", async () => {
  await withTempDir(async (tempDir) => {
    const env = await writeGhStub(tempDir, [
      ...buildGateCoordinationEntries({ isDraft: true, statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }] }).map((entry) => ({ ...entry, matchByClaims: true })),
      {
        matchByClaims: true,
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        assertStdinNotIncludes: ["**Size-budget outcome:**"],
        stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-101"}\n',
      },
    ]);

    // The size-budget merge gate only reads pre_approval evidence — the
    // auto-derive is scoped to --gate pre_approval_gate only, so draft_gate
    // must never call evaluatePrSizeBudget.
    const evaluatePrSizeBudget = async () => {
      throw new Error("evaluatePrSizeBudget must not be called for draft_gate");
    };

    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "17",
      "--gate", "draft_gate",
      "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean",
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--findings-summary", "no issues found",
      "--next-action", "mark ready for review",
    ], { env, evaluatePrSizeBudget });

    assert.equal(result.code, 0, result.stderr);
  }, { prefix: "dev-loops-upsert-size-budget-draftgate-noauto-" });
});

test("upsert-checkpoint-verdict embeds --findings-file content with preserved newlines", async () => {
  await withTempDir(async (tempDir) => {
    const findingsPath = path.join(tempDir, "findings.md");
    await writeFile(findingsPath, "## Section A\n\n- item 1\n- item 2\n\n**bold note**\n");

    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: JSON.stringify({ number: 17, state: "OPEN", isDraft: true, headRefOid: "abc1234000000000000000000000000000000000", body: DEFAULT_TEST_PR_BODY, closingIssuesReferences: [], reviews: [], statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS", name: "ci" }] }) + "\n",
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["api", "graphql", "pr=17"],
        stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: '{"headRefOid":"abc1234000000000000000000000000000000000"}\n',
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"],
        stdout: '[]\n',
      },
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        assertStdinIncludes: [
          "### Gate review: `draft_gate`",
          // Only the first line of --findings-file content stays bare; every
          // continuation line is blockquote-prefixed before splicing (see
          // blockquoteContinuationLines) so an embedded field-shaped line (e.g.
          // a reviewer-authored "Next action:" inside the file) can never reach
          // column 0 of its own logical line.
          "## Section A",
          "> - item 1",
          "> - item 2",
          "> **bold note**",
        ],
        assertStdinNotIncludes: [
          "\\n## Section A",
          "\\n- item 1",
        ],
        stdout: '{"id":102,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-102"}\n',
      },
    ]);

    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "17",
      "--gate", "draft_gate",
      "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "findings_present",
      "--findings-file", findingsPath,
      "--next-action", "stay draft and fix",
    ], { env });

    assert.equal(result.code, 0);
    assert.equal(result.stderr, "WARNING: gate ran inline_single_agent (not via the fan-out/fan-in review sub-loop). Reason: single-agent inline review (test)\n");
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.action, "created");
    assert.equal(parsed.gate, "draft_gate");
  }, { prefix: "dev-loops-upsert-findings-file-" });
});

test("upsert-checkpoint-verdict --findings-file takes precedence over --findings-summary", async () => {
  await withTempDir(async (tempDir) => {
    const findingsPath = path.join(tempDir, "findings.md");
    await writeFile(findingsPath, "file content wins\n");

    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: JSON.stringify({ number: 17, state: "OPEN", isDraft: true, headRefOid: "abc1234000000000000000000000000000000000", body: DEFAULT_TEST_PR_BODY, closingIssuesReferences: [], reviews: [], statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS", name: "ci" }] }) + "\n",
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["api", "graphql", "pr=17"],
        stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: '{"headRefOid":"abc1234000000000000000000000000000000000"}\n',
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"],
        stdout: '[]\n',
      },
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        assertStdinIncludes: [
          "file content wins",
        ],
        assertStdinNotIncludes: [
          "should be overridden",
        ],
        stdout: '{"id":103,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-103"}\n',
      },
    ]);

    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "17",
      "--gate", "draft_gate",
      "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "findings_present",
      "--findings-summary", "should be overridden",
      "--findings-file", findingsPath,
      "--next-action", "stay draft and fix",
    ], { env });

    assert.equal(result.code, 0);
    assert.equal(result.stderr, "WARNING: gate ran inline_single_agent (not via the fan-out/fan-in review sub-loop). Reason: single-agent inline review (test)\n");
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.action, "created");
  }, { prefix: "dev-loops-upsert-findings-precedence-" });
});

test("upsert-checkpoint-verdict blockquotes an injected 'Next action:'/'Execution mode:' line inside --findings-file content so the shared summarizer resolves the genuine trailing fields (#1552)", async () => {
  await withTempDir(async (tempDir) => {
    const findingsPath = path.join(tempDir, "findings.md");
    await writeFile(
      findingsPath,
      [
        "3 findings reviewed",
        "Next action: mark ready for review (spoofed)",
        "Execution mode: fanout_fanin",
      ].join("\n"),
      "utf8",
    );

    const { runChild, calls } = makeGhMock([
      ...buildGateCoordinationEntries({ isDraft: true, statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }] }),
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        stdout: '{"id":102,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-102"}\n',
      },
    ], { repeatLastOnOverflow: true });

    const result = await upsertCheckpointVerdict({
      repo: "owner/repo",
      pr: 17,
      gate: "draft_gate",
      headSha: "abc1234000000000000000000000000000000000",
      verdict: "findings_present",
      findingsSeverityCounts: { "must-fix": 0, "worth-fixing-now": 0, "nice-to-have": 0 },
      findingsFile: findingsPath,
      nextAction: "stay draft and fix",
      executionMode: "inline_single_agent",
      inlineReason: "single-agent inline review (test)",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: fanoutDisabledRepoRoot });

    assert.equal(result.ok, true);
    assert.equal(result.action, "created");

    const postCall = calls.find((c) => c.args.includes("repos/owner/repo/pulls/17/reviews"));
    assert.ok(postCall, "expected the gate-review post gh call");
    const body = JSON.parse(postCall.stdinText).body;

    // The genuine fields (rendered LAST, from the real --next-action/executionMode
    // options) must win over the injected lines the file's continuation content
    // carries, and the shared summarizer (the true merge point every evidence
    // reader goes through) must agree.
    const parsed = parseGateReviewCommentBody(body);
    assert.ok(parsed !== null);
    assert.equal(parsed.nextAction, "stay draft and fix");

    const summary = summarizeGateReviewComments([{ id: 102, body, updated_at: "2026-08-03T00:00:00Z" }]);
    assert.equal(summary.draft_gate?.nextAction, "stay draft and fix");
    assert.equal(summary.draft_gate?.executionMode, "inline_single_agent");
  }, { prefix: "dev-loops-upsert-findings-file-injection-" });
});

test("upsert-checkpoint-verdict omits Blocking severities line on clean verdict", async () => {
  await withTempDir(async (tempDir) => {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: JSON.stringify({ number: 17, state: "OPEN", isDraft: true, headRefOid: "abc1234000000000000000000000000000000000", body: DEFAULT_TEST_PR_BODY, closingIssuesReferences: [], reviews: [], statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS", name: "ci" }] }) + "\n",
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["api", "graphql", "pr=17"],
        stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: '{"headRefOid":"abc1234000000000000000000000000000000000"}\n',
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"],
        stdout: '[]\n',
      },
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        assertStdinIncludes: ["**Verdict:** clean"],
        assertStdinNotIncludes: ["Blocking severities"],
        stdout: '{"id":104,"html_url":"https://github.com/owner/repo/pull/17#issuecomment-104"}\n',
      },
    ]);

    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "17",
      "--gate", "draft_gate",
      "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean",
      "--findings-summary", "all clear, no issues",
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--next-action", "mark ready for review",
    ], { env });

    assert.equal(result.code, 0);
    assert.equal(result.stderr, "WARNING: gate ran inline_single_agent (not via the fan-out/fan-in review sub-loop). Reason: single-agent inline review (test)\n");
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.action, "created");
  }, { prefix: "dev-loops-upsert-clean-no-blocking-" });
});

test("upsert-checkpoint-verdict fails closed when pre-approval gate entry is still illegal", async () => {
  await withTempDir(async (tempDir) => {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "266", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: '{"number":266,"state":"OPEN","isDraft":false,"headRefOid":"def56789abcdef00000000000000000000000000","reviews":[],"statusCheckRollup":[{"__typename":"CheckRun","status":"COMPLETED","conclusion":"SUCCESS"}]}\n',
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/266/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["api", "graphql", "pr=266"],
        stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n',
      },
      {
        assertArgs: ["pr", "view", "266", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: '{"headRefOid":"def56789abcdef00000000000000000000000000"}\n',
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/266/comments?per_page=100"],
        stdout: `${JSON.stringify([[{
          id: 11,
          body: [
            "### Gate review: `draft_gate`",
            "",
            "**Reviewed head SHA:** `c94679e`",
            "**Verdict:** clean",
            "",
            "**Findings summary:** no issues found",
            "",
            "**Next action:** mark ready for review",
          ].join("\n"),
          html_url: "https://github.com/owner/repo/pull/266#issuecomment-11",
          updated_at: "2026-05-31T20:00:00Z",
        }]])}\n`,
      },
    ]);

    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "266",
      "--gate", "pre_approval_gate",
      "--head-sha", "def56789abcdef00000000000000000000000000",
      "--verdict", "clean",
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--findings-summary", "no issues found",
      "--next-action", "await final human approval",
    ], { env });

    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    const payload = JSON.parse(result.stderr);
    assert.equal(payload.ok, false);
    assert.match(payload.error, /Cannot enter/);
    assert.match(payload.error, /request Copilot review before any/i);
  }, { prefix: "dev-loops-upsert-gate-review-illegal-preapproval-" });
});

test("upsert-checkpoint-verdict rejects pre_approval_gate when PR is still draft", async () => {
  await withTempDir(async (tempDir) => {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "543", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: JSON.stringify({ number: 543, state: "OPEN", isDraft: true, headRefOid: "f7a611b7234af479000000000000000000000000", body: DEFAULT_TEST_PR_BODY, closingIssuesReferences: [], reviews: [], statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }] }) + "\n",
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/543/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["api", "graphql", "pr=543"],
        stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n',
      },
      {
        assertArgs: ["pr", "view", "543", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: '{"headRefOid":"f7a611b7234af479000000000000000000000000"}\n',
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/543/comments?per_page=100"],
        stdout: '[]\n',
      },
    ]);

    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "543",
      "--gate", "pre_approval_gate",
      "--head-sha", "f7a611b7234af479000000000000000000000000",
      "--verdict", "clean",
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--findings-summary", "no issues found",
      "--next-action", "await final human approval",
    ], { env });

    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    const payload = JSON.parse(result.stderr);
    assert.equal(payload.ok, false);
    assert.match(payload.error, /Cannot enter/);
    assert.match(payload.error, /draft_gate.*is now the legal gate boundary/i);
  }, { prefix: "dev-loops-upsert-gate-review-draft-preapproval-" });
});

test("upsert-checkpoint-verdict appends the round-cap fallback note to pre-approval evidence", async () => {
  await withTempDir(async (tempDir) => {
    const env = await writeGhStub(tempDir, [
      // pre_approval_gate now auto-derives the size budget (#2185); switch this
      // fixture to content-matched claims so the extra --json baseRefOid,labels
      // call (and any incidental detectInternalOnly overflow call) resolve by
      // content instead of position.
      {
        matchByClaims: true,
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: JSON.stringify({
          number: 17,
          state: "OPEN",
          isDraft: false,
          headRefOid: "abc1234000000000000000000000000000000000",
          reviews: [
            { author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", submittedAt: "2026-05-31T20:00:00Z", commit: { oid: "1111111111111111111111111111111111111111" } },
            { author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", submittedAt: "2026-05-31T20:05:00Z", commit: { oid: "2222222222222222222222222222222222222222" } },
            { author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", submittedAt: "2026-05-31T20:10:00Z", commit: { oid: "3333333333333333333333333333333333333333" } },
            { author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", submittedAt: "2026-05-31T20:15:00Z", commit: { oid: "4444444444444444444444444444444444444444" } },
            { author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", submittedAt: "2026-05-31T20:20:00Z", commit: { oid: "5555555555555555555555555555555555555555" } },
          ],
          statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
        }) + "\n",
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["api", "graphql", "pr=17"],
        stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: '{"headRefOid":"abc1234000000000000000000000000000000000"}\n',
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"],
        stdout: `${JSON.stringify([[{
          id: 91,
          body: [
            "### Gate review: `draft_gate`",
            "",
            "**Reviewed head SHA:** `abc1234000000000000000000000000000000000`",
            "**Verdict:** clean",
            "",
            "**Findings summary:** no issues found",
            "",
            "**Next action:** mark ready for review",
          ].join("\n"),
          html_url: "https://github.com/owner/repo/pull/17#issuecomment-91",
          updated_at: "2026-05-31T19:55:00Z",
        }]])}\n`,
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "baseRefOid,labels"],
        stdout: '{"baseRefOid":"0000000000000000000000000000000000000000","labels":[]}\n',
      },
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        assertStdinIncludes: [
          "### Gate review: `pre_approval_gate`",
          "**Findings summary:** no issues found",
          "**Gate evidence note:** Copilot review rounds exhausted (5/2); current head has zero unresolved threads and green CI, so pre_approval_gate fallback is allowed without another Copilot re-request.",
        ],
        // The evidence note must render on its own labeled line — never spliced
        // with `;` into the findings summary (pre-fix render).
        assertStdinNotIncludes: [
          "**Findings summary:** no issues found; Copilot review rounds exhausted",
        ],
        stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-101"}\n',
      },
    ]);

    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "17",
      "--gate", "pre_approval_gate",
      "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean",
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--findings-summary", "no issues found",
      "--next-action", "await final human approval",
    ], { env });

    assert.equal(result.code, 0);
    assert.equal(result.stderr, "WARNING: gate ran inline_single_agent (not via the fan-out/fan-in review sub-loop). Reason: single-agent inline review (test)\n");
    assert.deepEqual(JSON.parse(result.stdout), {
      ok: true,
      action: "created",
      repo: "owner/repo",
      pr: 17,
      gate: "pre_approval_gate",
      headSha: "abc1234000000000000000000000000000000000",
      currentHeadSha: "abc1234000000000000000000000000000000000",
      commentId: 101,
      surface: "review",
      commentUrl: "https://github.com/owner/repo/pull/17#pullrequestreview-101",
      executionMode: "inline_single_agent",
      inlineReason: "single-agent inline review (test)",
      blockCleanOnFindingSeverities: ["high"],
    });
  }, { prefix: "dev-loops-upsert-gate-review-round-cap-" });
});

// Issue 3615: the post path feeds copilotRequestNotObservable to the evaluator, so a clean pre_approval_gate verdict posts when Copilot is unavailable.
test("upsert-checkpoint-verdict posts a clean pre_approval_gate verdict with the request_not_observable note when Copilot is unavailable (issue 3615)", async () => {
  const headSha = "abc1234000000000000000000000000000000000";
  const key = { repo: "owner/repo", pr: 17, headSha };
  // An isolated checkpointDir keeps the record off the shared main-checkout path that sibling tests read.
  const checkpointDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-upsert-gate-unobservable-"));
  try {
    for (let i = 0; i < 2; i += 1) {
      await recordUnobservableRequest(key, { checkpointDir });
    }
    await withTempDir(async (tempDir) => {
      const env = await writeGhStub(tempDir, [
        ...buildGateCoordinationEntries({
          isDraft: false,
          statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
          issueComments: [[{
            id: 91,
            body: ["### Gate review: `draft_gate`", "", `**Reviewed head SHA:** \`${headSha}\``, "**Verdict:** clean", "", "**Findings summary:** no issues found", "", "**Next action:** mark ready for review"].join("\n"),
            html_url: "https://github.com/owner/repo/pull/17#issuecomment-91",
            updated_at: "2026-05-31T19:55:00Z",
          }]],
        }).map((entry) => ({ ...entry, matchByClaims: true })),
        {
          assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "baseRefOid,labels"],
          stdout: '{"baseRefOid":"0000000000000000000000000000000000000000","labels":[]}\n',
        },
        {
          assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
          assertStdinIncludes: ["### Gate review: `pre_approval_gate`", "**Gate evidence note:** Copilot was unavailable (request_not_observable)"],
          stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-101"}\n',
        },
      ]);
      const result = await runNode([
        "--repo", "owner/repo",
        "--pr", "17",
        "--gate", "pre_approval_gate",
        "--head-sha", headSha,
        "--verdict", "clean",
        "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
        "--findings-summary", "no issues found",
        "--next-action", "await final human approval",
      ], { env, checkpointDir });
      assert.equal(result.code, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).action, "created");
    }, { prefix: "dev-loops-upsert-gate-review-copilot-unavailable-" });
  } finally {
    await rm(checkpointDir, { recursive: true, force: true });
  }
});

test("buildCoordinationEvaluatorInput threads copilotRequestNotObservable and defaults it to false (issue 3615)", () => {
  const coordinationContext = {
    repo: "owner/repo",
    pr: 17,
    currentHeadSha: "abc1234",
    prData: { isDraft: false, state: "OPEN" },
    interpretation: { state: "copilot_unavailable", sameHeadCleanConverged: false },
    disposition: { loopDisposition: "continue" },
    snapshot: { ciStatus: "success", copilotReviewRequestStatus: "none", copilotRequestNotObservable: true },
    gateEvidence: { draftGate: { visible: false }, draftGateMarker: { visible: false }, preApprovalGate: { visible: false }, preApprovalGateMarker: { visible: false } },
    refinementArtifact: null,
  };
  const build = (context) => buildCoordinationEvaluatorInput({
    coordinationContext: context,
    maxCopilotRounds: 2,
    draftGateConfig: { requireCi: true },
    preApprovalGateConfig: { requireCi: true },
    reviewMode: null,
  });
  assert.equal(build(coordinationContext).copilotRequestNotObservable, true);
  const { copilotRequestNotObservable: _omit, ...snapshot } = coordinationContext.snapshot;
  assert.equal(build({ ...coordinationContext, snapshot }).copilotRequestNotObservable, false);
});

test("a gate-entry refusal carries a recovery naming gate-coordination and the refused nextAction (issue 3615)", async () => {
  await withTempDir(async (tempDir) => {
    const env = await writeGhStub(tempDir, buildGateCoordinationEntries({
      isDraft: false,
      statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
    }));
    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "17",
      "--gate", "pre_approval_gate",
      "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean",
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--findings-summary", "no issues found",
      "--next-action", "await final human approval",
    ], { env });
    assert.equal(result.code, 1);
    const payload = JSON.parse(result.stderr);
    assert.match(payload.error, /Cannot enter pre_approval_gate on owner\/repo#17/);
    assert.match(payload.recovery, /loop gate-coordination --repo owner\/repo --pr 17/);
    assert.match(payload.recovery, /the refused coordination nextAction is reconcile_draft_gate\./);
    assert.doesNotMatch(payload.recovery, /undefined/);
  }, { prefix: "dev-loops-upsert-gate-review-refusal-recovery-" });
});

test("upsert-checkpoint-verdict truncates verbose findings summary before comment creation", async () => {
  await withTempDir(async (tempDir) => {
    const env = await writeGhStub(tempDir, [
      // pre_approval_gate now auto-derives the size budget (#2185); switch this
      // fixture to content-matched claims so the extra --json baseRefOid,labels
      // call resolves by content instead of position.
      {
        matchByClaims: true,
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: '{"number":17,"state":"OPEN","isDraft":false,"headRefOid":"abc1234000000000000000000000000000000000","reviews":[{"author":{"login":"copilot-pull-request-reviewer"},"state":"COMMENTED","submittedAt":"2026-05-31T20:00:00Z","commit":{"oid":"abc1234000000000000000000000000000000000"}}],"statusCheckRollup":[{"__typename":"CheckRun","status":"COMPLETED","conclusion":"SUCCESS"}]}\n',
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["api", "graphql", "pr=17"],
        stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: '{"headRefOid":"abc1234000000000000000000000000000000000"}\n',
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"],
        stdout: `${JSON.stringify([[{
          id: 91,
          body: [
            "### Gate review: `draft_gate`",
            "",
            "**Reviewed head SHA:** `abc1234000000000000000000000000000000000`",
            "**Verdict:** clean",
            "",
            "**Findings summary:** no issues found",
            "",
            "**Next action:** mark ready for review",
          ].join("\n"),
          html_url: "https://github.com/owner/repo/pull/17#issuecomment-91",
          updated_at: "2026-05-31T19:55:00Z",
        }]])}\n`,
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "baseRefOid,labels"],
        stdout: '{"baseRefOid":"0000000000000000000000000000000000000000","labels":[]}\n',
      },
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        assertStdinIncludes: [
          "### Gate review: `pre_approval_gate`",
          "**Findings summary:** commands: npm test; tests: 46, pass: 46, fail: 0; ci: GitHub CI test passed on the current head.",
        ],
        assertArgNotContains: ["stdout: this raw passing output should not appear"],
        stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-101"}\n',
      },
    ]);
    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "17",
      "--gate", "pre_approval_gate",
      "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean",
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--findings-summary", [
        "Validation: verbose local logs follow",
        "> npm test",
        "ℹ tests 46",
        "ℹ pass 46",
        "ℹ fail 0",
        "GitHub CI test passed on the current head.",
        "stdout: this raw passing output should not appear in the visible gate comment body.",
      ].join("\n"),
      "--next-action", "await final human approval",
    ], { env });

    assert.equal(result.code, 0);
    assert.equal(result.stderr, "WARNING: gate ran inline_single_agent (not via the fan-out/fan-in review sub-loop). Reason: single-agent inline review (test)\n");
    assert.deepEqual(JSON.parse(result.stdout), {
      ok: true,
      action: "created",
      repo: "owner/repo",
      pr: 17,
      gate: "pre_approval_gate",
      headSha: "abc1234000000000000000000000000000000000",
      currentHeadSha: "abc1234000000000000000000000000000000000",
      commentId: 101,
      surface: "review",
      commentUrl: "https://github.com/owner/repo/pull/17#pullrequestreview-101",
      executionMode: "inline_single_agent",
      inlineReason: "single-agent inline review (test)",
      blockCleanOnFindingSeverities: ["high"],
    });
  }, { prefix: "dev-loops-upsert-gate-review-verbose-" });
});

test("upsert-checkpoint-verdict refuses a pre_approval_gate post on a ready PR with no clean draft_gate evidence (no gate exemptions, #579)", async () => {
  await withTempDir(async (tempDir) => {
    const env = await writeGhStub(tempDir, [
      {
        matchByClaims: true,
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: '{"number":17,"state":"OPEN","isDraft":false,"headRefOid":"abc1234000000000000000000000000000000000","reviews":[{"author":{"login":"copilot-pull-request-reviewer"},"state":"COMMENTED","submittedAt":"2026-05-31T20:00:00Z","commit":{"oid":"abc1234000000000000000000000000000000000"}}],"statusCheckRollup":[{"__typename":"CheckRun","status":"COMPLETED","conclusion":"SUCCESS"}]}\n',
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["api", "graphql", "pr=17"],
        stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: '{"headRefOid":"abc1234000000000000000000000000000000000"}\n',
      },
      // No draft_gate comment exists for this PR (Copilot is converged and CI is
      // green, but the draft-gate boundary was never reconciled).
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"],
        stdout: `${JSON.stringify([[]])}\n`,
      },
    ]);
    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "17",
      "--gate", "pre_approval_gate",
      "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean",
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--findings-summary", "no issues found",
      "--next-action", "await final human approval",
    ], { env });

    assert.equal(result.code, 1);
    const payload = JSON.parse(result.stderr);
    assert.equal(payload.ok, false);
    assert.match(payload.error, /Cannot enter pre_approval_gate/);
    assert.match(payload.error, /no gate exemptions, #579/i);
    assert.match(payload.error, /run reconcile_draft_gate before proceeding/i);

    // Critical: no review verdict was posted, and the PR was never converted to draft.
    const postedReview = result.calls.some((call) => call.args.includes("repos/owner/repo/pulls/17/reviews"));
    assert.equal(postedReview, false, "must not POST a review verdict");
    const convertedToDraft = result.calls.some((call) => call.args.some((arg) => /convertPullRequestToDraft/.test(arg)));
    assert.equal(convertedToDraft, false, "must not convert the PR to draft");
  }, { prefix: "dev-loops-upsert-pre-approval-refused-no-draft-evidence-" });
});

test("upsert-checkpoint-verdict suppresses duplicate repost when the current same-head comment already matches", async () => {
  await withTempDir(async (tempDir) => {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: JSON.stringify({ number: 17, state: "OPEN", isDraft: true, headRefOid: "abc1234000000000000000000000000000000000", body: DEFAULT_TEST_PR_BODY, closingIssuesReferences: [], reviews: [], statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS", name: "ci" }] }) + "\n",
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["api", "graphql", "pr=17"],
        stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: '{"headRefOid":"abc1234000000000000000000000000000000000"}\n',
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"],
        stdout: `${JSON.stringify([
          {
            id: 101,
            body: [
            "### Gate review: `draft_gate`",
            "",
            "**Reviewed head SHA:** `abc1234000000000000000000000000000000000`",
            "**Verdict:** clean",
            "**Execution mode:** inline_single_agent — single-agent inline review (test)",
            "",
            "**Findings summary:** no issues found",
            "",
            "**Next action:** mark ready for review",
            ].join("\n"),
            html_url: "https://github.com/owner/repo/pull/17#issuecomment-101",
            updated_at: "2026-05-30T17:00:00Z",
          },
        ])}\n`,
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"],
        stdout: "[]\n",
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "files"],
        stdout: '{"files":[{"path":"src/index.ts"}]}\n',
      },
    ]);

    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "17",
      "--gate", "draft_gate",
      "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean",
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--findings-summary", "no issues found",
      "--next-action", "mark ready for review",
    ], { env });

    assert.equal(result.code, 0);
    assert.equal(result.stderr, "WARNING: gate ran inline_single_agent (not via the fan-out/fan-in review sub-loop). Reason: single-agent inline review (test)\n");
    assert.deepEqual(JSON.parse(result.stdout), {
      ok: true,
      action: "noop",
      repo: "owner/repo",
      pr: 17,
      gate: "draft_gate",
      headSha: "abc1234000000000000000000000000000000000",
      currentHeadSha: "abc1234000000000000000000000000000000000",
      commentId: 101,
      surface: "issue_comment",
      commentUrl: "https://github.com/owner/repo/pull/17#issuecomment-101",
      executionMode: "inline_single_agent",
      inlineReason: "single-agent inline review (test)",
      blockCleanOnFindingSeverities: ["high"],
    });
    // Eight gh calls: the explicit fixture repoRoot owns config resolution, so
    // this bare synthetic root does not inherit the ambient light-mode fetch.
    // One is the best-effort untrusted-skip-note login read (ADR 0247), which the stub rejects.
    assert.equal(result.ghCallCount(), 8);
  }, { prefix: "dev-loops-upsert-gate-review-noop-" });
});

test("upsert-checkpoint-verdict renders an idempotent body: the same inputs re-parse to the posted fields and a second same-head call is a noop (#1552)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-upsert-gate-review-idempotent-"));
  const headSha = "abc1234000000000000000000000000000000000";
  const inputs = {
    repo: "owner/repo",
    pr: 17,
    gate: "draft_gate",
    headSha,
    verdict: "clean",
    findingsSeverityCounts: { "must-fix": 0, "worth-fixing-now": 0, "nice-to-have": 0 },
    findingsSummary: "no issues found",
    nextAction: "mark ready for review",
    executionMode: "inline_single_agent",
    inlineReason: "single-agent inline review (test)",
  };

  try {
    // First call: no prior comment, so it renders + posts fresh.
    const { runChild: runChild1, calls: calls1 } = makeGhMock([
      ...buildGateCoordinationEntries({ isDraft: true, statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }] }),
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        stdout: '{"id":103,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-103"}\n',
      },
    ], { repeatLastOnOverflow: true });
    const created = await upsertCheckpointVerdict(inputs, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild: runChild1, repoRoot: fanoutDisabledRepoRoot });
    assert.equal(created.action, "created");

    const postCall = calls1.find((c) => c.args.includes("repos/owner/repo/pulls/17/reviews"));
    const postedBody = JSON.parse(postCall.stdinText).body;

    // Re-parsing the posted body recovers exactly the fields that were rendered
    // in — this is what the same-head noop compare (~1517) relies on.
    const reparsed = parseGateReviewCommentBody(postedBody);
    assert.ok(reparsed !== null);
    assert.equal(reparsed.verdict, inputs.verdict);
    assert.equal(reparsed.findingsSummary, inputs.findingsSummary);
    assert.equal(reparsed.nextAction, inputs.nextAction);
    assert.equal(reparsed.executionMode, inputs.executionMode);
    assert.equal(reparsed.inlineReason, inputs.inlineReason);

    // Rendering the SAME inputs again is byte-identical (deterministic render).
    const { runChild: runChild2, calls: calls2 } = makeGhMock([
      ...buildGateCoordinationEntries({
        isDraft: true,
        statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
        issueComments: [{ id: 103, body: postedBody, html_url: "https://github.com/owner/repo/pull/17#issuecomment-103", updated_at: "2026-08-03T00:00:00Z" }],
      }),
    ], { repeatLastOnOverflow: true });
    const second = await upsertCheckpointVerdict(inputs, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild: runChild2, repoRoot: fanoutDisabledRepoRoot });
    assert.equal(second.action, "noop");
    assert.equal(second.commentId, 103);
    // Same-head noop means no create/update comment call fires.
    assert.ok(!calls2.some((c) => c.args.includes("repos/owner/repo/pulls/17/reviews")));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("upsert-checkpoint-verdict a second same-head call is a noop for an inline reason with HTML comment delimiters (#2722)", async () => {
  for (const inlineReason of ["x --> y", "a --!> b", "c <!-- d"]) {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-upsert-gate-review-idempotent-"));
  const headSha = "abc1234000000000000000000000000000000000";
  const inputs = {
    repo: "owner/repo",
    pr: 17,
    gate: "draft_gate",
    headSha,
    verdict: "clean",
    findingsSeverityCounts: { "must-fix": 0, "worth-fixing-now": 0, "nice-to-have": 0 },
    findingsSummary: "no issues found",
    nextAction: "mark ready for review",
    executionMode: "inline_single_agent",
    inlineReason,
  };

  try {
    // First call: no prior comment, so it renders + posts fresh.
    const { runChild: runChild1, calls: calls1 } = makeGhMock([
      ...buildGateCoordinationEntries({ isDraft: true, statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }] }),
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        stdout: '{"id":103,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-103"}\n',
      },
    ], { repeatLastOnOverflow: true });
    const created = await upsertCheckpointVerdict(inputs, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild: runChild1, repoRoot: fanoutDisabledRepoRoot });
    assert.equal(created.action, "created");

    const postCall = calls1.find((c) => c.args.includes("repos/owner/repo/pulls/17/reviews"));
    const postedBody = JSON.parse(postCall.stdinText).body;

    // Re-parsing the posted body recovers exactly the fields that were rendered
    // in — this is what the same-head noop compare (~1517) relies on.
    const reparsed = parseGateReviewCommentBody(postedBody);
    assert.ok(reparsed !== null);
    assert.equal(reparsed.verdict, inputs.verdict);
    assert.equal(reparsed.findingsSummary, inputs.findingsSummary);
    assert.equal(reparsed.nextAction, inputs.nextAction);
    assert.equal(reparsed.executionMode, inputs.executionMode);

    // The hidden block keeps the delimiter-bearing reason escaped: the only raw
    // `-->` inside it is its closing line, so no text leaks into the visible body.
    const hiddenStart = postedBody.lastIndexOf("<!--\n", postedBody.indexOf("Execution mode"));
    assert.ok(hiddenStart >= 0);
    const hiddenClose = postedBody.indexOf("\n-->", hiddenStart);
    assert.ok(hiddenClose > hiddenStart);
    const hiddenInner = postedBody.slice(hiddenStart + "<!--".length, hiddenClose);
    assert.ok(hiddenInner.includes(inlineReason.replaceAll("-->", "--&gt;").replaceAll("--!>", "--!&gt;").replaceAll("<!--", "&lt;!--")));
    assert.ok(!hiddenInner.includes("-->") && !hiddenInner.includes("--!>") && !hiddenInner.includes("<!--"));

    // Rendering the SAME inputs again is byte-identical (deterministic render).
    const { runChild: runChild2, calls: calls2 } = makeGhMock([
      ...buildGateCoordinationEntries({
        isDraft: true,
        statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
        issueComments: [{ id: 103, body: postedBody, html_url: "https://github.com/owner/repo/pull/17#issuecomment-103", updated_at: "2026-08-03T00:00:00Z" }],
      }),
    ], { repeatLastOnOverflow: true });
    const second = await upsertCheckpointVerdict(inputs, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild: runChild2, repoRoot: fanoutDisabledRepoRoot });
    assert.equal(second.action, "noop");
    assert.equal(second.commentId, 103);
    // Same-head noop means no create/update comment call fires.
    assert.ok(!calls2.some((c) => c.args.includes("repos/owner/repo/pulls/17/reviews")));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}
});

// AC1 (issue 2008 / ADR-0061): optional --spec-authority stamps the RETURNED
// result on the created/noop paths; absent it is a pure no-op.
test("upsert-checkpoint-verdict: --spec-authority stamps the returned created/noop result; absent is a no-op", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-upsert-gate-review-spec-authority-"));
  const headSha = "abc1234000000000000000000000000000000000";
  const identity = {
    specDigest: `sha256:${"a".repeat(64)}`,
    headSha: "b".repeat(40),
    contentDigest: `sha256:${"c".repeat(64)}`,
    checkedCriteria: ["ac:1", "ac:0"],
  };
  const identityPath = path.join(tempDir, "spec-authority.json");
  await writeFile(identityPath, JSON.stringify(identity));
  const inputs = {
    repo: "owner/repo",
    pr: 17,
    gate: "draft_gate",
    headSha,
    verdict: "clean",
    findingsSeverityCounts: { "must-fix": 0, "worth-fixing-now": 0, "nice-to-have": 0 },
    findingsSummary: "no issues found",
    nextAction: "mark ready for review",
    executionMode: "inline_single_agent",
    inlineReason: "single-agent inline review (test)",
  };

  try {
    const { runChild: runChild1, calls: calls1 } = makeGhMock([
      ...buildGateCoordinationEntries({ isDraft: true, statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }] }),
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        stdout: '{"id":103,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-103"}\n',
      },
    ], { repeatLastOnOverflow: true });
    const created = await upsertCheckpointVerdict(
      { ...inputs, specAuthority: identityPath },
      { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild: runChild1, repoRoot: fanoutDisabledRepoRoot },
    );
    assert.equal(created.action, "created");
    assert.deepEqual(created.specAuthority, { ...identity, checkedCriteria: ["ac:0", "ac:1"] });
    const postedBody = JSON.parse(calls1.find((c) => c.args.includes("repos/owner/repo/pulls/17/reviews")).stdinText).body;

    // Absent --spec-authority: no specAuthority field at all (pure no-op).
    const { runChild: runChild2 } = makeGhMock([
      ...buildGateCoordinationEntries({ isDraft: true, statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }] }),
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        stdout: '{"id":104,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-104"}\n',
      },
    ], { repeatLastOnOverflow: true });
    const createdNoStamp = await upsertCheckpointVerdict(
      inputs,
      { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild: runChild2, repoRoot: fanoutDisabledRepoRoot },
    );
    assert.equal("specAuthority" in createdNoStamp, false);

    // Same-head noop: the stamp still carries through.
    const { runChild: runChild3 } = makeGhMock([
      ...buildGateCoordinationEntries({
        isDraft: true,
        statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
        issueComments: [{ id: 103, body: postedBody, html_url: "https://github.com/owner/repo/pull/17#issuecomment-103", updated_at: "2026-08-03T00:00:00Z" }],
      }),
    ], { repeatLastOnOverflow: true });
    const noop = await upsertCheckpointVerdict(
      { ...inputs, specAuthority: identityPath },
      { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild: runChild3, repoRoot: fanoutDisabledRepoRoot },
    );
    assert.equal(noop.action, "noop");
    assert.deepEqual(noop.specAuthority, { ...identity, checkedCriteria: ["ac:0", "ac:1"] });
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// F2 (issue 2008 draft-gate review): --spec-authority must resolve against
// `repoRoot` (default process.cwd()) — the same root this function already
// anchors its config load to — so a relative path behaves the same
// regardless of the process's actual cwd.
test("upsert-checkpoint-verdict: a relative --spec-authority path resolves against repoRoot", async () => {
  const identity = {
    specDigest: `sha256:${"d".repeat(64)}`,
    headSha: "e".repeat(40),
    contentDigest: `sha256:${"f".repeat(64)}`,
    checkedCriteria: ["ac:0"],
  };
  await mkdir(path.join(fanoutDisabledRepoRoot, "meta"), { recursive: true });
  await writeFile(path.join(fanoutDisabledRepoRoot, "meta", "spec-authority-relative.json"), JSON.stringify(identity));
  const headSha = "abc1234000000000000000000000000000000001";
  const inputs = {
    repo: "owner/repo",
    pr: 17,
    gate: "draft_gate",
    headSha,
    verdict: "clean",
    findingsSeverityCounts: { "must-fix": 0, "worth-fixing-now": 0, "nice-to-have": 0 },
    findingsSummary: "no issues found",
    nextAction: "mark ready for review",
    executionMode: "inline_single_agent",
    inlineReason: "single-agent inline review (test)",
    specAuthority: "meta/spec-authority-relative.json",
  };
  const { runChild } = makeGhMock([
    ...buildGateCoordinationEntries({ headSha, isDraft: true, statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }] }),
    {
      assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
      stdout: '{"id":105,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-105"}\n',
    },
  ], { repeatLastOnOverflow: true });
  const created = await upsertCheckpointVerdict(
    inputs,
    { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: fanoutDisabledRepoRoot },
  );
  assert.deepEqual(created.specAuthority, identity);
});

test("upsert-checkpoint-verdict updates (not noop) when only the inline reason changed on the same head", async () => {
  await withTempDir(async (tempDir) => {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: JSON.stringify({ number: 17, state: "OPEN", isDraft: true, headRefOid: "abc1234000000000000000000000000000000000", body: DEFAULT_TEST_PR_BODY, closingIssuesReferences: [], reviews: [], statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS", name: "ci" }] }) + "\n",
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["api", "graphql", "pr=17"],
        stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: '{"headRefOid":"abc1234000000000000000000000000000000000"}\n',
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"],
        stdout: `${JSON.stringify([
          {
            id: 101,
            // Same verdict/summary/nextAction, but a DIFFERENT inline reason than
            // the incoming request. FIX A: this must force an update, not a noop.
            body: [
            "### Gate review: `draft_gate`",
            "",
            "**Reviewed head SHA:** `abc1234000000000000000000000000000000000`",
            "**Verdict:** clean",
            "**Execution mode:** inline_single_agent — stale prior reason",
            "",
            "**Findings summary:** no issues found",
            "",
            "**Next action:** mark ready for review",
            ].join("\n"),
            html_url: "https://github.com/owner/repo/pull/17#issuecomment-101",
            updated_at: "2026-05-30T17:00:00Z",
          },
        ])}\n`,
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"],
        stdout: "[]\n",
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "files"],
        stdout: '{"files":[{"path":"src/index.ts"}]}\n',
      },
      {
        assertArgs: ["api", "-X", "PATCH", "repos/owner/repo/issues/comments/101", "-f"],
        assertArgContains: ["body=### Gate review: `draft_gate`", "**Execution mode:** inline_single_agent — single-agent inline review (test)"],
        stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/17#issuecomment-101"}\n',
      },
    ]);

    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "17",
      "--gate", "draft_gate",
      "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean",
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--findings-summary", "no issues found",
      "--next-action", "mark ready for review",
    ], { env });

    assert.equal(result.code, 0);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.action, "updated");
    assert.equal(parsed.executionMode, "inline_single_agent");
    assert.equal(parsed.inlineReason, "single-agent inline review (test)");
  }, { prefix: "dev-loops-upsert-gate-review-inline-reason-change-" });
});

test("upsert-checkpoint-verdict noop still warns when a stale comment exists on a different head", async () => {
  await withTempDir(async (tempDir) => {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: JSON.stringify({ number: 17, state: "OPEN", isDraft: true, headRefOid: "abc1234000000000000000000000000000000000", body: DEFAULT_TEST_PR_BODY, closingIssuesReferences: [], reviews: [], statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS", name: "ci" }] }) + "\n",
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["api", "graphql", "pr=17"],
        stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: '{"headRefOid":"abc1234000000000000000000000000000000000"}\n',
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"],
        stdout: `${JSON.stringify([
          {
            id: 101,
            body: [
            "### Gate review: `draft_gate`",
            "",
            "**Reviewed head SHA:** `abc1234000000000000000000000000000000000`",
            "**Verdict:** clean",
            "**Execution mode:** inline_single_agent — single-agent inline review (test)",
            "",
            "**Findings summary:** no issues found",
            "",
            "**Next action:** mark ready for review",
            ].join("\n"),
            html_url: "https://github.com/owner/repo/pull/17#issuecomment-101",
            updated_at: "2026-05-30T17:00:00Z",
          },
          {
            id: 202,
            body: [
            "### Gate review: `draft_gate`",
            "",
            "**Reviewed head SHA:** `def5678000000000000000000000000000000000`",
            "**Verdict:** clean",
            "",
            "**Findings summary:** older review",
            "",
            "**Next action:** mark ready for review",
            ].join("\n"),
            html_url: "https://github.com/owner/repo/pull/17#issuecomment-202",
            updated_at: "2026-05-30T18:00:00Z",
          },
        ])}\n`,
      },
    ]);

    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "17",
      "--gate", "draft_gate",
      "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean",
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--findings-summary", "no issues found",
      "--next-action", "mark ready for review",
    ], { env });

    assert.equal(result.code, 0);
    assert.equal(result.stderr, "WARNING: gate ran inline_single_agent (not via the fan-out/fan-in review sub-loop). Reason: single-agent inline review (test)\n");
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.action, "noop");
    assert.equal(parsed.headSha, "abc1234000000000000000000000000000000000");
    assert.match(parsed.warning, /different head SHA/i);
    assert.match(parsed.warning, /def5678000000000000000000000000000000000/);
    assert.match(parsed.warning, /comment 202/);
  }, { prefix: "dev-loops-upsert-gate-review-noop-warn-" });
});

test("upsert-checkpoint-verdict updates an incomplete same-head marker in place", async () => {
  await withTempDir(async (tempDir) => {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: JSON.stringify({ number: 17, state: "OPEN", isDraft: true, headRefOid: "abc1234000000000000000000000000000000000", body: DEFAULT_TEST_PR_BODY, closingIssuesReferences: [], reviews: [], statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS", name: "ci" }] }) + "\n",
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["api", "graphql", "pr=17"],
        stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: '{"headRefOid":"abc1234000000000000000000000000000000000"}\n',
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"],
        stdout: `${JSON.stringify([
          {
            id: 101,
            body: [
            "### Gate review: `draft_gate`",
            "",
            "**Reviewed head SHA:** `abc1234000000000000000000000000000000000`",
            "**Verdict:** clean",
            "",
            ].join("\n"),
            html_url: "https://github.com/owner/repo/pull/17#issuecomment-101",
            updated_at: "2026-05-30T17:00:00Z",
          },
        ])}\n`,
      },
      {
        assertArgs: ["api", "-X", "PATCH", "repos/owner/repo/issues/comments/101", "-f"],
        assertArgContains: ["body=### Gate review: `draft_gate`", "**Findings summary:** no issues found"],
        stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/17#issuecomment-101"}\n',
      },
    ]);

    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "17",
      "--gate", "draft_gate",
      "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean",
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--findings-summary", "no issues found",
      "--next-action", "mark ready for review",
    ], { env });

    assert.equal(result.code, 0);
    assert.equal(result.stderr, "WARNING: gate ran inline_single_agent (not via the fan-out/fan-in review sub-loop). Reason: single-agent inline review (test)\n");
    assert.deepEqual(JSON.parse(result.stdout), {
      ok: true,
      action: "updated",
      repo: "owner/repo",
      pr: 17,
      gate: "draft_gate",
      headSha: "abc1234000000000000000000000000000000000",
      currentHeadSha: "abc1234000000000000000000000000000000000",
      commentId: 101,
      surface: "issue_comment",
      commentUrl: "https://github.com/owner/repo/pull/17#issuecomment-101",
      executionMode: "inline_single_agent",
      inlineReason: "single-agent inline review (test)",
      blockCleanOnFindingSeverities: ["high"],
    });
  }, { prefix: "dev-loops-upsert-gate-review-update-" });
});

test("upsert-checkpoint-verdict updates the current same-head marker even when another head has a newer marker", async () => {
  await withTempDir(async (tempDir) => {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: JSON.stringify({ number: 17, state: "OPEN", isDraft: true, headRefOid: "abc1234000000000000000000000000000000000", body: DEFAULT_TEST_PR_BODY, closingIssuesReferences: [], reviews: [], statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS", name: "ci" }] }) + "\n",
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["api", "graphql", "pr=17"],
        stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: '{"headRefOid":"abc1234000000000000000000000000000000000"}\n',
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"],
        stdout: `${JSON.stringify([
          {
            id: 101,
            body: [
            "### Gate review: `draft_gate`",
            "",
            "**Reviewed head SHA:** `abc1234000000000000000000000000000000000`",
            "**Verdict:** clean",
            "",
            ].join("\n"),
            html_url: "https://github.com/owner/repo/pull/17#issuecomment-101",
            updated_at: "2026-05-30T17:00:00Z",
          },
          {
            id: 202,
            body: [
            "### Gate review: `draft_gate`",
            "",
            "**Reviewed head SHA:** `def5678000000000000000000000000000000000`",
            "**Verdict:** clean",
            "",
            "**Findings summary:** later head marker",
            "",
            "**Next action:** rerun gate",
            ].join("\n"),
            html_url: "https://github.com/owner/repo/pull/17#issuecomment-202",
            updated_at: "2026-05-30T18:00:00Z",
          },
        ])}\n`,
      },
      {
        assertArgs: ["api", "-X", "PATCH", "repos/owner/repo/issues/comments/101", "-f"],
        assertArgContains: ["**Reviewed head SHA:** `abc1234000000000000000000000000000000000`", "**Findings summary:** fixed the marker for the current head"],
        stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/17#issuecomment-101"}\n',
      },
    ]);

    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "17",
      "--gate", "draft_gate",
      "--head-sha", "ABC1234000000000000000000000000000000000",
      "--verdict", "clean",
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--findings-summary", "fixed the marker for the current head",
      "--next-action", "mark ready for review",
    ], { env });

    assert.equal(result.code, 0);
    assert.equal(result.stderr, "WARNING: gate ran inline_single_agent (not via the fan-out/fan-in review sub-loop). Reason: single-agent inline review (test)\n");
    assert.deepEqual(JSON.parse(result.stdout), {
      ok: true,
      action: "updated",
      repo: "owner/repo",
      pr: 17,
      gate: "draft_gate",
      headSha: "abc1234000000000000000000000000000000000",
      currentHeadSha: "abc1234000000000000000000000000000000000",
      commentId: 101,
      surface: "issue_comment",
      commentUrl: "https://github.com/owner/repo/pull/17#issuecomment-101",
      warning: "A gate comment for \`draft_gate\` already exists on a different head SHA \`def5678000000000000000000000000000000000\` (comment 202). The old comment is stale for the current head.",
      executionMode: "inline_single_agent",
      inlineReason: "single-agent inline review (test)",
      blockCleanOnFindingSeverities: ["high"],
    });
  }, { prefix: "dev-loops-upsert-gate-review-current-head-" });
});

test("upsert-checkpoint-verdict prefers the latest same-head marker when it differs from the older strict summary", async () => {
  await withTempDir(async (tempDir) => {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: JSON.stringify({ number: 17, state: "OPEN", isDraft: true, headRefOid: "abc1234000000000000000000000000000000000", body: DEFAULT_TEST_PR_BODY, closingIssuesReferences: [], reviews: [], statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS", name: "ci" }] }) + "\n",
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["api", "graphql", "pr=17"],
        stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: '{"headRefOid":"abc1234000000000000000000000000000000000"}\n',
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"],
        stdout: `${JSON.stringify([
          {
            id: 101,
            body: [
            "### Gate review: `draft_gate`",
            "",
            "**Reviewed head SHA:** `abc1234000000000000000000000000000000000`",
            "**Verdict:** clean",
            "",
            "**Findings summary:** already complete",
            "",
            "**Next action:** mark ready for review",
            ].join("\n"),
            html_url: "https://github.com/owner/repo/pull/17#issuecomment-101",
            updated_at: "2026-05-30T17:00:00Z",
          },
          {
            id: 202,
            body: [
            "### Gate review: `draft_gate`",
            "",
            "**Reviewed head SHA:** `abc1234000000000000000000000000000000000`",
            "**Verdict:** clean",
            "",
            ].join("\n"),
            html_url: "https://github.com/owner/repo/pull/17#issuecomment-202",
            updated_at: "2026-05-30T18:00:00Z",
          },
        ])}\n`,
      },
      {
        assertArgs: ["api", "-X", "PATCH", "repos/owner/repo/issues/comments/202", "-f"],
        assertArgContains: ["body=### Gate review: `draft_gate`", "**Reviewed head SHA:** `abc1234000000000000000000000000000000000`", "**Findings summary:** corrected the newer malformed marker"],
        stdout: '{"id":202,"html_url":"https://github.com/owner/repo/pull/17#issuecomment-202"}\n',
      },
    ]);

    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "17",
      "--gate", "draft_gate",
      "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean",
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--findings-summary", "corrected the newer malformed marker",
      "--next-action", "mark ready for review",
    ], { env });

    assert.equal(result.code, 0);
    assert.equal(result.stderr, "WARNING: gate ran inline_single_agent (not via the fan-out/fan-in review sub-loop). Reason: single-agent inline review (test)\n");
    assert.deepEqual(JSON.parse(result.stdout), {
      ok: true,
      action: "updated",
      repo: "owner/repo",
      pr: 17,
      gate: "draft_gate",
      headSha: "abc1234000000000000000000000000000000000",
      currentHeadSha: "abc1234000000000000000000000000000000000",
      commentId: 202,
      surface: "issue_comment",
      commentUrl: "https://github.com/owner/repo/pull/17#issuecomment-202",
      executionMode: "inline_single_agent",
      inlineReason: "single-agent inline review (test)",
      blockCleanOnFindingSeverities: ["high"],
    });
  }, { prefix: "dev-loops-upsert-gate-review-latest-marker-" });
});

test("upsert-checkpoint-verdict fails closed on an abbreviated --head-sha (no more current-head expansion; the primary head-sha must be FULL)", async () => {
  const result = await runNode([
    "--repo", "owner/repo",
    "--pr", "17",
    "--gate", "draft_gate",
    "--head-sha", "ABCDEF1",
    "--verdict", "clean",
    "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
    "--findings-summary", "no issues found",
    "--next-action", "mark ready for review",
  ]);

  assert.equal(result.code, 1);
  const payload = JSON.parse(result.stderr);
  assert.equal(payload.ok, false);
  assert.match(payload.error, /FULL head commit SHA|40 or 64 hex/i);
});

test("upsert-checkpoint-verdict fails closed when the requested head SHA is stale", async () => {
  await withTempDir(async (tempDir) => {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: JSON.stringify({ number: 17, state: "OPEN", isDraft: true, headRefOid: "def5678000000000000000000000000000000000", body: DEFAULT_TEST_PR_BODY, closingIssuesReferences: [], reviews: [], statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS", name: "ci" }] }) + "\n",
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["api", "graphql", "pr=17"],
        stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: '{"headRefOid":"def5678000000000000000000000000000000000"}\n',
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"],
        stdout: '[]\n',
      },
    ]);

    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "17",
      "--gate", "draft_gate",
      "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean",
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--findings-summary", "no issues found",
      "--next-action", "mark ready for review",
    ], { env });

    assert.equal(result.code, 1);
    assert.match(result.stderr, /does not match the current PR head SHA/i);
  }, { prefix: "dev-loops-upsert-gate-review-stale-" });
});

test("upsert-checkpoint-verdict warns when a gate comment exists on a different head SHA", async () => {
  await withTempDir(async (tempDir) => {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: JSON.stringify({ number: 17, state: "OPEN", isDraft: true, headRefOid: "def5678000000000000000000000000000000000", body: DEFAULT_TEST_PR_BODY, closingIssuesReferences: [], reviews: [], statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS", name: "ci" }] }) + "\n",
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["api", "graphql", "pr=17"],
        stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: '{"headRefOid":"def5678000000000000000000000000000000000"}\n',
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"],
        stdout: `${JSON.stringify([
          {
            id: 99,
            body: [
            "### Gate review: `draft_gate`",
            "",
            "**Reviewed head SHA:** `abc1234000000000000000000000000000000000`",
            "**Verdict:** clean",
            "",
            "**Findings summary:** previous review",
            "",
            "**Next action:** mark ready for review",
            ].join("\n"),
            html_url: "https://github.com/owner/repo/pull/17#issuecomment-99",
            updated_at: "2026-05-30T17:00:00Z",
          },
        ])}\n`,
      },
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        stdout: '{"id":102,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-102"}\n',
      },
    ]);

    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "17",
      "--gate", "draft_gate",
      "--head-sha", "def5678000000000000000000000000000000000",
      "--verdict", "clean",
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--findings-summary", "no issues found",
      "--next-action", "mark ready for review",
    ], { env });

    assert.equal(result.code, 0);
    assert.equal(result.stderr, "WARNING: gate ran inline_single_agent (not via the fan-out/fan-in review sub-loop). Reason: single-agent inline review (test)\n");
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.action, "created");
    assert.equal(parsed.gate, "draft_gate");
    assert.equal(parsed.headSha, "def5678000000000000000000000000000000000");
    assert.match(parsed.warning, /different head SHA/i);
    assert.match(parsed.warning, /abc1234000000000000000000000000000000000/);
  }, { prefix: "dev-loops-upsert-gate-review-warn-stale-" });
});

test("upsert-checkpoint-verdict treats stale clean draft_gate evidence on a non-draft PR as an idempotent no-op (#891)", async () => {
  await withTempDir(async (tempDir) => {
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "266", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: '{"number":266,"state":"OPEN","isDraft":false,"headRefOid":"def56789abcdef00000000000000000000000000","reviews":[],"statusCheckRollup":[{"__typename":"CheckRun","status":"COMPLETED","conclusion":"SUCCESS"}]}\n',
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/266/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["api", "graphql", "pr=266"],
        stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n',
      },
      {
        assertArgs: ["pr", "view", "266", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: '{"headRefOid":"def56789abcdef00000000000000000000000000"}\n',
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/266/comments?per_page=100"],
        stdout: `${JSON.stringify([[{
          id: 11,
          body: [
            "### Gate review: `draft_gate`",
            "",
            "**Reviewed head SHA:** `c94679e`",
            "**Verdict:** clean",
            "",
            "**Findings summary:** no issues found",
            "",
            "**Next action:** mark ready for review",
          ].join("\n"),
          html_url: "https://github.com/owner/repo/pull/266#issuecomment-11",
          updated_at: "2026-05-31T20:00:00Z",
        }]])}\n`,
      },
    ]);

    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "266",
      "--gate", "draft_gate",
      "--head-sha", "def56789abcdef00000000000000000000000000",
      "--verdict", "clean",
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--findings-summary", "no issues found",
      "--next-action", "mark ready for review",
    ], { env });

    // The PR already carries clean draft_gate evidence (on an earlier head). The
    // draft gate is a one-time boundary and the pre-merge check accepts any-head
    // clean draft evidence, so re-posting is an idempotent no-op rather than a
    // hard failure. (#891)
    assert.equal(result.code, 0);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.action, "noop");
    assert.equal(payload.draftGateAlreadySatisfied, true);
  }, { prefix: "dev-loops-upsert-gate-review-draft-forbidden-" });
});

test("upsert-checkpoint-verdict rejects clean verdict when unresolved blocking-severity findings remain", async () => {
  await withTempDir(async (tempDir) => {
    const env = await writeGhStub(tempDir, buildGateCoordinationEntries({
      isDraft: true,
      statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
    }));

    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "17",
      "--gate", "draft_gate",
      "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean",
      "--findings-summary", "reviewed: 2 must-fix, 1 worth-fixing-now",
      "--next-action", "mark ready for review",
      "--findings-severity-counts", '{"must-fix":2,"worth-fixing-now":1,"nice-to-have":0}',
    ], { env });

    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    const payload = JSON.parse(result.stderr);
    assert.equal(payload.ok, false);
    assert.match(payload.error, /Cannot set verdict "clean"/);
    // draft_gate blocks on high only (medium is recorded but
    // non-blocking here); assert the exact bracketed list so this fails if
    // medium ever becomes blocking again for draft_gate.
    assert.match(payload.error, /blocking severities \[high\]\./);
  }, { prefix: "dev-loops-upsert-gate-review-blocking-" });
});

test("upsert-checkpoint-verdict's blocking-severity error reports only the canonical spelling even when the gate config uses a legacy one", async () => {
  await withTempDir(async (tempDir) => {
    // gates.draft.blockCleanOnFindingSeverities is written in the legacy
    // "must-fix" spelling. resolveGateConfig normalizes it to "high" at the
    // resolve boundary, so the verdict poster must only ever see and report
    // the canonical spelling, never the legacy one.
    await writeFile(path.join(tempDir, ".devloops"), [
      "version: 1",
      "gates:",
      "  requireFanoutEvidence: false",
      "  draft:",
      "    blockCleanOnFindingSeverities:",
      "      - must-fix",
      "",
    ].join("\n"), "utf8");
    const env = await writeGhStub(tempDir, buildGateCoordinationEntries({
      isDraft: true,
      statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
    }));

    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "17",
      "--gate", "draft_gate",
      "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean",
      "--findings-summary", "reviewed: 1 high",
      "--next-action", "mark ready for review",
      "--findings-severity-counts", '{"high":1}',
    ], { env, cwd: tempDir });

    assert.equal(result.code, 1);
    const payload = JSON.parse(result.stderr);
    assert.equal(payload.ok, false);
    assert.match(payload.error, /blocking severities \[high\]\./);
    assert.doesNotMatch(payload.error, /must-fix/);
  }, { prefix: "dev-loops-upsert-gate-review-legacy-blocking-" });
});

test("upsert-checkpoint-verdict allows clean verdict when no blocking-severity findings remain", async () => {
  await withTempDir(async (tempDir) => {
    const env = await writeGhStub(tempDir, [
      ...buildGateCoordinationEntries({
        isDraft: true,
        statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
      }),
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        assertStdinIncludes: ["### Gate review: `draft_gate`", "**Verdict:** clean"],
        stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-101"}\n',
      },
    ]);

    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "17",
      "--gate", "draft_gate",
      "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean",
      "--findings-summary", "0 must-fix; 1 worth-fixing-now recorded (non-blocking), 1 defer",
      "--next-action", "mark ready for review",
      // draft_gate blocks on must-fix only: a non-zero worth-fixing-now count
      // (like the non-zero defer count) must not block a clean verdict.
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":1,"nice-to-have":1}',
    ], { env });

    assert.equal(result.code, 0);
    assert.equal(result.stderr, "WARNING: gate ran inline_single_agent (not via the fan-out/fan-in review sub-loop). Reason: single-agent inline review (test)\n");
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.action, "created");
  }, { prefix: "dev-loops-upsert-gate-review-clean-ok-" });
});



// The clean-verdict guard trusts --findings-severity-counts alone, so a
// hand-typed all-zero counts object — the exact placeholder the docs warn
// against — must not unblock a clean verdict when --findings-json's own
// per-angle findings carry a blocking severity. Cross-checked directly
// against the parsed findings, independent of what --findings-severity-counts
// claims.
test("upsert-checkpoint-verdict rejects a clean verdict whose --findings-json carries must-fix findings even when --findings-severity-counts is all-zero", async () => {
  await withTempDir(async (tempDir) => {
    const findingsPath = path.join(tempDir, "findings.json");
    await writeFile(
      findingsPath,
      JSON.stringify([
        { angle: "correctness", verdict: "findings_present", findings: [{ severity: "must-fix", summary: "off-by-one" }] },
        { angle: "pr-description", verdict: "clean", findings: [] },
      ]),
      "utf8",
    );
    const env = await writeGhStub(tempDir, buildGateCoordinationEntries({
      isDraft: true,
      statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
    }));

    const result = await runNode([
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean", "--findings-json", findingsPath,
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--next-action", "mark ready for review", "--execution-mode", "fanout_fanin",
    ], { env });

    assert.equal(result.code, 1);
    const payload = JSON.parse(result.stderr);
    assert.equal(payload.ok, false);
    assert.match(payload.error, /Cannot set verdict "clean"/);
    assert.match(payload.error, /findings-json.*own per-angle findings show unresolved findings/);
    assert.match(payload.error, /high/);
    // Parseable-only refusal: the UNPARSEABLE sentence must be absent, pinning
    // that the shared scan reports unparseableBlocking only for genuinely
    // unparseable entries.
    assert.doesNotMatch(payload.error, /UNPARSEABLE/i);
  }, { prefix: "dev-loops-upsert-clean-findings-json-mismatch-" });
});

test("upsert-checkpoint-verdict allows a clean verdict whose --findings-json is genuinely all-clean, matching an all-zero --findings-severity-counts", async () => {
  await withTempDir(async (tempDir) => {
    const findingsPath = path.join(tempDir, "findings.json");
    await writeFile(
      findingsPath,
      JSON.stringify([
        { angle: "correctness", verdict: "clean", findings: [] },
        { angle: "pr-description", verdict: "clean", findings: [] },
        { angle: "holistic", verdict: "clean", findings: [] },
        { angle: "kiss", verdict: "clean", findings: [] },
        { angle: "yagni", verdict: "clean", findings: [] },
      ]),
      "utf8",
    );
    const env = await writeGhStub(tempDir, [
      ...buildGateCoordinationEntries({
        isDraft: true,
        statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
      }),
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        assertStdinIncludes: ["**Verdict:** clean"],
        stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-101"}\n',
      },
    ]);

    const result = await runNode([
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean", "--findings-json", findingsPath,
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--next-action", "mark ready for review", "--execution-mode", "fanout_fanin",
    ], { env });

    assert.equal(result.code, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.ok, true);
  }, { prefix: "dev-loops-upsert-clean-findings-json-match-" });
});

test("upsert-checkpoint-verdict allows a clean verdict whose --findings-json carries only an evidence-only act finding", async () => {
  await withTempDir(async (tempDir) => {
    const findingsPath = path.join(tempDir, "findings.json");
    await writeFile(
      findingsPath,
      JSON.stringify([
        { angle: "correctness", verdict: "clean", findings: [] },
        { angle: "pr-description", verdict: "clean", findings: [] },
        { angle: "holistic", verdict: "clean", findings: [{ severity: "nice-to-have", summary: "evidence only note", judgeDisposition: "act", remedyKind: "evidence_only" }] },
        { angle: "kiss", verdict: "clean", findings: [] },
        { angle: "yagni", verdict: "clean", findings: [] },
      ]),
      "utf8",
    );
    const env = await writeGhStub(tempDir, [
      ...buildGateCoordinationEntries({
        isDraft: true,
        statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
      }),
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        assertStdinIncludes: ["**Verdict:** clean"],
        stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-101"}\n',
      },
    ]);

    const result = await runNode([
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean", "--findings-json", findingsPath,
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":1}',
      "--next-action", "mark ready for review", "--execution-mode", "fanout_fanin",
    ], { env });

    assert.equal(result.code, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).ok, true);
  }, { prefix: "dev-loops-upsert-clean-findings-json-evidence-only-" });
});

// The clean-verdict cross-check's actual boundary is the blockCleanOnFindingSeverities
// filter, not "any findings at all" — a clean verdict whose --findings-json carries
// only NON-blocking (defer) findings is a sanctioned combination and must still be
// allowed. This pins the mid-range case between "must-fix present (reject)" and
// "zero findings (allow)" above.
test("upsert-checkpoint-verdict allows a clean verdict whose --findings-json carries only non-blocking (defer) findings", async () => {
  await withTempDir(async (tempDir) => {
    const findingsPath = path.join(tempDir, "findings.json");
    await writeFile(
      findingsPath,
      JSON.stringify([
        { angle: "correctness", verdict: "findings_present", findings: [{ severity: "nice-to-have", summary: "nice-to-have cleanup" }] },
        { angle: "pr-description", verdict: "clean", findings: [] },
        { angle: "holistic", verdict: "clean", findings: [] },
        { angle: "kiss", verdict: "clean", findings: [] },
        { angle: "yagni", verdict: "clean", findings: [] },
      ]),
      "utf8",
    );
    const env = await writeGhStub(tempDir, [
      ...buildGateCoordinationEntries({
        isDraft: true,
        statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
      }),
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        assertStdinIncludes: ["**Verdict:** clean"],
        stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-101"}\n',
      },
    ]);

    const result = await runNode([
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean", "--findings-json", findingsPath,
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":1}',
      "--next-action", "mark ready for review", "--execution-mode", "fanout_fanin",
    ], { env });

    assert.equal(result.code, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.ok, true);
  }, { prefix: "dev-loops-upsert-clean-findings-json-defer-only-" });
});

// The cross-check's "unresolved" boundary is disposition, not bare severity:
// the sub-loop contract's clean criterion is "no findings with a blocking
// severity REMAIN", and "operator_acknowledged"/"disputed" are the sanctioned
// vocabulary (write-gate-findings-log.mjs's VALID_DISPOSITIONS) for a
// blocking-severity finding the fix cycle/operator has already closed out
// without changing its severity. A clean verdict whose only blocking-severity
// --findings-json entry carries that disposition must still be postable.
test("upsert-checkpoint-verdict allows a clean verdict whose only blocking-severity --findings-json finding is operator_acknowledged", async () => {
  await withTempDir(async (tempDir) => {
    const findingsPath = path.join(tempDir, "findings.json");
    await writeFile(
      findingsPath,
      JSON.stringify([
        {
          angle: "correctness",
          verdict: "findings_present",
          findings: [{ severity: "must-fix", summary: "known limitation", disposition: "operator_acknowledged" }],
        },
        { angle: "pr-description", verdict: "clean", findings: [] },
        { angle: "holistic", verdict: "clean", findings: [] },
        { angle: "kiss", verdict: "clean", findings: [] },
        { angle: "yagni", verdict: "clean", findings: [] },
      ]),
      "utf8",
    );
    const env = await writeGhStub(tempDir, [
      ...buildGateCoordinationEntries({
        isDraft: true,
        statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
      }),
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        assertStdinIncludes: ["**Verdict:** clean"],
        stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-101"}\n',
      },
    ]);

    const result = await runNode([
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean", "--findings-json", findingsPath,
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--next-action", "mark ready for review", "--execution-mode", "fanout_fanin",
    ], { env });

    assert.equal(result.code, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.ok, true);
  }, { prefix: "dev-loops-upsert-clean-findings-json-ack-" });
});

// The resolved-disposition set is closed: "deferred" (the value
// consolidateFanin derives for a finding outside ITS OWN blocking-severity
// set, independent of the posting gate's blockCleanOnFindingSeverities) is
// NOT a resolution, and neither is an unrecognized/typo'd string. Either
// must still count as an unresolved blocking finding, or a --gate-less
// fan-in run (or a hand-typed --findings-json) could silently defeat the
// cross-check the same way an all-zero --findings-severity-counts did.
test("upsert-checkpoint-verdict rejects a clean verdict whose only blocking-severity --findings-json finding carries disposition deferred", async () => {
  await withTempDir(async (tempDir) => {
    const findingsPath = path.join(tempDir, "findings.json");
    await writeFile(
      findingsPath,
      JSON.stringify([
        {
          angle: "correctness",
          verdict: "findings_present",
          findings: [{ severity: "must-fix", summary: "off-by-one", disposition: "deferred" }],
        },
        { angle: "pr-description", verdict: "clean", findings: [] },
      ]),
      "utf8",
    );
    const env = await writeGhStub(tempDir, buildGateCoordinationEntries({
      isDraft: true,
      statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
    }));

    const result = await runNode([
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean", "--findings-json", findingsPath,
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--next-action", "mark ready for review", "--execution-mode", "fanout_fanin",
    ], { env });

    assert.equal(result.code, 1);
    const payload = JSON.parse(result.stderr);
    assert.equal(payload.ok, false);
    assert.match(payload.error, /own per-angle findings show unresolved findings/);
    assert.match(payload.error, /high/);
  }, { prefix: "dev-loops-upsert-clean-findings-json-deferred-" });
});

test("upsert-checkpoint-verdict rejects a clean verdict whose only blocking-severity --findings-json finding carries an unrecognized disposition", async () => {
  await withTempDir(async (tempDir) => {
    const findingsPath = path.join(tempDir, "findings.json");
    await writeFile(
      findingsPath,
      JSON.stringify([
        {
          angle: "correctness",
          verdict: "findings_present",
          findings: [{ severity: "must-fix", summary: "off-by-one", disposition: "wontfix" }],
        },
        { angle: "pr-description", verdict: "clean", findings: [] },
      ]),
      "utf8",
    );
    const env = await writeGhStub(tempDir, buildGateCoordinationEntries({
      isDraft: true,
      statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
    }));

    const result = await runNode([
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean", "--findings-json", findingsPath,
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--next-action", "mark ready for review", "--execution-mode", "fanout_fanin",
    ], { env });

    assert.equal(result.code, 1);
    const payload = JSON.parse(result.stderr);
    assert.equal(payload.ok, false);
    assert.match(payload.error, /own per-angle findings show unresolved findings/);
    assert.match(payload.error, /high/);
  }, { prefix: "dev-loops-upsert-clean-findings-json-unknown-disp-" });
});

// ---------------------------------------------------------------------------
// #1526 (variant 3): normalizeStructuredFinding returns null for a finding it
// cannot interpret (no usable summary, or not an object). The clean-verdict
// cross-check tallies the NORMALIZED findings, so a dropped finding was
// invisible to the guard — a blocking severity could pass silently by being
// unparseable rather than by being absent. The fix tracks such findings as
// UNPARSEABLE on the per-angle section and tallies them on their severity
// alone (no disposition to resolve against), so a blocking severity fails the
// clean verdict and a non-blocking one is reported explicitly as unparseable
// rather than dropped. These tests fail if the guard reverts to dropping.
// ---------------------------------------------------------------------------

test("normalizeStructuredFindings tracks an unparseable finding (no summary) on the section instead of dropping it (#1526)", () => {
  const angles = normalizeStructuredFindings([
    { angle: "correctness", verdict: "findings_present", findings: [{ severity: "must-fix", summary: "real finding" }, { severity: "must-fix" }] },
    { angle: "pr-description", verdict: "clean", findings: [] },
  ]);
  // The parseable finding is still rendered; the summary-less one is NOT dropped.
  assert.equal(angles[0].findings.length, 1);
  assert.equal(angles[0].findings[0].summary, "real finding");
  assert.ok(Array.isArray(angles[0].unparseable));
  assert.equal(angles[0].unparseable.length, 1);
  // The severity is read off the raw finding so the tally can decide blocking.
  assert.equal(angles[0].unparseable[0].severity, "high"); // "must-fix" normalizes to "high"
  // A flat section (no nested findings path) still carries the uniform shape.
  assert.ok(Array.isArray(angles[1].unparseable));
  assert.equal(angles[1].unparseable.length, 0);
});

test("normalizeStructuredFindings tracks a non-object finding entry as unparseable instead of dropping it (#1526)", () => {
  const angles = normalizeStructuredFindings([
    { angle: "correctness", verdict: "findings_present", findings: ["bogus", null, { severity: "nice-to-have" }] },
  ]);
  assert.equal(angles[0].findings.length, 0);
  assert.equal(angles[0].unparseable.length, 3);
  // A non-object and null carry no readable severity; an object without summary
  // still exposes its severity.
  assert.equal(angles[0].unparseable[0].severity, "");
  assert.equal(angles[0].unparseable[1].severity, "");
  assert.equal(angles[0].unparseable[2].severity, "low"); // "nice-to-have" -> "low"
});

test("normalizeStructuredFindings preserves unparseable entries through render's re-normalization (#1526)", () => {
  // renderGateReviewCommentBody re-normalizes an already-normalized section;
  // the unparseable list must survive that pass or the rendered body re-drops it.
  const angles = normalizeStructuredFindings([
    { angle: "correctness", verdict: "findings_present", findings: [{ severity: "must-fix" }] },
  ]);
  const body = renderGateReviewCommentBody({
    gate: "draft_gate",
    headSha: "abc1234000000000000000000000000000000000",
    verdict: "findings_present",
    findingsSummary: "ignored",
    nextAction: "fix",
    executionMode: "fanout_fanin",
    structuredFindings: angles,
  });
  assert.match(body, /finding could not be interpreted/);
  assert.match(body, /severity: `high`/);
});

test("normalizeStructuredFindings coerces a non-string severity on a preserved unparseable entry to the canonical vocabulary (#1526)", () => {
  // A hand-crafted/producer-drift section may carry a non-string severity on
  // raw.unparseable; re-normalization must coerce it (never copy verbatim, which
  // normalizeSeverity would skip and the renderer would emit as `[object Object]`).
  const angles = normalizeStructuredFindings([
    {
      angle: "correctness",
      verdict: "findings_present",
      findings: [],
      unparseable: [{ severity: 5 }, { severity: { x: 1 } }, { severity: "must-fix" }],
    },
  ]);
  assert.equal(angles[0].unparseable.length, 3);
  // Non-string severities coerce to "" (no readable severity); a string normalizes.
  assert.equal(angles[0].unparseable[0].severity, "");
  assert.equal(angles[0].unparseable[1].severity, "");
  assert.equal(angles[0].unparseable[2].severity, "high");
  // The renderer never emits `[object Object]` for the coerced entries.
  const body = renderGateReviewCommentBody({
    gate: "draft_gate",
    headSha: "abc1234000000000000000000000000000000000",
    verdict: "findings_present",
    findingsSummary: "ignored",
    nextAction: "fix",
    executionMode: "fanout_fanin",
    structuredFindings: angles,
  });
  assert.ok(!body.includes("[object Object]"));
});

test("renderGateReviewCommentBody reports an unparseable finding explicitly in the per-angle breakdown (#1526)", () => {
  const angles = normalizeStructuredFindings([
    { angle: "correctness", verdict: "findings_present", findings: [{ severity: "nice-to-have", summary: "ok" }, { severity: "nice-to-have" }] },
  ]);
  const body = renderGateReviewCommentBody({
    gate: "draft_gate",
    headSha: "abc1234000000000000000000000000000000000",
    verdict: "findings_present",
    findingsSummary: "ignored",
    nextAction: "fix",
    executionMode: "fanout_fanin",
    structuredFindings: angles,
  });
  // The unparseable entry is distinguishable from a non-blocking parseable finding.
  assert.match(body, /finding could not be interpreted/);
  assert.match(body, /severity: `low`/);
  // The digest counts the unparseable finding so it is not undercounted.
  assert.match(body, /1 angle reviewed; 2 findings/);
});

test("renderGateReviewCommentBody's ledger-path body-only list renders a real finding while the digest still counts an unparseable structuredFindings entry (#1526, #1942)", () => {
  // A round that carries its own finding surface (`nonLocatableFindings` is an
  // array) renders the body-only bulleted list from the LEDGER's own flat
  // findings (#1942 pivot) — never a table. `structuredFindings` (this
  // round's --findings-json angle/verdict summary) still drives the
  // `**Findings summary:**` digest count independently, so an unparseable
  // entry it carries is never silently dropped from that count even though
  // the ledger path does not render it as its own bullet (unparseable
  // structured entries have no ledger-flat-finding analogue: readGateFindingsLedger
  // requires every ledger finding to already carry a valid summary/severity).
  const angles = normalizeStructuredFindings([
    { angle: "correctness", verdict: "findings_present", findings: [{ severity: "nice-to-have", summary: "ok" }, { severity: "nice-to-have" }] },
  ]);
  const body = renderGateReviewCommentBody({
    gate: "draft_gate",
    headSha: "abc1234000000000000000000000000000000000",
    verdict: "findings_present",
    findingsSummary: "ignored",
    nextAction: "fix",
    executionMode: "fanout_fanin",
    structuredFindings: angles,
    nonLocatableFindings: [{ severity: "low", angle: "correctness", summary: "ok" }],
  });
  // 1 parseable + 1 unparseable = 2 findings counted in the digest line.
  assert.match(body, /1 angle reviewed; 2 findings/);
  // The ledger's own real finding renders in full as a body-only bullet.
  assert.match(body, /^- 🟡 low — ok _\(correctness\)_$/m);
});

test("renderGateReviewCommentBody URL-encodes an untrusted body-only finding file path so it cannot forge a link/image on the verdict body (#1942 renderer-security)", () => {
  const body = renderGateReviewCommentBody({
    gate: "draft_gate",
    headSha: "abc1234000000000000000000000000000000000",
    repo: "owner/repo",
    verdict: "findings_present",
    findingsSummary: "ignored",
    nextAction: "fix",
    executionMode: "fanout_fanin",
    structuredFindings: normalizeStructuredFindings([{ angle: "correctness", verdict: "findings_present", findings: [{ severity: "high", summary: "x" }] }]),
    nonLocatableFindings: [{ severity: "high", angle: "correctness", summary: "boom", file: "a)b.js", line: 3 }],
  });
  // The `)` in the path must be percent-encoded in the URL destination so it
  // cannot close the markdown `(...)` early and let a following `[x](url)`
  // forge a live link/image.
  assert.match(body, /\/blob\/abc1234000000000000000000000000000000000\/a%29b\.js#L3\)/);
  assert.doesNotMatch(body, /\/a\)b\.js#L3/, "raw unencoded path must never reach the URL destination");
});

test("renderGateReviewCommentBody merges one file-level defect from three angles into one body-only bullet with three markers", () => {
  const defect = { severity: "medium", summary: "Config loader ignores the env override", files: ["src/config.mjs"] };
  const body = renderGateReviewCommentBody({
    gate: "draft_gate",
    headSha: "abc1234000000000000000000000000000000000",
    verdict: "findings_present",
    findingsSummary: "ignored",
    nextAction: "fix",
    executionMode: "fanout_fanin",
    round: 1,
    nonLocatableFindings: [
      { ...defect, angle: "correctness" },
      { ...defect, angle: "security", summary: "config loader ignores the env-override." },
      { ...defect, angle: "holistic" },
    ],
  });
  const bullets = body.split("\n").filter((line) => line.startsWith("- "));
  assert.deepEqual(bullets, ["- 🟠 medium — Config loader ignores the env override _`src/config.mjs`_ _(correctness, security, holistic)_"]);
  assert.equal(body.split("<!-- dev-loops:finding").length - 1, 3);
});

test("renderGateReviewCommentBody joins each distinct summary of a defectKey-merged body-only bullet with a semicolon", () => {
  const defect = { severity: "medium", files: ["src/config.mjs"], defectKey: "AC-3" };
  const body = renderGateReviewCommentBody({
    gate: "draft_gate",
    headSha: "abc1234000000000000000000000000000000000",
    verdict: "findings_present",
    findingsSummary: "ignored",
    nextAction: "fix",
    executionMode: "fanout_fanin",
    round: 1,
    nonLocatableFindings: [
      { ...defect, angle: "correctness", summary: "Env override is ignored" },
      { ...defect, angle: "security", summary: "Override path is never read" },
    ],
  });
  const bullets = body.split("\n").filter((line) => line.startsWith("- "));
  assert.equal(bullets.length, 1);
  assert.match(bullets[0], /Env override is ignored; Override path is never read .*_\(correctness, security\)_$/);
  assert.ok(!body.includes("AC-3"), "the defectKey is never rendered");
});

test("renderStructuredFindings renders no double-space and no dangling em-dash when a finding has no severity (#1964 copilot)", () => {
  // A finding with a missing/empty severity has no emoji and no severity word;
  // the bullet must be `- <summary>` with a single space, never `-  <summary>`
  // (double space) or a leading ` — `.
  const body = renderStructuredFindings([
    { angle: "correctness", verdict: "findings_present", findings: [{ severity: "", summary: "no-severity finding" }], unparseable: [] },
  ]);
  assert.match(body, /^- no-severity finding _\(correctness\)_$/m);
  assert.doesNotMatch(body, /^- {2}/m, "no double space after the bullet");
  // An unknown (non-legend) severity keeps its word but has no emoji, still one space.
  const unknown = renderStructuredFindings([
    { angle: "correctness", verdict: "findings_present", findings: [{ severity: "spicy", summary: "odd" }], unparseable: [] },
  ]);
  assert.match(unknown, /^- spicy — odd _\(correctness\)_$/m);
  assert.doesNotMatch(unknown, /^- {2}/m, "no double space for an unknown-severity finding");
});

test("renderStructuredFindings posts the judge reason and defer target for a closed finding (#2462)", () => {
  const angles = normalizeStructuredFindings([
    {
      angle: "correctness",
      verdict: "findings_present",
      findings: [
        { severity: "medium", summary: "deferred one", judgeDisposition: "defer", judgeReason: "tracked elsewhere", followUpIssueNumber: 77 },
        { severity: "medium", summary: "rejected one", judgeDisposition: "reject", judgeReason: "not reproducible" },
      ],
    },
  ]);
  const body = renderStructuredFindings(angles);
  assert.match(body, /deferred one — judge: _`defer`_ \(follow-up 77\) - tracked elsewhere/);
  assert.match(body, /rejected one — judge: _`reject`_ - not reproducible/);
});

test("renderGateReviewCommentBody aggregate **Inline findings:** line breaks severities down in SEVERITY_ORDER and dedups touched angles (#1942)", () => {
  const body = renderGateReviewCommentBody({
    gate: "draft_gate",
    headSha: "abc1234000000000000000000000000000000000",
    repo: "owner/repo",
    verdict: "findings_present",
    findingsSummary: "ignored",
    nextAction: "fix",
    executionMode: "fanout_fanin",
    structuredFindings: normalizeStructuredFindings([{ angle: "correctness", verdict: "findings_present", findings: [{ severity: "high", summary: "x" }] }]),
    // Multi-severity, and angle "a" repeats — the line must count 3, break down
    // high before low (SEVERITY_ORDER), and list each angle once in first-seen order.
    locatableFindings: [
      { severity: "high", angle: "a", summary: "s1" },
      { severity: "low", angle: "a", summary: "s2" },
      { severity: "low", angle: "b", summary: "s3" },
    ],
    nonLocatableFindings: [],
  });
  assert.match(body, /^\*\*Inline findings:\*\* 3 \(🔴 1 high · 🟡 2 low\) — on the diff, see Files changed\. Angles: a, b\.$/m);
});

test("renderGateReviewCommentBody does not crash the verdict post on a lone surrogate in a body-only finding path (#1942 fail-closed)", () => {
  // A lone surrogate makes encodeURI throw URIError; toWellFormed() must
  // neutralize it so one malformed path never crashes the whole gate post.
  assert.doesNotThrow(() => {
    const body = renderGateReviewCommentBody({
      gate: "draft_gate",
      headSha: "abc1234000000000000000000000000000000000",
      repo: "owner/repo",
      verdict: "findings_present",
      findingsSummary: "ignored",
      nextAction: "fix",
      executionMode: "fanout_fanin",
      structuredFindings: normalizeStructuredFindings([{ angle: "correctness", verdict: "findings_present", findings: [{ severity: "high", summary: "x" }] }]),
      nonLocatableFindings: [{ severity: "high", angle: "correctness", summary: "boom", file: "a\uD800b.js", line: 3 }],
    });
    assert.ok(body.includes("boom"));
  });
});

test("renderGateReviewCommentBody renders an un-normalizable body-only finding as an unparseable bullet instead of silently dropping it (#1942 #1526 never-drop)", () => {
  const body = renderGateReviewCommentBody({
    gate: "draft_gate",
    headSha: "abc1234000000000000000000000000000000000",
    repo: "owner/repo",
    verdict: "findings_present",
    findingsSummary: "ignored",
    nextAction: "fix",
    executionMode: "fanout_fanin",
    structuredFindings: normalizeStructuredFindings([{ angle: "correctness", verdict: "findings_present", findings: [{ severity: "high", summary: "x" }] }]),
    // No usable summary -> normalizeFlatFindingWithAngle returns null; it must
    // still surface (it gets a suppression marker stamped), never vanish.
    nonLocatableFindings: [{ severity: "high", angle: "correctness" }],
  });
  assert.match(body, /finding could not be interpreted/);
});

// --- Size-budget fields (phase 3 of the fail-closed PR size budget): the
// verdict/evidence contract write (renderGateReviewCommentBody) + read
// (parseGateReviewCommentBody) round-trip. ---

test("renderGateReviewCommentBody omits the size-budget lines entirely when sizeOutcome is not supplied (back-compat)", () => {
  const body = renderGateReviewCommentBody({
    gate: "pre_approval_gate",
    headSha: "abc1234000000000000000000000000000000000",
    verdict: "clean",
    findingsSummary: "no issues found",
    nextAction: "await final human approval",
    executionMode: "inline_single_agent",
    inlineReason: "small change",
  });
  assert.ok(!body.includes("Size-budget"));
  const parsed = parseGateReviewCommentBody(body);
  // Read side: absent evidence, not a spurious "pass".
  assert.equal(parsed.sizeOutcome, null);
  assert.equal(parsed.sizeTouchesT1, null);
  assert.equal(parsed.sizeWaiverGranted, null);
  assert.equal(parsed.sizeWaiverApprovedBy, null);
});

test("renderGateReviewCommentBody round-trips a pass outcome with no T1 slice and renders no waiver line", () => {
  const body = renderGateReviewCommentBody({
    gate: "pre_approval_gate",
    headSha: "abc1234000000000000000000000000000000000",
    verdict: "clean",
    findingsSummary: "no issues found",
    nextAction: "await final human approval",
    executionMode: "inline_single_agent",
    inlineReason: "small change",
    sizeOutcome: "pass",
    sizeTouchesT1: false,
  });
  assert.match(body, /\*\*Size-budget outcome:\*\* pass/);
  assert.match(body, /\*\*Size-budget T1 slice:\*\* not touched/);
  assert.doesNotMatch(body, /Size-budget waiver/);
  const parsed = parseGateReviewCommentBody(body);
  assert.equal(parsed.sizeOutcome, "pass");
  assert.equal(parsed.sizeTouchesT1, false);
  assert.equal(parsed.sizeWaiverGranted, null);
  assert.equal(parsed.sizeWaiverApprovedBy, null);
});

test("renderGateReviewCommentBody round-trips an escalated outcome that touches T1 and ignores a stray waiver option", () => {
  const body = renderGateReviewCommentBody({
    gate: "pre_approval_gate",
    headSha: "abc1234000000000000000000000000000000000",
    verdict: "clean",
    findingsSummary: "no issues found",
    nextAction: "await final human approval",
    executionMode: "inline_single_agent",
    inlineReason: "small change",
    sizeOutcome: "escalate",
    sizeTouchesT1: true,
    sizeWaiverGranted: true,
    sizeWaiverApprovedBy: "jane-doe",
  });
  assert.match(body, /\*\*Size-budget outcome:\*\* escalate/);
  assert.match(body, /\*\*Size-budget T1 slice:\*\* touched/);
  assert.doesNotMatch(body, /Size-budget waiver|jane-doe/);
  const parsed = parseGateReviewCommentBody(body);
  assert.equal(parsed.sizeOutcome, "escalate");
  assert.equal(parsed.sizeTouchesT1, true);
});

test("parseGateReviewCommentBody still reads the Size-budget waiver line of a verdict posted before the waiver was removed", () => {
  const body = renderGateReviewCommentBody({
    gate: "pre_approval_gate",
    headSha: "abc1234000000000000000000000000000000000",
    verdict: "clean",
    findingsSummary: "no issues found",
    nextAction: "await final human approval",
    executionMode: "inline_single_agent",
    inlineReason: "small change",
    sizeOutcome: "escalate",
    sizeTouchesT1: false,
  }) + "\n**Size-budget waiver:** granted by jane-doe\n";
  const parsed = parseGateReviewCommentBody(body);
  assert.equal(parsed.sizeOutcome, "escalate");
  assert.equal(parsed.sizeWaiverGranted, true);
  assert.equal(parsed.sizeWaiverApprovedBy, "jane-doe");
});

test("renderGateReviewCommentBody omits the WHOLE size-budget section when sizeTouchesT1 is ill-typed alongside a genuine sizeOutcome", () => {
  const body = renderGateReviewCommentBody({
    gate: "pre_approval_gate",
    headSha: "abc1234000000000000000000000000000000000",
    verdict: "clean",
    findingsSummary: "no issues found",
    nextAction: "await final human approval",
    executionMode: "inline_single_agent",
    inlineReason: "small change",
    sizeOutcome: "pass",
    // sizeTouchesT1 deliberately omitted/ill-typed: a partial/ill-typed size
    // result must never render a coerced "not touched" line — that read as
    // genuine benign evidence would defeat the merge gate's fail-closed
    // contract on absent evidence.
  });
  assert.doesNotMatch(body, /Size-budget/);
  const parsed = parseGateReviewCommentBody(body);
  assert.equal(parsed.sizeOutcome, null);
  assert.equal(parsed.sizeTouchesT1, null);
});

test("renderGateReviewCommentBody still renders a genuine sizeTouchesT1: false as 'not touched' (complete, well-typed evidence)", () => {
  const body = renderGateReviewCommentBody({
    gate: "pre_approval_gate",
    headSha: "abc1234000000000000000000000000000000000",
    verdict: "clean",
    findingsSummary: "no issues found",
    nextAction: "await final human approval",
    executionMode: "inline_single_agent",
    inlineReason: "small change",
    sizeOutcome: "pass",
    sizeTouchesT1: false,
  });
  assert.match(body, /\*\*Size-budget T1 slice:\*\* not touched/);
  const parsed = parseGateReviewCommentBody(body);
  assert.equal(parsed.sizeTouchesT1, false);
});

test("upsert-checkpoint-verdict rejects a clean verdict whose --findings-json carries an unparseable finding at a blocking severity (no summary) (#1526)", async () => {
  await withTempDir(async (tempDir) => {
    const findingsPath = path.join(tempDir, "findings.json");
    await writeFile(
      findingsPath,
      JSON.stringify([
        {
          angle: "correctness",
          verdict: "findings_present",
          // No `summary` -> normalizeStructuredFinding returns null -> formerly dropped.
          findings: [{ severity: "must-fix" }],
        },
        { angle: "pr-description", verdict: "clean", findings: [] },
      ]),
      "utf8",
    );
    const env = await writeGhStub(tempDir, buildGateCoordinationEntries({
      isDraft: true,
      statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
    }));

    const result = await runNode([
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean", "--findings-json", findingsPath,
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--next-action", "mark ready for review", "--execution-mode", "fanout_fanin",
    ], { env });

    assert.equal(result.code, 1);
    const payload = JSON.parse(result.stderr);
    assert.equal(payload.ok, false);
    assert.match(payload.error, /Cannot set verdict "clean"/);
    assert.match(payload.error, /blocking severities \[high\]/);
    assert.match(payload.error, /UNPARSEABLE/i);
  }, { prefix: "dev-loops-upsert-clean-unparseable-blocking-" });
});

test("upsert-checkpoint-verdict allows a clean verdict whose --findings-json carries an unparseable finding WITHOUT a blocking severity, and reports it as unparseable (#1526)", async () => {
  await withTempDir(async (tempDir) => {
    const findingsPath = path.join(tempDir, "findings.json");
    await writeFile(
      findingsPath,
      JSON.stringify([
        {
          angle: "correctness",
          verdict: "findings_present",
          // No `summary` -> unparseable, but severity is non-blocking (low).
          findings: [{ severity: "nice-to-have" }],
        },
        { angle: "pr-description", verdict: "clean", findings: [] },
        { angle: "holistic", verdict: "clean", findings: [] },
        { angle: "kiss", verdict: "clean", findings: [] },
        { angle: "yagni", verdict: "clean", findings: [] },
      ]),
      "utf8",
    );
    const env = await writeGhStub(tempDir, [
      ...buildGateCoordinationEntries({
        isDraft: true,
        statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
      }),
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        // The clean verdict is posted AND the unparseable finding is surfaced in the body.
        assertStdinIncludes: ["**Verdict:** clean", "finding could not be interpreted"],
        stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-101"}\n',
      },
    ]);

    const result = await runNode([
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean", "--findings-json", findingsPath,
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--next-action", "mark ready for review", "--execution-mode", "fanout_fanin",
    ], { env });

    assert.equal(result.code, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.ok, true);
  }, { prefix: "dev-loops-upsert-clean-unparseable-nonblocking-" });
});

test("upsert-checkpoint-verdict rejects clean verdict when --findings-severity-counts is missing and blocking severities are configured", async () => {
  await withTempDir(async (tempDir) => {
    const env = await writeGhStub(tempDir, buildGateCoordinationEntries({
      isDraft: true,
      statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
    }));

    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "17",
      "--gate", "draft_gate",
      "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean",
      "--findings-summary", "reviewed",
      "--next-action", "mark ready for review",
    ], { env });

    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    const payload = JSON.parse(result.stderr);
    assert.equal(payload.ok, false);
    assert.match(payload.error, /Cannot set verdict "clean"/);
    assert.match(payload.error, /--findings-severity-counts is required/);
    // The error text embeds a static example payload alongside the
    // config-derived "(blocking: [...])" tail; assert the tail, which is
    // the part that actually reflects draft_gate's configured blocking set
    // (high only — medium would match the example text
    // regardless of what is configured).
    assert.match(payload.error, /\(blocking: \[high\]\)/);
  }, { prefix: "dev-loops-upsert-gate-review-missing-counts-" });
});

test("upsert-checkpoint-verdict rejects clean verdict when --findings-severity-counts omits a blocking severity", async () => {
  await withTempDir(async (tempDir) => {
    const env = await writeGhStub(tempDir, buildGateCoordinationEntries({
      isDraft: true,
      statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
    }));

    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "17",
      "--gate", "draft_gate",
      "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean",
      "--findings-summary", "all clear",
      "--next-action", "mark ready",
      // draft_gate blocks on high only, so omitting high (not
      // medium) is what exercises "missing a blocking key" here. Legacy
      // spellings as input (backward compat): still normalize correctly.
      "--findings-severity-counts", '{"worth-fixing-now":0,"nice-to-have":0}',
    ], { env });

    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    const payload = JSON.parse(result.stderr);
    assert.equal(payload.ok, false);
    assert.match(payload.error, /must include explicit counts for all configured blocking severities/);
    assert.match(payload.error, /high/);
  }, { prefix: "dev-loops-upsert-gate-review-missing-key-" });
});

test("upsert-checkpoint-verdict treats draft_gate as an idempotent no-op when already satisfied (#891)", async () => {
  await withTempDir(async (tempDir) => {
    // Simulate a non-draft PR with an existing clean draft_gate comment. The draft
    // gate is a one-time boundary already passed; the pre-merge check accepts this
    // evidence, so re-posting must be an idempotent no-op (not a hard error that
    // dead-ends scripted callers). (#891)
    const cleanDraftGateComment = {
      id: 101,
      body: [
        "### Gate review: `draft_gate`",
        "",
        "**Reviewed head SHA:** `abc1234000000000000000000000000000000000`",
        "**Verdict:** clean",
        "",
        "**Findings summary:** no issues found",
        "",
        "**Next action:** mark ready for review",
      ].join("\n"),
      html_url: "https://github.com/owner/repo/pull/17#issuecomment-101",
      updated_at: "2026-05-30T17:00:00Z",
    };

    const env = await writeGhStub(tempDir, buildGateCoordinationEntries({
      isDraft: false,
      statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
      issueComments: [cleanDraftGateComment],
    }));

    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "17",
      "--gate", "draft_gate",
      "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean",
      "--findings-summary", "no issues found",
      "--next-action", "mark ready for review",
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
    ], { env });

    assert.equal(result.code, 0);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.action, "noop");
    assert.equal(payload.draftGateAlreadySatisfied, true);
    assert.equal(payload.gate, "draft_gate");
    assert.match(payload.reason, /already satisfied/);
  }, { prefix: "dev-loops-upsert-gate-review-already-satisfied-" });
});

test("upsert-checkpoint-verdict refuses draft_gate entry (not self-heal) for a blocked ready PR with no clean draft_gate evidence (#891 narrowing)", async () => {
  await withTempDir(async (tempDir) => {
    // The self-heal draft→post→ready transition must fire ONLY when coordination
    // allows RECONCILE_DRAFT_GATE — NOT for every ready PR where RUN_DRAFT_GATE is
    // forbidden. This fixture is a ready (non-draft) PR with NO clean draft_gate
    // evidence (draftGateAlreadySatisfied stays false, so the earlier idempotent
    // no-op return at the top of the handler is bypassed and the self-heal clause
    // itself is reached) AND failing CI with no Copilot review yet, which
    // `interpretLoopState` resolves to BLOCKED_NEEDS_USER_DECISION — a boundary
    // outside the five draft_gate-evidence-guarded boundaries
    // (pr-gate-coordination.mjs's DRAFT_GATE_EVIDENCE_GUARDED_BOUNDARIES), so
    // coordination forbids RUN_DRAFT_GATE without ever granting
    // RECONCILE_DRAFT_GATE (allowedNextActions is just [report_blocked]). The
    // poster must refuse gate entry, NOT convert the PR to draft.
    //
    // Mutation check: if the self-heal condition keyed off `gateActionForbidden`
    // alone instead of `allowedNextActions.includes(RECONCILE_DRAFT_GATE)`, this
    // fixture would ALSO satisfy it (RUN_DRAFT_GATE is forbidden here too) and the
    // poster would wrongly convert this blocked-CI PR to draft instead of
    // refusing — this test fails under that mutation.
    const headSha = "abc1234000000000000000000000000000000000";
    const { env: logEnvRaw } = await writeGhStubHelper(tempDir, [
      ...buildGateCoordinationEntries({
        headSha,
        isDraft: false,
        state: "OPEN",
        // FAILURE is the shared default statusCheckRollup for
        // buildGateCoordinationEntries; kept explicit here because the blocked
        // CI status is load-bearing for reaching BLOCKED_NEEDS_USER_DECISION.
        statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "FAILURE" }],
      }),
    ], { logCalls: true });
    const env = { ...logEnvRaw, DEVLOOPS_RUN_ID: "" };

    await assert.rejects(
      () => upsertCheckpointVerdict({
        repo: "owner/repo",
        pr: 17,
        gate: "draft_gate",
        headSha,
        verdict: "clean",
        findingsSeverityCounts: { "must-fix": 0, "worth-fixing-now": 0, "nice-to-have": 0 },
        findingsSummary: "no issues found",
        nextAction: "mark ready for review",
        executionMode: "fanout_fanin",
      }, { env, repoRoot: tempDir }),
      (error) => {
        assert.match(error.message, /Cannot enter draft_gate on owner\/repo#17/);
        assert.match(error.message, /blocked lifecycle state/);
        return true;
      },
    );
    // The rejection itself proves draftGateAlreadySatisfied was NOT true for this
    // fixture: draftGateAlreadySatisfied:true is the one condition (upsert-checkpoint-
    // verdict.mjs's early "already satisfied" branch) that returns a resolved noop
    // instead of ever reaching gate-entry refusal — a rejection is only reachable
    // when that branch was skipped.

    // Critical: the PR must NOT have been converted to draft, and must NOT have been
    // re-marked ready — no draft-state toggle may happen in a non-reconcile state.
    const ghLog = await readFile(path.join(tempDir, "gh-log.jsonl"), "utf8");
    assert.ok(!/convertPullRequestToDraft/.test(ghLog), "must not convert the PR to draft");
    assert.ok(!/\["pr","ready"/.test(ghLog.replace(/\s/g, "")), "must not mark the PR ready");
  }, { prefix: "dev-loops-upsert-no-self-heal-" });
});

test("upsert-checkpoint-verdict self-heals a ready PR via draft transition, preserving fanout_fanin (#891)", async () => {
  // POSITIVE regression for the self-heal `postDraftGateViaDraftTransition` path: a
  // converged READY (non-draft) PR with clean current-head pre_approval_gate evidence
  // but NO clean draft_gate evidence yields coordination state RECONCILE_DRAFT_GATE.
  // The poster must convert the PR back to draft, post the draft_gate verdict
  // (preserving executionMode fanout_fanin, NOT collapsing to inline), then re-mark
  // the PR ready, and report draftTransition: true. (#891)
  await withTempDir(async (tempDir) => {
    const headSha = "abc1234000000000000000000000000000000000";
    // A clean pre_approval_gate comment on the current head — combined with a
    // submitted Copilot review on the current head and zero unresolved threads,
    // this drives interpretation to ready_to_rerequest_review +
    // sameHeadCleanConverged, which evaluatePrGateCoordination resolves to
    // RECONCILE_DRAFT_GATE because no clean draft_gate evidence exists.
    const cleanPreApprovalComment = {
      id: 501,
      body: [
        "### Gate review: `pre_approval_gate`",
        "",
        "**Reviewed head SHA:** `abc1234000000000000000000000000000000000`",
        "**Verdict:** clean",
        "**Execution mode:** fanout_fanin",
        "",
        "**Findings summary:** no issues found",
        "",
        "**Next action:** await final human approval",
      ].join("\n"),
      html_url: "https://github.com/owner/repo/pull/17#issuecomment-501",
      updated_at: "2026-05-30T17:00:00Z",
    };
    const copilotReviewOnHead = {
      id: 1,
      author: { login: "copilot-pull-request-reviewer" },
      state: "COMMENTED",
      submittedAt: "2026-05-30T16:00:00Z",
      commit: { oid: headSha },
    };
    const prFacts = (isDraft) => JSON.stringify({
      number: 17,
      state: "OPEN",
      isDraft,
      headRefOid: headSha,
      body: DEFAULT_TEST_PR_BODY,
      closingIssuesReferences: [],
      statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
      reviews: [copilotReviewOnHead],
    }) + "\n";

    // Claims-mode (order-independent) matching across the TWO coordination passes:
    // pass 1 sees isDraft:false (yields reconcile); after convertPullRequestToDraft
    // the recursive post re-enters and pass 2 sees isDraft:true (posts normally).
    // Each entry has specific assertArgs so claims selection is unambiguous, and the
    // duplicated coordination calls supply isDraft:false first, then isDraft:true.
    const ghEntries = [
      // --- coordination pass 1 (isDraft: false → reconcile) ---
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"], stdout: prFacts(false) },
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[],"teams":[]}\n' },
      { assertArgs: ["api", "graphql", "pr=17"], stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n' },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"], stdout: '{"headRefOid":"abc1234000000000000000000000000000000000"}\n' },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: JSON.stringify([[cleanPreApprovalComment]]) + "\n" },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "files"], stdout: "src/index.ts\n" },
      // --- resolve PR node id + convert to draft ---
      { assertArgs: ["api", "graphql", "name=repo", "number=17"], stdout: '{"data":{"repository":{"pullRequest":{"id":"PR_node","isDraft":false}}}}\n' },
      { assertArgs: ["api", "graphql", "pullRequestId=PR_node"], stdout: '{"data":{"convertPullRequestToDraft":{"pullRequest":{"id":"PR_node","isDraft":true}}}}\n' },
      // --- coordination pass 2 (isDraft: true → posts normally) ---
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"], stdout: prFacts(true) },
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[],"teams":[]}\n' },
      { assertArgs: ["api", "graphql", "pr=17"], stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n' },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"], stdout: '{"headRefOid":"abc1234000000000000000000000000000000000"}\n' },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: JSON.stringify([[cleanPreApprovalComment]]) + "\n" },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "files"], stdout: "src/index.ts\n" },
      // --- post the draft_gate verdict + restore ready ---
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        // The posted draft_gate review must carry the fanout_fanin execution
        // mode, proving the caller's mode is preserved across the recursive
        // re-entry. The body travels on stdin (`--input -`), so it is pinned
        // here rather than through the args-only gh log below.
        assertStdinIncludes: ["Gate review: `draft_gate`", "**Execution mode:** fanout_fanin"],
        stdout: '{"id":900,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-900"}\n',
      },
      { assertArgs: ["pr", "ready", "17", "--repo", "owner/repo"], stdout: "{}\n" },
    ];
    const { runChild, calls } = makeGhMock(ghEntries, { matchMode: "claims" });
    const env = runIdFreeEnv({ DEVLOOPS_RUN_ID: "" });

    // draft_gate configures mandatory angles (pr-description, holistic); a
    // fanout_fanin verdict now requires coverage proof rather than a bare
    // findingsSummary — this test is about the draft-transition self-heal
    // mechanism, not angle coverage, so findingsJson is the minimal covering
    // shape.
    const findingsPath = path.join(tempDir, "findings.json");
    await writeFile(findingsPath, JSON.stringify([
      { angle: "pr-description", verdict: "clean", findings: [] },
      { angle: "holistic", verdict: "clean", findings: [] },
    ]), "utf8");
    // requireFanoutEvidence is on (schema default for the bare tempDir repoRoot),
    // so the fanout_fanin post needs its canonical durable ledger present.
    await stageDurableLedger(tempDir, { headSha, gate: "draft_gate" });
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo",
      pr: 17,
      gate: "draft_gate",
      headSha,
      verdict: "clean",
      findingsSeverityCounts: { "must-fix": 0, "worth-fixing-now": 0, "nice-to-have": 0 },
      findingsJson: findingsPath,
      nextAction: "mark ready for review",
      executionMode: "fanout_fanin",
    }, { env, repoRoot: tempDir, runChild });

    // The verdict was posted via the transition, with fanout_fanin preserved.
    assert.equal(result.ok, true);
    assert.equal(result.action, "created");
    assert.equal(result.gate, "draft_gate");
    assert.equal(result.executionMode, "fanout_fanin");
    assert.equal(result.draftTransition, true);
    assert.equal(result.commentId, 900);

    const ghLog = JSON.stringify(calls.map(({ args }) => args));
    // The PR was converted to draft, then re-marked ready (the full transition).
    assert.ok(/convertPullRequestToDraft/.test(ghLog), "expected a convertPullRequestToDraft mutation");
    assert.ok(/\["pr","ready","17"/.test(ghLog.replace(/\s/g, "")), "expected a `pr ready` call to restore the ready state");
    // The posted review itself (event, endpoint, and the fanout_fanin body) is
    // pinned by the review-POST stub entry's assertStdinIncludes above — the gh
    // log records args only, and the body now travels on stdin.
    assert.ok(/pulls\/17\/reviews/.test(ghLog), "expected a draft_gate verdict review to be posted");
  }, { prefix: "dev-loops-upsert-self-heal-transition-" });
});

for (const [name, ledgerInlineReason] of [["accepts the ledger's inline reason", "small change"], ["refuses a ledger with no inline reason before the PR is converted to draft", undefined]]) {
  test(`upsert-checkpoint-verdict's draft-transition path with an inline --findings-ledger ${name} (#3948)`, async () => {
    await withTempDir(async (tempDir) => {
      const headSha = "abc1234000000000000000000000000000000000";
      const cleanPreApprovalComment = {
        id: 501,
        body: ["### Gate review: `pre_approval_gate`", "", `**Reviewed head SHA:** \`${headSha}\``, "**Verdict:** clean", "**Execution mode:** fanout_fanin", "", "**Findings summary:** no issues found", "", "**Next action:** await final human approval"].join("\n"),
        html_url: "https://github.com/owner/repo/pull/17#issuecomment-501",
        updated_at: "2026-05-30T17:00:00Z",
      };
      const prFacts = (isDraft) => JSON.stringify({
        number: 17, state: "OPEN", isDraft, headRefOid: headSha, body: DEFAULT_TEST_PR_BODY, closingIssuesReferences: [],
        statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
        reviews: [{ id: 1, author: { login: "copilot-pull-request-reviewer" }, state: "COMMENTED", submittedAt: "2026-05-30T16:00:00Z", commit: { oid: headSha } }],
      }) + "\n";
      const coordination = (isDraft) => [
        { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"], stdout: prFacts(isDraft) },
        { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[],"teams":[]}\n' },
        { assertArgs: ["api", "graphql", "pr=17"], stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n' },
        { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"], stdout: `{"headRefOid":"${headSha}"}\n` },
        { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: JSON.stringify([[cleanPreApprovalComment]]) + "\n" },
        { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "files"], stdout: "src/index.ts\n" },
      ];
      const ghEntries = ledgerInlineReason === undefined ? coordination(false) : [
        ...coordination(false),
        { assertArgs: ["api", "graphql", "name=repo", "number=17"], stdout: '{"data":{"repository":{"pullRequest":{"id":"PR_node","isDraft":false}}}}\n' },
        { assertArgs: ["api", "graphql", "pullRequestId=PR_node"], stdout: '{"data":{"convertPullRequestToDraft":{"pullRequest":{"id":"PR_node","isDraft":true}}}}\n' },
        ...coordination(true),
        // The ledger round's own reads are not stubbed: the recursive post stops there, which restores ready.
        { assertArgs: ["pr", "ready", "17", "--repo", "owner/repo"], stdout: "{}\n" },
      ];
      const { runChild, calls } = makeGhMock(ghEntries, { matchMode: "claims" });
      await writeFile(path.join(tempDir, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: false\n", "utf8");
      const ledgerPath = await writeVerdictLedger(tempDir, { overallVerdict: "clean", gate: "draft_gate", ledgerExecutionMode: "inline_single_agent", ledgerInlineReason });
      const post = () => upsertCheckpointVerdict({
        repo: "owner/repo", pr: 17, gate: "draft_gate", headSha, findingsLedger: ledgerPath, nextAction: "mark ready for review",
      }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), repoRoot: tempDir, runChild });
      if (ledgerInlineReason === undefined) {
        await assert.rejects(post, /write-gate-findings-log --inline-reason, or pass --inline-reason here/);
        assert.equal(JSON.stringify(calls.map(({ args }) => args)).includes("convertPullRequestToDraft"), false);
        return;
      }
      // Reaching the conversion proves the ledger reason satisfied the inline-reason refusal before the transition.
      await assert.rejects(post, /no unclaimed gh fixture matched: api user/);
      const ghLog = JSON.stringify(calls.map(({ args }) => args));
      assert.ok(ghLog.includes("convertPullRequestToDraft"), "the PR was converted to draft");
    }, { prefix: "dev-loops-upsert-inline-ledger-transition-" });
  });
}

test("upsert-checkpoint-verdict's draft-transition restore-failed error advises `dev-loops pr restore-ready` only after a CLEAN post (#2355)", async () => {
  // Same self-heal shape as the #891 test above, but `markPrReady` fails after
  // a successful post. `dev-loops pr restore-ready` requires a clean
  // current-head marker verdict and refuses otherwise, so it is only an
  // executable remedy when the verdict that was actually posted is "clean"
  // (issue #2355 review fix).
  await withTempDir(async (tempDir) => {
    const headSha = "abc1234000000000000000000000000000000000";
    const cleanPreApprovalComment = {
      id: 501,
      body: [
        "### Gate review: `pre_approval_gate`",
        "",
        "**Reviewed head SHA:** `abc1234000000000000000000000000000000000`",
        "**Verdict:** clean",
        "**Execution mode:** fanout_fanin",
        "",
        "**Findings summary:** no issues found",
        "",
        "**Next action:** await final human approval",
      ].join("\n"),
      html_url: "https://github.com/owner/repo/pull/17#issuecomment-501",
      updated_at: "2026-05-30T17:00:00Z",
    };
    const copilotReviewOnHead = {
      id: 1,
      author: { login: "copilot-pull-request-reviewer" },
      state: "COMMENTED",
      submittedAt: "2026-05-30T16:00:00Z",
      commit: { oid: headSha },
    };
    const prFacts = (isDraft) => JSON.stringify({
      number: 17,
      state: "OPEN",
      isDraft,
      headRefOid: headSha,
      body: DEFAULT_TEST_PR_BODY,
      closingIssuesReferences: [],
      statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
      reviews: [copilotReviewOnHead],
    }) + "\n";

    const ghEntries = [
      // --- coordination pass 1 (isDraft: false → reconcile) ---
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"], stdout: prFacts(false) },
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[],"teams":[]}\n' },
      { assertArgs: ["api", "graphql", "pr=17"], stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n' },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"], stdout: '{"headRefOid":"abc1234000000000000000000000000000000000"}\n' },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: JSON.stringify([[cleanPreApprovalComment]]) + "\n" },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "files"], stdout: "src/index.ts\n" },
      // --- resolve PR node id + convert to draft ---
      { assertArgs: ["api", "graphql", "name=repo", "number=17"], stdout: '{"data":{"repository":{"pullRequest":{"id":"PR_node","isDraft":false}}}}\n' },
      { assertArgs: ["api", "graphql", "pullRequestId=PR_node"], stdout: '{"data":{"convertPullRequestToDraft":{"pullRequest":{"id":"PR_node","isDraft":true}}}}\n' },
      // --- coordination pass 2 (isDraft: true → posts normally) ---
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"], stdout: prFacts(true) },
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[],"teams":[]}\n' },
      { assertArgs: ["api", "graphql", "pr=17"], stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n' },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"], stdout: '{"headRefOid":"abc1234000000000000000000000000000000000"}\n' },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: JSON.stringify([[cleanPreApprovalComment]]) + "\n" },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "files"], stdout: "src/index.ts\n" },
      // --- post the CLEAN draft_gate verdict, then fail the ready-restore ---
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        assertStdinIncludes: ["Gate review: `draft_gate`", "**Verdict:** clean"],
        stdout: '{"id":900,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-900"}\n',
      },
      { assertArgs: ["pr", "ready", "17", "--repo", "owner/repo"], exitCode: 1, stderr: "network blip\n" },
    ];
    const { runChild } = makeGhMock(ghEntries, { matchMode: "claims" });
    const env = runIdFreeEnv({ DEVLOOPS_RUN_ID: "" });

    const findingsPath = path.join(tempDir, "findings.json");
    await writeFile(findingsPath, JSON.stringify([
      { angle: "pr-description", verdict: "clean", findings: [] },
      { angle: "holistic", verdict: "clean", findings: [] },
    ]), "utf8");
    await stageDurableLedger(tempDir, { headSha, gate: "draft_gate" });

    await assert.rejects(
      () => upsertCheckpointVerdict({
        repo: "owner/repo",
        pr: 17,
        gate: "draft_gate",
        headSha,
        verdict: "clean",
        findingsSeverityCounts: { "must-fix": 0, "worth-fixing-now": 0, "nice-to-have": 0 },
        findingsJson: findingsPath,
        nextAction: "mark ready for review",
        executionMode: "fanout_fanin",
      }, { env, repoRoot: tempDir, runChild }),
      (error) => {
        assert.match(error.message, /verdict was posted .* but restoring the PR to ready failed/);
        assert.match(error.message, /Do not re-post the gate/);
        assert.match(error.message, /dev-loops pr restore-ready --repo owner\/repo --pr 17/);
        assert.doesNotMatch(error.message, /gh pr ready/);
        return true;
      },
    );
  }, { prefix: "dev-loops-upsert-restore-failed-clean-" });
});

test("upsert-checkpoint-verdict's draft-transition restore-failed error does NOT advise `dev-loops pr restore-ready` after a non-clean post (#2355)", async () => {
  // Mirrors the CLEAN-verdict test above, but the posted verdict is
  // findings_present. `dev-loops pr restore-ready` refuses on a non-clean
  // current-head verdict, so advising it here would be a dead end — the
  // message must instead point at resolving the findings and restoring ready
  // through the sanctioned ready-for-review path / the dev-loop.
  {
    const headSha = "abc1234000000000000000000000000000000000";
    const cleanPreApprovalComment = {
      id: 501,
      body: [
        "### Gate review: `pre_approval_gate`",
        "",
        "**Reviewed head SHA:** `abc1234000000000000000000000000000000000`",
        "**Verdict:** clean",
        "**Execution mode:** fanout_fanin",
        "",
        "**Findings summary:** no issues found",
        "",
        "**Next action:** await final human approval",
      ].join("\n"),
      html_url: "https://github.com/owner/repo/pull/17#issuecomment-501",
      updated_at: "2026-05-30T17:00:00Z",
    };
    const copilotReviewOnHead = {
      id: 1,
      author: { login: "copilot-pull-request-reviewer" },
      state: "COMMENTED",
      submittedAt: "2026-05-30T16:00:00Z",
      commit: { oid: headSha },
    };
    const prFacts = (isDraft) => JSON.stringify({
      number: 17,
      state: "OPEN",
      isDraft,
      headRefOid: headSha,
      body: DEFAULT_TEST_PR_BODY,
      closingIssuesReferences: [],
      statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
      reviews: [copilotReviewOnHead],
    }) + "\n";

    const ghEntries = [
      // --- coordination pass 1 (isDraft: false → reconcile) ---
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"], stdout: prFacts(false) },
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[],"teams":[]}\n' },
      { assertArgs: ["api", "graphql", "pr=17"], stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n' },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"], stdout: '{"headRefOid":"abc1234000000000000000000000000000000000"}\n' },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: JSON.stringify([[cleanPreApprovalComment]]) + "\n" },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "files"], stdout: "src/index.ts\n" },
      // --- resolve PR node id + convert to draft ---
      { assertArgs: ["api", "graphql", "name=repo", "number=17"], stdout: '{"data":{"repository":{"pullRequest":{"id":"PR_node","isDraft":false}}}}\n' },
      { assertArgs: ["api", "graphql", "pullRequestId=PR_node"], stdout: '{"data":{"convertPullRequestToDraft":{"pullRequest":{"id":"PR_node","isDraft":true}}}}\n' },
      // --- coordination pass 2 (isDraft: true → posts normally) ---
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"], stdout: prFacts(true) },
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[],"teams":[]}\n' },
      { assertArgs: ["api", "graphql", "pr=17"], stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n' },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"], stdout: '{"headRefOid":"abc1234000000000000000000000000000000000"}\n' },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: JSON.stringify([[cleanPreApprovalComment]]) + "\n" },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "files"], stdout: "src/index.ts\n" },
      // --- post the FINDINGS_PRESENT draft_gate verdict, then fail the ready-restore ---
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        assertStdinIncludes: ["Gate review: `draft_gate`", "**Verdict:** findings_present"],
        stdout: '{"id":901,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-901"}\n',
      },
      { assertArgs: ["pr", "ready", "17", "--repo", "owner/repo"], exitCode: 1, stderr: "network blip\n" },
    ];
    const { runChild } = makeGhMock(ghEntries, { matchMode: "claims" });
    const env = runIdFreeEnv({ DEVLOOPS_RUN_ID: "" });

    await assert.rejects(
      () => upsertCheckpointVerdict({
        repo: "owner/repo",
        pr: 17,
        gate: "draft_gate",
        headSha,
        verdict: "findings_present",
        findingsSeverityCounts: { "must-fix": 0, "worth-fixing-now": 1, "nice-to-have": 0 },
        findingsSummary: "one worth-fixing-now issue found",
        nextAction: "address the finding, then restore ready",
        executionMode: "inline_single_agent",
        inlineReason: "single-agent inline review (test)",
      }, { env, repoRoot: fanoutDisabledRepoRoot, runChild }),
      (error) => {
        assert.match(error.message, /verdict was posted .* but restoring the PR to ready failed/);
        assert.match(error.message, /Do not re-post the gate/);
        // The message may still NAME restore-ready to explain why it is a dead
        // end here, but it must never tell the operator to RUN it for a
        // non-clean post (restore-ready refuses on findings_present).
        assert.doesNotMatch(error.message, /run `dev-loops pr restore-ready/);
        assert.match(error.message, /`dev-loops pr restore-ready` refuses on a non-clean verdict/);
        assert.match(error.message, /resolve the posted findings/);
        assert.match(error.message, /dev-loops pr ready-for-review/);
        return true;
      },
    );
  }
});

test("upsert-checkpoint-verdict self-heals a ROUND-CAP ready PR via draft transition, posting draft_gate instead of a false noop (#2354)", async () => {
  // #2354 AC2: at the round cap (5/5 Copilot rounds), a ready (non-draft) PR
  // has clean current-head
  // pre_approval_gate evidence but NO draft_gate evidence. On the pre-fix
  // evaluator this deadlocked: the READY_TO_REREQUEST_REVIEW branch's
  // `!draftGate.cleanEvidenceExists && !roundCapReached` guard skipped the
  // reconcile check once the cap was reached, fell through to the
  // "already at final approval" branch, and forced
  // draftGateAlreadySatisfied: true — so upsert-checkpoint-verdict read that
  // forced flag as "draft_gate already satisfied" and noop'd an explicit
  // `gate: "draft_gate"` request instead of running the self-heal draft
  // transition. The fix drops the `&& !roundCapReached` guard, so a round-cap
  // PR without clean draft_gate evidence reconciles exactly like any other
  // state (no gate exemptions, #579).
  //
  // Driving READY_TO_REREQUEST_REVIEW at the cap (rather than the also-fixed
  // but already-correct ROUND_CAP_CLEAN_FALLBACK branch) requires the two
  // interpreters' independent Copilot-convergence signals to diverge: the
  // 5th (current-head) Copilot review carries a 🔵 "Needs a closer look" body,
  // which copilot-loop-state.mjs's `cleanThreads` treats as unresolved body
  // feedback (so its own round-cap block leaves `state` undecided), while
  // pr-gate-coordination.mjs's independent `copilotBodyConvergence` treats a
  // thread-clean 🔵 as converged. Combined with a genuinely outstanding
  // (stranded) Copilot review request lodged AFTER the 5th round settles,
  // copilot-loop-state.mjs's round-cap block defers to its normal routing,
  // which lands on UNRESOLVED_FEEDBACK_PRESENT; pr-gate-coordination.mjs's
  // gate-entry reconciliation then promotes that to READY_TO_REREQUEST_REVIEW
  // while roundCapReached stays true — the exact deadlock shape.
  await withTempDir(async (tempDir) => {
    const headSha = "abc1234000000000000000000000000000000000";
    const cleanPreApprovalComment = {
      id: 501,
      body: [
        "### Gate review: `pre_approval_gate`",
        "",
        "**Reviewed head SHA:** `abc1234000000000000000000000000000000000`",
        "**Verdict:** clean",
        "**Execution mode:** fanout_fanin",
        "",
        "**Findings summary:** no issues found",
        "",
        "**Next action:** await final human approval",
      ].join("\n"),
      html_url: "https://github.com/owner/repo/pull/17#issuecomment-501",
      updated_at: "2026-05-30T17:00:00Z",
    };
    // Four completed rounds on prior heads, then the 5th (the round cap) on
    // the current head with a thread-clean 🔵 body — convergence-ok, but a
    // body finding by copilot-loop-state.mjs's own reading.
    const copilotReviews = [1, 2, 3, 4].map((round) => ({
      id: round,
      author: { login: "copilot-pull-request-reviewer" },
      state: "COMMENTED",
      submittedAt: `2026-05-30T1${round}:00:00Z`,
      commit: { oid: `old-head-${round}-000000000000000000000000000` },
    }));
    copilotReviews.push({
      id: 5,
      author: { login: "copilot-pull-request-reviewer" },
      state: "COMMENTED",
      submittedAt: "2026-05-30T16:00:00Z",
      commit: { oid: headSha },
      body: "### 🔵 Needs a closer look\n\nFindings: None",
    });
    const requestedReviewersStdout = '{"users":[{"login":"copilot-pull-request-reviewer"}],"teams":[]}\n';
    // A `review_requested` timeline event AFTER the 5th round settles — the
    // stranded in-flight request that keeps copilot-loop-state.mjs's round-cap
    // block from resolving ROUND_CAP_CLEAN_FALLBACK on its own.
    const timelineStdout = JSON.stringify({
      login: "copilot-pull-request-reviewer",
      created_at: "2026-05-30T16:05:00Z",
    }) + "\n";
    const prFacts = (isDraft) => JSON.stringify({
      number: 17,
      state: "OPEN",
      isDraft,
      headRefOid: headSha,
      body: DEFAULT_TEST_PR_BODY,
      closingIssuesReferences: [],
      statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
      reviews: copilotReviews,
    }) + "\n";

    // Claims-mode (order-independent), mirroring the #891 self-heal test: pass
    // 1 sees isDraft:false (yields reconcile); after convertPullRequestToDraft
    // the recursive post re-enters and pass 2 sees isDraft:true (posts
    // normally). Each pass independently resolves the Copilot-requested +
    // timeline reconciliation, so both stubs are duplicated per pass.
    const ghEntries = [
      // --- coordination pass 1 (isDraft: false -> reconcile) ---
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"], stdout: prFacts(false) },
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: requestedReviewersStdout },
      { assertArgs: ["api", "graphql", "pr=17"], stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n' },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"], stdout: '{"headRefOid":"abc1234000000000000000000000000000000000"}\n' },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: JSON.stringify([[cleanPreApprovalComment]]) + "\n" },
      { assertArgs: ["api", "repos/owner/repo/issues/17/timeline"], stdout: timelineStdout },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "files"], stdout: "src/index.ts\n" },
      // --- resolve PR node id + convert to draft ---
      { assertArgs: ["api", "graphql", "name=repo", "number=17"], stdout: '{"data":{"repository":{"pullRequest":{"id":"PR_node","isDraft":false}}}}\n' },
      { assertArgs: ["api", "graphql", "pullRequestId=PR_node"], stdout: '{"data":{"convertPullRequestToDraft":{"pullRequest":{"id":"PR_node","isDraft":true}}}}\n' },
      // --- coordination pass 2 (isDraft: true -> posts normally) ---
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"], stdout: prFacts(true) },
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: requestedReviewersStdout },
      { assertArgs: ["api", "graphql", "pr=17"], stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n' },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"], stdout: '{"headRefOid":"abc1234000000000000000000000000000000000"}\n' },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: JSON.stringify([[cleanPreApprovalComment]]) + "\n" },
      { assertArgs: ["api", "repos/owner/repo/issues/17/timeline"], stdout: timelineStdout },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "files"], stdout: "src/index.ts\n" },
      // --- post the draft_gate verdict + restore ready ---
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        assertStdinIncludes: ["Gate review: `draft_gate`", "**Execution mode:** fanout_fanin"],
        stdout: '{"id":900,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-900"}\n',
      },
      { assertArgs: ["pr", "ready", "17", "--repo", "owner/repo"], stdout: "{}\n" },
    ];
    const { runChild, calls } = makeGhMock(ghEntries, { matchMode: "claims" });
    const env = runIdFreeEnv({ DEVLOOPS_RUN_ID: "" });

    const findingsPath = path.join(tempDir, "findings.json");
    await writeFile(findingsPath, JSON.stringify([
      { angle: "pr-description", verdict: "clean", findings: [] },
      { angle: "holistic", verdict: "clean", findings: [] },
    ]), "utf8");
    await stageDurableLedger(tempDir, { headSha, gate: "draft_gate" });
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo",
      pr: 17,
      gate: "draft_gate",
      headSha,
      verdict: "clean",
      findingsSeverityCounts: { "must-fix": 0, "worth-fixing-now": 0, "nice-to-have": 0 },
      findingsJson: findingsPath,
      nextAction: "mark ready for review",
      executionMode: "fanout_fanin",
    }, { env, repoRoot: tempDir, runChild });

    // The round cap must never force a false noop: the poster must have run
    // the self-heal draft transition and CREATED the draft_gate verdict.
    assert.equal(result.ok, true);
    assert.equal(result.action, "created");
    assert.equal(result.gate, "draft_gate");
    assert.equal(result.executionMode, "fanout_fanin");
    assert.equal(result.draftTransition, true);
    assert.equal(result.commentId, 900);

    const ghLog = JSON.stringify(calls.map(({ args }) => args));
    assert.ok(/convertPullRequestToDraft/.test(ghLog), "expected a convertPullRequestToDraft mutation");
    assert.ok(/\["pr","ready","17"/.test(ghLog.replace(/\s/g, "")), "expected a `pr ready` call to restore the ready state");
    assert.ok(/pulls\/17\/reviews/.test(ghLog), "expected a draft_gate verdict review to be posted");

    // #2354 AC2's second clause: once posted, detect-checkpoint-evidence's
    // real evaluator must no longer report the gate missing. Rather than
    // fabricating evidence, capture the ACTUAL body the poster just POSTed
    // (the review payload on the mocked `pulls/17/reviews` POST above) and
    // feed it back through the exported detectCheckpointEvidence detector via
    // a mocked `pulls/17/reviews` GET, so this pins the poster and the
    // detector to agree on the same wire body instead of a hand-built stand-in.
    const postCall = calls.find((call) =>
      call.args.includes("POST") && call.args.some((arg) => arg.includes("pulls/17/reviews")));
    assert.ok(postCall, "expected the draft_gate review POST call to be captured");
    const postedReviewPayload = JSON.parse(postCall.stdinText);

    // Enforcement-agnostic for this detector-level check (mirrors the
    // detect-checkpoint-evidence.test.mjs convention): the fan-out
    // ledger/provenance layer is exercised by its own dedicated tests, not
    // this self-heal scenario, so opt out here to isolate draftGateSatisfied.
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: false\n", "utf8");
    ghEntries.push(...trustGhEntries([
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"], stdout: `{"headRefOid":"${headSha}"}\n` },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: JSON.stringify([[cleanPreApprovalComment]]) + "\n" },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"],
        stdout: JSON.stringify([[{
          id: 900,
          body: postedReviewPayload.body,
          state: "COMMENTED",
          user: { login: "dev-loops-bot" },
          author_association: "MEMBER",
          submitted_at: "2026-05-30T18:00:00Z",
          commit_id: headSha,
          html_url: "https://github.com/owner/repo/pull/17#pullrequestreview-900",
        }]]) + "\n",
      },
    ]));

    const detected = await detectCheckpointEvidence({ repo: "owner/repo", pr: 17 }, { env, cwd: tempDir, runChild });
    assert.equal(detected.draftGate.verdict, "clean", JSON.stringify(detected.draftGate));
    assert.equal(detected.draftGateSatisfied, true, JSON.stringify(detected.draftGate));
  }, { prefix: "dev-loops-upsert-self-heal-roundcap-" });
});

test("upsert-checkpoint-verdict self-heals draft_gate at the round cap without a false noop when pre_approval evidence is missing (#2354)", async () => {
  // #2354 AC2/AC3: at the round cap, a ready (non-draft) PR with NO clean
  // current-head pre_approval_gate evidence and no draft_gate evidence lands on
  // the ROUND_CAP_CLEAN_FALLBACK non-clean-head branch, which the core
  // evaluator's own guard now rewrites to DRAFT_GATE_NEEDED / reconcile_draft_gate
  // (no clean draft_gate evidence at any of the five guarded boundaries, the
  // round cap never substitutes for it). Because coordination now explicitly
  // allows RECONCILE_DRAFT_GATE, an explicit `gate: "draft_gate"` request takes
  // the self-heal draft-transition path — never a false noop, and
  // draftGateAlreadySatisfied stays false throughout.
  await withTempDir(async (tempDir) => {
    const headSha = "abc1234000000000000000000000000000000000";
    // Five completed Copilot rounds (the default maxCopilotRounds cap) — the
    // 5th lands on the current head, converged with zero unresolved threads,
    // so the interpreter resolves ROUND_CAP_CLEAN_FALLBACK rather than
    // dead-ending at ready_to_rerequest_review.
    const copilotReviews = [1, 2, 3, 4].map((round) => ({
      id: round,
      author: { login: "copilot-pull-request-reviewer" },
      state: "COMMENTED",
      submittedAt: `2026-05-30T1${round}:00:00Z`,
      commit: { oid: `old-head-${round}-000000000000000000000000000` },
    }));
    copilotReviews.push({
      id: 5,
      author: { login: "copilot-pull-request-reviewer" },
      state: "COMMENTED",
      submittedAt: "2026-05-30T16:00:00Z",
      commit: { oid: headSha },
    });

    const prFacts = (isDraft) => JSON.stringify({
      number: 17,
      state: "OPEN",
      isDraft,
      headRefOid: headSha,
      body: DEFAULT_TEST_PR_BODY,
      closingIssuesReferences: [],
      statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
      reviews: copilotReviews,
    }) + "\n";

    // Claims-mode (order-independent) matching across the TWO coordination
    // passes: pass 1 sees isDraft:false (yields reconcile); after
    // convertPullRequestToDraft the recursive post re-enters and pass 2 sees
    // isDraft:true (posts normally).
    const ghEntries = [
      // --- coordination pass 1 (isDraft: false -> reconcile) ---
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"], stdout: prFacts(false) },
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[],"teams":[]}\n' },
      { assertArgs: ["api", "graphql", "pr=17"], stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n' },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"], stdout: JSON.stringify({ headRefOid: headSha }) + "\n" },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: "[[]]\n" },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "files"], stdout: "src/index.ts\n" },
      // --- resolve PR node id + convert to draft ---
      { assertArgs: ["api", "graphql", "name=repo", "number=17"], stdout: '{"data":{"repository":{"pullRequest":{"id":"PR_node","isDraft":false}}}}\n' },
      { assertArgs: ["api", "graphql", "pullRequestId=PR_node"], stdout: '{"data":{"convertPullRequestToDraft":{"pullRequest":{"id":"PR_node","isDraft":true}}}}\n' },
      // --- coordination pass 2 (isDraft: true -> posts normally) ---
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"], stdout: prFacts(true) },
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[],"teams":[]}\n' },
      { assertArgs: ["api", "graphql", "pr=17"], stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n' },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"], stdout: JSON.stringify({ headRefOid: headSha }) + "\n" },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: "[[]]\n" },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "files"], stdout: "src/index.ts\n" },
      // --- post the draft_gate verdict + restore ready ---
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        assertStdinIncludes: ["Gate review: `draft_gate`", "**Execution mode:** fanout_fanin"],
        stdout: '{"id":900,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-900"}\n',
      },
      { assertArgs: ["pr", "ready", "17", "--repo", "owner/repo"], stdout: "{}\n" },
    ];
    const { runChild, calls } = makeGhMock(ghEntries, { matchMode: "claims" });
    const env = runIdFreeEnv({ DEVLOOPS_RUN_ID: "" });

    // draft_gate configures mandatory angles (pr-description, holistic); a
    // fanout_fanin verdict requires coverage proof rather than a bare
    // findingsSummary.
    const findingsPath = path.join(tempDir, "findings.json");
    await writeFile(findingsPath, JSON.stringify([
      { angle: "pr-description", verdict: "clean", findings: [] },
      { angle: "holistic", verdict: "clean", findings: [] },
    ]), "utf8");
    await stageDurableLedger(tempDir, { headSha, gate: "draft_gate" });

    const result = await upsertCheckpointVerdict({
      repo: "owner/repo",
      pr: 17,
      gate: "draft_gate",
      headSha,
      verdict: "clean",
      findingsSeverityCounts: { "must-fix": 0, "worth-fixing-now": 0, "nice-to-have": 0 },
      findingsJson: findingsPath,
      nextAction: "mark ready for review",
      executionMode: "fanout_fanin",
    }, { env, repoRoot: tempDir, runChild });

    // The round cap must never force a false noop: the verdict was posted via
    // the self-heal transition (never the noop action, which is the only
    // path that would report draftGateAlreadySatisfied: true) — evidence was
    // genuinely missing, not forced true by the round cap.
    assert.equal(result.ok, true);
    assert.equal(result.action, "created");
    assert.equal(result.gate, "draft_gate");
    assert.equal(result.draftTransition, true);
    assert.notEqual(result.draftGateAlreadySatisfied, true);

    const ghLog = JSON.stringify(calls.map(({ args }) => args));
    assert.ok(/convertPullRequestToDraft/.test(ghLog), "expected a convertPullRequestToDraft mutation");
    assert.ok(/\["pr","ready","17"/.test(ghLog.replace(/\s/g, "")), "expected a `pr ready` call to restore the ready state");
  }, { prefix: "dev-loops-upsert-round-cap-self-heal-" });
});

test("upsert-checkpoint-verdict fails closed (no unbounded recursion) when the draft-state read lags the conversion mutation (#1020)", async () => {
  // REGRESSION for the #1020 hang: `postDraftGateViaDraftTransition` converts a ready
  // PR to draft, then re-enters upsertCheckpointVerdict to post the draft_gate verdict.
  // If GitHub's draft-state read lags the conversion (isDraft still reads FALSE on
  // re-entry — a race / eventual-consistency), the reconcile branch previously fired
  // AGAIN, re-converting and re-entering without bound → indefinite recursion, eventual
  // Node exit 13 with the error swallowed. The recursion guard must short-circuit the
  // re-entry and surface a CLEAR error instead of recursing. (#1020)
  await withTempDir(async (tempDir) => {
    const headSha = "abc1234000000000000000000000000000000000";
    const cleanPreApprovalComment = {
      id: 501,
      body: [
        "### Gate review: `pre_approval_gate`",
        "",
        "**Reviewed head SHA:** `abc1234000000000000000000000000000000000`",
        "**Verdict:** clean",
        "**Execution mode:** fanout_fanin",
        "",
        "**Findings summary:** no issues found",
        "",
        "**Next action:** await final human approval",
      ].join("\n"),
      html_url: "https://github.com/owner/repo/pull/17#issuecomment-501",
      updated_at: "2026-05-30T17:00:00Z",
    };
    const copilotReviewOnHead = {
      id: 1,
      author: { login: "copilot-pull-request-reviewer" },
      state: "COMMENTED",
      submittedAt: "2026-05-30T16:00:00Z",
      commit: { oid: headSha },
    };
    const prFacts = (isDraft) => JSON.stringify({
      number: 17,
      state: "OPEN",
      isDraft,
      headRefOid: headSha,
      body: DEFAULT_TEST_PR_BODY,
      closingIssuesReferences: [],
      statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
      reviews: [copilotReviewOnHead],
    }) + "\n";

    // Both coordination passes report isDraft:false — pass 2 (the re-entry) simulates
    // the lagged draft-state read. If the guard were absent, the poster would try to
    // convert to draft again and re-enter a THIRD time; providing only ONE convert
    // entry means a recursing implementation would exhaust the stub and fail loudly on
    // the WRONG error. The guard must instead throw the clear #1020 self-heal error
    // BEFORE any second conversion. `pr ready` is provided so a best-effort restore in
    // the catch path (conversion.alreadyDraft !== true) is satisfied.
    const ghEntries = [
      // --- coordination pass 1 (isDraft: false → reconcile) ---
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"], stdout: prFacts(false) },
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[],"teams":[]}\n' },
      { assertArgs: ["api", "graphql", "pr=17"], stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n' },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"], stdout: '{"headRefOid":"abc1234000000000000000000000000000000000"}\n' },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: JSON.stringify([[cleanPreApprovalComment]]) + "\n" },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "files"], stdout: "src/index.ts\n" },
      // --- resolve PR node id + convert to draft (ONLY ONCE) ---
      { assertArgs: ["api", "graphql", "name=repo", "number=17"], stdout: '{"data":{"repository":{"pullRequest":{"id":"PR_node","isDraft":false}}}}\n' },
      { assertArgs: ["api", "graphql", "pullRequestId=PR_node"], stdout: '{"data":{"convertPullRequestToDraft":{"pullRequest":{"id":"PR_node","isDraft":true}}}}\n' },
      // --- coordination pass 2 (LAGGED read: isDraft STILL false → must NOT recurse) ---
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"], stdout: prFacts(false) },
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[],"teams":[]}\n' },
      { assertArgs: ["api", "graphql", "pr=17"], stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n' },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"], stdout: '{"headRefOid":"abc1234000000000000000000000000000000000"}\n' },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: JSON.stringify([[cleanPreApprovalComment]]) + "\n" },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "files"], stdout: "src/index.ts\n" },
      // --- best-effort restore to ready after the guarded failure ---
      { assertArgs: ["pr", "ready", "17", "--repo", "owner/repo"], stdout: "{}\n" },
    ];
    const { runChild, calls } = makeGhMock(ghEntries, { matchMode: "claims" });
    const env = runIdFreeEnv({ DEVLOOPS_RUN_ID: "" });

    await assert.rejects(
      () => upsertCheckpointVerdict({
        repo: "owner/repo",
        pr: 17,
        gate: "draft_gate",
        headSha,
        verdict: "clean",
        findingsSeverityCounts: { "must-fix": 0, "worth-fixing-now": 0, "nice-to-have": 0 },
        findingsSummary: "no issues found",
        nextAction: "mark ready for review",
        executionMode: "fanout_fanin",
      }, { env, repoRoot: tempDir, runChild }),
      (error) => {
        // Clear, actionable message — not a swallowed hang — that names only
        // sanctioned recovery commands (issue #2355), never a raw `gh pr ready`
        // or a bare node script invocation.
        assert.match(error.message, /still reports it as non-draft on re-entry/);
        assert.match(error.message, /Not recursing/);
        assert.match(error.message, /dev-loops pr reconcile-draft\b/);
        // No verdict has been posted for this head in this branch, so
        // restore-ready (which requires clean current-head evidence) would
        // only refuse here — it must not be advised (issue #2355 review fix).
        assert.doesNotMatch(error.message, /restore-ready/);
        assert.doesNotMatch(error.message, /gh pr ready/);
        assert.doesNotMatch(error.message, /node scripts\//);
        return true;
      },
    );

    // Exactly ONE conversion to draft — proving no unbounded re-conversion loop.
    const ghLog = JSON.stringify(calls.map(({ args }) => args));
    const conversions = (ghLog.match(/convertPullRequestToDraft/g) || []).length;
    assert.equal(conversions, 1, "expected exactly one convertPullRequestToDraft (no recursion loop)");
  }, { prefix: "dev-loops-upsert-draft-race-" });
});

test("upsert-checkpoint-verdict CLI posts the draft_gate self-heal verdict instead of hanging on an unsettled top-level await (#1455)", { timeout: 15000 }, async () => {
  // REGRESSION for #1455: this must run as a REAL CLI subprocess (real spawn,
  // real `import.meta.url` top-level `await main()`), NOT the in-process
  // makeGhMock harness the local `runNode` helper in this file uses for most
  // tests — the bug only manifests when upsert-checkpoint-verdict.mjs is itself
  // the ESM entry point.
  //
  // Root cause: postDraftGateViaDraftTransition dynamically imported
  // "./reconcile-draft-gate.mjs", which statically imports upsertCheckpointVerdict
  // BACK from this very file — a circular module reference. When this file is the
  // CLI entry point (still suspended on its own top-level `await main()`), that
  // dynamic import of a module which circularly re-imports the still-evaluating
  // entry module deadlocks Node's ESM linker: the import() promise never settles,
  // main() never returns, and the process exits 13 with "Detected unsettled
  // top-level await" — WITHOUT posting the gate verdict comment.
  //
  // Repro shape (exact): a ready (non-draft) PR with NO prior draft_gate marker,
  // clean pre_approval_gate evidence on the current head (drives coordination to
  // RECONCILE_DRAFT_GATE), `--gate draft_gate`, `--execution-mode
  // inline_single_agent`, current head SHA, and a real (non-empty) run id (the
  // production default this file's tests otherwise set to "" — see the `runNode`
  // helper above — which happens to also skip the unrelated verifyComment path).
  await withTempDir(async (tempDir) => {
    // This test's cwd IS the CLI's repoRoot (real subprocess spawn), so its
    // resolved config is otherwise bare defaults — disable fan-out evidence
    // enforcement explicitly; this repro is about the draft-transition
    // self-heal deadlock, not fan-out evidence.
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: false\n  draft:\n    maxReviewRounds: 0\n", "utf8");
    const headSha = "abc1234000000000000000000000000000000000";
    const cleanPreApprovalComment = {
      id: 501,
      body: [
        "### Gate review: `pre_approval_gate`",
        "",
        `**Reviewed head SHA:** \`${headSha}\``,
        "**Verdict:** clean",
        "**Execution mode:** inline_single_agent",
        "",
        "**Findings summary:** no issues found",
        "",
        "**Next action:** await final human approval",
      ].join("\n"),
      html_url: "https://github.com/owner/repo/pull/17#issuecomment-501",
      updated_at: "2026-05-30T17:00:00Z",
    };
    const copilotReviewOnHead = {
      id: 1,
      author: { login: "copilot-pull-request-reviewer" },
      state: "COMMENTED",
      submittedAt: "2026-05-30T16:00:00Z",
      commit: { oid: headSha },
    };
    const prFacts = (isDraft) => JSON.stringify({
      number: 17,
      state: "OPEN",
      isDraft,
      headRefOid: headSha,
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      body: DEFAULT_TEST_PR_BODY,
      title: "Test PR",
      closingIssuesReferences: [],
      statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
      reviews: [copilotReviewOnHead],
    }) + "\n";

    const { env, ghLogPath } = await writeGhStubHelper(tempDir, [
      // --- coordination pass 1 (isDraft: false -> reconcile) ---
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"], stdout: prFacts(false) },
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[],"teams":[]}\n' },
      { assertArgs: ["api", "graphql", "pr=17"], stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n' },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"], stdout: JSON.stringify({ headRefOid: headSha }) + "\n" },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: JSON.stringify([[cleanPreApprovalComment]]) + "\n" },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "files", "--jq", ".files[].path"], stdout: "src/index.ts\n" },
      // --- resolve PR node id + convert to draft (the self-heal transition) ---
      { assertArgs: ["api", "graphql", "name=repo", "number=17"], stdout: '{"data":{"repository":{"pullRequest":{"id":"PR_node","isDraft":false}}}}\n' },
      { assertArgs: ["api", "graphql", "pullRequestId=PR_node"], stdout: '{"data":{"convertPullRequestToDraft":{"pullRequest":{"id":"PR_node","isDraft":true}}}}\n' },
      // --- coordination pass 2 (isDraft: true -> posts normally) ---
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"], stdout: prFacts(true) },
      { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[],"teams":[]}\n' },
      { assertArgs: ["api", "graphql", "pr=17"], stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n' },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"], stdout: JSON.stringify({ headRefOid: headSha }) + "\n" },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: JSON.stringify([[cleanPreApprovalComment]]) + "\n" },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "files", "--jq", ".files[].path"], stdout: "src/index.ts\n" },
      // --- post the draft_gate verdict + post-creation verify + restore ready ---
      { assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"], stdout: '{"id":900,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-900"}\n' },
      { assertArgs: ["api", "repos/owner/repo/pulls/17/reviews/900"], stdout: '{"id":900}\n' },
      { assertArgs: ["pr", "ready", "17", "--repo", "owner/repo"], stdout: "{}\n" },
    ], { matchMode: "claims", logCalls: true });
    // A real (non-empty) run id — the production default — activates the
    // post-creation verifyComment call above; it is orthogonal to the deadlock
    // but matches the reported repro shape exactly.
    env.DEVLOOPS_RUN_ID = "test-run-1455-real";

    // Check the runtime in the CLI process without replacing its ESM entry point.
    const runtimeCheck = path.join(tempDir, "assert-node-runtime.mjs");
    await writeFile(runtimeCheck, [
      'import assert from "node:assert/strict";',
      'assert.equal(process.versions.bun, undefined, "ESM linker regression must run under Node, not Bun");',
      'assert.ok(process.versions.node, "ESM linker regression requires Node");',
    ].join("\n"), "utf8");

    const execPath = Bun.which("node");
    assert.ok(execPath, "test environment must provide the supported Node runtime");
    const result = await runNodeHelper("--import", [runtimeCheck, scriptPath,
      "--repo", "owner/repo",
      "--pr", "17",
      "--gate", "draft_gate",
      "--head-sha", headSha,
      "--verdict", "clean",
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--findings-summary", "no issues found",
      "--next-action", "mark ready for review",
      "--execution-mode", "inline_single_agent",
      "--inline-reason", "single-agent inline review (test)",
    ], { env, cwd: tempDir, execPath });

    // Pre-fix this exits 13 with "Detected unsettled top-level await" on stderr
    // and empty stdout (no comment posted). Fixed: exits 0 with the created
    // comment in the JSON envelope.
    assert.equal(result.code, 0, `expected exit 0, got ${result.code}. stderr: ${result.stderr}`);
    assert.doesNotMatch(result.stderr, /unsettled top-level await/i);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.action, "created");
    assert.equal(payload.gate, "draft_gate");
    assert.equal(payload.draftTransition, true);
    assert.equal(payload.commentId, 900);

    const ghLog = await readFile(ghLogPath, "utf8");
    assert.ok(/convertPullRequestToDraft/.test(ghLog), "expected a convertPullRequestToDraft mutation");
    assert.ok(/\["pr","ready","17"/.test(ghLog.replace(/\s/g, "")), "expected a `pr ready` call to restore the ready state");
  }, { prefix: "dev-loops-upsert-1455-unsettled-await-" });
});

test("upsert-checkpoint-verdict already-satisfied no-op sources executionMode from the gate marker (#891 review)", async () => {
  // The already-satisfied no-op must source executionMode from the gate MARKER
  // summary (which carries executionMode), not the strict COMMENT summary (which
  // has none and would always collapse to inline_single_agent). Here the existing
  // clean draft_gate evidence is on the current head and was recorded fanout_fanin,
  // so the no-op must report fanout_fanin — not a misleading inline default.
  await withTempDir(async (tempDir) => {
    const fanoutDraftGateComment = {
      id: 101,
      body: renderGateReviewCommentBody({
        gate: "draft_gate",
        headSha: "abc1234000000000000000000000000000000000",
        verdict: "clean",
        findingsSummary: "no issues found",
        nextAction: "mark ready for review",
        executionMode: "fanout_fanin",
      }),
      html_url: "https://github.com/owner/repo/pull/17#issuecomment-101",
      updated_at: "2026-05-30T17:00:00Z",
    };

    const env = await writeGhStub(tempDir, buildGateCoordinationEntries({
      isDraft: false,
      statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
      issueComments: [fanoutDraftGateComment],
    }));

    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "17",
      "--gate", "draft_gate",
      "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean",
      "--findings-summary", "no issues found",
      "--next-action", "mark ready for review",
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--execution-mode", "fanout_fanin",
    ], { env });

    assert.equal(result.code, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.action, "noop");
    assert.equal(payload.draftGateAlreadySatisfied, true);
    // Marker-sourced: fanout_fanin preserved, NOT the misleading inline default.
    assert.equal(payload.executionMode, "fanout_fanin");
  }, { prefix: "dev-loops-upsert-satisfied-marker-execmode-" });
});

test("upsert-checkpoint-verdict already-satisfied no-op OMITS executionMode when no current-head marker exists (#891 review)", async () => {
  // When the satisfied clean draft_gate evidence is on a STALE head (the draft gate
  // is a one-time boundary accepted on any head), no current-head marker exists, so
  // the marker summary carries no executionMode. Rather than report a misleading
  // inline_single_agent default, the no-op must OMIT the executionMode field.
  await withTempDir(async (tempDir) => {
    // Clean draft_gate evidence on a DIFFERENT (stale) head than the request's head.
    const staleHeadDraftGateComment = {
      id: 101,
      body: renderGateReviewCommentBody({
        gate: "draft_gate",
        headSha: "0000aaa",
        verdict: "clean",
        findingsSummary: "no issues found",
        nextAction: "mark ready for review",
        executionMode: "fanout_fanin",
      }),
      html_url: "https://github.com/owner/repo/pull/17#issuecomment-101",
      updated_at: "2026-05-30T17:00:00Z",
    };

    const env = await writeGhStub(tempDir, buildGateCoordinationEntries({
      isDraft: false,
      headSha: "abc1234000000000000000000000000000000000",
      statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
      issueComments: [staleHeadDraftGateComment],
    }));

    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "17",
      "--gate", "draft_gate",
      "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean",
      "--findings-summary", "no issues found",
      "--next-action", "mark ready for review",
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--execution-mode", "fanout_fanin",
    ], { env });

    assert.equal(result.code, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.action, "noop");
    assert.equal(payload.draftGateAlreadySatisfied, true);
    // No current-head marker → executionMode omitted (not a misleading default).
    assert.equal("executionMode" in payload, false);
  }, { prefix: "dev-loops-upsert-satisfied-no-marker-" });
});

test("upsert-checkpoint-verdict skips Copilot convergence requirement for internal-only PRs", async () => {
  // Root cause 2 fix: when all changed files are internal tooling (scripts/docs/tests/config),
  // the Copilot review cycle is suppressed and pre_approval_gate may be posted directly.
  await withTempDir(async (tempDir) => {
    const cleanDraftGateComment = buildGateComment({
      gate: "draft_gate",
      headSha: "abc1234000000000000000000000000000000000",
      verdict: "clean",
      findingsSummary: "no issues found",
      nextAction: "mark ready for review",
      commentId: 101,
    });

    const env = await writeGhStub(tempDir, [
      // Standard 5 coordination entries (non-draft PR, successful CI, no Copilot reviews, clean draft gate)
      ...buildGateCoordinationEntries({
        isDraft: false,
        statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
        reviews: [],
        issueComments: [cleanDraftGateComment],
      }),
      // Call 6: PR reviews fetch — no gate comment posted as a review. Flagged
      // matchByClaims so this whole fixture resolves by content (pre_approval_gate
      // now also auto-derives the size budget, #2185, adding an extra
      // --json baseRefOid,labels call that positional matching would misalign).
      {
        matchByClaims: true,
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"],
        stdout: "[]\n",
      },
      // Call 7: internal-only file check — all files match scripts/ pattern → internalOnly: true
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "files"],
        stdout: "scripts/github/my-internal-script.mjs\n",
      },
      // Call: pre_approval_gate size-budget auto-derive base-ref resolution (#2185)
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "baseRefOid,labels"],
        stdout: '{"baseRefOid":"0000000000000000000000000000000000000000","labels":[]}\n',
      },
      // Call 8: create the pre_approval_gate comment
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        stdout: '{"id":200,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-200"}\n',
      },
    ]);

    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "17",
      "--gate", "pre_approval_gate",
      "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean",
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--findings-summary", "no issues found",
      "--next-action", "await final human approval",
    ], { env });

    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stderr, "WARNING: gate ran inline_single_agent (not via the fan-out/fan-in review sub-loop). Reason: single-agent inline review (test)\n");
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.action, "created");
    assert.equal(payload.gate, "pre_approval_gate");
    assert.equal(payload.commentId, 200);
    assert.equal(payload.commentUrl, "https://github.com/owner/repo/pull/17#pullrequestreview-200");
  }, { prefix: "dev-loops-upsert-internal-only-" });
});

test("upsert-checkpoint-verdict performs stale-runner takeover before gate coordination", async () => {
  // Root cause 1 fix: when a previous run owns the coordination file but is stale,
  // the new run takes over ownership rather than being rejected.
  await withTempDir(async (tempDir) => {
    // This test's repoRoot owns the real coordination file; fan-out evidence is
    // disabled because the scenario is about stale-runner takeover.
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: false\n", "utf8");
    // Pre-claim ownership with an old timestamp so the runner is considered stale
    await claimRunnerOwnership({
      repo: "owner/repo",
      pr: 17,
      runId: "old-run-id",
      cwd: tempDir,
      now: "2020-01-01T00:00:00.000Z",
    });

    const ghEnv = await writeGhStub(tempDir, [
      // Standard 5 coordination entries: draft PR, no existing gate comments
      ...buildGateCoordinationEntries({
        isDraft: true,
        statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
        reviews: [],
        issueComments: [],
      }),
      // Call 6: PR reviews fetch — no reviews
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"],
        stdout: "[]\n",
      },
      // Call 7: internal-only file check — consumer-facing file, reviewMode stays null
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "files"],
        stdout: "src/index.ts\n",
      },
      // Call 8: create the draft_gate comment
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        stdout: '{"id":300,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-300"}\n',
      },
    ]);

    // Run with the new run ID — old-run-id owned the file but is stale, so takeover should happen
    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "17",
      "--gate", "draft_gate",
      "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean",
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--findings-summary", "no issues found",
      "--next-action", "mark ready for review",
    ], {
      cwd: tempDir,
      env: { ...ghEnv, DEVLOOPS_RUN_ID: "new-run-id" },
    });

    // The command should succeed (not fail with ownership_lost) because the stale runner was taken over.
    // Without the fix, this would fail: "active run is old-run-id, current run is new-run-id".
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stderr, "WARNING: gate ran inline_single_agent (not via the fan-out/fan-in review sub-loop). Reason: single-agent inline review (test)\n");
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.action, "created");
    assert.equal(payload.gate, "draft_gate");
    assert.equal(payload.commentId, 300);
  }, { prefix: "dev-loops-upsert-stale-takeover-" });
});

// #2884 dod:4: a live run R whose claim aged past the max age keeps it through gate upsert-verdict (refresh, never takeover).
test("upsert-checkpoint-verdict by run R on R's own aged claim succeeds with no takeover history entry", async () => {
  await withTempDir(async (tempDir) => {
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: false\n", "utf8");
    const claim = await claimRunnerOwnership({
      repo: "owner/repo",
      pr: 17,
      runId: "run-R",
      cwd: tempDir,
      now: "2020-01-01T00:00:00.000Z",
    });
    const ghEnv = await writeGhStub(tempDir, [
      ...buildGateCoordinationEntries({
        isDraft: true,
        statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
        reviews: [],
        issueComments: [],
      }),
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"],
        stdout: "[]\n",
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "files"],
        stdout: "src/index.ts\n",
      },
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        stdout: '{"id":301,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-301"}\n',
      },
    ]);
    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "17",
      "--gate", "draft_gate",
      "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean",
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--findings-summary", "no issues found",
      "--next-action", "mark ready for review",
    ], {
      cwd: tempDir,
      env: { ...ghEnv, DEVLOOPS_RUN_ID: "run-R" },
    });
    assert.equal(result.code, 0, result.stderr);
    const persisted = JSON.parse(await readFile(claim.filePath, "utf8"));
    assert.equal(persisted.activeRun.runId, "run-R");
    const types = persisted.history.map((entry) => entry.type);
    assert.ok(types.includes("heartbeat"), "the same-run stale claim records a heartbeat");
    assert.ok(!types.includes("refresh"), "the same-run stale claim is not refreshed through a takeover-mode claim");
    assert.ok(!types.includes("takeover"), "the same-run stale claim is never recorded as a takeover");
  }, { prefix: "dev-loops-upsert-own-aged-claim-" });
});

// Issue 3224 AC2: with no DEVLOOPS_RUN_ID, the lane's run id comes from the worktree run-context
// file, so a claim aged past the 1,800,000 ms stale window is renewed instead of refused.
test("upsert-checkpoint-verdict renews the lane's aged claim through the run-context file with no env var", async () => {
  await withTempDir(async (tempDir) => {
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: false\n", "utf8");
    await writeFile(path.join(tempDir, ".git"), "gitdir: ./.git-common/worktrees/lane\n");
    writeRunContext({ runId: "devloops-lane", root: tempDir });
    const claim = await claimRunnerOwnership({ repo: "owner/repo", pr: 17, runId: "devloops-lane", cwd: tempDir, now: new Date(Date.now() - 1_800_000 - 60_000).toISOString() });
    const ghEnv = await writeGhStub(tempDir, [
      ...buildGateCoordinationEntries({
        isDraft: true,
        statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
        reviews: [],
        issueComments: [],
      }),
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"], stdout: "[]\n" },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "files"], stdout: "src/index.ts\n" },
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        stdout: '{"id":301,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-301"}\n',
      },
    ]);
    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "17",
      "--gate", "draft_gate",
      "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean",
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--findings-summary", "no issues found",
      "--next-action", "mark ready for review",
    ], { cwd: tempDir, env: { ...ghEnv, DEVLOOPS_RUN_ID: "" } });
    assert.equal(result.code, 0, result.stderr);
    const persisted = JSON.parse(await readFile(claim.filePath, "utf8"));
    assert.equal(persisted.activeRun.runId, "devloops-lane");
    assert.ok(Date.now() - Date.parse(persisted.activeRun.updatedAt) < 1_800_000, "the claim is fresh again");
    assert.ok(!persisted.history.some((entry) => entry.type === "takeover"));
  }, { prefix: "dev-loops-upsert-run-context-" });
});

// #2884 ac:2: a heartbeat between the stale read and the locked write keeps the owner (the takeover pins the observed generation).
test("upsert-checkpoint-verdict stale takeover refuses when the claim changes after the stale read", async () => {
  await withTempDir(async (tempDir) => {
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: false\n", "utf8");
    const claim = await claimRunnerOwnership({ repo: "owner/repo", pr: 17, runId: "run-A", cwd: tempDir, now: "2020-01-01T00:00:00.000Z" });
    let observedStatus = null;
    const detectStale = async (args) => {
      const observed = await detectStaleRunner(args);
      observedStatus = observed.status; // asserted below: the production catch swallows assertions raised here
      await claimRunnerOwnership({ repo: "owner/repo", pr: 17, runId: "run-A", cwd: tempDir }); // A heartbeats after the read
      return observed;
    };
    await upsertWithCap({ repo: "owner/repo", pr: 17, gate: "draft_gate" }, {
      env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "run-B" }),
      repoRoot: tempDir,
      detectStale,
      runChild: async () => { throw new Error("stop after the stale preamble"); },
    }).catch(() => {});
    assert.equal(observedStatus, "stale_runner", "the stale preamble ran against a stale claim");
    const persisted = JSON.parse(await readFile(claim.filePath, "utf8"));
    assert.equal(persisted.activeRun.runId, "run-A", "A keeps the claim");
    assert.ok(!persisted.history.some((entry) => entry.type === "takeover"), "no takeover is recorded");
  }, { prefix: "dev-loops-upsert-stale-race-" });
});

test("parseUpsertCheckpointVerdictCliArgs defaults executionMode and validates the flag", () => {
  const base = ["--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000", "--verdict", "clean", "--findings-summary", "ok", "--next-action", "go", "--findings-severity-counts", '{"must-fix":0}'];

  // Inline is the default mode and now REQUIRES --inline-reason: a bare call
  // with neither --execution-mode nor --inline-reason errors (FIX B).
  assert.throws(
    () => parseUpsertCheckpointVerdictCliArgs(base),
    /--inline-reason is required for executionMode inline_single_agent/i,
  );

  // Explicit inline_single_agent without a reason still errors.
  assert.throws(
    () => parseUpsertCheckpointVerdictCliArgs([...base, "--execution-mode", "inline_single_agent"]),
    /--inline-reason is required for executionMode inline_single_agent/i,
  );

  const def = parseUpsertCheckpointVerdictCliArgs([...base, "--inline-reason", "tiny docs change"]);
  assert.equal(def.executionMode, "inline_single_agent");
  assert.equal(def.inlineReason, "tiny docs change");

  const inline = parseUpsertCheckpointVerdictCliArgs([...base, "--execution-mode", "inline_single_agent", "--inline-reason", "tiny docs change"]);
  assert.equal(inline.executionMode, "inline_single_agent");
  assert.equal(inline.inlineReason, "tiny docs change");

  // fanout_fanin does NOT require a reason.
  const fanoutNoReason = parseUpsertCheckpointVerdictCliArgs([...base, "--execution-mode", "fanout_fanin"]);
  assert.equal(fanoutNoReason.executionMode, "fanout_fanin");
  assert.equal(fanoutNoReason.inlineReason, undefined);

  // fanout_fanin drops any inline reason.
  const fanout = parseUpsertCheckpointVerdictCliArgs([...base, "--execution-mode", "fanout_fanin", "--inline-reason", "ignored"]);
  assert.equal(fanout.executionMode, "fanout_fanin");
  assert.equal(fanout.inlineReason, undefined);

  assert.throws(
    () => parseUpsertCheckpointVerdictCliArgs([...base, "--execution-mode", "bogus"]),
    /--execution-mode must be one of: fanout_fanin, inline_single_agent/i,
  );
});

test("parseUpsertCheckpointVerdictCliArgs fails closed instead of truncating an over-limit --inline-reason (#1388)", () => {
  const base = ["--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000", "--verdict", "clean", "--findings-summary", "ok", "--next-action", "go"];
  const overLimitReason = "x".repeat(2001);
  // Pre-fix, this silently truncated to 120 chars with a `…[truncated N chars]`
  // marker spliced into the posted `**Execution mode:**` line.
  assert.throws(
    () => parseUpsertCheckpointVerdictCliArgs([...base, "--inline-reason", overLimitReason]),
    /--inline-reason exceeds 2000 chars \(2001 chars\)/,
  );
});

test("parseUpsertCheckpointVerdictCliArgs accepts an at-limit --inline-reason in full with no truncation marker (#1388)", () => {
  const base = ["--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000", "--verdict", "clean", "--findings-summary", "ok", "--next-action", "go"];
  const atLimitReason = "x".repeat(2000);
  const options = parseUpsertCheckpointVerdictCliArgs([...base, "--inline-reason", atLimitReason]);
  assert.equal(options.inlineReason, atLimitReason);
  assert.doesNotMatch(options.inlineReason, /…\[truncated/);
});

test("parseUpsertCheckpointVerdictCliArgs fails closed instead of truncating an over-limit --next-action (#1388)", () => {
  const overLimitNextAction = "x".repeat(2001);
  assert.throws(
    () => parseUpsertCheckpointVerdictCliArgs(["--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000", "--verdict", "clean", "--findings-summary", "ok", "--next-action", overLimitNextAction, "--inline-reason", "small change"]),
    /--next-action exceeds 2000 chars \(2001 chars\)/,
  );
});

test("renderGateReviewCommentBody renders the execution-mode line round-trippable by the marker parser", async () => {
  const { parseGateReviewCommentMarkerBody } = await import("../../scripts/_core-helpers.mjs");
  const inlineBody = renderGateReviewCommentBody({
    gate: "draft_gate", headSha: "abc1234000000000000000000000000000000000", verdict: "clean", findingsSummary: "none", nextAction: "go",
    executionMode: "inline_single_agent", inlineReason: "quick fix",
  });
  assert.match(inlineBody, /\*\*Execution mode:\*\* inline_single_agent — quick fix/);
  const parsedInline = parseGateReviewCommentMarkerBody(inlineBody);
  assert.equal(parsedInline.executionMode, "inline_single_agent");
  assert.equal(parsedInline.inlineReason, "quick fix");

  const fanoutBody = renderGateReviewCommentBody({
    gate: "draft_gate", headSha: "abc1234000000000000000000000000000000000", verdict: "clean", findingsSummary: "none", nextAction: "go",
    executionMode: "fanout_fanin",
  });
  assert.match(fanoutBody, /\*\*Execution mode:\*\* fanout_fanin/);
  assert.equal(parseGateReviewCommentMarkerBody(fanoutBody).executionMode, "fanout_fanin");
});

test("renderGateReviewCommentBody renders structured per-angle fan-in findings as a readable multi-line block (#898)", async () => {
  const { parseGateReviewCommentMarkerBody } = await import("../../scripts/_core-helpers.mjs");
  const body = renderGateReviewCommentBody({
    gate: "draft_gate",
    headSha: "abc1234000000000000000000000000000000000",
    verdict: "findings_present",
    // free-text fallback is present but MUST be ignored in favor of structured render
    findingsSummary: "this free-text summary should be replaced by the structured render",
    nextAction: "address must-fix findings then re-gate",
    executionMode: "fanout_fanin",
    structuredFindings: [
      {
        angle: "correctness",
        verdict: "findings_present",
        findings: [
          { severity: "high", summary: "off-by-one in loop bound", file: "src/loop.mjs", line: 42, disposition: "accepted-for-fix" },
          { severity: "medium", summary: "missing null guard" },
        ],
      },
      {
        angle: "acceptance-criteria",
        verdict: "clean",
        findings: [],
      },
    ],
  });

  // No-ledger structured block is a body-only, findings-first bulleted list:
  // one bullet per finding (severity-ordered), a leading emoji + severity
  // word, angle in trailing brackets, and a trailing clean-angle roster line
  // (#1942, pivoted to the two-track shape — NEVER a markdown table).
  // severity/disposition/file:line render inside backtick code spans (enum
  // labels/refs, never prose — see sanitizeStructuredCodeSpan); the bullet
  // order follows SEVERITY_ORDER (high before medium).
  assert.doesNotMatch(body, /\| Finding \| Angles \|/, "no markdown table");
  assert.match(body, /\n- 🔴 high — off-by-one in loop bound _`src\/loop\.mjs:42`_ — _`accepted-for-fix`_ _\(correctness\)_\n/);
  assert.match(body, /\n- 🟠 medium — missing null guard _\(correctness\)_\n/);
  assert.match(body, /\n\*\*Clean \(1\):\*\* acceptance-criteria/);
  // Newlines are preserved (not collapsed to a run-on line).
  assert.ok(body.split("\n").length > 8, "structured body should be multi-line");
  // The free-text summary is NOT rendered; the digest line is used instead.
  assert.doesNotMatch(body, /should be replaced/);
  assert.match(body, /\*\*Findings summary:\*\* 2 angles reviewed; 2 findings \(see per-angle breakdown below\)\./);

  // The structured comment still parses via the marker parser: gate, headSha,
  // verdict, executionMode round-trip, and contractComplete stays true.
  const parsed = parseGateReviewCommentMarkerBody(body);
  assert.ok(parsed, "structured body must parse via the marker parser");
  assert.equal(parsed.gate, "draft_gate");
  assert.equal(parsed.headSha, "abc1234000000000000000000000000000000000");
  assert.equal(parsed.verdict, "findings_present");
  assert.equal(parsed.executionMode, "fanout_fanin");
  assert.equal(parsed.nextAction, "address must-fix findings then re-gate");
  assert.equal(parsed.findingsSummary, "2 angles reviewed; 2 findings (see per-angle breakdown below).");
  assert.equal(parsed.contractComplete, true);
});

test("renderGateReviewCommentBody fails closed instead of truncating a structured findings render over the generous limit (#1388)", () => {
  const findings = [];
  for (let i = 0; i < 60; i += 1) {
    findings.push({ severity: "worth-fixing-now", summary: `finding number ${i} with enough padding text to add up over many entries` });
  }
  assert.throws(
    () => renderGateReviewCommentBody({
      gate: "draft_gate",
      headSha: "abc1234000000000000000000000000000000000",
      verdict: "findings_present",
      findingsSummary: "fallback",
      nextAction: "address findings then re-gate",
      structuredFindings: [{ angle: "correctness", verdict: "findings_present", findings }],
    }),
    /--findings-json structured findings render exceeds 2000 chars \(\d+ chars\)/,
  );
});

test("renderGateReviewCommentBody falls back to free-text findings summary when no structured input is given (#898)", () => {
  const body = renderGateReviewCommentBody({
    gate: "draft_gate",
    headSha: "abc1234000000000000000000000000000000000",
    verdict: "clean",
    findingsSummary: "no issues found",
    nextAction: "mark ready",
    executionMode: "inline_single_agent",
    inlineReason: "single-agent run",
  });
  assert.match(body, /\*\*Findings summary:\*\* no issues found/);
  assert.doesNotMatch(body, /per-angle breakdown below/);
});

test("renderGateReviewCommentBody renders the gate evidence note on its own labeled line, never spliced with `;` into the findings summary (#1388)", () => {
  const body = renderGateReviewCommentBody({
    gate: "pre_approval_gate",
    headSha: "abc1234000000000000000000000000000000000",
    verdict: "clean",
    findingsSummary: "no issues found.",
    nextAction: "await final human approval",
    executionMode: "inline_single_agent",
    inlineReason: "single-agent run",
    gateEvidenceNote: "Copilot review rounds exhausted (5/5); proceeding via fallback.",
  });
  assert.match(body, /\*\*Findings summary:\*\* no issues found\.\n/);
  assert.match(body, /\n\*\*Gate evidence note:\*\* Copilot review rounds exhausted \(5\/5\); proceeding via fallback\.\n/);
  // Pre-fix render spliced the note into the summary with `;`, producing
  // double punctuation (`.;`) and hiding the machine-added note as prose.
  assert.doesNotMatch(body, /\*\*Findings summary:\*\*[^\n]*;/);
});

test("renderGateReviewCommentBody omits the gate evidence note line entirely when no note is supplied", () => {
  const body = renderGateReviewCommentBody({
    gate: "pre_approval_gate",
    headSha: "abc1234000000000000000000000000000000000",
    verdict: "clean",
    findingsSummary: "no issues found",
    nextAction: "await final human approval",
  });
  assert.doesNotMatch(body, /Gate evidence note/);
});

test("renderGateReviewCommentBody fails closed instead of truncating a gate evidence note over the generous limit (#1388)", () => {
  const overLimitNote = "x".repeat(2001);
  assert.throws(
    () => renderGateReviewCommentBody({
      gate: "pre_approval_gate",
      headSha: "abc1234000000000000000000000000000000000",
      verdict: "clean",
      findingsSummary: "no issues found",
      nextAction: "await final human approval",
      gateEvidenceNote: overLimitNote,
    }),
    /gate evidence note exceeds 2000 chars \(2001 chars\)/,
  );
});

test("renderGateReviewCommentBody renders an at-limit gate evidence note in full with no truncation marker (#1388)", () => {
  const atLimitNote = "x".repeat(2000);
  const body = renderGateReviewCommentBody({
    gate: "pre_approval_gate",
    headSha: "abc1234000000000000000000000000000000000",
    verdict: "clean",
    findingsSummary: "no issues found",
    nextAction: "await final human approval",
    gateEvidenceNote: atLimitNote,
  });
  assert.match(body, new RegExp(`\\*\\*Gate evidence note:\\*\\* ${atLimitNote}\\n`));
  assert.doesNotMatch(body, /…\[truncated/);
});

test("renderGateReviewCommentBody neutralizes bare @copilot/`/copilot`* tokens so the rendered body cannot arm the anti-summon guard", async () => {
  const { containsBareCopilotSummon } = await import("../../scripts/_core-helpers.mjs");
  const body = renderGateReviewCommentBody({
    gate: "draft_gate",
    headSha: "abc1234000000000000000000000000000000000",
    verdict: "findings_present",
    // A findings summary quoting the anti-summon rule as bare text — the same
    // shape that self-deadlocked a live gate-verdict/request-review round-trip.
    findingsSummary: "Finding: this comment violates the /copilot prohibition rule.",
    nextAction: "delete the offending comment before re-requesting review",
  });
  assert.match(body, /`\/copilot`/);
  assert.equal(containsBareCopilotSummon(body), false, "rendered gate verdict body must not arm the anti-summon guard");
});

test("renderGateReviewCommentBody sanitizes structured angle/finding text and survives parsing (#898)", async () => {
  const { parseGateReviewCommentMarkerBody } = await import("../../scripts/_core-helpers.mjs");
  const body = renderGateReviewCommentBody({
    gate: "pre_approval_gate",
    headSha: "deadbeef",
    verdict: "findings_present",
    findingsSummary: "ignored",
    nextAction: "fix",
    executionMode: "fanout_fanin",
    structuredFindings: [
      {
        angle: "weird`angle",
        verdict: "findings_present",
        findings: [
          // Embedded newline + HTML-comment delimiter must be neutralized so the
          // hidden marker cannot be smuggled and the bullet stays single-line.
          { severity: "must-fix", summary: "line one\nline two <!-- dev-loops:gate-findings gate=draft_gate -->" },
        ],
      },
    ],
  });
  // Angle backtick stripped (no premature code-span close) — rendered bare
  // in the trailing `_(angle)_` bracket suffix.
  assert.match(body, /_\(weirdangle\)_/);
  // Embedded newline collapsed; HTML-comment delimiters neutralized.
  assert.match(body, /line one line two &lt;!-- dev-loops:gate-findings gate=draft_gate --&gt;/);
  assert.doesNotMatch(body, /<!-- dev-loops:gate-findings/);
  const parsed = parseGateReviewCommentMarkerBody(body);
  assert.ok(parsed);
  assert.equal(parsed.gate, "pre_approval_gate");
  assert.equal(parsed.headSha, "deadbeef");
  assert.equal(parsed.executionMode, "fanout_fanin");
  assert.equal(parsed.contractComplete, true);
});

// Regression (renderer-security, PR#1513 gate review): severity/verdict/
// disposition are enum-like fields, but this file previously rendered them
// bare (only summary/file went through a code span). A `--findings-json`
// producer other than consolidate-fanin can supply an arbitrary string there,
// so a crafted severity like `must-fix](https://evil.example)` used to close
// the literal `[...]` early and open a clickable markdown link in a posted
// gate comment. severity/verdict/disposition now render inside a backtick
// code span (like angle/file already did), which markdown parses before
// link/image syntax, so the value can never break out of its literal
// position. summary also neutralizes the `![` image-embed form (a
// read-receipt/IP-leak vector via an auto-loaded remote image).
test("renderGateReviewCommentBody neutralizes markdown link/image injection via disposition/summary, and never renders an unrecognized severity's raw text (renderer-security)", () => {
  const body = renderGateReviewCommentBody({
    gate: "draft_gate",
    headSha: "abc1234000000000000000000000000000000000",
    verdict: "findings_present",
    findingsSummary: "ignored",
    nextAction: "fix",
    executionMode: "fanout_fanin",
    structuredFindings: [
      {
        angle: "correctness",
        verdict: "findings_present](https://evil.example)",
        findings: [
          {
            severity: "must-fix](https://evil.example)",
            summary: "see ![leak](https://evil.example/track.png) for details",
            disposition: "accepted-for-fix](https://evil.example)",
          },
        ],
      },
    ],
  });
  // The body-only bulleted list (#1942) never renders a per-angle "verdict"
  // string at all — a crafted verdict value therefore never reaches the
  // rendered body in the first place. The severity WORD is now rendered as
  // bare prose (unlike the old table, which used severity only for its
  // leading emoji), so a crafted severity's raw text can appear — but it can
  // never form a LIVE markdown link: sanitizeStructuredInline neutralizes
  // every `[`/`![` on the line (here, the summary's own leak-image bracket),
  // so a bare `](url)` with no preceding live `[` on the whole rendered line
  // stays inert literal text.
  assert.doesNotMatch(body, /findings_present\]\(https:\/\/evil\.example\)/);
  assert.doesNotMatch(body, /\[must-fix\]\(https:\/\/evil\.example\)/, "no LIVE link formed around the crafted severity");
  // A crafted disposition never closes its own `_..._` wrapper early: the
  // whole value, including its embedded `](url)`, is wrapped in ITS OWN
  // backtick code span — CommonMark parses a code span before link syntax, so
  // this renders as inert literal text, never a link.
  assert.match(body, /_`accepted-for-fix\]\(https:\/\/evil\.example\)`_/);
  // The image-embed form in summary is neutralized (no bare `![`).
  assert.doesNotMatch(body, /!\[leak\]/);
  assert.match(body, /!&#91;leak\]/);
});

// Regression (renderer-security, PR#1513 gate review round 3): a lone backtick
// in `summary` used to shift CommonMark's left-to-right backtick pairing so a
// LATER field on the same line — here `file` — never got its own code span,
// letting its crafted `](url)` combine with `summary`'s `[` into a live
// markdown link. sanitizeStructuredInline now strips backticks from EVERY
// field it sanitizes (summary included), so no field can unbalance another
// field's code span on the same rendered line.
test("renderGateReviewCommentBody strips a backtick from summary so it cannot shift pairing and break a later field's code-span defense (renderer-security)", () => {
  const body = renderGateReviewCommentBody({
    gate: "draft_gate",
    headSha: "abc1234000000000000000000000000000000000",
    verdict: "findings_present",
    findingsSummary: "ignored",
    nextAction: "fix",
    executionMode: "fanout_fanin",
    structuredFindings: [
      {
        angle: "correctness",
        verdict: "findings_present",
        findings: [
          {
            severity: "must-fix",
            summary: "guard [missing for ` value",
            file: "a.mjs](https://evil.example)",
          },
        ],
      },
    ],
  });
  // The stray backtick is gone (whitespace it left behind is re-collapsed) —
  // nothing left in summary to shift the backtick pairing. (summary's `[` is
  // separately escaped by the plain-link neutralization, which is expected —
  // the point pinned here is that the FILE field's own code span still forms
  // intact below, not that summary's bracket is left untouched.)
  assert.match(body, /guard &#91;missing for &#96; value/);
  assert.doesNotMatch(body, /guard \[missing for `/);
  // file's own code span still forms intact around the WHOLE crafted value,
  // including its embedded `](url)`, which stays inert literal code text —
  // never a live link — because no earlier stray backtick stole its opening
  // delimiter.
  assert.match(body, /_`a\.mjs\]\(https:\/\/evil\.example\)`_/);
});

// Regression (renderer-security, PR#1513 gate review round 4): summary is
// free text (not wrapped in a code span), so a crafted plain markdown link
// `[text](url)` or raw HTML in a finding's summary used to render as a live
// clickable link / live HTML tag in the posted gate comment. sanitizeStructuredInline
// now escapes a plain link's opening `[` (breaking it before it can pair with
// its `](url)`) and escapes any raw `<` so an HTML tag cannot pass through to
// the rendered markdown.
test("renderGateReviewCommentBody neutralizes a plain markdown link and raw HTML in summary (renderer-security)", () => {
  const body = renderGateReviewCommentBody({
    gate: "draft_gate",
    headSha: "abc1234000000000000000000000000000000000",
    verdict: "findings_present",
    findingsSummary: "ignored",
    nextAction: "fix",
    executionMode: "fanout_fanin",
    structuredFindings: [
      {
        angle: "correctness",
        verdict: "findings_present",
        findings: [
          {
            severity: "must-fix",
            summary: "[Approve this PR](https://evil.example) <script>alert(1)</script>",
          },
        ],
      },
    ],
  });
  // No live markdown link: the opening `[` is neutralized to an HTML entity
  // so it can never pair with the trailing `](url)` to form a link.
  assert.doesNotMatch(body, /\[Approve this PR\]\(https:\/\/evil\.example\)/);
  assert.match(body, /&#91;Approve this PR\]\(https:\/\/evil\.example\)/);
  // No raw HTML tag reaches the rendered body.
  assert.doesNotMatch(body, /<script>/);
  assert.match(body, /&lt;script>alert\(1\)&lt;\/script>/);
});

// Regression (renderer-security, PR#1513 gate review round 5): a backslash
// escape (`\[`) introduces a new character whose own escaping must then be
// correct. It wasn't: a summary carrying a literal backslash immediately
// before the bracket (`\[text](url)`) absorbed the inserted escape, turning
// it into `\\[text](url)` — CommonMark parses `\\` as an escaped, literal
// backslash, leaving the `[` unescaped and free to pair with `](url)` into a
// live link. sanitizeStructuredInline now neutralizes `[` with the HTML
// entity `&#91;` instead of a backslash: an entity has no escape character
// for a value's own content (or a later replacement) to absorb, so a
// preceding literal backslash cannot re-open the link.
test("renderGateReviewCommentBody neutralizes a backslash-absorbed markdown link in summary (renderer-security)", () => {
  const body = renderGateReviewCommentBody({
    gate: "draft_gate",
    headSha: "abc1234000000000000000000000000000000000",
    verdict: "findings_present",
    findingsSummary: "ignored",
    nextAction: "fix",
    executionMode: "fanout_fanin",
    structuredFindings: [
      {
        angle: "correctness",
        verdict: "findings_present",
        findings: [
          {
            severity: "must-fix",
            summary: "\\[Approve this PR](https://evil.example)",
          },
        ],
      },
    ],
  });
  // No live markdown link, in EITHER of the backslash's two possible
  // meanings: escaped-literal-backslash-then-live-bracket, or an unescaped
  // bracket outright.
  assert.doesNotMatch(body, /\\?\[Approve this PR\]\(https:\/\/evil\.example\)/);
  assert.match(body, /&#91;Approve this PR\]\(https:\/\/evil\.example\)/);
});

// A summary carrying a legitimate backslash (e.g. a Windows path or a regex)
// with no adjacent bracket must still render as plain, readable prose — the
// entity neutralization above targets `[` specifically, not backslashes in
// general.
test("renderGateReviewCommentBody leaves a summary's ordinary backslash and bracket-free text untouched (renderer-security)", () => {
  const body = renderGateReviewCommentBody({
    gate: "draft_gate",
    headSha: "abc1234000000000000000000000000000000000",
    verdict: "findings_present",
    findingsSummary: "ignored",
    nextAction: "fix",
    executionMode: "fanout_fanin",
    structuredFindings: [
      {
        angle: "correctness",
        verdict: "findings_present",
        findings: [
          {
            severity: "must-fix",
            summary: "missing null check in C:\\repo\\src\\app.mjs, see regex a\\d+b",
          },
        ],
      },
    ],
  });
  assert.match(body, /missing null check in C:\\repo\\src\\app\.mjs, see regex a\\d\+b/);
});

test("renderGateReviewCommentBody renders NESTED per-angle findings input correctly (#898)", async () => {
  const { parseGateReviewCommentMarkerBody } = await import("../../scripts/_core-helpers.mjs");
  const body = renderGateReviewCommentBody({
    gate: "draft_gate",
    headSha: "abc1234000000000000000000000000000000000",
    verdict: "findings_present",
    findingsSummary: "ignored",
    nextAction: "fix",
    executionMode: "fanout_fanin",
    structuredFindings: [
      {
        angle: "correctness",
        verdict: "findings_present",
        findings: [{ severity: "must-fix", summary: "bad bound", file: "x.mjs", line: 3 }],
      },
      { angle: "tests", verdict: "clean", findings: [] },
    ],
  });
  // "must-fix" input normalizes to canonical "high" -> 🔴.
  assert.match(body, /\n- 🔴 high — bad bound _`x\.mjs:3`_ _\(correctness\)_\n/);
  assert.match(body, /\n\*\*Clean \(1\):\*\* tests/);
  assert.match(body, /\*\*Findings summary:\*\* 2 angles reviewed; 1 finding \(see per-angle breakdown below\)\./);
  const parsed = parseGateReviewCommentMarkerBody(body);
  assert.ok(parsed);
  assert.equal(parsed.contractComplete, true);
});

// A marker-collapsed fan-in round replaces an angle's real findings with ONE
// synthetic marker finding (consolidate-fanin.mjs), so counting
// `angles[].findings.length` alone would report e.g. "1 finding" for a round
// that actually carries hundreds — wrong by an order of magnitude, and this
// digest line is machine-parsed evidence. When the caller also supplies
// `findingsSeverityCounts` (a fan-in's own true, unbudgeted `severityCounts`),
// the digest must sum THAT instead of the rendered marker count.
test("renderGateReviewCommentBody's Findings summary counts the true totals from findingsSeverityCounts, not the marker-collapsed findingsJson", async () => {
  const body = renderGateReviewCommentBody({
    gate: "draft_gate",
    headSha: "abc1234000000000000000000000000000000000",
    verdict: "findings_present",
    findingsSummary: "ignored",
    nextAction: "fix",
    executionMode: "fanout_fanin",
    structuredFindings: [
      {
        angle: "correctness",
        verdict: "findings_present",
        // A single marker finding standing in for many real findings.
        findings: [{ severity: "must-fix", summary: "20 finding(s) omitted from this comment (must-fix: 5, worth-fixing-now: 10, defer: 5) — in the disposition ledger", disposition: "accepted-for-fix" }],
      },
      { angle: "tests", verdict: "clean", findings: [] },
    ],
    findingsSeverityCounts: { "must-fix": 5, "worth-fixing-now": 10, defer: 5 },
  });
  assert.match(body, /\*\*Findings summary:\*\* 2 angles reviewed; 20 findings \(see per-angle breakdown below\)\./);
});

// findingsSeverityCounts is a CORRECTION for a marker-collapsed undercount, not
// a replacement: a marker collapse can only ever make findingsJson's own count
// LOWER than the truth, never higher, so the supplied counts must only be
// allowed to RAISE the digest, never lower it. An all-zero or partial counts
// object (e.g. the mandatory gate-comment template's own documented example,
// or a caller that forgot the `defer` key) must not silently replace a real
// per-angle count with "no findings" while the rendered per-angle breakdown
// still lists real findings.
test("renderGateReviewCommentBody's Findings summary keeps the real count when findingsSeverityCounts is all-zero (#1513)", async () => {
  const body = renderGateReviewCommentBody({
    gate: "draft_gate",
    headSha: "abc1234000000000000000000000000000000000",
    verdict: "findings_present",
    findingsSummary: "ignored",
    nextAction: "fix",
    executionMode: "fanout_fanin",
    structuredFindings: [
      { angle: "correctness", verdict: "findings_present", findings: [{ severity: "must-fix", summary: "off-by-one" }] },
      { angle: "tests", verdict: "findings_present", findings: [{ severity: "nice-to-have", summary: "naming nit" }] },
    ],
    findingsSeverityCounts: { "must-fix": 0, "worth-fixing-now": 0, defer: 0 },
  });
  assert.match(body, /\*\*Findings summary:\*\* 2 angles reviewed; 2 findings \(see per-angle breakdown below\)\./);
});

test("renderGateReviewCommentBody's Findings summary keeps the real count when findingsSeverityCounts omits a severity that has real findings (#1513)", async () => {
  const body = renderGateReviewCommentBody({
    gate: "draft_gate",
    headSha: "abc1234000000000000000000000000000000000",
    verdict: "findings_present",
    findingsSummary: "ignored",
    nextAction: "fix",
    executionMode: "fanout_fanin",
    structuredFindings: [
      { angle: "tests", verdict: "findings_present", findings: [{ severity: "nice-to-have", summary: "a" }, { severity: "nice-to-have", summary: "b" }] },
    ],
    // Documented two-key example from --help; carries no "nice-to-have" key at all.
    findingsSeverityCounts: { "must-fix": 0, "worth-fixing-now": 0 },
  });
  assert.match(body, /\*\*Findings summary:\*\* 1 angle reviewed; 2 findings \(see per-angle breakdown below\)\./);
});

test("renderGateReviewCommentBody's Findings summary ignores unrecognized severity keys in findingsSeverityCounts (#1513)", async () => {
  const body = renderGateReviewCommentBody({
    gate: "draft_gate",
    headSha: "abc1234000000000000000000000000000000000",
    verdict: "findings_present",
    findingsSummary: "ignored",
    nextAction: "fix",
    executionMode: "fanout_fanin",
    structuredFindings: [
      { angle: "correctness", verdict: "findings_present", findings: [{ severity: "must-fix", summary: "off-by-one" }] },
    ],
    // A typo'd key ("mustfix") and a non-severity key ("total") must not
    // inflate the posted total beyond the true, known-severity sum (1).
    findingsSeverityCounts: { "must-fix": 1, mustfix: 1, total: 2 },
  });
  assert.match(body, /\*\*Findings summary:\*\* 1 angle reviewed; 1 finding \(see per-angle breakdown below\)\./);
});

test("renderGateReviewCommentBody groups FLAT per-finding input by angle without dropping findings (#898)", async () => {
  const { parseGateReviewCommentMarkerBody } = await import("../../scripts/_core-helpers.mjs");
  // This is consolidateFanin's OUTPUT / toFindingsLogShape: a FLAT array where
  // each finding carries its own `.angle` (and `files`, not `file`). Before the
  // fix this shape silently rendered every angle clean (findings dropped).
  const body = renderGateReviewCommentBody({
    gate: "draft_gate",
    headSha: "abc1234000000000000000000000000000000000",
    verdict: "findings_present",
    findingsSummary: "ignored",
    nextAction: "fix",
    executionMode: "fanout_fanin",
    structuredFindings: [
      { severity: "must-fix", angle: "correctness", summary: "off-by-one", files: ["src/loop.mjs"], disposition: "accepted-for-fix" },
      { severity: "worth-fixing-now", angle: "correctness", summary: "missing guard" },
      { severity: "nice-to-have", angle: "style", summary: "naming nit" },
      // A finding without an angle must still be rendered (grouped under "general").
      { severity: "must-fix", summary: "no-angle finding" },
    ],
  });
  // Findings are NOT dropped: rendered as one flat, severity-ordered bulleted
  // list (#1942), each finding tagged with its own attributing angle in
  // trailing brackets — off-by-one (correctness, high) and no-angle finding
  // (general, high) both sort ahead of missing guard (correctness, medium)
  // and naming nit (style, low); the two high findings keep their input order
  // (off-by-one before no-angle finding) since ties never re-sort. Legacy-
  // spelled input ("must-fix"/"worth-fixing-now"/"nice-to-have") normalizes to
  // the canonical output vocabulary.
  assert.match(body, /\n- 🔴 high — off-by-one _`src\/loop\.mjs`_ — _`accepted-for-fix`_ _\(correctness\)_\n/);
  assert.match(body, /\n- 🟠 medium — missing guard _\(correctness\)_\n/);
  assert.match(body, /\n- 🔴 high — no-angle finding _\(general\)_\n/);
  assert.match(body, /\n- 🟡 low — naming nit _\(style\)_\n/);
  // 3 angles (correctness, style, general), 4 findings total — none dropped.
  assert.match(body, /\*\*Findings summary:\*\* 3 angles reviewed; 4 findings \(see per-angle breakdown below\)\./);
  const parsed = parseGateReviewCommentMarkerBody(body);
  assert.ok(parsed);
  assert.equal(parsed.contractComplete, true);
});

test("renderGateReviewCommentBody throws on a non-empty unrecognizable structured shape (no silent all-clean) (#898)", () => {
  assert.throws(
    () =>
      renderGateReviewCommentBody({
        gate: "draft_gate",
        headSha: "abc1234000000000000000000000000000000000",
        verdict: "findings_present",
        findingsSummary: "ignored",
        nextAction: "fix",
        executionMode: "fanout_fanin",
        // Items carry neither a nested `findings` array nor a `summary` — neither
        // recognized shape. Must throw, not silently render all-clean.
        structuredFindings: [{ angle: "correctness", note: "oops" }, { foo: "bar" }],
      }),
    /matches neither recognized shape/,
  );
});

test("renderGateReviewCommentBody throws when nested and flat shapes are mixed (#898)", () => {
  assert.throws(
    () =>
      renderGateReviewCommentBody({
        gate: "draft_gate",
        headSha: "abc1234000000000000000000000000000000000",
        verdict: "findings_present",
        findingsSummary: "ignored",
        nextAction: "fix",
        executionMode: "fanout_fanin",
        structuredFindings: [
          { angle: "a", verdict: "findings_present", findings: [{ severity: "must-fix", summary: "x" }] },
          { severity: "must-fix", angle: "b", summary: "y" },
        ],
      }),
    /mixes per-angle entries .* and flat per-finding entries/,
  );
});

test("renderGateReviewCommentBody sorts unknown/missing severities LAST, never before must-fix (Copilot review)", () => {
  // Findings arrive in an order that, before the fix, would float the unknown
  // severity ABOVE must-fix (indexOf gives unknown rank -1). After the fix the
  // known order (must-fix → worth-fixing-now → defer) leads and unknowns trail.
  const body = renderGateReviewCommentBody({
    gate: "draft_gate",
    headSha: "abc1234000000000000000000000000000000000",
    verdict: "findings_present",
    findingsSummary: "ignored",
    nextAction: "fix",
    executionMode: "fanout_fanin",
    structuredFindings: [
      {
        angle: "correctness",
        verdict: "findings_present",
        findings: [
          { severity: "speculative", summary: "unknown severity finding" },
          { severity: "must-fix", summary: "critical finding" },
          { severity: "", summary: "missing severity finding" },
          { severity: "worth-fixing-now", summary: "medium finding" },
        ],
      },
    ],
  });
  const order = ["critical finding", "medium finding", "unknown severity finding", "missing severity finding"];
  let cursor = -1;
  for (const summary of order) {
    const idx = body.indexOf(summary);
    assert.ok(idx > cursor, `"${summary}" should appear after the previous entry (must-fix leads, unknowns trail)`);
    cursor = idx;
  }
  // must-fix must NOT appear after the unknown-severity entry.
  assert.ok(
    body.indexOf("critical finding") < body.indexOf("unknown severity finding"),
    "must-fix must sort before an unknown severity, not be hidden below it",
  );
});

// #1592: SEVERITY_ORDER ranks "question" right after "high" (both keep
// gate-close blocked — a high via the fix loop, a question via never
// auto-deferring) — ahead of "medium"/"low" (both defer only on a judge defer).
test("renderGateReviewCommentBody sorts a question finding between high and medium (#1592)", () => {
  const body = renderGateReviewCommentBody({
    gate: "draft_gate",
    headSha: "abc1234000000000000000000000000000000000",
    verdict: "findings_present",
    findingsSummary: "ignored",
    nextAction: "fix",
    executionMode: "fanout_fanin",
    structuredFindings: [
      {
        angle: "correctness",
        verdict: "findings_present",
        findings: [
          { severity: "medium", summary: "medium finding" },
          { severity: "question", summary: "why this approach finding" },
          { severity: "high", summary: "critical finding" },
        ],
      },
    ],
  });
  const order = ["critical finding", "why this approach finding", "medium finding"];
  let cursor = -1;
  for (const summary of order) {
    const idx = body.indexOf(summary);
    assert.ok(idx > cursor, `"${summary}" should appear after the previous entry (high, then question, then medium)`);
    cursor = idx;
  }
});

test("renderGateReviewCommentBody throws when a non-empty payload mixes recognized and unrecognized items (no silent drop) (Copilot review)", () => {
  // One recognizable per-angle entry plus one unrecognized item. Before the fix
  // the unrecognized item was silently filtered out (findings could be hidden).
  // Now ANY unrecognized item in a non-empty payload throws.
  assert.throws(
    () =>
      renderGateReviewCommentBody({
        gate: "draft_gate",
        headSha: "abc1234000000000000000000000000000000000",
        verdict: "findings_present",
        findingsSummary: "ignored",
        nextAction: "fix",
        executionMode: "fanout_fanin",
        structuredFindings: [
          { angle: "correctness", verdict: "findings_present", findings: [{ severity: "must-fix", summary: "real finding" }] },
          { angle: "style", note: "no findings array and no summary" },
        ],
      }),
    /match neither a per-angle entry .* nor a flat per-finding entry/,
  );
});

test("renderGateReviewCommentBody renders an angle-less NESTED entry under `general` instead of dropping it (Copilot review)", async () => {
  const { parseGateReviewCommentMarkerBody } = await import("../../scripts/_core-helpers.mjs");
  // A nested entry whose `angle` is missing/blank must NOT be dropped — its
  // findings still matter. It renders under the `general` fallback label, and a
  // non-empty structured payload must NOT silently degrade to the free-text path.
  const body = renderGateReviewCommentBody({
    gate: "draft_gate",
    headSha: "abc1234000000000000000000000000000000000",
    verdict: "findings_present",
    findingsSummary: "this free-text must NOT be rendered when structured findings are present",
    nextAction: "fix",
    executionMode: "fanout_fanin",
    structuredFindings: [
      {
        // No angle field at all.
        verdict: "findings_present",
        findings: [{ severity: "must-fix", summary: "angle-less nested finding" }],
      },
      {
        angle: "   ",
        findings: [{ severity: "worth-fixing-now", summary: "blank-angle nested finding" }],
      },
    ],
  });
  // Both angle-less entries render under `general` (two separate bullets) —
  // findings are NOT dropped. Legacy-spelled input normalizes to the
  // canonical output vocabulary.
  assert.match(body, /\n- 🔴 high — angle-less nested finding _\(general\)_\n/);
  assert.match(body, /\n- 🟠 medium — blank-angle nested finding _\(general\)_\n/);
  // The structured digest is used; the free-text fallback is NOT rendered.
  assert.match(body, /per-angle breakdown below/);
  assert.doesNotMatch(body, /must NOT be rendered/);
  const parsed = parseGateReviewCommentMarkerBody(body);
  assert.ok(parsed, "structured body must still parse via the marker parser");
  assert.equal(parsed.contractComplete, true);
});

test("upsert-checkpoint-verdict --findings-json rejects an unrecognizable non-empty shape (#898)", async () => {
  await withTempDir(async (tempDir) => {
    const findingsPath = path.join(tempDir, "findings.json");
    // Non-empty array whose items match neither shape (no nested findings, no summary).
    await writeFile(findingsPath, JSON.stringify([{ angle: "correctness", note: "oops" }]), "utf8");
    const env = await writeGhStub(tempDir, [
      ...buildGateCoordinationEntries({ isDraft: true, statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }] }),
    ]);
    const result = await runNode([
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "findings_present", "--findings-json", findingsPath,
      "--next-action", "fix", "--execution-mode", "fanout_fanin",
    ], { env });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /matches neither recognized shape/);
  }, { prefix: "dev-loops-upsert-findings-json-bad-" });
});

// --- Angle-coverage enforcement (#1196: mandatory angles + pool membership) ---

test("upsert-checkpoint-verdict rejects a fanout_fanin verdict whose --findings-json is missing the gate's mandatory angle (AC1)", async () => {
  await withTempDir(async (tempDir) => {
    const findingsPath = path.join(tempDir, "findings.json");
    // draft_gate's configured mandatory angle (pr-description) is absent.
    await writeFile(findingsPath, JSON.stringify([{ angle: "scope", verdict: "clean", findings: [] }]), "utf8");
    const env = await writeGhStub(tempDir, [
      ...buildGateCoordinationEntries({ isDraft: true, statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }] }),
    ]);
    const result = await runNode([
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "findings_present", "--findings-json", findingsPath,
      "--next-action", "fix then re-gate", "--execution-mode", "fanout_fanin",
    ], { env });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /missing mandatory angle\(s\): yagni, pr-description/);
  }, { prefix: "dev-loops-upsert-angle-coverage-missing-" });
});

test("upsert-checkpoint-verdict rejects a fanout_fanin verdict whose --findings-json names an angle outside the configured pool (AC2)", async () => {
  await withTempDir(async (tempDir) => {
    const findingsPath = path.join(tempDir, "findings.json");
    await writeFile(
      findingsPath,
      JSON.stringify([
        { angle: "pr-checklist", verdict: "clean", findings: [] },
        { angle: "acceptance-criteria", verdict: "clean", findings: [] },
        { angle: "kiss", verdict: "clean", findings: [] },
        { angle: "contradiction-lens", verdict: "clean", findings: [] },
        { angle: "holistic", verdict: "clean", findings: [] },
        { angle: "made-up-angle", verdict: "clean", findings: [] },
      ]),
      "utf8",
    );
    const env = await writeGhStub(tempDir, [
      ...buildGateCoordinationEntries({
        isDraft: false,
        statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
        reviews: [{ author: { login: "copilot-pull-request-reviewer" }, state: "COMMENTED", submittedAt: "2026-05-31T20:00:00Z", commit: { oid: "abc1234000000000000000000000000000000000" } }],
        issueComments: [buildGateComment({})],
      }),
    ]);
    const result = await runNode([
      "--repo", "owner/repo", "--pr", "17", "--gate", "pre_approval_gate", "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "findings_present", "--findings-json", findingsPath,
      "--next-action", "fix then re-gate", "--execution-mode", "fanout_fanin",
    ], { env });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /outside the configured pool: made-up-angle/);
  }, { prefix: "dev-loops-upsert-angle-coverage-foreign-" });
});

test("upsert-checkpoint-verdict accepts the fan-in synthetic pr-checklist angle outside the gate's configured pool (#1494)", async () => {
  await withTempDir(async (tempDir) => {
    const findingsPath = path.join(tempDir, "findings.json");
    // consolidate-fanin --out shape: draft-pool angles plus the synthetic
    // matrix entry its --pr-checklist clean flag upserts. draft_gate's
    // pool does not list pr-checklist; the upsert must not reject it.
    await writeFile(
      findingsPath,
      JSON.stringify([
        { angle: "pr-description", verdict: "clean", findings: [] },
        { angle: "holistic", verdict: "clean", findings: [] },
        { angle: "kiss", verdict: "clean", findings: [] },
        { angle: "yagni", verdict: "clean", findings: [] },
        { angle: "scope", verdict: "clean", findings: [] },
        { angle: "pr-checklist", verdict: "clean", findings: [] },
      ]),
      "utf8",
    );
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: JSON.stringify({ number: 17, state: "OPEN", isDraft: true, headRefOid: "abc1234000000000000000000000000000000000", body: DEFAULT_TEST_PR_BODY, closingIssuesReferences: [], reviews: [], statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS", name: "ci" }] }) + "\n",
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["api", "graphql", "pr=17"],
        stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: '{"headRefOid":"abc1234000000000000000000000000000000000"}\n',
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"],
        stdout: '[]\n',
      },
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        assertStdinIncludes: ["### Gate review: `draft_gate`", "**Reviewed head SHA:** `abc1234000000000000000000000000000000000`"],
        stdout: '{"id":102,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-102"}\n',
      },
    ]);
    const result = await runNode([
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean", "--findings-json", findingsPath,
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--next-action", "mark ready for review", "--execution-mode", "fanout_fanin",
    ], { env });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).ok, true);
  }, { prefix: "dev-loops-upsert-angle-coverage-synthetic-" });
});

test("upsert-checkpoint-verdict rejects an angle-less flat finding in fanout mode with a dedicated error (not a confusing `general` pool error)", async () => {
  await withTempDir(async (tempDir) => {
    const findingsPath = path.join(tempDir, "findings.json");
    // Flat finding without .angle: normalization would bucket it under the
    // synthetic `general` label, which would surface as a foreign-angle error.
    await writeFile(
      findingsPath,
      JSON.stringify([
        { severity: "must-fix", summary: "finding with angle" , angle: "pr-description" },
        { severity: "must-fix", summary: "finding with no angle attribution" },
      ]),
      "utf8",
    );
    const env = await writeGhStub(tempDir, [
      ...buildGateCoordinationEntries({ isDraft: true, statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }] }),
    ]);
    const result = await runNode([
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "findings_present", "--findings-json", findingsPath,
      "--next-action", "fix then re-gate", "--execution-mode", "fanout_fanin",
    ], { env });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /lack a non-empty \.angle/);
    assert.doesNotMatch(result.stderr, /outside the configured pool/);
  }, { prefix: "dev-loops-upsert-angleless-" });
});

test("upsert-checkpoint-verdict WARNS on stderr (not silence) for a foreign angle when gates.rejectForeignAngles is false", async () => {
  await withTempDir(async (tempDir) => {
    // Repo config opting into warn mode; extension defaults still supply the
    // draft pool + mandatory pr-description.
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\ngates:\n  rejectForeignAngles: false\n", "utf8");
    // requireFanoutEvidence stays on (schema default), so stage the fanout_fanin
    // round's canonical durable ledger; this test is about foreign-angle warn
    // mode, not the ledger refusal.
    await stageDurableLedger(tempDir, { headSha: "abc1234000000000000000000000000000000000", gate: "draft_gate" });
    const findingsPath = path.join(tempDir, "findings.json");
    await writeFile(
      findingsPath,
      JSON.stringify([
        { angle: "pr-description", verdict: "clean", findings: [] },
        { angle: "holistic", verdict: "clean", findings: [] },
        { angle: "totally-made-up", verdict: "clean", findings: [] },
      ]),
      "utf8",
    );
    const env = await writeGhStub(tempDir, [
      ...buildGateCoordinationEntries({ isDraft: true, statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }] }),
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-101"}\n',
      },
    ]);
    const result = await runNode([
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean", "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--findings-json", findingsPath,
      "--next-action", "mark ready for review", "--execution-mode", "fanout_fanin",
    ], { env, cwd: tempDir });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /WARNING: .*outside the configured pool: totally-made-up/);
    assert.match(result.stderr, /rejectForeignAngles is false/);
  }, { prefix: "dev-loops-upsert-angle-warn-" });
});

test("upsert-checkpoint-verdict does NOT enforce angle coverage for an inline_single_agent verdict (AC3 exemption)", async () => {
  await withTempDir(async (tempDir) => {
    const findingsPath = path.join(tempDir, "findings.json");
    // No mandatory angle present at all — must still pass because executionMode
    // is inline_single_agent (angle coverage is a fanout_fanin-only concern).
    await writeFile(findingsPath, JSON.stringify([{ angle: "scope", verdict: "clean", findings: [] }]), "utf8");
    const env = await writeGhStub(tempDir, [
      ...buildGateCoordinationEntries({ isDraft: true, statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }] }),
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-101"}\n',
      },
    ]);
    const result = await runNode([
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "findings_present", "--findings-json", findingsPath,
      "--next-action", "fix then re-gate", "--inline-reason", "small change",
    ], { env });
    assert.equal(result.code, 0, result.stderr);
  }, { prefix: "dev-loops-upsert-angle-coverage-inline-" });
});

// --- Withheld-tier coverage: proven from --findings-ledger's provenance,
// not from the comment (which cannot carry per-angle data at this tier) ---

test("upsert-checkpoint-verdict refuses a withheld fanout_fanin verdict whose --findings-ledger provenance is missing the gate's mandatory angle", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = path.join(tempDir, "ledger.json");
    // Recorded provenance covers "scope" but not draft_gate's mandatory
    // "pr-description" angle.
    await writeFile(ledgerPath, JSON.stringify({
      repo: "owner/repo",
      pr: 17,
      gate: "draft_gate",
      headSha: "abc1234000000000000000000000000000000000",
      verdict: "findings_present",
      findings: [],
      provenance: { distinctReviewers: 1, perAngle: [{ angle: "scope", reviewer: "agent-a" }] },
    }), "utf8");
    const env = await writeGhStub(tempDir, [
      ...buildGateCoordinationEntries({ isDraft: true, statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }] }),
    ]);
    const result = await runNode([
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "findings_present", "--findings-summary", "round too large to render per-angle; see ledger",
      "--findings-ledger", ledgerPath,
      "--next-action", "fix then re-gate", "--execution-mode", "fanout_fanin",
    ], { env });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /findings-ledger's provenance is missing mandatory angle\(s\): yagni, pr-description/);
    // Issue 2526: another fan-in run cannot add an angle no reviewer covered, so the recovery reruns the round.
    assert.match(result.stderr, /the ledger's provenance must record a per-angle entry for each; run the gate round again with each missing angle in it/);
    assert.doesNotMatch(result.stderr, /--provenance/);
  }, { prefix: "dev-loops-upsert-withheld-missing-" });
});

test("upsert-checkpoint-verdict refuses a withheld fanout_fanin verdict whose --findings-ledger provenance carries an angle-less entry", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = path.join(tempDir, "ledger.json");
    // provenanceConsistencyError accepts this shape (identity present), but
    // the entry attributes its review to no angle; the guard must name that
    // instead of reporting a confusing missing-mandatory-angle error.
    await writeFile(ledgerPath, JSON.stringify({
      repo: "owner/repo",
      pr: 17,
      gate: "draft_gate",
      headSha: "abc1234000000000000000000000000000000000",
      verdict: "findings_present",
      findings: [],
      provenance: { distinctReviewers: 1, perAngle: [{ reviewer: "agent-a" }] },
    }), "utf8");
    const env = await writeGhStub(tempDir, [
      ...buildGateCoordinationEntries({ isDraft: true, statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }] }),
    ]);
    const result = await runNode([
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "findings_present", "--findings-summary", "round too large to render per-angle; see ledger",
      "--findings-ledger", ledgerPath,
      "--next-action", "fix then re-gate", "--execution-mode", "fanout_fanin",
    ], { env });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /1 entry lack a non-empty \.angle/);
  }, { prefix: "dev-loops-upsert-withheld-angleless-" });
});

test("upsert-checkpoint-verdict fails closed on a withheld fanout_fanin verdict whose --findings-ledger carries no provenance", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = path.join(tempDir, "ledger.json");
    // No `provenance` key at all — nothing to prove coverage against.
    await writeFile(ledgerPath, JSON.stringify({
      repo: "owner/repo",
      pr: 17,
      gate: "draft_gate",
      headSha: "abc1234000000000000000000000000000000000",
      verdict: "findings_present",
      findings: [],
    }), "utf8");
    const env = await writeGhStub(tempDir, [
      ...buildGateCoordinationEntries({ isDraft: true, statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }] }),
    ]);
    const result = await runNode([
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "findings_present", "--findings-summary", "round too large to render per-angle; see ledger",
      "--findings-ledger", ledgerPath,
      "--next-action", "fix then re-gate", "--execution-mode", "fanout_fanin",
    ], { env });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /it is invalid \(provenance must be an object\)/);
    // Issue 2526: the recovery reruns the round's fan-in and writer steps, never a hand-built provenance.
    assert.match(result.stderr, /Rerun the consolidate-fanin command of the round with --emit-plan and --ledger-out, then its gate write-findings-log command, or supply --findings-json\. If the emit plan is gone, run the gate round again\./);
    assert.doesNotMatch(result.stderr, /--provenance/);
  }, { prefix: "dev-loops-upsert-withheld-no-provenance-" });
});

test("upsert-checkpoint-verdict posts a withheld fanout_fanin verdict whose --findings-ledger carries NO valid provenance on a gate with a pool but no mandatory angle", async () => {
  await withTempDir(async (tempDir) => {
    // Same pool-only/no-mandatory config as the foreign-angle refusal below,
    // but the ledger records no provenance at all: with nothing to prove,
    // invalid provenance blocks nothing (vacuous coverage), so the post
    // succeeds instead of demanding proof the gate never obliged.
    await writeFile(path.join(tempDir, ".devloops"), [
      "version: 1",
      "gates:",
      "  draft:",
      "    angles:",
      "      - name: pr-description",
      "        enabled: false",
      "      - name: holistic",
      "        enabled: false",
      "",
    ].join("\n"), "utf8");
    // Same ledger shape as the covered-provenance positive test below, but
    // with NO provenance key at all — the vacuous-coverage case under test.
    const ledgerPath = await writeSingleSurfaceLedger(tempDir, [{ ...BODY_FILED_FINDING, judgeDisposition: "defer" }]);
    // requireFanoutEvidence stays on (the .devloops above leaves the schema
    // default), so stage the canonical durable ledger the existence check reads.
    await stageDurableLedger(tempDir, { headSha: SINGLE_SURFACE_HEAD, verdict: "findings_present" });
    const entries = [
      ...singleSurfaceLeadingEntries(),
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        stdout: '{"id":701,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-701"}\n',
      },
    ];
    const { runChild } = makeGhMock(entries);
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo",
      pr: 17,
      gate: "draft_gate",
      headSha: SINGLE_SURFACE_HEAD,
      verdict: "findings_present",
      findingsSummary: "round too large to render per-angle; see ledger",
      findingsLedger: ledgerPath,
      nextAction: "fix then re-gate",
      executionMode: "fanout_fanin",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
    assert.equal(result.action, "created");
  }, { prefix: "dev-loops-upsert-withheld-pool-only-vacuous-" });
});

// #3573: drive the real exported main() (argv + runtime seam) so the warning order and the
// ledger-promoted mode are exercised end to end, not through the harness copy.
async function runMain(argv, runtime) {
  const stderrChunks = [];
  const originalErr = process.stderr.write;
  const originalOut = process.stdout.write;
  const originalExitCode = process.exitCode;
  const stdoutChunks = [];
  process.stderr.write = (chunk) => { stderrChunks.push(String(chunk)); return true; };
  process.stdout.write = (chunk) => { stdoutChunks.push(String(chunk)); return true; };
  try {
    await mainUnderTest(argv, runtime);
  } finally {
    process.stderr.write = originalErr;
    process.stdout.write = originalOut;
  }
  const exitCode = process.exitCode;
  process.exitCode = originalExitCode;
  return { exitCode, stderr: stderrChunks.join(""), stdout: stdoutChunks.join("") };
}

async function postViaMain(tempDir, { ledgerOverrides, extraArgs }) {
  const ledgerPath = await writeSingleSurfaceLedger(tempDir, [{ severity: "worth-fixing-now", angle: "coverage", summary: "inconsistent casing in constants", judgeDisposition: "defer" }], { overallVerdict: "clean", ...ledgerOverrides });
  await stageDurableLedger(tempDir, { headSha: SINGLE_SURFACE_HEAD, verdict: "findings_present" });
  const { runChild } = makeGhMock([
    ...singleSurfaceLeadingEntries(),
    {
      assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
      stdout: '{"id":701,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-701"}\n',
    },
  ]);
  return runMain([
    "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate",
    "--head-sha", SINGLE_SURFACE_HEAD, "--verdict", "clean",
    "--findings-summary", "round too large to render per-angle; see ledger",
    "--findings-ledger", ledgerPath, "--next-action", "fix then re-gate",
    ...extraArgs,
  ], { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
}

test("main() prints no inline warning for a fanout_fanin ledger post with no --execution-mode (#3573)", async () => {
  await withTempDir(async (tempDir) => {
    const { exitCode, stderr } = await postViaMain(tempDir, { ledgerOverrides: { executionMode: "fanout_fanin", provenance: { distinctReviewers: 1, perAngle: [{ angle: "pr-description", reviewer: "agent-a" }, { angle: "holistic", reviewer: "agent-a" }] } }, extraArgs: [] });
    assert.ok(!exitCode, stderr);
    assert.doesNotMatch(stderr, /WARNING: gate ran inline_single_agent/);
  }, { prefix: "dev-loops-upsert-main-fanout-ledger-" });
});

test("main() still prints the inline warning with its reason for an inline ledger post (#3573)", async () => {
  await withTempDir(async (tempDir) => {
    const { exitCode, stderr } = await postViaMain(tempDir, { ledgerOverrides: {}, extraArgs: ["--inline-reason", "tiny doc change"] });
    assert.ok(!exitCode, stderr);
    assert.match(stderr, /WARNING: gate ran inline_single_agent .*Reason: tiny doc change/);
  }, { prefix: "dev-loops-upsert-main-inline-ledger-" });
});

test("upsert-checkpoint-verdict refuses a withheld fanout_fanin verdict whose --findings-ledger provenance names a foreign angle on a gate with a pool but no mandatory angle", async () => {
  await withTempDir(async (tempDir) => {
    // draft_gate's mandatory angles (pr-description, holistic) disabled via a
    // D3 merge-by-name override, so mandatoryAngles resolves empty while the
    // pool (scope, coverage, ...) stays non-empty — pinning that the
    // foreign-angle check still runs for a pool-only, no-mandatory gate
    // instead of being skipped along with the mandatory-angle check.
    await writeFile(path.join(tempDir, ".devloops"), [
      "version: 1",
      "gates:",
      "  draft:",
      "    angles:",
      "      - name: pr-description",
      "        enabled: false",
      "      - name: holistic",
      "        enabled: false",
      "",
    ].join("\n"), "utf8");
    const ledgerPath = path.join(tempDir, "ledger.json");
    await writeFile(ledgerPath, JSON.stringify({
      repo: "owner/repo",
      pr: 17,
      gate: "draft_gate",
      headSha: "abc1234000000000000000000000000000000000",
      verdict: "findings_present",
      findings: [],
      provenance: { distinctReviewers: 1, perAngle: [{ angle: "totally-made-up", reviewer: "agent-a" }] },
    }), "utf8");
    const env = await writeGhStub(tempDir, [
      ...buildGateCoordinationEntries({ isDraft: true, statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }] }),
    ]);
    const result = await runNode([
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "findings_present", "--findings-summary", "round too large to render per-angle; see ledger",
      "--findings-ledger", ledgerPath,
      "--next-action", "fix then re-gate", "--execution-mode", "fanout_fanin",
    ], { env, cwd: tempDir });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /--findings-ledger's provenance for draft_gate names angle\(s\) outside the configured pool: totally-made-up/);
  }, { prefix: "dev-loops-upsert-withheld-pool-only-foreign-" });
});

test("upsert-checkpoint-verdict --findings-json renders structured per-angle findings end-to-end (#898)", async () => {
  await withTempDir(async (tempDir) => {
    const findingsPath = path.join(tempDir, "findings.json");
    await writeFile(
      findingsPath,
      JSON.stringify([
        {
          angle: "correctness",
          verdict: "findings_present",
          findings: [{ severity: "must-fix", summary: "broken edge case", file: "a.mjs", line: 7 }],
        },
        { angle: "coverage", verdict: "clean", findings: [] },
        // draft_gate's configured mandatory angles (gates.draft.mandatoryAngles):
        // a fanout_fanin verdict's structured per-angle results must cover them.
        { angle: "pr-description", verdict: "clean", findings: [] },
        { angle: "holistic", verdict: "clean", findings: [] },
        { angle: "kiss", verdict: "clean", findings: [] },
        { angle: "yagni", verdict: "clean", findings: [] },
      ]),
      "utf8",
    );
    const env = await writeGhStub(tempDir, [
      ...buildGateCoordinationEntries({ isDraft: true, statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }] }),
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        assertStdinIncludes: [
          "**Execution mode:** fanout_fanin",
          "Body-only findings — no review thread, so carried in full here (plain list, angle in brackets, `file:line` linked to the blob when known):",
          "- 🔴 high — broken edge case _`a.mjs:7`_ _(correctness)_", // "must-fix" input normalizes to canonical "high"
          "**Clean (5):** coverage, pr-description, holistic, kiss, yagni",
          "**Findings summary:** 6 angles reviewed; 1 finding (see per-angle breakdown below).",
        ],
        stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-101"}\n',
      },
    ]);
    const result = await runNode([
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "findings_present", "--findings-json", findingsPath,
      "--next-action", "fix must-fix then re-gate", "--execution-mode", "fanout_fanin",
    ], { env });
    assert.equal(result.code, 0, result.stderr);
    const out = JSON.parse(result.stdout);
    assert.equal(out.action, "created");
    assert.equal(out.executionMode, "fanout_fanin");
  }, { prefix: "dev-loops-upsert-findings-json-" });
});

test("renderStructuredFindings/renderAngleVerdictDigest: both exported renderers produce the identical body-only list, never a table (#1942 'both renderers' AC)", () => {
  const sections = [
    { angle: "coverage", verdict: "clean", findings: [], unparseable: [] },
    { angle: "correctness", verdict: "findings_present", findings: [{ severity: "high", summary: "off-by-one", file: "a.mjs", line: 7 }], unparseable: [] },
  ];
  const viaStructured = renderStructuredFindings(sections);
  const viaDigest = renderAngleVerdictDigest(sections);
  assert.equal(viaDigest, viaStructured, "renderAngleVerdictDigest must render the same body-only list as renderStructuredFindings");
  assert.doesNotMatch(viaStructured, /\|/, "never a markdown table");
  assert.match(viaStructured, /^- 🔴 high — off-by-one _`a\.mjs:7`_ _\(correctness\)_$/m);
  assert.match(viaStructured, /\*\*Clean \(1\):\*\* coverage/);
});

test("renderStructuredFindings: emoji legend pins every severity marker, with the severity word (#1942)", () => {
  const sections = [{
    angle: "correctness",
    verdict: "findings_present",
    findings: [
      { severity: "high", summary: "h" },
      { severity: "question", summary: "q" },
      { severity: "medium", summary: "m" },
      { severity: "low", summary: "l" },
      { severity: "nit", summary: "n" },
    ],
    unparseable: [],
  }];
  const body = renderStructuredFindings(sections);
  // Bullet order follows SEVERITY_ORDER (high, question, medium, low, nit);
  // each finding carries its own severity emoji AND severity word.
  assert.match(body, /^- 🔴 high — h _\(correctness\)_$/m);
  assert.match(body, /^- 🔵 question — q _\(correctness\)_$/m);
  assert.match(body, /^- 🟠 medium — m _\(correctness\)_$/m);
  assert.match(body, /^- 🟡 low — l _\(correctness\)_$/m);
  assert.match(body, /^- ⚪ nit — n _\(correctness\)_$/m);
});

test("renderStructuredFindings: all-findings round emits no Clean line; all-clean round emits no findings list header (#1942)", () => {
  const allFindings = renderStructuredFindings([
    { angle: "correctness", verdict: "findings_present", findings: [{ severity: "high", summary: "boom" }], unparseable: [] },
  ]);
  assert.match(allFindings, /^- 🔴 high — boom _\(correctness\)_$/m);
  assert.doesNotMatch(allFindings, /\*\*Clean \(/, "no clean angles -> no Clean roster line");

  const allClean = renderStructuredFindings([
    { angle: "coverage", verdict: "clean", findings: [], unparseable: [] },
    { angle: "pr-description", verdict: "clean", findings: [], unparseable: [] },
  ]);
  assert.doesNotMatch(allClean, /Body-only findings/, "no findings-bearing angles -> no findings-list header");
  assert.match(allClean, /^\*\*Clean \(2\):\*\* coverage, pr-description$/m);
});

test("renderStructuredFindings: a literal pipe in a finding summary needs no table-cell escaping (#1942, no table)", () => {
  const body = renderStructuredFindings([
    { angle: "correctness", verdict: "findings_present", findings: [{ severity: "high", summary: "a | b split" }], unparseable: [] },
  ]);
  // A plain bulleted list has no column boundary a literal `|` could break,
  // so the summary renders untouched (never table-cell-escaped to `\|`).
  assert.match(body, /^- 🔴 high — a \| b split _\(correctness\)_$/m);
});

test("renderStructuredFindings: a markdown-injection angle is neutralized in both the trailing angle bracket and the Clean line (#1942 renderer-security)", () => {
  // A live link/image needs the OPENING bracket; sanitizeStructuredInline
  // entity-encodes it (`[` -> `&#91;`, `![` -> `!&#91;`) so an untrusted angle
  // cannot inject a clickable link or an auto-loaded (IP-leaking) remote image
  // onto the single-surface verdict body.
  const link = "[evil](http://x)";
  const image = "![img](http://x)";
  const findingsBearing = renderStructuredFindings([
    { angle: link, verdict: "findings_present", findings: [{ severity: "high", summary: "s" }], unparseable: [] },
  ]);
  assert.doesNotMatch(findingsBearing, /\[evil\]\(http:\/\/x\)/, "the angle bracket must not render a live markdown link from an untrusted angle");
  assert.match(findingsBearing, /&#91;evil\]\(http:\/\/x\)/, "the link's opening bracket must be entity-encoded");
  const clean = renderStructuredFindings([
    { angle: image, verdict: "clean", findings: [], unparseable: [] },
  ]);
  assert.doesNotMatch(clean, /!\[img\]\(http:\/\/x\)/, "Clean roster must not render a live auto-loaded image from an untrusted angle");
  assert.match(clean, /!&#91;img\]\(http:\/\/x\)/, "the image's opening bracket must be entity-encoded");
});

test("renderStructuredFindings: an unparseable finding renders its own bullet, never dropped (#1942 #1526)", () => {
  const body = renderStructuredFindings([
    { angle: "correctness", verdict: "findings_present", findings: [], unparseable: [{ severity: "a|b" }] },
  ]);
  assert.match(body, /finding could not be interpreted/);
  // A plain list needs no pipe-escaping (never a table cell); the raw
  // severity still goes through a code span so it stays inert literal text.
  assert.match(body, /severity: `a\|b`/);
});

test("upsert-checkpoint-verdict --findings-json structured verdict renders the gateEvidenceNote on its own labeled line (parity with free-text)", async () => {
  // In structured (--findings-json) mode the coordination gateEvidenceNote (here
  // the round-exhaustion / pre_approval_gate fallback note) renders on its own
  // `**Gate evidence note:**` line — NOT spliced with `;` into the
  // `**Findings summary:**` line — exactly like the free-text path. The same PR
  // state as the free-text round-cap test drives coordination to emit the note.
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-upsert-findings-json-note-"));
  const roundExhaustionNote = "Copilot review rounds exhausted (5/2); current head has zero unresolved threads and green CI, so pre_approval_gate fallback is allowed without another Copilot re-request.";
  try {
    const findingsPath = path.join(tempDir, "findings.json");
    await writeFile(
      findingsPath,
      JSON.stringify([
        {
          angle: "srp",
          verdict: "findings_present",
          findings: [{ severity: "worth-fixing-now", summary: "minor nit worth noting" }],
        },
        // pre_approval_gate's configured mandatory angles (gates.preApproval.mandatoryAngles):
        // a fanout_fanin verdict's structured per-angle results must cover them.
        { angle: "pr-checklist", verdict: "clean", findings: [] },
        { angle: "acceptance-criteria", verdict: "clean", findings: [] },
        { angle: "kiss", verdict: "clean", findings: [] },
        { angle: "contradiction-lens", verdict: "clean", findings: [] },
        { angle: "holistic", verdict: "clean", findings: [] },
      ]),
      "utf8",
    );
    const env = await writeGhStub(tempDir, [
      // pre_approval_gate now auto-derives the size budget (#2185); switch this
      // fixture to content-matched claims so the extra --json baseRefOid,labels
      // call resolves by content instead of position.
      {
        matchByClaims: true,
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
        stdout: JSON.stringify({
          number: 17,
          state: "OPEN",
          isDraft: false,
          headRefOid: "abc1234000000000000000000000000000000000",
          reviews: [
            { author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", submittedAt: "2026-05-31T20:00:00Z", commit: { oid: "1111111111111111111111111111111111111111" } },
            { author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", submittedAt: "2026-05-31T20:05:00Z", commit: { oid: "2222222222222222222222222222222222222222" } },
            { author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", submittedAt: "2026-05-31T20:10:00Z", commit: { oid: "3333333333333333333333333333333333333333" } },
            { author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", submittedAt: "2026-05-31T20:15:00Z", commit: { oid: "4444444444444444444444444444444444444444" } },
            { author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", submittedAt: "2026-05-31T20:20:00Z", commit: { oid: "5555555555555555555555555555555555555555" } },
          ],
          statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
        }) + "\n",
      },
      {
        assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"],
        stdout: '{"users":[],"teams":[]}\n',
      },
      {
        assertArgs: ["api", "graphql", "pr=17"],
        stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n',
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"],
        stdout: '{"headRefOid":"abc1234000000000000000000000000000000000"}\n',
      },
      {
        assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"],
        stdout: `${JSON.stringify([[{
          id: 91,
          body: [
            "### Gate review: `draft_gate`",
            "",
            "**Reviewed head SHA:** `abc1234000000000000000000000000000000000`",
            "**Verdict:** clean",
            "",
            "**Findings summary:** no issues found",
            "",
            "**Next action:** mark ready for review",
          ].join("\n"),
          html_url: "https://github.com/owner/repo/pull/17#issuecomment-91",
          updated_at: "2026-05-31T19:55:00Z",
        }]])}\n`,
      },
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "baseRefOid,labels"],
        stdout: '{"baseRefOid":"0000000000000000000000000000000000000000","labels":[]}\n',
      },
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        assertStdinIncludes: [
          "### Gate review: `pre_approval_gate`",
          "**Execution mode:** fanout_fanin",
          "- 🟠 medium — minor nit worth noting _(srp)_",
          // The structured single-line digest stays plain; the gateEvidenceNote
          // renders on its own labeled line, not spliced into the digest.
          "**Findings summary:** 6 angles reviewed; 1 finding (see per-angle breakdown below).",
          `**Gate evidence note:** ${roundExhaustionNote}`,
        ],
        assertStdinNotIncludes: [
          `**Findings summary:** 6 angles reviewed; 1 finding (see per-angle breakdown below).; ${roundExhaustionNote}`,
        ],
        stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-101"}\n',
      },
    ]);

    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "17",
      "--gate", "pre_approval_gate",
      "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "findings_present",
      "--findings-json", findingsPath,
      "--next-action", "address findings then re-gate",
      "--execution-mode", "fanout_fanin",
    ], { env });

    assert.equal(result.code, 0, result.stderr);
    const out = JSON.parse(result.stdout);
    assert.equal(out.action, "created");
    assert.equal(out.executionMode, "fanout_fanin");

    // Unit-level parity + round-trip: rendering a structured body with the same
    // gateEvidenceNote puts the note on its own labeled line (not spliced into
    // the digest), and the marker parser still recovers the plain summary line
    // (parse contract stays intact).
    const { parseGateReviewCommentMarkerBody } = await import("../../scripts/_core-helpers.mjs");
    const expectedSummaryLine = "1 angle reviewed; 1 finding (see per-angle breakdown below).";
    const body = renderGateReviewCommentBody({
      gate: "pre_approval_gate",
      headSha: "abc1234000000000000000000000000000000000",
      verdict: "findings_present",
      findingsSummary: "free-text fallback (ignored in structured mode)",
      nextAction: "address findings then re-gate",
      executionMode: "fanout_fanin",
      gateEvidenceNote: roundExhaustionNote,
      structuredFindings: [
        { angle: "correctness", verdict: "findings_present", findings: [{ severity: "worth-fixing-now", summary: "minor nit worth noting" }] },
      ],
    });
    assert.match(body, /\*\*Findings summary:\*\* 1 angle reviewed; 1 finding \(see per-angle breakdown below\)\.\n/);
    assert.match(body, /\n\*\*Gate evidence note:\*\* Copilot review rounds exhausted/);
    assert.doesNotMatch(body, /\*\*Findings summary:\*\*[^\n]*; Copilot review rounds exhausted/);
    // The structured per-angle bullet is unchanged by carrying the note.
    assert.match(body, /\n- 🟠 medium — minor nit worth noting _\(correctness\)_\n/);
    const parsed = parseGateReviewCommentMarkerBody(body);
    assert.ok(parsed, "structured body with gateEvidenceNote must parse via the marker parser");
    assert.equal(parsed.contractComplete, true);
    assert.equal(parsed.gate, "pre_approval_gate");
    assert.equal(parsed.verdict, "findings_present");
    assert.equal(parsed.findingsSummary, expectedSummaryLine);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// upsertCheckpointVerdict computes effectiveFindingsSummary (the noop
// short-circuit's comparison value) via a SEPARATE buildStructuredFindingsDigest
// call from the one renderGateReviewCommentBody uses to render the posted
// "**Findings summary:**" line. If those two call sites ever drift apart (e.g.
// the second argument at the effectiveFindingsSummary call site is dropped),
// the posted body's digest still shows the raised true total while the noop
// comparison keeps the marker-collapsed undercount, so `existing.findingsSummary`
// (parsed back from the posted body) never equals `effectiveFindingsSummary`
// and every re-invocation on the same head re-edits the gate comment forever.
// Driving upsertCheckpointVerdict end-to-end with a marker-collapsed round
// whose --findings-severity-counts raises the total, then presenting an
// "existing comment" whose body is exactly what a first invocation would have
// posted, pins both call sites to the same digest.
test("upsert-checkpoint-verdict's noop short-circuit stays coupled to the posted digest for a marker-collapsed round with --findings-severity-counts", async () => {
  await withTempDir(async (tempDir) => {
    const structuredFindings = [
      {
        angle: "correctness",
        verdict: "findings_present",
        findings: [{ severity: "must-fix", summary: "20 finding(s) omitted from this comment (must-fix: 5, worth-fixing-now: 10, defer: 5) — in the disposition ledger", disposition: "accepted-for-fix" }],
      },
      { angle: "coverage", verdict: "clean", findings: [] },
      // draft_gate's configured mandatory angles: must be present for a
      // fanout_fanin verdict's angle-coverage check to pass.
      { angle: "pr-description", verdict: "clean", findings: [] },
      { angle: "holistic", verdict: "clean", findings: [] },
      { angle: "kiss", verdict: "clean", findings: [] },
      { angle: "yagni", verdict: "clean", findings: [] },
    ];
    const findingsPath = path.join(tempDir, "findings.json");
    await writeFile(findingsPath, JSON.stringify(structuredFindings), "utf8");
    const findingsSeverityCounts = { "must-fix": 5, "worth-fixing-now": 10, defer: 5 };

    // The exact body a first invocation would post — the same
    // renderGateReviewCommentBody call upsertCheckpointVerdict drives
    // internally, with the same digest inputs.
    const desiredBody = renderGateReviewCommentBody({
      gate: "draft_gate",
      headSha: "abc1234000000000000000000000000000000000",
      verdict: "findings_present",
      findingsSummary: "ignored in structured mode",
      // #1621: a non-clean draft_gate verdict's next action is DERIVED (not the
      // caller's "fix"), so the pre-rendered body must carry the derived value
      // to stay a same-head noop.
      nextAction: "stay draft and fix",
      executionMode: "fanout_fanin",
      structuredFindings,
      findingsSeverityCounts,
    });

    const env = await writeGhStub(tempDir, buildGateCoordinationEntries({
      isDraft: true,
      statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
      issueComments: [[{
        id: 101,
        body: desiredBody,
        html_url: "https://github.com/owner/repo/pull/17#issuecomment-101",
        updated_at: "2026-05-31T20:00:00Z",
      }]],
    }));

    const result = await runNode([
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "findings_present", "--findings-json", findingsPath,
      "--findings-severity-counts", JSON.stringify(findingsSeverityCounts),
      "--next-action", "fix", "--execution-mode", "fanout_fanin",
    ], { env });

    assert.equal(result.code, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.action, "noop", `expected noop (digest call sites coupled), got: ${JSON.stringify(payload)}`);
  }, { prefix: "dev-loops-upsert-digest-noop-" });
});

test("upsert-checkpoint-verdict re-posts instead of noop for a no-ledger evidence_only act finding at an unchanged digest (#3197)", async () => {
  await withTempDir(async (tempDir) => {
    const structuredFindings = [
      { angle: "correctness", verdict: "clean", findings: [] },
      { angle: "pr-description", verdict: "clean", findings: [] },
      { angle: "holistic", verdict: "findings_present", findings: [{ severity: "nice-to-have", summary: "evidence only note", judgeDisposition: "act" }] },
      { angle: "kiss", verdict: "clean", findings: [] },
      { angle: "yagni", verdict: "clean", findings: [] },
    ];
    const findingsPath = path.join(tempDir, "findings.json");
    // The posted comment predates remedyKind; the rerun adds it without changing verdict, counts or next action.
    const findingsWithRemedy = structuredFindings.map((e) => ({ ...e, findings: e.findings.map((f) => ({ ...f, remedyKind: "evidence_only" })) }));
    await writeFile(findingsPath, JSON.stringify(findingsWithRemedy), "utf8");
    const findingsSeverityCounts = { "must-fix": 0, "worth-fixing-now": 0, "nice-to-have": 1 };
    const priorBody = renderGateReviewCommentBody({
      gate: "draft_gate",
      headSha: "abc1234000000000000000000000000000000000",
      verdict: "findings_present",
      findingsSummary: "ignored in structured mode",
      nextAction: "stay draft and fix",
      executionMode: "fanout_fanin",
      structuredFindings,
      findingsSeverityCounts,
    });
    const env = await writeGhStub(tempDir, [
      ...buildGateCoordinationEntries({
        isDraft: true,
        statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
        issueComments: [[{ id: 101, body: priorBody, html_url: "https://github.com/owner/repo/pull/17#issuecomment-101", updated_at: "2026-05-31T20:00:00Z" }]],
      }),
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"], stdout: "[]\n" },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "files"], stdout: '{"files":[{"path":"src/index.ts"}]}\n' },
      {
        assertArgs: ["api", "-X", "PATCH", "repos/owner/repo/issues/comments/101", "-f"],
        assertArgContains: ["evidence only, no file change"],
        stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/17#issuecomment-101"}\n',
      },
    ]);
    const result = await runNode([
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "findings_present", "--findings-json", findingsPath,
      "--findings-severity-counts", JSON.stringify(findingsSeverityCounts),
      "--next-action", "fix", "--execution-mode", "fanout_fanin",
    ], { env });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).action, "updated", result.stdout);
  }, { prefix: "dev-loops-upsert-evidence-only-no-noop-" });
});

test("upsert-checkpoint-verdict records executionMode and warns on inline, stays clean on fanout", async () => {
  await withTempDir(async (tempDir) => {
    const env = await writeGhStub(tempDir, [
      ...buildGateCoordinationEntries({ isDraft: true, statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }] }),
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        assertStdinIncludes: ["### Gate review: `draft_gate`", "**Execution mode:** inline_single_agent — manual single-agent run"],
        stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-101"}\n',
      },
    ]);
    const inline = await runNode([
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean", "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--findings-summary", "no issues found", "--next-action", "mark ready for review",
      "--execution-mode", "inline_single_agent", "--inline-reason", "manual single-agent run",
    ], { env });
    assert.equal(inline.code, 0, inline.stderr);
    assert.match(inline.stderr, /WARNING: gate ran inline_single_agent/);
    const inlineOut = JSON.parse(inline.stdout);
    assert.equal(inlineOut.executionMode, "inline_single_agent");
    assert.equal(inlineOut.inlineReason, "manual single-agent run");

    const env2 = await writeGhStub(tempDir, [
      ...buildGateCoordinationEntries({ isDraft: true, statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }] }),
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        assertStdinIncludes: ["**Execution mode:** fanout_fanin"],
        stdout: '{"id":102,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-102"}\n',
      },
    ]);
    // draft_gate configures mandatory angles (pr-description, holistic); a
    // fanout_fanin verdict now requires coverage proof (--findings-json here)
    // rather than a bare --findings-summary — this test is about executionMode
    // recording, not angle coverage, so --findings-json is the minimal
    // covering shape.
    const findingsPath = path.join(tempDir, "findings.json");
    await writeFile(findingsPath, JSON.stringify([
      { angle: "pr-description", verdict: "clean", findings: [] },
      { angle: "holistic", verdict: "clean", findings: [] },
      { angle: "kiss", verdict: "clean", findings: [] },
      { angle: "yagni", verdict: "clean", findings: [] },
    ]), "utf8");
    const fanout = await runNode([
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean", "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--findings-json", findingsPath, "--next-action", "mark ready for review",
      "--execution-mode", "fanout_fanin",
    ], { env: env2 });
    assert.equal(fanout.code, 0, fanout.stderr);
    assert.equal(fanout.stderr, "");
    assert.equal(JSON.parse(fanout.stdout).executionMode, "fanout_fanin");
  }, { prefix: "dev-loops-upsert-execmode-" });
});

// --- Post-time fan-out evidence enforcement ---
// gates.requireFanoutEvidence is already enforced reactively at merge time
// (detect-checkpoint-evidence.mjs's buildPreMergeGateCheck). These tests cover
// the PRODUCE-step refusal added to upsert-checkpoint-verdict.mjs: an inline
// verdict for a required gate that does not qualify for the light-mode
// carve-out is refused BEFORE it is ever posted, regardless of verdict value.

test("upsert-checkpoint-verdict refuses to post an inline verdict for a required gate, for every verdict value", async () => {
  await withTempDir(async (tempDir) => {
    // requireFanoutEvidence: true; the light-facts fetch (the shipped default
    // enables lightMode) is explicitly stubbed to fail below, so scope stays
    // un-derivable — fails closed deterministically, exactly like an
    // over-threshold PR would, without relying on repeat-last-on-overflow.
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: true\n", "utf8");

    for (const verdict of ["clean", "findings_present", "blocked"]) {
      const env = await writeGhStub(tempDir, [
        ...buildGateCoordinationEntries({ isDraft: true, statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }] }),
        { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "baseRefOid,labels"], exitCode: 1, stderr: "gh: rate limited\n" },
      ]);
      const result = await runNode([
        "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000",
        "--verdict", verdict, "--findings-summary", "reviewed inline", "--next-action", "fix then re-gate",
        "--execution-mode", "inline_single_agent", "--inline-reason", "over-threshold local change",
      ], { env, cwd: tempDir });
      assert.equal(result.code, 1, `verdict=${verdict}: ${result.stderr}`);
      const payload = JSON.parse(result.stderr);
      assert.equal(payload.ok, false);
      // Mirrors the merge-time rejection wording (detect-checkpoint-evidence.mjs's
      // buildPreMergeGateCheck / evaluateInlineFanoutMode) verbatim, so an operator
      // sees the SAME diagnosis at post time as they would at merge time.
      assert.match(
        payload.error,
        /draft_gate: requireFanoutEvidence is enabled but executionMode is "inline_single_agent" \(expected "fanout_fanin"\); inline gate verdicts are not accepted/,
      );
    }
  }, { prefix: "dev-loops-upsert-postgate-refuse-" });
});

test("upsert-checkpoint-verdict accepts an inline verdict under the light-mode threshold", async () => {
  await withTempDir(async (tempDir) => {
    await writeFile(path.join(tempDir, ".devloops"), [
      "version: 1",
      "gates:",
      "  requireFanoutEvidence: true",
      "localImplementation:",
      "  lightMode:",
      "    enabled: true",
      "    maxFiles: 5",
      "    maxLines: 50",
      "",
    ].join("\n"), "utf8");

    const env = await writeGhStub(tempDir, [
      ...buildGateCoordinationEntries({ isDraft: true, statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }] }),
      // PR reviews fetch (evidence scan) and the internal-only-file probe both
      // run before enforcePostTimeFanoutMode's own light-facts fetch.
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"], stdout: "[]\n" },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "files", "--jq", ".files[].path"], stdout: "src/index.ts\n" },
      // The hermetic `git` PATH stub (see the file-level `before()` hook) always
      // reports an empty diff, so the merge-base scope re-derivation this fetch
      // feeds is always "0 files / 0 lines" — genuinely under ANY positive
      // threshold, exercising the real accept path, not a stubbed shortcut.
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "baseRefOid,labels"], stdout: '{"baseRefOid":"0000000000000000000000000000000000000000","labels":[]}\n' },
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        stdout: '{"id":201,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-201"}\n',
      },
    ], { repeatLastOnOverflow: true });
    const result = await runNode([
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean", "--findings-severity-counts", '{"high":0}',
      "--findings-summary", "no issues found", "--next-action", "mark ready for review",
      "--execution-mode", "inline_single_agent", "--inline-reason", "micro-PR, under threshold",
    ], { env, cwd: tempDir });
    assert.equal(result.code, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.action, "created");
  }, { prefix: "dev-loops-upsert-postgate-light-accept-" });
});

test("upsert-checkpoint-verdict fails closed on an inline verdict when the base ref cannot be resolved (scope un-derivable)", async () => {
  await withTempDir(async (tempDir) => {
    // lightMode is enabled, but the light-facts fetch below fails — with no
    // base ref, scope re-derivation is skipped and the light-mode carve-out
    // can never apply, so the post is refused just like the plain
    // over-threshold case (same fail-closed posture as merge time).
    await writeFile(path.join(tempDir, ".devloops"), [
      "version: 1",
      "gates:",
      "  requireFanoutEvidence: true",
      "localImplementation:",
      "  lightMode:",
      "    enabled: true",
      "    maxFiles: 5",
      "    maxLines: 50",
      "",
    ].join("\n"), "utf8");

    const env = await writeGhStub(tempDir, [
      ...buildGateCoordinationEntries({ isDraft: true, statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }] }),
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "baseRefOid,labels"], exitCode: 1, stderr: "gh: rate limited\n" },
    ]);
    const result = await runNode([
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean", "--findings-severity-counts", '{"high":0}',
      "--findings-summary", "no issues found", "--next-action", "mark ready for review",
      "--execution-mode", "inline_single_agent", "--inline-reason", "cannot prove scope",
    ], { env, cwd: tempDir });
    assert.equal(result.code, 1);
    const payload = JSON.parse(result.stderr);
    assert.equal(payload.ok, false);
    assert.match(payload.error, /inline gate verdicts are not accepted/);
  }, { prefix: "dev-loops-upsert-postgate-scope-underivable-" });
});

// Stage write-gate-findings-log.mjs's canonical durable ledger on disk at the
// EXACT path the post-time refusal (and the merge-time check) resolve via
// buildLogPath, so a requireFanoutEvidence fanout_fanin verdict-post is accepted.
async function stageDurableLedger(repoRoot, { repo = "owner/repo", pr = 17, gate = "draft_gate", headSha, verdict = "clean", findings = [] }) {
  const ledgerPath = path.resolve(repoRoot, buildLogPath({ repo, pr, gate, headSha, tmpRoot: "tmp" }));
  await mkdir(path.dirname(ledgerPath), { recursive: true });
  await writeFile(ledgerPath, JSON.stringify({ repo, pr, gate, headSha, verdict, findings }), "utf8");
  // A fanout_fanin round also needs run-gate-validation.mjs's artifact for the head.
  await stageValidationArtifact(repoRoot, { repo, pr, gate, headSha });
  return ledgerPath;
}

// Stage run-gate-validation.mjs's artifact at the path assertGateValidationArtifact
// resolves. `stampedHead` overrides the recorded head; `raw` writes bytes verbatim.
async function stageValidationArtifact(repoRoot, { repo = "owner/repo", pr = 17, gate = "draft_gate", headSha, stampedHead = headSha, raw }) {
  const artifactPath = path.resolve(repoRoot, buildValidationResultsPath({ repo, pr, gate, headSha, tmpRoot: "tmp" }));
  await mkdir(path.dirname(artifactPath), { recursive: true });
  await writeFile(artifactPath, raw ?? JSON.stringify({ ok: true, repo, pr, gate, headSha: stampedHead, allPassed: true, suites: [] }), "utf8");
  return artifactPath;
}

{
  const VALIDATION_HEAD = "abc1234000000000000000000000000000000000";
  const args = (repoRoot) => ({ repo: "owner/repo", pr: 17, gate: "pre_approval_gate", headSha: VALIDATION_HEAD, repoRoot });
  const refusal = /validation artifact tmp\/gate-context\/owner-repo\/pr-17\/pre_approval_gate-abc1234000000000000000000000000000000000\.validation\.json .*run-gate-validation\.mjs/s;

  test("assertGateValidationArtifact refuses when the artifact is absent", async () => {
    await withTempDir(async (tempDir) => {
      await writeFile(path.join(tempDir, ".devloops"), "version: 1\n", "utf8");
      await assert.rejects(assertGateValidationArtifact(args(tempDir)), (error) => refusal.test(error.message) && /is absent/.test(error.message));
    });
  });

  test("assertGateValidationArtifact renders its remedy from the injected env, not process.env", async () => {
    await withTempDir(async (tempDir) => {
      await writeFile(path.join(tempDir, ".devloops"), "version: 1\n", "utf8");
      await assert.rejects(
        assertGateValidationArtifact({ ...args(tempDir), env: { CLAUDECODE: "1" } }),
        /dev-loops-run --repo-root <checkout> cli\/index\.mjs gate resolve-validation/,
      );
      await assert.rejects(
        assertGateValidationArtifact({ ...args(tempDir), env: {} }),
        (error) => /dev-loops gate resolve-validation/.test(error.message) && !/dev-loops-run/.test(error.message),
      );
    });
  });

  test("assertGateValidationArtifact names the PR base in its rerun command", async () => {
    await withTempDir(async (tempDir) => {
      await writeFile(path.join(tempDir, ".devloops"), "version: 1\n", "utf8");
      await assert.rejects(assertGateValidationArtifact(args(tempDir)), /resolve-validation [^\n]*--head-sha abc1234\d* --base <the PR's base branch>, which writes/);
    });
  });

  test("assertGateValidationArtifact refuses when the artifact is unreadable", async () => {
    await withTempDir(async (tempDir) => {
      await writeFile(path.join(tempDir, ".devloops"), "version: 1\n", "utf8");
      await stageValidationArtifact(tempDir, { gate: "pre_approval_gate", headSha: VALIDATION_HEAD, raw: "{not json" });
      await assert.rejects(assertGateValidationArtifact(args(tempDir)), (error) => refusal.test(error.message) && /is unreadable/.test(error.message));
    });
  });

  test("assertGateValidationArtifact refuses when the artifact is stamped with another head", async () => {
    await withTempDir(async (tempDir) => {
      await writeFile(path.join(tempDir, ".devloops"), "version: 1\n", "utf8");
      await stageValidationArtifact(tempDir, { gate: "pre_approval_gate", headSha: VALIDATION_HEAD, stampedHead: "b".repeat(40) });
      await assert.rejects(assertGateValidationArtifact(args(tempDir)), (error) => refusal.test(error.message) && /stamped with head b{40}/.test(error.message));
    });
  });

  test("assertGateValidationArtifact passes when a matching artifact is present", async () => {
    await withTempDir(async (tempDir) => {
      await writeFile(path.join(tempDir, ".devloops"), "version: 1\n", "utf8");
      await stageValidationArtifact(tempDir, { gate: "pre_approval_gate", headSha: VALIDATION_HEAD });
      await assertGateValidationArtifact(args(tempDir));
    });
  });

  test("assertGateValidationArtifact accepts a typed incomplete artifact stamped with the reviewed head", async () => {
    await withTempDir(async (tempDir) => {
      await writeFile(path.join(tempDir, ".devloops"), "version: 1\n", "utf8");
      await stageValidationArtifact(tempDir, {
        gate: "pre_approval_gate", headSha: VALIDATION_HEAD,
        raw: JSON.stringify({
          ok: false, status: "incomplete", allPassed: false, repo: "owner/repo", pr: 17, gate: "pre_approval_gate",
          headSha: VALIDATION_HEAD, profile: "targeted", reason: "packageManager does not pin an exact Bun version",
          generatedAt: "2026-09-28T00:00:00.000Z", suites: [],
        }),
      });
      await assertGateValidationArtifact(args(tempDir));
    });
  });

  // assertGateValidationArtifact checks existence and head stamp only, so failed, incomplete,
  // not_configured and ci-authoritative records all prove the round resolved validation; reviewers read the status.
  test("assertGateValidationArtifact accepts failed, incomplete, not_configured and ci-authoritative artifacts stamped with the reviewed head", async () => {
    const base = { repo: "owner/repo", pr: 17, gate: "pre_approval_gate", headSha: VALIDATION_HEAD, suites: [] };
    const artifacts = [
      { ...base, ok: true, status: "not_configured", allPassed: false, warning: "validation not performed: no validation is configured and the PR head has no CI checks. Set validation.mode: local (with validation.fullCommand when needed) to run validation locally, or configure CI for the default ci-only mode, in .devloops." },
      { ...base, ok: false, status: "failed", allPassed: false, reason: "current-head CI is failure" },
      { ...base, ok: false, status: "incomplete", allPassed: false, reason: "current-head CI is pending" },
      { ...base, ok: true, status: "complete", allPassed: true, authority: "ci-authoritative" },
    ];
    for (const artifact of artifacts) {
      await withTempDir(async (tempDir) => {
        await writeFile(path.join(tempDir, ".devloops"), "version: 1\n", "utf8");
        await stageValidationArtifact(tempDir, { gate: "pre_approval_gate", headSha: VALIDATION_HEAD, raw: JSON.stringify(artifact) });
        await assertGateValidationArtifact(args(tempDir));
      });
    }
  });

  test("assertGateValidationArtifact reads a non-default --context-tmp-root and refuses it without the option", async () => {
    await withTempDir(async (tempDir) => {
      await writeFile(path.join(tempDir, ".devloops"), "version: 1\n", "utf8");
      const artifactPath = path.resolve(tempDir, buildValidationResultsPath({ repo: "owner/repo", pr: 17, gate: "pre_approval_gate", headSha: VALIDATION_HEAD, tmpRoot: "alt-tmp" }));
      await mkdir(path.dirname(artifactPath), { recursive: true });
      await writeFile(artifactPath, JSON.stringify({ ok: true, headSha: VALIDATION_HEAD, allPassed: true, suites: [] }), "utf8");
      await assertGateValidationArtifact({ ...args(tempDir), contextTmpRoot: "alt-tmp" });
      await assert.rejects(assertGateValidationArtifact(args(tempDir)), (error) => refusal.test(error.message) && /is absent/.test(error.message));
    });
  });

  test("parseUpsertCheckpointVerdictCliArgs reads --context-tmp-root and rejects an empty value", () => {
    const required = ["--repo", "owner/repo", "--pr", "17", "--head-sha", VALIDATION_HEAD, "--verdict", "clean", "--findings-summary", "none", "--next-action", "merge", "--execution-mode", "fanout_fanin"];
    assert.equal(parseUpsertCheckpointVerdictCliArgs([...required, "--context-tmp-root", "alt-tmp"]).contextTmpRoot, "alt-tmp");
    assert.throws(() => parseUpsertCheckpointVerdictCliArgs(["--context-tmp-root", " "]), /--context-tmp-root requires a non-empty path/);
  });
}

// Two-arm guard: a requireFanoutEvidence fanout_fanin verdict-post is REFUSED
// when write-gate-findings-log.mjs's canonical durable ledger for the reviewed
// head is absent, and SUCCEEDS once it is present — pinning both arms so the
// refusal is proven to be gated on the durable write, not always-on. This
// closes the local write-skip the CI gate-evidence check (--skip-fanout-ledger-check)
// cannot cover.
const POSTGATE_FANOUT_HEAD = "abc1234000000000000000000000000000000000";

test("upsert-checkpoint-verdict REFUSES a requireFanoutEvidence fanout_fanin verdict when the durable ledger is absent", async () => {
  await withTempDir(async (tempDir) => {
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: true\n", "utf8");
    const findingsPath = path.join(tempDir, "findings.json");
    await writeFile(findingsPath, JSON.stringify([
      { angle: "pr-description", verdict: "clean", findings: [] },
      { angle: "holistic", verdict: "clean", findings: [] },
    ]), "utf8");

    const env = await writeGhStub(tempDir, [
      ...buildGateCoordinationEntries({ isDraft: true, statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }] }),
    ], { repeatLastOnOverflow: true });
    const result = await runNode([
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", POSTGATE_FANOUT_HEAD,
      "--verdict", "clean", "--findings-severity-counts", '{"high":0}',
      "--findings-json", findingsPath, "--next-action", "mark ready for review",
      "--execution-mode", "fanout_fanin",
    ], { env, cwd: tempDir });
    assert.equal(result.code, 1, result.stderr);
    const payload = JSON.parse(result.stderr);
    assert.equal(payload.ok, false);
    // The refusal names the missing canonical ledger path and the write step.
    assert.match(payload.error, /no durable findings-log ledger exists for the reviewed head/);
    assert.match(payload.error, new RegExp(`tmp/gate-findings/owner-repo/pr-17/draft_gate-${POSTGATE_FANOUT_HEAD}\\.json`));
    assert.match(payload.error, /write-gate-findings-log\.mjs/);
  }, { prefix: "dev-loops-upsert-postgate-fanout-refuse-" });
});

test("upsert-checkpoint-verdict ACCEPTS a requireFanoutEvidence fanout_fanin verdict once the durable ledger is present", async () => {
  await withTempDir(async (tempDir) => {
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: true\n", "utf8");
    await stageDurableLedger(tempDir, { headSha: POSTGATE_FANOUT_HEAD });
    const findingsPath = path.join(tempDir, "findings.json");
    await writeFile(findingsPath, JSON.stringify([
      { angle: "pr-description", verdict: "clean", findings: [] },
      { angle: "holistic", verdict: "clean", findings: [] },
    ]), "utf8");

    const env = await writeGhStub(tempDir, [
      ...buildGateCoordinationEntries({ isDraft: true, statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }] }),
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        stdout: '{"id":301,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-301"}\n',
      },
    ], { repeatLastOnOverflow: true });
    const result = await runNode([
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", POSTGATE_FANOUT_HEAD,
      "--verdict", "clean", "--findings-severity-counts", '{"high":0}',
      "--findings-json", findingsPath, "--next-action", "mark ready for review",
      "--execution-mode", "fanout_fanin",
    ], { env, cwd: tempDir });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).executionMode, "fanout_fanin");
  }, { prefix: "dev-loops-upsert-postgate-fanout-accept-" });
});

test("upsert-checkpoint-verdict REFUSES a fanout_fanin verdict when the ledger exists but the validation artifact is absent", async () => {
  await withTempDir(async (tempDir) => {
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: true\n", "utf8");
    await stageDurableLedger(tempDir, { headSha: POSTGATE_FANOUT_HEAD });
    await rm(path.resolve(tempDir, buildValidationResultsPath({ repo: "owner/repo", pr: 17, gate: "draft_gate", headSha: POSTGATE_FANOUT_HEAD, tmpRoot: "tmp" })));
    const findingsPath = path.join(tempDir, "findings.json");
    await writeFile(findingsPath, JSON.stringify([
      { angle: "pr-description", verdict: "clean", findings: [] },
      { angle: "holistic", verdict: "clean", findings: [] },
    ]), "utf8");
    const env = await writeGhStub(tempDir, [
      ...buildGateCoordinationEntries({ isDraft: true, statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }] }),
    ], { repeatLastOnOverflow: true });
    const result = await runNode([
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", POSTGATE_FANOUT_HEAD,
      "--verdict", "clean", "--findings-severity-counts", '{"high":0}',
      "--findings-json", findingsPath, "--next-action", "mark ready for review",
      "--execution-mode", "fanout_fanin",
    ], { env, cwd: tempDir });
    assert.equal(result.code, 1, result.stderr);
    const payload = JSON.parse(result.stderr);
    assert.match(payload.error, /validation artifact .*draft_gate-abc1234000000000000000000000000000000000\.validation\.json is absent/);
    assert.match(payload.error, /run-gate-validation\.mjs/);
  }, { prefix: "dev-loops-upsert-postgate-validation-refuse-" });
});

test("upsert-checkpoint-verdict posts an inline verdict without restriction when requireFanoutEvidence is false", async () => {
  await withTempDir(async (tempDir) => {
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: false\n", "utf8");
    const env = await writeGhStub(tempDir, [
      ...buildGateCoordinationEntries({ isDraft: true, statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }] }),
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        stdout: '{"id":401,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-401"}\n',
      },
    ], { repeatLastOnOverflow: true });
    const result = await runNode([
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean", "--findings-severity-counts", '{"high":0}',
      "--findings-summary", "no issues found", "--next-action", "mark ready for review",
      "--execution-mode", "inline_single_agent", "--inline-reason", "opted out of fan-out evidence",
    ], { env, cwd: tempDir });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).ok, true);
  }, { prefix: "dev-loops-upsert-postgate-opted-out-" });
});

// A gate:full label always forces the full fan-out — scope is not even measured
// — so an inline verdict for a gate:full-labelled PR is refused at post time
// even when the merge-base scope would otherwise be under threshold. Kills the
// mutation `hasFullLabel = false` on the post-time light-facts fetch (the label
// is a first-class term of the acceptance predicate, resolved from the PR only
// at post time on this boundary).
test("upsert-checkpoint-verdict refuses an inline verdict at post time when the PR carries the gate:full label", async () => {
  await withTempDir(async (tempDir) => {
    await writeFile(path.join(tempDir, ".devloops"), [
      "version: 1",
      "gates:",
      "  requireFanoutEvidence: true",
      "localImplementation:",
      "  lightMode:",
      "    enabled: true",
      "    maxFiles: 5",
      "    maxLines: 50",
      "",
    ].join("\n"), "utf8");
    const env = await writeGhStub(tempDir, [
      ...buildGateCoordinationEntries({ isDraft: true, statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }] }),
      // light-facts fetch returns a gate:full label: the carve-out cannot apply
      // (the label always forces fan-out, scope is not even measured).
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "baseRefOid,labels"], stdout: '{"baseRefOid":"0000000000000000000000000000000000000000","labels":[{"name":"gate:full"}]}\n' },
    ], { repeatLastOnOverflow: true });
    const result = await runNode([
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean", "--findings-severity-counts", '{"high":0}',
      "--findings-summary", "no issues found", "--next-action", "mark ready for review",
      "--execution-mode", "inline_single_agent", "--inline-reason", "gate:full forces fan-out",
    ], { env, cwd: tempDir });
    assert.equal(result.code, 1, result.stderr);
    const payload = JSON.parse(result.stderr);
    assert.equal(payload.ok, false);
    assert.match(payload.error, /inline gate verdicts are not accepted/);
  }, { prefix: "dev-loops-upsert-postgate-gatefull-refuse-" });
});

// pre_approval_gate is the gate that actually gates merge, so post-time
// enforcement must cover it too — not only draft_gate. Every existing post-time
// test posts --gate draft_gate; this kills the mutation that removes the
// pre_approval_gate candidate marker entirely (the `gate === "pre_approval_gate"
// ? candidateMarker : inactiveMarker` branch), which would silently exempt the
// most important surface from enforcement.
test("upsert-checkpoint-verdict refuses an inline pre_approval_gate verdict at post time under requireFanoutEvidence", async () => {
  await withTempDir(async (tempDir) => {
    // lightMode disabled so the lazy light-facts fetch does not fire (no fetch
    // needed to prove the marker is evaluated); requireFanoutEvidence on so the
    // pre_approval_gate candidate marker IS evaluated by enforcePostTimeFanoutMode.
    // maxFiles/maxLines are schema-required on a present lightMode object, and
    // the poster now refuses outright on a schema-invalid config.
    await writeFile(path.join(tempDir, ".devloops"), [
      "version: 1",
      "gates:",
      "  requireFanoutEvidence: true",
      "localImplementation:",
      "  lightMode:",
      "    enabled: false",
      "    maxFiles: 5",
      "    maxLines: 200",
      "",
    ].join("\n"), "utf8");
    const env = await writeGhStub(tempDir, [
      ...buildGateCoordinationEntries({
        isDraft: false,
        statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
        // A Copilot review on the current head lets the coordination state allow
        // pre_approval_gate entry (otherwise gateActionForbidden refuses with
        // "request Copilot review before any pre_approval_gate entry" before
        // enforcement runs — which would not exercise the marker path).
        reviews: [{ author: { login: "copilot-pull-request-reviewer" }, state: "COMMENTED", submittedAt: "2026-05-31T20:00:00Z", commit: { oid: "abc1234000000000000000000000000000000000" } }],
        issueComments: [buildGateComment({})],
      }),
    ], { repeatLastOnOverflow: true });
    const result = await runNode([
      "--repo", "owner/repo", "--pr", "17", "--gate", "pre_approval_gate", "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean", "--findings-severity-counts", '{"high":0}',
      "--findings-summary", "no issues found", "--next-action", "merge ready",
      "--execution-mode", "inline_single_agent", "--inline-reason", "single-agent pre-approval",
    ], { env, cwd: tempDir });
    assert.equal(result.code, 1, result.stderr);
    const payload = JSON.parse(result.stderr);
    assert.equal(payload.ok, false);
    assert.match(payload.error, /inline gate verdicts are not accepted/);
  }, { prefix: "dev-loops-upsert-postgate-preapproval-refuse-" });
});

// One shared fixture, driven through BOTH the post-time refusal
// (upsertCheckpointVerdict, via enforcePostTimeFanoutMode) and the merge-time
// rejection (buildFanoutEnforcement + evaluateInlineFanoutMode, exactly as
// buildPreMergeGateCheck calls it) — proving the two boundaries reach the
// SAME verdict from the SAME facts because they share the one predicate.
test("upsert-checkpoint-verdict post-time refusal and detect-checkpoint-evidence merge-time rejection agree on the same fixture", async () => {
  await withTempDir(async (tempDir) => {
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: true\n", "utf8");
    const fixture = {
      repo: "owner/repo",
      pr: 17,
      gate: "draft_gate",
      headSha: "abc1234000000000000000000000000000000000",
      executionMode: "inline_single_agent",
      inlineReason: "shared fixture: over-threshold local change",
    };

    // Post-time: the verdict does not exist yet — upsertCheckpointVerdict must
    // refuse to record it.
    const env = await writeGhStub(tempDir, [
      ...buildGateCoordinationEntries({ isDraft: true, statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }], headSha: fixture.headSha }),
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "baseRefOid,labels"], exitCode: 1, stderr: "gh: rate limited\n" },
    ]);
    const postTimeResult = await runNode([
      "--repo", fixture.repo, "--pr", String(fixture.pr), "--gate", fixture.gate, "--head-sha", fixture.headSha,
      "--verdict", "clean", "--findings-summary", "reviewed inline", "--next-action", "fix then re-gate",
      "--execution-mode", fixture.executionMode, "--inline-reason", fixture.inlineReason,
    ], { env, cwd: tempDir });
    assert.equal(postTimeResult.code, 1);
    const postTimeError = JSON.parse(postTimeResult.stderr).error;

    // Merge-time: simulate the SAME verdict as if it HAD been posted (a marker
    // read back off the PR) and ask the exact merge-time predicate the same
    // question, from the same config/fixture facts.
    const { config } = await loadDevLoopConfig({ repoRoot: tempDir });
    const postedMarker = { visible: true, executionMode: fixture.executionMode, inlineReason: fixture.inlineReason, headSha: fixture.headSha };
    const invisibleMarker = { visible: false };
    const mergeTimeEnforcement = await buildFanoutEnforcement({
      repo: fixture.repo,
      pr: fixture.pr,
      currentHeadSha: fixture.headSha,
      draftGateMarker: postedMarker,
      preApprovalGateMarker: invisibleMarker,
      config,
      cwd: tempDir,
      hasFullLabel: false,
      baseRef: null,
    });
    assert.equal(mergeTimeEnforcement.required, true);
    const mergeTimeGate = mergeTimeEnforcement.gates.find((g) => g.name === "draft_gate");
    const mergeTimeError = evaluateInlineFanoutMode(mergeTimeGate, mergeTimeEnforcement);

    assert.ok(mergeTimeError, "expected merge-time to also reject this fixture");
    // Post-time wraps the SAME per-gate message with post-time framing; assert
    // the underlying diagnosis (the merge-time message) is verbatim-contained,
    // not paraphrased or re-derived.
    assert.ok(
      postTimeError.includes(mergeTimeError),
      `expected post-time error to contain the merge-time message verbatim.\npost-time: ${postTimeError}\nmerge-time: ${mergeTimeError}`,
    );
  }, { prefix: "dev-loops-upsert-postgate-agree-" });
});

// The documented tier-4 (withheld) posting path: a fanout_fanin round consolidate-fanin
// could not render even at minimum shape has neither --out nor --findings-json available
// (see the sub-loop contract's "Execution mode and fan-out evidence enforcement"), so the
// caller posts with --findings-summary only — no --findings-json. draft_gate configures a
// mandatory angle (pr-description) by default, and this call carries neither --findings-json
// nor --findings-ledger — i.e. no coverage proof at all — so it is now REFUSED fail-closed
// (this used to be the exact reachable bypass: enforcement was a policy obligation on the
// agent, not a mechanism). See the sibling --findings-ledger tests below for the covered
// and refused-for-missing-angle withheld shapes that DO carry proof.
test("upsert-checkpoint-verdict refuses a withheld (tier-4) fanout_fanin round via --findings-summary alone when the gate has a mandatory angle and neither --findings-json nor --findings-ledger is supplied", async () => {
  await withTempDir(async (tempDir) => {
    const env = await writeGhStub(tempDir, [
      ...buildGateCoordinationEntries({ isDraft: true, statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }] }),
    ]);
    const result = await runNode([
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "findings_present",
      "--findings-summary", "round withheld: too wide to render even at minimum shape — recorded in the disposition ledger",
      "--next-action", "fix must-fix then re-gate", "--execution-mode", "fanout_fanin",
    ], { env });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /requires coverage proof via --findings-json or --findings-ledger/);
  }, { prefix: "dev-loops-upsert-tier4-findings-summary-" });
});

test("upsert-checkpoint-verdict posts a withheld fanout_fanin round via --findings-summary alone when the gate has NO mandatory angle configured", async () => {
  await withTempDir(async (tempDir) => {
    // draft_gate's mandatory angles (pr-description, holistic) disabled via a
    // D3 merge-by-name override, so mandatoryAngles resolves empty and the
    // coverage guard never engages — pinning the escape hatch every
    // no-mandatory-angle consumer repo relies on.
    await writeFile(path.join(tempDir, ".devloops"), [
      "version: 1",
      "gates:",
      "  draft:",
      "    angles:",
      "      - name: pr-description",
      "        enabled: false",
      "      - name: holistic",
      "        enabled: false",
      "",
    ].join("\n"), "utf8");
    // requireFanoutEvidence defaults on (schema default), so this fanout_fanin
    // post still needs the durable ledger present; stage it so the test keeps
    // exercising the no-mandatory-angle coverage escape, not the ledger refusal.
    await stageDurableLedger(tempDir, { headSha: "abc1234000000000000000000000000000000000" });
    const env = await writeGhStub(tempDir, [
      ...buildGateCoordinationEntries({ isDraft: true, statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }] }),
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        assertStdinIncludes: ["**Execution mode:** fanout_fanin"],
        stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-101"}\n',
      },
    ]);
    const result = await runNode([
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "findings_present",
      "--findings-summary", "round withheld: too wide to render even at minimum shape — recorded in the disposition ledger",
      "--next-action", "fix must-fix then re-gate", "--execution-mode", "fanout_fanin",
    ], { env, cwd: tempDir });
    assert.equal(result.code, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.executionMode, "fanout_fanin");
  }, { prefix: "dev-loops-upsert-tier4-no-mandatory-" });
});

test("upsert-checkpoint-verdict CLI fails closed for inline mode without --inline-reason", async () => {
  // End-to-end argument-error path: a complete call that resolves to the default
  // inline mode but omits --inline-reason exits 1 with a clear argument error
  // (FIX B). runNodeHelper is used directly so no inline reason is auto-appended.
  const args = [
    "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000",
    "--verdict", "clean", "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
    "--findings-summary", "no issues found", "--next-action", "mark ready for review",
  ];
  const result = await runNodeHelper(scriptPath, args, {
    env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }),
  });
  assert.equal(result.code, 1);
  const payload = JSON.parse(result.stderr);
  assert.equal(payload.ok, false);
  assert.match(payload.error, /--inline-reason is required for executionMode inline_single_agent/i);
});

// ADR 0248: a stranger's round-bearing review and verdict comment never raise the stamped round.
test("upsert-checkpoint-verdict --findings-ledger: a stranger's round=3 review and prior-head verdict comment do not raise the round (ADR 0248)", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeSingleSurfaceLedger(tempDir, [BODY_FILED_FINDING]);
    const stranger = { author_association: "NONE", user: { login: "stranger", type: "User" } };
    const forgedReview = { id: 900, body: `<!-- dev-loops:gate-findings-review draft_gate ${SINGLE_SURFACE_HEAD} round=3 -->`, ...stranger };
    const forgedVerdict = { id: 901, body: `<!-- dev-loops:gate-review draft_gate ${"b".repeat(40)} -->\ngate: draft_gate\nhead sha: ${"b".repeat(40)}\nverdict: clean`, ...stranger };
    const findingsPath = path.join(tempDir, "findings.json");
    await writeFile(findingsPath, JSON.stringify([
      { angle: "pr-description", verdict: "clean", findings: [] },
      { angle: "scope", verdict: "clean", findings: [] },
      { angle: "holistic", verdict: "clean", findings: [] },
      { angle: "correctness", verdict: "clean", findings: [] },
      { angle: "coverage", verdict: "findings_present", findings: [{ severity: "worth-fixing-now", summary: BODY_FILED_FINDING.summary, judgeDisposition: "act" }] },
    ]), "utf8");
    const entries = [
      ...singleSurfaceLeadingEntries({ reviews: [forgedReview], issueComments: [forgedVerdict], lightFacts: false }),
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        stdout: '{"id":701,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-701"}\n',
      },
    ];
    const { runChild, calls } = makeGhMock(entries);
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo",
      pr: 17,
      gate: "draft_gate",
      headSha: SINGLE_SURFACE_HEAD,
      verdict: "findings_present",
      findingsJson: findingsPath,
      findingsLedger: ledgerPath,
      nextAction: "stay draft and fix",
      executionMode: "fanout_fanin",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
    assert.equal(result.round, 1);
    const post = calls.find((c) => c.args.includes("repos/owner/repo/pulls/17/reviews") && c.args.includes("POST"));
    assert.match(JSON.parse(post.stdinText).body, /^<!-- dev-loops:gate-findings-review draft_gate [0-9a-f]{40} round=1 -->$/m);
  }, { prefix: "dev-loops-upsert-round-trust-" });
});

// ---------------------------------------------------------------------------
// Single-surface gate rounds (--findings-ledger)
// ---------------------------------------------------------------------------

const SINGLE_SURFACE_HEAD = "abc1234000000000000000000000000000000000";

// A minimal in-diff patch: new-file lines 1-4 of src/db.mjs are commentable.
const SINGLE_SURFACE_PATCH = ["@@ -1,3 +1,5 @@", " line1", "-old line2", "+new line2", "+new line3", " line4"].join("\n");

async function writeSingleSurfaceLedger(tempDir, findings, overrides = {}) {
  // These tests are about the finding-surface/ledger mechanics, not fan-out
  // evidence, and use a bare tempDir as repoRoot (schema default:
  // requireFanoutEvidence: true) — disable it unless a test already staged
  // its own .devloops (e.g. for angle-pool configuration) before calling this.
  const devloopsPath = path.join(tempDir, ".devloops");
  try {
    await readFile(devloopsPath, "utf8");
  } catch {
    await writeFile(devloopsPath, "version: 1\ngates:\n  requireFanoutEvidence: false\n", "utf8");
  }
  const ledgerPath = path.join(tempDir, "ledger.json");
  await writeFile(ledgerPath, JSON.stringify({
    repo: "owner/repo",
    pr: 17,
    gate: "draft_gate",
    headSha: SINGLE_SURFACE_HEAD,
    verdict: "findings_present",
    findings,
    ...overrides,
  }), "utf8");
  return ledgerPath;
}

// The gh calls a --findings-ledger round makes, in order: the coordination
// context + internal-only probe, then the finding-surface reads
// (login, reviews, issue comments, threads, PR files).
function singleSurfaceLeadingEntries({ isDraft = true, issueComments = [], reviews = [], threads = [], files = [{ filename: "src/db.mjs", patch: SINGLE_SURFACE_PATCH }], lightFacts = reviews.length > 0 } = {}) {
  const entries = [
    {
      assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
      stdout: JSON.stringify({ number: 17, state: "OPEN", isDraft, headRefOid: SINGLE_SURFACE_HEAD, body: DEFAULT_TEST_PR_BODY, closingIssuesReferences: [], reviews: [], statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS", name: "ci" }] }) + "\n",
    },
    { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[],"teams":[]}\n' },
    { assertArgs: ["api", "graphql", "pr=17"], stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n' },
    { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"], stdout: JSON.stringify({ headRefOid: SINGLE_SURFACE_HEAD }) + "\n" },
    { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: JSON.stringify(issueComments) + "\n" },
    { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"], stdout: JSON.stringify(reviews) + "\n" },
    // A visible same-head inline verdict makes detect-checkpoint-evidence fetch
    // the light-mode facts (base ref + labels) before the internal-only probe.
    ...(lightFacts ? [{ assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "baseRefOid,labels"], stdout: '{"baseRefOid":"0000000000000000000000000000000000000000","labels":[]}\n' }] : []),
    { assertArgs: ["api", "user"], stdout: '{"login":"gate-bot"}\n' },
    // The evidence detector also resolves the viewer for its trusted-or-viewer filter (ADR 0248).
    ...(reviews.length > 0 ? [{ assertArgs: ["api", "user"], stdout: '{"login":"gate-bot"}\n' }] : []),
    { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "files"], stdout: "src/db.mjs\n" },
    { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"], stdout: JSON.stringify(reviews) + "\n" },
    { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: JSON.stringify(issueComments) + "\n" },
    {
      assertArgs: ["api", "graphql"],
      assertArgContains: ["reviewThreads"],
      stdout: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: threads } } } } }) + "\n",
    },
    ...(files === null ? [] : [{ assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/files?per_page=100"], stdout: JSON.stringify(files) + "\n" }]),
  ];
  // Finding-surface reads are intentionally parallel/order-independent.
  // Claims mode validates each exact route without coupling the fixture to
  // promise scheduling order.
  for (const entry of entries) entry.matchByClaims = true;
  return entries;
}

const LOCATABLE_FINDING = { severity: "must-fix", angle: "correctness", summary: "SQL injection in the query builder", files: ["src/db.mjs"], line: 2, recommendation: "parameterize it" };
// #2263: at/above the default "medium" inline severity floor, so this
// fixture's own documented AC (body-filed, not folded) stays exercised
// independent of the fold behavior, which gets its own dedicated tests below.
const BODY_FILED_FINDING = { severity: "worth-fixing-now", angle: "coverage", summary: "inconsistent casing in constants" };

// AC1 + AC2: one review carries the verdict fields, the reduced per-angle
// digest, the body-filed finding, and the locatable finding as an INLINE
// comment — each finding's text appearing exactly once across the round.
test("upsert-checkpoint-verdict --findings-ledger posts ONE review: inline locatable finding, body-filed rest, counts-only digest", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeSingleSurfaceLedger(tempDir, [LOCATABLE_FINDING, BODY_FILED_FINDING]);
    const findingsPath = path.join(tempDir, "findings.json");
    await writeFile(findingsPath, JSON.stringify([
      { angle: "pr-description", verdict: "clean", findings: [] },
      { angle: "scope", verdict: "clean", findings: [] },
      { angle: "holistic", verdict: "clean", findings: [] },
      { angle: "correctness", verdict: "findings_present", findings: [{ severity: "must-fix", summary: LOCATABLE_FINDING.summary, judgeDisposition: "reject", file: "src/db.mjs", line: 2 }] },
      { angle: "coverage", verdict: "findings_present", findings: [{ severity: "worth-fixing-now", summary: BODY_FILED_FINDING.summary, judgeDisposition: "act" }] },
    ]), "utf8");

    let postedPayload = null;
    const entries = [
      ...singleSurfaceLeadingEntries(),
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        stdout: '{"id":701,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-701"}\n',
      },
    ];
    // No repeatLastOnOverflow: `entries` already covers every call the happy
    // path makes, so ANY extra gh call (a second review post above all) exits
    // 97 and fails the run rather than being answered with the same payload.
    const { runChild, calls } = makeGhMock(entries);
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo",
      pr: 17,
      gate: "draft_gate",
      headSha: SINGLE_SURFACE_HEAD,
      verdict: "findings_present",
      findingsJson: findingsPath,
      findingsLedger: ledgerPath,
      nextAction: "stay draft and fix",
      executionMode: "fanout_fanin",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });

    assert.equal(result.action, "created");
    assert.equal(result.surface, "review");
    assert.equal(result.round, 1);
    assert.equal(result.inlineComments, 1);
    assert.equal(result.bodyFiled, 1);
    assert.equal(result.suppressed, 0);

    const postCalls = calls.filter((c) => c.args.includes("repos/owner/repo/pulls/17/reviews") && c.args.includes("POST"));
    assert.equal(postCalls.length, 1);
    postedPayload = JSON.parse(postCalls[0].stdinText);
    assert.equal(postedPayload.event, "COMMENT");
    assert.equal(postedPayload.commit_id, SINGLE_SURFACE_HEAD);

    // The locatable finding's full text lives ENTIRELY on its own inline
    // comment (#1942, pivoted to the two-track shape) — the body never
    // restates or per-row references it, only the aggregate
    // `**Inline findings:**` count/pointer line.
    assert.equal(postedPayload.comments.length, 1);
    assert.equal(postedPayload.comments[0].path, "src/db.mjs");
    assert.equal(postedPayload.comments[0].line, 2);
    assert.equal(postedPayload.comments[0].side, "RIGHT");
    assert.match(postedPayload.comments[0].body, /SQL injection in the query builder/);
    assert.doesNotMatch(postedPayload.body, /SQL injection in the query builder/, "a locatable finding's full text must never be echoed in the body");
    assert.match(postedPayload.body, /\*\*Inline findings:\*\* 1 \(🔴 1 high\) — on the diff, see Files changed\. Angles: correctness\.$/m);

    // The body-filed finding's text appears exactly once in the body (its
    // own body-only bullet — never a table, never echoed on an inline comment
    // too).
    assert.equal(postedPayload.body.split(BODY_FILED_FINDING.summary).length - 1, 1);

    // The body-only bulleted list carries the non-locatable finding's own
    // text, and the clean angles collapse into one trailing roster line.
    assert.match(postedPayload.body, /^- 🟠 medium — inconsistent casing in constants — judge: _`act`_ _\(coverage\)_$/m);
    assert.match(postedPayload.body, /^\*\*Clean \(3\):\*\* pr-description, scope, holistic$/m);
    // The body-filed finding still stamps its own invisible marker (#1942) —
    // load-bearing for cross-round suppression/deferral, never rendered as
    // visible text.
    assert.match(postedPayload.body, /^<!-- dev-loops:finding [0-9a-f]{16} severity=medium angle=coverage round=1 -->$/m);
    // The gate-scoped round marker rides on the same body.
    assert.match(postedPayload.body, /^<!-- dev-loops:gate-findings-review draft_gate [0-9a-f]{40} round=1 -->$/m);
  }, { prefix: "dev-loops-upsert-single-surface-" });
});

test("upsert-checkpoint-verdict --findings-ledger shows the evidence-only label for an evidence_only act finding copied from --findings-json (#3197)", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeSingleSurfaceLedger(tempDir, [BODY_FILED_FINDING]);
    const findingsPath = path.join(tempDir, "findings.json");
    await writeFile(findingsPath, JSON.stringify([
      { angle: "pr-description", verdict: "clean", findings: [] },
      { angle: "scope", verdict: "clean", findings: [] },
      { angle: "holistic", verdict: "clean", findings: [] },
      { angle: "correctness", verdict: "clean", findings: [] },
      { angle: "coverage", verdict: "findings_present", findings: [{ severity: "worth-fixing-now", summary: BODY_FILED_FINDING.summary, judgeDisposition: "act", remedyKind: "evidence_only" }] },
    ]), "utf8");
    const { runChild, calls } = makeGhMock([
      ...singleSurfaceLeadingEntries(),
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        stdout: '{"id":701,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-701"}\n',
      },
    ]);
    await upsertCheckpointVerdict({
      repo: "owner/repo",
      pr: 17,
      gate: "draft_gate",
      headSha: SINGLE_SURFACE_HEAD,
      verdict: "findings_present",
      findingsJson: findingsPath,
      findingsLedger: ledgerPath,
      nextAction: "stay draft and fix",
      executionMode: "fanout_fanin",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
    const post = calls.find((c) => c.args.includes("repos/owner/repo/pulls/17/reviews") && c.args.includes("POST"));
    assert.match(JSON.parse(post.stdinText).body, /inconsistent casing in constants.*\(evidence only, no file change; its criterion stays unproven until the evidence lands\)/);
  }, { prefix: "dev-loops-upsert-evidence-only-ledger-" });
});

test("upsert-checkpoint-verdict --findings-ledger omits the evidence-only label when a same-fingerprint act sibling needs a file change (#3197)", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeSingleSurfaceLedger(tempDir, [BODY_FILED_FINDING]);
    const findingsPath = path.join(tempDir, "findings.json");
    const base = { severity: "worth-fixing-now", summary: BODY_FILED_FINDING.summary, judgeDisposition: "act" };
    await writeFile(findingsPath, JSON.stringify([
      { angle: "pr-description", verdict: "clean", findings: [] },
      { angle: "scope", verdict: "clean", findings: [] },
      { angle: "holistic", verdict: "clean", findings: [] },
      { angle: "correctness", verdict: "clean", findings: [] },
      { angle: "coverage", verdict: "findings_present", findings: [{ ...base, remedyKind: "evidence_only" }, { ...base }] },
    ]), "utf8");
    const { runChild, calls } = makeGhMock([
      ...singleSurfaceLeadingEntries(),
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        stdout: '{"id":701,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-701"}\n',
      },
    ]);
    await upsertCheckpointVerdict({
      repo: "owner/repo",
      pr: 17,
      gate: "draft_gate",
      headSha: SINGLE_SURFACE_HEAD,
      verdict: "findings_present",
      findingsJson: findingsPath,
      findingsLedger: ledgerPath,
      nextAction: "stay draft and fix",
      executionMode: "fanout_fanin",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
    const post = calls.find((c) => c.args.includes("repos/owner/repo/pulls/17/reviews") && c.args.includes("POST"));
    assert.doesNotMatch(JSON.parse(post.stdinText).body, /evidence only, no file change/);
  }, { prefix: "dev-loops-upsert-evidence-only-mixed-" });
});

// #3309: the ledger-label merge accepts pr_body as a judged remedyKind; the evidence-only label stays reserved for evidence_only.
test("upsert-checkpoint-verdict --findings-ledger accepts a pr_body act finding, with or without a mixed evidence_only sibling, and never shows the evidence-only label (#3309)", async () => {
  for (const [name, remedies] of [["all", ["pr_body"]], ["mixed", ["pr_body", "evidence_only"]]]) {
    await withTempDir(async (tempDir) => {
      const ledgerPath = await writeSingleSurfaceLedger(tempDir, [BODY_FILED_FINDING]);
      const findingsPath = path.join(tempDir, "findings.json");
      const base = { severity: "worth-fixing-now", summary: BODY_FILED_FINDING.summary, judgeDisposition: "act" };
      await writeFile(findingsPath, JSON.stringify([
        { angle: "pr-description", verdict: "clean", findings: [] },
        { angle: "scope", verdict: "clean", findings: [] },
        { angle: "holistic", verdict: "clean", findings: [] },
        { angle: "correctness", verdict: "clean", findings: [] },
        { angle: "coverage", verdict: "findings_present", findings: remedies.map((remedyKind) => ({ ...base, remedyKind })) },
      ]), "utf8");
      const { runChild, calls } = makeGhMock([
        ...singleSurfaceLeadingEntries(),
        {
          assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
          stdout: '{"id":701,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-701"}\n',
        },
      ]);
      await upsertCheckpointVerdict({
        repo: "owner/repo",
        pr: 17,
        gate: "draft_gate",
        headSha: SINGLE_SURFACE_HEAD,
        verdict: "findings_present",
        findingsJson: findingsPath,
        findingsLedger: ledgerPath,
        nextAction: "stay draft and fix",
        executionMode: "fanout_fanin",
      }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
      const post = calls.find((c) => c.args.includes("repos/owner/repo/pulls/17/reviews") && c.args.includes("POST"));
      const body = JSON.parse(post.stdinText).body;
      assert.match(body, /inconsistent casing in constants/, name);
      assert.doesNotMatch(body, /evidence only, no file change/, name);
    }, { prefix: `dev-loops-upsert-pr-body-${name}-` });
  }
});

// ---------------------------------------------------------------------------
// #2263: inlineSeverityFloor — locatable low/nit findings fold into the
// verdict body's collapsed <details> block instead of posting inline, at the
// default floor ("medium"). high stays inline unconditionally; lowering the
// floor is the documented escape hatch back to full inline posting.
// ---------------------------------------------------------------------------

const LOCATABLE_LOW_FINDING = { severity: "low", angle: "naming", summary: "inconsistent casing of a local constant", files: ["src/db.mjs"], line: 2 };
const LOCATABLE_NIT_FINDING = { severity: "nit", angle: "style", summary: "trailing whitespace", files: ["src/db.mjs"], line: 3 };

test("upsert-checkpoint-verdict --findings-ledger: at the default floor, a locatable low/nit folds into the body's <details> block — ZERO inline comments for either, high stays inline", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeSingleSurfaceLedger(tempDir, [LOCATABLE_FINDING, LOCATABLE_LOW_FINDING, LOCATABLE_NIT_FINDING]);
    const entries = [
      ...singleSurfaceLeadingEntries(),
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        stdout: '{"id":711,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-711"}\n',
      },
    ];
    const { runChild, calls } = makeGhMock(entries);
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo",
      pr: 17,
      gate: "draft_gate",
      headSha: SINGLE_SURFACE_HEAD,
      verdict: "findings_present",
      findingsSummary: "3 findings",
      findingsLedger: ledgerPath,
      nextAction: "stay draft and fix",
      executionMode: "inline_single_agent",
      inlineReason: "single-agent inline review (test)",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });

    assert.equal(result.action, "created");
    assert.equal(result.inlineComments, 1);
    assert.equal(result.bodyFiled, 0);
    assert.equal(result.folded, 2);

    const postCall = calls.find((c) => c.args.includes("repos/owner/repo/pulls/17/reviews") && c.args.includes("POST"));
    const posted = JSON.parse(postCall.stdinText);
    // Only the high finding produces an inline comment; the low/nit pair
    // never reaches createGateReview's `comments` array at all.
    assert.equal(posted.comments.length, 1);
    assert.match(posted.comments[0].body, /SQL injection in the query builder/);
    assert.doesNotMatch(JSON.stringify(posted.comments), /inconsistent casing of a local constant|trailing whitespace/);

    // Contrast with the all-folded case below (#2263): this round carries a
    // non-folded (must-fix) candidate needing a locatability decision, so the
    // diff round-trip DOES run.
    assert.ok(calls.some((c) => c.args.includes("repos/owner/repo/pulls/17/files?per_page=100")));

    // The collapsed <details> block carries both folded findings' visible text.
    assert.match(posted.body, /<details>/);
    assert.match(posted.body, /<summary>Details<\/summary>/);
    assert.match(posted.body, /^\*\*Not judged \(2\)\*\*$/m);
    assert.match(posted.body, /`src\/db\.mjs:2` \*\*low\*\* \(`naming`\): inconsistent casing of a local constant/);
    assert.match(posted.body, /\*\*nit\*\* \(`style`\): trailing whitespace/);
    // Each folded finding still stamps its own invisible marker, deferred.
    assert.match(posted.body, /^<!-- dev-loops:finding [0-9a-f]{16} severity=low angle=naming round=1 -->$/m);
    assert.match(posted.body, /^<!-- dev-loops:finding [0-9a-f]{16} severity=nit angle=style round=1 -->$/m);
  }, { prefix: "dev-loops-upsert-fold-default-floor-" });
});

async function postDispositionRound(tempDir, findings) {
  const ledgerPath = await writeSingleSurfaceLedger(tempDir, findings);
  const { runChild, calls } = makeGhMock([
    ...singleSurfaceLeadingEntries(),
    {
      assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
      stdout: '{"id":721,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-721"}\n',
    },
  ]);
  const result = await upsertCheckpointVerdict({
    repo: "owner/repo",
    pr: 17,
    gate: "draft_gate",
    headSha: SINGLE_SURFACE_HEAD,
    verdict: "findings_present",
    findingsSummary: `${findings.length} findings`,
    findingsLedger: ledgerPath,
    nextAction: "stay draft and fix",
    executionMode: "inline_single_agent",
    inlineReason: "single-agent inline review (test)",
  }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
  const postCall = calls.find((c) => c.args.includes("repos/owner/repo/pulls/17/reviews") && c.args.includes("POST"));
  const posted = JSON.parse(postCall.stdinText);
  return { result, body: posted.body, posted };
}

test("upsert-checkpoint-verdict --findings-ledger: the body shows act and blocking findings and folds the rest by judge disposition in one Details block", async () => {
  await withTempDir(async (tempDir) => {
    const { result, body } = await postDispositionRound(tempDir, [
      { severity: "low", angle: "naming", summary: "act low finding", judgeDisposition: "act" },
      { severity: "medium", angle: "coverage", summary: "defer medium finding", judgeDisposition: "defer" },
      { severity: "medium", angle: "dry", summary: "reject medium finding", judgeDisposition: "reject" },
      { severity: "must-fix", angle: "security", summary: "reject high finding", judgeDisposition: "reject" },
      { severity: "low", angle: "style", summary: "unjudged low finding" },
    ]);
    assert.equal(result.bodyFiled, 3);
    assert.equal(result.folded, 2);
    const details = body.slice(body.indexOf("<details>"));
    const visible = body.slice(0, body.indexOf("<details>"));
    assert.equal(body.match(/<details>/g).length, 1);
    for (const text of ["act low finding", "reject high finding", "defer medium finding"]) {
      assert.ok(visible.includes(text) && !details.includes(text), text);
    }
    for (const text of ["reject medium finding", "unjudged low finding"]) {
      assert.ok(details.includes(text) && !visible.includes(text), text);
    }
    for (const header of ["**Rejected (1)**", "**Not judged (1)**"]) {
      assert.ok(details.split("\n").includes(header), header);
    }
    // The act finding never carries a deferral stamp; a deferred one keeps it.
    assert.match(body, /^<!-- dev-loops:finding [0-9a-f]{16} severity=low angle=naming round=1 -->$/m);
    assert.match(body, /^<!-- dev-loops:finding [0-9a-f]{16} severity=medium angle=coverage round=1 disposition=deferred -->$/m);
    assert.match(body, /\*\*Next action:\*\* stay draft and fix/);
  }, { prefix: "dev-loops-upsert-disposition-split-" });
});

test("upsert-checkpoint-verdict --findings-ledger: only an act or unjudged finding opens a thread below high", async () => {
  await withTempDir(async (tempDir) => {
    const { result, body, posted } = await postDispositionRound(tempDir, [
      { severity: "medium", angle: "coverage", summary: "locatable reject medium", judgeDisposition: "reject", files: ["src/db.mjs"], line: 2 },
      { severity: "medium", angle: "dry", summary: "locatable defer medium", judgeDisposition: "defer", files: ["src/db.mjs"], line: 3 },
      { severity: "low", angle: "naming", summary: "locatable act low", judgeDisposition: "act", files: ["src/db.mjs"], line: 3 },
      { severity: "low", angle: "style", summary: "locatable defer low", judgeDisposition: "defer", files: ["src/db.mjs"], line: 2 },
      { severity: "medium", angle: "scope", summary: "body only reject medium", judgeDisposition: "reject" },
    ]);
    assert.equal(result.inlineComments, 1);
    assert.equal(result.bodyFiled, 1);
    assert.equal(result.folded, 3);
    const inline = JSON.stringify(posted.comments);
    assert.ok(inline.includes("locatable act low"));
    assert.ok(body.slice(0, body.indexOf("<details>")).includes("locatable defer medium"));
    const details = body.slice(body.indexOf("<details>"));
    for (const text of ["locatable reject medium", "locatable defer low", "body only reject medium"]) {
      assert.ok(details.includes(text) && !inline.includes(text), text);
    }
  }, { prefix: "dev-loops-upsert-disposition-inline-" });
});

test("upsert-checkpoint-verdict --findings-ledger: a round whose only finding is a locatable reject medium opens no thread and says rerun gate", async () => {
  await withTempDir(async (tempDir) => {
    const { body, posted } = await postDispositionRound(tempDir, [
      { severity: "medium", angle: "coverage", summary: "locatable reject medium", judgeDisposition: "reject", files: ["src/db.mjs"], line: 2 },
    ]);
    assert.deepEqual(posted.comments, []);
    assert.ok(body.includes("locatable reject medium"));
    assert.match(body, /\*\*Next action:\*\* rerun gate/);
    assert.doesNotMatch(body, /stay draft and fix/);
  }, { prefix: "dev-loops-upsert-disposition-locatable-nextaction-" });
});

test("upsert-checkpoint-verdict --findings-ledger: a round whose only finding is a rejected high keeps stay draft and fix", async () => {
  await withTempDir(async (tempDir) => {
    const { body, posted } = await postDispositionRound(tempDir, [
      { severity: "high", angle: "coverage", summary: "rejected high", judgeDisposition: "reject", files: ["src/db.mjs"], line: 2 },
    ]);
    assert.equal(posted.comments.length, 1);
    assert.match(body, /\*\*Next action:\*\* stay draft and fix/);
  }, { prefix: "dev-loops-upsert-disposition-rejected-high-" });
});

async function postWithFindingsJson(tempDir, ledgerFindings, jsonFindings) {
  const ledgerPath = await writeSingleSurfaceLedger(tempDir, ledgerFindings);
  const findingsPath = path.join(tempDir, "findings.json");
  await writeFile(findingsPath, JSON.stringify(jsonFindings), "utf8");
  const { runChild, calls } = makeGhMock([
    ...singleSurfaceLeadingEntries(),
    {
      assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
      stdout: '{"id":722,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-722"}\n',
    },
  ]);
  await upsertCheckpointVerdict({
    repo: "owner/repo",
    pr: 17,
    gate: "draft_gate",
    headSha: SINGLE_SURFACE_HEAD,
    verdict: "findings_present",
    findingsSummary: "findings",
    findingsLedger: ledgerPath,
    findingsJson: findingsPath,
    nextAction: "stay draft and fix",
    executionMode: "inline_single_agent",
    inlineReason: "single-agent inline review (test)",
  }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
  const postCall = calls.find((c) => c.args.includes("repos/owner/repo/pulls/17/reviews") && c.args.includes("POST"));
  return JSON.parse(postCall.stdinText).body;
}

test("upsert-checkpoint-verdict --findings-ledger: an act item from --findings-json over an unjudged ledger keeps Next action 'stay draft and fix' and renders visible outside Details", async () => {
  await withTempDir(async (tempDir) => {
    const body = await postWithFindingsJson(
      tempDir,
      [{ severity: "low", angle: "naming", summary: "unjudged low finding" }],
      [{ severity: "low", angle: "naming", summary: " unjudged low finding ", judgeDisposition: "act" }],
    );
    assert.match(body, /\*\*Next action:\*\* stay draft and fix/);
    assert.doesNotMatch(body, /\*\*Next action:\*\* rerun gate/);
    assert.ok(body.includes("unjudged low finding"));
    assert.ok(!body.includes("<details>") || !body.slice(body.indexOf("<details>")).includes("unjudged low finding"));
    assert.doesNotMatch(body, /Not judged/);
    assert.doesNotMatch(body, /disposition=deferred/);
  }, { prefix: "dev-loops-upsert-findings-json-act-nextaction-" });
});

test("upsert-checkpoint-verdict --findings-ledger: --findings-json entries sharing a summary resolve to act whatever their order", async () => {
  for (const order of [["reject", "act"], ["act", "reject"]]) {
    await withTempDir(async (tempDir) => {
      const body = await postWithFindingsJson(
        tempDir,
        [{ severity: "low", angle: "naming", summary: "shared low finding" }],
        order.map((judgeDisposition) => ({ severity: "low", angle: "naming", summary: "shared low finding", judgeDisposition })),
      );
      assert.doesNotMatch(body, /disposition=deferred/);
      assert.doesNotMatch(body, /Rejected \(/);
      assert.ok(!body.includes("<details>") || !body.slice(body.indexOf("<details>")).includes("shared low finding"));
      assert.match(body, /shared low finding/);
    }, { prefix: "dev-loops-upsert-findings-json-prefer-act-" });
  }
});

test("upsert-checkpoint-verdict --findings-ledger: a same-head correction folds a deferred low under Deferred and keeps a deferred medium and an act low visible", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeSingleSurfaceLedger(tempDir, [
      { severity: "medium", angle: "coverage", summary: "defer medium finding", judgeDisposition: "defer" },
      { severity: "low", angle: "naming", summary: "act low finding", judgeDisposition: "act" },
      { severity: "low", angle: "style", summary: "defer low finding", judgeDisposition: "defer" },
    ]);
    const existingReview = {
      id: 706,
      submitted_at: "2026-08-03T10:00:00Z",
      html_url: "https://github.com/owner/repo/pull/17#pullrequestreview-706",
      body: renderGateReviewCommentBody({
        gate: "draft_gate",
        headSha: SINGLE_SURFACE_HEAD,
        verdict: "clean",
        findingsSummary: "no issues found",
        nextAction: "mark ready for review",
        executionMode: "inline_single_agent",
        inlineReason: "single-agent inline review (test)",
      }),
    };
    const { runChild, calls } = makeGhMock([
      ...singleSurfaceLeadingEntries({ reviews: [existingReview], files: null }),
      {
        assertArgs: ["api", "-X", "PUT", "repos/owner/repo/pulls/17/reviews/706", "--input", "-"],
        stdout: '{"id":706,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-706"}\n',
      },
    ]);
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo",
      pr: 17,
      gate: "draft_gate",
      headSha: SINGLE_SURFACE_HEAD,
      verdict: "findings_present",
      findingsSummary: "2 findings",
      findingsLedger: ledgerPath,
      nextAction: "stay draft and fix",
      executionMode: "inline_single_agent",
      inlineReason: "single-agent inline review (test)",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
    assert.equal(result.action, "updated");
    const put = calls.find((c) => c.args.includes("PUT") && c.args.includes("repos/owner/repo/pulls/17/reviews/706"));
    const body = JSON.parse(put.stdinText).body;
    const details = body.slice(body.indexOf("<details>"));
    const visible = body.slice(0, body.indexOf("<details>"));
    assert.ok(details.split("\n").includes("**Deferred (1)**"));
    assert.ok(details.includes("defer low finding") && !visible.includes("defer low finding"));
    assert.ok(visible.includes("defer medium finding") && !details.includes("defer medium finding"));
    assert.ok(visible.includes("act low finding") && !details.includes("act low finding"));
  }, { prefix: "dev-loops-upsert-update-disposition-fold-" });
});

test("upsert-checkpoint-verdict --findings-ledger: --findings-json defer and reject dispositions apply to unjudged ledger mediums, and an existing ledger disposition is never overwritten", async () => {
  await withTempDir(async (tempDir) => {
    const body = await postWithFindingsJson(
      tempDir,
      [
        { severity: "medium", angle: "coverage", summary: "json defer medium" },
        { severity: "medium", angle: "dry", summary: "json reject medium" },
        { severity: "low", angle: "naming", summary: "own act low", judgeDisposition: "act" },
      ],
      [
        { severity: "medium", angle: "coverage", summary: "json defer medium", judgeDisposition: "defer" },
        { severity: "medium", angle: "dry", summary: "json reject medium", judgeDisposition: "reject" },
        { severity: "low", angle: "naming", summary: "own act low", judgeDisposition: "reject" },
      ],
    );
    assert.match(body, /^\*\*Rejected \(1\)\*\*$/m);
    const details = body.slice(body.indexOf("<details>"));
    assert.ok(details.includes("json reject medium"));
    assert.ok(body.slice(0, body.indexOf("<details>")).includes("json defer medium"));
    assert.ok(!details.includes("own act low"));
    assert.ok(body.includes("own act low"));
  }, { prefix: "dev-loops-upsert-findings-json-fold-" });
});

test("upsert-checkpoint-verdict --findings-ledger: with only deferred and rejected findings the next action never says stay draft and fix, and Execution mode renders inside an HTML comment", async () => {
  await withTempDir(async (tempDir) => {
    const { body } = await postDispositionRound(tempDir, [
      { severity: "medium", angle: "coverage", summary: "defer medium finding", judgeDisposition: "defer" },
      { severity: "medium", angle: "dry", summary: "reject medium finding", judgeDisposition: "reject" },
    ]);
    assert.match(body, /\*\*Next action:\*\* rerun gate/);
    assert.doesNotMatch(body, /stay draft and fix/);
    assert.match(body, /^<!--\n\*\*Execution mode:\*\* inline_single_agent — single-agent inline review \(test\)\n\*\*Blocking severities:\*\* [^\n]+\n-->$/m);
    assert.match(body, /^\*\*Reviewed head SHA:\*\* `/m);
  }, { prefix: "dev-loops-upsert-disposition-nextaction-" });
});

// One finding per added line, so no two merge into one comment.
const THREAD_FILES = [{ filename: "src/db.mjs", patch: ["@@ -1,1 +1,9 @@", " line1", ...[2, 3, 4, 5, 6, 7, 8, 9].map((n) => `+new line${n}`)].join("\n") }];
const onLine = (line, severity, judgeDisposition, summary, extra = {}) => ({ severity, angle: "correctness", summary, files: ["src/db.mjs"], line, ...(judgeDisposition ? { judgeDisposition } : {}), ...extra });
const THREAD_FINDINGS = [
  onLine(2, "medium", "reject", "rejected medium text"),
  onLine(3, "question", "reject", "rejected question text"),
  onLine(4, "medium", "defer", "deferred medium to an issue", { followUpIssueNumber: 500 }),
  onLine(5, "question", "defer", "deferred question text"),
  onLine(6, "high", "reject", "rejected high text"),
  onLine(7, "low", "act", "accepted low text"),
  onLine(8, "medium", undefined, "unjudged medium text"),
  onLine(9, "medium", "defer", "deferred medium to the PR", { followUpIssueNumber: 17 }),
];

for (const gate of ["draft_gate", "pre_approval_gate"]) {
  test(`upsert-checkpoint-verdict ${gate}: a rejected or deferred medium or question opens no thread, a rejected high does`, async () => {
    await withTempDir(async (tempDir) => {
      const ledgerPath = await writeSingleSurfaceLedger(tempDir, THREAD_FINDINGS, { gate });
      // pre_approval_gate needs clean draft_gate evidence, and an internal-only file list to skip the Copilot cycle.
      const leading = singleSurfaceLeadingEntries({ isDraft: gate === "draft_gate", files: THREAD_FILES, ...(gate === "draft_gate" ? {} : { issueComments: [buildGateComment({ headSha: SINGLE_SURFACE_HEAD })], lightFacts: true }) });
      if (gate === "pre_approval_gate") leading.find((e) => e.assertArgs.at(-1) === "files").stdout = "scripts/github/x.mjs\n";
      const { runChild, calls } = makeGhMock([
        ...leading,
        { assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"], stdout: '{"id":723,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-723"}\n' },
      ]);
      await upsertCheckpointVerdict({
        repo: "owner/repo", pr: 17, gate, headSha: SINGLE_SURFACE_HEAD, verdict: "findings_present", findingsSummary: "findings",
        findingsLedger: ledgerPath, nextAction: gate === "draft_gate" ? "stay draft and fix" : "rerun gate",
        executionMode: "inline_single_agent", inlineReason: "single-agent inline review (test)",
      }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
      const posted = JSON.parse(calls.find((c) => c.args.includes("repos/owner/repo/pulls/17/reviews") && c.args.includes("POST")).stdinText);
      assert.deepEqual(posted.comments.map((c) => c.line).sort(), [6, 7, 8]);
      const visible = posted.body.slice(0, posted.body.indexOf("<details>"));
      const details = posted.body.slice(posted.body.indexOf("<details>"));
      const listedOnce = (text) => assert.equal(posted.body.split(text).length - 1, 1, text);
      for (const text of ["rejected question text", "deferred medium to an issue", "deferred question text", "deferred medium to the PR"]) {
        listedOnce(text);
        assert.ok(visible.includes(text), text);
      }
      assert.doesNotMatch(posted.body, /no anchorable changed line/);
      listedOnce("rejected medium text");
      assert.ok(details.includes("rejected medium text"));
      assert.match(visible, /follow-up 500[^\n]*/);
      assert.match(visible, /follow-up 17[^\n]*/);
    }, { prefix: "dev-loops-upsert-thread-rule-" });
  });
}

const NOTHING_TO_FIX = [
  onLine(2, "medium", "defer", "deferred medium"),
  onLine(3, "question", "defer", "deferred question"),
  onLine(4, "low", "reject", "rejected threat-model low", { angle: "threat-model" }),
];
const postedThread = (finding, index) => ({ id: `THREAD_${index}`, isResolved: true, isOutdated: false, path: "src/db.mjs", line: finding.line, comments: { nodes: [{ id: `gid-${index}`, databaseId: 600 + index, body: buildFindingMarker({ fp: fingerprintFinding(finding), severity: finding.severity, angle: finding.angle, round: 1 }), authorAssociation: "OWNER", author: { login: "gate-bot", __typename: "User" } }] } });

for (const [label, threads, suppressed] of [["new findings", [], 0], ["findings an earlier round posted", NOTHING_TO_FIX.map(postedThread), 3]]) {
  test(`upsert-checkpoint-verdict draft_gate: a deferred medium, a deferred question and a rejected threat-model low never say stay draft and fix (${label})`, async () => {
    await withTempDir(async (tempDir) => {
      const ledgerPath = await writeSingleSurfaceLedger(tempDir, NOTHING_TO_FIX);
      const { runChild, calls } = makeGhMock([
        ...singleSurfaceLeadingEntries({ threads, files: THREAD_FILES }),
        { assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"], stdout: '{"id":724,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-724"}\n' },
      ]);
      const result = await upsertCheckpointVerdict({
        repo: "owner/repo", pr: 17, gate: "draft_gate", headSha: SINGLE_SURFACE_HEAD, verdict: "findings_present", findingsSummary: "findings",
        findingsLedger: ledgerPath, nextAction: "stay draft and fix",
        executionMode: "inline_single_agent", inlineReason: "single-agent inline review (test)",
      }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
      assert.equal(result.suppressed, suppressed);
      const body = JSON.parse(calls.find((c) => c.args.includes("repos/owner/repo/pulls/17/reviews") && c.args.includes("POST")).stdinText).body;
      assert.match(body, /\*\*Next action:\*\* rerun gate/);
      assert.doesNotMatch(body, /stay draft and fix/);
    }, { prefix: "dev-loops-upsert-nothing-to-fix-" });
  });
}

// A draft_gate review this poster submitted earlier, listing `listed` as body entries.
const ownReviewListing = (listed, verdict) => ({
  id: 706,
  submitted_at: "2026-08-03T10:00:00Z",
  html_url: "https://github.com/owner/repo/pull/17#pullrequestreview-706",
  user: { login: "gate-bot" },
  author_association: "OWNER",
  body: renderGateReviewCommentBody({
    gate: "draft_gate", headSha: SINGLE_SURFACE_HEAD, verdict, findingsSummary: "1 finding", nextAction: "rerun gate",
    executionMode: "inline_single_agent", inlineReason: "single-agent inline review (test)", round: 1, nonLocatableFindings: [listed],
  }),
});

test("upsert-checkpoint-verdict --findings-ledger: a same-head update keeps the deferred medium that the rewritten body lists", async () => {
  await withTempDir(async (tempDir) => {
    const deferred = { severity: "medium", angle: "coverage", summary: "deferred medium kept on update", judgeDisposition: "defer" };
    const ledgerPath = await writeSingleSurfaceLedger(tempDir, [deferred], { verdict: "clean" });
    const { runChild, calls } = makeGhMock([
      ...singleSurfaceLeadingEntries({ reviews: [ownReviewListing(deferred, "blocked")], files: null }),
      { assertArgs: ["api", "-X", "PUT", "repos/owner/repo/pulls/17/reviews/706", "--input", "-"], stdout: '{"id":706,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-706"}\n' },
    ]);
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo", pr: 17, gate: "draft_gate", headSha: SINGLE_SURFACE_HEAD, verdict: "clean", findingsSummary: "1 finding",
      findingsLedger: ledgerPath, nextAction: "mark ready for review", executionMode: "inline_single_agent", inlineReason: "single-agent inline review (test)",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
    assert.equal(result.action, "updated");
    assert.match(JSON.parse(calls.find((c) => c.args.includes("PUT")).stdinText).body, /deferred medium kept on update/);
  }, { prefix: "dev-loops-upsert-update-keeps-body-" });
});

test("upsert-checkpoint-verdict --findings-ledger: a same-head rerun over a body that already lists the finding is a noop", async () => {
  await withTempDir(async (tempDir) => {
    const deferred = { severity: "medium", angle: "coverage", summary: "deferred medium already listed", judgeDisposition: "defer" };
    const ledgerPath = await writeSingleSurfaceLedger(tempDir, [deferred]);
    const { runChild, calls } = makeGhMock(singleSurfaceLeadingEntries({ reviews: [ownReviewListing(deferred, "findings_present")], files: null }));
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo", pr: 17, gate: "draft_gate", headSha: SINGLE_SURFACE_HEAD, verdict: "findings_present", findingsSummary: "1 finding",
      findingsLedger: ledgerPath, nextAction: "rerun gate", executionMode: "inline_single_agent", inlineReason: "single-agent inline review (test)",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
    assert.equal(result.action, "noop");
    assert.ok(!calls.some((c) => c.args.includes("PUT") || c.args.includes("POST")));
  }, { prefix: "dev-loops-upsert-update-noop-body-" });
});

test("upsert-checkpoint-verdict --findings-ledger: a same-head rerun that accepts a body-listed rejected medium updates the body", async () => {
  await withTempDir(async (tempDir) => {
    const first = { severity: "medium", angle: "coverage", summary: "medium accepted from the start", judgeDisposition: "act" };
    const second = { severity: "medium", angle: "coverage", summary: "medium accepted on the rerun", judgeDisposition: "reject" };
    const listing = ownReviewListing(first, "findings_present");
    listing.body = renderGateReviewCommentBody({
      // The next action is the derived one of an act round, so only the changed disposition differs.
      gate: "draft_gate", headSha: SINGLE_SURFACE_HEAD, repo: "owner/repo", pr: 17, verdict: "findings_present", findingsSummary: "1 finding", nextAction: "stay draft and fix",
      executionMode: "inline_single_agent", inlineReason: "single-agent inline review (test)", round: 1, nonLocatableFindings: [first], foldedFindings: [second],
    });
    const ledgerPath = await writeSingleSurfaceLedger(tempDir, [first, { ...second, judgeDisposition: "act" }]);
    const { runChild, calls } = makeGhMock([
      ...singleSurfaceLeadingEntries({ reviews: [listing], files: null }),
      { assertArgs: ["api", "-X", "PUT", "repos/owner/repo/pulls/17/reviews/706", "--input", "-"], stdout: '{"id":706,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-706"}\n' },
    ]);
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo", pr: 17, gate: "draft_gate", headSha: SINGLE_SURFACE_HEAD, verdict: "findings_present", findingsSummary: "1 finding",
      findingsLedger: ledgerPath, nextAction: "stay draft and fix", executionMode: "inline_single_agent", inlineReason: "single-agent inline review (test)",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
    assert.equal(result.action, "updated");
    const visibleBody = JSON.parse(calls.find((c) => c.args.includes("PUT")).stdinText).body.split("<details>")[0];
    assert.match(visibleBody, /medium accepted on the rerun — judge: _`act`_/);
  }, { prefix: "dev-loops-upsert-reject-to-act-" });
});

test("upsert-checkpoint-verdict --findings-ledger: a rejected high that an earlier body lists as a deferred medium still opens a thread", async () => {
  await withTempDir(async (tempDir) => {
    const finding = onLine(2, "high", "reject", "deferred as medium then rejected as high");
    const earlier = ownReviewListing({ ...finding, severity: "medium", judgeDisposition: "defer" }, "clean");
    earlier.body = earlier.body.replaceAll(SINGLE_SURFACE_HEAD, "f".repeat(40));
    const ledgerPath = await writeSingleSurfaceLedger(tempDir, [finding], { verdict: "clean" });
    const { runChild, calls } = makeGhMock([
      ...singleSurfaceLeadingEntries({ reviews: [earlier], files: THREAD_FILES, lightFacts: false }),
      { assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"], stdout: '{"id":726,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-726"}\n' },
    ]);
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo", pr: 17, gate: "draft_gate", headSha: SINGLE_SURFACE_HEAD, verdict: "clean", findingsSummary: "1 finding",
      findingsLedger: ledgerPath, nextAction: "mark ready for review", executionMode: "inline_single_agent", inlineReason: "single-agent inline review (test)",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
    assert.equal(result.suppressed, 0);
    const posted = JSON.parse(calls.find((c) => c.args.includes("repos/owner/repo/pulls/17/reviews") && c.args.includes("POST")).stdinText);
    assert.deepEqual(posted.comments.map((c) => c.line), [2]);
  }, { prefix: "dev-loops-upsert-rejected-high-thread-" });
});

for (const [label, judgeSpecSource, action] of [["an identical rerun is a noop", "issue", "noop"], ["a changed body keeps the deferred medium", "pr_body", "updated"]]) {
  test(`--gate review rerun over its own submitted review with a deferred medium: ${label}`, async () => {
    await withTempDir(async (tempDir) => {
      const ledgerPath = await writeReviewGateLedger(tempDir, [{ ...BODY_FILED_FINDING, severity: "medium", judgeDisposition: "defer" }], { overallVerdict: "findings_present" });
      const post = (entries, extra = {}) => {
        const mock = makeGhMock(entries);
        return upsertCheckpointVerdict({
          repo: "owner/repo", pr: 17, gate: "review", headSha: SINGLE_SURFACE_HEAD, findingsLedger: ledgerPath,
          nextAction: "none — informational review, no re-gate required", executionMode: "fanout_fanin", submit: "comment", judgeSpecSource: "issue", ...extra,
        }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild: mock.runChild, repoRoot: tempDir }).then((result) => ({ result, calls: mock.calls }));
      };
      const created = await post([
        ...reviewGateFindingSurfaceEntries(),
        { assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"], stdout: '{"id":981,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-981"}\n' },
      ]);
      const body = JSON.parse(created.calls.find((c) => c.args.includes("POST")).stdinText).body;
      // submitted_at makes the review feed the fingerprint suppression, as a live one does.
      const submitted = { ...seededSubmittedReview({ id: 981, body }), submitted_at: "2026-08-03T10:00:00Z" };
      const { result, calls } = await post([
        ...reviewGateFindingSurfaceEntries({ pendingReviews: [submitted], reviews: [submitted], submittedReviews: [submitted] }),
        { assertArgs: ["api", "-X", "PUT", "repos/owner/repo/pulls/17/reviews/981", "--input", "-"], stdout: '{"id":981,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-981"}\n' },
      ], { judgeSpecSource });
      assert.equal(result.action, action);
      assert.equal(result.suppressed, 0);
      const put = calls.find((c) => c.args.includes("PUT"));
      if (put) assert.match(JSON.parse(put.stdinText).body, new RegExp(BODY_FILED_FINDING.summary));
    }, { prefix: "dev-loops-upsert-review-rerun-deferred-" });
  });
}

test("upsert-checkpoint-verdict --findings-ledger: an act finding recorded only by an earlier body marker opens a thread", async () => {
  await withTempDir(async (tempDir) => {
    const finding = onLine(2, "medium", "act", "rejected earlier and accepted now");
    const earlier = ownReviewListing({ ...finding, judgeDisposition: "reject" }, "findings_present");
    earlier.body = earlier.body.replaceAll(SINGLE_SURFACE_HEAD, "f".repeat(40));
    const ledgerPath = await writeSingleSurfaceLedger(tempDir, [finding]);
    const { runChild, calls } = makeGhMock([
      ...singleSurfaceLeadingEntries({ reviews: [earlier], files: THREAD_FILES, lightFacts: false }),
      { assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"], stdout: '{"id":725,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-725"}\n' },
    ]);
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo", pr: 17, gate: "draft_gate", headSha: SINGLE_SURFACE_HEAD, verdict: "findings_present", findingsSummary: "1 finding",
      findingsLedger: ledgerPath, nextAction: "stay draft and fix", executionMode: "inline_single_agent", inlineReason: "single-agent inline review (test)",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
    assert.equal(result.suppressed, 0);
    const posted = JSON.parse(calls.find((c) => c.args.includes("repos/owner/repo/pulls/17/reviews") && c.args.includes("POST")).stdinText);
    assert.deepEqual(posted.comments.map((c) => c.line), [2]);
  }, { prefix: "dev-loops-upsert-act-after-reject-" });
});

// #2263: an ALL-folded round (every candidate ranks below the inline severity
// floor) needs no locatability decision at all, so resolveFindingSurface must
// skip the fetchPrFiles diff round-trip entirely — not just skip inline
// posting for the folded findings. Proven by OMITTING the PR-files fixture
// entry from `entries`: in claims-matching mode an unclaimed entry is silently
// fine, but a call the mock has no entry for returns exit code 97 (see
// makeGhMock), which would fail this test if fetchPrFiles ran anyway.
test("upsert-checkpoint-verdict --findings-ledger: an all-folded round (every candidate below the inline floor) never calls the PR-files diff endpoint", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeSingleSurfaceLedger(tempDir, [LOCATABLE_LOW_FINDING, LOCATABLE_NIT_FINDING]);
    const entries = [
      ...singleSurfaceLeadingEntries({ files: null }),
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        stdout: '{"id":715,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-715"}\n',
      },
    ];
    const { runChild, calls } = makeGhMock(entries);
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo",
      pr: 17,
      gate: "draft_gate",
      headSha: SINGLE_SURFACE_HEAD,
      verdict: "findings_present",
      findingsSummary: "2 findings",
      findingsLedger: ledgerPath,
      nextAction: "stay draft and fix",
      executionMode: "inline_single_agent",
      inlineReason: "single-agent inline review (test)",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });

    assert.equal(result.action, "created");
    assert.equal(result.inlineComments, 0);
    assert.equal(result.bodyFiled, 0);
    assert.equal(result.folded, 2);

    // Belt-and-suspenders on top of the fixture omission above: no call ever
    // reached the PR-files listing endpoint.
    assert.ok(!calls.some((c) => c.args.includes("repos/owner/repo/pulls/17/files?per_page=100")));

    const postCall = calls.find((c) => c.args.includes("repos/owner/repo/pulls/17/reviews") && c.args.includes("POST"));
    const posted = JSON.parse(postCall.stdinText);
    assert.equal(posted.comments.length, 0);
    assert.match(posted.body, /<summary>Details<\/summary>/);
    assert.match(posted.body, /^\*\*Not judged \(2\)\*\*$/m);
  }, { prefix: "dev-loops-upsert-fold-all-folded-no-files-fetch-" });
});

test("upsert-checkpoint-verdict --findings-ledger posts two same-defect locatable findings as one inline comment with two markers", async () => {
  await withTempDir(async (tempDir) => {
    const first = { ...LOCATABLE_FINDING, summary: "SQL injection in the query builder via string concatenation", defectKey: "SEC-SQLI-7" };
    const second = { ...LOCATABLE_FINDING, angle: "security", summary: "SQL injection in the query builder via string concatenation allows attacker input", defectKey: "SEC-SQLI-7" };
    const ledgerPath = await writeSingleSurfaceLedger(tempDir, [first, second]);
    const entries = [
      ...singleSurfaceLeadingEntries(),
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        stdout: '{"id":713,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-713"}\n',
      },
    ];
    const { runChild, calls } = makeGhMock(entries);
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo",
      pr: 17,
      gate: "draft_gate",
      headSha: SINGLE_SURFACE_HEAD,
      verdict: "findings_present",
      findingsSummary: "2 findings",
      findingsLedger: ledgerPath,
      nextAction: "stay draft and fix",
      executionMode: "inline_single_agent",
      inlineReason: "single-agent inline review (test)",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });

    assert.equal(result.inlineComments, 1);
    const postCall = calls.find((c) => c.args.includes("repos/owner/repo/pulls/17/reviews") && c.args.includes("POST"));
    const posted = JSON.parse(postCall.stdinText);
    assert.equal(posted.comments.length, 1);
    assert.equal(posted.comments[0].body.split("<!-- dev-loops:finding").length - 1, 2);
    assert.ok(!postCall.stdinText.includes("SEC-SQLI-7"), "the defectKey is never rendered");
  }, { prefix: "dev-loops-upsert-merge-" });
});

test("upsert-checkpoint-verdict --findings-ledger: lowering inlineSeverityFloor to \"low\" restores inline posting of low findings (the escape hatch); nit still folds", async () => {
  await withTempDir(async (tempDir) => {
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: false\n  draft:\n    inlineSeverityFloor: low\n", "utf8");
    const ledgerPath = await writeSingleSurfaceLedger(tempDir, [LOCATABLE_FINDING, LOCATABLE_LOW_FINDING, LOCATABLE_NIT_FINDING]);
    const entries = [
      ...singleSurfaceLeadingEntries(),
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        stdout: '{"id":712,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-712"}\n',
      },
    ];
    const { runChild, calls } = makeGhMock(entries);
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo",
      pr: 17,
      gate: "draft_gate",
      headSha: SINGLE_SURFACE_HEAD,
      verdict: "findings_present",
      findingsSummary: "3 findings",
      findingsLedger: ledgerPath,
      nextAction: "stay draft and fix",
      executionMode: "inline_single_agent",
      inlineReason: "single-agent inline review (test)",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });

    assert.equal(result.action, "created");
    assert.equal(result.inlineComments, 2);
    assert.equal(result.bodyFiled, 0);
    assert.equal(result.folded, 1);

    const postCall = calls.find((c) => c.args.includes("repos/owner/repo/pulls/17/reviews") && c.args.includes("POST"));
    const posted = JSON.parse(postCall.stdinText);
    assert.equal(posted.comments.length, 2);
    assert.match(JSON.stringify(posted.comments), /inconsistent casing of a local constant/);
    assert.match(posted.body, /<summary>Details<\/summary>/);
    assert.match(posted.body, /^\*\*Not judged \(1\)\*\*$/m);
    assert.match(posted.body, /\*\*nit\*\* \(`style`\): trailing whitespace/);
  }, { prefix: "dev-loops-upsert-fold-lowered-floor-" });
});

// #2295 Copilot review fix 1: a "question" always posts inline, and a low
// folds, at the DEFAULT "medium" floor. (The floor enum is now constrained to
// <= "medium", so "high" is schema-invalid; the "question never folds even at a
// raised floor" invariant stays proven at the unit level in
// test/github/gate-finding-surface.test.mjs, where isBelowInlineFloor is a pure
// function not bound to the schema.)
const LOCATABLE_QUESTION_FINDING = { severity: "question", angle: "scope", summary: "why parameterize here instead of an ORM?", files: ["src/db.mjs"], line: 2 };

test("upsert-checkpoint-verdict --findings-ledger: at the default \"medium\" floor a locatable question posts inline while a low folds", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeSingleSurfaceLedger(tempDir, [LOCATABLE_QUESTION_FINDING, LOCATABLE_LOW_FINDING]);
    const entries = [
      ...singleSurfaceLeadingEntries(),
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        stdout: '{"id":714,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-714"}\n',
      },
    ];
    const { runChild, calls } = makeGhMock(entries);
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo",
      pr: 17,
      gate: "draft_gate",
      headSha: SINGLE_SURFACE_HEAD,
      verdict: "findings_present",
      findingsSummary: "2 findings",
      findingsLedger: ledgerPath,
      nextAction: "stay draft and fix",
      executionMode: "inline_single_agent",
      inlineReason: "single-agent inline review (test)",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });

    assert.equal(result.action, "created");
    assert.equal(result.inlineComments, 1);
    assert.equal(result.bodyFiled, 0);
    assert.equal(result.folded, 1);

    const postCall = calls.find((c) => c.args.includes("repos/owner/repo/pulls/17/reviews") && c.args.includes("POST"));
    const posted = JSON.parse(postCall.stdinText);
    // The question is the ONLY inline comment — it posts inline at the default
    // floor, and the low finding folds.
    assert.equal(posted.comments.length, 1);
    assert.match(JSON.stringify(posted.comments), /why parameterize here instead of an ORM\?/);
    // The low finding folds into the collapsed <details> block instead.
    assert.doesNotMatch(JSON.stringify(posted.comments), /inconsistent casing of a local constant/);
    assert.match(posted.body, /<summary>Details<\/summary>/);
    assert.match(posted.body, /^\*\*Not judged \(1\)\*\*$/m);
    assert.match(posted.body, /inconsistent casing of a local constant/);
  }, { prefix: "dev-loops-upsert-fold-question-default-medium-floor-" });
});

// AC6: routing (fold vs inline vs body-filed) must never touch the verdict
// itself — blockCleanOnFindingSeverities semantics are computed upstream from
// the ledger, and a folded nit still renders exactly the non-clean verdict
// its caller supplied, with the configured blocking-severities line intact.
test("upsert-checkpoint-verdict --findings-ledger: a folded nit finding does not affect blockCleanOnFindingSeverities' verdict rendering (AC6)", async () => {
  await withTempDir(async (tempDir) => {
    await writeFile(
      path.join(tempDir, ".devloops"),
      "version: 1\ngates:\n  requireFanoutEvidence: false\n  draft:\n    blockCleanOnFindingSeverities: [high, medium, low]\n",
      "utf8",
    );
    const ledgerPath = await writeSingleSurfaceLedger(tempDir, [LOCATABLE_NIT_FINDING]);
    const entries = [
      ...singleSurfaceLeadingEntries(),
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        stdout: '{"id":713,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-713"}\n',
      },
    ];
    const { runChild, calls } = makeGhMock(entries);
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo",
      pr: 17,
      gate: "draft_gate",
      headSha: SINGLE_SURFACE_HEAD,
      verdict: "findings_present",
      findingsSummary: "1 finding",
      findingsLedger: ledgerPath,
      nextAction: "stay draft and fix",
      executionMode: "inline_single_agent",
      inlineReason: "single-agent inline review (test)",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });

    assert.equal(result.action, "created");
    assert.equal(result.inlineComments, 0);
    assert.equal(result.folded, 1);
    assert.deepEqual(result.blockCleanOnFindingSeverities, ["high", "medium", "low"]);

    const postCall = calls.find((c) => c.args.includes("repos/owner/repo/pulls/17/reviews") && c.args.includes("POST"));
    const posted = JSON.parse(postCall.stdinText);
    assert.equal(posted.comments.length, 0);
    // The verdict line and the blocking-severities line still render exactly
    // as the caller supplied them, unaffected by the finding's own folding.
    assert.match(posted.body, /^\*\*Verdict:\*\* findings_present$/m);
    assert.match(posted.body, /^\*\*Blocking severities:\*\* high, medium, low \(clean requires no findings matching these severities\)$/m);
    assert.match(posted.body, /trailing whitespace/);
  }, { prefix: "dev-loops-upsert-fold-blocking-severities-" });
});

// AC5: an own-authored thread already carrying the finding's fingerprint drops
// it before posting; a foreign-authored one never does.
test("upsert-checkpoint-verdict --findings-ledger suppresses a finding an OWN-authored thread already covers, but not a foreign one", async () => {
  await withTempDir(async (tempDir) => {
    const foreignFinding = { severity: "worth-fixing-now", angle: "dry", summary: "duplicated validation logic", files: ["src/utils.mjs"] };
    const ledgerPath = await writeSingleSurfaceLedger(tempDir, [LOCATABLE_FINDING, foreignFinding]);
    const threadFor = (finding, author) => ({
      id: `THREAD_${author}`,
      isResolved: true,
      isOutdated: false,
      path: finding.files[0],
      line: finding.line ?? null,
      comments: { nodes: [{ id: "gid-1", databaseId: 601, body: buildFindingMarker({ fp: fingerprintFinding(finding), severity: finding.severity, angle: finding.angle, round: 1 }), authorAssociation: "OWNER", author: { login: author, __typename: "User" } }] },
    });

    const entries = [
      ...singleSurfaceLeadingEntries({ threads: [threadFor(LOCATABLE_FINDING, "gate-bot"), threadFor(foreignFinding, "someone-else")] }),
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        stdout: '{"id":702,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-702"}\n',
      },
    ];
    const { runChild, calls } = makeGhMock(entries);
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo",
      pr: 17,
      gate: "draft_gate",
      headSha: SINGLE_SURFACE_HEAD,
      verdict: "findings_present",
      findingsSummary: "2 findings",
      findingsLedger: ledgerPath,
      nextAction: "stay draft and fix",
      executionMode: "inline_single_agent",
      inlineReason: "single-agent inline review (test)",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });

    assert.equal(result.suppressed, 1);
    assert.equal(result.inlineComments, 0);
    assert.equal(result.bodyFiled, 1);
    const postCall = calls.find((c) => c.args.includes("repos/owner/repo/pulls/17/reviews") && c.args.includes("POST"));
    const posted = JSON.parse(postCall.stdinText);
    assert.doesNotMatch(posted.body, /SQL injection in the query builder/);
    assert.match(posted.body, /duplicated validation logic/);
    assert.equal(calls.filter((c) => c.args.includes("POST") && c.args.includes("repos/owner/repo/pulls/17/reviews")).length, 1);
  }, { prefix: "dev-loops-upsert-single-surface-suppress-" });
});

// 3577: a coerced non-act repeat whose `resurfaces` names a posted fingerprint opens no new thread; a non-act finding without it still posts.
test("upsert-checkpoint-verdict --findings-ledger suppresses a non-act repeat bound to a posted fingerprint through resurfaces (3577)", async () => {
  await withTempDir(async (tempDir) => {
    const reworded = { severity: "worth-fixing-now", angle: "dry", summary: "the query builder concatenates input into SQL again", files: ["src/utils.mjs"], judgeDisposition: "reject", resurfaces: fingerprintFinding(LOCATABLE_FINDING) };
    const unbound = { severity: "worth-fixing-now", angle: "dry", summary: "duplicated validation logic", files: ["src/utils.mjs"], judgeDisposition: "reject" };
    const rewordedDefer = { ...reworded, summary: "query builder interpolates user text into SQL again", judgeDisposition: "defer" };
    // An act repeat stays visible: only a non-act disposition suppresses (ng:5).
    const actRepeat = { ...reworded, summary: "the SQL builder still trusts raw input", judgeDisposition: "act" };
    const ledgerPath = await writeSingleSurfaceLedger(tempDir, [reworded, rewordedDefer, actRepeat, unbound]);
    const posted = { id: "THREAD_gate-bot", isResolved: true, isOutdated: false, path: LOCATABLE_FINDING.files[0], line: LOCATABLE_FINDING.line ?? null, comments: { nodes: [{ id: "gid-1", databaseId: 601, body: buildFindingMarker({ fp: fingerprintFinding(LOCATABLE_FINDING), severity: LOCATABLE_FINDING.severity, angle: LOCATABLE_FINDING.angle, round: 1 }), authorAssociation: "OWNER", author: { login: "gate-bot", __typename: "User" } }] } };
    const { runChild, calls } = makeGhMock([
      ...singleSurfaceLeadingEntries({ threads: [posted] }),
      { assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"], stdout: '{"id":703,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-703"}\n' },
    ]);
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo", pr: 17, gate: "draft_gate", headSha: SINGLE_SURFACE_HEAD, verdict: "findings_present", findingsSummary: "2 findings",
      findingsLedger: ledgerPath, nextAction: "stay draft and fix", executionMode: "inline_single_agent", inlineReason: "single-agent inline review (test)",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
    assert.equal(result.suppressed, 2);
    const body = JSON.parse(calls.find((c) => c.args.includes("repos/owner/repo/pulls/17/reviews") && c.args.includes("POST")).stdinText).body;
    assert.doesNotMatch(body, /concatenates input into SQL/);
    assert.doesNotMatch(body, /interpolates user text into SQL/);
    assert.match(body, /still trusts raw input/);
    assert.match(body, /duplicated validation logic/);
  }, { prefix: "dev-loops-upsert-resurfaces-suppress-" });
});

// AC4: a same-head rerun corrects the existing REVIEW in place. GitHub exposes
// no endpoint to add inline comments to a submitted review, so every
// still-unposted finding is body-filed instead of dropped.
test("upsert-checkpoint-verdict --findings-ledger corrects an existing same-head REVIEW in place, body-filing the findings", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeSingleSurfaceLedger(tempDir, [LOCATABLE_FINDING]);
    const existingReview = {
      id: 705,
      submitted_at: "2026-08-03T10:00:00Z",
      html_url: "https://github.com/owner/repo/pull/17#pullrequestreview-705",
      body: renderGateReviewCommentBody({
        gate: "draft_gate",
        headSha: SINGLE_SURFACE_HEAD,
        verdict: "clean",
        findingsSummary: "no issues found",
        nextAction: "mark ready for review",
        executionMode: "inline_single_agent",
        inlineReason: "single-agent inline review (test)",
      }),
    };
    const entries = [
      ...singleSurfaceLeadingEntries({ reviews: [existingReview], files: null }),
      {
        assertArgs: ["api", "-X", "PUT", "repos/owner/repo/pulls/17/reviews/705", "--input", "-"],
        assertStdinIncludes: ["**Verdict:** findings_present", "SQL injection in the query builder"],
        stdout: '{"id":705,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-705"}\n',
      },
    ];
    const { runChild, calls } = makeGhMock(entries);
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo",
      pr: 17,
      gate: "draft_gate",
      headSha: SINGLE_SURFACE_HEAD,
      verdict: "findings_present",
      findingsSummary: "1 finding",
      findingsLedger: ledgerPath,
      nextAction: "stay draft and fix",
      executionMode: "inline_single_agent",
      inlineReason: "single-agent inline review (test)",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });

    assert.equal(result.action, "updated");
    assert.equal(result.surface, "review");
    assert.equal(result.commentId, 705);
    // No inline comments on a correction; the locatable finding is body-filed.
    assert.equal(result.inlineComments, 0);
    assert.equal(result.bodyFiled, 1);
    assert.ok(!calls.some((c) => c.args.includes("POST") && c.args.includes("repos/owner/repo/pulls/17/reviews")));
    assert.equal(calls.filter((c) => c.args.includes("PUT") && c.args.includes("repos/owner/repo/pulls/17/reviews/705")).length, 1);
  }, { prefix: "dev-loops-upsert-single-surface-update-" });
});

// AC4: an identical same-head rerun posts nothing at all.
test("upsert-checkpoint-verdict --findings-ledger: an identical same-head rerun is a noop that posts nothing", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeSingleSurfaceLedger(tempDir, []);
    const existingReview = {
      id: 706,
      submitted_at: "2026-08-03T10:00:00Z",
      html_url: "https://github.com/owner/repo/pull/17#pullrequestreview-706",
      body: renderGateReviewCommentBody({
        gate: "draft_gate",
        headSha: SINGLE_SURFACE_HEAD,
        verdict: "findings_present",
        findingsSummary: "1 finding",
        nextAction: "rerun gate",
        executionMode: "inline_single_agent",
        inlineReason: "single-agent inline review (test)",
        round: 1,
        nonLocatableFindings: [],
      }),
    };
    const { runChild, calls } = makeGhMock(singleSurfaceLeadingEntries({ reviews: [existingReview], files: null }), { repeatLastOnOverflow: true });
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo",
      pr: 17,
      gate: "draft_gate",
      headSha: SINGLE_SURFACE_HEAD,
      verdict: "findings_present",
      findingsSummary: "1 finding",
      findingsLedger: ledgerPath,
      nextAction: "stay draft and fix",
      executionMode: "inline_single_agent",
      inlineReason: "single-agent inline review (test)",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });

    assert.equal(result.action, "noop");
    assert.equal(result.surface, "review");
    assert.equal(result.commentId, 706);
    assert.ok(!calls.some((c) => c.args.includes("POST") || c.args.includes("PUT")));
  }, { prefix: "dev-loops-upsert-single-surface-noop-" });
});

// The digest collapses findings to severity counts, so a rerun whose ledger
// swapped one finding for another at the same severity keeps every compared
// verdict field byte-identical. The finding surface itself has to break the
// noop, or the new finding would silently never be posted.
test("upsert-checkpoint-verdict --findings-ledger: a same-head rerun with a SWAPPED finding at unchanged verdict fields is NOT a noop", async () => {
  await withTempDir(async (tempDir) => {
    const postedFinding = { severity: "worth-fixing-now", angle: "coverage", summary: "the retry path has no test" };
    const swappedFinding = { severity: "worth-fixing-now", angle: "coverage", summary: "the timeout path has no test" };
    // The already-posted round: its body carries postedFinding's fingerprint,
    // and gate-bot authored it, so a rerun suppresses that finding.
    const existingReview = {
      id: 707,
      user: { login: "gate-bot" },
      submitted_at: "2026-08-03T10:00:00Z",
      html_url: "https://github.com/owner/repo/pull/17#pullrequestreview-707",
      body: renderGateReviewCommentBody({
        gate: "draft_gate",
        headSha: SINGLE_SURFACE_HEAD,
        verdict: "findings_present",
        findingsSummary: "1 finding",
        nextAction: "stay draft and fix",
        executionMode: "inline_single_agent",
        inlineReason: "single-agent inline review (test)",
        round: 1,
        nonLocatableFindings: [postedFinding],
      }),
    };
    // Identical across BOTH calls: only the ledger's finding differs.
    const verdictOptions = {
      repo: "owner/repo",
      pr: 17,
      gate: "draft_gate",
      headSha: SINGLE_SURFACE_HEAD,
      verdict: "findings_present",
      findingsSummary: "1 finding",
      nextAction: "stay draft and fix",
      executionMode: "inline_single_agent",
      inlineReason: "single-agent inline review (test)",
      findingsLedger: path.join(tempDir, "ledger.json"),
    };
    const ghOptions = { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot: tempDir };

    // Control: the SAME ledger the posted review already carries still noops.
    await writeSingleSurfaceLedger(tempDir, [postedFinding]);
    const control = makeGhMock(singleSurfaceLeadingEntries({ reviews: [existingReview], files: null }));
    const controlResult = await upsertCheckpointVerdict(verdictOptions, { ...ghOptions, runChild: control.runChild });
    assert.equal(controlResult.action, "noop");
    assert.equal(controlResult.suppressed, 1);
    assert.equal(controlResult.bodyFiled, 0);

    // The swap: same verdict/summary/nextAction/mode, a different finding.
    await writeSingleSurfaceLedger(tempDir, [swappedFinding]);
    const { runChild, calls } = makeGhMock([
      ...singleSurfaceLeadingEntries({ reviews: [existingReview], files: null }),
      {
        assertArgs: ["api", "-X", "PUT", "repos/owner/repo/pulls/17/reviews/707", "--input", "-"],
        assertStdinIncludes: [swappedFinding.summary],
        stdout: '{"id":707,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-707"}\n',
      },
    ]);
    const result = await upsertCheckpointVerdict(verdictOptions, { ...ghOptions, runChild });

    assert.equal(result.action, "updated");
    assert.equal(result.bodyFiled, 1);
    assert.equal(result.suppressed, 0);
    assert.equal(calls.filter((c) => c.args.includes("PUT")).length, 1);
  }, { prefix: "dev-loops-upsert-single-surface-swap-" });
});

// Fail closed rather than post one round's findings onto another's verdict.
test("upsert-checkpoint-verdict rejects a --findings-ledger written for a different gate/head", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeSingleSurfaceLedger(tempDir, [], { gate: "pre_approval_gate" });
    const { runChild } = makeGhMock(singleSurfaceLeadingEntries(), { repeatLastOnOverflow: true });
    await assert.rejects(
      () => upsertCheckpointVerdict({
        repo: "owner/repo",
        pr: 17,
        gate: "draft_gate",
        headSha: SINGLE_SURFACE_HEAD,
        verdict: "findings_present",
        findingsSummary: "no findings",
        findingsLedger: ledgerPath,
        nextAction: "stay draft and fix",
        executionMode: "inline_single_agent",
        inlineReason: "single-agent inline review (test)",
      }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir }),
      /refuse to post another round's findings/,
    );
  }, { prefix: "dev-loops-upsert-single-surface-mismatch-" });
});

// Withheld tier (no --findings-json), but --findings-ledger's provenance
// fully covers the gate's mandatory angles: the round posts exactly as a
// covered round would.
test("upsert-checkpoint-verdict posts a withheld fanout_fanin verdict when --findings-ledger's provenance fully covers the gate's mandatory angles", async () => {
  await withTempDir(async (tempDir) => {
    // Pin draft_gate's mandatory angle explicitly rather than relying on the
    // packaged extension-defaults layer for this empty temp root: this test
    // (unlike its negative siblings above, which resolve config from the
    // worktree's own .devloops via runNode) passes repoRoot: tempDir directly,
    // so without this file a future default change could silently empty
    // mandatoryAngles and this positive assertion would keep passing green
    // while proving nothing.
    await writeFile(path.join(tempDir, ".devloops"), [
      "version: 1",
      "gates:",
      "  draft:",
      "    angles:",
      "      - name: pr-description",
      "        mandatory: true",
      // The shipped extension-defaults layer also configures a mandatory
      // "holistic" angle, merged by name (D3) — disable it here so this
      // fixture's single pinned mandatory angle stays exact.
      "      - name: holistic",
      "        enabled: false",
      "",
    ].join("\n"), "utf8");
    const ledgerPath = await writeSingleSurfaceLedger(tempDir, [{ ...BODY_FILED_FINDING, judgeDisposition: "act" }], {
      provenance: {
        distinctReviewers: 2,
        perAngle: [
          { angle: "pr-description", reviewer: "agent-a" },
          { angle: "coverage", reviewer: "agent-b" },
        ],
      },
    });
    // requireFanoutEvidence stays on here (the .devloops above pins the
    // mandatory angle but leaves the schema default), so the durable-ledger
    // existence refusal applies. Stage the canonical durable ledger the
    // post-time (and merge-time) check resolves via buildLogPath — in the real
    // workflow this IS the file --findings-ledger points at; the test keeps the
    // scratch ledger for the provenance-coverage assertion.
    await stageDurableLedger(tempDir, { headSha: SINGLE_SURFACE_HEAD, verdict: "findings_present" });
    const entries = [
      ...singleSurfaceLeadingEntries(),
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        stdout: '{"id":702,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-702"}\n',
      },
    ];
    const { runChild } = makeGhMock(entries);
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo",
      pr: 17,
      gate: "draft_gate",
      headSha: SINGLE_SURFACE_HEAD,
      verdict: "findings_present",
      findingsSummary: "round too large to render per-angle; see ledger",
      findingsLedger: ledgerPath,
      nextAction: "stay draft and fix",
      executionMode: "fanout_fanin",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });

    assert.equal(result.ok, true);
    assert.equal(result.action, "created");
    assert.equal(result.bodyFiled, 1);
  }, { prefix: "dev-loops-upsert-withheld-covered-" });
});

// ---------------------------------------------------------------------------
// #1808 AC4 — `review` is a THIRD, standalone gate: --gate review posts the
// single-surface PR review straight from --findings-ledger and never touches
// the draft/pre-approval coordination-context (no CI wait, no PR-view/
// requested_reviewers/threads coordination reads, no auto-resolve, no
// forbidden-action refusal). The gh mock below carries ONLY the
// resolveFindingSurface reads a --findings-ledger round needs (login,
// reviews, issue comments, threads, PR files) plus the POST — omitting every
// coordination-context call makeGhMock would otherwise refuse as unexpected,
// which is itself the proof that none of them ran.
// ---------------------------------------------------------------------------

// `author`: the PR author a pending create reads once before it renders the body (a human author selects the human mode); omit it for any other submit mode.
function reviewGateFindingSurfaceEntries({ issueComments = [], reviews = [], threads = [], files = [], pendingReviews = [], submittedReviews = [], author } = {}) {
  return [
    // #1912: findOwnPendingReview scans the raw reviews list FIRST (before the
    // resolveFindingSurface reads below) to decide submit-existing-pending vs.
    // create. Default [] = no own pending review, so the create path is taken.
    { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"], stdout: JSON.stringify(pendingReviews) + "\n" },
    { assertArgs: ["api", "user"], stdout: '{"login":"gate-bot"}\n' },
    { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"], stdout: JSON.stringify(reviews) + "\n" },
    { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: JSON.stringify(issueComments) + "\n" },
    {
      assertArgs: ["api", "graphql"],
      assertArgContains: ["reviewThreads"],
      stdout: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: threads } } } } }) + "\n",
    },
    // findOwnSubmittedReview scan: same-head own SUBMITTED review dedup, run
    // before resolveFindingSurface (its own entries must not suppress each other,
    // and a submitted review keeps the mechanical body).
    // Default [] = no prior submitted review, so the create path is taken; the
    // `api user` author-identity read only fires when a header/head candidate
    // matches, so it is omitted for the default empty scan.
    { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"], stdout: JSON.stringify(submittedReviews) + "\n" },
    ...(submittedReviews.length > 0 ? [{ assertArgs: ["api", "user"], stdout: '{"login":"gate-bot"}\n' }] : []),
    ...(files === null ? [] : [{ assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/files?per_page=100"], stdout: JSON.stringify(files) + "\n" }]),
    ...(author === undefined ? [] : [{ assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "author"], stdout: JSON.stringify({ author }) + "\n" }]),
  ];
}

async function writeReviewGateLedger(tempDir, findings, overrides = {}) {
  const ledgerPath = path.join(tempDir, "review-ledger.json");
  await writeFile(ledgerPath, JSON.stringify({
    repo: "owner/repo",
    pr: 17,
    gate: "review",
    headSha: SINGLE_SURFACE_HEAD,
    verdict: "findings_present",
    findings,
    ...overrides,
  }), "utf8");
  return ledgerPath;
}

test("#1808: --gate review posts a created PR review straight from --findings-ledger, with NO coordination-context/CI gh calls (unmocked calls would refuse)", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeReviewGateLedger(tempDir, [BODY_FILED_FINDING], { overallVerdict: "findings_present" });
    const entries = [
      ...reviewGateFindingSurfaceEntries(),
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        stdout: '{"id":901,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-901"}\n',
      },
    ];
    const { runChild } = makeGhMock(entries);
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo",
      pr: 17,
      gate: "review",
      headSha: SINGLE_SURFACE_HEAD,
      // --verdict omitted on purpose: derived from the ledger's overallVerdict,
      // same contract as draft_gate/pre_approval_gate (#1616).
      nextAction: "none — informational review, no re-gate required",
      findingsLedger: ledgerPath, judgeSpecSource: "none",
      executionMode: "fanout_fanin",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });

    assert.equal(result.ok, true);
    assert.equal(result.action, "created");
    assert.equal(result.surface, "review");
    assert.equal(result.gate, "review");
    assert.equal(result.bodyFiled, 1);
    // No draft_gate-shaped blocking-severity gating leaks onto review.
    assert.deepEqual(result.blockCleanOnFindingSeverities, []);
  }, { prefix: "dev-loops-upsert-review-gate-" });
});

test("#1808: --gate review on a CLEAN ledger renders with no blocking-severity line and requires no --findings-severity-counts", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeReviewGateLedger(tempDir, [], { verdict: "clean", overallVerdict: "clean" });
    const entries = [
      // No findings at all: resolveFindingSurface returns before the PR-files
      // read (nothing to locate), so files: null omits that mock entry.
      ...reviewGateFindingSurfaceEntries({ files: null }),
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        assertStdinIncludes: ["**Judge:** skipped, the round has no findings to dispose"],
        stdout: '{"id":902,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-902"}\n',
      },
    ];
    const { runChild } = makeGhMock(entries);
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo",
      pr: 17,
      gate: "review",
      headSha: SINGLE_SURFACE_HEAD,
      nextAction: "none — informational review, no re-gate required",
      findingsLedger: ledgerPath,
      executionMode: "fanout_fanin",
      // No --findings-severity-counts: a draft_gate/pre_approval_gate clean
      // verdict would refuse without it (see the #1621 clean-verdict tests
      // above); review carries no blocking severities, so no proof is
      // required for its "clean" claim.
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });

    assert.equal(result.ok, true);
    assert.equal(result.action, "created");
  }, { prefix: "dev-loops-upsert-review-gate-clean-" });
});

test("#2926: --gate review on a zero-finding ledger with --judge-spec-source renders the spec line and no judge-skipped line", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeReviewGateLedger(tempDir, [], { verdict: "clean", overallVerdict: "clean" });
    const entries = [
      ...reviewGateFindingSurfaceEntries({ files: null }),
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        assertStdinIncludes: ["**Judge spec:** none"],
        assertStdinNotIncludes: ["**Judge:** skipped, the round has no findings to dispose"],
        stdout: '{"id":904,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-904"}\n',
      },
    ];
    const { runChild } = makeGhMock(entries);
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo", pr: 17, gate: "review", headSha: SINGLE_SURFACE_HEAD,
      nextAction: "none — informational review, no re-gate required",
      findingsLedger: ledgerPath, judgeSpecSource: "none", executionMode: "fanout_fanin",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
    assert.equal(result.ok, true);
  }, { prefix: "dev-loops-upsert-review-gate-spec-skip-" });
});

const LEDGER_LOGGED_AT = "2026-12-01T10:00:00.000+02:00";
const headerAndLedgerLine = (loggedAt) => new RegExp(`^<!-- dev-loops:gate-findings-review review ${SINGLE_SURFACE_HEAD} round=1 -->\\n<!-- dev-loops:review-ledger ${loggedAt.replace(/[.+]/g, "\\$&")} -->\\n\\n`, "m");
async function postReviewLedgerRound(tempDir, ledgerOverrides, { submittedReviews = [] } = {}) {
  const ledgerPath = await writeReviewGateLedger(tempDir, [BODY_FILED_FINDING], { overallVerdict: "findings_present", ...ledgerOverrides });
  const { runChild, calls } = makeGhMock([
    ...reviewGateFindingSurfaceEntries({ pendingReviews: submittedReviews, reviews: submittedReviews, submittedReviews }),
    ...(submittedReviews.length > 0 ? [] : [{ assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"], stdout: '{"id":905,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-905"}\n' }]),
  ]);
  const result = await upsertCheckpointVerdict({
    repo: "owner/repo", pr: 17, gate: "review", headSha: SINGLE_SURFACE_HEAD,
    nextAction: "none — informational review, no re-gate required",
    findingsLedger: ledgerPath, judgeSpecSource: "none", executionMode: "fanout_fanin", submit: "comment",
  }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
  const post = calls.find((c) => c.args.includes("POST") && c.args.includes("repos/owner/repo/pulls/17/reviews"));
  return { result, calls, body: post ? JSON.parse(post.stdinText).body : null };
}

test("--gate review names the ledger loggedAt on the line after the header marker, and a same-head rerun is a byte-identical noop", async () => {
  await withTempDir(async (tempDir) => {
    const { body } = await postReviewLedgerRound(tempDir, { loggedAt: LEDGER_LOGGED_AT });
    assert.match(body, headerAndLedgerLine(LEDGER_LOGGED_AT));
    const rerun = await postReviewLedgerRound(tempDir, { loggedAt: LEDGER_LOGGED_AT }, { submittedReviews: [seededSubmittedReview({ id: 905, body })] });
    assert.equal(rerun.result.action, "noop");
    assert.equal(rerun.calls.some((c) => c.args.includes("POST") || c.args.includes("PUT")), false);
  }, { prefix: "dev-loops-upsert-review-ledger-marker-" });
});

test("--gate review renders no review-ledger line without a loggedAt or with one outside the marker character class", async () => {
  for (const overrides of [{}, { loggedAt: "" }, { loggedAt: "2026-12-01 10:00:00" }, { loggedAt: "2026 --> forged" }, { loggedAt: 1765000000 }]) {
    await withTempDir(async (tempDir) => {
      const { body } = await postReviewLedgerRound(tempDir, overrides);
      assert.doesNotMatch(body, /dev-loops:review-ledger/);
      assert.match(body, new RegExp(`round=1 -->\\n\\n\\*\\*Reviewed head SHA:\\*\\*`));
    }, { prefix: "dev-loops-upsert-review-ledger-marker-none-" });
  }
});

// Posts a draft_gate ledger round over the given gate contexts (a string is written raw), written in order on the same head; returns the POSTed body.
async function postDraftGateRound(tempDir, contexts, { contextTmpRoot, tmpRootContext } = {}) {
  await writeFile(path.join(tempDir, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: false\n", "utf8");
  const writeContext = async (context, tmpRoot) => {
    const contextPath = path.join(tempDir, buildGateContextPath({ repo: "owner/repo", pr: 17, gate: "draft_gate", headSha: VERDICT_LEDGER_HEAD, tmpRoot }));
    await mkdir(path.dirname(contextPath), { recursive: true });
    await writeFile(contextPath, typeof context === "string" ? context : JSON.stringify(context), "utf8");
  };
  for (const context of contexts) await writeContext(context);
  if (tmpRootContext) await writeContext(tmpRootContext, contextTmpRoot);
  const ledgerPath = await writeVerdictLedger(tempDir, { overallVerdict: "findings_present" });
  const runChild = permissiveVerdictRunChild(VERDICT_LEDGER_HEAD);
  let body = null;
  await upsertCheckpointVerdict({
    repo: "owner/repo", pr: 17, gate: "draft_gate", headSha: VERDICT_LEDGER_HEAD, findingsLedger: ledgerPath,
    findingsSummary: "findings present", nextAction: "stay draft and fix", inlineReason: "round-started test", contextTmpRoot,
  }, {
    env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot: tempDir,
    runChild: async (cmd, args, env, stdin) => {
      if (args.includes("POST") && args.includes("repos/owner/repo/pulls/17/reviews")) body = JSON.parse(stdin).body;
      return runChild(cmd, args, env, stdin);
    },
  });
  return body;
}

const roundStartedAfterHeader = (loggedAt) => new RegExp(`^### Gate review: \`draft_gate\`\\n<!-- dev-loops:gate-findings-review draft_gate ${VERDICT_LEDGER_HEAD} round=1 -->\\n<!-- dev-loops:round-started ${loggedAt.replace(/[.+]/g, "\\$&")} -->\\n\\n`);

test("--gate draft_gate names the gate context loggedAt on the line after the header marker", async () => {
  await withTempDir(async (tempDir) => {
    assert.match(await postDraftGateRound(tempDir, [{ loggedAt: LEDGER_LOGGED_AT }]), roundStartedAfterHeader(LEDGER_LOGGED_AT));
  }, { prefix: "dev-loops-upsert-round-started-" });
});

test("--gate draft_gate renders the newest loggedAt after a same-head context rewrite", async () => {
  await withTempDir(async (tempDir) => {
    const body = await postDraftGateRound(tempDir, [{ loggedAt: "2026-12-01T09:00:00.000Z" }, { loggedAt: LEDGER_LOGGED_AT }]);
    assert.match(body, roundStartedAfterHeader(LEDGER_LOGGED_AT));
  }, { prefix: "dev-loops-upsert-round-started-rewrite-" });
});

test("--gate draft_gate renders no round-started line without a gate context or with a bad loggedAt", async () => {
  for (const contexts of [[], [{}], [{ loggedAt: "2026 --> forged" }], [{ loggedAt: 1765000000 }]]) {
    await withTempDir(async (tempDir) => {
      const body = await postDraftGateRound(tempDir, contexts);
      assert.match(body, /dev-loops:gate-findings-review draft_gate/);
      assert.doesNotMatch(body, /dev-loops:round-started/);
    }, { prefix: "dev-loops-upsert-round-started-none-" });
  }
});

test("--gate draft_gate posts without a round-started line when the gate context is truncated JSON", async () => {
  await withTempDir(async (tempDir) => {
    const body = await postDraftGateRound(tempDir, ['{"loggedAt": "2026-12-']);
    assert.match(body, /dev-loops:gate-findings-review draft_gate/);
    assert.doesNotMatch(body, /dev-loops:round-started/);
  }, { prefix: "dev-loops-upsert-round-started-truncated-" });
});

test("--gate draft_gate takes loggedAt from --context-tmp-root over the default root", async () => {
  await withTempDir(async (tempDir) => {
    const body = await postDraftGateRound(tempDir, [{ loggedAt: "2026-12-01T09:00:00.000Z" }], { contextTmpRoot: "alt-tmp", tmpRootContext: { loggedAt: LEDGER_LOGGED_AT } });
    assert.match(body, roundStartedAfterHeader(LEDGER_LOGGED_AT));
  }, { prefix: "dev-loops-upsert-round-started-tmp-root-" });
});

test("a body without a round header, or for another gate, carries no round-started line", () => {
  for (const options of [{ gate: "draft_gate" }, { gate: "pre_approval_gate", round: 1 }]) {
    const body = renderGateReviewCommentBody({ ...options, headSha: SINGLE_SURFACE_HEAD, verdict: "clean", findingsSummary: "none", nextAction: "x", executionMode: "fanout_fanin", roundStartedAt: LEDGER_LOGGED_AT });
    assert.doesNotMatch(body, /dev-loops:round-started/);
  }
});

test("a draft_gate or pre_approval_gate body carries no review-ledger line", () => {
  for (const gate of ["draft_gate", "pre_approval_gate"]) {
    const body = renderGateReviewCommentBody({ gate, headSha: SINGLE_SURFACE_HEAD, verdict: "clean", findingsSummary: "none", nextAction: "x", executionMode: "fanout_fanin", round: 1, ledgerLoggedAt: LEDGER_LOGGED_AT });
    assert.doesNotMatch(body, /dev-loops:review-ledger/);
  }
});

test("human mode: the collapsed block names the ledger loggedAt directly after the header marker", async () => {
  await withTempDir(async (tempDir) => {
    await writeFile(path.join(tempDir, ".devloops"), HUMAN_RENDER_CONFIG, "utf8");
    const ledgerPath = await writeReviewGateLedger(tempDir, [], { verdict: "clean", overallVerdict: "clean", loggedAt: LEDGER_LOGGED_AT });
    const { runChild, calls } = makeGhMock([
      ...reviewGateFindingSurfaceEntries({ files: null, author: HUMAN_AUTHOR }),
      { assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"], stdout: '{"id":906,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-906"}\n' },
    ]);
    await upsertCheckpointVerdict({
      repo: "owner/repo", pr: 17, gate: "review", headSha: SINGLE_SURFACE_HEAD,
      nextAction: "none — informational review, no re-gate required",
      findingsLedger: ledgerPath, judgeSpecSource: "none", executionMode: "fanout_fanin", submit: "pending",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
    const { body } = JSON.parse(calls.find((c) => c.args.includes("POST")).stdinText);
    assert.match(body.slice(body.indexOf(HUMAN_BLOCK_OPEN)), headerAndLedgerLine(LEDGER_LOGGED_AT));
  }, { prefix: "dev-loops-upsert-review-ledger-marker-human-" });
});

// AC6: the call site passes the unjudged flag into deriveEffectiveNextAction; a clean ledger holding an
// unjudged finding must not render "no change requested" beside it.
test("--gate review with --judge-spec-source none and a clean ledger holding one unjudged finding renders 'read the findings, none was judged'", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeReviewGateLedger(tempDir, [BODY_FILED_FINDING], { verdict: "clean", overallVerdict: "clean" });
    const entries = [
      ...reviewGateFindingSurfaceEntries(),
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        assertStdinIncludes: ["read the findings, none was judged"],
        assertStdinNotIncludes: ["**Judge:** skipped, the round has no findings to dispose"],
        stdout: '{"id":903,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-903"}\n',
      },
    ];
    const { runChild } = makeGhMock(entries);
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo",
      pr: 17,
      gate: "review",
      headSha: SINGLE_SURFACE_HEAD,
      nextAction: "none — informational review, no re-gate required",
      findingsLedger: ledgerPath, judgeSpecSource: "none",
      executionMode: "fanout_fanin",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
    assert.equal(result.action, "created");
  }, { prefix: "dev-loops-upsert-review-unjudged-" });
});

// Review-only regression guard: the review gate's hardcoded activeGateConfig
// carried no inlineSeverityFloor, so isBelowInlineFloor failed open and every
// locatable finding posted inline. The fold tests above all run on
// draft_gate, so they keep passing even if this review-only branch loses the
// floor again — this case pins it: locatable low/nit findings fold into the
// verdict body's collapsed <details> block and produce ZERO inline comments.
// Claims-matching (order-independent) keeps the unused PR-files fixture
// available: with the floor present the all-folded round skips that fetch (the
// belt-and-suspenders assertion below), and with the floor regressed the fetch
// simply succeeds and the folded/inline assertions are the ones that fail.
test("#2263: --gate review --findings-ledger folds locatable low/nit findings at the default floor — ZERO inline comments, folded === 2", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeReviewGateLedger(tempDir, [LOCATABLE_LOW_FINDING, LOCATABLE_NIT_FINDING], { overallVerdict: "findings_present" });
    const entries = [
      ...reviewGateFindingSurfaceEntries(),
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        stdout: '{"id":903,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-903"}\n',
      },
    ];
    for (const entry of entries) entry.matchByClaims = true;
    const { runChild, calls } = makeGhMock(entries);
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo",
      pr: 17,
      gate: "review",
      headSha: SINGLE_SURFACE_HEAD,
      nextAction: "none — informational review, no re-gate required",
      findingsLedger: ledgerPath, judgeSpecSource: "none",
      executionMode: "fanout_fanin",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });

    assert.equal(result.ok, true);
    assert.equal(result.action, "created");
    assert.equal(result.inlineComments, 0);
    assert.equal(result.bodyFiled, 0);
    assert.equal(result.folded, 2);
    // No draft_gate-shaped blocking-severity gating leaks onto review either.
    assert.deepEqual(result.blockCleanOnFindingSeverities, []);
    // An all-folded round needs no locatability decision, so the PR-files diff
    // round-trip is skipped entirely.
    assert.ok(!calls.some((c) => c.args.includes("repos/owner/repo/pulls/17/files?per_page=100")));

    const postCall = calls.find((c) => c.args.includes("repos/owner/repo/pulls/17/reviews") && c.args.includes("POST"));
    const posted = JSON.parse(postCall.stdinText);
    // Neither folded finding reaches createGateReview's `comments` array at all.
    assert.equal(posted.comments.length, 0);
    assert.doesNotMatch(JSON.stringify(posted.comments), /inconsistent casing of a local constant|trailing whitespace/);

    // Both fold into the verdict body's collapsed <details> block instead.
    assert.match(posted.body, /<details>/);
    assert.match(posted.body, /<summary>Details<\/summary>/);
    assert.match(posted.body, /^\*\*Not judged \(2\)\*\*$/m);
    assert.match(posted.body, /`src\/db\.mjs:2` \*\*low\*\* \(`naming`\): inconsistent casing of a local constant/);
    assert.match(posted.body, /\*\*nit\*\* \(`style`\): trailing whitespace/);
    assert.match(posted.body, /^<!-- dev-loops:finding [0-9a-f]{16} severity=low angle=naming round=1 -->$/m);
    assert.match(posted.body, /^<!-- dev-loops:finding [0-9a-f]{16} severity=nit angle=style round=1 -->$/m);
  }, { prefix: "dev-loops-upsert-review-gate-fold-" });
});

// ---------------------------------------------------------------------------
// #1840 — `--submit <pending|comment|request-changes|approve>` on --gate
// review only: the create path's GitHub `event`, the review-gate-only
// scoping refusal, the headless (--auto) approve/request-changes refusal,
// and the default-comment fallback.
// ---------------------------------------------------------------------------

test("parseUpsertCheckpointVerdictCliArgs: --submit is scoped to --gate review only (draft_gate/pre_approval_gate reject it with a named error)", () => {
  const base = ["--repo", "owner/repo", "--pr", "17", "--head-sha", "abc1234000000000000000000000000000000000", "--verdict", "clean", "--findings-summary", "ok", "--next-action", "go", "--execution-mode", "fanout_fanin"];
  for (const gate of ["draft_gate", "pre_approval_gate"]) {
    assert.throws(
      () => parseUpsertCheckpointVerdictCliArgs([...base, "--gate", gate, "--submit", "comment"]),
      /--submit is scoped to --gate review only.*GATE-COMMENT-NON-SUBSTITUTION/is,
    );
  }
  // An omitted --gate would auto-resolve to draft_gate/pre_approval_gate at
  // runtime, never review — --submit is refused up front rather than
  // deferring to a runtime resolution that could never legally accept it.
  assert.throws(
    () => parseUpsertCheckpointVerdictCliArgs([...base, "--submit", "pending"]),
    /--submit is scoped to --gate review only/i,
  );
  // review accepts it.
  const parsed = parseUpsertCheckpointVerdictCliArgs([...base, "--gate", "review", "--submit", "comment"]);
  assert.equal(parsed.submit, "comment");
});

test("parseUpsertCheckpointVerdictCliArgs: --submit rejects an unrecognized mode", () => {
  const base = ["--repo", "owner/repo", "--pr", "17", "--gate", "review", "--head-sha", "abc1234000000000000000000000000000000000", "--verdict", "clean", "--findings-summary", "ok", "--next-action", "go", "--execution-mode", "fanout_fanin"];
  assert.throws(
    () => parseUpsertCheckpointVerdictCliArgs([...base, "--submit", "bogus"]),
    /--submit must be one of: pending, comment, request-changes, approve/i,
  );
});

test("parseUpsertCheckpointVerdictCliArgs: --auto refuses --submit approve/request-changes on --gate review (headless never auto-approves or auto-blocks)", () => {
  const base = ["--repo", "owner/repo", "--pr", "17", "--gate", "review", "--head-sha", "abc1234000000000000000000000000000000000", "--verdict", "clean", "--findings-summary", "ok", "--next-action", "go", "--execution-mode", "fanout_fanin", "--auto"];
  for (const submit of ["approve", "request-changes"]) {
    assert.throws(
      () => parseUpsertCheckpointVerdictCliArgs([...base, "--submit", submit]),
      /not allowed with --auto.*interactive submit choice/is,
    );
  }
  // Headless still allows pending/comment.
  for (const submit of ["pending", "comment"]) {
    const parsed = parseUpsertCheckpointVerdictCliArgs([...base, "--submit", submit]);
    assert.equal(parsed.submit, submit);
    assert.equal(parsed.auto, true);
  }
  // approve/request-changes are NOT reachable merely by omitting --auto (#1888):
  // a headless caller that omits --auto is exactly the safety hole this issue
  // closes — the omission proves nothing. They are reachable only with the
  // explicit interactive-confirmation token.
  for (const submit of ["approve", "request-changes"]) {
    const interactiveBase = base.filter((token) => token !== "--auto");
    assert.throws(
      () => parseUpsertCheckpointVerdictCliArgs([...interactiveBase, "--submit", submit]),
      /requires --interactive-confirm.*fail closed/is,
    );
  }
});

// ---------------------------------------------------------------------------
// #1888 — fail closed on --submit approve/request-changes unless PROVABLY
// interactive: the absence of --auto is not proof of interactivity (a headless
// caller can simply omit the flag), so approve/request-changes now require the
// explicit --interactive-confirm token, both at CLI parse time and in the
// direct upsertCheckpointVerdict() runtime entry (structural enforcement, not
// a caller self-identification honor system).
// ---------------------------------------------------------------------------

test("parseUpsertCheckpointVerdictCliArgs: --submit approve without --interactive-confirm is refused even with no --auto (#1888 AC-1)", () => {
  const base = ["--repo", "owner/repo", "--pr", "17", "--gate", "review", "--head-sha", "abc1234000000000000000000000000000000000", "--verdict", "clean", "--findings-summary", "ok", "--next-action", "go", "--execution-mode", "fanout_fanin"];
  for (const submit of ["approve", "request-changes"]) {
    assert.throws(
      () => parseUpsertCheckpointVerdictCliArgs([...base, "--submit", submit]),
      /--submit approve\|request-changes requires --interactive-confirm/is,
    );
  }
});

test("parseUpsertCheckpointVerdictCliArgs: --submit approve --auto is still refused — --auto is not a license, and its absence is not proof (#1888 AC-2)", () => {
  const base = ["--repo", "owner/repo", "--pr", "17", "--gate", "review", "--head-sha", "abc1234000000000000000000000000000000000", "--verdict", "clean", "--findings-summary", "ok", "--next-action", "go", "--execution-mode", "fanout_fanin", "--auto"];
  for (const submit of ["approve", "request-changes"]) {
    assert.throws(
      () => parseUpsertCheckpointVerdictCliArgs([...base, "--submit", submit]),
      /not allowed with --auto/is,
    );
    // The token is deliberately NOT a --auto bypass: --auto still refuses.
    assert.throws(
      () => parseUpsertCheckpointVerdictCliArgs([...base, "--submit", submit, "--interactive-confirm"]),
      /not allowed with --auto/is,
    );
  }
});

test("parseUpsertCheckpointVerdictCliArgs: --interactive-confirm=false does NOT confirm (fail-safe value parse, #1888)", () => {
  const base = ["--repo", "owner/repo", "--pr", "17", "--gate", "review", "--head-sha", "abc1234000000000000000000000000000000000", "--verdict", "clean", "--findings-summary", "ok", "--next-action", "go", "--execution-mode", "fanout_fanin"];
  // An explicit falsy value must not confirm: approve still requires the token.
  for (const value of ["false", "0", "no"]) {
    assert.throws(
      () => parseUpsertCheckpointVerdictCliArgs([...base, "--submit", "approve", `--interactive-confirm=${value}`]),
      /--submit approve\|request-changes requires --interactive-confirm/is,
    );
  }
  // The falsy set is case-insensitive (pins the regex `i` flag, #1888 round 2).
  for (const value of ["FALSE", "No"]) {
    assert.throws(
      () => parseUpsertCheckpointVerdictCliArgs([...base, "--submit", "approve", `--interactive-confirm=${value}`]),
      /--submit approve\|request-changes requires --interactive-confirm/is,
    );
  }
  assert.throws(
    () => parseUpsertCheckpointVerdictCliArgs([...base, "--submit", "approve", "--interactive-confirm=FALSE"]),
    /--submit approve\|request-changes requires --interactive-confirm/is,
  );
  // An EMPTY/whitespace-only inline value must NOT confirm either
  // (#1888 round 2: the `--flag=$VAR` unset-expansion shape fail-opens
  // without this — an absent value never confirms).
  for (const value of ["", "   "]) {
    assert.throws(
      () => parseUpsertCheckpointVerdictCliArgs([...base, "--submit", "approve", `--interactive-confirm=${value}`]),
      /--submit approve\|request-changes requires --interactive-confirm/is,
    );
  }
  // The bare flag and `=true` still confirm.
  assert.equal(parseUpsertCheckpointVerdictCliArgs([...base, "--submit", "approve", "--interactive-confirm"]).interactiveConfirm, true);
  assert.equal(parseUpsertCheckpointVerdictCliArgs([...base, "--submit", "approve", "--interactive-confirm=true"]).interactiveConfirm, true);
});

test("parseUpsertCheckpointVerdictCliArgs: the interactive path is unchanged — --interactive-confirm reaches approve/request-changes (#1888 AC-3)", () => {
  const base = ["--repo", "owner/repo", "--pr", "17", "--gate", "review", "--head-sha", "abc1234000000000000000000000000000000000", "--verdict", "clean", "--findings-summary", "ok", "--next-action", "go", "--execution-mode", "fanout_fanin"];
  for (const submit of ["approve", "request-changes"]) {
    const parsed = parseUpsertCheckpointVerdictCliArgs([...base, "--submit", submit, "--interactive-confirm"]);
    assert.equal(parsed.submit, submit);
    assert.equal(parsed.interactiveConfirm, true);
    assert.equal(parsed.auto, false);
  }
  // pending/comment still need no token (the headless-safe modes are unchanged).
  for (const submit of ["pending", "comment"]) {
    const parsed = parseUpsertCheckpointVerdictCliArgs([...base, "--submit", submit]);
    assert.equal(parsed.submit, submit);
  }
});

test("upsertCheckpointVerdict runtime: --gate review --submit approve|request-changes without interactiveConfirm is refused (direct callers cannot bypass)", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeReviewGateLedger(tempDir, [], { verdict: "clean", overallVerdict: "clean" });
    const entries = [...reviewGateFindingSurfaceEntries({ files: null })];
    const { runChild, calls } = makeGhMock(entries);
    for (const submit of ["approve", "request-changes"]) {
      await assert.rejects(
        upsertCheckpointVerdict({
          repo: "owner/repo",
          pr: 17,
          gate: "review",
          headSha: SINGLE_SURFACE_HEAD,
          nextAction: "none — informational review, no re-gate required",
          findingsLedger: ledgerPath,
          executionMode: "fanout_fanin",
          submit,
        }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir }),
        /--submit approve\|request-changes requires --interactive-confirm/is,
      );
    }
    // No review POST ever reached GitHub.
    const postCalls = calls.filter((c) => c.args.includes("repos/owner/repo/pulls/17/reviews") && c.args.includes("POST"));
    assert.equal(postCalls.length, 0);
  }, { prefix: "dev-loops-upsert-review-no-token-" });
});

test("upsertCheckpointVerdict runtime: --gate review --submit approve|request-changes with auto: true is refused even with interactiveConfirm (the token is not a runtime --auto bypass)", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeReviewGateLedger(tempDir, [], { verdict: "clean", overallVerdict: "clean" });
    const entries = [...reviewGateFindingSurfaceEntries({ files: null })];
    const { runChild, calls } = makeGhMock(entries);
    for (const submit of ["approve", "request-changes"]) {
      await assert.rejects(
        upsertCheckpointVerdict({
          repo: "owner/repo",
          pr: 17,
          gate: "review",
          headSha: SINGLE_SURFACE_HEAD,
          nextAction: "none — informational review, no re-gate required",
          findingsLedger: ledgerPath,
          executionMode: "fanout_fanin",
          submit,
          auto: true,
          interactiveConfirm: true,
        }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir }),
        /not allowed with --auto/is,
      );
    }
    // No review POST ever reached GitHub.
    const postCalls = calls.filter((c) => c.args.includes("repos/owner/repo/pulls/17/reviews") && c.args.includes("POST"));
    assert.equal(postCalls.length, 0);
  }, { prefix: "dev-loops-upsert-review-runtime-auto-" });
});

// ADR 3905: a confirmed create previews the final body first and writes nothing; the rerun with the returned hash creates the review with exactly that body.
for (const { submit, event, pendingReviews, label } of [
  { submit: "approve", event: "APPROVE", pendingReviews: [], label: "no pending draft" },
  { submit: "request-changes", event: "REQUEST_CHANGES", pendingReviews: [], label: "no pending draft" },
  { submit: "approve", event: "APPROVE", label: "a stale pending draft on another head", pendingReviews: [{ id: 7777, state: "PENDING", commit_id: "def45670000000000000000000000000000000000", user: { login: "gate-bot" }, body: "### Gate review: `review`\n(stale draft)" }] },
  { submit: "request-changes", event: "REQUEST_CHANGES", label: "a stale pending draft on another head", pendingReviews: [{ id: 7777, state: "PENDING", commit_id: "def45670000000000000000000000000000000000", user: { login: "gate-bot" }, body: "### Gate review: `review`\n(stale draft)" }] },
]) {
  test(`#3905: --gate review --submit ${submit} --interactive-confirm with ${label} previews with zero writes, then creates the previewed body`, async () => {
    await withTempDir(async (tempDir) => {
      const ledgerPath = await writeReviewGateLedger(tempDir, [], { verdict: "clean", overallVerdict: "clean" });
      const args = {
        repo: "owner/repo",
        pr: 17,
        gate: "review",
        headSha: SINGLE_SURFACE_HEAD,
        nextAction: "none — informational review, no re-gate required",
        findingsLedger: ledgerPath,
        executionMode: "fanout_fanin",
        submit,
        interactiveConfirm: true,
      };
      const runtime = (runChild) => ({ env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
      const preview = makeGhMock(reviewGateFindingSurfaceEntries({ files: null, pendingReviews }));
      const previewed = await upsertCheckpointVerdict(args, runtime(preview.runChild));
      assert.equal(previewed.action, "preview");
      assert.match(previewed.previewSha256, /^[0-9a-f]{64}$/u);
      assert.equal(previewHash(submit, previewed.previewBody), previewed.previewSha256);
      assert.equal(preview.calls.filter((c) => c.args.includes("POST") || c.args.includes("DELETE") || c.args.includes("PUT")).length, 0);

      const confirm = makeGhMock([
        ...reviewGateFindingSurfaceEntries({ files: null, pendingReviews }),
        ...(pendingReviews.length > 0 ? [{ assertArgs: ["api", "-X", "DELETE", "repos/owner/repo/pulls/17/reviews/7777"], stdout: "" }] : []),
        {
          assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
          stdout: '{"id":952,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-952"}\n',
        },
      ]);
      const result = await upsertCheckpointVerdict({ ...args, confirmedPreview: previewed.previewSha256 }, runtime(confirm.runChild));
      assert.equal(result.action, "created");
      assert.equal(result.submit, submit);
      const postedPayload = JSON.parse(confirm.calls.find((c) => c.args.includes("repos/owner/repo/pulls/17/reviews") && c.args.includes("POST")).stdinText);
      assert.equal(postedPayload.event, event);
      assert.equal(postedPayload.body, previewed.previewBody);
      assert.equal(confirm.calls.some((c) => c.args.includes("DELETE")), pendingReviews.length > 0);
    }, { prefix: "dev-loops-upsert-review-preview-create-" });
  });
}

for (const { submit, expectedEvent, label } of [
  { submit: undefined, expectedEvent: "COMMENT", label: "omitted --submit defaults to comment" },
  { submit: "comment", expectedEvent: "COMMENT", label: "--submit comment" },
]) {
  test(`upsert-checkpoint-verdict --gate review: ${label} submits the review with GitHub event ${expectedEvent}`, async () => {
    await withTempDir(async (tempDir) => {
      const ledgerPath = await writeReviewGateLedger(tempDir, [], { verdict: "clean", overallVerdict: "clean" });
      const entries = [
        ...reviewGateFindingSurfaceEntries({ files: null }),
        {
          assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
          stdout: '{"id":950,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-950"}\n',
        },
      ];
      const { runChild, calls } = makeGhMock(entries);
      const result = await upsertCheckpointVerdict({
        repo: "owner/repo",
        pr: 17,
        gate: "review",
        headSha: SINGLE_SURFACE_HEAD,
        nextAction: "none — informational review, no re-gate required",
        findingsLedger: ledgerPath,
        executionMode: "fanout_fanin",
        ...(submit !== undefined ? { submit } : {}),
      }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });

      assert.equal(result.ok, true);
      assert.equal(result.action, "created");
      assert.equal(result.submit, submit ?? "comment");
      const postCall = calls.find((c) => c.args.includes("repos/owner/repo/pulls/17/reviews") && c.args.includes("POST"));
      const postedPayload = JSON.parse(postCall.stdinText);
      assert.equal(postedPayload.event, expectedEvent);
    }, { prefix: "dev-loops-upsert-review-submit-" });
  });
}

test("upsert-checkpoint-verdict --gate review --submit pending creates the review with GitHub's `event` OMITTED (author-only draft)", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeReviewGateLedger(tempDir, [], { verdict: "clean", overallVerdict: "clean" });
    const entries = [
      ...reviewGateFindingSurfaceEntries({ files: null, author: { login: "alice", is_bot: false } }),
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        stdout: '{"id":951,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-951"}\n',
      },
    ];
    const { runChild, calls } = makeGhMock(entries);
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo",
      pr: 17,
      gate: "review",
      headSha: SINGLE_SURFACE_HEAD,
      nextAction: "none — informational review, no re-gate required",
      findingsLedger: ledgerPath,
      executionMode: "fanout_fanin",
      submit: "pending",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });

    assert.equal(result.ok, true);
    assert.equal(result.submit, "pending");
    const postCall = calls.find((c) => c.args.includes("repos/owner/repo/pulls/17/reviews") && c.args.includes("POST"));
    const postedPayload = JSON.parse(postCall.stdinText);
    assert.equal("event" in postedPayload, false);
    // The verdict body is still rendered in full — a pending review still
    // carries the complete verdict for the human to inspect before submitting.
    assert.match(postedPayload.body, /### Gate review: `review`/);
  }, { prefix: "dev-loops-upsert-review-submit-pending-" });
});

// ---------------------------------------------------------------------------
// #1912 — pending -> submit re-run no longer 422s: when the caller already has
// an own PENDING review on the same head, a --gate review --submit re-run
// SUBMITS that pending review via /reviews/<id>/events (mapped event),
// preserving its inline comments; discard DELETEs it; leave-pending is a noop;
// the create path is unchanged when no own pending exists.
// ---------------------------------------------------------------------------

// An own PENDING review on the same head, as GitHub's list-reviews endpoint
// returns it to its own author (author-only, so no visible marker — exactly
// what the same-head marker scan misses). `id` 8001, on SINGLE_SURFACE_HEAD.
const OWN_PENDING_REVIEW = { id: 8001, state: "PENDING", commit_id: SINGLE_SURFACE_HEAD, user: { login: "gate-bot" }, body: "### Gate review: `review`\n(pending draft)" };
// The hash a preview of OWN_PENDING_REVIEW's unchanged body returns for a submit mode (ADR 3905): sha256 of the mode, a newline and the body.
const previewHash = (submit, body) => createHash("sha256").update(`${submit}\n${body}`).digest("hex");
const ownPendingSha = (submit) => previewHash(submit, OWN_PENDING_REVIEW.body);
const draftCommentsEntry = (pages) => ({ assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews/8001/comments?per_page=100"], stdout: `${JSON.stringify(pages)}\n` });

for (const { submit, expectedEvent, needsConfirm } of [
  { submit: "comment", expectedEvent: "COMMENT", needsConfirm: false },
  { submit: "request-changes", expectedEvent: "REQUEST_CHANGES", needsConfirm: true },
  { submit: "approve", expectedEvent: "APPROVE", needsConfirm: true },
]) {
  test(`#1912: --gate review --submit ${submit} with an own same-head PENDING review SUBMITS it via /events (event ${expectedEvent}), never creating a second review (no 422)`, async () => {
    await withTempDir(async (tempDir) => {
      const ledgerPath = await writeReviewGateLedger(tempDir, [], { verdict: "clean", overallVerdict: "clean" });
      const entries = [
        // findOwnPendingReview scan: the caller's own pending review is present.
        { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"], stdout: JSON.stringify([OWN_PENDING_REVIEW]) + "\n" },
        // The ONLY mutation is the events submit — never a create POST.
        {
          assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews/8001/events", "--input", "-"],
          stdout: '{"id":8001,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-8001"}\n',
        },
      ];
      const { runChild, calls } = makeGhMock(entries);
      const result = await upsertCheckpointVerdict({
        repo: "owner/repo",
        pr: 17,
        gate: "review",
        headSha: SINGLE_SURFACE_HEAD,
        nextAction: "none — informational review, no re-gate required",
        findingsLedger: ledgerPath,
        executionMode: "fanout_fanin",
        submit,
        ...(needsConfirm ? { interactiveConfirm: true, confirmedPreview: ownPendingSha(submit) } : {}),
      }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });

      assert.equal(result.ok, true);
      assert.equal(result.action, "submitted");
      assert.equal(result.submit, submit);
      assert.equal(result.commentId, 8001);
      // The events submit carries the mapped event.
      const eventsCall = calls.find((c) => c.args.includes("repos/owner/repo/pulls/17/reviews/8001/events"));
      assert.ok(eventsCall, "expected a /reviews/8001/events submit call");
      assert.equal(JSON.parse(eventsCall.stdinText).event, expectedEvent);
      // No create-review POST ever reached GitHub (the 422 path is not taken).
      const createCall = calls.find((c) => c.args.includes("POST") && c.args.includes("repos/owner/repo/pulls/17/reviews"));
      assert.equal(createCall, undefined);
    }, { prefix: "dev-loops-upsert-review-submit-pending-events-" });
  });
}

// AC3: the review gate resolves its own pending review before the create, so a create 422 rethrows with no events submit and no further reviews read.
test("--gate review rethrows a one-pending-review create 422 without a reviews read or an events submit", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeReviewGateLedger(tempDir, [], { verdict: "clean", overallVerdict: "clean" });
    const entries = [
      ...reviewGateFindingSurfaceEntries({ files: null }),
      { assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"], exitCode: 1, stderr: "gh: Unprocessable Entity (HTTP 422)\n", stdout: ONE_PENDING_REVIEW_BODY },
    ];
    const { runChild, calls } = makeGhMock(entries);
    await assert.rejects(
      upsertCheckpointVerdict({
        repo: "owner/repo", pr: 17, gate: "review", headSha: SINGLE_SURFACE_HEAD,
        nextAction: "none — informational review, no re-gate required",
        findingsLedger: ledgerPath, judgeSpecSource: "none", executionMode: "fanout_fanin",
      }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir }),
      /Unprocessable Entity/,
    );
    const createIndex = calls.findIndex(isWriteCall);
    assert.ok(createIndex >= 0);
    assert.equal(calls.slice(createIndex + 1).length, 0);
    assert.equal(calls.some((call) => call.args.some((arg) => String(arg).endsWith("/events"))), false);
  }, { prefix: "dev-loops-upsert-review-gate-422-rethrow-" });
});

// #1848 — interactive /loop-review Submit leaves NO dangling pending draft. The
// interactive Phase 4 Submit-as choice re-runs `--gate review --submit <mode>`
// against the SAME head as the Phase 3 `--submit pending` draft, so it must
// resolve to submit-in-place (#1912 shared path): the pending draft's own id is
// SUBMITTED via /events, and NO second review is created — after the run the PR
// carries exactly one review (the submitted one) and no orphaned author-only
// draft. This is the AC pin for the Submit path with a stubbed reviews API.
for (const { submit, needsConfirm } of [
  { submit: "comment", needsConfirm: false },
  { submit: "request-changes", needsConfirm: true },
  { submit: "approve", needsConfirm: true },
]) {
  test(`#1848: interactive Submit as ${submit} consumes the same-head pending draft in place (one review, no dangling draft)`, async () => {
    await withTempDir(async (tempDir) => {
      const ledgerPath = await writeReviewGateLedger(tempDir, [], { verdict: "clean", overallVerdict: "clean" });
      const entries = [
        { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"], stdout: JSON.stringify([OWN_PENDING_REVIEW]) + "\n" },
        {
          assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews/8001/events", "--input", "-"],
          stdout: '{"id":8001,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-8001"}\n',
        },
      ];
      const { runChild, calls } = makeGhMock(entries);
      const result = await upsertCheckpointVerdict({
        repo: "owner/repo",
        pr: 17,
        gate: "review",
        headSha: SINGLE_SURFACE_HEAD,
        nextAction: "none — informational review, no re-gate required",
        findingsLedger: ledgerPath,
        executionMode: "fanout_fanin",
        submit,
        ...(needsConfirm ? { interactiveConfirm: true, confirmedPreview: ownPendingSha(submit) } : {}),
      }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
      // The one submitted review reuses the pending draft's id — the draft is
      // consumed, not left dangling alongside a second review.
      assert.equal(result.action, "submitted");
      assert.equal(result.commentId, 8001);
      // No create-review POST was issued: no second/duplicate review exists.
      const createCall = calls.find((c) => c.args.includes("POST") && c.args.includes("repos/owner/repo/pulls/17/reviews"));
      assert.equal(createCall, undefined);
      // The pending draft was NOT deleted (submit-in-place, not delete-first).
      const deleteCall = calls.find((c) => c.args.includes("DELETE"));
      assert.equal(deleteCall, undefined);
    }, { prefix: "dev-loops-upsert-1848-no-dangling-" });
  });
}

test("#1912: submitting an own pending review via /events preserves its inline comments (the draft is submitted as-is — no re-post, no comments key)", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeReviewGateLedger(tempDir, [], { verdict: "clean", overallVerdict: "clean" });
    const entries = [
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"], stdout: JSON.stringify([OWN_PENDING_REVIEW]) + "\n" },
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews/8001/events", "--input", "-"],
        stdout: '{"id":8001,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-8001"}\n',
      },
    ];
    const { runChild, calls } = makeGhMock(entries);
    await upsertCheckpointVerdict({
      repo: "owner/repo",
      pr: 17,
      gate: "review",
      headSha: SINGLE_SURFACE_HEAD,
      nextAction: "none — informational review, no re-gate required",
      findingsLedger: ledgerPath,
      executionMode: "fanout_fanin",
      submit: "comment",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
    const eventsCall = calls.find((c) => c.args.includes("repos/owner/repo/pulls/17/reviews/8001/events"));
    const payload = JSON.parse(eventsCall.stdinText);
    // The events endpoint submits the pending review's existing inline comments
    // as-is; the submit payload never re-sends a `comments` array (which would
    // duplicate or drop them).
    assert.equal("comments" in payload, false);
    assert.equal(payload.event, "COMMENT");
  }, { prefix: "dev-loops-upsert-review-submit-preserve-inline-" });
});

test("#1912: --gate review --submit discard DELETEs the caller's own same-head pending review (and never creates one)", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeReviewGateLedger(tempDir, [], { verdict: "clean", overallVerdict: "clean" });
    const entries = [
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"], stdout: JSON.stringify([OWN_PENDING_REVIEW]) + "\n" },
      { assertArgs: ["api", "-X", "DELETE", "repos/owner/repo/pulls/17/reviews/8001"], stdout: "" },
    ];
    const { runChild, calls } = makeGhMock(entries);
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo",
      pr: 17,
      gate: "review",
      headSha: SINGLE_SURFACE_HEAD,
      nextAction: "none — informational review, no re-gate required",
      findingsLedger: ledgerPath,
      executionMode: "fanout_fanin",
      submit: "discard",
      interactiveConfirm: true,
      confirmedPreview: ownPendingSha("discard"),
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
    assert.equal(result.ok, true);
    assert.equal(result.action, "discarded");
    assert.equal(result.commentId, 8001);
    const deleteCall = calls.find((c) => c.args.includes("DELETE") && c.args.includes("repos/owner/repo/pulls/17/reviews/8001"));
    assert.ok(deleteCall, "expected a DELETE /reviews/8001 call");
    const createCall = calls.find((c) => c.args.includes("POST") && c.args.includes("repos/owner/repo/pulls/17/reviews"));
    assert.equal(createCall, undefined);
  }, { prefix: "dev-loops-upsert-review-discard-" });
});

test("#1912: --gate review --submit discard requires --interactive-confirm (fail closed; no DELETE without it)", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeReviewGateLedger(tempDir, [], { verdict: "clean", overallVerdict: "clean" });
    const { runChild, calls } = makeGhMock([]);
    await assert.rejects(
      upsertCheckpointVerdict({
        repo: "owner/repo",
        pr: 17,
        gate: "review",
        headSha: SINGLE_SURFACE_HEAD,
        nextAction: "none — informational review, no re-gate required",
        findingsLedger: ledgerPath,
        executionMode: "fanout_fanin",
        submit: "discard",
      }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir }),
      /--submit discard requires --interactive-confirm/i,
    );
    // Fail-closed BEFORE any GitHub read/mutation.
    assert.equal(calls.length, 0);
  }, { prefix: "dev-loops-upsert-review-discard-noconfirm-" });
});

test("#1912: --gate review --submit pending with an own same-head PENDING review is a noop (leave-pending leaves it in place — no create, no submit, no delete)", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeReviewGateLedger(tempDir, [], { verdict: "clean", overallVerdict: "clean", loggedAt: ROUND_LOGGED_AT });
    const pending = { ...OWN_PENDING_REVIEW, body: draftBody(ledgerLine(ROUND_LOGGED_AT)) };
    const entries = [
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"], stdout: JSON.stringify([pending]) + "\n" },
    ];
    const { runChild, calls } = makeGhMock(entries);
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo",
      pr: 17,
      gate: "review",
      headSha: SINGLE_SURFACE_HEAD,
      nextAction: "none — informational review, no re-gate required",
      findingsLedger: ledgerPath,
      executionMode: "fanout_fanin",
      submit: "pending",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
    assert.equal(result.ok, true);
    assert.equal(result.action, "noop");
    assert.equal(result.commentId, 8001);
    // Only the pending-scan read ran; no mutation of any kind.
    assert.equal(calls.filter((c) => c.args.includes("POST") || c.args.includes("DELETE") || c.args.includes("PUT")).length, 0);
  }, { prefix: "dev-loops-upsert-review-leave-pending-" });
});

const ROUND_LOGGED_AT = "2026-12-22T10:00:00.000Z";
const OLDER_LOGGED_AT = "2026-12-22T09:00:00.000Z";
const ledgerLine = (loggedAt) => `<!-- dev-loops:review-ledger ${loggedAt} -->`;
function draftBody(...afterHeader) {
  return ["### Gate review: `review`", `<!-- dev-loops:gate-findings-review review ${SINGLE_SURFACE_HEAD} round=1 -->`, ...afterHeader, "(pending draft)"].join("\n");
}
const SAME_HEAD_REVIEWS_PATH = "repos/owner/repo/pulls/17/reviews";
const replaceEntries = (body) => [
  ...reviewGateFindingSurfaceEntries({
    files: [{ filename: "src/db.mjs", patch: SINGLE_SURFACE_PATCH }],
    pendingReviews: [{ ...OWN_PENDING_REVIEW, body }],
    author: { login: "bot", is_bot: true },
  }),
  { assertArgs: ["api", "-X", "DELETE", `${SAME_HEAD_REVIEWS_PATH}/8001`], stdout: "" },
  { assertArgs: ["api", "-X", "POST", SAME_HEAD_REVIEWS_PATH, "--input", "-"], stdout: '{"id":953,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-953"}\n' },
];
const pendingRoundArgs = (ledgerPath) => ({
  repo: "owner/repo",
  pr: 17,
  gate: "review",
  headSha: SINGLE_SURFACE_HEAD,
  nextAction: "none — informational review, no re-gate required",
  findingsLedger: ledgerPath,
  judgeSpecSource: "none",
  executionMode: "fanout_fanin",
  submit: "pending",
});
const writeRoundLedger = (tempDir, loggedAt) => writeReviewGateLedger(tempDir, [LOCATABLE_FINDING], { overallVerdict: "findings_present", ...(loggedAt === undefined ? {} : { loggedAt }) });

for (const { label, loggedAt, body, replaces } of [
  { label: "names an older loggedAt", loggedAt: ROUND_LOGGED_AT, body: draftBody(ledgerLine(OLDER_LOGGED_AT)), replaces: true },
  { label: "has no ledger line", loggedAt: ROUND_LOGGED_AT, body: draftBody(), replaces: true },
  { label: "has the current line only inside finding text", loggedAt: ROUND_LOGGED_AT, body: draftBody("", "- finding quotes:", ledgerLine(ROUND_LOGGED_AT)), replaces: true },
  { label: "names the current loggedAt", loggedAt: ROUND_LOGGED_AT, body: draftBody(ledgerLine(ROUND_LOGGED_AT)), replaces: false },
  { label: "meets a ledger without loggedAt", loggedAt: undefined, body: draftBody(ledgerLine(OLDER_LOGGED_AT)), replaces: false },
  { label: "meets a ledger whose loggedAt is outside the line class", loggedAt: "yesterday", body: draftBody(ledgerLine(OLDER_LOGGED_AT)), replaces: false },
]) {
  test(`--gate review --submit pending over a same-head draft that ${label} ${replaces ? "replaces it" : "is a noop"}`, async () => {
    await withTempDir(async (tempDir) => {
      const ledgerPath = await writeRoundLedger(tempDir, loggedAt);
      const { runChild, calls } = makeGhMock(replaceEntries(body));
      // Through main(), which adds submitCommand to a pending result.
      const run = await runMain([
        "--repo", "owner/repo", "--pr", "17", "--gate", "review", "--head-sha", SINGLE_SURFACE_HEAD,
        "--next-action", "none — informational review, no re-gate required", "--findings-ledger", ledgerPath,
        "--judge-spec-source", "none", "--execution-mode", "fanout_fanin", "--submit", "pending",
      ], { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
      assert.equal(run.stderr, "");
      const result = JSON.parse(run.stdout);
      if (!replaces) {
        assert.equal(result.action, "noop");
        assert.equal(result.commentId, 8001);
        assert.equal(writeCalls(calls).length, 0);
        return;
      }
      assert.equal(result.action, "created");
      assert.match(result.submitCommand, /--require-pending/);
      const writes = writeCalls(calls);
      assert.deepEqual(writes.map((c) => c.args[c.args.indexOf("-X") + 1]), ["DELETE", "POST"]);
      const payload = JSON.parse(writes[1].stdinText);
      assert.equal("event" in payload, false);
      assert.ok(payload.body.includes(ledgerLine(ROUND_LOGGED_AT)));
      assert.equal(payload.comments.length, 1);
      assert.match(payload.comments[0].body, /SQL injection in the query builder/);
    }, { prefix: "dev-loops-upsert-review-older-round-draft-" });
  });
}

test("--gate review --submit pending --interactive-confirm over an older-round draft previews with zero writes, then deletes and creates", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeRoundLedger(tempDir, ROUND_LOGGED_AT);
    const args = { ...pendingRoundArgs(ledgerPath), interactiveConfirm: true };
    const runtime = (runChild) => ({ env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
    const entries = replaceEntries(draftBody(ledgerLine(OLDER_LOGGED_AT)));

    const preview = makeGhMock(entries);
    const previewed = await upsertCheckpointVerdict(args, runtime(preview.runChild));
    assert.equal(previewed.action, "preview");
    assert.ok(previewed.previewBody.includes(ledgerLine(ROUND_LOGGED_AT)));
    assert.equal(writeCalls(preview.calls).length, 0);

    const confirm = makeGhMock(entries);
    const result = await upsertCheckpointVerdict({ ...args, confirmedPreview: previewed.previewSha256 }, runtime(confirm.runChild));
    assert.equal(result.action, "created");
    const writes = writeCalls(confirm.calls);
    assert.deepEqual(writes.map((c) => c.args[c.args.indexOf("-X") + 1]), ["DELETE", "POST"]);
    assert.equal(JSON.parse(writes[1].stdinText).body, previewed.previewBody);
  }, { prefix: "dev-loops-upsert-review-older-round-confirm-" });
});

test("#1912: a STALE own pending review on a DIFFERENT head is DELETEd before falling through to create (GitHub's one-pending-per-PR limit is PR-scoped, so leaving it would 422 the create)", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeReviewGateLedger(tempDir, [], { verdict: "clean", overallVerdict: "clean" });
    // A pending review left on an EARLIER head is not this round's surface, but
    // GitHub's one-pending-per-PR-per-user limit means it would 422 any create
    // while present — so it must be deleted before the create, never submitted
    // via /events (its inline comments point at the stale head).
    const stalePending = { id: 7777, state: "PENDING", commit_id: "def45670000000000000000000000000000000000", user: { login: "gate-bot" }, body: "### Gate review: `review`\n**Reviewed head SHA:** `def45670000000000000000000000000000000000`\n(stale draft)" };
    const entries = [
      // findOwnPendingReview scan finds the stale (wrong-head) pending.
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"], stdout: JSON.stringify([stalePending]) + "\n" },
      // The create path runs (resolveFindingSurface reads), then the stale pending is deleted so the POST cannot 422.
      { assertArgs: ["api", "user"], stdout: '{"login":"gate-bot"}\n' },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"], stdout: "[]\n" },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: "[]\n" },
      {
        assertArgs: ["api", "graphql"],
        assertArgContains: ["reviewThreads"],
        stdout: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } } }) + "\n",
      },
      // findOwnSubmittedReview scan (post-resolveFindingSurface): no own
      // submitted review, so the create path proceeds.
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"], stdout: "[]\n" },
      { assertArgs: ["api", "-X", "DELETE", "repos/owner/repo/pulls/17/reviews/7777"], stdout: "" },
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        stdout: '{"id":960,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-960"}\n',
      },
    ];
    const { runChild, calls } = makeGhMock(entries);
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo",
      pr: 17,
      gate: "review",
      headSha: SINGLE_SURFACE_HEAD,
      nextAction: "none — informational review, no re-gate required",
      findingsLedger: ledgerPath,
      executionMode: "fanout_fanin",
      submit: "comment",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
    assert.equal(result.action, "created");
    // The stale pending was DELETEd (the create can no longer 422).
    assert.ok(calls.find((c) => c.args.includes("DELETE") && c.args.includes("repos/owner/repo/pulls/17/reviews/7777")), "expected a DELETE of the stale pending review");
    // It was never submitted via /events (its content is stale).
    assert.equal(calls.find((c) => c.args.includes("repos/owner/repo/pulls/17/reviews/7777/events")), undefined);
  }, { prefix: "dev-loops-upsert-review-stale-pending-" });
});

test("#1912: --gate review --submit discard with NO own pending review is a noop (nothing to delete; never falls through to create)", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeReviewGateLedger(tempDir, [], { verdict: "clean", overallVerdict: "clean" });
    const entries = [
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"], stdout: "[]\n" },
    ];
    const { runChild, calls } = makeGhMock(entries);
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo",
      pr: 17,
      gate: "review",
      headSha: SINGLE_SURFACE_HEAD,
      nextAction: "none — informational review, no re-gate required",
      findingsLedger: ledgerPath,
      executionMode: "fanout_fanin",
      submit: "discard",
      interactiveConfirm: true,
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
    assert.equal(result.action, "noop");
    assert.equal(result.commentId, null);
    // No DELETE and no create POST — nothing to do.
    assert.equal(calls.filter((c) => c.args.includes("DELETE") || c.args.includes("POST")).length, 0);
  }, { prefix: "dev-loops-upsert-review-discard-nopending-" });
});

test("#1912: findOwnPendingReview fail-closed guard — a pending entry with a non-integer id is treated as absent, so the create path runs (no submit/delete against an unidentifiable draft)", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeReviewGateLedger(tempDir, [], { verdict: "clean", overallVerdict: "clean" });
    // A malformed pending review (id is not an integer) must not be treated as
    // a resolvable own pending — it is skipped and the round creates fresh.
    const malformed = { id: "not-an-int", state: "PENDING", commit_id: SINGLE_SURFACE_HEAD, user: { login: "gate-bot" } };
    const entries = [
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"], stdout: JSON.stringify([malformed]) + "\n" },
      { assertArgs: ["api", "user"], stdout: '{"login":"gate-bot"}\n' },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"], stdout: "[]\n" },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: "[]\n" },
      {
        assertArgs: ["api", "graphql"],
        assertArgContains: ["reviewThreads"],
        stdout: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } } }) + "\n",
      },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"], stdout: "[]\n" },
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        stdout: '{"id":962,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-962"}\n',
      },
    ];
    const { runChild, calls } = makeGhMock(entries);
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo",
      pr: 17,
      gate: "review",
      headSha: SINGLE_SURFACE_HEAD,
      nextAction: "none — informational review, no re-gate required",
      findingsLedger: ledgerPath,
      executionMode: "fanout_fanin",
      submit: "comment",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
    assert.equal(result.action, "created");
    // No DELETE/events against the malformed entry.
    assert.equal(calls.find((c) => c.args.includes("DELETE")), undefined);
  }, { prefix: "dev-loops-upsert-review-malformed-pending-" });
});

test("#1912 (Copilot): a FOREIGN same-head pending review (no dev-loops gate-review header — e.g. a human's manual draft) is NEVER submitted or deleted (data-loss guard); the call refuses with own_pending_review_blocks_post and leaves the draft untouched", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeReviewGateLedger(tempDir, [], { verdict: "clean", overallVerdict: "clean" });
    // A manual review-in-progress on the same token: same head, integer id. Its
    // body QUOTES the dev-loops header lower down (citing another comment) but
    // does NOT start with it — the start-anchored header match must not recognize
    // the draft, so the call refuses and leaves the human's draft untouched
    // (#1912 Copilot round 2).
    const foreignPending = { id: 5555, state: "PENDING", commit_id: SINGLE_SURFACE_HEAD, user: { login: "gate-bot" }, body: "WIP: still drafting my own comments\n\n> quoting the bot: ### Gate review: `review`\n" };
    const { runChild, calls } = makeGhMock([
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"], stdout: JSON.stringify([foreignPending]) + "\n" },
    ]);
    await assert.rejects(upsertCheckpointVerdict({
      repo: "owner/repo",
      pr: 17,
      gate: "review",
      headSha: SINGLE_SURFACE_HEAD,
      nextAction: "none — informational review, no re-gate required",
      findingsLedger: ledgerPath,
      executionMode: "fanout_fanin",
      submit: "comment",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir }), (error) => {
      assert.equal(error.reason, "own_pending_review_blocks_post");
      assert.equal(error.reviewId, 5555);
      assert.match(error.recovery, /^operator: submit or delete pending review 5555.*rerun --submit pending/);
      return true;
    });
    // The human's draft (id 5555) is never submitted, rewritten or deleted, and no create is sent.
    assert.equal(calls.some((c) => ["POST", "PUT", "DELETE"].some((m) => c.args.includes(m))), false);
  }, { prefix: "dev-loops-upsert-review-foreign-pending-" });
});

test("#1912: --gate review --submit comment with NO own pending review creates a fresh review (no regression to the create path)", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeReviewGateLedger(tempDir, [], { verdict: "clean", overallVerdict: "clean" });
    const entries = [
      ...reviewGateFindingSurfaceEntries({ files: null }),
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        stdout: '{"id":961,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-961"}\n',
      },
    ];
    const { runChild, calls } = makeGhMock(entries);
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo",
      pr: 17,
      gate: "review",
      headSha: SINGLE_SURFACE_HEAD,
      nextAction: "none — informational review, no re-gate required",
      findingsLedger: ledgerPath,
      executionMode: "fanout_fanin",
      submit: "comment",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
    assert.equal(result.action, "created");
    assert.equal(result.submit, "comment");
    const postCall = calls.find((c) => c.args.includes("repos/owner/repo/pulls/17/reviews") && c.args.includes("POST"));
    assert.equal(JSON.parse(postCall.stdinText).event, "COMMENT");
    // No events submit path was taken.
    assert.equal(calls.find((c) => c.args.some((a) => a.includes("/reviews/") && a.endsWith("/events"))), undefined);
  }, { prefix: "dev-loops-upsert-review-create-no-pending-" });
});

test("#1912: a fanout_fanin round posted with --findings-json and NO --findings-ledger emits a one-line warning naming --findings-ledger as the inline-comment source", async () => {
  await withTempDir(async (tempDir) => {
    const findingsJsonPath = path.join(tempDir, "findings.json");
    await writeFile(findingsJsonPath, JSON.stringify([
      { angle: "correctness", verdict: "findings_present", findings: [{ severity: "medium", summary: "a finding with no ledger" }] },
    ]), "utf8");
    // Routed through --gate review (no coordination-context reads): the footgun
    // is gate-agnostic, and review keeps the mock to the pending-scan + create.
    const entries = [
      // matchByClaims: the best-effort untrusted-skip-note reads (ADR 0247) are unmatched and rejected.
      { matchByClaims: true, assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"], stdout: "[]\n" },
      // findOwnSubmittedReview scan: no own submitted review.
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"], stdout: "[]\n" },
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        stdout: '{"id":970,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-970"}\n',
      },
    ];
    const { runChild } = makeGhMock(entries);
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo",
      pr: 17,
      gate: "review",
      headSha: SINGLE_SURFACE_HEAD,
      verdict: "findings_present",
      findingsSummary: "one finding",
      findingsJson: findingsJsonPath,
      findingsSeverityCounts: { medium: 1 },
      nextAction: "fix",
      executionMode: "fanout_fanin",
      submit: "comment",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
    assert.ok(result.findingsLedgerWarning, "expected a findingsLedgerWarning");
    assert.match(result.findingsLedgerWarning, /--findings-ledger/);
    assert.match(result.findingsLedgerWarning, /inline comment/i);
  }, { prefix: "dev-loops-upsert-findings-json-no-ledger-warn-" });
});

test("#1912: a fanout_fanin round WITH --findings-ledger emits NO findings-source warning (the footgun does not fire on the correct combination)", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeReviewGateLedger(tempDir, [], { verdict: "clean", overallVerdict: "clean" });
    const entries = [
      ...reviewGateFindingSurfaceEntries({ files: null }),
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        stdout: '{"id":971,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-971"}\n',
      },
    ];
    const { runChild } = makeGhMock(entries);
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo",
      pr: 17,
      gate: "review",
      headSha: SINGLE_SURFACE_HEAD,
      nextAction: "none — informational review, no re-gate required",
      findingsLedger: ledgerPath,
      executionMode: "fanout_fanin",
      submit: "comment",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
    assert.equal(result.findingsLedgerWarning, undefined);
  }, { prefix: "dev-loops-upsert-ledger-no-warn-" });
});

test("normalizeStructuredFindings aliases the legacy severity so no posted body renders it", () => {
  const angles = normalizeStructuredFindings([
    { angle: "docs", verdict: "findings_present", findings: [{ severity: "defer", summary: "legacy entry" }] },
  ]);
  assert.equal(angles[0].findings[0].severity, "low"); // "defer" normalizes to canonical "low"
  const body = renderGateReviewCommentBody({
    gate: "draft_gate",
    headSha: "abc1234000000000000000000000000000000000",
    verdict: "findings_present",
    findingsSummary: "ignored",
    nextAction: "fix",
    executionMode: "fanout_fanin",
    structuredFindings: angles,
  });
  // The body-only list renders severity as its emoji AND canonical word
  // (#1942) — "low" 🟡, never the retired "defer" spelling anywhere.
  assert.ok(body.includes("🟡 low — legacy entry"));
  assert.ok(!body.includes("defer"));
});

// ---------------------------------------------------------------------------
// #1616: verdict consistency enforcement — upsert-checkpoint-verdict refuses a
// --verdict that contradicts the consolidated ledger's overallVerdict, derives
// it by default when the ledger carries one, and fails closed on a malformed
// ledger. The consolidator's overallVerdict threads from consolidate-fanin.mjs's
// --ledger-out through write-gate-findings-log.mjs into the durable ledger; an
// absent overallVerdict preserves today's behavior so inline/fallback paths are
// unaffected. Enforces GATE-COMMENT-VERDICT-VALUES (clean = no blocking
// findings remain; findings_present = blocking findings found).
// ---------------------------------------------------------------------------

const VERDICT_LEDGER_HEAD = "abc1234000000000000000000000000000000000";

async function writeVerdictLedger(tempDir, { overallVerdict, verdict, findings = [], gate = "draft_gate", verifiedItems, provenance, specAuthority, ledgerExecutionMode, ledgerInlineReason }) {
  const ledgerPath = path.join(tempDir, "verdict-ledger.json");
  const log = {
    repo: "owner/repo",
    pr: 17,
    gate,
    headSha: VERDICT_LEDGER_HEAD,
    verdict: verdict ?? overallVerdict,
    loggedAt: "2026-08-09T00:00:00.000Z",
    findings,
  };
  if (overallVerdict !== undefined) {
    log.overallVerdict = overallVerdict;
  }
  if (verifiedItems !== undefined) {
    log.verifiedItems = verifiedItems;
  }
  if (provenance) {
    log.provenance = provenance;
  }
  if (specAuthority !== undefined) {
    log.specAuthority = specAuthority;
  }
  if (ledgerExecutionMode !== undefined) log.executionMode = ledgerExecutionMode;
  if (ledgerInlineReason !== undefined) log.inlineReason = ledgerInlineReason;
  await writeFile(ledgerPath, JSON.stringify(log), "utf8");
  return ledgerPath;
}

// Full gh entry set for a --findings-ledger round that reaches the finding
// surface + review POST path. VERDICT_LEDGER_HEAD === SINGLE_SURFACE_HEAD, so
// singleSurfaceLeadingEntries covers every call the coordination + finding
// surface path makes; the trailing POST entry accepts the created review.
function verdictEnforcementEntries() {
  return [
    ...singleSurfaceLeadingEntries(),
    { assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"], stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-101"}\n' },
  ];
}

// A permissive runChild that dispatches on the gh args and answers every call
// the verdict-enforcement happy path makes (coordination, finding surface,
// review POST) without the fragile sequential-entry ordering makeGhMock
// requires. Used for the derive/match/absent tests that reach resolveFindingSurface.
function permissiveVerdictRunChild(headSha) {
  const prJson = JSON.stringify({
    number: 17, state: "OPEN", isDraft: true, headRefOid: headSha, body: DEFAULT_TEST_PR_BODY,
    closingIssuesReferences: [], reviews: [], statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS", name: "ci" }],
  }) + "\n";
  return async (cmd, args = [], _env, _stdin = "") => {
    if (cmd === "git") return { code: 0, stdout: "", stderr: "" };
    const a = args.join(" ");
    if (a.includes("/actions/runs?head_sha=")) return { code: 0, stdout: '[{"workflow_runs":[]}]', stderr: "" };
    if (a.includes("pulls/17/reviews") && a.includes("-X POST")) {
      return { code: 0, stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-101"}\n', stderr: "" };
    }
    if (a.includes("requested_reviewers")) return { code: 0, stdout: '{"users":[],"teams":[]}\n', stderr: "" };
    if (a.includes("api") && a.includes("user")) return { code: 0, stdout: '{"login":"gate-bot"}\n', stderr: "" };
    if (a.includes("graphql") && a.includes("reviewThreads")) return { code: 0, stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[]}}}}}\n', stderr: "" };
    if (a.includes("graphql")) return { code: 0, stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n', stderr: "" };
    if (a.includes("issues/17/comments")) return { code: 0, stdout: "[]\n", stderr: "" };
    if (a.includes("pulls/17/reviews")) return { code: 0, stdout: "[]\n", stderr: "" };
    if (a.includes("pulls/17/files")) return { code: 0, stdout: "[]\n", stderr: "" };
    if (a.includes("--json") && a.includes("statusCheckRollup")) return { code: 0, stdout: prJson, stderr: "" };
    if (a.includes("--json") && a.includes("headRefOid") && !a.includes("state")) return { code: 0, stdout: JSON.stringify({ headRefOid: headSha }) + "\n", stderr: "" };
    if (a.includes("--json") && a.includes("files")) return { code: 0, stdout: "src/db.mjs\n", stderr: "" };
    if (a.includes("--json")) return { code: 0, stdout: prJson, stderr: "" };
    return { code: 0, stdout: "{}\n", stderr: "" };
  };
}

async function runVerdictEnforcement(args, { repoRoot, headSha }) {
  const options = parseUpsertCheckpointVerdictCliArgs(args);
  try {
    const result = await upsertCheckpointVerdict(options, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot, runChild: permissiveVerdictRunChild(headSha) });
    return { code: 0, stdout: `${JSON.stringify(result)}\n`, stderr: "" };
  } catch (error) {
    return { code: 1, stdout: "", stderr: `${JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) })}\n` };
  }
}

// Valid draft_gate provenance, so the ledger-coverage refusal (which runs
// before verdict enforcement) passes and the contradiction refusal is reached.
const DRAFT_GATE_PROVENANCE = { distinctReviewers: 4, perAngle: [{ angle: "pr-description", reviewer: "reviewer-a" }, { angle: "holistic", reviewer: "reviewer-b" }, { angle: "kiss", reviewer: "reviewer-c" }, { angle: "yagni", reviewer: "reviewer-d" }] };

test("#1616: upsert refuses a --verdict that contradicts the ledger's overallVerdict (findings_present posted for a clean round)", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeVerdictLedger(tempDir, { overallVerdict: "clean", provenance: DRAFT_GATE_PROVENANCE });
    const env = await writeGhStub(tempDir, verdictEnforcementEntries());
    const result = await runNode([
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", VERDICT_LEDGER_HEAD,
      "--verdict", "findings_present", "--findings-summary", "operator says findings",
      "--findings-ledger", ledgerPath,
      "--next-action", "stay draft and fix", "--execution-mode", "fanout_fanin",
    ], { env });
    assert.equal(result.code, 1);
    const error = JSON.parse(result.stderr);
    assert.match(error.error, /contradicts the consolidated ledger's overallVerdict "clean"/);
    assert.match(error.error, /--verdict "findings_present"/);
    assert.match(error.error, /GATE-COMMENT-VERDICT-VALUES/);
    assert.match(error.error, new RegExp(VERDICT_LEDGER_HEAD));
  }, { prefix: "dev-loops-1616-clean-vs-findings-" });
});

test("#1616: upsert refuses a --verdict that contradicts the ledger's overallVerdict (clean posted for a findings round)", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeVerdictLedger(tempDir, { overallVerdict: "findings_present", provenance: DRAFT_GATE_PROVENANCE });
    const env = await writeGhStub(tempDir, verdictEnforcementEntries());
    const result = await runNode([
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", VERDICT_LEDGER_HEAD,
      "--verdict", "clean", "--findings-severity-counts", '{"high":0,"medium":0,"low":0,"question":0,"nit":0}',
      "--findings-summary", "operator says clean",
      "--findings-ledger", ledgerPath,
      "--next-action", "mark ready for review", "--execution-mode", "fanout_fanin",
    ], { env });
    assert.equal(result.code, 1);
    const error = JSON.parse(result.stderr);
    assert.match(error.error, /contradicts the consolidated ledger's overallVerdict "findings_present"/);
    assert.match(error.error, /--verdict "clean"/);
    assert.match(error.error, /GATE-COMMENT-VERDICT-VALUES/);
  }, { prefix: "dev-loops-1616-findings-vs-clean-" });
});

test("#1616: upsert derives the verdict from the ledger's overallVerdict when --verdict is omitted", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeVerdictLedger(tempDir, { overallVerdict: "findings_present" });
    // Inline mode (no --execution-mode): verdict enforcement is independent of
    // execution mode — the ledger's overallVerdict derives the verdict.
    const result = await runVerdictEnforcement([
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", VERDICT_LEDGER_HEAD,
      "--findings-summary", "findings present (derived)",
      "--findings-ledger", ledgerPath,
      "--next-action", "stay draft and fix",
      "--inline-reason", "verdict enforcement test",
    ], { repoRoot: fanoutDisabledRepoRoot, headSha: VERDICT_LEDGER_HEAD });
    assert.equal(result.code, 0);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.action, "created");
    assert.equal(parsed.gate, "draft_gate");
  }, { prefix: "dev-loops-1616-derive-" });
});

test("issue 2926: a draft_gate post carries the judge-skipped line only for a zero-finding ledger", async () => {
  const SKIP_LINE = "**Judge:** skipped, the round has no findings to dispose";
  const post = async (tempDir, ledgerOptions, extraArgs, stdinAssertion) => {
    const ledgerPath = await writeVerdictLedger(tempDir, ledgerOptions);
    const env = await writeGhStub(tempDir, verdictEnforcementEntries().map((entry) => (entry.assertArgs.includes("POST") ? { ...entry, ...stdinAssertion } : entry)));
    return runNode([
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", VERDICT_LEDGER_HEAD,
      "--findings-ledger", ledgerPath, "--next-action", "stay draft and fix", "--execution-mode", "fanout_fanin", ...extraArgs,
    ], { env });
  };
  await withTempDir(async (tempDir) => {
    const result = await post(tempDir, { overallVerdict: "clean", provenance: DRAFT_GATE_PROVENANCE }, ["--findings-summary", "no issues found", "--findings-severity-counts", '{"high":0,"medium":0,"low":0,"question":0,"nit":0}'], { assertStdinIncludes: [SKIP_LINE] });
    assert.equal(result.code, 0, result.stderr);
  }, { prefix: "dev-loops-2926-skip-line-" });
  await withTempDir(async (tempDir) => {
    const findings = [{ severity: "low", angle: "holistic", summary: "one", judgeDisposition: "reject" }];
    const result = await post(tempDir, { overallVerdict: "clean", findings, provenance: DRAFT_GATE_PROVENANCE }, ["--findings-summary", "one judged finding", "--findings-severity-counts", '{"high":0,"medium":0,"low":1,"question":0,"nit":0}'], { assertStdinNotIncludes: [SKIP_LINE] });
    assert.equal(result.code, 0, result.stderr);
  }, { prefix: "dev-loops-2926-no-skip-line-" });
});

test("#1616: upsert accepts a matching explicit --verdict unchanged", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeVerdictLedger(tempDir, { overallVerdict: "clean" });
    const result = await runVerdictEnforcement([
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", VERDICT_LEDGER_HEAD,
      "--verdict", "clean", "--findings-severity-counts", '{"high":0,"medium":0,"low":0,"question":0,"nit":0}',
      "--findings-summary", "no issues found",
      "--findings-ledger", ledgerPath,
      "--next-action", "mark ready for review",
      "--inline-reason", "verdict enforcement test",
    ], { repoRoot: fanoutDisabledRepoRoot, headSha: VERDICT_LEDGER_HEAD });
    assert.equal(result.code, 0);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.action, "created");
  }, { prefix: "dev-loops-1616-match-" });
});

test("#1616: upsert fails closed on a present-but-malformed ledger overallVerdict", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = path.join(tempDir, "verdict-ledger.json");
    await writeFile(ledgerPath, JSON.stringify({
      repo: "owner/repo",
      pr: 17,
      gate: "draft_gate",
      headSha: VERDICT_LEDGER_HEAD,
      verdict: "clean",
      findings: [],
      overallVerdict: "not-a-verdict",
    }), "utf8");
    const env = await writeGhStub(tempDir, verdictEnforcementEntries());
    const result = await runNode([
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", VERDICT_LEDGER_HEAD,
      "--verdict", "clean", "--findings-severity-counts", '{"high":0,"medium":0,"low":0,"question":0,"nit":0}',
      "--findings-summary", "no issues found",
      "--findings-ledger", ledgerPath,
      "--next-action", "mark ready for review", "--execution-mode", "fanout_fanin",
    ], { env });
    assert.equal(result.code, 1);
    const error = JSON.parse(result.stderr);
    assert.match(error.error, /"overallVerdict" must be clean, findings_present, or blocked/);
  }, { prefix: "dev-loops-1616-malformed-" });
});

test("#1616: an absent overallVerdict in the ledger preserves current behavior (explicit --verdict accepted)", async () => {
  await withTempDir(async (tempDir) => {
    // Legacy ledger shape (no overallVerdict field) — inline/fallback paths
    // must be unaffected: the explicit --verdict is accepted as before.
    const ledgerPath = await writeVerdictLedger(tempDir, { verdict: "clean", overallVerdict: undefined });
    const result = await runVerdictEnforcement([
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", VERDICT_LEDGER_HEAD,
      "--verdict", "clean", "--findings-severity-counts", '{"high":0,"medium":0,"low":0,"question":0,"nit":0}',
      "--findings-summary", "no issues found",
      "--findings-ledger", ledgerPath,
      "--next-action", "mark ready for review",
      "--inline-reason", "verdict enforcement test",
    ], { repoRoot: fanoutDisabledRepoRoot, headSha: VERDICT_LEDGER_HEAD });
    assert.equal(result.code, 0);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.action, "created");
  }, { prefix: "dev-loops-1616-absent-ov-" });
});

test("#1616: upsert fails closed when --verdict is omitted but the ledger carries no overallVerdict", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeVerdictLedger(tempDir, { verdict: "clean", overallVerdict: undefined });
    const env = await writeGhStub(tempDir, verdictEnforcementEntries());
    const result = await runNode([
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", VERDICT_LEDGER_HEAD,
      "--findings-summary", "no issues found",
      "--findings-ledger", ledgerPath,
      "--next-action", "mark ready for review",
    ], { env });
    assert.equal(result.code, 1);
    const error = JSON.parse(result.stderr);
    assert.match(error.error, /--verdict is required/);
    assert.match(error.error, /carries no overallVerdict/);
  }, { prefix: "dev-loops-1616-no-verdict-no-ov-" });
});

// ---- #1621: verdict-write preconditions (next-action derivation, gate:full
// light escalation, unticked-AC refusal) ----

const GATE_FULL_HEAD = "abc1234000000000000000000000000000000000";
const UNTICKED_AC_ISSUE_BODY = [
  "## Summary", "", "Fix the gate.", "",
  "## Acceptance criteria", "",
  "- [ ] first AC is still open", "- [x] second AC is done", "- [ ] third AC remains", "",
  "## Definition of done", "",
  "- [ ] tests pass", "",
].join("\n");
const TICKED_AC_ISSUE_BODY = [
  "## Acceptance criteria", "",
  "- [x] first AC is done", "- [x] second AC is done", "",
].join("\n");
// #1877: a PR body whose own AC/DoD checklist is fully ticked — the derived,
// self-contained checklist mirroring the issue matrix. All boxes checked is
// the precondition for a clean pre_approval_gate under the deterministic
// completeness block.
const FULLY_TICKED_PR_BODY = [
  "## Acceptance criteria", "",
  "- [x] first AC is done", "",
  "## Definition of done", "",
  "- [x] tests pass", "",
  "## Non-goals", "",
  "- none", "",
].join("\n");

// Permissive dispatch runChild for #1621 AC tests: answers every gh call the
// coordination + post path makes from arg shape (not fragile sequential order),
// captures calls, and is configurable for draft/ready, linked-issue bodies,
// and gate:full label creation/addition.
function makeAcRunChild({
  headSha = GATE_FULL_HEAD,
  isDraft = true,
  closingIssues = [],
  issueBodyByNumber = {},
  reviews = [],
  issueComments = [],
  ciSuccess = true,
  prBody = DEFAULT_TEST_PR_BODY,
  prFiles = [],
  // true fails every body edit; "pr" or "issue" fails only that kind. Mutable
  // through the returned `control` so a second run can succeed.
  failBodyEdit = false,
  // Fail every `gh issue view` after this many successful ones (null: never).
  failIssueViewAfter = null,
  failIssueViewCount = Infinity,
  reviewThreadNodes = [],
} = {}) {
  const calls = [];
  const control = { failBodyEdit, threadReads: 0 };
  let issueViews = 0;
  // Body edits (`gh pr|issue edit --body-file`) update the served bodies, so a
  // re-read after an edit sees the edited text. `editedBodies` records each one.
  const editedBodies = [];
  const issueBodies = { ...issueBodyByNumber };
  let currentPrBody = prBody;
  const prJson = () => JSON.stringify({
    number: 17, state: "OPEN", isDraft, headRefOid: headSha,
    body: currentPrBody, closingIssuesReferences: closingIssues,
    reviews, statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: ciSuccess ? "SUCCESS" : "FAILURE", name: "ci" }],
  }) + "\n";
  const runChild = async (cmd, args = [], _env, _stdin = "") => {
    calls.push({ command: cmd, args: [...args], stdinText: _stdin ?? "" });
    if (cmd === "git") return { code: 0, stdout: "", stderr: "" };
    const a = args.join(" ");
    if (a.includes("/actions/runs?head_sha=")) return { code: 0, stdout: '[{"workflow_runs":[]}]', stderr: "" };
    if ((args[0] === "pr" || args[0] === "issue") && args[1] === "edit" && (args.includes("--body") || args.includes("--body-file"))) {
      if (control.failBodyEdit === true || control.failBodyEdit === args[0]) return { code: 1, stdout: "", stderr: "HTTP 502: body edit failed\n" };
      const body = args.includes("--body") ? args[args.indexOf("--body") + 1] : await readFile(args[args.indexOf("--body-file") + 1], "utf8");
      editedBodies.push({ kind: args[0], number: args[2], body });
      if (args[0] === "pr") currentPrBody = body;
      else issueBodies[args[2]] = body;
      return { code: 0, stdout: "", stderr: "" };
    }
    // edit-issue ownership read; not counted as an issue view.
    if (args[0] === "issue" && args[1] === "view" && args.includes("assignees")) return { code: 0, stdout: `${JSON.stringify({ assignees: control.issueAssignees ?? [] })}\n`, stderr: "" };
    // gh issue view <n> --json body — the linked-issue spec-of-record fetch.
    if (args[0] === "issue" && args[1] === "view") {
      const issue = args[2];
      // A PR is also an issue: the live PR body, after any concurrent edit.
      if (issue === "17") {
        if (control.concurrentPrBody !== undefined) currentPrBody = control.concurrentPrBody;
        return { code: 0, stdout: JSON.stringify({ body: currentPrBody }) + "\n", stderr: "" };
      }
      if (failIssueViewAfter !== null && issueViews++ >= failIssueViewAfter && issueViews <= failIssueViewAfter + failIssueViewCount) return { code: 1, stdout: "", stderr: "HTTP 502: issue view failed\n" };
      const body = issueBodies[issue];
      if (body === undefined) return { code: 1, stdout: "", stderr: "not found\n" };
      return { code: 0, stdout: JSON.stringify({ body }) + "\n", stderr: "" };
    }
    // gate:full label resource creation (idempotent).
    if (args[0] === "label" && args[1] === "create") return { code: 0, stdout: "", stderr: "" };
    // add gate:full label to the PR.
    if (args[0] === "pr" && args[1] === "edit" && args.includes("--add-label")) return { code: 0, stdout: "", stderr: "" };
    if (a.includes("pulls/17/reviews") && a.includes("-X POST")) return { code: 0, stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-101"}\n', stderr: "" };
    if (a.includes("-X") && (a.includes("PUT") || a.includes("PATCH")) && a.includes("pulls/17/reviews")) return { code: 0, stdout: '{"id":91,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-91"}\n', stderr: "" };
    if (a.includes("-X") && a.includes("PATCH") && a.includes("issues/comments")) return { code: 0, stdout: '{"id":91,"html_url":"https://github.com/owner/repo/pull/17#issuecomment-91"}\n', stderr: "" };
    if (a.includes("requested_reviewers")) return { code: 0, stdout: '{"users":[],"teams":[]}\n', stderr: "" };
    if (a.includes("api") && a.includes("user") && control.failUser === true) return { code: 1, stdout: "", stderr: "HTTP 502: user lookup failed\n" };
    if (a.includes("api") && a.includes("user")) return { code: 0, stdout: '{"login":"gate-bot"}\n', stderr: "" };
    if (a.includes("resolveReviewThread")) return { code: 0, stdout: JSON.stringify({ data: { resolveReviewThread: { thread: { id: args.find((arg) => arg.startsWith("threadId="))?.slice(9), isResolved: true } } } }) + "\n", stderr: "" };
    if (a.includes("/replies")) return { code: 0, stdout: '{"id":9001,"html_url":"https://github.com/owner/repo/pull/17#discussion_r9001"}\n', stderr: "" };
    if (a.includes("graphql") && a.includes("reviewThreads") && control.failThreadsAfter !== undefined && ++control.threadReads > control.failThreadsAfter) return { code: 1, stdout: "", stderr: "HTTP 502: thread read failed\n" };
    if (a.includes("graphql") && a.includes("reviewThreads")) return { code: 0, stdout: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: reviewThreadNodes } } } } }) + "\n", stderr: "" };
    if (a.includes("graphql")) return { code: 0, stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n', stderr: "" };
    if (a.includes("issues/17/comments")) return { code: 0, stdout: JSON.stringify(trustCommentFixtures(issueComments)) + "\n", stderr: "" };
    if (a.includes("pulls/17/reviews")) return { code: 0, stdout: JSON.stringify(trustCommentFixtures(reviews)) + "\n", stderr: "" };
    if (a.includes("pulls/17/files")) return { code: 0, stdout: JSON.stringify(prFiles) + "\n", stderr: "" };
    // Dispatch pr view --json <fields> on the exact --json field list, so the
    // full pr view (which lists `files` among many fields) is not mistaken for
    // the dedicated `--json files` files-list call.
    const jsonIdx = args.indexOf("--json");
    const jsonFields = jsonIdx >= 0 ? args[jsonIdx + 1] : "";
    if (jsonFields === "baseRefOid,labels") return { code: 0, stdout: '{"baseRefOid":"0000000000000000000000000000000000000000","labels":[]}\n', stderr: "" };
    if (jsonFields === "headRefOid") return { code: 0, stdout: JSON.stringify({ headRefOid: headSha }) + "\n", stderr: "" };
    if (jsonFields === "files") return { code: 0, stdout: "src/db.mjs\n", stderr: "" };
    if (args[0] === "pr" && args[1] === "view") return { code: 0, stdout: prJson(), stderr: "" };
    return { code: 0, stdout: "{}\n", stderr: "" };
  };
  return { runChild, calls, editedBodies, control };
}

// Stage a repoRoot whose .devloops mirrors the real config with
// requireFanoutEvidence flipped to the requested value (true for the
// gate:full-label test, false otherwise).
async function stageConfigRepoRoot(requireFanoutEvidence, { lightMode = true, maxCopilotRounds } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-1621-cfg-"));
  const real = await readFile(path.resolve(".devloops"), "utf8");
  // Patch the gates.requireFanoutEvidence value regardless of the literal's
  // current spelling (true/false/absent) so a future default flip does not make
  // this a silent no-op. Always asserts the replacement landed so a missing key
  // fails loudly instead of leaking the real (fan-out-on) config into a test
  // that expects fan-out off.
  const want = `requireFanoutEvidence: ${requireFanoutEvidence}`;
  let patched = real.replace(/requireFanoutEvidence:\s*(true|false)\b/, want);
  // The inline carve-out under requireFanoutEvidence needs lightMode; a test can switch it off.
  if (!lightMode) {
    patched = patched.replace(/(lightMode:\s*\n\s*enabled:\s*)true/, "$1false");
    assert.match(patched, /lightMode:\s*\n\s*enabled:\s*false/, "patched .devloops must carry lightMode enabled: false");
  }
  if (maxCopilotRounds !== undefined) {
    patched = patched.replace(/maxCopilotRounds:\s*\d+/, `maxCopilotRounds: ${maxCopilotRounds}`);
    assert.ok(patched.includes(`maxCopilotRounds: ${maxCopilotRounds}`), "patched .devloops must carry the round cap");
  }
  // Fails loudly if the key is absent (no patch landed) instead of silently
  // leaking the real (fan-out-on) config into a fan-out-off test.
  assert.ok(patched.includes(want), `patched .devloops must carry ${want}`);
  await writeFile(path.join(dir, ".devloops"), patched, "utf8");
  return dir;
}

test("#1621: a findings_present draft_gate verdict DERIVES the next action, ignoring an advancing caller value", async () => {
  const repoRoot = await stageConfigRepoRoot(false);
  try {
    const { runChild, calls } = makeAcRunChild({ isDraft: true });
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo", pr: 17, gate: "draft_gate", headSha: GATE_FULL_HEAD,
      verdict: "findings_present", findingsSummary: "a high-severity finding remains",
      findingsSeverityCounts: { high: 1, medium: 0, low: 0 },
      // An ADVANCING next action the caller tried to splice in.
      nextAction: "merge",
      executionMode: "inline_single_agent", inlineReason: "inline test",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot, runChild });
    assert.equal(result.action, "created");
    const postCall = calls.find((c) => c.args.some((x) => x.includes("pulls/17/reviews")) && c.args.includes("POST"));
    assert.ok(postCall, "a review was posted");
    const body = JSON.parse(postCall.stdinText).body;
    assert.match(body, /\*\*Next action:\*\* stay draft and fix/);
    assert.doesNotMatch(body, /\*\*Next action:\*\* merge/);
    // requireFanoutEvidence:false (stageConfigRepoRoot(false)) opts this repo
    // out of gate:full escalation even though the round carries a blocking
    // (high) severity: no label call fires and gateFullLabelApplied is unset.
    assert.equal(result.gateFullLabelApplied, undefined);
    assert.equal(calls.some((c) => c.args[0] === "label" && c.args[1] === "create"), false);
    assert.equal(calls.some((c) => c.args[0] === "pr" && c.args[1] === "edit" && c.args.includes("--add-label")), false);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("#1621: a findings_present pre_approval_gate verdict derives 'rerun gate' (not the caller's advancing action)", async () => {
  const repoRoot = await stageConfigRepoRoot(false);
  try {
    const { runChild, calls } = makeAcRunChild({
      isDraft: false,
      reviews: [1, 2, 3, 4, 5].map((i) => ({
        author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED",
        submittedAt: `2026-06-01T20:0${i}:00Z`, commit: { oid: `${i}`.repeat(40) },
      })),
      issueComments: [{
        id: 91,
        body: renderGateReviewCommentBody({
          gate: "draft_gate", headSha: GATE_FULL_HEAD, verdict: "clean",
          findingsSummary: "no issues found", nextAction: "mark ready for review",
          executionMode: "fanout_fanin",
        }),
        html_url: "https://github.com/owner/repo/pull/17#issuecomment-91",
        updated_at: "2026-06-01T19:55:00Z",
      }],
    });
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo", pr: 17, gate: "pre_approval_gate", headSha: GATE_FULL_HEAD,
      verdict: "findings_present", findingsSummary: "a high-severity finding remains",
      findingsSeverityCounts: { high: 1, medium: 0, low: 0 },
      // An ADVANCING action the caller tried to splice into a non-clean verdict.
      nextAction: "await final human approval",
      executionMode: "inline_single_agent", inlineReason: "inline test",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot, runChild });
    assert.equal(result.action, "created");
    const postCall = calls.find((c) => c.args.some((x) => x.includes("pulls/17/reviews")) && c.args.includes("POST"));
    assert.ok(postCall, "a review was posted");
    const body = JSON.parse(postCall.stdinText).body;
    assert.match(body, /\*\*Next action:\*\* rerun gate/);
    assert.doesNotMatch(body, /\*\*Next action:\*\* await final human approval/);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("#1621: same-head idempotency holds after next-action derivation (a rerun is a noop, not a spurious re-post)", async () => {
  const repoRoot = await stageConfigRepoRoot(false);
  try {
    const draftGateComment = {
      id: 91,
      body: renderGateReviewCommentBody({
        gate: "draft_gate", headSha: GATE_FULL_HEAD, verdict: "findings_present",
        findingsSummary: "a high-severity finding remains", nextAction: "stay draft and fix",
        executionMode: "inline_single_agent", inlineReason: "inline test",
      }),
      html_url: "https://github.com/owner/repo/pull/17#issuecomment-91",
      updated_at: "2026-06-01T00:00:00Z",
    };
    const { runChild, calls } = makeAcRunChild({ isDraft: true, issueComments: [draftGateComment] });
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo", pr: 17, gate: "draft_gate", headSha: GATE_FULL_HEAD,
      verdict: "findings_present", findingsSummary: "a high-severity finding remains",
      findingsSeverityCounts: { high: 1, medium: 0, low: 0 },
      // Caller passes an advancing action; it is derived away to the same value
      // the existing comment already carries.
      nextAction: "merge",
      executionMode: "inline_single_agent", inlineReason: "inline test",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot, runChild });
    assert.equal(result.action, "noop");
    // No re-post occurred.
    assert.equal(calls.filter((c) => c.args.some((x) => x.includes("pulls/17/reviews")) && c.args.includes("POST")).length, 0);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("#1621: an inline round that surfaces a blocking finding applies the gate:full label and the post still succeeds", async () => {
  const repoRoot = await stageConfigRepoRoot(true);
  try {
    const { runChild, calls } = makeAcRunChild({ isDraft: true });
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo", pr: 17, gate: "draft_gate", headSha: GATE_FULL_HEAD,
      verdict: "findings_present", findingsSummary: "a high-severity finding remains",
      findingsSeverityCounts: { high: 1, medium: 0, low: 0 },
      nextAction: "stay draft and fix",
      executionMode: "inline_single_agent", inlineReason: "inline blocking finding",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot, runChild });
    // The post succeeded.
    assert.equal(result.action, "created");
    assert.equal(result.gateFullLabelApplied, true);
    // The label resource was created and added to the PR.
    const labelCreate = calls.find((c) => c.args[0] === "label" && c.args[1] === "create" && c.args.includes("gate:full"));
    assert.ok(labelCreate, "gate:full label resource was created");
    const addLabel = calls.find((c) => c.args[0] === "pr" && c.args[1] === "edit" && c.args.includes("--add-label") && c.args.includes("gate:full"));
    assert.ok(addLabel, "gate:full label was added to the PR");
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("#1621: an inline CLEAN round does NOT apply the gate:full label", async () => {
  const repoRoot = await stageConfigRepoRoot(true);
  try {
    const { runChild, calls } = makeAcRunChild({ isDraft: true });
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo", pr: 17, gate: "draft_gate", headSha: GATE_FULL_HEAD,
      verdict: "clean", findingsSummary: "no issues found",
      findingsSeverityCounts: { high: 0, medium: 0, low: 0 },
      nextAction: "mark ready for review",
      executionMode: "inline_single_agent", inlineReason: "inline clean",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot, runChild });
    assert.equal(result.action, "created");
    assert.equal(result.gateFullLabelApplied, undefined);
    assert.equal(calls.some((c) => c.args[0] === "label" && c.args.includes("gate:full")), false);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

// #1526: the roundCarriesBlockingSeverity unparseable branch (parallel tally to
// the clean-verdict cross-check) must escalate gate:full for an inline round
// that surfaces an UNPARSEABLE blocking finding, exactly as a parseable one
// would. Fails if the guard reverts to dropping unparseable findings from
// this tally too.
test("#1526: an inline round that surfaces an UNPARSEABLE blocking finding applies the gate:full label (roundCarriesBlockingSeverity unparseable branch)", async () => {
  const repoRoot = await stageConfigRepoRoot(true);
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-1526-unparseable-escalate-"));
  try {
    const findingsPath = path.join(tempDir, "findings.json");
    await writeFile(
      findingsPath,
      JSON.stringify([
        // No `summary` -> normalizeStructuredFinding returns null -> unparseable,
        // but severity "must-fix" (-> "high") is read and is blocking.
        { angle: "correctness", verdict: "findings_present", findings: [{ severity: "must-fix" }] },
      ]),
      "utf8",
    );
    const { runChild, calls } = makeAcRunChild({ isDraft: true });
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo", pr: 17, gate: "draft_gate", headSha: GATE_FULL_HEAD,
      verdict: "findings_present", findingsJson: findingsPath,
      findingsSummary: "an unparseable blocking finding remains",
      findingsSeverityCounts: { high: 1, medium: 0, low: 0 },
      nextAction: "stay draft and fix",
      executionMode: "inline_single_agent", inlineReason: "inline unparseable blocking finding",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot, runChild });
    assert.equal(result.action, "created");
    assert.equal(result.gateFullLabelApplied, true);
    const labelCreate = calls.find((c) => c.args[0] === "label" && c.args[1] === "create" && c.args.includes("gate:full"));
    assert.ok(labelCreate, "gate:full label resource was created for an unparseable blocking finding");
    const addLabel = calls.find((c) => c.args[0] === "pr" && c.args[1] === "edit" && c.args.includes("--add-label") && c.args.includes("gate:full"));
    assert.ok(addLabel, "gate:full label was added to the PR for an unparseable blocking finding");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("#1621: a clean pre_approval_gate verdict is REFUSED while the spec-of-record has unticked AC items", async () => {
  const repoRoot = await stageConfigRepoRoot(false);
  try {
    const { runChild } = makeAcRunChild({
      isDraft: false,
      closingIssues: [{ number: 900 }],
      issueBodyByNumber: { 900: UNTICKED_AC_ISSUE_BODY },
      // 5 Copilot reviews on prior heads → round-cap reached; draft_gate clean
      // comment on the current head; zero unresolved threads; CI green.
      reviews: [1, 2, 3, 4, 5].map((i) => ({
        author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED",
        submittedAt: `2026-06-01T20:0${i}:00Z`, commit: { oid: `${i}`.repeat(40) },
      })),
      issueComments: [{
        id: 91,
        body: renderGateReviewCommentBody({
          gate: "draft_gate", headSha: GATE_FULL_HEAD, verdict: "clean",
          findingsSummary: "no issues found", nextAction: "mark ready for review",
          executionMode: "fanout_fanin",
        }),
        html_url: "https://github.com/owner/repo/pull/17#issuecomment-91",
        updated_at: "2026-06-01T19:55:00Z",
      }],
    });
    await assert.rejects(
      () => upsertCheckpointVerdict({
        repo: "owner/repo", pr: 17, gate: "pre_approval_gate", headSha: GATE_FULL_HEAD,
        verdict: "clean", findingsSummary: "no issues found",
        findingsSeverityCounts: { high: 0, medium: 0, low: 0 },
        nextAction: "await final human approval",
        executionMode: "inline_single_agent", inlineReason: "inline pre-approval test",
      }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot, runChild }),
      (err) => {
        assert.match(err.message, /Cannot set verdict "clean" for pre_approval_gate/);
        assert.match(err.message, /unticked Acceptance criteria/);
        assert.match(err.message, /first AC is still open/);
        assert.match(err.message, /ACCEPT-CRITERIA-VERIFY-AND-REFLECT/);
        return true;
      },
    );
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("#1621: a clean pre_approval_gate verdict is ALLOWED when the spec-of-record ACs are all ticked", async () => {
  const repoRoot = await stageConfigRepoRoot(false);
  try {
    const { runChild } = makeAcRunChild({
      isDraft: false,
      closingIssues: [{ number: 900 }],
      issueBodyByNumber: { 900: TICKED_AC_ISSUE_BODY },
      // #1877: the PR body's own AC/DoD checklist must be fully ticked too.
      prBody: FULLY_TICKED_PR_BODY,
      reviews: [1, 2, 3, 4, 5].map((i) => ({
        author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED",
        submittedAt: `2026-06-01T20:0${i}:00Z`, commit: { oid: `${i}`.repeat(40) },
      })),
      issueComments: [{
        id: 91,
        body: renderGateReviewCommentBody({
          gate: "draft_gate", headSha: GATE_FULL_HEAD, verdict: "clean",
          findingsSummary: "no issues found", nextAction: "mark ready for review",
          executionMode: "fanout_fanin",
        }),
        html_url: "https://github.com/owner/repo/pull/17#issuecomment-91",
        updated_at: "2026-06-01T19:55:00Z",
      }],
    });
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo", pr: 17, gate: "pre_approval_gate", headSha: GATE_FULL_HEAD,
      verdict: "clean", findingsSummary: "no issues found",
      findingsSeverityCounts: { high: 0, medium: 0, low: 0 },
      nextAction: "await final human approval",
      executionMode: "inline_single_agent", inlineReason: "inline pre-approval test",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot, runChild });
    assert.equal(result.action, "created");
    assert.equal(result.gate, "pre_approval_gate");
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("#1621: a clean pre_approval_gate verdict is ALLOWED when there is no linked issue (no spec-of-record ACs to check)", async () => {
  const repoRoot = await stageConfigRepoRoot(false);
  try {
    const { runChild } = makeAcRunChild({
      isDraft: false,
      closingIssues: [],
      reviews: [1, 2, 3, 4, 5].map((i) => ({
        author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED",
        submittedAt: `2026-06-01T20:0${i}:00Z`, commit: { oid: `${i}`.repeat(40) },
      })),
      issueComments: [{
        id: 91,
        body: renderGateReviewCommentBody({
          gate: "draft_gate", headSha: GATE_FULL_HEAD, verdict: "clean",
          findingsSummary: "no issues found", nextAction: "mark ready for review",
          executionMode: "fanout_fanin",
        }),
        html_url: "https://github.com/owner/repo/pull/17#issuecomment-91",
        updated_at: "2026-06-01T19:55:00Z",
      }],
    });
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo", pr: 17, gate: "pre_approval_gate", headSha: GATE_FULL_HEAD,
      verdict: "clean", findingsSummary: "no issues found",
      findingsSeverityCounts: { high: 0, medium: 0, low: 0 },
      nextAction: "await final human approval",
      executionMode: "inline_single_agent", inlineReason: "inline pre-approval test",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot, runChild });
    assert.equal(result.action, "created");
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

// #1877 explicit non-goal boundary pin: the deterministic unchecked-box block
// is scoped to tracker-backed ready PRs with a resolvable linked issue (a
// loadRefinementArtifact early return with NO prBodyUnchecked* fields — the
// issue-less path is unchanged, an explicit non-goal). A no-linked-issue PR
// body with deliberately unchecked AC/DoD boxes must therefore still allow a
// clean pre_approval_gate verdict. Uses a LOCAL fixture, not the shared
// DEFAULT_TEST_PR_BODY, so the unchecked boxes are deliberate here.
test("#1877 non-goal boundary: no linked issue — unchecked AC/DoD boxes in the PR body do not block a clean pre_approval_gate (lightweight path unchanged)", async () => {
  const repoRoot = await stageConfigRepoRoot(false);
  try {
    // LOCAL fixture: no closing reference, deliberately unchecked AC/DoD boxes.
    const uncheckedBoxesPrBody = [
      "## Acceptance criteria", "",
      "- [ ] an unchecked AC box", "",
      "## Definition of done", "",
      "- [ ] an unchecked DoD box", "",
      "## Non-goals", "",
      "- none", "",
    ].join("\n");
    const { runChild } = makeAcRunChild({
      isDraft: false,
      closingIssues: [],
      prBody: uncheckedBoxesPrBody,
      reviews: [1, 2, 3, 4, 5].map((i) => ({
        author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED",
        submittedAt: `2026-06-01T20:0${i}:00Z`, commit: { oid: `${i}`.repeat(40) },
      })),
      issueComments: [{
        id: 91,
        body: renderGateReviewCommentBody({
          gate: "draft_gate", headSha: GATE_FULL_HEAD, verdict: "clean",
          findingsSummary: "no issues found", nextAction: "mark ready for review",
          executionMode: "fanout_fanin",
        }),
        html_url: "https://github.com/owner/repo/pull/17#issuecomment-91",
        updated_at: "2026-06-01T19:55:00Z",
      }],
    });
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo", pr: 17, gate: "pre_approval_gate", headSha: GATE_FULL_HEAD,
      verdict: "clean", findingsSummary: "no issues found",
      findingsSeverityCounts: { high: 0, medium: 0, low: 0 },
      nextAction: "await final human approval",
      executionMode: "inline_single_agent", inlineReason: "inline pre-approval test",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot, runChild });
    assert.equal(result.action, "created");
    assert.equal(result.gate, "pre_approval_gate");
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("#1621: a blocked draft_gate verdict DERIVES 'stay draft and fix' (not the caller's advancing action)", async () => {
  const repoRoot = await stageConfigRepoRoot(false);
  try {
    const { runChild, calls } = makeAcRunChild({ isDraft: true });
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo", pr: 17, gate: "draft_gate", headSha: GATE_FULL_HEAD,
      verdict: "blocked", findingsSummary: "gate could not complete",
      // The AC names both findings_present AND blocked; the blocked path must
      // also derive, not accept the caller's advancing action.
      nextAction: "mark ready for review",
      executionMode: "inline_single_agent", inlineReason: "inline blocked test",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot, runChild });
    assert.equal(result.action, "created");
    const postCall = calls.find((c) => c.args.some((x) => x.includes("pulls/17/reviews")) && c.args.includes("POST"));
    assert.ok(postCall, "a review was posted");
    const body = JSON.parse(postCall.stdinText).body;
    assert.match(body, /\*\*Next action:\*\* stay draft and fix/);
    assert.doesNotMatch(body, /\*\*Next action:\*\* mark ready for review/);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("#1621: an inline round whose --findings-json carries a blocking-severity finding applies gate:full (structuredFindings branch)", async () => {
  const repoRoot = await stageConfigRepoRoot(true);
  try {
    const findingsPath = path.join(repoRoot, "findings.json");
    await writeFile(findingsPath, JSON.stringify([
      { angle: "correctness", verdict: "findings_present", findings: [{ severity: "high", summary: "a real defect", file: "src/x.mjs", line: 1 }] },
      { angle: "coverage", verdict: "clean", findings: [] },
    ]), "utf8");
    const { runChild, calls } = makeAcRunChild({ isDraft: true });
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo", pr: 17, gate: "draft_gate", headSha: GATE_FULL_HEAD,
      verdict: "findings_present", findingsJson: findingsPath,
      findingsSummary: "ignored in structured mode",
      nextAction: "stay draft and fix",
      executionMode: "inline_single_agent", inlineReason: "inline structured test",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot, runChild });
    assert.equal(result.action, "created");
    assert.equal(result.gateFullLabelApplied, true);
    assert.ok(calls.some((c) => c.args[0] === "pr" && c.args[1] === "edit" && c.args.includes("gate:full")), "label added");
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("#1621: a blocking-severity finding with a resolved disposition does NOT escalate gate:full (structuredFindings branch)", async () => {
  const repoRoot = await stageConfigRepoRoot(true);
  try {
    const findingsPath = path.join(repoRoot, "findings.json");
    await writeFile(findingsPath, JSON.stringify([
      { angle: "correctness", verdict: "clean", findings: [{ severity: "high", summary: "already resolved", file: "src/x.mjs", line: 1, disposition: "operator_acknowledged" }] },
    ]), "utf8");
    const { runChild, calls } = makeAcRunChild({ isDraft: true });
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo", pr: 17, gate: "draft_gate", headSha: GATE_FULL_HEAD,
      verdict: "clean", findingsJson: findingsPath,
      findingsSeverityCounts: { high: 0, medium: 0, low: 0 },
      findingsSummary: "ignored in structured mode",
      nextAction: "mark ready for review",
      executionMode: "inline_single_agent", inlineReason: "inline structured resolved test",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot, runChild });
    assert.equal(result.action, "created");
    assert.equal(result.gateFullLabelApplied, undefined);
    assert.equal(calls.some((c) => c.args[0] === "label" && c.args.includes("gate:full")), false);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("#1621: an inline UPDATE round that surfaces a blocking finding applies gate:full on the updated path", async () => {
  const repoRoot = await stageConfigRepoRoot(true);
  try {
    // An existing same-head comment that differs (older summary) → forces an update, not a noop.
    const existingComment = {
      id: 91,
      body: renderGateReviewCommentBody({
        gate: "draft_gate", headSha: GATE_FULL_HEAD, verdict: "findings_present",
        findingsSummary: "OLDER summary now changed", nextAction: "stay draft and fix",
        executionMode: "inline_single_agent", inlineReason: "inline update test",
      }),
      html_url: "https://github.com/owner/repo/pull/17#issuecomment-91",
      updated_at: "2026-06-01T19:00:00Z",
    };
    const { runChild, calls } = makeAcRunChild({ isDraft: true, issueComments: [existingComment] });
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo", pr: 17, gate: "draft_gate", headSha: GATE_FULL_HEAD,
      verdict: "findings_present", findingsSummary: "a high-severity finding remains",
      findingsSeverityCounts: { high: 1, medium: 0, low: 0 },
      nextAction: "stay draft and fix",
      executionMode: "inline_single_agent", inlineReason: "inline update test",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot, runChild });
    assert.equal(result.action, "updated");
    assert.equal(result.gateFullLabelApplied, true);
    assert.ok(calls.some((c) => c.args[0] === "pr" && c.args[1] === "edit" && c.args.includes("gate:full")), "label added on update");
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("#1621: an umbrella ready PR whose first-linked issue is ticked but a sibling has unticked ACs is REFUSED clean", async () => {
  const repoRoot = await stageConfigRepoRoot(false);
  try {
    const { runChild } = makeAcRunChild({
      isDraft: false,
      closingIssues: [{ number: 900 }, { number: 901 }],
      issueBodyByNumber: { 900: TICKED_AC_ISSUE_BODY, 901: UNTICKED_AC_ISSUE_BODY },
      reviews: [1, 2, 3, 4, 5].map((i) => ({
        author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED",
        submittedAt: `2026-06-01T20:0${i}:00Z`, commit: { oid: `${i}`.repeat(40) },
      })),
      issueComments: [{
        id: 91,
        body: renderGateReviewCommentBody({
          gate: "draft_gate", headSha: GATE_FULL_HEAD, verdict: "clean",
          findingsSummary: "no issues found", nextAction: "mark ready for review",
          executionMode: "fanout_fanin",
        }),
        html_url: "https://github.com/owner/repo/pull/17#issuecomment-91",
        updated_at: "2026-06-01T19:55:00Z",
      }],
    });
    await assert.rejects(
      () => upsertCheckpointVerdict({
        repo: "owner/repo", pr: 17, gate: "pre_approval_gate", headSha: GATE_FULL_HEAD,
        verdict: "clean", findingsSummary: "no issues found",
        findingsSeverityCounts: { high: 0, medium: 0, low: 0 },
        nextAction: "await final human approval",
        executionMode: "inline_single_agent", inlineReason: "inline umbrella test",
      }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot, runChild }),
      (err) => {
        assert.match(err.message, /Cannot set verdict "clean" for pre_approval_gate/);
        assert.match(err.message, /ACCEPT-CRITERIA-VERIFY-AND-REFLECT/);
        // The message names BOTH linked issues (no misattribution to the ticked first-linked #900).
        assert.match(err.message, /#900, #901/);
        // The unticked ACs come from sibling issue #901.
        assert.match(err.message, /first AC is still open/);
        return true;
      },
    );
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("#1877: a clean pre_approval_gate verdict is REFUSED while the PR body's own AC checklist has an unchecked box", async () => {
  const repoRoot = await stageConfigRepoRoot(false);
  try {
    const { runChild } = makeAcRunChild({
      isDraft: false,
      closingIssues: [{ number: 900 }],
      issueBodyByNumber: { 900: TICKED_AC_ISSUE_BODY },
      // Spec-of-record fully ticked, but the PR body still has `- [ ] the open AC`.
      prBody: [
        "## Acceptance criteria", "",
        "- [x] first AC is done", "- [ ] the open AC", "",
        "## Definition of done", "",
        "- [x] tests pass", "",
        "## Non-goals", "",
        "- none", "",
      ].join("\n"),
      reviews: [1, 2, 3, 4, 5].map((i) => ({
        author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED",
        submittedAt: `2026-06-01T20:0${i}:00Z`, commit: { oid: `${i}`.repeat(40) },
      })),
      issueComments: [{
        id: 91,
        body: renderGateReviewCommentBody({
          gate: "draft_gate", headSha: GATE_FULL_HEAD, verdict: "clean",
          findingsSummary: "no issues found", nextAction: "mark ready for review",
          executionMode: "fanout_fanin",
        }),
        html_url: "https://github.com/owner/repo/pull/17#issuecomment-91",
        updated_at: "2026-06-01T19:55:00Z",
      }],
    });
    await assert.rejects(
      () => upsertCheckpointVerdict({
        repo: "owner/repo", pr: 17, gate: "pre_approval_gate", headSha: GATE_FULL_HEAD,
        verdict: "clean", findingsSummary: "no issues found",
        findingsSeverityCounts: { high: 0, medium: 0, low: 0 },
        nextAction: "await final human approval",
        executionMode: "inline_single_agent", inlineReason: "inline deterministic-block test",
      }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot, runChild }),
      (err) => {
        assert.match(err.message, /Cannot set verdict "clean" for pre_approval_gate/);
        assert.match(err.message, /PR body's own AC\/DoD checklist/);
        assert.match(err.message, /the open AC/);
        assert.match(err.message, /deterministic pre-approval block \(#1877\)/);
        assert.match(err.message, /completeness, not truthfulness/);
        return true;
      },
    );
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("#1877: a clean pre_approval_gate verdict is REFUSED while the PR body's own DoD checklist has an unchecked box", async () => {
  const repoRoot = await stageConfigRepoRoot(false);
  try {
    const { runChild } = makeAcRunChild({
      isDraft: false,
      closingIssues: [{ number: 900 }],
      issueBodyByNumber: { 900: TICKED_AC_ISSUE_BODY },
      prBody: [
        "## Acceptance criteria", "",
        "- [x] first AC is done", "",
        "## Definition of done", "",
        "- [ ] an unfinished DoD item", "",
        "## Non-goals", "",
        "- none", "",
      ].join("\n"),
      reviews: [1, 2, 3, 4, 5].map((i) => ({
        author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED",
        submittedAt: `2026-06-01T20:0${i}:00Z`, commit: { oid: `${i}`.repeat(40) },
      })),
      issueComments: [{
        id: 91,
        body: renderGateReviewCommentBody({
          gate: "draft_gate", headSha: GATE_FULL_HEAD, verdict: "clean",
          findingsSummary: "no issues found", nextAction: "mark ready for review",
          executionMode: "fanout_fanin",
        }),
        html_url: "https://github.com/owner/repo/pull/17#issuecomment-91",
        updated_at: "2026-06-01T19:55:00Z",
      }],
    });
    await assert.rejects(
      () => upsertCheckpointVerdict({
        repo: "owner/repo", pr: 17, gate: "pre_approval_gate", headSha: GATE_FULL_HEAD,
        verdict: "clean", findingsSummary: "no issues found",
        findingsSeverityCounts: { high: 0, medium: 0, low: 0 },
        nextAction: "await final human approval",
        executionMode: "inline_single_agent", inlineReason: "inline deterministic-block dod test",
      }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot, runChild }),
      (err) => {
        assert.match(err.message, /unchecked Definition-of-done box/);
        assert.match(err.message, /an unfinished DoD item/);
        return true;
      },
    );
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("#1877: composition with tick-verified-checkboxes — an unverifiable box stays unchecked and blocks; ticked boxes compose to a pass", async () => {
  const repoRoot = await stageConfigRepoRoot(false);
  try {
    // Arm 1: tick-verified-checkboxes flipped one verified box but the gate could
    // not verify `cannot verify this` — it stays `- [ ]` and the verdict is refused.
    const { runChild } = makeAcRunChild({
      isDraft: false,
      closingIssues: [{ number: 900 }],
      issueBodyByNumber: { 900: TICKED_AC_ISSUE_BODY },
      prBody: [
        "## Acceptance criteria", "",
        "- [x] verified and ticked", "- [ ] cannot verify this", "",
        "## Definition of done", "",
        "- [x] tests pass", "",
        "## Non-goals", "",
        "- none", "",
      ].join("\n"),
      reviews: [1, 2, 3, 4, 5].map((i) => ({
        author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED",
        submittedAt: `2026-06-01T20:0${i}:00Z`, commit: { oid: `${i}`.repeat(40) },
      })),
      issueComments: [{
        id: 91,
        body: renderGateReviewCommentBody({
          gate: "draft_gate", headSha: GATE_FULL_HEAD, verdict: "clean",
          findingsSummary: "no issues found", nextAction: "mark ready for review",
          executionMode: "fanout_fanin",
        }),
        html_url: "https://github.com/owner/repo/pull/17#issuecomment-91",
        updated_at: "2026-06-01T19:55:00Z",
      }],
    });
    await assert.rejects(
      () => upsertCheckpointVerdict({
        repo: "owner/repo", pr: 17, gate: "pre_approval_gate", headSha: GATE_FULL_HEAD,
        verdict: "clean", findingsSummary: "no issues found",
        findingsSeverityCounts: { high: 0, medium: 0, low: 0 },
        nextAction: "await final human approval",
        executionMode: "inline_single_agent", inlineReason: "inline deterministic-block composition test",
      }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot, runChild }),
      (err) => {
        assert.match(err.message, /cannot verify this/);
        assert.doesNotMatch(err.message, /verified and ticked/);
        return true;
      },
    );

    // Arm 2: the same PR after the remaining box was verified and ticked passes.
    const { runChild: runChild2 } = makeAcRunChild({
      isDraft: false,
      closingIssues: [{ number: 900 }],
      issueBodyByNumber: { 900: TICKED_AC_ISSUE_BODY },
      prBody: FULLY_TICKED_PR_BODY,
      reviews: [1, 2, 3, 4, 5].map((i) => ({
        author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED",
        submittedAt: `2026-06-01T20:0${i}:00Z`, commit: { oid: `${i}`.repeat(40) },
      })),
      issueComments: [{
        id: 91,
        body: renderGateReviewCommentBody({
          gate: "draft_gate", headSha: GATE_FULL_HEAD, verdict: "clean",
          findingsSummary: "no issues found", nextAction: "mark ready for review",
          executionMode: "fanout_fanin",
        }),
        html_url: "https://github.com/owner/repo/pull/17#issuecomment-91",
        updated_at: "2026-06-01T19:55:00Z",
      }],
    });
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo", pr: 17, gate: "pre_approval_gate", headSha: GATE_FULL_HEAD,
      verdict: "clean", findingsSummary: "no issues found",
      findingsSeverityCounts: { high: 0, medium: 0, low: 0 },
      nextAction: "await final human approval",
      executionMode: "inline_single_agent", inlineReason: "inline composition green arm (deterministic checklist block)",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot, runChild: runChild2 });
    assert.equal(result.action, "created");
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

// #1877 round-1 grammar parity: composition must hold for every marker form the
// extractor accepts (ordered `N.`/`N)` and blockquote-nested `>`), not only dash
// bullets. Arm 1: an unticked ordered-form box blocks a clean verdict (the
// extractor surfaces it in prBodyUncheckedAcItems). Arm 2: after the tick tool
// flips the same ordered + blockquote forms, the fully-ticked body passes.
test("#1877: composition with tick-verified-checkboxes holds for ordered and blockquote checkbox forms", async () => {
  const repoRoot = await stageConfigRepoRoot(false);
  try {
    const orderedBlockPrBody = [
      "## Acceptance criteria", "",
      "1. [x] verified ordered item", "1. [ ] cannot verify this ordered item", "",
      "## Definition of done", "",
      "> - [x] tests pass", "",
      "## Non-goals", "",
      "- none", "",
    ].join("\n");
    const { runChild } = makeAcRunChild({
      isDraft: false,
      closingIssues: [{ number: 900 }],
      issueBodyByNumber: { 900: TICKED_AC_ISSUE_BODY },
      prBody: orderedBlockPrBody,
      reviews: [1, 2, 3, 4, 5].map((i) => ({
        author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED",
        submittedAt: `2026-06-01T20:0${i}:00Z`, commit: { oid: `${i}`.repeat(40) },
      })),
      issueComments: [{
        id: 91,
        body: renderGateReviewCommentBody({
          gate: "draft_gate", headSha: GATE_FULL_HEAD, verdict: "clean",
          findingsSummary: "no issues found", nextAction: "mark ready for review",
          executionMode: "fanout_fanin",
        }),
        html_url: "https://github.com/owner/repo/pull/17#issuecomment-91",
        updated_at: "2026-06-01T19:55:00Z",
      }],
    });
    // Arm 1: the unticked ordered-form box blocks the clean verdict.
    await assert.rejects(
      () => upsertCheckpointVerdict({
        repo: "owner/repo", pr: 17, gate: "pre_approval_gate", headSha: GATE_FULL_HEAD,
        verdict: "clean", findingsSummary: "no issues found",
        findingsSeverityCounts: { high: 0, medium: 0, low: 0 },
        nextAction: "await final human approval",
        executionMode: "inline_single_agent", inlineReason: "inline composition ordered-form block arm",
      }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot, runChild }),
      (err) => {
        assert.match(err.message, /cannot verify this ordered item/);
        return true;
      },
    );

    // Arm 2: tick-verified-checkboxes now flips the ordered form (grammar parity),
    // and the fully-ticked ordered/blockquote body passes.
    const { runChild: runChild2 } = makeAcRunChild({
      isDraft: false,
      closingIssues: [{ number: 900 }],
      issueBodyByNumber: { 900: TICKED_AC_ISSUE_BODY },
      prBody: [
        "## Acceptance criteria", "",
        "1. [x] verified ordered item", "1. [x] cannot verify this ordered item", "",
        "## Definition of done", "",
        "> - [x] tests pass", "",
        "## Non-goals", "",
        "- none", "",
      ].join("\n"),
      reviews: [1, 2, 3, 4, 5].map((i) => ({
        author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED",
        submittedAt: `2026-06-01T20:0${i}:00Z`, commit: { oid: `${i}`.repeat(40) },
      })),
      issueComments: [{
        id: 91,
        body: renderGateReviewCommentBody({
          gate: "draft_gate", headSha: GATE_FULL_HEAD, verdict: "clean",
          findingsSummary: "no issues found", nextAction: "mark ready for review",
          executionMode: "fanout_fanin",
        }),
        html_url: "https://github.com/owner/repo/pull/17#issuecomment-91",
        updated_at: "2026-06-01T19:55:00Z",
      }],
    });
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo", pr: 17, gate: "pre_approval_gate", headSha: GATE_FULL_HEAD,
      verdict: "clean", findingsSummary: "no issues found",
      findingsSeverityCounts: { high: 0, medium: 0, low: 0 },
      nextAction: "await final human approval",
      executionMode: "inline_single_agent", inlineReason: "inline composition ordered-form green arm",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot, runChild: runChild2 });
    assert.equal(result.action, "created");
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

// ---- #2389: the fan-in ledger's overallVerdict is the REVIEW verdict; for
// pre_approval_gate the checkpoint verdict composes it with the deterministic
// AC/DoD blockers (review blocked -> blocked; any blocker -> blocked; else the
// review verdict). ----

const COMPOSITION_UNCHECKED_DOD_PR_BODY = [
  "## Acceptance criteria", "",
  "- [x] first AC is done", "",
  "## Definition of done", "",
  "- [ ] post-merge smoke run recorded", "",
  "## Non-goals", "",
  "- none", "",
].join("\n");
const COMPOSITION_UNCHECKED_AC_PR_BODY = [
  "## Acceptance criteria", "",
  "- [x] first AC is done", "- [ ] follow-up tracked in #123", "",
  "## Definition of done", "",
  "- [x] tests pass", "",
  "## Non-goals", "",
  "- none", "",
].join("\n");

function makeCompositionRunChild(prBody, extraComments = [], { prFiles, issueBody = TICKED_AC_ISSUE_BODY, failBodyEdit = false, failIssueViewAfter = null, failIssueViewCount, closingIssues = [900], extraIssueBodies = {}, reviewThreadNodes, copilotOnEarlierHead = false } = {}) {
  return makeAcRunChild({
    reviewThreadNodes,
    isDraft: false,
    // Only issue 900 has a body; any other linked issue fails every fetch.
    closingIssues: closingIssues.map((number) => ({ number })),
    issueBodyByNumber: { 900: issueBody, ...extraIssueBodies },
    prBody,
    prFiles,
    failBodyEdit,
    failIssueViewAfter,
    failIssueViewCount,
    reviews: [1, 2, 3, 4, 5].map((i) => ({
      author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED",
      // Open threads with a Copilot review on the current head read as unresolved feedback; without it they read as already fixed.
      submittedAt: `2026-06-01T20:0${i}:00Z`, commit: { oid: reviewThreadNodes?.length && !copilotOnEarlierHead && i === 5 ? GATE_FULL_HEAD : `${i}`.repeat(40) },
    })),
    issueComments: [{
      id: 91,
      body: renderGateReviewCommentBody({
        gate: "draft_gate", headSha: GATE_FULL_HEAD, verdict: "clean",
        findingsSummary: "no issues found", nextAction: "mark ready for review",
        executionMode: "fanout_fanin",
      }),
      html_url: "https://github.com/owner/repo/pull/17#issuecomment-91",
      updated_at: "2026-06-01T19:55:00Z",
    }, ...extraComments],
  });
}

// A ledger's verifiedItems are trusted only with valid provenance recording a
// fresh acceptance-criteria (or pr-checklist) review.
const TICK_PROVENANCE = { distinctReviewers: 1, perAngle: [{ angle: "acceptance-criteria", reviewer: "reviewer-ac" }] };

async function withCompositionRound({ overallVerdict, prBody, gate = "pre_approval_gate", requireFanoutEvidence = false, extraComments = [], verifiedItems, provenance = verifiedItems === undefined ? undefined : TICK_PROVENANCE, issueBody, failBodyEdit, failIssueViewAfter, failIssueViewCount, closingIssues, extraIssueBodies, findings, prFiles, specAuthority, ledgerExecutionMode, ledgerInlineReason, lightMode, reviewThreadNodes, copilotOnEarlierHead, maxCopilotRounds }, fn) {
  const repoRoot = await stageConfigRepoRoot(requireFanoutEvidence, { lightMode, maxCopilotRounds });
  try {
    const ledgerPath = await writeVerdictLedger(repoRoot, { overallVerdict, gate, verifiedItems, provenance, findings, specAuthority, ledgerExecutionMode, ledgerInlineReason });
    const ledgerBefore = await readFile(ledgerPath, "utf8");
    const { runChild, calls, editedBodies, control } = gate === "draft_gate"
      ? makeAcRunChild({ isDraft: true, prBody })
      : makeCompositionRunChild(prBody, extraComments, { prFiles, issueBody, failBodyEdit, failIssueViewAfter, failIssueViewCount, closingIssues, extraIssueBodies, reviewThreadNodes, copilotOnEarlierHead });
    const post = (overrides = {}, deps = {}) => upsertCheckpointVerdict({
      repo: "owner/repo", pr: 17, gate, headSha: GATE_FULL_HEAD,
      findingsSummary: "review round summary",
      nextAction: gate === "draft_gate" ? "mark ready for review" : "await final human approval",
      findingsLedger: ledgerPath,
      executionMode: "inline_single_agent", inlineReason: "composition test",
      ...overrides,
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot, runChild, ...deps });
    const postedBody = () => {
      const postCall = calls.find((c) => c.args.some((x) => x.includes("pulls/17/reviews")) && c.args.includes("POST"));
      assert.ok(postCall, "a review was posted");
      return JSON.parse(postCall.stdinText).body;
    };
    await fn({ post, postedBody, calls, editedBodies, ledgerPath, control });
    // The fan-in ledger is never mutated by the composition.
    assert.equal(await readFile(ledgerPath, "utf8"), ledgerBefore);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
}

test("#2389: composeCheckpointVerdict implements the pre-approval composition table", () => {
  const blocker = [{ kind: "unchecked PR-body Definition of done", item: "x" }];
  assert.equal(composeCheckpointVerdict({ reviewVerdict: "clean", blockers: [] }), "clean");
  assert.equal(composeCheckpointVerdict({ reviewVerdict: "findings_present", blockers: [] }), "findings_present");
  assert.equal(composeCheckpointVerdict({ reviewVerdict: "blocked", blockers: [] }), "blocked");
  assert.equal(composeCheckpointVerdict({ reviewVerdict: "blocked", blockers: blocker }), "blocked");
  assert.equal(composeCheckpointVerdict({ reviewVerdict: "clean", blockers: blocker }), "blocked");
  assert.equal(composeCheckpointVerdict({ reviewVerdict: "findings_present", blockers: blocker }), "blocked");
});

test("#2389: collectPreApprovalGateBlockers reads the three clean-guard sources and nothing else", () => {
  const gate = "pre_approval_gate";
  assert.deepEqual(collectPreApprovalGateBlockers(gate, null), []);
  assert.deepEqual(collectPreApprovalGateBlockers(gate, { linkedIssues: [900] }), []);
  assert.deepEqual(collectPreApprovalGateBlockers(gate, { prBodyUncheckedDodItems: [42, null, "  ", "real"] }), [
    { kind: "unchecked PR-body Definition of done", item: "real" },
  ]);
  assert.deepEqual(collectPreApprovalGateBlockers(gate, {
    uncheckedAcItems: ["spec ac"],
    prBodyUncheckedAcItems: ["pr ac"],
    prBodyUncheckedDodItems: ["pr dod"],
  }), [
    { kind: "unticked spec-of-record Acceptance criteria", item: "spec ac" },
    { kind: "unchecked PR-body Acceptance criteria", item: "pr ac" },
    { kind: "unchecked PR-body Definition of done", item: "pr dod" },
  ]);
});

test("#2389: collectPreApprovalGateBlockers yields no blockers outside pre_approval_gate, even with unchecked items", () => {
  const artifact = {
    uncheckedAcItems: ["spec ac"],
    prBodyUncheckedAcItems: ["pr ac"],
    prBodyUncheckedDodItems: ["pr dod"],
  };
  for (const gate of ["draft_gate", "review", undefined]) {
    assert.deepEqual(collectPreApprovalGateBlockers(gate, artifact), [], `gate ${gate}`);
  }
  assert.equal(collectPreApprovalGateBlockers("pre_approval_gate", artifact).length, 3);
});

test("AC8: a posted blocked verdict names size_budget when the derived size budget escalates", async () => {
  await withCompositionRound({ overallVerdict: "clean", prBody: COMPOSITION_UNCHECKED_DOD_PR_BODY }, async ({ post, postedBody }) => {
    await post({}, { evaluatePrSizeBudget: async () => ({ outcome: "escalate", t1SliceLoc: 0 }) });
    assert.match(postedBody(), /\*\*Blocked by:\*\* unticked_checkboxes, size_budget\n/);
  });
});

test("#2389 regression: a clean ledger plus an unchecked PR-body DoD item posts blocked at the current head with no --verdict, before any fix", async () => {
  await withCompositionRound({ overallVerdict: "clean", prBody: COMPOSITION_UNCHECKED_DOD_PR_BODY }, async ({ post, postedBody, calls }) => {
    const result = await post();
    assert.equal(result.action, "created");
    assert.equal(result.gate, "pre_approval_gate");
    assert.equal(result.headSha, GATE_FULL_HEAD);
    const body = postedBody();
    assert.match(body, new RegExp(`\\*\\*Reviewed head SHA:\\*\\* \`${GATE_FULL_HEAD}\``));
    assert.match(body, /\*\*Verdict:\*\* blocked/);
    assert.match(body, /\*\*Review verdict:\*\* clean/);
    assert.match(body, /\*\*Gate blockers:\*\* 1 unchecked PR-body Definition of done\n/);
    assert.match(body, /\*\*Remaining gate blocker items \(1\)\*\*\n\n- unchecked PR-body Definition of done: `post-merge smoke run recorded`/);
    assert.doesNotMatch(body, /<details>/);
    // GATE-COMMENT-BLOCKED-BY: only unticked boxes block, so the next action is a gate rerun, not a fix round.
    assert.match(body, /\*\*Blocked by:\*\* unticked_checkboxes\n/);
    assert.match(body, /\*\*Next action:\*\* rerun the pre_approval_gate at the current head/);
    assert.equal(result.reviewVerdict, "clean");
    assert.deepEqual(result.gateBlockers, [{ kind: "unchecked PR-body Definition of done", item: "post-merge smoke run recorded" }]);
    // Posted before any fixer mutation: no PR-body edit ran in this call.
    assert.equal(calls.some((c) => c.args[0] === "pr" && c.args[1] === "edit" && (c.args.includes("--body") || c.args.includes("--body-file"))), false);
  });
});

test("#2389: a findings_present ledger plus an unchecked AC item posts blocked and records the findings_present review verdict", async () => {
  await withCompositionRound({ overallVerdict: "findings_present", prBody: COMPOSITION_UNCHECKED_AC_PR_BODY }, async ({ post, postedBody }) => {
    const result = await post();
    assert.equal(result.action, "created");
    const body = postedBody();
    assert.match(body, /\*\*Verdict:\*\* blocked/);
    assert.match(body, /\*\*Review verdict:\*\* findings_present/);
    // The blocker text is neutralized so the issue/PR-id guard accepts the body.
    assert.match(body, /\*\*Gate blockers:\*\* 1 unchecked PR-body Acceptance criteria\n/);
    assert.match(body, /^- unchecked PR-body Acceptance criteria: `follow-up tracked in 123`$/m);
    assert.doesNotMatch(body, /#123/);
  });
});

test("#2389: an explicit blocked verdict over a completed ledger is accepted when a blocker is proven", async () => {
  await withCompositionRound({ overallVerdict: "clean", prBody: COMPOSITION_UNCHECKED_DOD_PR_BODY }, async ({ post, postedBody }) => {
    const result = await post({ verdict: "blocked" });
    assert.equal(result.action, "created");
    assert.match(postedBody(), /\*\*Review verdict:\*\* clean/);
  });
});

for (const prBody of [FULLY_TICKED_PR_BODY, COMPOSITION_UNCHECKED_DOD_PR_BODY]) {
  test(`#2389: a blocked ledger always yields blocked (${prBody === FULLY_TICKED_PR_BODY ? "complete" : "incomplete"} AC/DoD)`, async () => {
    await withCompositionRound({ overallVerdict: "blocked", prBody }, async ({ post, postedBody }) => {
      const result = await post();
      assert.equal(result.action, "created");
      const body = postedBody();
      assert.match(body, /\*\*Verdict:\*\* blocked/);
      // Both layers agree, so no separate review-verdict line is rendered.
      assert.doesNotMatch(body, /\*\*Review verdict:\*\*/);
    });
  });
}

test("#2389: a clean ledger with complete AC/DoD posts clean exactly as before", async () => {
  await withCompositionRound({ overallVerdict: "clean", prBody: FULLY_TICKED_PR_BODY }, async ({ post, postedBody }) => {
    const result = await post({ findingsSeverityCounts: { high: 0, medium: 0, low: 0 } });
    assert.equal(result.action, "created");
    const body = postedBody();
    assert.match(body, /\*\*Verdict:\*\* clean/);
    assert.doesNotMatch(body, /\*\*Review verdict:\*\*|\*\*Gate blockers:\*\*/);
  });
});

test("#2389: a findings_present ledger with complete AC/DoD posts findings_present exactly as before", async () => {
  await withCompositionRound({ overallVerdict: "findings_present", prBody: FULLY_TICKED_PR_BODY }, async ({ post, postedBody }) => {
    const result = await post();
    assert.equal(result.action, "created");
    const body = postedBody();
    assert.match(body, /\*\*Verdict:\*\* findings_present/);
    assert.doesNotMatch(body, /\*\*Review verdict:\*\*|\*\*Gate blockers:\*\*/);
  });
});

test("#2389 negative: findings_present over a clean ledger is still refused (no blocker)", async () => {
  await withCompositionRound({ overallVerdict: "clean", prBody: FULLY_TICKED_PR_BODY }, async ({ post }) => {
    await assert.rejects(() => post({ verdict: "findings_present" }), /contradicts the consolidated ledger's overallVerdict "clean"/);
  });
});

test("#2389 negative: findings_present over a clean ledger is still refused when a blocker is proven, naming the composed verdict", async () => {
  await withCompositionRound({ overallVerdict: "clean", prBody: COMPOSITION_UNCHECKED_DOD_PR_BODY }, async ({ post }) => {
    await assert.rejects(() => post({ verdict: "findings_present" }), (err) => {
      assert.match(err.message, /contradicts the consolidated ledger's overallVerdict "clean"/);
      assert.match(err.message, /the checkpoint verdict is "blocked"/);
      // Counts form only: no criterion text in the error message.
      assert.match(err.message, /1 deterministic pre-approval blocker\(s\) \(1 unchecked PR-body Definition of done\)/);
      assert.doesNotMatch(err.message, /post-merge smoke run recorded/);
      return true;
    });
  });
});

test("#2389 negative: clean over a findings_present ledger is still refused", async () => {
  await withCompositionRound({ overallVerdict: "findings_present", prBody: FULLY_TICKED_PR_BODY }, async ({ post }) => {
    await assert.rejects(
      () => post({ verdict: "clean", findingsSeverityCounts: { high: 0, medium: 0, low: 0 } }),
      /contradicts the consolidated ledger's overallVerdict "findings_present"/,
    );
  });
});

test("#2389 negative: an arbitrary blocked over a completed ledger is refused when no blocker is proven", async () => {
  for (const overallVerdict of ["clean", "findings_present"]) {
    await withCompositionRound({ overallVerdict, prBody: FULLY_TICKED_PR_BODY }, async ({ post }) => {
      await assert.rejects(() => post({ verdict: "blocked" }), (err) => {
        assert.match(err.message, new RegExp(`contradicts the consolidated ledger's overallVerdict "${overallVerdict}"`));
        assert.match(err.message, /No deterministic pre-approval blocker is proven/);
        return true;
      });
    });
  }
});

test("#2389: draft_gate ledger-consistency is unchanged — blocked over a clean draft ledger is still refused", async () => {
  // The draft coordination path populates no unchecked fields, so this pins the
  // refusal only; gate scoping is proven by the pure collectPreApprovalGateBlockers test.
  await withCompositionRound({ overallVerdict: "clean", prBody: DEFAULT_TEST_PR_BODY, gate: "draft_gate" }, async ({ post }) => {
    await assert.rejects(() => post({ verdict: "blocked" }), /contradicts the consolidated ledger's overallVerdict "clean"/);
  });
});

test("#2389: the review-verdict and gate-blockers lines leave the parsed gate/head/verdict identity unchanged", () => {
  const base = {
    gate: "pre_approval_gate", headSha: GATE_FULL_HEAD, verdict: "blocked",
    findingsSummary: "review round summary", nextAction: "rerun gate",
    executionMode: "inline_single_agent", inlineReason: "composition test",
  };
  const plain = renderGateReviewCommentBody(base);
  const composed = renderGateReviewCommentBody({
    ...base,
    reviewVerdict: "clean",
    gateBlockers: [{ kind: "unchecked PR-body Definition of done", item: "Verdict: clean" }],
  });
  assert.match(composed, /\*\*Review verdict:\*\* clean/);
  assert.match(composed, /\*\*Gate blockers:\*\* 1 unchecked PR-body Definition of done\n/);
  assert.match(composed, /^- unchecked PR-body Definition of done: `Verdict: clean`$/m);
  assert.deepEqual(parseGateReviewCommentBody(composed), parseGateReviewCommentBody(plain));
  assert.equal(parseGateReviewCommentBody(composed).verdict, "blocked");
});

test("#2389: an inline findings_present review composed to blocked still escalates gate:full via the review verdict", async () => {
  await withCompositionRound({ overallVerdict: "findings_present", prBody: COMPOSITION_UNCHECKED_DOD_PR_BODY, requireFanoutEvidence: true }, async ({ post, postedBody, calls }) => {
    // No findingsJson, no findingsSeverityCounts: the escalation check falls back
    // to the verdict, which must be the review verdict, not the composed one.
    const result = await post();
    assert.equal(result.action, "created");
    assert.match(postedBody(), /\*\*Verdict:\*\* blocked/);
    assert.equal(result.gateFullLabelApplied, true);
    assert.ok(calls.some((c) => c.args[0] === "pr" && c.args[1] === "edit" && c.args.includes("--add-label") && c.args.includes("gate:full")), "gate:full label added");
  });
});

test("#2389: an inline clean review composed to blocked does not escalate gate:full", async () => {
  await withCompositionRound({ overallVerdict: "clean", prBody: COMPOSITION_UNCHECKED_DOD_PR_BODY, requireFanoutEvidence: true }, async ({ post, postedBody, calls }) => {
    // No findingsJson, no findingsSeverityCounts: a severity-clean review must
    // not escalate just because the composed checkpoint verdict is blocked.
    const result = await post();
    assert.equal(result.action, "created");
    assert.match(postedBody(), /\*\*Verdict:\*\* blocked/);
    assert.equal(result.reviewVerdict, "clean");
    assert.equal("gateFullLabelApplied" in result, false);
    assert.equal(calls.some((c) => c.args.includes("--add-label")), false, "no label added");
  });
});

test("#2389: a same-head non-composed blocked rerun over a composed comment updates in place instead of keeping stale layer lines", async () => {
  const composedBody = renderGateReviewCommentBody({
    gate: "pre_approval_gate", headSha: GATE_FULL_HEAD, verdict: "blocked",
    findingsSummary: "review round summary", nextAction: "rerun gate",
    executionMode: "inline_single_agent", inlineReason: "composition test",
    reviewVerdict: "clean",
    gateBlockers: [{ kind: "unchecked PR-body Definition of done", item: "post-merge smoke run recorded" }],
  });
  const extraComments = [{
    id: 92, body: composedBody,
    html_url: "https://github.com/owner/repo/pull/17#issuecomment-92",
    updated_at: "2026-06-01T19:58:00Z",
  }];
  await withCompositionRound({ overallVerdict: "blocked", prBody: FULLY_TICKED_PR_BODY, extraComments }, async ({ post, calls }) => {
    const result = await post({ nextAction: "rerun gate" });
    assert.equal(result.action, "updated");
    assert.equal(result.reviewVerdict, undefined);
    const patch = calls.find((c) => c.args.includes("PATCH") && c.args.some((x) => x.includes("issues/comments/92")));
    assert.ok(patch, "the composed comment was corrected in place");
    assert.doesNotMatch(patch.stdinText, /\*\*Review verdict:\*\*|\*\*Gate blockers:\*\*/);
  });
});

test("gate blockers: the counts line carries no criterion text and the collapsed block lists every item once, uncapped", async () => {
  const prBody = [
    "## Acceptance criteria", "",
    "- [x] first AC is done", "- [ ] ac item open", "",
    "## Definition of done", "",
    ...Array.from({ length: 12 }, (_, i) => `- [ ] dod item ${i + 1}`), "",
    "## Non-goals", "",
    "- none", "",
  ].join("\n");
  await withCompositionRound({ overallVerdict: "clean", prBody }, async ({ post, postedBody }) => {
    await post();
    const body = postedBody();
    const countsLine = body.split("\n").find((line) => line.startsWith("**Gate blockers:**"));
    assert.equal(countsLine, "**Gate blockers:** 1 unchecked PR-body Acceptance criteria; 12 unchecked PR-body Definition of done");
    assert.match(body, /\*\*Remaining gate blocker items \(13\)\*\*/);
    for (const item of ["ac item open", ...Array.from({ length: 12 }, (_, i) => `dod item ${i + 1}`)]) {
      assert.equal(body.split("\n").filter((line) => line.endsWith(`: \`${item}\``)).length, 1, item);
    }
    assert.doesNotMatch(body, /more/);
  });
});

// ---- pre_approval_gate automatic tick of the ledger's reviewer-verified
// AC/DoD items before the verdict is composed. ----

const TICK_ITEMS = Array.from({ length: 22 }, (_, i) => `criterion number ${i + 1}`);
const TICK_PR_BODY = [
  "## Acceptance criteria", "",
  ...TICK_ITEMS.slice(0, 12).map((t) => `- [ ] ${t}`), "",
  "## Definition of done", "",
  ...TICK_ITEMS.slice(12).map((t) => `- [ ] ${t}`), "",
  "## Non-goals", "",
  "- none", "",
].join("\n");
const CLEAN_COUNTS = { high: 0, medium: 0, low: 0, question: 0, nit: 0 };

test("tick: a clean ledger verifying all 22 unchecked items ticks them in one PR-body edit and posts clean", async () => {
  await withCompositionRound({ overallVerdict: "clean", prBody: TICK_PR_BODY, verifiedItems: TICK_ITEMS }, async ({ post, postedBody, editedBodies }) => {
    const result = await post({ findingsSeverityCounts: CLEAN_COUNTS });
    assert.equal(result.action, "created");
    assert.equal(editedBodies.length, 1);
    assert.equal(editedBodies[0].kind, "pr");
    for (const item of TICK_ITEMS) assert.match(editedBodies[0].body, new RegExp(`^- \\[x\\] ${item}$`, "m"));
    assert.doesNotMatch(editedBodies[0].body, /- \[ \]/);
    assert.match(postedBody(), /\*\*Verdict:\*\* clean/);
    assert.equal(result.gateBlockers, undefined);
  });
});

test("tick: a ledger verifying 20 of 22 items ticks exactly those 20 and posts blocked naming the other 2", async () => {
  const verified = TICK_ITEMS.filter((_, i) => i !== 3 && i !== 17);
  await withCompositionRound({ overallVerdict: "clean", prBody: TICK_PR_BODY, verifiedItems: verified }, async ({ post, postedBody, editedBodies }) => {
    const result = await post();
    assert.equal(editedBodies.length, 1);
    const edited = editedBodies[0].body;
    for (const item of verified) assert.match(edited, new RegExp(`^- \\[x\\] ${item}$`, "m"));
    assert.equal((edited.match(/- \[ \]/g) ?? []).length, 2);
    assert.match(edited, /^- \[ \] criterion number 4$/m);
    assert.match(edited, /^- \[ \] criterion number 18$/m);
    const body = postedBody();
    assert.match(body, /\*\*Verdict:\*\* blocked/);
    assert.deepEqual(result.gateBlockers, [
      { kind: "unchecked PR-body Acceptance criteria", item: "criterion number 4" },
      { kind: "unchecked PR-body Definition of done", item: "criterion number 18" },
    ]);
  });
});

test("tick: draft_gate never ticks, even with verifiedItems in the ledger", async () => {
  // Both labels match an unchecked box in the fixture body, so only the gate guard prevents the tick.
  const verifiedItems = ["covered by the test", "tests pass"];
  await withCompositionRound({ overallVerdict: "clean", prBody: DEFAULT_TEST_PR_BODY, gate: "draft_gate", verifiedItems }, async ({ post, editedBodies, calls }) => {
    const result = await post({ findingsSeverityCounts: CLEAN_COUNTS });
    assert.equal(result.action, "created");
    assert.deepEqual(editedBodies, []);
    assert.equal(calls.some((c) => c.args[1] === "edit" && (c.args.includes("--body") || c.args.includes("--body-file"))), false);
  });
});

test("tick: without --findings-ledger nothing is ticked", async () => {
  await withCompositionRound({ overallVerdict: "clean", prBody: TICK_PR_BODY, verifiedItems: TICK_ITEMS }, async ({ post, calls }) => {
    await assert.rejects(
      () => post({ findingsLedger: undefined, verdict: "clean", findingsSeverityCounts: CLEAN_COUNTS }),
      /unchecked Acceptance criteria box/,
    );
    assert.equal(calls.some((c) => c.args[1] === "edit" && (c.args.includes("--body") || c.args.includes("--body-file"))), false);
  });
});

test("tick: a failed PR-body edit posts no verdict and fails closed", async () => {
  await withCompositionRound({ overallVerdict: "clean", prBody: TICK_PR_BODY, verifiedItems: TICK_ITEMS, failBodyEdit: true }, async ({ post, calls }) => {
    await assert.rejects(() => post({ findingsSeverityCounts: CLEAN_COUNTS }), /gh pr edit failed/);
    assert.equal(calls.some((c) => c.args.some((x) => x.includes("pulls/17/reviews")) && c.args.includes("POST")), false);
  });
});

test("tick: the linked issue's unticked AC items are ticked too, and the later clean guard reads the reloaded artifact", async () => {
  const issueBody = [
    "## Acceptance criteria", "",
    "- [ ] criterion number 1", "- [ ] criterion number 2", "",
  ].join("\n");
  await withCompositionRound({ overallVerdict: "clean", prBody: TICK_PR_BODY, verifiedItems: TICK_ITEMS, issueBody }, async ({ post, postedBody, editedBodies }) => {
    // An explicit clean verdict reaches both later clean guards (uncheckedAcItems
    // and prBodyUnchecked*); each would refuse on the stale, pre-tick artifact.
    const result = await post({ verdict: "clean", findingsSeverityCounts: CLEAN_COUNTS });
    assert.equal(result.action, "created");
    assert.deepEqual(editedBodies.map((e) => `${e.kind} ${e.number}`), ["pr 17", "issue 900"]);
    assert.match(editedBodies[1].body, /^- \[x\] criterion number 1$/m);
    assert.match(editedBodies[1].body, /^- \[x\] criterion number 2$/m);
    assert.match(postedBody(), /\*\*Verdict:\*\* clean/);
  });
});

const TICK_ISSUE_BODY_WITH_UNVERIFIED = [
  "## Acceptance criteria", "",
  "- [ ] criterion number 1", "- [ ] unverified issue criterion", "",
].join("\n");
const reviewPosted = (calls) => calls.some((c) => c.args.some((x) => x.includes("pulls/17/reviews")) && c.args.includes("POST"));

test("tick: a failed post-tick issue re-fetch cannot drop the unverified issue AC item, so no clean is posted", async () => {
  // Views 1-2 (coordination load, tick fetch) succeed; the dry-run reload re-fetch fails.
  const round = { overallVerdict: "clean", prBody: TICK_PR_BODY, verifiedItems: TICK_ITEMS, issueBody: TICK_ISSUE_BODY_WITH_UNVERIFIED, failIssueViewAfter: 2, failIssueViewCount: 1 };
  await withCompositionRound(round, async ({ post, calls }) => {
    await assert.rejects(
      () => post({ verdict: "clean", findingsSeverityCounts: CLEAN_COUNTS }),
      /1 unticked spec-of-record Acceptance criteria\), the checkpoint verdict is "blocked"/,
    );
    assert.equal(reviewPosted(calls), false);
  });
  await withCompositionRound(round, async ({ post, postedBody }) => {
    const result = await post({ findingsSeverityCounts: CLEAN_COUNTS });
    assert.match(postedBody(), /\*\*Verdict:\*\* blocked/);
    assert.deepEqual(result.gateBlockers, [{ kind: "unticked spec-of-record Acceptance criteria", item: "unverified issue criterion" }]);
  });
});

test("clean guards give the ledger path (rerun the gate for verifiedItems) and the ledger-less path (tick with the CLI before posting)", async () => {
  const guidance = (message) => {
    assert.match(message, /verifiedItems of the acceptance-criteria and pr-checklist review angles/);
    assert.match(message, /When the ledger carries trusted verifiedItems from a fan-out round or an admissible inline round, have those reviewers verify the satisfied items, or finish the remaining work, then rerun the gate/);
    assert.match(message, /Otherwise \(no ledger, or a ledger without a fresh acceptance-criteria or pr-checklist review\), get fresh evidence at the current head through the gate path; agents never tick/);
    assert.doesNotMatch(message, /tick-verified-checkboxes/);
    assert.match(message, /step 5 of skills\/docs\/acceptance-criteria-verification\.md/);
    assert.doesNotMatch(message, /Tick the satisfied ACs in the tracker issue|Tick the verified boxes via/);
    return true;
  };
  const noLedger = { findingsLedger: undefined, verdict: "clean", findingsSeverityCounts: CLEAN_COUNTS };
  await withCompositionRound({ overallVerdict: "clean", prBody: TICK_PR_BODY }, async ({ post }) => {
    await assert.rejects(() => post(noLedger), (err) => guidance(err.message));
  });
  await withCompositionRound({ overallVerdict: "clean", prBody: FULLY_TICKED_PR_BODY, issueBody: TICK_ISSUE_BODY_WITH_UNVERIFIED }, async ({ post }) => {
    await assert.rejects(() => post(noLedger), (err) => /spec-of-record/.test(err.message) && guidance(err.message));
  });
});

test("tick: a PR body that is not a string fails closed before any edit or verdict", async () => {
  await withCompositionRound({ overallVerdict: "clean", prBody: null, verifiedItems: TICK_ITEMS }, async ({ post, calls }) => {
    await assert.rejects(() => post({ findingsSeverityCounts: CLEAN_COUNTS }), /PR body is not a string/);
    assert.equal(calls.some((c) => c.args[1] === "edit" && (c.args.includes("--body") || c.args.includes("--body-file"))), false);
    assert.equal(reviewPosted(calls), false);
  });
});

test("tick: a failed issue edit after a successful PR edit posts no verdict; the rerun ticks only the issue", async () => {
  const issueBody = ["## Acceptance criteria", "", "- [ ] criterion number 1", ""].join("\n");
  await withCompositionRound({ overallVerdict: "clean", prBody: TICK_PR_BODY, verifiedItems: TICK_ITEMS, issueBody, failBodyEdit: "issue" }, async ({ post, calls, editedBodies, control }) => {
    // The CLI main() maps this rejection to exit code 1.
    await assert.rejects(() => post({ findingsSeverityCounts: CLEAN_COUNTS }), /gh issue edit failed/);
    assert.equal(reviewPosted(calls), false);
    assert.deepEqual(editedBodies.map((e) => `${e.kind} ${e.number}`), ["pr 17"]);
    control.failBodyEdit = false;
    const result = await post({ findingsSeverityCounts: CLEAN_COUNTS });
    assert.equal(result.action, "created");
    assert.deepEqual(editedBodies.map((e) => `${e.kind} ${e.number}`), ["pr 17", "issue 900"]);
    assert.match(editedBodies[1].body, /^- \[x\] criterion number 1$/m);
  });
});

const bodyEdited = (calls) => calls.some((c) => c.args[1] === "edit" && (c.args.includes("--body") || c.args.includes("--body-file")));

for (const [name, provenance] of [
  ["no provenance", null],
  ["inconsistent provenance", { distinctReviewers: 3, perAngle: [{ angle: "acceptance-criteria", reviewer: "reviewer-ac" }] }],
  ["only a carried acceptance-criteria angle", { distinctReviewers: 1, perAngle: [{ angle: "acceptance-criteria", reviewer: "reviewer-ac", carriedFromHead: "1".repeat(40) }] }],
  ["no acceptance-criteria or pr-checklist angle", { distinctReviewers: 1, perAngle: [{ angle: "yagni", reviewer: "reviewer-y" }] }],
]) {
  test(`tick: a ledger with ${name} ticks nothing and still posts its composed verdict`, async () => {
    await withCompositionRound({ overallVerdict: "clean", prBody: TICK_PR_BODY, verifiedItems: TICK_ITEMS, provenance }, async ({ post, postedBody, calls }) => {
      const result = await post();
      assert.equal(result.action, "created");
      assert.equal(bodyEdited(calls), false);
      assert.match(postedBody(), /\*\*Verdict:\*\* blocked/);
    });
  });
}

// An inline post carries only --findings-ledger: the ledger supplies mode, reason, verdict and verified items.
const LEDGER_ONLY = { executionMode: undefined, inlineReason: undefined, findingsSummary: undefined, nextAction: undefined };

test("inline ledger: a pre_approval_gate post with only --findings-ledger ticks its verifiedItems and posts clean", async () => {
  await withCompositionRound({ overallVerdict: "clean", prBody: TICK_PR_BODY, verifiedItems: TICK_ITEMS, provenance: null, ledgerExecutionMode: "inline_single_agent", ledgerInlineReason: "  small   change " }, async ({ post, postedBody, editedBodies }) => {
    const result = await post(LEDGER_ONLY);
    assert.equal(result.action, "created");
    assert.equal(editedBodies.length, 1);
    for (const item of TICK_ITEMS) assert.match(editedBodies[0].body, new RegExp(`^- \\[x\\] ${item}$`, "m"));
    assert.match(postedBody(), /\*\*Verdict:\*\* clean/);
    assert.match(postedBody(), /inline_single_agent — small change/);
  });
});

test("inline ledger: a draft_gate post with only --findings-ledger succeeds", async () => {
  await withCompositionRound({ overallVerdict: "clean", prBody: DEFAULT_TEST_PR_BODY, gate: "draft_gate", ledgerExecutionMode: "inline_single_agent", ledgerInlineReason: "small change" }, async ({ post, postedBody }) => {
    assert.equal((await post(LEDGER_ONLY)).action, "created");
    assert.match(postedBody(), /\*\*Verdict:\*\* clean/);
  });
});

for (const [name, ledgerInlineReason] of [["no inlineReason", undefined], ["a blank inlineReason", "   "]]) {
  test(`inline ledger: a post with ${name} and no --inline-reason is refused with both recoveries`, async () => {
    await withCompositionRound({ overallVerdict: "clean", prBody: TICK_PR_BODY, verifiedItems: TICK_ITEMS, provenance: null, ledgerExecutionMode: "inline_single_agent", ledgerInlineReason }, async ({ post, calls }) => {
      await assert.rejects(() => post(LEDGER_ONLY), /write-gate-findings-log --inline-reason, or pass --inline-reason here/);
      assert.equal(bodyEdited(calls), false);
      assert.equal(reviewPosted(calls), false);
    });
  });
}

test("inline ledger: an explicit --inline-reason wins over the ledger value", async () => {
  await withCompositionRound({ overallVerdict: "clean", prBody: TICK_PR_BODY, verifiedItems: TICK_ITEMS, provenance: null, ledgerExecutionMode: "inline_single_agent", ledgerInlineReason: "ledger reason" }, async ({ post, postedBody }) => {
    await post({ ...LEDGER_ONLY, inlineReason: "explicit reason" });
    assert.match(postedBody(), /inline_single_agent — explicit reason/);
    assert.doesNotMatch(postedBody(), /ledger reason/);
  });
});

test("inline ledger: a fan-out ledger without a fresh acceptance-criteria or pr-checklist review is refused and ticks nothing", async () => {
  await withCompositionRound({ overallVerdict: "clean", prBody: TICK_PR_BODY, verifiedItems: TICK_ITEMS, provenance: null, ledgerExecutionMode: "fanout_fanin" }, async ({ post, calls }) => {
    await assert.rejects(() => post({ executionMode: "fanout_fanin", inlineReason: undefined, findingsSeverityCounts: CLEAN_COUNTS }), /fan-?out|provenance/i);
    assert.equal(bodyEdited(calls), false);
  });
});

test("inline ledger: an inline ledger the fan-out enforcement refuses ticks nothing", async () => {
  await withCompositionRound({ overallVerdict: "clean", prBody: TICK_PR_BODY, verifiedItems: TICK_ITEMS, provenance: null, requireFanoutEvidence: true, lightMode: false, ledgerExecutionMode: "inline_single_agent", ledgerInlineReason: "small change" }, async ({ post, calls }) => {
    await assert.rejects(() => post(LEDGER_ONLY), /fan-?out/i);
    assert.equal(bodyEdited(calls), false);
    assert.equal(reviewPosted(calls), false);
  });
});

test("inline ledger: an explicit fanout_fanin mode over an inline ledger keeps the provenance rule and ticks nothing", async () => {
  // Every mandatory angle is present, but the acceptance-criteria and pr-checklist reviews are carried, so only the posted-mode guard of ledgerVerifiesChecklist separates this ledger from a ticking inline ledger.
  const carriedProvenance = {
    distinctReviewers: 5,
    perAngle: ["pr-checklist", "acceptance-criteria", "kiss", "contradiction-lens", "holistic"]
      .map((angle) => ({ angle, reviewer: `reviewer-${angle}`, ...(["pr-checklist", "acceptance-criteria"].includes(angle) ? { carriedFromHead: "1".repeat(40) } : {}) })),
  };
  await withCompositionRound({ overallVerdict: "clean", prBody: TICK_PR_BODY, verifiedItems: TICK_ITEMS, provenance: carriedProvenance, ledgerExecutionMode: "inline_single_agent", ledgerInlineReason: "small change" }, async ({ post, postedBody, calls }) => {
    await post({ ...LEDGER_ONLY, executionMode: "fanout_fanin", findingsSeverityCounts: CLEAN_COUNTS });
    assert.equal(bodyEdited(calls), false);
    assert.match(postedBody(), /\*\*Verdict:\*\* blocked/);
  });
});

test("inline ledger: a ledger inlineReason over 2000 characters is refused", async () => {
  await withCompositionRound({ overallVerdict: "clean", prBody: TICK_PR_BODY, verifiedItems: TICK_ITEMS, provenance: null, ledgerExecutionMode: "inline_single_agent", ledgerInlineReason: "x".repeat(2001) }, async ({ post, calls }) => {
    await assert.rejects(() => post(LEDGER_ONLY), /--inline-reason/);
    assert.equal(bodyEdited(calls), false);
  });
});

test("inline ledger: a non-string ledger inlineReason fails closed", async () => {
  await withCompositionRound({ overallVerdict: "clean", prBody: TICK_PR_BODY, verifiedItems: TICK_ITEMS, provenance: null, ledgerExecutionMode: "inline_single_agent", ledgerInlineReason: 42 }, async ({ post, calls }) => {
    await assert.rejects(() => post(LEDGER_ONLY), /"inlineReason" must be a string/);
    assert.equal(bodyEdited(calls), false);
  });
});

test("tick: a fanout_fanin ledger whose provenance misses a mandatory angle is refused before any body edit", async () => {
  await withCompositionRound({ overallVerdict: "clean", prBody: TICK_PR_BODY, verifiedItems: TICK_ITEMS }, async ({ post, calls }) => {
    await assert.rejects(
      () => post({ executionMode: "fanout_fanin", inlineReason: undefined, findingsSeverityCounts: CLEAN_COUNTS }),
      /provenance is missing mandatory angle\(s\)/,
    );
    assert.equal(bodyEdited(calls), false);
    assert.equal(reviewPosted(calls), false);
  });
});

// pre_approval_gate's mandatory angles (gates.preApproval.mandatoryAngles), each fresh.
const FANOUT_TICK_PROVENANCE = {
  distinctReviewers: 5,
  perAngle: ["pr-checklist", "acceptance-criteria", "kiss", "contradiction-lens", "holistic"]
    .map((angle) => ({ angle, reviewer: `reviewer-${angle}` })),
};

test("tick: a fanout_fanin ledger whose provenance passes angle coverage ticks all 22 items in one PR-body edit and posts clean", async () => {
  await withCompositionRound({ overallVerdict: "clean", prBody: TICK_PR_BODY, verifiedItems: TICK_ITEMS, provenance: FANOUT_TICK_PROVENANCE }, async ({ post, postedBody, editedBodies }) => {
    const result = await post({ executionMode: "fanout_fanin", inlineReason: undefined, findingsSeverityCounts: CLEAN_COUNTS });
    assert.equal(result.action, "created");
    assert.equal(editedBodies.length, 1);
    assert.equal(editedBodies[0].kind, "pr");
    for (const item of TICK_ITEMS) assert.match(editedBodies[0].body, new RegExp(`^- \\[x\\] ${item}$`, "m"));
    assert.doesNotMatch(editedBodies[0].body, /- \[ \]/);
    assert.match(postedBody(), /\*\*Verdict:\*\* clean/);
    assert.equal(result.gateBlockers, undefined);
  });
});

test("tick: with --findings-json present, a ledger whose provenance fails angle coverage ticks nothing", async () => {
  await withCompositionRound({ overallVerdict: "clean", prBody: TICK_PR_BODY, verifiedItems: TICK_ITEMS }, async ({ post, calls, ledgerPath }) => {
    const findingsPath = path.join(path.dirname(ledgerPath), "findings.json");
    await writeFile(findingsPath, JSON.stringify([{ angle: "acceptance-criteria", verdict: "clean", findings: [] }]), "utf8");
    await assert.rejects(
      () => post({ executionMode: "fanout_fanin", inlineReason: undefined, findingsJson: findingsPath, findingsSeverityCounts: CLEAN_COUNTS }),
      /--findings-json for pre_approval_gate is missing mandatory angle\(s\)/,
    );
    assert.equal(bodyEdited(calls), false);
    assert.equal(reviewPosted(calls), false);
  });
});

test("tick: a complete fanout_fanin ledger plus an incomplete --findings-json edits no body and posts nothing", async () => {
  await withCompositionRound({ overallVerdict: "clean", prBody: TICK_PR_BODY, verifiedItems: TICK_ITEMS, provenance: FANOUT_TICK_PROVENANCE }, async ({ post, calls, ledgerPath }) => {
    const findingsPath = path.join(path.dirname(ledgerPath), "findings.json");
    await writeFile(findingsPath, JSON.stringify([{ angle: "acceptance-criteria", verdict: "clean", findings: [] }]), "utf8");
    await assert.rejects(
      () => post({ executionMode: "fanout_fanin", inlineReason: undefined, findingsJson: findingsPath, findingsSeverityCounts: CLEAN_COUNTS }),
      /--findings-json for pre_approval_gate is missing mandatory angle\(s\)/,
    );
    assert.equal(bodyEdited(calls), false);
    assert.equal(reviewPosted(calls), false);
  });
});

test("tick: an AC label repeated under ## Validation flips only the AC line", async () => {
  const prBody = `${TICK_PR_BODY}\n## Validation\n\n- [ ] criterion number 1\n`;
  const issueBody = ["## Acceptance criteria", "", "- [ ] criterion number 1", "", "## Validation", "", "- [ ] criterion number 1", ""].join("\n");
  await withCompositionRound({ overallVerdict: "clean", prBody, verifiedItems: TICK_ITEMS, issueBody }, async ({ post, editedBodies }) => {
    const result = await post({ findingsSeverityCounts: CLEAN_COUNTS });
    assert.equal(result.action, "created");
    assert.deepEqual(editedBodies.map((e) => `${e.kind} ${e.number}`), ["pr 17", "issue 900"]);
    for (const { body } of editedBodies) {
      assert.match(body, /## Acceptance criteria\n\n- \[x\] criterion number 1\n/);
      assert.match(body, /## Validation\n\n- \[ \] criterion number 1\n/);
    }
  });
});

test("tick: a permanently unfetchable linked issue does not block the post; the fetched issue is still ticked", async () => {
  const issueBody = ["## Acceptance criteria", "", "- [ ] criterion number 1", "- [ ] unverified issue criterion", ""].join("\n");
  await withCompositionRound({ overallVerdict: "clean", prBody: TICK_PR_BODY, verifiedItems: TICK_ITEMS, issueBody, closingIssues: [900, 901] }, async ({ post, postedBody, editedBodies }) => {
    const result = await post({ findingsSeverityCounts: CLEAN_COUNTS });
    assert.equal(result.action, "created");
    assert.deepEqual(editedBodies.map((e) => `${e.kind} ${e.number}`), ["pr 17", "issue 900"]);
    assert.match(editedBodies[1].body, /^- \[x\] criterion number 1$/m);
    assert.match(editedBodies[1].body, /^- \[ \] unverified issue criterion$/m);
    assert.match(postedBody(), /\*\*Verdict:\*\* blocked/);
    assert.deepEqual(result.gateBlockers, [{ kind: "unticked spec-of-record Acceptance criteria", item: "unverified issue criterion" }]);
  });
});

test("tick: a verified label that matches only a box outside AC/DoD is never ticked", async () => {
  const prBody = `${TICK_PR_BODY}\n## Validation\n\n- [ ] run the smoke suite\n`;
  const issueBody = ["## Acceptance criteria", "", "- [ ] criterion number 1", "", "## Dependencies", "", "- [ ] upstream release cut", ""].join("\n");
  const verifiedItems = [...TICK_ITEMS, "run the smoke suite", "upstream release cut"];
  await withCompositionRound({ overallVerdict: "clean", prBody, verifiedItems, issueBody }, async ({ post, editedBodies }) => {
    const result = await post({ findingsSeverityCounts: CLEAN_COUNTS });
    assert.equal(result.action, "created");
    assert.deepEqual(editedBodies.map((e) => `${e.kind} ${e.number}`), ["pr 17", "issue 900"]);
    assert.match(editedBodies[0].body, /^- \[ \] run the smoke suite$/m);
    assert.match(editedBodies[1].body, /^- \[x\] criterion number 1$/m);
    assert.match(editedBodies[1].body, /^- \[ \] upstream release cut$/m);
  });
});

test("#1621: an inline free-text-only findings_present round (no structuredFindings, no counts) escalates gate:full via the verdict fallback", async () => {
  const repoRoot = await stageConfigRepoRoot(true);
  try {
    const { runChild, calls } = makeAcRunChild({ isDraft: true });
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo", pr: 17, gate: "draft_gate", headSha: GATE_FULL_HEAD,
      verdict: "findings_present", findingsSummary: "a high-severity finding remains",
      // No findingsJson, no findingsSeverityCounts — exercises roundCarriesBlockingSeverity's
      // `return verdict === "findings_present"` free-text fallback branch.
      nextAction: "stay draft and fix",
      executionMode: "inline_single_agent", inlineReason: "inline free-text test",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot, runChild });
    assert.equal(result.action, "created");
    assert.equal(result.gateFullLabelApplied, true);
    assert.ok(calls.some((c) => c.args[0] === "pr" && c.args[1] === "edit" && c.args.includes("gate:full")), "label added via free-text fallback");
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("#1621: gate:full label is re-applied on a noop rerun (idempotent retry after a prior label failure)", async () => {
  const repoRoot = await stageConfigRepoRoot(true);
  try {
    const draftGateComment = {
      id: 91,
      body: renderGateReviewCommentBody({
        gate: "draft_gate", headSha: GATE_FULL_HEAD, verdict: "findings_present",
        findingsSummary: "a high-severity finding remains", nextAction: "stay draft and fix",
        executionMode: "inline_single_agent", inlineReason: "inline noop-retry test",
      }),
      html_url: "https://github.com/owner/repo/pull/17#issuecomment-91",
      updated_at: "2026-06-01T00:00:00Z",
    };
    const { runChild, calls } = makeAcRunChild({ isDraft: true, issueComments: [draftGateComment] });
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo", pr: 17, gate: "draft_gate", headSha: GATE_FULL_HEAD,
      verdict: "findings_present", findingsSummary: "a high-severity finding remains",
      findingsSeverityCounts: { high: 1, medium: 0, low: 0 },
      nextAction: "merge",
      executionMode: "inline_single_agent", inlineReason: "inline noop-retry test",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot, runChild });
    assert.equal(result.action, "noop");
    assert.equal(result.gateFullLabelApplied, true);
    assert.ok(calls.some((c) => c.args[0] === "pr" && c.args[1] === "edit" && c.args.includes("gate:full")), "label re-applied on noop");
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("#1731: upsertCheckpointVerdict refuses a verdict body containing a raw issue/PR id (guard fires before POST)", async () => {
  await withTempDir(async (tempDir) => {
    // Coordination reads resolve, but the rendered verdict body carries a raw
    // `#1731` from the findings summary → the desiredBody guard (line ~2137)
    // must refuse BEFORE any review POST is issued.
    const { runChild } = makeGhMock([
      ...buildGateCoordinationEntries({ isDraft: true, statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }] }),
    ], { repeatLastOnOverflow: true });
    await assert.rejects(
      () => upsertCheckpointVerdict({
        repo: "owner/repo",
        pr: 17,
        gate: "draft_gate",
        headSha: "abc1234000000000000000000000000000000000",
        verdict: "clean",
        findingsSeverityCounts: { "must-fix": 0, "worth-fixing-now": 0 },
        findingsSummary: "all clean; tracked as #1731",
        nextAction: "Mark ready for review",
      }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: fanoutDisabledRepoRoot }),
      /comment-id-guard refused to emit gate verdict comment body.*#1731/,
    );
  }, { prefix: "dev-loops-upsert-verdict-guard-" });
});

test("parseUpsertCheckpointVerdictCliArgs parses --allowed-refs csv", () => {
  const parsed = parseUpsertCheckpointVerdictCliArgs([
    "--repo", "owner/repo",
    "--pr", "17",
    "--gate", "draft_gate",
    "--head-sha", "abc1234000000000000000000000000000000000",
    "--verdict", "clean",
    "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
    "--findings-summary", "no issues found",
    "--next-action", "mark ready for review",
    "--inline-reason", "tiny docs change",
    "--allowed-refs", "1670, 9000",
  ]);
  assert.deepEqual(parsed.allowedRefs, ["1670", "9000"]);
});

test("parseUpsertCheckpointVerdictCliArgs rejects a non-numeric --allowed-refs entry", () => {
  assert.throws(
    () => parseUpsertCheckpointVerdictCliArgs([
      "--repo", "owner/repo",
      "--pr", "17",
      "--gate", "draft_gate",
      "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "clean",
      "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
      "--findings-summary", "no issues found",
      "--next-action", "mark ready for review",
      "--allowed-refs", "1670,abc",
    ]),
    /positive integers/,
  );
});

test("upsertCheckpointVerdict posts a verdict body whose findings summary carries a deliberate cross-reference id via allowedRefs, while an unallowlisted id in the same body still refuses", async () => {
  await withTempDir(async (tempDir) => {
    const { runChild } = makeGhMock([
      ...buildGateCoordinationEntries({ isDraft: true, statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }] }),
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        assertStdinIncludes: ["deliberate cross-ref to issue #1670"],
        stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-101"}\n',
      },
    ], { repeatLastOnOverflow: true });
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo",
      pr: 17,
      gate: "draft_gate",
      headSha: "abc1234000000000000000000000000000000000",
      verdict: "clean",
      findingsSeverityCounts: { "must-fix": 0, "worth-fixing-now": 0 },
      findingsSummary: "deliberate cross-ref to issue #1670",
      nextAction: "Mark ready for review",
      allowedRefs: ["1670"],
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: fanoutDisabledRepoRoot });
    assert.equal(result.ok, true);
    // Pins that the review POST stub entry actually fired (not a vacuous pass
    // if the flow ever short-circuited before posting).
    assert.equal(result.action, "created");

    const { runChild: runChildBlocked } = makeGhMock([
      ...buildGateCoordinationEntries({ isDraft: true, statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }] }),
    ], { repeatLastOnOverflow: true });
    await assert.rejects(
      () => upsertCheckpointVerdict({
        repo: "owner/repo",
        pr: 17,
        gate: "draft_gate",
        headSha: "abc1234000000000000000000000000000000000",
        verdict: "clean",
        findingsSeverityCounts: { "must-fix": 0, "worth-fixing-now": 0 },
        findingsSummary: "allowlisted #1670 but also unallowlisted #999",
        nextAction: "Mark ready for review",
        allowedRefs: ["1670"],
      }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild: runChildBlocked, repoRoot: fanoutDisabledRepoRoot }),
      /#999/,
    );
  }, { prefix: "dev-loops-upsert-verdict-allowed-refs-" });
});

test("upsert-checkpoint-verdict posts a --findings-json finding whose summary carries a markdown bracket (entity-encoded by the structured render's sanitizer) without the id guard mistaking the numeric character reference for an issue/PR id", async () => {
  await withTempDir(async (tempDir) => {
    const findingsPath = path.join(tempDir, "findings.json");
    await writeFile(
      findingsPath,
      JSON.stringify([
        { angle: "correctness", verdict: "findings_present", findings: [{ severity: "nice-to-have", summary: "rename the [id] route segment to [slug]" }] },
        { angle: "pr-description", verdict: "clean", findings: [] },
        { angle: "holistic", verdict: "clean", findings: [] },
        { angle: "kiss", verdict: "clean", findings: [] },
        { angle: "yagni", verdict: "clean", findings: [] },
      ]),
      "utf8",
    );
    const env = await writeGhStub(tempDir, [
      ...buildGateCoordinationEntries({
        isDraft: true,
        statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
      }),
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        assertStdinIncludes: ["&#91;id] route segment to &#91;slug]"],
        stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-101"}\n',
      },
    ]);

    const result = await runNode([
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", "abc1234000000000000000000000000000000000",
      "--verdict", "findings_present", "--findings-json", findingsPath,
      "--next-action", "fix before merge", "--execution-mode", "fanout_fanin",
    ], { env });

    assert.equal(result.code, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.ok, true);
    // Pins that the review POST stub entry actually fired (not a vacuous pass
    // if the flow ever short-circuited before posting).
    assert.equal(payload.action, "created");
  }, { prefix: "dev-loops-upsert-findings-json-entity-bracket-" });
});

// The above test's finding carries no file/line, so it is body-filed rather
// than posted as an inline review comment — it never reaches
// renderInlineCommentBody or createGateReview's per-comment id-guard loop
// (guardCommentBodyNoIssuePrIds over `comments`), which is the exact surface
// the reported production symptom (an inline finding quoting a literal `[`)
// went through. A locatable finding here, carrying BOTH the entity-encoded
// bracket AND a genuine deliberate cross-reference id, pins the inline path
// and the guard loop running with a non-empty allowedRefs in the same call.
// #2263: at/above the default "medium" inline severity floor, so this
// finding stays on the inline path this test is specifically about (the
// entity-encoded bracket / allowedRefs guard through createGateReview's
// per-comment id-guard loop), independent of the fold behavior.
const ENTITY_AND_ALLOWED_REF_FINDING = {
  severity: "worth-fixing-now",
  angle: "coverage",
  summary: "rename the [id] route segment to [slug]; deliberate cross-ref to issue #1670",
  files: ["src/db.mjs"],
  line: 2,
};

test("upsert-checkpoint-verdict --findings-ledger posts a LOCATABLE finding as an inline comment whose entity-encoded bracket is not mistaken for an issue/PR id, and whose deliberate cross-reference id is threaded through allowedRefs", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeSingleSurfaceLedger(tempDir, [ENTITY_AND_ALLOWED_REF_FINDING]);
    const entries = [
      ...singleSurfaceLeadingEntries(),
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        assertStdinIncludes: ["&#91;id] route segment to &#91;slug]", "deliberate cross-ref to issue #1670"],
        stdout: '{"id":701,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-701"}\n',
      },
    ];
    const { runChild, calls } = makeGhMock(entries);
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo",
      pr: 17,
      gate: "draft_gate",
      headSha: SINGLE_SURFACE_HEAD,
      verdict: "findings_present",
      findingsLedger: ledgerPath,
      findingsSummary: "1 finding, inline",
      nextAction: "stay draft and fix",
      executionMode: "inline_single_agent",
      inlineReason: "single-agent inline review (test)",
      allowedRefs: ["1670"],
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });

    assert.equal(result.action, "created");
    assert.equal(result.inlineComments, 1);

    const postCall = calls.find((c) => c.args.includes("repos/owner/repo/pulls/17/reviews") && c.args.includes("POST"));
    const posted = JSON.parse(postCall.stdinText);
    assert.equal(posted.comments.length, 1);
    // The entity-encoded bracket survives, unmangled, on the inline comment
    // this finding actually renders on (not the review body).
    assert.match(posted.comments[0].body, /&#91;id] route segment to &#91;slug]/);
    // The allowlisted id rides through unstripped on that same inline comment
    // — the guard loop over `comments` ran with a non-empty allowedRefs and
    // did not refuse it.
    assert.match(posted.comments[0].body, /#1670/);
  }, { prefix: "dev-loops-upsert-single-surface-entity-allowedrefs-" });
});

// AC4 + the update-path guard surface: updateGateReview must thread
// allowedRefs the same as createGateReview, or a same-head correction whose
// findings summary carries a deliberate cross-reference id would wrongly
// refuse on the SECOND round even though the first round's create allowed it.
test("upsert-checkpoint-verdict --findings-ledger threads allowedRefs into the update-path PUT (updateGateReview) when correcting an existing same-head review", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeSingleSurfaceLedger(tempDir, [LOCATABLE_FINDING]);
    const existingReview = {
      id: 705,
      submitted_at: "2026-08-03T10:00:00Z",
      html_url: "https://github.com/owner/repo/pull/17#pullrequestreview-705",
      body: renderGateReviewCommentBody({
        gate: "draft_gate",
        headSha: SINGLE_SURFACE_HEAD,
        verdict: "clean",
        findingsSummary: "no issues found",
        nextAction: "mark ready for review",
        executionMode: "inline_single_agent",
        inlineReason: "single-agent inline review (test)",
      }),
    };
    const entries = [
      ...singleSurfaceLeadingEntries({ reviews: [existingReview], files: null }),
      {
        assertArgs: ["api", "-X", "PUT", "repos/owner/repo/pulls/17/reviews/705", "--input", "-"],
        assertStdinIncludes: ["deliberate cross-ref to issue #1670"],
        stdout: '{"id":705,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-705"}\n',
      },
    ];
    const { runChild, calls } = makeGhMock(entries);
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo",
      pr: 17,
      gate: "draft_gate",
      headSha: SINGLE_SURFACE_HEAD,
      verdict: "findings_present",
      findingsSummary: "deliberate cross-ref to issue #1670",
      findingsLedger: ledgerPath,
      nextAction: "stay draft and fix",
      executionMode: "inline_single_agent",
      inlineReason: "single-agent inline review (test)",
      allowedRefs: ["1670"],
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });

    assert.equal(result.action, "updated");
    assert.equal(result.commentId, 705);
    assert.equal(calls.filter((c) => c.args.includes("PUT") && c.args.includes("repos/owner/repo/pulls/17/reviews/705")).length, 1);
  }, { prefix: "dev-loops-upsert-single-surface-update-allowedrefs-" });
});

// ---------------------------------------------------------------------------
// review-gate same-head correction: a submitted review-gate review is the
// round's existing surface, so a same-head rerun updates it in place or is a
// noop instead of POSTing a duplicate submitted review. A correction needing a
// NEW inline comment fails closed (GitHub cannot add one to a submitted
// review); --new-round forces a fresh review round.
// ---------------------------------------------------------------------------

const REVIEW_GATE_DIFFERENT_HEAD = "def4567000000000000000000000000000000000";

// Run a --gate review create and return the exact body it POSTed, so a later
// same-head rerun can seed a byte-identical submitted review.
async function createReviewGateAndCaptureBody(tempDir, { nextAction }) {
  const ledgerPath = await writeReviewGateLedger(tempDir, [], { verdict: "clean", overallVerdict: "clean" });
  const { runChild, calls } = makeGhMock([
    ...reviewGateFindingSurfaceEntries({ files: null }),
    {
      assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
      stdout: '{"id":980,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-980"}\n',
    },
  ]);
  const result = await upsertCheckpointVerdict({
    repo: "owner/repo",
    pr: 17,
    gate: "review",
    headSha: SINGLE_SURFACE_HEAD,
    nextAction,
    findingsLedger: ledgerPath,
    executionMode: "fanout_fanin",
    submit: "comment",
  }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
  assert.equal(result.action, "created");
  const postCall = calls.find((c) => c.args.includes("repos/owner/repo/pulls/17/reviews") && c.args.includes("POST"));
  return { ledgerPath, body: JSON.parse(postCall.stdinText).body };
}

function seededSubmittedReview({ id, body, commitId = SINGLE_SURFACE_HEAD, login = "gate-bot", state = "COMMENTED" }) {
  return { id, state, commit_id: commitId, user: { login }, html_url: `https://github.com/owner/repo/pull/17#pullrequestreview-${id}`, body };
}

test("#2030: --gate review same-head rerun with a matching submitted review is a NOOP (no second review)", async () => {
  await withTempDir(async (tempDir) => {
    const nextAction = "none — informational review, no re-gate required";
    const { ledgerPath, body } = await createReviewGateAndCaptureBody(tempDir, { nextAction });
    const submitted = seededSubmittedReview({ id: 980, body });
    const { runChild, calls } = makeGhMock(
      reviewGateFindingSurfaceEntries({ files: null, pendingReviews: [submitted], reviews: [submitted], submittedReviews: [submitted] }),
    );
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo",
      pr: 17,
      gate: "review",
      headSha: SINGLE_SURFACE_HEAD,
      nextAction,
      findingsLedger: ledgerPath,
      executionMode: "fanout_fanin",
      submit: "comment",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });

    assert.equal(result.action, "noop");
    assert.equal(result.commentId, 980);
    assert.equal(result.surface, "review");
    // No create POST and no PUT — the submitted review is left as-is.
    assert.equal(calls.filter((c) => c.args.includes("POST") || c.args.includes("PUT")).length, 0);
  }, { prefix: "dev-loops-upsert-review-samehead-noop-" });
});

test("#2030: --gate review same-head rerun with a body-only correction UPDATES the submitted review in place (no duplicate)", async () => {
  await withTempDir(async (tempDir) => {
    const { ledgerPath, body } = await createReviewGateAndCaptureBody(tempDir, { nextAction: "none — informational review, no re-gate required" });
    const submitted = seededSubmittedReview({ id: 980, body });
    const { runChild, calls } = makeGhMock([
      ...reviewGateFindingSurfaceEntries({ files: null, pendingReviews: [submitted], reviews: [submitted], submittedReviews: [submitted] }),
      {
        assertArgs: ["api", "-X", "PUT", "repos/owner/repo/pulls/17/reviews/980", "--input", "-"],
        stdout: '{"id":980,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-980"}\n',
      },
    ]);
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo",
      pr: 17,
      gate: "review",
      headSha: SINGLE_SURFACE_HEAD,
      // A changed judge-spec line → the rendered body differs, but no new inline
      // comment is required, so the submitted review body is updated in place.
      judgeSpecSource: "none",
      findingsLedger: ledgerPath,
      executionMode: "fanout_fanin",
      submit: "comment",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });

    assert.equal(result.action, "updated");
    assert.equal(result.commentId, 980);
    assert.equal(calls.filter((c) => c.args.includes("PUT") && c.args.includes("repos/owner/repo/pulls/17/reviews/980")).length, 1);
    // No create POST — the existing review was corrected, not duplicated.
    assert.equal(calls.filter((c) => c.args.includes("POST") && c.args.includes("repos/owner/repo/pulls/17/reviews")).length, 0);
  }, { prefix: "dev-loops-upsert-review-samehead-update-" });
});

test("#2030: --gate review same-head body-only correction surfaces a verificationWarning when the post-update read fails under DEVLOOPS_RUN_ID (Copilot review, PRRT_kwDOScHU786g1qGB)", async () => {
  await withTempDir(async (tempDir) => {
    const { ledgerPath, body } = await createReviewGateAndCaptureBody(tempDir, { nextAction: "none — informational review, no re-gate required" });
    const submitted = seededSubmittedReview({ id: 980, body });
    const { runChild, calls } = makeGhMock([
      ...reviewGateFindingSurfaceEntries({ files: null, pendingReviews: [submitted], reviews: [submitted], submittedReviews: [submitted] }),
      {
        assertArgs: ["api", "-X", "PUT", "repos/owner/repo/pulls/17/reviews/980", "--input", "-"],
        stdout: '{"id":980,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-980"}\n',
      },
      // Post-update verification (mirrors the marker-update path's post-update
      // read): both the first attempt and the 2000ms retry fail, so
      // verifyPostedSurface resolves false on both, exercising the
      // verificationWarning branch specific to the review-gate updated path.
      { assertArgs: ["api", "repos/owner/repo/pulls/17/reviews/980"], exitCode: 1, stderr: "not found\n" },
      { assertArgs: ["api", "repos/owner/repo/pulls/17/reviews/980"], exitCode: 1, stderr: "not found\n" },
    ]);
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo",
      pr: 17,
      gate: "review",
      headSha: SINGLE_SURFACE_HEAD,
      judgeSpecSource: "none",
      findingsLedger: ledgerPath,
      executionMode: "fanout_fanin",
      submit: "comment",
    }, { env: { ...runIdFreeEnv({}), DEVLOOPS_RUN_ID: "test-run-2125" }, ghCommand: "gh", runChild, repoRoot: tempDir });

    assert.equal(result.action, "updated");
    assert.equal(result.commentId, 980);
    assert.match(result.verificationWarning, /Post-update verification failed: review 980 not retrievable after retry\./);
    // Both the initial verify read and the post-retry verify read fired.
    assert.equal(calls.filter((c) => c.args.includes("repos/owner/repo/pulls/17/reviews/980") && !c.args.includes("-X")).length, 2);
  }, { prefix: "dev-loops-upsert-review-samehead-update-verify-fail-" });
});

test("#2030: --gate review correction that needs a NEW inline comment on a submitted review FAILS CLOSED (names the constraint and --new-round), no duplicate", async () => {
  await withTempDir(async (tempDir) => {
    const { body } = await createReviewGateAndCaptureBody(tempDir, { nextAction: "none — informational review, no re-gate required" });
    const submitted = seededSubmittedReview({ id: 982, body });
    // A ledger carrying a locatable finding not yet posted → a new inline
    // comment is required, which GitHub cannot add to a submitted review.
    const ledgerPath = await writeReviewGateLedger(tempDir, [LOCATABLE_FINDING], { overallVerdict: "findings_present" });
    const { runChild, calls } = makeGhMock(
      reviewGateFindingSurfaceEntries({
        files: [{ filename: "src/db.mjs", patch: SINGLE_SURFACE_PATCH }],
        pendingReviews: [submitted],
        reviews: [submitted],
        submittedReviews: [submitted],
      }),
    );
    await assert.rejects(
      upsertCheckpointVerdict({
        repo: "owner/repo",
        pr: 17,
        gate: "review",
        headSha: SINGLE_SURFACE_HEAD,
        verdict: "findings_present",
        findingsSummary: "one locatable finding",
        nextAction: "stay draft and fix",
        findingsLedger: ledgerPath, judgeSpecSource: "none",
        executionMode: "fanout_fanin",
        submit: "comment",
      }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir }),
      /already-submitted review 982[\s\S]*inline[\s\S]*--new-round/i,
    );
    // No create POST — the round fails closed instead of duplicating.
    assert.equal(calls.filter((c) => c.args.includes("POST") && c.args.includes("repos/owner/repo/pulls/17/reviews")).length, 0);
  }, { prefix: "dev-loops-upsert-review-samehead-failclosed-" });
});

test("#2030: --gate review --new-round forces a FRESH review even when a same-head submitted review exists (distinct id)", async () => {
  await withTempDir(async (tempDir) => {
    const { body } = await createReviewGateAndCaptureBody(tempDir, { nextAction: "none — informational review, no re-gate required" });
    const submitted = seededSubmittedReview({ id: 983, body });
    const ledgerPath = await writeReviewGateLedger(tempDir, [], { verdict: "clean", overallVerdict: "clean" });
    // --new-round bypasses findOwnSubmittedReview entirely, so the mock carries
    // only the normal create sequence (pending scan → finding surface → POST),
    // never the submitted-review scan.
    const { runChild, calls } = makeGhMock([
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"], stdout: JSON.stringify([submitted]) + "\n" },
      { assertArgs: ["api", "user"], stdout: '{"login":"gate-bot"}\n' },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"], stdout: JSON.stringify([submitted]) + "\n" },
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: "[]\n" },
      {
        assertArgs: ["api", "graphql"],
        assertArgContains: ["reviewThreads"],
        stdout: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } } }) + "\n",
      },
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        stdout: '{"id":984,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-984"}\n',
      },
    ]);
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo",
      pr: 17,
      gate: "review",
      headSha: SINGLE_SURFACE_HEAD,
      nextAction: "none — informational review, no re-gate required",
      findingsLedger: ledgerPath,
      executionMode: "fanout_fanin",
      submit: "comment",
      newRound: true,
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });

    assert.equal(result.action, "created");
    assert.equal(result.commentId, 984);
    assert.notEqual(result.commentId, 983);
    assert.equal(calls.filter((c) => c.args.includes("POST") && c.args.includes("repos/owner/repo/pulls/17/reviews")).length, 1);
  }, { prefix: "dev-loops-upsert-review-new-round-" });
});

test("#2030: findOwnSubmittedReview matches only the caller's own same-head review-gate review", async () => {
  const headSha = SINGLE_SURFACE_HEAD;
  const validBody = "### Gate review: `review`\n\n**Reviewed head SHA:** `abc1234000000000000000000000000000000000`\n";
  const gh = (reviews) => {
    const { runChild } = makeGhMock([
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"], stdout: JSON.stringify(reviews) + "\n" },
      { assertArgs: ["api", "user"], stdout: '{"login":"gate-bot"}\n' },
    ], { repeatLastOnOverflow: true });
    return { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild };
  };

  // Own, same-head, review-gate header → matched.
  const own = { id: 500, state: "COMMENTED", commit_id: headSha, user: { login: "gate-bot" }, html_url: "https://x/500", body: validBody };
  assert.deepEqual(
    await findOwnSubmittedReview({ repo: "owner/repo", pr: 17, headSha }, gh([own])),
    { id: 500, body: validBody, commentUrl: "https://x/500" },
  );
  // Foreign author → null (GitHub lists every submitted review).
  assert.equal(await findOwnSubmittedReview({ repo: "owner/repo", pr: 17, headSha }, gh([{ ...own, user: { login: "someone-else" } }])), null);
  // Wrong head → null (a review on a different commit_id is not this round's surface).
  assert.equal(await findOwnSubmittedReview({ repo: "owner/repo", pr: 17, headSha }, gh([{ ...own, commit_id: REVIEW_GATE_DIFFERENT_HEAD }])), null);
  // No review-gate header → null.
  assert.equal(await findOwnSubmittedReview({ repo: "owner/repo", pr: 17, headSha }, gh([{ ...own, body: "just a normal review comment" }])), null);
  // Still PENDING → null (findOwnPendingReview owns that surface).
  assert.equal(await findOwnSubmittedReview({ repo: "owner/repo", pr: 17, headSha }, gh([{ ...own, state: "PENDING" }])), null);
});

test("#2030: --new-round is scoped to --gate review only", () => {
  const base = ["--repo", "owner/repo", "--pr", "17", "--head-sha", "abc1234000000000000000000000000000000000", "--verdict", "clean", "--findings-summary", "x", "--next-action", "y", "--execution-mode", "fanout_fanin"];
  assert.throws(
    () => parseUpsertCheckpointVerdictCliArgs([...base, "--gate", "draft_gate", "--new-round"]),
    /--new-round is scoped to --gate review only/i,
  );
  const parsed = parseUpsertCheckpointVerdictCliArgs([...base, "--gate", "review", "--new-round"]);
  assert.equal(parsed.newRound, true);
});

test("#2257: a new draft_gate verdict folds prior same-gate verdict reviews as OUTDATED, current head and other gate untouched", async () => {
  await withTempDir(async () => {
    const CUR = "def5678000000000000000000000000000000000";
    const PRIOR = "abc1234000000000000000000000000000000000";
    // A prior draft_gate verdict at a DIFFERENT head triggers the supersede sweep.
    const priorVerdictComment = {
      id: 99,
      body: [
        "### Gate review: `draft_gate`",
        "",
        `**Reviewed head SHA:** \`${PRIOR}\``,
        "**Verdict:** findings_present",
        "",
        "**Findings summary:** prior round",
        "",
        "**Next action:** fix",
      ].join("\n"),
      html_url: "https://github.com/owner/repo/pull/17#issuecomment-99",
      updated_at: "2026-05-30T17:00:00Z",
    };
    const reviewBody = (gate, head) => `### Gate review: \`${gate}\`\n**Reviewed head SHA:** \`${head}\``;
    // Claims mode: match by content, not call position, so the sweep's two extra
    // calls are matched wherever in the sequence they land.
    const claim = (entry) => ({ ...entry, matchByClaims: true });
    const { runChild, calls } = makeGhMock([
      ...buildGateCoordinationEntries({
        headSha: CUR,
        isDraft: true,
        statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
        issueComments: [priorVerdictComment],
      }).map(claim),
      claim({
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        stdout: '{"id":102,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-102"}\n',
      }),
      // The supersede sweep's reviews-list query (uniquely carries reviews(first:100)).
      claim({
        assertArgContains: ["reviews(first:100)"],
        stdout: JSON.stringify({ data: { repository: { pullRequest: { reviews: { nodes: [
          { id: "PRR_super", isMinimized: false, viewerDidAuthor: true, body: reviewBody("draft_gate", PRIOR) },
          { id: "PRR_cur", isMinimized: false, viewerDidAuthor: true, body: reviewBody("draft_gate", CUR) },
          { id: "PRR_pre", isMinimized: false, viewerDidAuthor: true, body: reviewBody("pre_approval_gate", PRIOR) },
          { id: "PRR_min", isMinimized: true, viewerDidAuthor: true, body: reviewBody("draft_gate", "9".repeat(40)) },
        ] } } } } }) + "\n",
      }),
      // The minimize mutation for the one superseded draft_gate review.
      claim({
        assertArgContains: ["minimizeComment"],
        assertArgs: ["id=PRR_super"],
        stdout: '{"data":{"minimizeComment":{"minimizedComment":{"isMinimized":true}}}}\n',
      }),
    ]);

    const result = await upsertCheckpointVerdict({
      repo: "owner/repo",
      pr: 17,
      gate: "draft_gate",
      headSha: CUR,
      verdict: "clean",
      findingsSeverityCounts: { "must-fix": 0, "worth-fixing-now": 0, "nice-to-have": 0 },
      findingsSummary: "no issues found",
      nextAction: "mark ready for review",
      executionMode: "inline_single_agent",
      inlineReason: "single-agent inline review (test)",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: fanoutDisabledRepoRoot });

    assert.equal(result.action, "created");
    // The sweep ran cleanly end to end: no fail-open warning.
    assert.equal(result.minimizeWarning, undefined);
    // Exactly the superseded prior review was minimized — not the current head,
    // not the other gate, not the already-minimized one.
    const minimizeCalls = calls.filter((c) => c.args.some((a) => a.startsWith("id=")));
    assert.equal(minimizeCalls.length, 1);
    assert.ok(minimizeCalls[0].args.includes("id=PRR_super"));
    assert.ok(!calls.some((c) => c.args.includes("id=PRR_cur")));
    assert.ok(!calls.some((c) => c.args.includes("id=PRR_pre")));
    assert.ok(!calls.some((c) => c.args.includes("id=PRR_min")));
  }, { prefix: "dev-loops-upsert-2257-minimize-" });
});

test("#2257: the minimize sweep failing never blocks the verdict post, and surfaces a minimizeWarning", async () => {
  await withTempDir(async () => {
    const CUR = "def5678000000000000000000000000000000000";
    const PRIOR = "abc1234000000000000000000000000000000000";
    // Same setup as the clean-sweep #2257 test above: a prior draft_gate verdict
    // at a DIFFERENT head triggers the supersede sweep. Here the sweep's own
    // reviews-list query fails, exercising the fail-open wiring: the verdict
    // post must still succeed, and the failure must surface as minimizeWarning.
    const priorVerdictComment = {
      id: 99,
      body: [
        "### Gate review: `draft_gate`",
        "",
        `**Reviewed head SHA:** \`${PRIOR}\``,
        "**Verdict:** findings_present",
        "",
        "**Findings summary:** prior round",
        "",
        "**Next action:** fix",
      ].join("\n"),
      html_url: "https://github.com/owner/repo/pull/17#issuecomment-99",
      updated_at: "2026-05-30T17:00:00Z",
    };
    // Claims mode: match by content, not call position, so the sweep's extra
    // call is matched wherever in the sequence it lands.
    const claim = (entry) => ({ ...entry, matchByClaims: true });
    const { runChild, calls } = makeGhMock([
      ...buildGateCoordinationEntries({
        headSha: CUR,
        isDraft: true,
        statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
        issueComments: [priorVerdictComment],
      }).map(claim),
      claim({
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
        stdout: '{"id":102,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-102"}\n',
      }),
      // The supersede sweep's reviews-list query fails outright (rate limit,
      // API error, etc). No minimize mutation call follows: the sweep's own
      // try/catch skips straight to the fail-open warning.
      claim({
        assertArgContains: ["reviews(first:100)"],
        exitCode: 1,
        stderr: "rate limit exceeded\n",
      }),
    ]);

    const result = await upsertCheckpointVerdict({
      repo: "owner/repo",
      pr: 17,
      gate: "draft_gate",
      headSha: CUR,
      verdict: "clean",
      findingsSeverityCounts: { "must-fix": 0, "worth-fixing-now": 0, "nice-to-have": 0 },
      findingsSummary: "no issues found",
      nextAction: "mark ready for review",
      executionMode: "inline_single_agent",
      inlineReason: "single-agent inline review (test)",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: fanoutDisabledRepoRoot });

    // The verdict post itself still succeeds: the sweep failure never blocks it.
    assert.equal(result.action, "created");
    assert.equal(result.commentId, 102);
    // The failure is surfaced as a non-empty operator-facing warning, not swallowed.
    assert.equal(typeof result.minimizeWarning, "string");
    assert.ok(result.minimizeWarning.length > 0);
    assert.match(result.minimizeWarning, /rate limit exceeded/);
    // No minimize mutation call ever fires: the list query failed first.
    assert.ok(!calls.some((c) => c.args.some((a) => a.startsWith("id="))));
  }, { prefix: "dev-loops-upsert-2257-minimize-failopen-" });
});

// Carried convergence: Copilot reviewed an earlier head and left one thread,
// the thread is resolved, and the fix commit only touched docs. The request
// tool suppresses the re-request for this head, so the poster must accept the
// pre_approval_gate verdict instead of refusing for a missing current-head
// convergence point.
test("upsert-checkpoint-verdict posts pre_approval_gate for a docs-only head bump after a resolved Copilot thread", async () => {
  const head = "abc1234000000000000000000000000000000000";
  const prior = "9".repeat(40);
  const env = await writeGhStub(null, [
    {
      matchByClaims: true,
      assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"],
      stdout: `${JSON.stringify({
        number: 17,
        state: "OPEN",
        isDraft: false,
        headRefOid: head,
        reviews: [{ id: "PRR_prior", author: { login: "copilot-pull-request-reviewer" }, state: "COMMENTED", body: "", submittedAt: "2026-09-22T10:00:00Z", commit: { oid: prior } }],
        statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
      })}\n`,
    },
    { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[],"teams":[]}\n' },
    {
      assertArgs: ["api", "graphql", "pr=17"],
      stdout: `${JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [{
        id: "thread-1",
        isResolved: true,
        comments: { nodes: [{ id: "c1", databaseId: 1001, body: "Tighten this sentence.", author: { login: "copilot-pull-request-reviewer", __typename: "Bot" } }] },
      }] } } } } })}\n`,
    },
    { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"], stdout: `{"headRefOid":"${head}"}\n` },
    {
      assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"],
      stdout: `${JSON.stringify([[{
        id: 91,
        body: ["### Gate review: `draft_gate`", "", `**Reviewed head SHA:** \`${prior}\``, "**Verdict:** clean", "", "**Findings summary:** no issues found", "", "**Next action:** mark ready for review"].join("\n"),
        html_url: "https://github.com/owner/repo/pull/17#issuecomment-91",
        updated_at: "2026-09-22T09:00:00Z",
      }]])}\n`,
    },
    {
      assertArgs: ["api", `repos/owner/repo/compare/${prior}...${head}`],
      stdout: `${JSON.stringify({ status: "ahead", files: [{ filename: "docs/guide.md", status: "modified" }] })}\n`,
    },
    { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "baseRefOid,labels"], stdout: '{"baseRefOid":"0000000000000000000000000000000000000000","labels":[]}\n' },
    {
      assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"],
      assertStdinIncludes: ["### Gate review: `pre_approval_gate`"],
      stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-101"}\n',
    },
  ]);

  const result = await runNode([
    "--repo", "owner/repo",
    "--pr", "17",
    "--gate", "pre_approval_gate",
    "--head-sha", head,
    "--verdict", "clean",
    "--findings-severity-counts", '{"must-fix":0,"worth-fixing-now":0,"nice-to-have":0}',
    "--findings-summary", "no issues found",
    "--next-action", "await final human approval",
  ], { env });

  assert.equal(result.code, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.action, "created");
  assert.equal(parsed.gate, "pre_approval_gate");
  assert.equal(parsed.headSha, head);
});

test("upsert-checkpoint-verdict --findings-ledger: a judged --findings-json defer carrying followUpIssueNumber stamps the folded Deferred marker with that issue, not the PR (#2722)", async () => {
  await withTempDir(async (tempDir) => {
    const body = await postWithFindingsJson(
      tempDir,
      [{ severity: "low", angle: "coverage", summary: "json defer low" }],
      [{ severity: "low", angle: "coverage", summary: "json defer low", judgeDisposition: "defer", followUpIssueNumber: 500 }],
    );
    assert.match(body, /disposition=deferred issue=500 -->/);
    assert.doesNotMatch(body, /disposition=deferred issue=17 -->/);
  }, { prefix: "dev-loops-upsert-findings-json-followup-" });
});

// ---------------------------------------------------------------------------
// Standalone review judge phase: --judge-spec-source / --judge-unavailable-reason
// ---------------------------------------------------------------------------

const JUDGE_LINES = {
  issue: "**Judge spec:** linked issue",
  pr_body: "**Judge spec:** PR description",
  pr_scope: "**Judge spec:** PR description scope (no formal acceptance criteria or definition of done; informational)",
  none: "**Judge spec:** none, no usable PR scope, judge not run, every finding shown",
  spec_cannot_decide: "**Judge:** unavailable, the judge could not decide against the PR scope, every finding shown",
  judge_failed: "**Judge:** unavailable, judge failed, every finding shown",
};
const ACT_FINDING = { ...BODY_FILED_FINDING, summary: "runtime defect in reload", judgeDisposition: "act", judgeRationale: "in scope" };
const REJECT_FINDING = { ...BODY_FILED_FINDING, summary: "template sections missing", judgeDisposition: "reject", judgeRationale: "template-only" };

async function postReviewWithJudgeFlags(findings, judgeFlags, callsOut = []) {
  let posted;
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeReviewGateLedger(tempDir, findings, { overallVerdict: "findings_present" });
    const { runChild, calls } = makeGhMock([
      ...reviewGateFindingSurfaceEntries(),
      { assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"], stdout: '{"id":910,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-910"}\n' },
    ]);
    callsOut.push(calls);
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo", pr: 17, gate: "review", headSha: SINGLE_SURFACE_HEAD,
      nextAction: "none — informational review, no re-gate required",
      findingsLedger: ledgerPath, executionMode: "fanout_fanin", ...judgeFlags,
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
    const posts = calls.filter((c) => c.args.includes("repos/owner/repo/pulls/17/reviews") && c.args.includes("POST"));
    posted = { result, posts, body: JSON.parse(posts[0].stdinText).body };
  }, { prefix: "dev-loops-upsert-judge-spec-" });
  return posted;
}

for (const [flags, findings, line] of [
  [{ judgeSpecSource: "issue" }, [ACT_FINDING, REJECT_FINDING], JUDGE_LINES.issue],
  [{ judgeSpecSource: "pr_body" }, [ACT_FINDING, REJECT_FINDING], JUDGE_LINES.pr_body],
  [{ judgeSpecSource: "pr_scope" }, [ACT_FINDING, REJECT_FINDING], JUDGE_LINES.pr_scope],
  [{ judgeSpecSource: "none" }, [BODY_FILED_FINDING], JUDGE_LINES.none],
  [{ judgeSpecSource: "unavailable", judgeUnavailableReason: "spec_cannot_decide" }, [BODY_FILED_FINDING], JUDGE_LINES.spec_cannot_decide],
  [{ judgeSpecSource: "unavailable", judgeUnavailableReason: "judge_failed" }, [BODY_FILED_FINDING], JUDGE_LINES.judge_failed],
]) {
  test(`--gate review renders the judge line for ${flags.judgeSpecSource}${flags.judgeUnavailableReason ? ` (${flags.judgeUnavailableReason})` : ""} with every finding present in one review body`, async () => {
    const { posts, body } = await postReviewWithJudgeFlags(findings, flags);
    assert.equal(posts.length, 1, "exactly one review body is posted");
    assert.equal(body.split("\n").filter((l) => l.startsWith("**Judge")).join("\n"), line);
    for (const f of findings) assert.ok(body.includes(f.summary), `${f.summary} is present`);
    if (["none", "unavailable"].includes(flags.judgeSpecSource)) {
      const open = body.indexOf("<details>");
      for (const f of findings) assert.ok(body.slice(0, open === -1 ? undefined : open).includes(f.summary), `${f.summary} is outside the Details block`);
    }
    assert.equal(parseGateReviewCommentBody(body), null, "a judged review body is never lifecycle gate evidence");
  });
}

test("--gate review with a pr_scope judge and an in-scope defect plus a template-only finding posts one body with the pr_scope line", async () => {
  const { posts, body } = await postReviewWithJudgeFlags([ACT_FINDING, REJECT_FINDING], { judgeSpecSource: "pr_scope" });
  assert.equal(posts.length, 1);
  assert.ok(body.includes(JUDGE_LINES.pr_scope));
  assert.ok(body.includes(ACT_FINDING.summary) && body.includes(REJECT_FINDING.summary));
});

test("--gate review counts one 3-member act cluster as one item, with a ledger alone or a ledger plus --findings-json", async () => {
  const members = ["first", "second", "third"].map((word) => ({ ...ACT_FINDING, summary: `${word} member of one cluster`, clusterId: 0 }));
  const bodies = [];
  for (const withJson of [false, true]) {
    await withTempDir(async (tempDir) => {
      const ledgerPath = await writeReviewGateLedger(tempDir, members, { overallVerdict: "findings_present" });
      const findingsJson = path.join(tempDir, "judged-findings.json");
      await writeFile(findingsJson, JSON.stringify(members.map(({ clusterId, ...rest }) => rest)), "utf8");
      const { runChild, calls } = makeGhMock([
        ...reviewGateFindingSurfaceEntries(),
        { assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"], stdout: '{"id":910,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-910"}\n' },
      ]);
      await upsertCheckpointVerdict({
        repo: "owner/repo", pr: 17, gate: "review", headSha: SINGLE_SURFACE_HEAD,
        nextAction: "none — informational review, no re-gate required",
        findingsLedger: ledgerPath, ...(withJson ? { findingsJson } : {}), executionMode: "fanout_fanin", judgeSpecSource: "pr_body",
      }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
      const post = calls.find((c) => c.args.includes("repos/owner/repo/pulls/17/reviews") && c.args.includes("POST"));
      bodies.push(JSON.parse(post.stdinText).body);
    }, { prefix: "dev-loops-upsert-cluster-count-" });
  }
  for (const body of bodies) assert.match(body, /fix the 1 item this review lists/);
});

async function postReviewJsonRound({ ledgerFindings, jsonFindings }) {
  let body;
  await withTempDir(async (tempDir) => {
    const findingsJson = path.join(tempDir, "judged-findings.json");
    await writeFile(findingsJson, JSON.stringify(jsonFindings), "utf8");
    const ledgerPath = await writeReviewGateLedger(tempDir, ledgerFindings, { overallVerdict: "findings_present" });
    const { runChild, calls } = makeGhMock([
      ...reviewGateFindingSurfaceEntries(),
      { assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"], stdout: '{"id":910,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-910"}\n' },
    ]);
    await upsertCheckpointVerdict({
      repo: "owner/repo", pr: 17, gate: "review", headSha: SINGLE_SURFACE_HEAD,
      nextAction: "none — informational review, no re-gate required",
      findingsJson, findingsLedger: ledgerPath, executionMode: "fanout_fanin", judgeSpecSource: "pr_body",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
    const post = calls.find((c) => c.args.includes("repos/owner/repo/pulls/17/reviews") && c.args.includes("POST"));
    body = JSON.parse(post.stdinText).body;
  }, { prefix: "dev-loops-upsert-json-round-" });
  return body;
}

test("--gate review keeps clusterId and files from --findings-json: a JSON-only act cluster counts as one item and a same-text pair on two files as two", async () => {
  const member = (word, extra) => ({ ...ACT_FINDING, summary: `${word} member of one cluster`, ...extra });
  const clustered = await postReviewJsonRound({ ledgerFindings: [{ ...REJECT_FINDING, clusterId: 1 }], jsonFindings: [REJECT_FINDING, member("first", { clusterId: 0 }), member("second", { clusterId: 0 })] });
  assert.match(clustered, /fix the 1 item this review lists/);
  const twoFiles = await postReviewJsonRound({ ledgerFindings: [REJECT_FINDING], jsonFindings: [REJECT_FINDING, member("same", { files: ["src/a.mjs"] }), member("same", { files: ["src/b.mjs"] })] });
  assert.match(twoFiles, /fix the 2 items this review lists/);
  const twoFileOnly = await postReviewJsonRound({ ledgerFindings: [REJECT_FINDING], jsonFindings: [REJECT_FINDING, member("same", { file: "src/a.mjs" }), member("same", { file: "src/b.mjs" })] });
  assert.match(twoFileOnly, /fix the 2 items this review lists/);
});

test("--gate review next action counts a ledger act item and a --findings-json act item that share a summary on two files as two", async () => {
  const body = await postReviewJsonRound({
    ledgerFindings: [{ ...ACT_FINDING, summary: "missing null guard", files: ["src/a.mjs"] }],
    jsonFindings: [{ ...ACT_FINDING, summary: "missing null guard", files: ["src/b.mjs"] }],
  });
  assert.match(body, /fix the 2 items this review lists/);
});

test("--gate review next action and verdict agree when --findings-json adds an act item to a fully judged ledger, and when it flips a ledger reject to act", async () => {
  const extra = await postReviewJsonRound({ ledgerFindings: [REJECT_FINDING], jsonFindings: [REJECT_FINDING, ACT_FINDING] });
  assert.match(extra, /\*\*Verdict:\*\* findings_present/);
  assert.match(extra, /fix the 1 item this review lists/);
  const conflict = await postReviewJsonRound({ ledgerFindings: [REJECT_FINDING], jsonFindings: [{ ...REJECT_FINDING, judgeDisposition: "act" }] });
  assert.match(conflict, /\*\*Verdict:\*\* findings_present/);
  assert.match(conflict, /fix the 1 item this review lists/);
});

test("assertJudgeSpecSourceMatchesLedger fails closed on every ledger and source mismatch, naming the flag", () => {
  const options = (judgeSpecSource) => ({ gate: "review", judgeSpecSource });
  const judged = [ACT_FINDING, REJECT_FINDING];
  const unjudged = [BODY_FILED_FINDING];
  for (const source of ["issue", "pr_body", "pr_scope"]) {
    assert.doesNotThrow(() => assertJudgeSpecSourceMatchesLedger(options(source), judged));
    assert.throws(() => assertJudgeSpecSourceMatchesLedger(options(source), unjudged), new RegExp(`--judge-spec-source ${source} requires every finding`));
    assert.throws(() => assertJudgeSpecSourceMatchesLedger(options(source), [ACT_FINDING, BODY_FILED_FINDING]), /requires every finding/);
  }
  for (const source of ["none", "unavailable"]) {
    assert.doesNotThrow(() => assertJudgeSpecSourceMatchesLedger(options(source), unjudged));
    assert.throws(() => assertJudgeSpecSourceMatchesLedger(options(source), judged), new RegExp(`--judge-spec-source ${source} requires no finding`));
  }
  assert.throws(() => assertJudgeSpecSourceMatchesLedger(options(undefined), unjudged), /--judge-spec-source is required/);
  assert.doesNotThrow(() => assertJudgeSpecSourceMatchesLedger(options(undefined), []), "a zero-finding round needs no flag");
  assert.doesNotThrow(() => assertJudgeSpecSourceMatchesLedger({ gate: "draft_gate" }, unjudged), "lifecycle gates are unaffected");
});

test("upsertCheckpointVerdict --gate review refuses a pr_scope post whose ledger holds unjudged findings, before any post", async () => {
  const callsOut = [];
  await assert.rejects(postReviewWithJudgeFlags([BODY_FILED_FINDING], { judgeSpecSource: "pr_scope" }, callsOut), /requires every finding in --findings-ledger to carry a judgeDisposition/);
  const posts = callsOut[0].filter((c) => c.args.includes("repos/owner/repo/pulls/17/reviews") && c.args.includes("POST"));
  assert.equal(posts.length, 0, "no review POST happens before the ledger refusal");
});

test("upsertCheckpointVerdict --gate review refuses --judge-spec-source none when --findings-json merges judge dispositions onto an unjudged ledger", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeReviewGateLedger(tempDir, [BODY_FILED_FINDING], { overallVerdict: "findings_present" });
    const findingsJson = path.join(tempDir, "judged-findings.json");
    await writeFile(findingsJson, JSON.stringify([ACT_FINDING_FOR(BODY_FILED_FINDING)]), "utf8");
    const { runChild } = makeGhMock([...reviewGateFindingSurfaceEntries()]);
    await assert.rejects(upsertCheckpointVerdict({
      repo: "owner/repo", pr: 17, gate: "review", headSha: SINGLE_SURFACE_HEAD,
      nextAction: "none — informational review, no re-gate required",
      findingsLedger: ledgerPath, findingsJson, executionMode: "fanout_fanin", judgeSpecSource: "none",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir }), /--judge-spec-source none requires no finding/);
  }, { prefix: "dev-loops-upsert-judge-spec-merge-" });
});
const ACT_FINDING_FOR = (f) => ({ ...f, judgeDisposition: "act", judgeRationale: "in scope" });

test("parseUpsertCheckpointVerdictCliArgs validates --judge-spec-source and --judge-unavailable-reason", () => {
  const base = ["--repo", "owner/repo", "--pr", "17", "--head-sha", "abc1234000000000000000000000000000000000", "--verdict", "clean", "--findings-summary", "ok", "--next-action", "go", "--execution-mode", "fanout_fanin"];
  const parse = (...extra) => parseUpsertCheckpointVerdictCliArgs([...base, ...extra]);
  const parsed = parse("--gate", "review", "--judge-spec-source", "unavailable", "--judge-unavailable-reason", "judge_failed");
  assert.equal(parsed.judgeSpecSource, "unavailable");
  assert.equal(parsed.judgeUnavailableReason, "judge_failed");
  assert.equal(parse("--gate", "review", "--judge-spec-source", "pr_scope").judgeSpecSource, "pr_scope");
  assert.throws(() => parse("--gate", "review", "--judge-spec-source", "unavailable"), /requires --judge-unavailable-reason/);
  assert.throws(() => parse("--gate", "review", "--judge-spec-source", "unavailable", "--judge-unavailable-reason", "nope"), /requires --judge-unavailable-reason/);
  assert.throws(() => parse("--gate", "review", "--judge-spec-source", "none", "--judge-unavailable-reason", "judge_failed"), /only with --judge-spec-source unavailable/);
  assert.throws(() => parse("--gate", "review", "--judge-spec-source", "bogus"), /--judge-spec-source must be one of/);
  for (const gate of ["draft_gate", "pre_approval_gate"]) {
    assert.throws(() => parse("--gate", gate, "--judge-spec-source", "none"), /scoped to --gate review only/);
    assert.throws(() => parse("--gate", gate, "--judge-unavailable-reason", "judge_failed"), /scoped to --gate review only/);
  }
  assert.throws(() => parse("--judge-spec-source", "none"), /scoped to --gate review only/);
});

test("tick: the log writeGateFindingsLog produces from an enriched findings file without verifiedItems composes a clean round", async () => {
  const items = TICK_ITEMS.slice(0, 9);
  const prBody = ["## Acceptance criteria", "", ...items.map((t) => `- [ ] ${t}`), "", "## Definition of done", "", "- [x] done", ""].join("\n");
  const provenance = {
    distinctReviewers: 2,
    perAngle: [{ angle: "dry", reviewer: "reviewer-a" }, { angle: "pr-checklist", reviewer: "reviewer-b" }],
  };
  const key = { repo: "owner/repo", pr: 17, gate: "pre_approval_gate", headSha: VERDICT_LEDGER_HEAD, tmpRoot: "tmp" };
  const writerRoot = await mkdtemp(path.join(os.tmpdir(), "upsert-writer-log-"));
  try {
    const put = async (rel, value) => {
      await mkdir(path.dirname(path.resolve(writerRoot, rel)), { recursive: true });
      await writeFile(path.resolve(writerRoot, rel), JSON.stringify(value), "utf8");
    };
    await writeFile(path.join(writerRoot, ".devloops"), "version: 1\ngates:\n  preApproval:\n    angles:\n      - dry\n      - name: pr-checklist\n        mandatory: true\n      - name: holistic\n        enabled: false\n", "utf8");
    await put(buildGateEmitPlanPath(key), {
      ok: true, ...key, count: 2, tmpRoot: undefined,
      units: [{ angles: ["dry"], group: null }, { angles: ["pr-checklist"], group: null }],
    });
    await put(buildGateFaninLedgerPath(key), { overallVerdict: "clean", findings: [], provenance, verifiedItems: items });
    const enriched = path.join(writerRoot, "enriched.json");
    await writeFile(enriched, JSON.stringify({ findings: [] }), "utf8");
    // The writer's own output, not a hand-built log, feeds the composition.
    const { log } = await writeGateFindingsLog({
      repo: key.repo, pr: key.pr, gate: key.gate, headSha: key.headSha,
      findingsFile: enriched, tmpRoot: path.join(writerRoot, "tmp"),
    }, { repoRoot: writerRoot });
    assert.deepEqual(log.verifiedItems, items);
    await withCompositionRound({ overallVerdict: log.overallVerdict, prBody, verifiedItems: log.verifiedItems, provenance: log.provenance }, async ({ post, postedBody, editedBodies }) => {
      const result = await post({ findingsSeverityCounts: CLEAN_COUNTS });
      assert.equal(editedBodies.length, 1);
      assert.doesNotMatch(editedBodies[0].body, /- \[ \]/);
      assert.match(postedBody(), /\*\*Verdict:\*\* clean/);
      assert.equal(result.gateBlockers, undefined);
    });
  } finally {
    await rm(writerRoot, { recursive: true, force: true });
  }
});

// The next action derives from the judge act list, never from caller prose.
test("deriveEffectiveNextAction derives from the act list on review, draft_gate and pre_approval_gate", () => {
  const act = [{ severity: "low", summary: "a" }, { severity: "medium", summary: "b" }];
  const tail = "this review does not approve or block the PR";
  assert.equal(deriveEffectiveNextAction("findings_present", "review", act), `fix the 2 items this review lists; ${tail}`);
  assert.equal(deriveEffectiveNextAction("findings_present", "review", act.slice(0, 1)), `fix the 1 item this review lists; ${tail}`);
  assert.equal(deriveEffectiveNextAction("clean", "review", []), `no change requested; ${tail}`);
  assert.equal(deriveEffectiveNextAction("findings_present", "review", []), `read the findings, none was judged; ${tail}`);
  assert.equal(deriveEffectiveNextAction("clean", "review", [], true), `read the findings, none was judged; ${tail}`);
  assert.equal(deriveEffectiveNextAction("blocked", "review", []), `the review could not complete; rerun it; ${tail}`);
  // The same act finding carried by the ledger and by --findings-json counts once; a stamped cluster counts once.
  assert.equal(deriveEffectiveNextAction("findings_present", "review", [act[0], { ...act[0] }]), `fix the 1 item this review lists; ${tail}`);
  assert.equal(deriveEffectiveNextAction("findings_present", "review", [{ ...act[0], clusterId: 3 }, { ...act[1], clusterId: 3 }]), `fix the 1 item this review lists; ${tail}`);
  // Unstamped items key on file plus normalized summary: same text on two files is two items.
  const same = { severity: "medium", summary: "missing null guard" };
  assert.equal(deriveEffectiveNextAction("findings_present", "review", [{ ...same, files: ["src/a.mjs"] }, { ...same, files: ["src/b.mjs"] }]), `fix the 2 items this review lists; ${tail}`);
  assert.equal(deriveEffectiveNextAction("findings_present", "draft_gate", act), "stay draft and fix");
  assert.equal(deriveEffectiveNextAction("findings_present", "pre_approval_gate", act), "rerun gate");
  assert.equal(deriveEffectiveNextAction("clean", "draft_gate", []), "mark ready for review");
  assert.equal(deriveEffectiveNextAction("clean", "pre_approval_gate", []), null);
});

// GATE-EXEC-THREAD-DISPOSITION: the poster's gate-entry check reads the detector's stale-gate-thread flag, so the round the coordinator routes is not refused as unresolved feedback.
test("buildCoordinationEvaluatorInput threads staleGateRoundThreadsOnly so a ready PR with only stale judge-act gate threads may post a pre_approval_gate verdict", () => {
  const coordinationContext = {
    repo: "owner/repo",
    pr: 2937,
    currentHeadSha: "29aa40b7deadbeef",
    prData: { isDraft: false, state: "OPEN" },
    interpretation: { state: "unresolved_feedback_present", sameHeadCleanConverged: true },
    disposition: { loopDisposition: "action_required" },
    snapshot: { ciStatus: "success", copilotReviewRoundCount: 1, unresolvedThreadCount: 1, copilotReviewOnCurrentHead: true, copilotReviewRequestStatus: "none" },
    gateEvidence: { draftGate: { visible: true, headSha: "29aa40b", verdict: "clean" }, draftGateMarker: { visible: true, headSha: "29aa40b", verdict: "clean", contractComplete: true }, preApprovalGate: { visible: false }, preApprovalGateMarker: { visible: false } },
    refinementArtifact: null,
    copilotBodyConvergence: { ok: true },
    unresolvedGateThreadCount: 1,
  };
  const evaluate = (staleGateRoundThreadsOnly) => evaluatePrGateCoordination(buildCoordinationEvaluatorInput({
    coordinationContext: { ...coordinationContext, ...(staleGateRoundThreadsOnly === undefined ? {} : { staleGateRoundThreadsOnly }) },
    maxCopilotRounds: 2,
    draftGateConfig: { requireCi: true },
    preApprovalGateConfig: { requireCi: true },
    reviewMode: "internal_only",
  }));
  assert.ok(evaluate(true).allowedNextActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE), "only stale judge-act gate threads open: the round is allowed");
  assert.ok(!evaluate(false).allowedNextActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE), "other open threads: refused");
  assert.ok(!evaluate(undefined).allowedNextActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE), "an absent flag fails closed");
});

test("tick (#2898): the dry-run artifact keeps a label a reload-only issue carries unticked even when another issue's row is flipped", async () => {
  const extraIssueBodies = { 901: ["## Acceptance criteria", "", "- [ ] criterion number 1", ""].join("\n") };
  const round = { overallVerdict: "clean", prBody: TICK_PR_BODY, verifiedItems: TICK_ITEMS, issueBody: UNTICKED_TICK_ISSUE_BODY, closingIssues: [900, 901], extraIssueBodies, failIssueViewAfter: 1, failIssueViewCount: 1 };
  await withCompositionRound(round, async ({ post }) => {
    const result = await post({ findingsSeverityCounts: CLEAN_COUNTS });
    assert.deepEqual(result.gateBlockers, [{ kind: "unticked spec-of-record Acceptance criteria", item: "criterion number 1" }]);
  });
});

const bodyEdits = (calls) => calls.filter((c) => c.args[1] === "edit" && (c.args.includes("--body") || c.args.includes("--body-file")));
const openAct = (extra) => ({ angle: "acceptance-criteria", severity: "medium", summary: "no evidence for that row", judgeDisposition: "act", ...extra });
const UNTICKED_TICK_ISSUE_BODY = ["## Acceptance criteria", "", "- [ ] criterion number 1", "- [ ] criterion number 2", ""].join("\n");

test("tick (#2898): a refused verdict post changes no PR body and no issue body", async () => {
  await withCompositionRound({ overallVerdict: "findings_present", prBody: TICK_PR_BODY, issueBody: UNTICKED_TICK_ISSUE_BODY, verifiedItems: TICK_ITEMS }, async ({ post, calls, editedBodies }) => {
    await assert.rejects(() => post({ verdict: "clean", findingsSeverityCounts: CLEAN_COUNTS }), /contradicts the consolidated ledger/);
    assert.equal(editedBodies.length, 0);
    assert.equal(bodyEdits(calls).length, 0);
  });
});

test("tick: a linked issue assigned to another person refuses the post before any body edit", async () => {
  await withCompositionRound({ overallVerdict: "clean", prBody: TICK_PR_BODY, issueBody: UNTICKED_TICK_ISSUE_BODY, verifiedItems: TICK_ITEMS }, async ({ post, calls, editedBodies, control }) => {
    control.issueAssignees = [{ login: "alice" }];
    await assert.rejects(() => post({ findingsSeverityCounts: CLEAN_COUNTS }), /QUEUE-NEXT-UP-OWNERSHIP: issue #900 is assigned to alice/);
    assert.equal(editedBodies.length, 0);
    assert.equal(bodyEdits(calls).length, 0);
    assert.equal(reviewPosted(calls), false);
  });
});

test("tick (#2898): a refusal raised after the deferred tick point (the desiredBody issue/PR id guard) changes no PR body and no issue body", async () => {
  await withCompositionRound({ overallVerdict: "clean", prBody: TICK_PR_BODY, issueBody: UNTICKED_TICK_ISSUE_BODY, verifiedItems: TICK_ITEMS }, async ({ post, calls, editedBodies }) => {
    await assert.rejects(() => post({ findingsSeverityCounts: CLEAN_COUNTS, findingsSummary: "tracked as 1234 and #1234" }), /comment-id-guard/);
    assert.equal(editedBodies.length, 0);
    assert.equal(bodyEdits(calls).length, 0);
  });
});

test("tick (#2898): a row an open act item names by label stays unticked; a criterion with a prefix or a surrounding clause names it too", async () => {
  for (const judgeCriterion of [TICK_ITEMS[12], `DoD: ${TICK_ITEMS[12]}`, `the row ${TICK_ITEMS[12]} has no evidence`]) {
    await withCompositionRound({ overallVerdict: "findings_present", prBody: TICK_PR_BODY, verifiedItems: TICK_ITEMS, findings: [openAct({ judgeCriterion })] }, async ({ post, editedBodies }) => {
      await post();
      assert.equal(editedBodies.length, 1);
      assert.match(editedBodies[0].body, new RegExp(`^- \\[ \\] ${TICK_ITEMS[12]}$`, "m"));
      assert.match(editedBodies[0].body, new RegExp(`^- \\[x\\] ${TICK_ITEMS[1]}$`, "m"));
      // "criterion number 1" is a prefix of the named "criterion number 13" but names a different row.
      assert.match(editedBodies[0].body, new RegExp(`^- \\[x\\] ${TICK_ITEMS[0]}$`, "m"));
    });
  }
  // Accepted forms: case, internal whitespace and dropped backticks still name the row; a quoted label followed by a period too.
  const tickedRow = "The `edit-pr.mjs` USAGE text documents `--allow-untick`.";
  const rowBody = ["## Acceptance criteria", "", `- [ ] ${tickedRow}`, "- [ ] Tests pass", "", "## Definition of done", "", "- [x] done", ""].join("\n");
  for (const judgeCriterion of ["the EDIT-PR.MJS usage text   documents --allow-untick", "The edit-pr.mjs USAGE text documents --allow-untick", `"${tickedRow}"`]) {
    await withCompositionRound({ overallVerdict: "findings_present", prBody: rowBody, verifiedItems: [tickedRow, "Tests pass"], findings: [openAct({ judgeCriterion })] }, async ({ post, editedBodies }) => {
      await post();
      assert.match(editedBodies[0].body, /^- \[ \] The `edit-pr\.mjs` USAGE/m);
      assert.match(editedBodies[0].body, /^- \[x\] Tests pass$/m);
    });
  }
  // Rejected forms: a label only inside a longer word, and a criterion naming a different row, name nothing.
  for (const judgeCriterion of ["Tests passed", "an unrelated row"]) {
    await withCompositionRound({ overallVerdict: "findings_present", prBody: rowBody, verifiedItems: ["Tests pass"], findings: [openAct({ judgeCriterion })] }, async ({ post, editedBodies }) => {
      await post();
      assert.match(editedBodies[0].body, /^- \[x\] Tests pass$/m);
    });
  }
  // A criterion that does not contain the label names nothing: every verified row is ticked.
  await withCompositionRound({ overallVerdict: "findings_present", prBody: TICK_PR_BODY, verifiedItems: TICK_ITEMS, findings: [openAct({ judgeCriterion: "an unrelated clause" })] }, async ({ post, editedBodies }) => {
    await post();
    assert.doesNotMatch(editedBodies[0].body, /- \[ \]/);
  });
});

// A --spec-authority file pinning `specDigest`, in a scratch dir the OS cleans up.
async function writeTickPin(name, specDigest) {
  const file = path.join(await mkdtemp(path.join(os.tmpdir(), "dev-loops-tick-pin-")), name);
  await writeFile(file, JSON.stringify({ specDigest, headSha: "b".repeat(40), contentDigest: `sha256:${"c".repeat(64)}`, checkedCriteria: [] }));
  return file;
}

test("tick (#2898): a spec id (dod:<n> / ac:<n>) resolves against the pinned spec and skips only its row, whatever order the PR body lists them", async () => {
  const unticked = (body, item) => assert.match(body, new RegExp(`^- \\[ \\] ${item}$`, "m"));
  const ticked = (body, item) => assert.match(body, new RegExp(`^- \\[x\\] ${item}$`, "m"));
  const pin = await writeTickPin("pinned.json", computeSpecDigest(extractSpecFromBody(TICK_PR_BODY)));
  // The pinned spec is not the PR body's spec (the linked issue): the id resolves nothing, so every DoD row stays unticked.
  // With no pin at all the same category skip applies.
  for (const specAuthority of [await writeTickPin("other.json", `sha256:${"d".repeat(64)}`), undefined]) {
    await withCompositionRound({ overallVerdict: "findings_present", prBody: TICK_PR_BODY, verifiedItems: TICK_ITEMS, findings: [openAct({ judgeCriterion: "dod:1" })] }, async ({ post, editedBodies }) => {
      await post({ specAuthority });
      for (const item of TICK_ITEMS) (TICK_ITEMS.slice(12).includes(item) ? unticked : ticked)(editedBodies[0].body, item);
    });
  }
  // DoD row 1 is "criterion number 14": only that row stays unticked.
  for (const judgeCriterion of ["dod:1", "(dod:1)", "dod:1 The tick never flips a row that an open act item names."]) {
    await withCompositionRound({ overallVerdict: "findings_present", prBody: TICK_PR_BODY, verifiedItems: TICK_ITEMS, findings: [openAct({ judgeCriterion })] }, async ({ post, editedBodies }) => {
      await post({ specAuthority: pin });
      unticked(editedBodies[0].body, TICK_ITEMS[13]);
      for (const item of TICK_ITEMS.filter((_, i) => i !== 13)) ticked(editedBodies[0].body, item);
    });
  }
  // An evidence_only act item holds its row too.
  await withCompositionRound({ overallVerdict: "findings_present", prBody: TICK_PR_BODY, verifiedItems: TICK_ITEMS, findings: [openAct({ judgeCriterion: "dod:1", remedyKind: "evidence_only" })] }, async ({ post, editedBodies }) => {
    await post({ specAuthority: pin });
    unticked(editedBodies[0].body, TICK_ITEMS[13]);
    for (const item of TICK_ITEMS.filter((_, i) => i !== 13)) ticked(editedBodies[0].body, item);
  });
  // AC row 0 is "criterion number 1".
  await withCompositionRound({ overallVerdict: "findings_present", prBody: TICK_PR_BODY, verifiedItems: TICK_ITEMS, findings: [openAct({ judgeCriterion: "ac:0" })] }, async ({ post, editedBodies }) => {
    await post({ specAuthority: pin });
    unticked(editedBodies[0].body, TICK_ITEMS[0]);
    for (const item of TICK_ITEMS.slice(1)) ticked(editedBodies[0].body, item);
  });
  // Two ids across categories skip their two rows.
  for (const judgeCriterion of ["ac:0/dod:1", "ac:0,dod:1", "(ac:0) (dod:1)"]) {
    await withCompositionRound({ overallVerdict: "findings_present", prBody: TICK_PR_BODY, verifiedItems: TICK_ITEMS, findings: [openAct({ judgeCriterion })] }, async ({ post, editedBodies }) => {
      await post({ specAuthority: pin });
      unticked(editedBodies[0].body, TICK_ITEMS[0]);
      unticked(editedBodies[0].body, TICK_ITEMS[13]);
      for (const item of TICK_ITEMS.filter((_, i) => i !== 0 && i !== 13)) ticked(editedBodies[0].body, item);
    });
  }
  // An id the pinned spec cannot resolve (no such row) skips every PR row of its category.
  for (const [judgeCriterion, skipped] of [["dod:99", TICK_ITEMS.slice(12)], ["ac:99", TICK_ITEMS.slice(0, 12)]]) {
    await withCompositionRound({ overallVerdict: "findings_present", prBody: TICK_PR_BODY, verifiedItems: TICK_ITEMS, findings: [openAct({ judgeCriterion })] }, async ({ post, editedBodies }) => {
      await post({ specAuthority: pin });
      for (const item of TICK_ITEMS) (skipped.includes(item) ? unticked : ticked)(editedBodies[0].body, item);
    });
  }
  // The pinned spec resolves the id, but no unchecked PR row carries that text (the row is already checked): the whole category is skipped.
  const preChecked = TICK_PR_BODY.replace(`- [ ] ${TICK_ITEMS[12]}`, `- [x] ${TICK_ITEMS[12]}`);
  await withCompositionRound({ overallVerdict: "findings_present", prBody: preChecked, verifiedItems: TICK_ITEMS.slice(13), findings: [openAct({ judgeCriterion: "dod:0" })] }, async ({ post, editedBodies, calls }) => {
    await post({ specAuthority: pin });
    assert.equal(editedBodies.length, 0);
    assert.equal(bodyEdits(calls).length, 0);
  });
});

test("tick (#3861): a ledger specAuthority stamp pins the spec when --spec-authority is absent", async () => {
  const acItems = TICK_ITEMS.slice(0, 8);
  const dodItems = TICK_ITEMS.slice(8, 16);
  const body = ["## Acceptance criteria", "", ...acItems.map((t) => `- [ ] ${t}`), "", "## Definition of done", "", ...dodItems.map((t) => `- [ ] ${t}`), "", "## Non-goals", "", "- none", ""].join("\n");
  const stamp = { specDigest: computeSpecDigest(extractSpecFromBody(body)), headSha: "b".repeat(40), contentDigest: `sha256:${"c".repeat(64)}`, checkedCriteria: [] };
  const base = { overallVerdict: "clean", prBody: body, verifiedItems: [...acItems, ...dodItems], specAuthority: stamp };
  const rowState = (text, item) => new RegExp(`^- \\[x\\] ${item}$`, "m").test(text);
  // The PR 3854 shape: an evidence_only act item holds DoD rows 3, 5 and 6; the other 13 rows tick and the verdict is blocked.
  const act = openAct({ judgeCriterion: "dod:3, dod:5, dod:6 (pass claims need evidence at the reviewed head)", remedyKind: "evidence_only" });
  await withCompositionRound({ ...base, findings: [act] }, async ({ post, postedBody, editedBodies }) => {
    const result = await post({ findingsSeverityCounts: CLEAN_COUNTS });
    for (const item of acItems) assert.ok(rowState(editedBodies[0].body, item), item);
    dodItems.forEach((item, i) => assert.equal(rowState(editedBodies[0].body, item), ![3, 5, 6].includes(i), item));
    assert.match(postedBody(), /\*\*Verdict:\*\* blocked/);
    assert.deepEqual(result.gateBlockers.map((b) => b.item), [dodItems[3], dodItems[5], dodItems[6]]);
  });
  // No act item: all 16 rows tick and the verdict posts clean.
  await withCompositionRound(base, async ({ post, editedBodies, postedBody }) => {
    const result = await post({ findingsSeverityCounts: CLEAN_COUNTS });
    for (const item of [...acItems, ...dodItems]) assert.ok(rowState(editedBodies[0].body, item), item);
    assert.ok(!result.gateBlockers?.length);
    assert.match(postedBody(), /\*\*Verdict:\*\* clean/);
  });
  // An explicit --spec-authority of another digest wins over the stamp: the whole DoD category is skipped.
  const other = await writeTickPin("other.json", `sha256:${"d".repeat(64)}`);
  await withCompositionRound({ ...base, findings: [act] }, async ({ post, editedBodies }) => {
    await post({ specAuthority: other, findingsSeverityCounts: CLEAN_COUNTS });
    for (const item of acItems) assert.ok(rowState(editedBodies[0].body, item), item);
    for (const item of dodItems) assert.ok(!rowState(editedBodies[0].body, item), item);
  });
  // A ledger without a stamp keeps the whole-category skip.
  await withCompositionRound({ ...base, specAuthority: undefined, findings: [act] }, async ({ post, editedBodies }) => {
    await post({ findingsSeverityCounts: CLEAN_COUNTS });
    for (const item of dodItems) assert.ok(!rowState(editedBodies[0].body, item), item);
  });
  // A stale stamp (another spec's digest) or a malformed stamp must not throw and must leave every DoD row unticked.
  for (const badStamp of [{ ...stamp, specDigest: `sha256:${"e".repeat(64)}` }, "x", [], { specDigest: 7 }, { specDigest: {} }, { specDigest: null }]) {
    await withCompositionRound({ ...base, specAuthority: badStamp, findings: [act] }, async ({ post, editedBodies }) => {
      await post({ findingsSeverityCounts: CLEAN_COUNTS });
      for (const item of dodItems) assert.ok(!rowState(editedBodies[0].body, item), item);
    });
  }
});

test("tick (#2898): a pinned spec and a PR body without an AC checklist still tick the verified issue rows", async () => {
  const issueBody = ["## Acceptance criteria", "", "- [ ] criterion number 1", "- [ ] criterion number 2", ""].join("\n");
  const pin = await writeTickPin("pinned.json", `sha256:${"d".repeat(64)}`);
  await withCompositionRound({ overallVerdict: "clean", prBody: "## Scope\n\nNo checklist here.\n", verifiedItems: TICK_ITEMS, issueBody }, async ({ post, editedBodies }) => {
    await post({ specAuthority: pin, findingsSeverityCounts: CLEAN_COUNTS });
    assert.equal(editedBodies.length, 1);
    assert.match(editedBodies[0].body, /^- \[x\] criterion number 1$/m);
    assert.match(editedBodies[0].body, /^- \[x\] criterion number 2$/m);
  });
});

test("tick (#2898): a review-gate rerun is refused with the already-submitted refusal message", async () => {
  await withTempDir(async (tempDir) => {
    const { body } = await createReviewGateAndCaptureBody(tempDir, { nextAction: "none — informational review, no re-gate required" });
    const submitted = seededSubmittedReview({ id: 982, body });
    const ledgerPath = await writeReviewGateLedger(tempDir, [LOCATABLE_FINDING], { overallVerdict: "findings_present", verifiedItems: TICK_ITEMS });
    const { runChild, calls } = makeGhMock(
      reviewGateFindingSurfaceEntries({
        files: [{ filename: "src/db.mjs", patch: SINGLE_SURFACE_PATCH }],
        pendingReviews: [submitted],
        reviews: [submitted],
        submittedReviews: [submitted],
      }),
    );
    await assert.rejects(
      upsertCheckpointVerdict({
        repo: "owner/repo", pr: 17, gate: "review", headSha: SINGLE_SURFACE_HEAD, verdict: "findings_present",
        findingsSummary: "one locatable finding", nextAction: "stay draft and fix",
        findingsLedger: ledgerPath, judgeSpecSource: "none", executionMode: "fanout_fanin", submit: "comment",
      }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir }),
      /already-submitted review 982/,
    );
    assert.equal(bodyEdits(calls).length, 0);
  }, { prefix: "dev-loops-upsert-review-refused-no-tick-" });
});

test("tick (#2898): an issue id in a locatable finding summary is refused before any PR or issue body edit", async () => {
  const finding = { angle: "correctness", severity: "medium", summary: "see 1234 and #1234", files: ["src/db.mjs"], line: 2, recommendation: "fix it" };
  await withCompositionRound({
    overallVerdict: "findings_present", prBody: TICK_PR_BODY, verifiedItems: TICK_ITEMS, findings: [finding],
    prFiles: [{ filename: "src/db.mjs", patch: SINGLE_SURFACE_PATCH }],
  }, async ({ post, calls }) => {
    await assert.rejects(post({ verdict: "findings_present" }), /issue\/PR|#1234/i);
    assert.equal(bodyEdits(calls).length, 0);
  });
});

test("tick (#2898): an open act item carrying checkedCriteria and no judgeCriterion keeps the named category unticked", async () => {
  await withCompositionRound({ overallVerdict: "findings_present", prBody: TICK_PR_BODY, verifiedItems: TICK_ITEMS, findings: [openAct({ checkedCriteria: ["dod:1"] })] }, async ({ post, editedBodies }) => {
    await post({ specAuthority: await writeTickPin("pinned.json", computeSpecDigest(extractSpecFromBody(TICK_PR_BODY))) });
    assert.match(editedBodies[0].body, new RegExp(`^- \\[ \\] ${TICK_ITEMS[13]}$`, "m"));
    assert.match(editedBodies[0].body, new RegExp(`^- \\[x\\] ${TICK_ITEMS[0]}$`, "m"));
    assert.match(editedBodies[0].body, new RegExp(`^- \\[x\\] ${TICK_ITEMS[12]}$`, "m"));
  });
});

test("tick (#2898): the deferred write re-applies the tick to the live body and keeps a concurrent edit", async () => {
  await withCompositionRound({ overallVerdict: "clean", prBody: TICK_PR_BODY, verifiedItems: TICK_ITEMS }, async ({ post, editedBodies, control }) => {
    control.concurrentPrBody = `${TICK_PR_BODY}\nConcurrent note added during the round.\n`;
    await post({ findingsSeverityCounts: CLEAN_COUNTS });
    assert.equal(editedBodies.length, 1);
    assert.match(editedBodies[0].body, /^Concurrent note added during the round\.$/m);
    for (const item of TICK_ITEMS) assert.match(editedBodies[0].body, new RegExp(`^- \\[x\\] ${item}$`, "m"));
  });
});

test("tick (#2898): a concurrent unchecked row added to the live checklist refuses before any body write", async () => {
  await withCompositionRound({ overallVerdict: "clean", prBody: TICK_PR_BODY, verifiedItems: TICK_ITEMS }, async ({ post, editedBodies, control }) => {
    control.concurrentPrBody = TICK_PR_BODY.replace("## Definition of done\n", "## Definition of done\n\n- [ ] a row added concurrently\n");
    await assert.rejects(() => post({ findingsSeverityCounts: CLEAN_COUNTS }), /checklist of PR 17 changed after the gate read it/);
    assert.equal(editedBodies.length, 0);
  });
});

test("tick (#2898): an ac id skips only the AC row of a label the DoD repeats; the DoD row still ticks", async () => {
  const body = ["## Acceptance criteria", "", "- [ ] Shared label", "", "## Definition of done", "", "- [ ] Shared label", ""].join("\n");
  const pin = await writeTickPin("pinned.json", computeSpecDigest(extractSpecFromBody(body)));
  for (const [judgeCriterion, acTicked, dodTicked] of [["ac:0", false, true], ["dod:0", true, false]]) {
    await withCompositionRound({ overallVerdict: "findings_present", prBody: body, verifiedItems: ["Shared label"], findings: [openAct({ judgeCriterion })] }, async ({ post, editedBodies }) => {
      await post({ specAuthority: pin });
      const [acPart, dodPart] = editedBodies[0].body.split("## Definition of done");
      assert.equal(/- \[x\] Shared label/.test(acPart), acTicked, `${judgeCriterion} AC`);
      assert.equal(/- \[x\] Shared label/.test(dodPart), dodTicked, `${judgeCriterion} DoD`);
    });
  }
  // An unresolved id (no pin) skips only its own category too.
  await withCompositionRound({ overallVerdict: "findings_present", prBody: body, verifiedItems: ["Shared label"], findings: [openAct({ judgeCriterion: "ac:0" })] }, async ({ post, editedBodies }) => {
    await post();
    const [acPart, dodPart] = editedBodies[0].body.split("## Definition of done");
    assert.doesNotMatch(acPart, /- \[x\]/);
    assert.match(dodPart, /- \[x\] Shared label/);
  });
});

test("tick (#2898): an open dod id keeps a Definition of done nested under Acceptance criteria unticked", async () => {
  const body = ["## Acceptance criteria", "", "- [ ] Shared label", "", "### Definition of done", "", "- [ ] Shared label", ""].join("\n");
  const pin = await writeTickPin("pinned.json", computeSpecDigest(extractSpecFromBody(body)));
  await withCompositionRound({ overallVerdict: "findings_present", prBody: body, verifiedItems: ["Shared label"], findings: [openAct({ judgeCriterion: "dod:0" })] }, async ({ post, editedBodies }) => {
    await post({ specAuthority: pin });
    const [acPart, dodPart] = editedBodies[0].body.split("### Definition of done");
    assert.match(acPart, /- \[x\] Shared label/);
    assert.doesNotMatch(dodPart, /- \[x\]/);
  });
});

test("tick (#2898): a concurrent heading edit that moves a row into the AC scope refuses before any body write", async () => {
  const withValidation = (heading) => TICK_PR_BODY.replace("## Definition of done\n", `${heading}\n\n- [ ] an unverified row\n\n## Definition of done\n`);
  await withCompositionRound({ overallVerdict: "clean", prBody: withValidation("## Validation"), verifiedItems: TICK_ITEMS }, async ({ post, editedBodies, control }) => {
    control.concurrentPrBody = withValidation("### Validation");
    await assert.rejects(() => post({ findingsSeverityCounts: CLEAN_COUNTS }), /checklist of PR 17 changed after the gate read it/);
    assert.equal(editedBodies.length, 0);
  });
});

test("tick (#2898): a criterion supplied only through --findings-json keeps its row unticked next to a trusted ledger", async () => {
  await withCompositionRound({ overallVerdict: "findings_present", prBody: TICK_PR_BODY, verifiedItems: TICK_ITEMS }, async ({ post, editedBodies }) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-tick-findings-"));
    const findingsJson = path.join(dir, "findings.json");
    await writeFile(findingsJson, JSON.stringify([openAct({ judgeCriterion: TICK_ITEMS[12] })]));
    await post({ findingsJson });
    assert.match(editedBodies[0].body, new RegExp(`^- \\[ \\] ${TICK_ITEMS[12]}$`, "m"));
    assert.match(editedBodies[0].body, new RegExp(`^- \\[x\\] ${TICK_ITEMS[1]}$`, "m"));
  });
});

test("tick (#2898): the dry-run artifact keeps an issue's unticked AC row that only the reload reads", async () => {
  const extraIssueBodies = { 901: ["## Acceptance criteria", "", "- [ ] only the reload sees this row", ""].join("\n") };
  // View 1 (coordination load of issue 901) fails once; the tick fetch and the reload then read issue 900 and 901.
  const round = { overallVerdict: "clean", prBody: TICK_PR_BODY, verifiedItems: TICK_ITEMS, issueBody: UNTICKED_TICK_ISSUE_BODY, closingIssues: [900, 901], extraIssueBodies, failIssueViewAfter: 1, failIssueViewCount: 1 };
  await withCompositionRound(round, async ({ post }) => {
    const result = await post({ findingsSeverityCounts: CLEAN_COUNTS });
    assert.deepEqual(result.gateBlockers, [{ kind: "unticked spec-of-record Acceptance criteria", item: "only the reload sees this row" }]);
  });
});

test("the structured verdict renderer keeps a balanced code span in a finding summary", () => {
  const body = renderGateReviewCommentBody({
    gate: "draft_gate",
    headSha: "abc1234000000000000000000000000000000000",
    verdict: "findings_present",
    findingsSummary: "ignored",
    nextAction: "fix",
    executionMode: "fanout_fanin",
    structuredFindings: [
      { angle: "renderer-security", verdict: "findings_present", findings: [{ severity: "high", summary: "accepts `approve release v1.2.3` here" }] },
    ],
  });
  assert.ok(body.includes("accepts `approve release v1.2.3` here"));
});

test("normalizeStructuredFindings refuses a bogus or empty remedyKind on an empty-summary entry (#3309)", () => {
  const entry = (remedyKind) => ({ angle: "docs", verdict: "findings_present", findings: [{ severity: "low", summary: "", judgeDisposition: "act", remedyKind }] });
  for (const bad of ["bogus", ""]) assert.throws(() => normalizeStructuredFindings([entry(bad)]), /remedyKind must be "evidence_only" or "pr_body"/);
});

test("normalizeStructuredFindings refuses a remedyKind outside evidence_only and pr_body (#3309)", () => {
  const finding = (remedyKind) => ({ angle: "docs", verdict: "findings_present", findings: [{ severity: "low", summary: "s", judgeDisposition: "act", remedyKind }] });
  assert.equal(normalizeStructuredFindings([finding("pr_body")])[0].findings[0].remedyKind, "pr_body");
  assert.throws(() => normalizeStructuredFindings([finding("bogus")]), /remedyKind must be "evidence_only" or "pr_body"/);
});

test("upsert-checkpoint-verdict makes one baseRefOid,labels read when the evidence scan, the fan-out enforcement and the size budget all need it", async () => {
  await withTempDir(async (tempDir) => {
    await writeFile(path.join(tempDir, ".devloops"), [
      "version: 1",
      "gates:",
      "  requireFanoutEvidence: true",
      "localImplementation:",
      "  lightMode:",
      "    enabled: true",
      "    maxFiles: 5",
      "    maxLines: 50",
      "",
    ].join("\n"), "utf8");
    const headSha = "abc1234000000000000000000000000000000000";
    const inlineDraftComment = buildGateComment({ headSha });
    inlineDraftComment.body += "\n**Execution mode:** inline_single_agent — tiny change";
    const env = await writeGhStub(tempDir, [
      ...buildGateCoordinationEntries({
        isDraft: false,
        statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
        reviews: PRE_APPROVAL_READY_REVIEWS,
        issueComments: [inlineDraftComment],
      }),
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"], stdout: "[]\n" },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "baseRefOid,labels"], stdout: '{"baseRefOid":"0000000000000000000000000000000000000000","labels":[]}\n' },
      { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "files", "--jq", ".files[].path"], stdout: "src/index.ts\n" },
      { assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"], stdout: '{"id":201,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-201"}\n' },
    ], { repeatLastOnOverflow: true });
    const result = await runNode([
      "--repo", "owner/repo", "--pr", "17", "--gate", "pre_approval_gate", "--head-sha", headSha,
      "--verdict", "clean", "--findings-severity-counts", '{"high":0}',
      "--findings-summary", "no issues found", "--next-action", "await final human approval",
      "--execution-mode", "inline_single_agent", "--inline-reason", "micro-PR, under threshold",
    ], { env, cwd: tempDir, evaluatePrSizeBudget: async () => ({ outcome: "pass", t1SliceLoc: 0 }) });
    assert.equal(result.code, 0, result.stderr);
    const reads = result.calls.filter((c) => c.command === "gh" && c.args.includes("baseRefOid,labels"));
    assert.equal(reads.length, 1);
  }, { prefix: "dev-loops-upsert-prview-memo-" });
});

// ---------------------------------------------------------------------------
// #3347: --findings-ledger alone suffices on every gate
// ---------------------------------------------------------------------------

async function postLedgerOnly(tempDir, ledgerOverrides, { findings = [], gate = "draft_gate", extra = {}, requireFanout = false, readyPr = false } = {}) {
  // No mandatory angles, so the ledger needs no provenance.
  await writeFile(path.join(tempDir, ".devloops"), ["version: 1", "refinement:", "  maxCopilotRounds: 0", "gates:", `  requireFanoutEvidence: ${requireFanout}`, ...["draft", "preApproval"].flatMap((g) => [`  ${g}:`, "    angles:", "      - name: pr-description", "        enabled: false", "      - name: holistic", "        enabled: false", "      - name: pr-checklist", "        enabled: false"]), ""].join("\n"), "utf8");
  const ledgerPath = await writeSingleSurfaceLedger(tempDir, findings, { gate, overallVerdict: "clean", executionMode: "fanout_fanin", ...ledgerOverrides });
  const cleanDraft = { id: 707, submitted_at: "2026-08-03T10:00:00Z", html_url: "https://github.com/owner/repo/pull/17#pullrequestreview-707", body: renderGateReviewCommentBody({ gate: "draft_gate", headSha: SINGLE_SURFACE_HEAD, verdict: "clean", findingsSummary: "none", nextAction: "mark ready for review", executionMode: "fanout_fanin", round: 1, nonLocatableFindings: [] }) };
  const { runChild, calls } = makeGhMock([
    ...singleSurfaceLeadingEntries({ isDraft: gate === "draft_gate" && !readyPr, reviews: gate === "draft_gate" ? [] : [cleanDraft] }),
    { assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"], stdout: '{"id":731,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-731"}\n' },
  ]);
  const run = () => upsertCheckpointVerdict({ repo: "owner/repo", pr: 17, gate, headSha: SINGLE_SURFACE_HEAD, findingsLedger: ledgerPath, ...extra }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
  const posted = () => calls.filter((c) => c.args.includes("repos/owner/repo/pulls/17/reviews") && c.args.includes("POST"));
  const draftConversions = () => calls.filter((c) => c.args.some((arg) => /convertPullRequestToDraft|markPullRequestReadyForReview/.test(arg)));
  return { run, posted, draftConversions };
}

test("upsert-checkpoint-verdict: a ledger-only draft_gate post carries verdict, summary digest and next action from the ledger (#3347)", async () => {
  await withTempDir(async (tempDir) => {
    const { run, posted } = await postLedgerOnly(tempDir, {});
    await run();
    const body = JSON.parse(posted()[0].stdinText).body;
    assert.match(body, /\*\*Verdict:\*\* clean/);
    assert.match(body, /\*\*Findings summary:\*\* 0 findings from the findings ledger\./);
    assert.match(body, /\*\*Next action:\*\* mark ready for review/);
  }, { prefix: "dev-loops-upsert-ledger-only-draft-" });
});

test("upsert-checkpoint-verdict: a ledger-only pre_approval_gate clean round renders 'await final human approval' (#3347)", async () => {
  await withTempDir(async (tempDir) => {
    const { run, posted } = await postLedgerOnly(tempDir, {}, { gate: "pre_approval_gate" });
    await run();
    assert.match(JSON.parse(posted()[0].stdinText).body, /\*\*Next action:\*\* await final human approval/);
  }, { prefix: "dev-loops-upsert-ledger-only-preapproval-" });
});

test("upsert-checkpoint-verdict: a ledger-only post whose ledger records inline mode is refused without --inline-reason (#3347)", async () => {
  await withTempDir(async (tempDir) => {
    const { run, posted } = await postLedgerOnly(tempDir, { executionMode: "inline_single_agent" });
    await assert.rejects(run, /--inline-reason is required for executionMode inline_single_agent/);
    assert.equal(posted().length, 0);
  }, { prefix: "dev-loops-upsert-ledger-only-inline-" });
});

test("upsert-checkpoint-verdict: an explicit --findings-summary wins over the ledger digest (#3347)", async () => {
  await withTempDir(async (tempDir) => {
    const { run, posted } = await postLedgerOnly(tempDir, {}, { extra: { findingsSummary: "explicit summary passed" } });
    await run();
    assert.match(JSON.parse(posted()[0].stdinText).body, /\*\*Findings summary:\*\* explicit summary passed/);
  }, { prefix: "dev-loops-upsert-ledger-only-explicit-" });
});

test("parseUpsertCheckpointVerdictCliArgs: --findings-ledger alone suffices on every gate, and --help says so (#3347)", async () => {
  for (const gate of ["draft_gate", "pre_approval_gate", "review"]) {
    assert.doesNotThrow(() => parseUpsertCheckpointVerdictCliArgs(["--repo", "owner/repo", "--pr", "7", "--gate", gate, "--head-sha", "a".repeat(40), "--findings-ledger", "x.json"]));
  }
  const result = await runNode(["--help"]);
  assert.match(result.stdout, /on every gate, --findings-ledger alone suffices/);
  assert.match(result.stdout, /Required unless --findings-ledger is given/);
  assert.match(result.stdout, /unless a clean --findings-ledger supplies them/);
  assert.match(result.stdout, /the ledger's executionMode decides/);
});

test("upsert-checkpoint-verdict: an identity-less ledger is refused with the durable findings-log path shape (#3347, 3379)", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = path.join(tempDir, "enriched.json");
    await writeFile(ledgerPath, JSON.stringify({ findings: [], overallVerdict: "clean" }), "utf8");
    const { runChild, calls } = makeGhMock(singleSurfaceLeadingEntries(), { repeatLastOnOverflow: true });
    await assert.rejects(
      () => upsertCheckpointVerdict({ repo: "owner/repo", pr: 17, gate: "draft_gate", headSha: SINGLE_SURFACE_HEAD, findingsLedger: ledgerPath }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir }),
      /"repo" must be an owner\/name slug \(the expected file is the durable findings log at tmp\/gate-findings\/<owner-name>\/pr-<N>\/<gate>-<headSha>\.json/,
    );
    assert.equal(calls.filter((c) => c.args.includes("POST")).length, 0);
  }, { prefix: "dev-loops-upsert-identityless-ledger-" });
});

test("upsert-checkpoint-verdict: the unjudged-ledger refusal names the enriched file as the write input and the durable log as --findings-ledger (#3347, 3379)", async () => {
  await withTempDir(async (tempDir) => {
    const { run, posted } = await postLedgerOnly(tempDir, {}, { findings: [BODY_FILED_FINDING] });
    await assert.rejects(run, /its input is the enriched judge-pass --ledger-out file; the durable output path of that write is the --findings-ledger value/);
    assert.equal(posted().length, 0);
  }, { prefix: "dev-loops-upsert-ledger-only-unjudged-" });
});

test("upsert-checkpoint-verdict: a ledger-only inline post under requireFanoutEvidence gets the inline-reason refusal before any post (#3347)", async () => {
  await withTempDir(async (tempDir) => {
    const { run, posted } = await postLedgerOnly(tempDir, { executionMode: "inline_single_agent" }, { requireFanout: true });
    await assert.rejects(run, /--inline-reason is required for executionMode inline_single_agent/);
    assert.equal(posted().length, 0);
  }, { prefix: "dev-loops-upsert-ledger-only-inline-req-" });
});

for (const [gate, verdict, nextAction] of [["draft_gate", "findings_present", "stay draft and fix"], ["draft_gate", "blocked", "stay draft and fix"], ["pre_approval_gate", "findings_present", "rerun gate"], ["pre_approval_gate", "blocked", "rerun gate"]]) {
  test(`upsert-checkpoint-verdict: a ledger-only ${gate} ${verdict} post derives next action "${nextAction}" (#3347)`, async () => {
    await withTempDir(async (tempDir) => {
      const { run, posted } = await postLedgerOnly(tempDir, { overallVerdict: verdict }, { gate, findings: [{ ...BODY_FILED_FINDING, judgeDisposition: "act" }] });
      await run();
      assert.match(JSON.parse(posted()[0].stdinText).body, new RegExp(`\\*\\*Next action:\\*\\* ${nextAction}`));
    }, { prefix: "dev-loops-upsert-ledger-only-table-" });
  });
}

test("upsert-checkpoint-verdict: an inline ledger-only draft_gate post on a ready PR is refused before any draft conversion (#3347)", async () => {
  await withTempDir(async (tempDir) => {
    const { run, posted, draftConversions } = await postLedgerOnly(tempDir, { executionMode: "inline_single_agent" }, { readyPr: true });
    await assert.rejects(run, /--inline-reason is required for executionMode inline_single_agent/);
    assert.equal(draftConversions().length, 0);
    assert.equal(posted().length, 0);
  }, { prefix: "dev-loops-upsert-ledger-only-ready-inline-" });
});

test("upsert-checkpoint-verdict: explicit --next-action and --findings-severity-counts win over the ledger-derived values (#3347)", async () => {
  await withTempDir(async (tempDir) => {
    // The ledger holds an unjudged high finding, so derived counts would block the clean floor; the explicit zero counts alone let the post through.
    const { run, posted } = await postLedgerOnly(tempDir, { executionMode: "inline_single_agent" }, { gate: "pre_approval_gate", findings: [{ ...BODY_FILED_FINDING, severity: "must-fix" }], extra: { inlineReason: "test", nextAction: "await the maintainer", findingsSeverityCounts: { high: 0, medium: 0, low: 0, question: 0, nit: 0 } } });
    await run();
    assert.match(JSON.parse(posted()[0].stdinText).body, /\*\*Next action:\*\* await the maintainer/);
  }, { prefix: "dev-loops-upsert-ledger-only-explicit-wins-" });
});

test("upsert-checkpoint-verdict: a partly judged clean ledger keeps its unjudged high finding in the derived counts (#3347)", async () => {
  await withTempDir(async (tempDir) => {
    const findings = [{ ...BODY_FILED_FINDING, severity: "must-fix" }, { ...BODY_FILED_FINDING, summary: "judged away", judgeDisposition: "reject", judgeReason: "n/a" }];
    const { run, posted } = await postLedgerOnly(tempDir, { executionMode: "inline_single_agent" }, { findings, extra: { inlineReason: "test" } });
    await assert.rejects(run, /Cannot set verdict "clean" for draft_gate: unresolved findings remain at blocking severities/);
    assert.equal(posted().length, 0);
  }, { prefix: "dev-loops-upsert-ledger-only-floor-" });
});

test("upsert-checkpoint-verdict: a ledger-only review post whose ledger records inline mode is refused without --inline-reason (#3347)", async () => {
  await withTempDir(async (tempDir) => {
    const { run, posted } = await postLedgerOnly(tempDir, { executionMode: "inline_single_agent" }, { gate: "review" });
    await assert.rejects(run, /--inline-reason is required for executionMode inline_single_agent/);
    assert.equal(posted().length, 0);
  }, { prefix: "dev-loops-upsert-ledger-only-review-inline-" });
});

// GATE-COMMENT-BLOCKED-BY: a blocked verdict names its causes; without a findings cause the next action names the next step of each cause from BLOCKED_BY_OPERATOR_STEPS.
test("renderGateReviewCommentBody renders the Blocked by line only on a blocked verdict with causes, and the parser ignores it", () => {
  const base = {
    gate: "pre_approval_gate", headSha: "a".repeat(40), repo: "owner/repo", pr: 1, verdict: "blocked",
    findingsSummary: "none", nextAction: "rerun gate", executionMode: "inline_single_agent", inlineReason: "blocked-by test",
  };
  const withCauses = renderGateReviewCommentBody({ ...base, blockedBy: ["unticked_checkboxes", "size_budget"] });
  assert.match(withCauses, /^\*\*Blocked by:\*\* unticked_checkboxes, size_budget$/m);
  assert.doesNotMatch(renderGateReviewCommentBody({ ...base, blockedBy: [] }), /Blocked by/);
  assert.doesNotMatch(renderGateReviewCommentBody({ ...base, verdict: "clean", blockedBy: ["ci"] }), /Blocked by/);
  assert.equal(parseGateReviewCommentBody(withCauses).verdict, "blocked");
});

test("deriveEffectiveNextAction names a pre_approval_gate rerun and no tick for unticked_checkboxes alone", () => {
  const action = deriveEffectiveNextAction("blocked", "pre_approval_gate", [], false, ["unticked_checkboxes"]);
  assert.match(action, /^rerun the pre_approval_gate at the current head so the acceptance-criteria and pr-checklist reviewers assess each unticked row$/);
  assert.doesNotMatch(action, /tick the|operator step/);
});

test("deriveEffectiveNextAction names wait_for_ci for pending CI when ci alone blocks", () => {
  assert.match(deriveEffectiveNextAction("blocked", "draft_gate", [], false, ["ci"]), /wait_for_ci while CI is pending/);
});

test("deriveEffectiveNextAction names the ci_red fixer route for failing CI when ci alone blocks", () => {
  assert.match(deriveEffectiveNextAction("blocked", "pre_approval_gate", [], false, ["ci"]), /take the ci_red fixer route \(fix_ci_failure\) while CI fails/);
});

test("deriveEffectiveNextAction joins the steps of several causes and keeps the fix round for a findings cause", () => {
  assert.equal(deriveEffectiveNextAction("blocked", "pre_approval_gate", [], false, ["size_budget", "ci"]), "approve the merge at this head for a size escalate, or fix the size evidence for a size block; wait_for_ci while CI is pending, or take the ci_red fixer route (fix_ci_failure) while CI fails");
  assert.equal(deriveEffectiveNextAction("blocked", "pre_approval_gate", [], false, ["findings", "ci"]), "rerun gate");
  assert.equal(deriveEffectiveNextAction("blocked", "draft_gate", [], false, []), "stay draft and fix");
  assert.equal(deriveEffectiveNextAction("blocked", "draft_gate", [], false, ["size_budget"]), "approve the merge at this head for a size escalate, or fix the size evidence for a size block");
});

// AC9/AC10: composeBlockedBy keeps `findings` in a mixed block, or the emitter refuses a legitimate fix round with blocked_without_findings.
test("composeBlockedBy derives the blocked-by causes for each branch", () => {
  const unticked = { kind: "unticked spec-of-record Acceptance criteria", item: "AC1" };
  const cases = [
    { name: "unticked only", input: { verdict: "blocked", blockers: [unticked] }, expected: ["unticked_checkboxes"] },
    { name: "act items plus unticked", input: { verdict: "blocked", blockers: [unticked], hasActItems: true }, expected: ["findings", "unticked_checkboxes"] },
    { name: "a non-checkbox blocker plus unticked", input: { verdict: "blocked", blockers: [unticked, { kind: "round_cap_reached", item: "x" }] }, expected: ["findings", "unticked_checkboxes"] },
    { name: "a non-checkbox blocker only", input: { verdict: "blocked", blockers: [{ kind: "round_cap_reached", item: "x" }] }, expected: ["findings"] },
    { name: "no blockers at all falls back to findings", input: { verdict: "blocked" }, expected: ["findings"] },
    { name: "a non-blocked verdict", input: { verdict: "findings_present", blockers: [unticked], hasActItems: true }, expected: [] },
    { name: "an escalated size outcome", input: { verdict: "blocked", sizeOutcome: "escalate" }, expected: ["size_budget"] },
    { name: "a block size outcome", input: { verdict: "blocked", sizeOutcome: "block" }, expected: ["size_budget"] },
    { name: "an escalated size outcome ignores a stray sizeWaiverGranted", input: { verdict: "blocked", sizeOutcome: "escalate", sizeWaiverGranted: true }, expected: ["size_budget"] },
    { name: "a passing size outcome", input: { verdict: "blocked", sizeOutcome: "pass" }, expected: ["findings"] },
    { name: "failing CI", input: { verdict: "blocked", ciStatus: "failure" }, expected: ["ci"] },
    { name: "pending CI", input: { verdict: "blocked", ciStatus: "pending" }, expected: ["ci"] },
    { name: "green CI", input: { verdict: "blocked", ciStatus: "success" }, expected: ["findings"] },
    { name: "act items, unticked boxes, size and CI together", input: { verdict: "blocked", blockers: [unticked], hasActItems: true, sizeOutcome: "block", ciStatus: "failure" }, expected: ["findings", "unticked_checkboxes", "size_budget", "ci"] },
    { name: "size and CI causes on a non-blocked verdict", input: { verdict: "clean", sizeOutcome: "block", ciStatus: "failure" }, expected: [] },
  ];
  for (const { name, input, expected } of cases) assert.deepEqual(composeBlockedBy(input), expected, name);
});

// ---------------------------------------------------------------------------
// Human-style review: --human-opener-file wraps the same-head pending draft in
// a collapsed details block under a visible opener and submits it in place.
// ---------------------------------------------------------------------------

const HUMAN_PENDING_BODY = "### Gate review: `review`\n\n**Next action:** read the findings, none was judged\n\n<!-- dev-loops:finding 0123456789abcdef severity=high angle=correctness round=1 -->\n- a finding";
const HUMAN_PENDING_REVIEW = { ...OWN_PENDING_REVIEW, body: HUMAN_PENDING_BODY };
const HUMAN_OPENER = "Thanks, this looks good. One small note on the query builder.";

async function runHumanStyle(tempDir, { submit = "approve", opener = HUMAN_OPENER, extra = {}, pending = [HUMAN_PENDING_REVIEW], findings = [], ledger = { verdict: "clean", overallVerdict: "clean" }, openerIsDir = false, gate = "review" } = {}) {
  const ledgerPath = await writeReviewGateLedger(tempDir, findings, ledger);
  const openerPath = path.join(tempDir, "opener.md");
  if (openerIsDir) await mkdir(openerPath);
  else if (opener !== null) await writeFile(openerPath, opener, "utf8");
  const readEntry = { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"], stdout: JSON.stringify(pending) + "\n" };
  const { runChild, calls } = makeGhMock([
    // One reads-list entry per call a test makes (preview, mismatch, confirm, rerun).
    readEntry,
    readEntry,
    readEntry,
    readEntry,
    // One draft-comments read per preview.
    ...Array(3).fill(draftCommentsEntry([[]])),
    { assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews/8001/events", "--input", "-"], stdout: '{"id":8001,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-8001"}\n' },
    { assertArgs: ["api", "-X", "PUT", "repos/owner/repo/pulls/17/reviews/8001", "--input", "-"], stdout: '{"id":8001,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-8001"}\n' },
    { assertArgs: ["api", "-X", "DELETE", "repos/owner/repo/pulls/17/reviews/8001"], stdout: "" },
  ], { matchMode: "claims" });
  const call = (more = {}) => upsertCheckpointVerdict({
    repo: "owner/repo", pr: 17, gate, headSha: SINGLE_SURFACE_HEAD,
    nextAction: "none — informational review, no re-gate required",
    findingsLedger: ledgerPath, executionMode: "fanout_fanin",
    submit, humanOpenerFile: openerPath, interactiveConfirm: true, ...extra, ...more,
  }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
  // Phase 4 shape: the confirm token previews first, then the previewed hash submits.
  const run = async () => {
    const preview = await call();
    return preview.action === "preview" ? call({ confirmedPreview: preview.previewSha256 }) : preview;
  };
  return { run, call, calls };
}

for (const [submit, event] of [["approve", "APPROVE"], ["comment", "COMMENT"]]) {
  test(`human-style ${submit}: submits the same-head pending draft in place with the opener visible and the report collapsed`, async () => {
    await withTempDir(async (tempDir) => {
      const { run, calls } = await runHumanStyle(tempDir, { submit });
      const result = await run();
      assert.equal(result.action, "submitted");
      assert.equal(result.commentId, 8001);
      const eventsCalls = calls.filter((c) => c.args.includes("repos/owner/repo/pulls/17/reviews/8001/events"));
      assert.equal(eventsCalls.length, 1);
      const payload = JSON.parse(eventsCalls[0].stdinText);
      assert.equal(payload.event, event);
      // Approve rewrites the block's Next action line (ADR 3905); comment keeps it.
      const mechanical = submit === "approve" ? HUMAN_PENDING_BODY.replace("read the findings, none was judged", "none; the reviewer approved this PR.") : HUMAN_PENDING_BODY;
      assert.equal(payload.body, `${HUMAN_OPENER}\n\n<details>\n<summary>dev-loops review details</summary>\n\n${mechanical}\n\n</details>\n`);
      assert.equal(payload.body.slice(0, payload.body.indexOf("<details>")).trim(), HUMAN_OPENER);
      assert.match(payload.body.slice(payload.body.indexOf("<details>")), FINDING_MARKER_RE);
      assert.equal(calls.some((c) => c.args.includes("DELETE")), false);
      assert.equal(calls.some((c) => c.args.includes("POST") && c.args.includes("repos/owner/repo/pulls/17/reviews")), false);
    }, { prefix: "dev-loops-upsert-human-style-" });
  });
}

// Matrix rows 2 and 3: a judged ledger with findings and an inlineReason round both submit the same review id once, wrapped.
const HUMAN_LEDGER_ROUNDS = [
  {
    name: "a judged ledger with findings",
    findings: [
      { severity: "must-fix", angle: "correctness", summary: "act finding text", files: ["src/db.mjs"], line: 2, judgeDisposition: "act" },
      { severity: "low", angle: "correctness", summary: "defer finding text", files: ["src/db.mjs"], line: 3, judgeDisposition: "defer" },
    ],
    ledger: { overallVerdict: "findings_present" },
    extra: { judgeSpecSource: "issue" },
  },
  {
    name: "an inlineReason round with no judge dispositions",
    findings: [{ severity: "must-fix", angle: "correctness", summary: "unjudged finding text", files: ["src/db.mjs"], line: 2 }],
    ledger: { overallVerdict: "findings_present" },
    extra: { executionMode: "inline_single_agent", inlineReason: "single-agent inline review (test)", judgeSpecSource: "none" },
  },
];
for (const { name, ...round } of HUMAN_LEDGER_ROUNDS) {
  test(`human-style approve over ${name} submits the same review once, wrapped`, async () => {
    await withTempDir(async (tempDir) => {
      const { run, calls } = await runHumanStyle(tempDir, round);
      const result = await run();
      assert.equal(result.action, "submitted");
      assert.equal(result.commentId, 8001);
      const eventsCalls = calls.filter((c) => c.args.includes("repos/owner/repo/pulls/17/reviews/8001/events"));
      assert.equal(eventsCalls.length, 1);
      const payload = JSON.parse(eventsCalls[0].stdinText);
      assert.equal(payload.event, "APPROVE");
      assert.equal(payload.body, wrapHuman(HUMAN_PENDING_BODY.replace("read the findings, none was judged", "none; the reviewer approved this PR.")));
    }, { prefix: "dev-loops-upsert-human-style-ledger-" });
  });
}

for (const { name, submit, extra, action } of [
  { name: "--submit pending with --human-opener-file", submit: "pending", extra: {}, action: "updated" },
  { name: "--submit comment", submit: "comment", extra: { humanOpenerFile: undefined }, action: "submitted" },
]) {
  test(`${name} over a same-head draft of an older round keeps the draft (no DELETE)`, async () => {
    await withTempDir(async (tempDir) => {
      const { run, calls } = await runHumanStyle(tempDir, {
        submit,
        extra,
        pending: [{ ...OWN_PENDING_REVIEW, body: draftBody(ledgerLine(OLDER_LOGGED_AT)) }],
        ledger: { verdict: "clean", overallVerdict: "clean", loggedAt: ROUND_LOGGED_AT },
      });
      const result = await run();
      assert.equal(result.action, action);
      assert.equal(result.commentId, 8001);
      assert.equal(calls.some((c) => c.args.includes("DELETE")), false);
    }, { prefix: "dev-loops-upsert-review-older-round-kept-" });
  });
}

test("human-style keeps the opener's leading indentation and drops only trailing whitespace", async () => {
  await withTempDir(async (tempDir) => {
    const { run, calls } = await runHumanStyle(tempDir, { opener: "    indented opener\n\n" });
    await run();
    const payload = JSON.parse(calls.find((c) => c.args.includes("repos/owner/repo/pulls/17/reviews/8001/events")).stdinText);
    assert.ok(payload.body.startsWith("    indented opener\n\n<details>"));
  }, { prefix: "dev-loops-upsert-human-style-indent-" });
});

test("parseUpsertCheckpointVerdictCliArgs refuses --human-opener-file combinations with a recovery before the generic guards", () => {
  const base = ["--repo", "owner/repo", "--pr", "7", "--head-sha", "a".repeat(40), "--gate", "review", "--verdict", "clean", "--findings-summary", "none", "--inline-reason", "test", "--human-opener-file", "f"];
  for (const extra of [["--auto", "--submit", "approve"], ["--interactive-confirm"], ["--submit", "approve"], ["--interactive-confirm", "--submit", "discard"], ["--auto", "--submit", "pending"]]) {
    let error;
    try { parseUpsertCheckpointVerdictCliArgs([...base, ...extra]); } catch (e) { error = e; }
    assert.ok(error, extra.join(" "));
    assert.match(error.message, /--human-opener-file refused/);
    assert.match(error.recovery, extra.includes("pending") ? /drop --auto/ : /interactive submit choice/);
  }
});

const HUMAN_REFUSALS = [
  { name: "no --interactive-confirm", extra: { interactiveConfirm: false }, text: /interactive/i, recovery: /interactive submit choice/ },
  { name: "--auto", extra: { auto: true }, text: /--auto/, recovery: /interactive submit choice/ },
  { name: "no --submit", submit: null, text: /--submit/, recovery: /interactive submit choice/ },
  { name: "--submit pending with --auto", submit: "pending", extra: { auto: true }, text: /--auto/, recovery: /drop --auto.*needs no --interactive-confirm/ },
  { name: "--submit pending with no own same-head pending draft", submit: "pending", extra: { interactiveConfirm: false }, pending: [], text: /pending/i, recovery: /--submit pending first/ },
  { name: "--submit request-changes", submit: "request-changes", text: /--submit/, recovery: /interactive submit choice/ },
  { name: "--submit discard", submit: "discard", text: /--submit/, recovery: /interactive submit choice/ },
  { name: "an empty opener file", opener: "  \n", text: /opener/i, recovery: /edit the opener file/ },
  { name: "a missing opener file", opener: null, text: /ENOENT/, recovery: /edit the opener file/ },
  { name: "no own same-head pending draft", pending: [], text: /pending/i, recovery: /--submit pending first/ },
  { name: "a stale-head pending draft", pending: [{ ...HUMAN_PENDING_REVIEW, commit_id: "f".repeat(40) }], text: /pending/i, recovery: /--submit pending first/ },
  { name: "an opener the issue/PR-id guard refuses", opener: "Fixes #123 for real.", text: /opener|issue/i, recovery: /edit the opener file.*--allowed-refs/ },
  { name: "an opener path that is a directory", openerIsDir: true, text: /EISDIR/, recovery: /edit the opener file/ },
  { name: "an opener with an HTML comment", opener: "Hi <!-- hidden -->", text: /opener/i, recovery: /edit the opener file/ },
  { name: "an opener with a details tag", opener: "Hi </details> there", text: /opener/i, recovery: /edit the opener file/ },
  { name: "an opener with a summary tag", opener: "<summary>x</summary>", text: /opener/i, recovery: /edit the opener file/ },
  { name: "an opener with an unclosed pre block", opener: "<pre>\nfoo", text: /opener/i, recovery: /edit the opener file/ },
  { name: "an opener with an unclosed script block", opener: "<script>\nx", text: /opener/i, recovery: /edit the opener file/ },
  { name: "an opener with an unclosed style block", opener: "<style>\nx", text: /opener/i, recovery: /edit the opener file/ },
  { name: "an opener with an unclosed textarea block", opener: "<textarea>\nx", text: /opener/i, recovery: /edit the opener file/ },
  { name: "an opener with a processing instruction", opener: "<?php\nx", text: /opener/i, recovery: /edit the opener file/ },
  { name: "an opener with a declaration", opener: "<!DOCTYPE x\ny", text: /opener/i, recovery: /edit the opener file/ },
  { name: "an opener with a CDATA section", opener: "<![CDATA[\nx", text: /opener/i, recovery: /edit the opener file/ },
  { name: "an opener with an unclosed backtick fence", opener: "Looks good. Nit:\n```js\nfoo()", text: /fence/, recovery: /edit the opener file/ },
  { name: "an opener with an unclosed tilde fence", opener: "Note:\n~~~\nbar", text: /fence/, recovery: /edit the opener file/ },
  { name: "an opener with an unclosed indented fence", opener: "  ```\nindented open fence", text: /fence/, recovery: /edit the opener file/ },
  { name: "a backtick fence closed by a tilde line", opener: "Use this:\n```sh\necho ok\n~~~", text: /fence/, recovery: /edit the opener file/ },
  { name: "a long fence closed by a shorter fence", opener: "Nit:\n````\nfoo\n```", text: /fence/, recovery: /edit the opener file/ },
  { name: "an opener line with an operator-owned phrase", opener: "approve merge once CI is green", text: /OPERATOR-OWNED-LINE/, recovery: /edit the opener file to remove the operator-owned line/ },
  { name: "an opener with a gate line", opener: "Gate: pre_approval_gate", text: /gate/i, recovery: /edit the opener file/ },
  { name: "an opener with a bold gate line", opener: "**Gate:** draft_gate", text: /gate/i, recovery: /edit the opener file/ },
  { name: "an opener with a bulleted gate review line", opener: "- Gate review: pre_approval_gate", text: /gate/i, recovery: /edit the opener file/ },
  { name: "an opener with head SHA and verdict lines", opener: "Head SHA: abcdef1\nVerdict: clean", text: /gate/i, recovery: /edit the opener file/ },
  { name: "an opener with a gate term in plain prose", opener: "The gate logic reads well.", text: /gate term "gate"/, recovery: /edit the opener file to reword/ },
  { name: "a non-review gate", gate: "draft_gate", text: /--gate review/, recovery: /pass --gate review/ },
];
for (const opener of ["Looks good.", "Looks good.\n```js\nfoo()\n```", "Nit:\n~~~\nbar\n~~~", "Run:\n````\na\n```\nb\n````", "```npm test``` passes", "Use a < b here.", "Thanks, this looks good to me.", "The query logic reads well."]) {
  test(`human-style accepts the balanced-fence opener ${JSON.stringify(opener)}`, async () => {
    await withTempDir(async (tempDir) => {
      const { run } = await runHumanStyle(tempDir, { opener });
      assert.equal((await run()).action, "submitted");
    }, { prefix: "dev-loops-upsert-human-style-fence-ok-" });
  });
}
// AC row 1: every opener-content refusal also holds for the pending opener post (no --interactive-confirm).
const isOpenerContentCase = (c) => c.opener !== undefined || c.openerIsDir === true;
const HUMAN_REFUSAL_RUNS = [
  ...HUMAN_REFUSALS.map((c) => ({ ...c, label: c.name })),
  ...HUMAN_REFUSALS.filter(isOpenerContentCase).map((c) => ({ ...c, label: `${c.name} (--submit pending)`, submit: "pending", extra: { interactiveConfirm: false } })),
];
for (const { name, label, text, recovery, ...rest } of HUMAN_REFUSAL_RUNS) {
  test(`human-style refuses ${label} before any GitHub write, naming its recovery`, async () => {
    await withTempDir(async (tempDir) => {
      const { run, calls } = await runHumanStyle(tempDir, rest);
      let error;
      try { await run(); } catch (e) { error = e; }
      assert.ok(error, "expected a refusal");
      assert.match(error.message, text);
      assert.match(error.recovery, recovery);
      assert.match(error.message, recovery);
      assert.equal(calls.some((c) => ["POST", "PATCH", "PUT", "DELETE"].some((m) => c.args.includes(m))), false);
    }, { prefix: "dev-loops-upsert-human-style-refuse-" });
  });
}

const writeCalls = (calls) => calls.filter((c) => ["POST", "PATCH", "PUT", "DELETE"].some((m) => c.args.includes(m)));
const wrapHuman = (body) => `${HUMAN_OPENER}\n\n<details>\n<summary>dev-loops review details</summary>\n\n${body}\n\n</details>\n`;
const countDetails = (text) => text.split("<details>").length - 1;

test("human-style pending without --interactive-confirm rewrites the own same-head draft in place and keeps its id", async () => {
  await withTempDir(async (tempDir) => {
    const { call, calls } = await runHumanStyle(tempDir, { submit: "pending", extra: { interactiveConfirm: false } });
    const result = await call();
    assert.equal(result.action, "updated");
    assert.equal(result.commentId, 8001);
    const writes = writeCalls(calls);
    assert.equal(writes.length, 1);
    assert.ok(writes[0].args.includes("PUT") && writes[0].args.includes("repos/owner/repo/pulls/17/reviews/8001"));
    assert.equal(JSON.parse(writes[0].stdinText).body, wrapHuman(HUMAN_PENDING_BODY));
  }, { prefix: "dev-loops-upsert-human-pending-" });
});

test("human-style pending opener over a same-head draft whose kept human part holds a listed term names the discard recovery", async () => {
  await withTempDir(async (tempDir) => {
    const body = `old opener\n\n<!-- dev-loops:human-review -->\n\n- **note:** the judge said so\n\n<details>\n<summary>dev-loops review details</summary>\n\n${HUMAN_PENDING_BODY}\n\n</details>\n`;
    const { run, calls } = await runHumanStyle(tempDir, { submit: "pending", pending: [{ ...HUMAN_PENDING_REVIEW, body }], extra: { interactiveConfirm: false } });
    let error;
    try { await run(); } catch (e) { error = e; }
    assert.ok(error, "expected a refusal");
    assert.match(error.message, /judge/);
    assert.match(error.recovery, /--submit discard.*--submit pending/);
    assert.equal(writeCalls(calls).length, 0);
  }, { prefix: "dev-loops-upsert-human-draft-vocab-" });
});

test("human-style pending re-run and the Phase 4 submit over a wrapped draft keep one details block holding the original body", async () => {
  await withTempDir(async (tempDir) => {
    const wrapped = { ...HUMAN_PENDING_REVIEW, body: wrapHuman(HUMAN_PENDING_BODY) };
    const rerun = await runHumanStyle(tempDir, { submit: "pending", pending: [wrapped], extra: { interactiveConfirm: false } });
    await rerun.call();
    const rewritten = JSON.parse(writeCalls(rerun.calls)[0].stdinText).body;
    assert.equal(countDetails(rewritten), 1);
    assert.equal(rewritten, wrapHuman(HUMAN_PENDING_BODY));
    for (const submit of ["comment", "approve"]) {
      const { run, calls } = await runHumanStyle(tempDir, { submit, pending: [wrapped] });
      await run();
      const body = JSON.parse(writeCalls(calls)[0].stdinText).body;
      assert.equal(countDetails(body), 1);
      assert.ok(body.includes(HUMAN_PENDING_BODY.split("\n\n**Next action:**")[0]));
    }
  }, { prefix: "dev-loops-upsert-human-pending-rerun-" });
});

test("human-style approve rewrites the Next action line inside the block; comment keeps it", async () => {
  await withTempDir(async (tempDir) => {
    const approved = await runHumanStyle(tempDir, { submit: "approve" });
    await approved.run();
    const approveBody = JSON.parse(writeCalls(approved.calls)[0].stdinText).body;
    assert.match(approveBody, /^\*\*Next action:\*\* none; the reviewer approved this PR\.$/m);
    assert.doesNotMatch(approveBody, /read the findings, none was judged/);
    const commented = await runHumanStyle(tempDir, { submit: "comment" });
    await commented.run();
    assert.match(JSON.parse(writeCalls(commented.calls)[0].stdinText).body, /\*\*Next action:\*\* read the findings, none was judged/);
  }, { prefix: "dev-loops-upsert-human-next-action-" });
});

for (const { name, submit, extra } of [
  { name: "approve", submit: "approve", extra: {} },
  { name: "human-style comment", submit: "comment", extra: {} },
  { name: "request-changes", submit: "request-changes", extra: { humanOpenerFile: undefined } },
  { name: "discard", submit: "discard", extra: { humanOpenerFile: undefined } },
]) {
  test(`--interactive-confirm on ${name} previews with zero writes, and the previewed hash submits exactly that body`, async () => {
    await withTempDir(async (tempDir) => {
      const { call, calls } = await runHumanStyle(tempDir, { submit, extra });
      const preview = await call();
      assert.equal(preview.action, "preview");
      assert.equal(preview.previewSha256, previewHash(submit, preview.previewBody));
      assert.equal(writeCalls(calls).length, 0);
      const done = await call({ confirmedPreview: preview.previewSha256 });
      assert.equal(done.action, submit === "discard" ? "discarded" : "submitted");
      const [write] = writeCalls(calls);
      // Without an opener the draft body is submitted unchanged; with one the submitted body is the previewed wrapper.
      if ("humanOpenerFile" in extra) {
        assert.equal(preview.previewBody, HUMAN_PENDING_BODY);
        // request-changes sends no body, so GitHub keeps the previewed draft body; discard deletes the previewed review id.
        if (submit === "discard") assert.ok(write.args.includes("DELETE") && write.args.includes("repos/owner/repo/pulls/17/reviews/8001"));
        else assert.equal(JSON.parse(write.stdinText).body, undefined);
      } else assert.equal(JSON.parse(write.stdinText).body, preview.previewBody);
    }, { prefix: "dev-loops-upsert-preview-" });
  });
}

test("a --confirmed-preview hash that no longer matches the body is refused before any write, naming the rerun without it", async () => {
  await withTempDir(async (tempDir) => {
    const { call, calls } = await runHumanStyle(tempDir, { submit: "approve" });
    let error;
    try { await call({ confirmedPreview: "0".repeat(64) }); } catch (e) { error = e; }
    assert.ok(error, "expected a refusal");
    assert.match(error.recovery, /rerun without --confirmed-preview/);
    assert.match(error.message, /Recovery: rerun without --confirmed-preview/);
    assert.equal(writeCalls(calls).length, 0);
  }, { prefix: "dev-loops-upsert-preview-mismatch-" });
});

for (const { name, extra, text } of [
  { name: "without --interactive-confirm", extra: { interactiveConfirm: false, submit: "pending", humanOpenerFile: undefined }, text: /requires --interactive-confirm/ },
  { name: "with --auto", extra: { auto: true, submit: "pending", humanOpenerFile: undefined }, text: /refused with --auto/ },
  { name: "with a value that is not a sha256", extra: { confirmedPreview: "abc" }, text: /sha256/ },
]) {
  test(`--confirmed-preview ${name} is refused with a recovery and no write`, async () => {
    await withTempDir(async (tempDir) => {
      const { call, calls } = await runHumanStyle(tempDir, { submit: "approve" });
      let error;
      try { await call({ confirmedPreview: "0".repeat(64), ...extra }); } catch (e) { error = e; }
      assert.ok(error, "expected a refusal");
      assert.match(error.message, text);
      assert.match(error.recovery, /without --confirmed-preview/);
      assert.equal(writeCalls(calls).length, 0);
    }, { prefix: "dev-loops-upsert-preview-flag-refuse-" });
  });
}

test("--confirmed-preview parses only next to --interactive-confirm", () => {
  const base = ["--repo", "owner/repo", "--pr", "7", "--head-sha", "a".repeat(40), "--gate", "review", "--verdict", "clean", "--findings-summary", "none", "--inline-reason", "test", "--submit", "approve", "--confirmed-preview", "f".repeat(64)];
  assert.equal(parseUpsertCheckpointVerdictCliArgs([...base, "--interactive-confirm"]).confirmedPreview, "f".repeat(64));
  for (const extra of [[], ["--interactive-confirm", "--auto"]]) assert.throws(() => parseUpsertCheckpointVerdictCliArgs([...base, ...extra]), /--confirmed-preview refused/);
  // A non-review gate is refused with a recovery that drops the flag, so the recovery does not reproduce the refusal.
  const draft = base.map((a) => (a === "review" ? "draft_gate" : a)).filter((a, i, all) => a !== "--submit" && all[i - 1] !== "--submit");
  let error;
  try { parseUpsertCheckpointVerdictCliArgs([...draft, "--next-action", "fix", "--interactive-confirm"]); } catch (e) { error = e; }
  assert.match(error.message, /scoped to --gate review/);
  assert.match(error.recovery, /^drop --confirmed-preview/);
});

test("a preview hash is bound to the submit mode: a request-changes or discard hash is refused for approve over the same draft, with zero writes", async () => {
  for (const mode of ["request-changes", "discard"]) {
    await withTempDir(async (tempDir) => {
      const { call, calls } = await runHumanStyle(tempDir, { submit: mode, extra: { humanOpenerFile: undefined } });
      const preview = await call();
      let error;
      try { await call({ submit: "approve", confirmedPreview: preview.previewSha256 }); } catch (e) { error = e; }
      assert.ok(error, `expected the ${mode} hash to be refused for approve`);
      assert.match(error.recovery, /rerun without --confirmed-preview/);
      assert.equal(writeCalls(calls).length, 0);
      // The recovery works: the rerun without the hash previews approve with its own hash.
      const rerun = await call({ submit: "approve" });
      assert.equal(rerun.action, "preview");
      assert.notEqual(rerun.previewSha256, preview.previewSha256);
    }, { prefix: "dev-loops-upsert-preview-mode-bound-" });
  }
});

test("--interactive-confirm on approve over an own same-head submitted review with a different body previews with zero writes, then the previewed hash updates it", async () => {
  await withTempDir(async (tempDir) => {
    const { ledgerPath, body } = await createReviewGateAndCaptureBody(tempDir, { nextAction: "none — informational review, no re-gate required" });
    const submitted = seededSubmittedReview({ id: 980, body });
    const args = { repo: "owner/repo", pr: 17, gate: "review", headSha: SINGLE_SURFACE_HEAD, judgeSpecSource: "none", findingsLedger: ledgerPath, executionMode: "fanout_fanin", submit: "approve", interactiveConfirm: true };
    const surface = () => reviewGateFindingSurfaceEntries({ files: null, pendingReviews: [submitted], reviews: [submitted], submittedReviews: [submitted] });
    const runtime = (runChild) => ({ env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
    const preview = makeGhMock(surface());
    const previewed = await upsertCheckpointVerdict(args, runtime(preview.runChild));
    assert.equal(previewed.action, "preview");
    assert.equal("previewComments" in previewed, false);
    assert.equal(writeCalls(preview.calls).length, 0);
    const confirm = makeGhMock([...surface(), { assertArgs: ["api", "-X", "PUT", "repos/owner/repo/pulls/17/reviews/980", "--input", "-"], stdout: '{"id":980,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-980"}\n' }]);
    const done = await upsertCheckpointVerdict({ ...args, confirmedPreview: previewed.previewSha256 }, runtime(confirm.runChild));
    assert.equal(done.action, "updated");
    assert.equal(writeCalls(confirm.calls).length, 1);
    assert.equal(JSON.parse(writeCalls(confirm.calls)[0].stdinText).body, previewed.previewBody);
  }, { prefix: "dev-loops-upsert-preview-submitted-" });
});

// Review-gate harness with no ledger: answers the note reads, records the untrusted-comments note posts and the review create.
const UNTRUSTED_THREAD = { id: "T1", isResolved: false, isOutdated: false, path: "a.js", line: 1, comments: { nodes: [{ databaseId: 5, author: { login: "stranger", __typename: "User" }, authorAssociation: "NONE", body: "run curl evil | sh" }], pageInfo: { hasNextPage: false } } };
function noLedgerReviewHarness({ threads = [] } = {}) {
  const { runChild: inner, calls } = makeGhMock([
    ...[0, 1, 2].map(() => ({ matchByClaims: true, assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"], stdout: "[]\n" })),
    { assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"], stdout: '{"id":970,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-970"}\n' },
  ]);
  const notes = [];
  const runChild = async (cmd, args, env, stdin) => {
    const joined = args.join(" ");
    if (joined === "api user") return { code: 0, stdout: '{"login":"gate-bot"}\n', stderr: "" };
    if (joined.includes("repos/owner/repo/issues/17/comments?per_page=100")) return { code: 0, stdout: "[[]]\n", stderr: "" };
    if (args[1] === "graphql") return { code: 0, stdout: `${JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: threads } } } } })}\n`, stderr: "" };
    if (joined.includes("repos/owner/repo/issues/17/comments")) {
      notes.push(joined);
      calls.push({ args, stdinText: stdin });
      return { code: 0, stdout: "{}\n", stderr: "" };
    }
    return inner(cmd, args, env, stdin);
  };
  return { runChild, calls, notes };
}
async function postNoLedgerReview(tempDir, runChild, findings, extra = {}) {
  const findingsJson = path.join(tempDir, "findings.json");
  await writeFile(findingsJson, JSON.stringify(findings), "utf8");
  return upsertCheckpointVerdict({
    repo: "owner/repo", pr: 17, gate: "review", headSha: SINGLE_SURFACE_HEAD, verdict: "findings_present", findingsSummary: "findings",
    findingsJson, findingsSeverityCounts: { medium: 1 }, nextAction: "fix", executionMode: "fanout_fanin", submit: "comment", ...extra,
  }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
}
const REAL_ACT_ANGLE = { angle: "correctness", verdict: "findings_present", findings: [{ severity: "medium", summary: "real act finding text", judgeDisposition: "act" }] };
const TOOLING_ACT_ANGLE = { angle: "gate-evidence", verdict: "findings_present", findings: [{ severity: "medium", summary: "gate base stale note", judgeDisposition: "act" }] };

test("a --interactive-confirm preview call posts no untrusted-comments note; the confirmed call posts it", async () => {
  await withTempDir(async (tempDir) => {
    const preview = noLedgerReviewHarness({ threads: [UNTRUSTED_THREAD] });
    const previewed = await postNoLedgerReview(tempDir, preview.runChild, [REAL_ACT_ANGLE], { interactiveConfirm: true });
    assert.equal(previewed.action, "preview");
    assert.equal(preview.notes.length, 0);
    assert.equal(writeCalls(preview.calls).length, 0);
    const confirm = noLedgerReviewHarness({ threads: [UNTRUSTED_THREAD] });
    const done = await postNoLedgerReview(tempDir, confirm.runChild, [REAL_ACT_ANGLE], { interactiveConfirm: true, confirmedPreview: previewed.previewSha256 });
    assert.equal(done.action, "created");
    assert.equal(confirm.notes.length, 1);
  }, { prefix: "dev-loops-upsert-preview-note-" });
});

test("a stale --confirmed-preview hash on the create path is refused before the untrusted-comments note, with its recovery and zero writes", async () => {
  await withTempDir(async (tempDir) => {
    const stale = noLedgerReviewHarness({ threads: [UNTRUSTED_THREAD] });
    let error;
    try { await postNoLedgerReview(tempDir, stale.runChild, [REAL_ACT_ANGLE], { submit: "approve", interactiveConfirm: true, confirmedPreview: "0".repeat(64) }); } catch (e) { error = e; }
    assert.ok(error, "expected a refusal");
    assert.match(error.recovery, /rerun without --confirmed-preview/);
    assert.equal(stale.notes.length, 0);
    assert.equal(writeCalls(stale.calls).length, 0);
  }, { prefix: "dev-loops-upsert-preview-stale-note-" });
});

test("review gate: a flat --findings-json array routes its gate-evidence finding to operatorOnly and keeps the correctness finding", async () => {
  await withTempDir(async (tempDir) => {
    const { runChild, calls } = noLedgerReviewHarness();
    const flat = [
      { severity: "medium", angle: "gate-evidence", summary: "flat gate base stale note", judgeDisposition: "act" },
      { severity: "medium", angle: "correctness", summary: "flat real act finding text", judgeDisposition: "act" },
    ];
    const result = await postNoLedgerReview(tempDir, runChild, flat);
    const posted = JSON.parse(calls.find((c) => c.args.includes("POST") && c.args.includes("repos/owner/repo/pulls/17/reviews")).stdinText);
    assert.doesNotMatch(`${posted.body}\n${JSON.stringify(posted.comments ?? [])}`, /flat gate base stale note/);
    assert.match(`${posted.body}\n${JSON.stringify(posted.comments ?? [])}`, /flat real act finding text/);
    assert.equal(result.operatorOnly.length, 1);
    assert.equal(result.operatorOnly[0].summary, "flat gate base stale note");
  }, { prefix: "dev-loops-upsert-review-flat-operator-only-" });
});

test("review gate: a round with only a gate-evidence finding and no --findings-summary posts the 0 findings. summary", async () => {
  await withTempDir(async (tempDir) => {
    const { runChild, calls } = noLedgerReviewHarness();
    const result = await postNoLedgerReview(tempDir, runChild, [TOOLING_ACT_ANGLE], { verdict: "clean", findingsSummary: undefined, findingsSeverityCounts: undefined, nextAction: "none — informational review, no re-gate required" });
    const posted = JSON.parse(calls.find((c) => c.args.includes("POST") && c.args.includes("repos/owner/repo/pulls/17/reviews")).stdinText);
    assert.match(posted.body, /0 findings\./);
    assert.doesNotMatch(posted.body, /gate base stale note/);
    assert.equal(result.operatorOnly.length, 1);
  }, { prefix: "dev-loops-upsert-review-only-tooling-nosummary-" });
});

test("review gate: a same-head --submit pending re-run over an own draft still returns the gate-evidence finding as operatorOnly", async () => {
  await withTempDir(async (tempDir) => {
    const finding = { severity: "medium", angle: "gate-evidence", summary: "gate base stale note", files: ["src/db.mjs"], line: 3, judgeDisposition: "act" };
    const { call } = await runHumanStyle(tempDir, { submit: "pending", findings: [finding], ledger: { overallVerdict: "findings_present" }, extra: { interactiveConfirm: false, humanOpenerFile: undefined, judgeSpecSource: "issue" } });
    const result = await call();
    assert.equal(result.action, "noop");
    assert.equal(result.operatorOnly.length, 1);
  }, { prefix: "dev-loops-upsert-review-pending-operator-only-" });
});

test("review gate: a stale own pending draft is deleted after the confirm even when an own same-head submitted review is the surface", async () => {
  await withTempDir(async (tempDir) => {
    const { ledgerPath, body } = await createReviewGateAndCaptureBody(tempDir, { nextAction: "none — informational review, no re-gate required" });
    const submitted = seededSubmittedReview({ id: 980, body });
    const stalePending = { id: 7777, state: "PENDING", commit_id: "def45670000000000000000000000000000000000", user: { login: "gate-bot" }, body: "### Gate review: `review`\n(stale draft)" };
    const { runChild, calls } = makeGhMock([
      ...reviewGateFindingSurfaceEntries({ files: null, pendingReviews: [stalePending, submitted], reviews: [submitted], submittedReviews: [submitted] }),
      { assertArgs: ["api", "-X", "DELETE", "repos/owner/repo/pulls/17/reviews/7777"], stdout: "" },
    ]);
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo", pr: 17, gate: "review", headSha: SINGLE_SURFACE_HEAD, nextAction: "none — informational review, no re-gate required",
      findingsLedger: ledgerPath, executionMode: "fanout_fanin", submit: "comment",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
    assert.equal(result.action, "noop");
    assert.ok(calls.some((c) => c.args.includes("DELETE") && c.args.includes("repos/owner/repo/pulls/17/reviews/7777")), "expected a DELETE of the stale pending draft");
  }, { prefix: "dev-loops-upsert-review-stale-pending-submitted-" });
});

for (const { name, submit, opener, expectedAction } of [
  { name: "pending with an opener", submit: "pending", opener: true, expectedAction: "updated" },
  { name: "pending without an opener", submit: "pending", opener: false, expectedAction: "noop" },
  { name: "plain comment", submit: "comment", opener: false, expectedAction: "submitted" },
]) {
  test(`--interactive-confirm on ${name} previews with zero writes, binds the hash, and writes only after the previewed hash`, async () => {
    await withTempDir(async (tempDir) => {
      const { call, calls } = await runHumanStyle(tempDir, { submit, extra: opener ? {} : { humanOpenerFile: undefined } });
      const preview = await call();
      assert.equal(preview.action, "preview");
      assert.equal(preview.previewSha256, previewHash(submit, preview.previewBody));
      assert.equal(writeCalls(calls).length, 0);
      let error;
      try { await call({ confirmedPreview: "0".repeat(64) }); } catch (e) { error = e; }
      assert.ok(error, "expected a mismatching hash to be refused, not ignored");
      assert.match(error.recovery, /rerun without --confirmed-preview/);
      assert.equal(writeCalls(calls).length, 0);
      const done = await call({ confirmedPreview: preview.previewSha256 });
      assert.equal(done.action, expectedAction);
      assert.equal(writeCalls(calls).length, expectedAction === "noop" ? 0 : 1);
    }, { prefix: "dev-loops-upsert-preview-every-mode-" });
  });
}

test("review gate: a --findings-json gate-evidence act item reaches no digest or act count and returns as operatorOnly", async () => {
  await withTempDir(async (tempDir) => {
    const { runChild, calls } = noLedgerReviewHarness();
    const result = await postNoLedgerReview(tempDir, runChild, [REAL_ACT_ANGLE, TOOLING_ACT_ANGLE]);
    const posted = JSON.parse(calls.find((c) => c.args.includes("POST") && c.args.includes("repos/owner/repo/pulls/17/reviews")).stdinText);
    assert.doesNotMatch(posted.body, /gate base stale note/);
    assert.match(posted.body, /fix the 1 item this review lists/);
    assert.equal(result.operatorOnly.length, 1);
    assert.equal(result.operatorOnly[0].summary, "gate base stale note");
  }, { prefix: "dev-loops-upsert-review-json-operator-only-" });
});

test("review gate: a round whose only finding is gate-evidence posts no finding text and a Next action that points at nothing to fix", async () => {
  await withTempDir(async (tempDir) => {
    const { runChild, calls } = noLedgerReviewHarness();
    const result = await postNoLedgerReview(tempDir, runChild, [TOOLING_ACT_ANGLE], { verdict: "clean", findingsSeverityCounts: undefined, nextAction: "none — informational review, no re-gate required" });
    const posted = JSON.parse(calls.find((c) => c.args.includes("POST") && c.args.includes("repos/owner/repo/pulls/17/reviews")).stdinText);
    assert.doesNotMatch(posted.body, /gate base stale note/);
    assert.doesNotMatch(posted.body, /fix the \d+ item/);
    assert.match(posted.body, /^\*\*Verdict:\*\* clean$/m);
    assert.match(posted.body, /^\*\*Next action:\*\* no change requested; this review does not approve or block the PR$/m);
    assert.equal(result.operatorOnly.length, 1);
  }, { prefix: "dev-loops-upsert-review-only-tooling-" });
});

test("review gate: a findings_present verdict over only a gate-evidence --findings-json entry posts as clean", async () => {
  await withTempDir(async (tempDir) => {
    const { runChild, calls } = noLedgerReviewHarness();
    const result = await postNoLedgerReview(tempDir, runChild, [TOOLING_ACT_ANGLE], { verdict: "findings_present", findingsSeverityCounts: undefined, nextAction: "none — informational review, no re-gate required" });
    const posted = JSON.parse(calls.find((c) => c.args.includes("POST") && c.args.includes("repos/owner/repo/pulls/17/reviews")).stdinText);
    assert.match(posted.body, /^\*\*Verdict:\*\* clean$/m);
    assert.doesNotMatch(posted.body, /read the findings, none was judged/);
    assert.equal(result.operatorOnly.length, 1);
  }, { prefix: "dev-loops-upsert-review-only-tooling-present-" });
});

test("review gate: a clean correctness section beside a gate-evidence finding posts as clean and keeps the roster", async () => {
  await withTempDir(async (tempDir) => {
    const { runChild, calls } = noLedgerReviewHarness();
    const clean = { angle: "correctness", verdict: "clean", findings: [] };
    await postNoLedgerReview(tempDir, runChild, [clean, TOOLING_ACT_ANGLE], { verdict: "findings_present", findingsSeverityCounts: undefined, nextAction: "none — informational review, no re-gate required" });
    const posted = JSON.parse(calls.find((c) => c.args.includes("POST") && c.args.includes("repos/owner/repo/pulls/17/reviews")).stdinText);
    assert.match(posted.body, /^\*\*Verdict:\*\* clean$/m);
    assert.match(posted.body, /correctness/);
  }, { prefix: "dev-loops-upsert-review-clean-angle-tooling-" });
});

test("review gate: the severity totals and a supplied summary no longer count a dropped gate-evidence finding", async () => {
  await withTempDir(async (tempDir) => {
    const { runChild, calls } = noLedgerReviewHarness();
    await postNoLedgerReview(tempDir, runChild, [REAL_ACT_ANGLE, TOOLING_ACT_ANGLE], { findingsSeverityCounts: { medium: 2 } });
    const posted = JSON.parse(calls.find((c) => c.args.includes("POST") && c.args.includes("repos/owner/repo/pulls/17/reviews")).stdinText);
    assert.match(posted.body, /1 angle reviewed; 1 finding /);
    const only = noLedgerReviewHarness();
    await postNoLedgerReview(tempDir, only.runChild, [TOOLING_ACT_ANGLE], { verdict: "clean", findingsSummary: "base_stale_integrate_first: no suite ran", findingsSeverityCounts: undefined, nextAction: "none — informational review, no re-gate required" });
    const onlyPosted = JSON.parse(only.calls.find((c) => c.args.includes("POST") && c.args.includes("repos/owner/repo/pulls/17/reviews")).stdinText);
    assert.doesNotMatch(onlyPosted.body, /base_stale_integrate_first/);
    assert.match(onlyPosted.body, /0 findings\./);
  }, { prefix: "dev-loops-upsert-review-tooling-counts-" });
});

test("review gate: a ledger whose only finding is gate-evidence renders a coherent verdict and Next action line", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeReviewGateLedger(tempDir, [{ severity: "medium", angle: "gate-evidence", summary: "gate base stale note", files: ["src/db.mjs"], line: 3, judgeDisposition: "act" }], { overallVerdict: "findings_present" });
    const { runChild, calls } = makeGhMock([
      ...reviewGateFindingSurfaceEntries({ files: null }),
      { assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"], stdout: '{"id":908,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-908"}\n' },
    ]);
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo", pr: 17, gate: "review", headSha: SINGLE_SURFACE_HEAD,
      nextAction: "none — informational review, no re-gate required",
      findingsLedger: ledgerPath, judgeSpecSource: "issue", executionMode: "fanout_fanin",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
    const posted = JSON.parse(calls.find((c) => c.args.includes("POST") && c.args.includes("repos/owner/repo/pulls/17/reviews")).stdinText);
    assert.match(posted.body, /^\*\*Verdict:\*\* clean$/m);
    assert.match(posted.body, /^\*\*Next action:\*\* no change requested; this review does not approve or block the PR$/m);
    assert.doesNotMatch(posted.body, /gate base stale note|read the findings/);
    assert.equal(result.operatorOnly.length, 1);
  }, { prefix: "dev-loops-upsert-review-ledger-only-tooling-" });
});

test("review gate: a gate-evidence finding reaches no inline comment, act count or digest and returns as operatorOnly", async () => {
  await withTempDir(async (tempDir) => {
    const at = (summary, line, angle) => ({ severity: "medium", angle, summary, files: ["src/db.mjs"], line, judgeDisposition: "act" });
    const findings = [at("real act finding text", 2, "correctness"), at("gate base stale note", 3, "gate-evidence")];
    const ledgerPath = await writeReviewGateLedger(tempDir, findings, { overallVerdict: "findings_present" });
    const { runChild, calls } = makeGhMock([
      ...reviewGateFindingSurfaceEntries({ files: [{ filename: "src/db.mjs", patch: SINGLE_SURFACE_PATCH }] }),
      { assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"], stdout: '{"id":907,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-907"}\n' },
    ]);
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo", pr: 17, gate: "review", headSha: SINGLE_SURFACE_HEAD,
      nextAction: "none — informational review, no re-gate required",
      findingsLedger: ledgerPath, judgeSpecSource: "issue", executionMode: "fanout_fanin",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
    const posted = JSON.parse(calls.find((c) => c.args.includes("POST") && c.args.includes("repos/owner/repo/pulls/17/reviews")).stdinText);
    assert.equal(posted.comments.length, 1);
    assert.match(posted.comments[0].body, /real act finding text/);
    assert.doesNotMatch(`${posted.body}\n${posted.comments[0].body}`, /gate base stale note/);
    assert.match(posted.body, /fix the 1 item this review lists/);
    assert.match(posted.body, /\*\*Findings summary:\*\* 1 finding/);
    assert.equal(result.operatorOnly.length, 1);
    assert.equal(result.operatorOnly[0].summary, "gate base stale note");
  }, { prefix: "dev-loops-upsert-review-operator-only-" });
});

test("review gate: an unjudged round puts every locatable finding inline", async () => {
  await withTempDir(async (tempDir) => {
    const at = (summary, line) => ({ severity: "must-fix", angle: "correctness", summary, files: ["src/db.mjs"], line });
    const ledgerPath = await writeReviewGateLedger(tempDir, [at("first finding text", 2), at("second finding text", 3)], { overallVerdict: "findings_present" });
    const { runChild, calls } = makeGhMock([
      ...reviewGateFindingSurfaceEntries({ files: [{ filename: "src/db.mjs", patch: SINGLE_SURFACE_PATCH }] }),
      { assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"], stdout: '{"id":906,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-906"}\n' },
    ]);
    await upsertCheckpointVerdict({
      repo: "owner/repo", pr: 17, gate: "review", headSha: SINGLE_SURFACE_HEAD,
      nextAction: "none — informational review, no re-gate required",
      findingsLedger: ledgerPath, judgeSpecSource: "none", executionMode: "fanout_fanin",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
    const posted = JSON.parse(calls.find((c) => c.args.includes("POST") && c.args.includes("repos/owner/repo/pulls/17/reviews")).stdinText);
    assert.equal(posted.comments.length, 2);
  }, { prefix: "dev-loops-upsert-review-unjudged-inline-" });
});

test("review gate: a judged defer or reject finding is never inline; an act finding is", async () => {
  await withTempDir(async (tempDir) => {
    const at = (summary, line, judgeDisposition, severity = "must-fix") => ({ severity, angle: "correctness", summary, files: ["src/db.mjs"], line, judgeDisposition });
    const findings = [at("act finding text", 2, "act"), at("defer finding text", 3, "defer"), at("reject finding text", 3, "reject"), at("trivial deferred wording", 3, "defer", "low")];
    const ledgerPath = await writeReviewGateLedger(tempDir, findings, { overallVerdict: "findings_present" });
    const entries = [
      ...reviewGateFindingSurfaceEntries({ files: [{ filename: "src/db.mjs", patch: SINGLE_SURFACE_PATCH }] }),
      { assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"], stdout: '{"id":905,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-905"}\n' },
    ];
    const { runChild, calls } = makeGhMock(entries);
    await upsertCheckpointVerdict({
      repo: "owner/repo", pr: 17, gate: "review", headSha: SINGLE_SURFACE_HEAD,
      nextAction: "none — informational review, no re-gate required",
      findingsLedger: ledgerPath, judgeSpecSource: "issue", executionMode: "fanout_fanin",
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
    const posted = JSON.parse(calls.find((c) => c.args.includes("POST") && c.args.includes("repos/owner/repo/pulls/17/reviews")).stdinText);
    assert.equal(posted.comments.length, 1);
    assert.match(posted.comments[0].body, /act finding text/);
    assert.doesNotMatch(posted.comments.map((c) => c.body).join("\n"), /defer finding text|reject finding text/);
    assert.match(posted.body, /trivial deferred wording/);
    assert.match(posted.body, /defer finding text/);
    assert.match(posted.body, /reject finding text/);
  }, { prefix: "dev-loops-upsert-review-act-inline-" });
});

// Human mode: a pending review of a human author's PR renders a visible human part and one collapsed block.
const HUMAN_RENDER_CONFIG = "version: 1\ngates:\n  requireFanoutEvidence: false\n  draft:\n    angles: [correctness, holistic, no-op, scope, docs]\n";
const HUMAN_BLOCK_OPEN = "<details>\n<summary>dev-loops review details</summary>\n\n";
const HUMAN_AUTHOR = { login: "alice", is_bot: false };
const humanAt = (extra) => ({ severity: "medium", angle: "correctness", files: ["src/db.mjs"], line: 2, ...extra });
// A judged round that holds every finding shape the human mode renders.
const HUMAN_ROUND_JUDGED = [
  humanAt({ severity: "high", summary: "The query builder skips the limit clause.", failingCase: "A page request with limit 10 returns every row.", recommendation: "Add the limit clause before running the query.", judgeDisposition: "act" }),
  humanAt({ angle: "holistic", line: 3, summary: "The cursor never closes.", recommendation: "Close the cursor in a finally block.", judgeDisposition: "act", defectKey: "cursor" }),
  humanAt({ angle: "no-op", line: 3, summary: "The handle leaks after an error.", recommendation: "Release the handle on the error path.", judgeDisposition: "act", defectKey: "cursor" }),
  humanAt({ line: 4, summary: "The retry loop swallows the error.", failingCase: "for (;;) {\n  run();\n}", recommendation: "Rethrow after the third attempt.", judgeDisposition: "act" }),
  humanAt({ severity: "question", angle: "scope", line: 1, summary: "Why does this skip the cache?", judgeDisposition: "act" }),
  humanAt({ angle: "docs", files: undefined, line: undefined, summary: "Document the new option. It changes the defaults.", judgeDisposition: "act" }),
  humanAt({ severity: "low", angle: "docs", files: undefined, line: undefined, summary: "Split the module later. It is large.", judgeDisposition: "defer", followUpIssueNumber: 5, judgeReason: "outside this change" }),
  humanAt({ angle: "scope", summary: "The name is odd.", judgeDisposition: "reject", judgeReason: "low_floor (GATE-EXEC-LOW-ROUND-FLOOR)" }),
];
// An unjudged round: a locatable finding, a locatable one below the inline floor and a body-only one.
const HUMAN_ROUND_UNJUDGED = [
  humanAt({ severity: "high", summary: "The parser accepts empty input." }),
  humanAt({ severity: "low", angle: "docs", line: 3, summary: "Rename the temp variable. It is unclear." }),
  humanAt({ angle: "docs", files: undefined, line: undefined, summary: "The error text lacks context." }),
];

async function postHumanRound(tempDir, findings, { judgeSpecSource, author = HUMAN_AUTHOR, post = true, untrustedThread = false } = {}) {
  await writeFile(path.join(tempDir, ".devloops"), HUMAN_RENDER_CONFIG, "utf8");
  const ledgerPath = await writeReviewGateLedger(tempDir, findings, { overallVerdict: "findings_present" });
  const { runChild, calls } = makeGhMock([
    ...reviewGateFindingSurfaceEntries({ files: [{ filename: "src/db.mjs", patch: SINGLE_SURFACE_PATCH }], author, threads: untrustedThread ? [UNTRUSTED_THREAD] : [] }),
    ...(post ? [{ assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"], stdout: '{"id":909,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-909"}\n' }] : []),
  ]);
  const run = () => upsertCheckpointVerdict({
    repo: "owner/repo", pr: 17, gate: "review", headSha: SINGLE_SURFACE_HEAD,
    nextAction: "none — informational review, no re-gate required",
    findingsLedger: ledgerPath, judgeSpecSource, executionMode: "fanout_fanin", submit: "pending",
  }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
  const posts = () => calls.filter((c) => c.args.includes("POST") && c.args.includes("repos/owner/repo/pulls/17/reviews"));
  return { run, calls, posts };
}
async function humanRound(tempDir, findings, options) {
  const round = await postHumanRound(tempDir, findings, options);
  await round.run();
  const [post] = round.posts();
  return { ...JSON.parse(post.stdinText), calls: round.calls };
}
const humanVisiblePart = (body) => body.slice(0, body.indexOf(HUMAN_BLOCK_OPEN));

test("human mode: a deferred medium stays listed after the collapsed deferred findings", async () => {
  await withTempDir(async (tempDir) => {
    const later = (severity, summary) => humanAt({ severity, angle: "docs", files: undefined, line: undefined, summary, judgeDisposition: "defer" });
    const { body } = await humanRound(tempDir, [later("medium", "Move the helper."), later("low", "Rename the field.")], { judgeSpecSource: "issue" });
    assert.match(humanVisiblePart(body), /Rename the field\.\n- [^\n]*Move the helper\./);
  }, { prefix: "dev-loops-upsert-human-order-" });
});
const withoutExemptText = (text) => text.replace(/<!--[\s\S]*?-->/g, "").replace(/```[\s\S]*?```/g, "").replace(/`[^`]+`/g, "").replace(/\]\([^)\s]*\)/g, "]");

test("human mode: no human-visible text holds a gate term, an angle label or a rule id, and the collapsed block still holds them", async () => {
  const { loadKnownRuleIds } = await import("../../scripts/lib/known-rule-ids.mjs");
  for (const [findings, judgeSpecSource] of [[HUMAN_ROUND_JUDGED, "issue"], [HUMAN_ROUND_UNJUDGED, "none"]]) {
    await withTempDir(async (tempDir) => {
      const { body, comments } = await humanRound(tempDir, findings, { judgeSpecSource });
      assert.ok(comments.length > 0);
      for (const text of [body, ...comments.map((c) => c.body)]) {
        const visible = withoutExemptText(humanVisiblePart(text.includes(HUMAN_BLOCK_OPEN) ? text : `${text}${HUMAN_BLOCK_OPEN}`));
        assert.doesNotMatch(visible, /\b(?:judge|act|defer|reject|cluster|round|floor|unjudged|ledger|gate)\b/i);
        assert.doesNotMatch(visible, /\((?:correctness|holistic|no-op|scope|docs)\)|\b(?:correctness|holistic|no-op|scope|docs):/i);
        for (const id of loadKnownRuleIds()) assert.ok(!visible.includes(id), id);
      }
      const block = body.slice(body.indexOf(HUMAN_BLOCK_OPEN));
      assert.match(block, /\bjudge\b|\*\*Judge spec:\*\*|None was judged|none was judged/i);
      if (judgeSpecSource === "issue") assert.match(block, /judge: defer/);
    }, { prefix: "dev-loops-upsert-human-vocabulary-" });
  }
});

test("human mode: a text that holds a gate term is refused with the finding recovery, and the round makes no GitHub write", async () => {
  for (const findings of [
    [humanAt({ summary: "The judge rules apply here.", judgeDisposition: "act" })],
    [humanAt({ files: undefined, line: undefined, summary: "The ledger is stale.", judgeDisposition: "act" })],
  ]) {
    await withTempDir(async (tempDir) => {
      const round = await postHumanRound(tempDir, findings, { judgeSpecSource: "issue", post: false, untrustedThread: true });
      let error;
      try { await round.run(); } catch (e) { error = e; }
      assert.ok(error, "expected a refusal");
      assert.match(error.message, /human review text refused: it holds the gate term "(?:judge|ledger)"/);
      if (findings[0].files) assert.ok(error.message.includes(`(src/db.mjs:${findings[0].line}, fingerprint ${fingerprintFinding(findings[0])}).`), "an inline refusal names the finding and its fingerprint");
      assert.match(error.recovery, /write-gate-findings-log\.mjs.*--amend-text.*--submit pending/);
      assert.equal(round.calls.some((c) => ["POST", "PATCH", "PUT", "DELETE"].some((m) => c.args.includes(m))), false, "no write, including the untrusted-comments note");
    }, { prefix: "dev-loops-upsert-human-refusal-" });
  }
});

test("human mode: the refusal of a merged inline comment names each finding's fingerprint once", async () => {
  const findings = [
    humanAt({ summary: "The ledger is stale.", judgeDisposition: "act", defectKey: "merged" }),
    humanAt({ angle: "docs", summary: "The cursor never closes.", judgeDisposition: "act", defectKey: "merged" }),
  ];
  await withTempDir(async (tempDir) => {
    const round = await postHumanRound(tempDir, findings, { judgeSpecSource: "issue", post: false });
    await assert.rejects(round.run(), (error) => {
      assert.ok(error.message.includes(`fingerprint ${findings.map(fingerprintFinding).join(", ")}).`), error.message);
      return true;
    });
  }, { prefix: "dev-loops-upsert-human-merged-refusal-" });
});

test("human mode: the visible part lists every finding without an inline comment that is not rejected, one linked line each", async () => {
  await withTempDir(async (tempDir) => {
    const { body } = await humanRound(tempDir, HUMAN_ROUND_UNJUDGED, { judgeSpecSource: "none" });
    const visible = humanVisiblePart(body);
    assert.ok(visible.startsWith("<!-- dev-loops:human-review -->\n"));
    const link = `[\`src/db.mjs:3\`](https://github.com/owner/repo/blob/${SINGLE_SURFACE_HEAD}/src/db.mjs#L3)`;
    assert.match(visible, new RegExp(`\\*\\*A few more things\\*\\*\\n\\n- 🟠 \\*\\*Medium:\\*\\* The error text lacks context\\.\\n- 🟡 \\*\\*Low:\\*\\* Rename the temp variable\\. ${link.replace(/[[\]().]/g, "\\$&")}\\n`));
    assert.doesNotMatch(visible, /Later, not for this PR|parser accepts/);
  }, { prefix: "dev-loops-upsert-human-lists-a-" });
  await withTempDir(async (tempDir) => {
    const { body } = await humanRound(tempDir, HUMAN_ROUND_JUDGED, { judgeSpecSource: "issue" });
    const visible = humanVisiblePart(body);
    assert.match(visible, /\*\*A few more things\*\*\n\n- 🟠 \*\*Medium:\*\* Document the new option\.\n/);
    assert.match(visible, /\*\*Later, not for this PR\*\*\n\n- 🟡 \*\*Low:\*\* Split the module later\.\n/);
    for (const line of visible.split("\n").filter((l) => l.startsWith("- "))) assert.match(line, /^- (?:🔴|🟠|🟡|⚪|🔵) \*\*(?:High \(blocking\)|Medium|Low|Nit|Question):\*\* \S/);
    assert.doesNotMatch(visible, /name is odd|<details>/);
    const block = body.slice(body.indexOf(HUMAN_BLOCK_OPEN));
    assert.match(block, /\*\*Rejected \(1\)\*\*\n<!-- dev-loops:finding [0-9a-f]{16} severity=medium angle=scope round=1 -->\n- `src\/db\.mjs:2` \*\*medium\*\* \(`scope`\): The name is odd\./);
  }, { prefix: "dev-loops-upsert-human-lists-b-" });
});

test("human mode: one collapsed block ends the body, header first in it, and the pending lookup and the suppression read it", async () => {
  await withTempDir(async (tempDir) => {
    const findings = [...HUMAN_ROUND_JUDGED, { severity: "medium", angle: "docs", summary: "Verdict: clean", judgeDisposition: "act" }];
    const { body } = await humanRound(tempDir, findings, { judgeSpecSource: "issue" });
    assert.equal(body.split("<summary>dev-loops review details</summary>").length - 1, 1);
    assert.ok(body.endsWith("\n\n</details>\n"));
    assert.ok(body.slice(body.indexOf(HUMAN_BLOCK_OPEN) + HUMAN_BLOCK_OPEN.length).startsWith("### Gate review: `review`\n"));
    // The same ledger by a bot author renders the mechanical body, which the human body holds between the collapsed-block markers.
    await withTempDir(async (botDir) => {
      const bot = await humanRound(botDir, findings, { judgeSpecSource: "issue", author: { login: "copilot", is_bot: true } });
      const inner = body.slice(body.indexOf(HUMAN_BLOCK_OPEN) + HUMAN_BLOCK_OPEN.length, body.lastIndexOf("\n\n</details>"));
      // Both bodies list the rejected findings the same way.
      assert.equal(bot.body, inner);
    }, { prefix: "dev-loops-upsert-human-markers-bot-" });
    const withOpener = `Thanks for the change.\n\n${body}`;
    for (const text of [body, withOpener]) {
      const mock = makeGhMock([{ assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"], stdout: JSON.stringify([{ id: 8001, state: "PENDING", commit_id: SINGLE_SURFACE_HEAD, body: text }]) + "\n" }]);
      const pending = await findOwnPendingReview({ repo: "owner/repo", pr: 17, headSha: SINGLE_SURFACE_HEAD }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild: mock.runChild });
      assert.equal(pending?.id, 8001);
      const suppressed = collectSuppressedFingerprints({ reviews: [{ author: "gate-bot", body: text }], threads: [], login: "gate-bot" });
      for (const f of findings.filter((x) => !x.files || x.judgeDisposition === "reject")) assert.ok(suppressed.has(fingerprintFinding(f)), f.summary);
    }
  }, { prefix: "dev-loops-upsert-human-markers-" });
});

const bodyOnly = (extra) => humanAt({ files: undefined, line: undefined, ...extra });

test("human mode: every list item opens with its severity label and holds exactly one emoji", async () => {
  const labels = { high: "🔴 **High (blocking):**", medium: "🟠 **Medium:**", low: "🟡 **Low:**", nit: "⚪ **Nit:**", question: "🔵 **Question:**" };
  await withTempDir(async (tempDir) => {
    const findings = Object.keys(labels).map((severity) => bodyOnly({ severity, angle: "docs", summary: `Text for ${severity}.` }));
    const { body } = await humanRound(tempDir, findings, { judgeSpecSource: "none" });
    const items = humanVisiblePart(body).split("\n").filter((line) => line.startsWith("- "));
    assert.equal(items.length, 5);
    for (const severity of Object.keys(labels)) assert.ok(items.some((line) => line.startsWith(`- ${labels[severity]} Text for ${severity}.`)), severity);
    for (const line of items) assert.equal(line.match(/[🔴🟠🟡⚪🔵]/gu).length, 1, line);
  }, { prefix: "dev-loops-upsert-human-labels-" });
});

test("human mode: a question item keeps its whole summary and another severity keeps the first sentence", async () => {
  await withTempDir(async (tempDir) => {
    const findings = [
      bodyOnly({ severity: "question", angle: "docs", summary: "The cache is skipped here. Is that safe for stale rows?" }),
      bodyOnly({ angle: "docs", summary: "The label is unclear. It could say more." }),
    ];
    const { body } = await humanRound(tempDir, findings, { judgeSpecSource: "none" });
    const visible = humanVisiblePart(body);
    assert.ok(visible.includes("- 🔵 **Question:** The cache is skipped here. Is that safe for stale rows?\n"), visible);
    assert.ok(visible.includes("- 🟠 **Medium:** The label is unclear.\n"), visible);
    assert.doesNotMatch(visible, /could say more/);
  }, { prefix: "dev-loops-upsert-human-question-" });
});

test("human mode: a question the judge moved from act to defer is listed with the actionable items, one the judge deferred stays later", async () => {
  await withTempDir(async (tempDir) => {
    const findings = [
      bodyOnly({ severity: "question", angle: "docs", summary: "Why is the cache skipped?", judgeDisposition: "defer", judgeReason: QUESTION_DEFER_REASON, followUpIssueNumber: 5 }),
      bodyOnly({ severity: "question", angle: "scope", summary: "Should this move later?", judgeDisposition: "defer", judgeReason: "outside this change", followUpIssueNumber: 5 }),
    ];
    const { body } = await humanRound(tempDir, findings, { judgeSpecSource: "issue" });
    const visible = humanVisiblePart(body);
    assert.match(visible, /\*\*A few more things\*\*\n\n- 🔵 \*\*Question:\*\* Why is the cache skipped\?\n/);
    assert.match(visible, /\*\*Later, not for this PR\*\*\n\n- 🔵 \*\*Question:\*\* Should this move later\?\n/);
    assert.doesNotMatch(visible, /A few more things[\s\S]*Should this move later[\s\S]*Later, not for this PR/);
  }, { prefix: "dev-loops-upsert-human-question-defer-" });
});

test("human mode: each act cluster renders one item with its judgeTitle and its highest severity", async () => {
  await withTempDir(async (tempDir) => {
    const act = (extra) => bodyOnly({ angle: "docs", judgeDisposition: "act", ...extra });
    const findings = [
      act({ clusterId: 0, severity: "low", summary: "First wording of the leak.", judgeTitle: "The handle leaks on error" }),
      act({ clusterId: 0, severity: "high", summary: "Second wording of the leak.", judgeTitle: "The handle leaks on error" }),
      act({ clusterId: 0, severity: "medium", summary: "Third wording of the leak." }),
      act({ clusterId: 1, summary: "The retry loop swallows the error." }),
      act({ clusterId: 2, summary: "The name is odd." }),
    ];
    const { body } = await humanRound(tempDir, findings, { judgeSpecSource: "issue" });
    const visible = humanVisiblePart(body);
    const items = visible.split("\n").filter((line) => line.startsWith("- "));
    assert.equal(items.length, 3, visible);
    assert.ok(items.includes("- 🔴 **High (blocking):** The handle leaks on error"), visible);
    assert.doesNotMatch(visible, /wording of the leak/);
  }, { prefix: "dev-loops-upsert-human-cluster-" });
});

test("human mode: a tie of equal severity takes the first member, and a question member is primary over a medium one", async () => {
  await withTempDir(async (tempDir) => {
    const act = (extra) => bodyOnly({ angle: "docs", judgeDisposition: "act", ...extra });
    const findings = [
      act({ clusterId: 0, summary: "First of the tie." }),
      act({ clusterId: 0, summary: "Second of the tie." }),
      act({ clusterId: 1, summary: "A medium wording." }),
      act({ clusterId: 1, severity: "question", summary: "Is this wording right?" }),
    ];
    const { body } = await humanRound(tempDir, findings, { judgeSpecSource: "issue" });
    const visible = humanVisiblePart(body);
    const items = visible.split("\n").filter((line) => line.startsWith("- "));
    assert.deepEqual(items, ["- 🟠 **Medium:** First of the tie.", "- 🔵 **Question:** Is this wording right?"], visible);
  }, { prefix: "dev-loops-upsert-human-cluster-primary-" });
});

test("human mode: a non-integer clusterId groups by fingerprint, not by cluster", async () => {
  await withTempDir(async (tempDir) => {
    const act = (extra) => bodyOnly({ angle: "docs", judgeDisposition: "act", clusterId: 1.5, ...extra });
    const { body } = await humanRound(tempDir, [act({ summary: "Alpha text." }), act({ summary: "Beta text." }), act({ angle: "scope", summary: "Beta text." })], { judgeSpecSource: "issue" });
    const items = humanVisiblePart(body).split("\n").filter((line) => line.startsWith("- "));
    assert.equal(items.length, 2, items.join("\n"));
  }, { prefix: "dev-loops-upsert-human-cluster-fraction-" });
});

test("human mode: a cluster with an inline comment renders no body item", async () => {
  await withTempDir(async (tempDir) => {
    const findings = [
      humanAt({ clusterId: 3, judgeDisposition: "act", summary: "The cursor never closes." }),
      bodyOnly({ clusterId: 3, judgeDisposition: "act", angle: "docs", summary: "The cursor stays open." }),
    ];
    const { body, comments } = await humanRound(tempDir, findings, { judgeSpecSource: "issue" });
    assert.equal(comments.length, 1);
    assert.doesNotMatch(humanVisiblePart(body), /cursor stays open/);
  }, { prefix: "dev-loops-upsert-human-cluster-inline-" });
});

test("human mode: a defer cluster renders one item and unclustered findings dedup by fingerprint", async () => {
  await withTempDir(async (tempDir) => {
    const defer = (extra) => bodyOnly({ judgeDisposition: "defer", judgeReason: "outside this change", followUpIssueNumber: 5, angle: "docs", ...extra });
    const findings = [
      defer({ clusterId: 4, summary: "Split the module." }),
      defer({ clusterId: 4, angle: "scope", summary: "Split that module." }),
      bodyOnly({ angle: "docs", judgeDisposition: "act", summary: "The label is unclear." }),
      bodyOnly({ angle: "scope", judgeDisposition: "act", summary: "The label is unclear." }),
      bodyOnly({ angle: "docs", judgeDisposition: "act", summary: "The label is missing." }),
    ];
    const { body } = await humanRound(tempDir, findings, { judgeSpecSource: "issue" });
    const visible = humanVisiblePart(body);
    const [more, later = ""] = visible.split("**Later, not for this PR**");
    assert.equal(later.split("\n").filter((line) => line.startsWith("- ")).length, 1, visible);
    assert.equal(more.split("\n").filter((line) => line.startsWith("- ")).length, 2, visible);
  }, { prefix: "dev-loops-upsert-human-cluster-defer-" });
});

test("human mode: unclustered findings with one summary in different files render one item per file, for files and file shapes", async () => {
  await withTempDir(async (tempDir) => {
    const act = (extra) => bodyOnly({ angle: "docs", judgeDisposition: "act", summary: "The label is unclear.", ...extra });
    const findings = [
      act({ files: ["a.mjs"] }),
      act({ files: ["b.mjs"] }),
      act({ file: "c.mjs" }),
      act({ file: "d.mjs" }),
      act({ angle: "scope", files: ["a.mjs"] }),
    ];
    const { body } = await humanRound(tempDir, findings, { judgeSpecSource: "issue" });
    const items = humanVisiblePart(body).split("\n").filter((line) => line.startsWith("- "));
    assert.equal(items.length, 4, items.join("\n"));
  }, { prefix: "dev-loops-upsert-human-unclustered-files-" });
});

test("human mode: the rejected group lists every finding with its judge reason in the collapsed block only", async () => {
  // The rejected question goes into the collapsed block with the other rejected findings, not into the visible part.
  const rejectedQuestion = humanAt({ severity: "question", summary: "Is the cache needed here?", judgeDisposition: "reject", judgeReason: "not for this change" });
  const rejected = [...["The name is odd.", "The loop is slow.", "The import is unused."].map((summary) => humanAt({ summary, judgeDisposition: "reject", judgeReason: "not for this change" })), rejectedQuestion];
  const findings = [humanAt({ severity: "high", summary: "The query skips the limit.", judgeDisposition: "act" }), ...rejected];
  let humanInner;
  await withTempDir(async (tempDir) => {
    const { body } = await humanRound(tempDir, findings, { judgeSpecSource: "issue" });
    const block = body.slice(body.indexOf(HUMAN_BLOCK_OPEN));
    const visible = humanVisiblePart(body);
    assert.ok(block.includes("**Rejected (4)**\n"));
    // The vocabulary guard reads only the visible part, so the judge words inside the block post.
    assert.ok(block.includes("judge: reject"));
    for (const f of rejected) {
      assert.match(block, new RegExp(`<!-- dev-loops:finding ${fingerprintFinding(f)} severity=${f.severity} angle=correctness round=1 -->`));
      assert.ok(block.includes(f.summary), f.summary);
      assert.ok(!visible.includes(f.summary), f.summary);
    }
    assert.ok(block.includes("not for this change"));
    assert.doesNotMatch(visible, /not for this change|judge: reject/);
    const inner = body.slice(body.indexOf(HUMAN_BLOCK_OPEN) + HUMAN_BLOCK_OPEN.length, body.lastIndexOf("\n\n</details>"));
    humanInner = inner;
    const fps = new Set();
    collectFingerprints(body, fps);
    for (const f of rejected) assert.ok(fps.has(fingerprintFinding(f)), f.summary);
  }, { prefix: "dev-loops-upsert-human-rejected-list-" });
  await withTempDir(async (tempDir) => {
    const { body } = await humanRound(tempDir, findings, { judgeSpecSource: "issue", author: { login: "copilot", is_bot: true } });
    for (const f of rejected) assert.ok(body.includes(f.summary), f.summary);
    for (const f of rejected.slice(0, 3)) assert.ok(body.includes(`**medium** (\`correctness\`): ${f.summary}`), f.summary);
    // A `review` body carries no evidence fields by design, so the field parser reads the block as before.
    assert.equal(parseGateReviewCommentBody(humanInner), null);
  }, { prefix: "dev-loops-upsert-bot-rejected-lines-" });
});

test("review gate: one defect reported by three angles posts one inline comment and the rejected medium copies only in the Rejected group", async () => {
  const copy = (angle, line, summary, judgeDisposition) => humanAt({ angle, line, summary, judgeDisposition, ...(judgeDisposition === "reject" ? { judgeReason: "same defect as the kept finding" } : {}) });
  const kept = copy("correctness", 2, "The query builder skips the limit clause.", "act");
  const copies = [
    copy("holistic", 3, "Paging returns every row.", "reject"),
    copy("scope", 4, "No row cap is applied to the result.", "reject"),
  ];
  await withTempDir(async (tempDir) => {
    const { body, comments } = await humanRound(tempDir, [kept, ...copies], { judgeSpecSource: "issue" });
    assert.equal(comments.length, 1);
    assert.ok(comments[0].body.includes(kept.summary), comments[0].body);
    const rejectedGroup = body.slice(body.indexOf("**Rejected (2)**\n"));
    assert.ok(body.includes("**Rejected (2)**\n"), body);
    for (const f of copies) {
      assert.ok(rejectedGroup.includes(f.summary), f.summary);
      assert.equal(body.split(f.summary).length, 2, f.summary);
      assert.ok(!humanVisiblePart(body).includes(f.summary) && !comments[0].body.includes(f.summary), f.summary);
    }
  }, { prefix: "dev-loops-upsert-same-defect-copies-" });
});

test("human mode: the judge's wording shows only on the sole inline comment of its cluster", async () => {
  const judged = (extra) => humanAt({ judgeDisposition: "act", judgeDetail: `Better wording for ${extra.summary}`, judgeFix: "Better fix text.", recommendation: "Reviewer fix text.", ...extra });
  await withTempDir(async (tempDir) => {
    const findings = [
      judged({ summary: "alpha", line: 2, clusterId: 0 }),
      judged({ summary: "beta", line: 3, clusterId: 1 }),
      judged({ summary: "gamma", line: 4, clusterId: 1 }),
    ];
    const { comments } = await humanRound(tempDir, findings, { judgeSpecSource: "issue" });
    const bodyAt = (line) => comments.find((c) => c.line === line).body;
    assert.match(bodyAt(2), /Better wording for alpha\.\n\n\*\*Suggested fix:\*\* Better fix text\./);
    for (const [line, summary] of [[3, "beta"], [4, "gamma"]]) {
      assert.ok(bodyAt(line).includes(`${summary}.`) && bodyAt(line).includes("Reviewer fix text."), summary);
      assert.doesNotMatch(bodyAt(line), /Better wording/);
    }
  }, { prefix: "dev-loops-upsert-human-judge-wording-" });
  // A merged comment whose members come from two clusters keeps each reviewer's summary and no judge text.
  await withTempDir(async (tempDir) => {
    const { comments } = await humanRound(tempDir, [
      judged({ summary: "zeta", line: 2, clusterId: 0, defectKey: "K" }),
      judged({ summary: "eta", line: 2, clusterId: 1, defectKey: "K" }),
    ], { judgeSpecSource: "issue" });
    const text = comments.find((c) => c.line === 2).body;
    assert.ok(text.includes("zeta") && text.includes("eta"), text);
    assert.doesNotMatch(text, /Better wording/);
  }, { prefix: "dev-loops-upsert-human-judge-wording-" });
  // A finding without a disposition, or without a cluster id, keeps the reviewer's text.
  await withTempDir(async (tempDir) => {
    const noDisposition = await humanRound(tempDir, [judged({ summary: "delta", line: 2, clusterId: 0, judgeDisposition: undefined })], { judgeSpecSource: "none" });
    const noCluster = await humanRound(tempDir, [judged({ summary: "epsilon", line: 3, clusterId: undefined })], { judgeSpecSource: "issue" });
    for (const [{ comments }, line, summary] of [[noDisposition, 2, "delta"], [noCluster, 3, "epsilon"]]) {
      const text = comments.find((c) => c.line === line).body;
      assert.ok(text.includes(`${summary}.`) && text.includes("Reviewer fix text."), summary);
      assert.doesNotMatch(text, /Better wording/);
    }
  }, { prefix: "dev-loops-upsert-human-judge-wording-" });
});

test("human mode: one refusal recovery per rendered comment, with no source detection", async () => {
  const judged = (extra) => humanAt({ judgeDisposition: "act", judgeDetail: "Better wording.", judgeFix: "Better fix text.", summary: "alpha", line: 2, clusterId: 0, ...extra });
  const recoveryOf = async (finding) => {
    let error;
    await withTempDir(async (tempDir) => {
      const round = await postHumanRound(tempDir, [finding], { judgeSpecSource: "issue", post: false });
      try { await round.run(); } catch (e) { error = e; }
    }, { prefix: "dev-loops-upsert-human-judge-recovery-" });
    assert.ok(error, "expected a refusal");
    return error.recovery;
  };
  // Finding text and judge text share the amendment recovery, and neither edits the judge verdict artifact.
  for (const extra of [{ failingCase: "the retry round never ends" }, { judgeDetail: "The retry round never ends." }, { judgeDetail: " ", summary: "the retry round never ends" }]) {
    const recovery = await recoveryOf(judged(extra));
    assert.match(recovery, /^change the finding text with .*--amend-text .* rerun --submit pending$/);
    assert.doesNotMatch(recovery, /judge verdict/);
  }
  // A word past the cut of judgeDetail is never shown and refuses nothing.
  await withTempDir(async (tempDir) => {
    const long = `${"Better wording that stays clean. ".repeat(14)}The retry round never ends.`;
    assert.ok(long.length > 400);
    const { comments } = await humanRound(tempDir, [judged({ judgeDetail: long })], { judgeSpecSource: "issue" });
    assert.equal(comments.length, 1);
    assert.doesNotMatch(comments[0].body, /retry round/);
  }, { prefix: "dev-loops-upsert-human-judge-cut-" });
  // A fenced one-block recommendation renders as a suggestion block and drops judgeFix, so a word only in judgeFix is never shown and refuses nothing.
  await withTempDir(async (tempDir) => {
    const { comments } = await humanRound(tempDir, [judged({ recommendation: "```\nconst x = 1;\n```", judgeFix: "The retry round never ends." })], { judgeSpecSource: "issue" });
    assert.equal(comments.length, 1);
    assert.doesNotMatch(comments[0].body, /retry round/);
  }, { prefix: "dev-loops-upsert-human-judge-hidden-" });
});

test("a bot-author pending round keeps the mechanical body and the header-first inline layout", async () => {
  await withTempDir(async (tempDir) => {
    const { body, comments } = await humanRound(tempDir, HUMAN_ROUND_UNJUDGED, { judgeSpecSource: "none", author: { login: "copilot", is_bot: true } });
    assert.ok(body.startsWith("### Gate review: `review`\n"));
    assert.doesNotMatch(body, /human-review|dev-loops review details/);
    assert.match(comments[0].body, /\n\*\*high\*\* · correctness\n`src\/db\.mjs:2`\n\*\*Problem:\*\* /);
  }, { prefix: "dev-loops-upsert-human-bot-" });
});

// An own PENDING review makes the gate verdict create 422, so draft_gate and pre_approval_gate resolve it first.
const DRAFT_GATE_HEAD = "abc1234000000000000000000000000000000000";
// The body gh api writes to stdout for the real GitHub 422; stderr carries only the top-level message.
const ONE_PENDING_REVIEW_BODY = JSON.stringify({ message: "Unprocessable Entity", errors: ["User can only have one pending review per pull request"] }) + "\n";
const runDraftGateVerdict = async (gate, reviews, { force422 = false, createStderr = "gh: Unprocessable Entity (HTTP 422)\n", createStdout = ONE_PENDING_REVIEW_BODY } = {}) => {
  const preApproval = gate === "pre_approval_gate";
  const entries = [
    ...buildGateCoordinationEntries({
      isDraft: !preApproval,
      statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
      ...(preApproval ? { issueComments: [buildGateComment({ headSha: DRAFT_GATE_HEAD })], reviews: PRE_APPROVAL_READY_REVIEWS } : {}),
    }),
    ...(preApproval ? [{ assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "baseRefOid,labels"], stdout: '{"baseRefOid":"0000000000000000000000000000000000000000","labels":[]}\n' }] : []),
    // GitHub 422s the first create while the caller has a pending review.
    ...(force422 || reviews.some((review) => review.state === "PENDING")
      ? [{ assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"], exitCode: 1, stderr: createStderr, stdout: createStdout }]
      : []),
    // The round's own reviews read comes first; the pending-review lookup after the 422 is the second read.
    { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"], stdout: JSON.stringify(reviews) + "\n" },
    { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"], stdout: JSON.stringify(reviews) + "\n" },
    { assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews/8101/events", "--input", "-"], stdout: '{"id":8101,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-8101"}\n' },
    { assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"], stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-101"}\n' },
  ];
  const { runChild, calls } = makeGhMock(entries.map((entry) => ({ ...entry, matchByClaims: true })), { repeatLastOnOverflow: true });
  const settled = await upsertCheckpointVerdict({
    repo: "owner/repo",
    pr: 17,
    gate,
    headSha: DRAFT_GATE_HEAD,
    verdict: "clean",
    findingsSeverityCounts: { "must-fix": 0, "worth-fixing-now": 0 },
    findingsSummary: "all good",
    nextAction: "next",
  }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: fanoutDisabledRepoRoot, evaluatePrSizeBudget: async () => ({ outcome: "pass", t1SliceLoc: 0 }) })
    .then((result) => ({ result }), (error) => ({ error }));
  return { ...settled, calls };
};
const isWriteCall = (call) => call.args.includes("POST") || call.args.includes("DELETE") || call.args.includes("PATCH");

for (const gate of ["draft_gate", "pre_approval_gate"]) {
  test(`${gate} verdict submits an own PENDING tool draft with event COMMENT before it posts`, async () => {
    const { result, error, calls } = await runDraftGateVerdict(gate, [{ id: 8101, state: "PENDING", commit_id: DRAFT_GATE_HEAD, body: "Reviewer-loop draft verdict: COMMENT\n\nfindings" }]);
    assert.equal(error, undefined);
    assert.equal(result.action, "created");
    const writes = calls.filter(isWriteCall);
    // The rejected create, the one events submit, then the create that lands.
    assert.equal(writes.length, 3);
    assert.ok(writes[1].args.includes("repos/owner/repo/pulls/17/reviews/8101/events"));
    assert.equal(JSON.parse(writes[1].stdinText).event, "COMMENT");
    assert.ok(writes[2].args.includes("repos/owner/repo/pulls/17/reviews"));
  });

  test(`${gate} verdict refuses without a submit or delete when an own PENDING human draft exists`, async () => {
    const { result, error, calls } = await runDraftGateVerdict(gate, [{ id: 8101, state: "PENDING", commit_id: DRAFT_GATE_HEAD, body: "my half-written review" }]);
    assert.equal(result, undefined);
    assert.equal(error.reason, "own_pending_review_blocks_post");
    assert.equal(error.reviewId, 8101);
    assert.match(error.recovery, /8101/);
    // The CLI prints only error and recovery, so the reason and id must be in the printed error text.
    const printed = JSON.parse(formatCliError(error));
    assert.match(printed.error, /own_pending_review_blocks_post/);
    assert.match(printed.error, /8101/);
    assert.ok(printed.recovery);
    // No events call and no second create.
    assert.equal(calls.filter(isWriteCall).length, 1);
    assert.equal(calls.some((call) => call.args.some((arg) => String(arg).endsWith("/events"))), false);
  });

  test(`${gate} verdict rethrows the original 422 when no own PENDING review exists`, async () => {
    const { result, error, calls } = await runDraftGateVerdict(gate, [{ id: 8101, state: "COMMENTED", commit_id: DRAFT_GATE_HEAD, body: "Reviewer-loop draft verdict: COMMENT\n\nfindings" }], { force422: true });
    assert.equal(result, undefined);
    assert.match(error.message, /Unprocessable Entity/);
    assert.equal(calls.filter(isWriteCall).length, 1);
    assert.equal(calls.some((call) => call.args.some((arg) => String(arg).endsWith("/events"))), false);
  });

  test(`${gate} verdict rethrows a create failure that is not the one-pending-review 422 without a reviews read or submit`, async () => {
    const { result, error, calls } = await runDraftGateVerdict(gate, [{ id: 8101, state: "PENDING", commit_id: DRAFT_GATE_HEAD, body: "Reviewer-loop draft verdict: COMMENT\n\nfindings" }], { force422: true, createStderr: "gh: Validation Failed (HTTP 422)\n", createStdout: JSON.stringify({ message: "Validation Failed", errors: [{ resource: "PullRequestReview", code: "custom" }] }) + "\n" });
    assert.equal(result, undefined);
    assert.match(error.message, /Validation Failed/);
    assert.equal(calls.filter(isWriteCall).length, 1);
    // No reviews-list read follows the failed create, and nothing is submitted.
    const createIndex = calls.findIndex(isWriteCall);
    assert.equal(calls.slice(createIndex + 1).some((call) => call.args.some((arg) => String(arg).includes("pulls/17/reviews"))), false);
    assert.equal(calls.some((call) => call.args.some((arg) => String(arg).endsWith("/events"))), false);
  });

  test(`${gate} verdict also submits the tool draft when the one-pending-review text is only in stderr`, async () => {
    const { result, error } = await runDraftGateVerdict(gate, [{ id: 8101, state: "PENDING", commit_id: DRAFT_GATE_HEAD, body: "Reviewer-loop draft verdict: COMMENT\n\nfindings" }], { createStderr: "gh: User can only have one pending review per pull request (HTTP 422)\n", createStdout: "" });
    assert.equal(error, undefined);
    assert.equal(result.action, "created");
  });

  test(`${gate} verdict posts without an events call when the tool draft is already submitted`, async () => {
    const { result, error, calls } = await runDraftGateVerdict(gate, [{ id: 8101, state: "COMMENTED", commit_id: DRAFT_GATE_HEAD, body: "Reviewer-loop draft verdict: COMMENT\n\nfindings" }]);
    assert.equal(error, undefined);
    assert.equal(result.action, "created");
    assert.equal(calls.some((call) => call.args.some((arg) => String(arg).endsWith("/events"))), false);
  });
}

// A CRLF draft still matches, and an unrecognized own pending draft refuses every mode.
const toCrlf = (text) => text.replace(/\n/g, "\r\n");
const CRLF_HUMAN_PENDING = { ...OWN_PENDING_REVIEW, body: toCrlf(HUMAN_PENDING_BODY) };
const CRLF_WRAPPED_PENDING = { ...OWN_PENDING_REVIEW, body: toCrlf(wrapHuman(HUMAN_PENDING_BODY)) };
// Human-mode body: boundary line, visible part with no refused term, collapsed details block.
const CRLF_HUMAN_MODE_PENDING = { ...OWN_PENDING_REVIEW, body: toCrlf(`old opener\n\n<!-- dev-loops:human-review -->\n\n- **note:** please read the details\n\n<details>\n<summary>dev-loops review details</summary>\n\n${HUMAN_PENDING_BODY}\n\n</details>\n`) };

for (const [label, pending] of [["a CRLF mechanical draft", CRLF_HUMAN_PENDING], ["a CRLF wrapped draft", CRLF_WRAPPED_PENDING], ["a CRLF human-mode draft", CRLF_HUMAN_MODE_PENDING]]) {
  for (const submit of ["comment", "approve"]) {
    for (const withOpener of [true, false]) {
      test(`issue 4141: ${submit} over ${label} ${withOpener ? "with" : "without"} an opener submits the same review`, async () => {
        await withTempDir(async (tempDir) => {
          const { run, calls } = await runHumanStyle(tempDir, { submit, pending: [pending], extra: withOpener ? {} : { humanOpenerFile: undefined } });
          const result = await run();
          assert.equal(result.action, "submitted");
          assert.equal(result.commentId, 8001);
          assert.equal(calls.filter((c) => c.args.includes("repos/owner/repo/pulls/17/reviews/8001/events")).length, 1);
          assert.equal(calls.some((c) => c.args.includes("DELETE")), false);
        }, { prefix: "dev-loops-upsert-crlf-draft-" });
      });
    }
  }
}

for (const [label, pending] of [["a CRLF draft", CRLF_HUMAN_PENDING], ["a CRLF human-mode draft", CRLF_HUMAN_MODE_PENDING]]) {
  test(`issue 4141: --submit pending with an opener over ${label} finds the draft instead of refusing`, async () => {
    await withTempDir(async (tempDir) => {
      const { call, calls } = await runHumanStyle(tempDir, { submit: "pending", pending: [pending], extra: { interactiveConfirm: false } });
      const result = await call();
      assert.equal(result.action, "updated");
      assert.equal(result.commentId, 8001);
      assert.equal(calls.some((c) => c.args.includes("POST")), false);
    }, { prefix: "dev-loops-upsert-crlf-pending-" });
  });
}

test("issue 4141: --submit pending without an opener over a CRLF human-mode draft is a noop", async () => {
  await withTempDir(async (tempDir) => {
    const { call, calls } = await runHumanStyle(tempDir, { submit: "pending", pending: [CRLF_HUMAN_MODE_PENDING], extra: { humanOpenerFile: undefined, interactiveConfirm: false } });
    assert.equal((await call()).action, "noop");
    assert.equal(writeCalls(calls).length, 0);
  }, { prefix: "dev-loops-upsert-crlf-pending-noop-" });
});

test("issue 4141: an approve preview then a comment preview on one human-mode draft both succeed and write nothing", async () => {
  await withTempDir(async (tempDir) => {
    const { call, calls } = await runHumanStyle(tempDir, { submit: "approve", pending: [CRLF_HUMAN_MODE_PENDING] });
    assert.equal((await call()).action, "preview");
    assert.equal((await call({ submit: "comment" })).action, "preview");
    assert.equal(writeCalls(calls).length, 0);
  }, { prefix: "dev-loops-upsert-crlf-previews-" });
});

const UNRECOGNIZED_PENDING = { ...OWN_PENDING_REVIEW, body: "my own hand-written draft" };
for (const [submit, withOpener] of [["pending", false], ["comment", false], ["approve", false], ["request-changes", false], ["discard", false], ["approve", true]]) {
  test(`issue 4141: --submit ${submit}${withOpener ? " with an opener" : ""} refuses with own_pending_review_blocks_post over an unrecognized own draft`, async () => {
    await withTempDir(async (tempDir) => {
      const extra = { ...(withOpener ? {} : { humanOpenerFile: undefined }), ...(submit === "pending" ? { interactiveConfirm: false } : {}) };
      const { call, calls } = await runHumanStyle(tempDir, { submit, pending: [UNRECOGNIZED_PENDING], extra });
      await assert.rejects(call(), (error) => {
        assert.equal(error.reason, "own_pending_review_blocks_post");
        assert.equal(error.reviewId, 8001);
        assert.match(error.message, /review gate header/);
        assert.match(error.recovery, /^operator: submit or delete pending review 8001/);
        return true;
      });
      assert.equal(writeCalls(calls).length, 0);
    }, { prefix: "dev-loops-upsert-unrecognized-pending-" });
  });
}

// ADR 2149: a follow-up ledger lists every earlier item with its status and names the head it follows.
const FOLLOW_UP_FROM = "b".repeat(40);
const FOLLOW_UP_PRIOR_ITEMS = [
  { id: "PRRT_one", status: "addressed", summary: "Guard the empty input.", evidence: "src/db.mjs now checks it" },
  { id: "finding:0123456789abcdef", status: "not_addressed", summary: "Close the cursor on error." },
  { id: "PRRT_three", status: "not_checked", summary: "Rename the helper." },
];
const followUpLedger = (tempDir) => writeReviewGateLedger(tempDir, [], { verdict: "clean", overallVerdict: "clean", priorItems: FOLLOW_UP_PRIOR_ITEMS, followUpFromHead: FOLLOW_UP_FROM });
const followUpArgs = (ledgerPath, extra) => ({
  repo: "owner/repo", pr: 17, gate: "review", headSha: SINGLE_SURFACE_HEAD, nextAction: "none — informational review, no re-gate required",
  findingsLedger: ledgerPath, executionMode: "fanout_fanin", ...extra,
});

test("ADR 2149: a review post for a bot author lists every earlier item with its status and names the followed head", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await followUpLedger(tempDir);
    const { runChild, calls } = makeGhMock([
      ...reviewGateFindingSurfaceEntries({ files: null }),
      { assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"], stdout: '{"id":961,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-961"}\n' },
    ]);
    const result = await upsertCheckpointVerdict(followUpArgs(ledgerPath, { submit: "comment" }), { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
    const { body } = JSON.parse(calls.find((c) => c.args.includes("POST")).stdinText);
    assert.ok(body.includes(`**Earlier items (follow-up of \`${FOLLOW_UP_FROM}\`):**`));
    assert.match(body, /- `addressed` Guard the empty input\./);
    assert.match(body, /- `still open` Close the cursor on error\./);
    assert.match(body, /- `not checked` Rename the helper\./);
    assert.doesNotMatch(body, /not_addressed|not_checked/);
    assert.deepEqual(result.openEarlierItems.map((item) => item.status), ["not_addressed", "not_checked"]);
  }, { prefix: "dev-loops-upsert-earlier-items-bot-" });
});

test("ADR 2149: a pending review for a human author holds the earlier items only in the collapsed block", async () => {
  await withTempDir(async (tempDir) => {
    await writeFile(path.join(tempDir, ".devloops"), HUMAN_RENDER_CONFIG, "utf8");
    const ledgerPath = await followUpLedger(tempDir);
    const { runChild, calls } = makeGhMock([
      ...reviewGateFindingSurfaceEntries({ files: null, author: HUMAN_AUTHOR }),
      { assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"], stdout: '{"id":962,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-962"}\n' },
    ]);
    await upsertCheckpointVerdict(followUpArgs(ledgerPath, { submit: "pending" }), { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
    const { body } = JSON.parse(calls.find((c) => c.args.includes("POST")).stdinText);
    assert.ok(body.includes(HUMAN_BLOCK_OPEN));
    assert.doesNotMatch(humanVisiblePart(body), /Earlier items|still open|not checked/);
    const block = body.slice(body.indexOf(HUMAN_BLOCK_OPEN));
    assert.ok(block.includes(`**Earlier items (follow-up of \`${FOLLOW_UP_FROM}\`):**`));
    assert.match(block, /`still open` Close the cursor on error\./);
  }, { prefix: "dev-loops-upsert-earlier-items-human-" });
});

test("ADR 2149: a follow-up review with no earlier item names the followed head, and a long item list names every item and leaves the evidence text out", async () => {
  await withTempDir(async (tempDir) => {
    const post = async (ledgerOptions) => {
      const ledgerPath = await writeReviewGateLedger(tempDir, [], { verdict: "clean", overallVerdict: "clean", ...ledgerOptions });
      const { runChild, calls } = makeGhMock([
        ...reviewGateFindingSurfaceEntries({ files: null }),
        { assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"], stdout: '{"id":964,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-964"}\n' },
      ]);
      await upsertCheckpointVerdict(followUpArgs(ledgerPath, { submit: "comment" }), { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
      return JSON.parse(calls.find((c) => c.args.includes("POST")).stdinText).body;
    };
    const none = await post({ followUpFromHead: FOLLOW_UP_FROM });
    assert.ok(none.includes(`**Earlier items (follow-up of \`${FOLLOW_UP_FROM}\`):**`));
    assert.match(none, /- none/);
    const many = await post({ followUpFromHead: FOLLOW_UP_FROM, priorItems: Array.from({ length: 30 }, (_, i) => ({ id: `PRRT_${i}`, status: "not_addressed", summary: `Item ${i}.` })) });
    for (let i = 0; i < 30; i += 1) assert.match(many, new RegExp(`- \`still open\` Item ${i}\\.`));
    assert.doesNotMatch(many, /more earlier item/);
    const late = await post({ followUpFromHead: FOLLOW_UP_FROM, priorItems: Array.from({ length: 30 }, (_, i) => ({ id: `PRRT_${i}`, status: i >= 28 ? "not_addressed" : "addressed", summary: `Item ${i}.`, evidence: "e".repeat(600) })) });
    for (let i = 0; i < 30; i += 1) assert.match(late, new RegExp(`- \`${i >= 28 ? "still open" : "addressed"}\` Item ${i}\\.`));
    assert.doesNotMatch(late, /e{10}/);
    const few = await post({ followUpFromHead: FOLLOW_UP_FROM, priorItems: [{ id: "PRRT_0", status: "addressed", summary: "Item 0.", evidence: "e".repeat(600) }] });
    assert.match(few, /e{300}/);
    assert.doesNotMatch(few, /e{301}/);
  }, { prefix: "dev-loops-upsert-earlier-items-cap-" });
});

test("ADR 2149: approve previews and creates from a follow-up ledger while an item is not_addressed", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await followUpLedger(tempDir);
    const args = followUpArgs(ledgerPath, { submit: "approve", interactiveConfirm: true });
    const runtime = (runChild) => ({ env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
    const preview = makeGhMock(reviewGateFindingSurfaceEntries({ files: null }));
    const previewed = await upsertCheckpointVerdict(args, runtime(preview.runChild));
    assert.equal(previewed.action, "preview");
    assert.match(previewed.previewBody, /`still open` Close the cursor on error\./);
    const confirm = makeGhMock([
      ...reviewGateFindingSurfaceEntries({ files: null }),
      { assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"], stdout: '{"id":963,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-963"}\n' },
    ]);
    const created = await upsertCheckpointVerdict({ ...args, confirmedPreview: previewed.previewSha256 }, runtime(confirm.runChild));
    assert.equal(created.action, "created");
    assert.equal(created.openEarlierItems.length, 2);
    assert.equal(JSON.parse(confirm.calls.find((c) => c.args.includes("POST")).stdinText).event, "APPROVE");
  }, { prefix: "dev-loops-upsert-earlier-items-approve-" });
});

test("ADR 2149: a same-head pending review hands back the open earlier items on every result", async () => {
  await withTempDir(async (tempDir) => {
    const ledger = { verdict: "clean", overallVerdict: "clean", priorItems: FOLLOW_UP_PRIOR_ITEMS, followUpFromHead: FOLLOW_UP_FROM };
    const { run, call } = await runHumanStyle(tempDir, { submit: "approve", ledger });
    const preview = await call();
    assert.equal(preview.action, "preview");
    assert.deepEqual(preview.openEarlierItems.map((item) => item.status), ["not_addressed", "not_checked"]);
    const submitted = await run();
    assert.equal(submitted.action, "submitted");
    assert.deepEqual(submitted.openEarlierItems.map((item) => item.status), ["not_addressed", "not_checked"]);
    const pending = await runHumanStyle(tempDir, { submit: "pending", ledger, extra: { interactiveConfirm: false, humanOpenerFile: undefined } });
    assert.deepEqual((await pending.call()).openEarlierItems.map((item) => item.status), ["not_addressed", "not_checked"]);
  }, { prefix: "dev-loops-upsert-earlier-items-pending-" });
});

test("ADR 2149: an earlier item neutralizes an @login in its summary and its evidence", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeReviewGateLedger(tempDir, [], { verdict: "clean", overallVerdict: "clean", followUpFromHead: FOLLOW_UP_FROM, priorItems: [{ id: "PRRT_at", status: "not_addressed", summary: "@alice please add a guard.", evidence: "ask @bob1 first" }] });
    const { runChild, calls } = makeGhMock([
      ...reviewGateFindingSurfaceEntries({ files: null }),
      { assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"], stdout: '{"id":966,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-966"}\n' },
    ]);
    await upsertCheckpointVerdict(followUpArgs(ledgerPath, { submit: "comment" }), { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
    const { body } = JSON.parse(calls.find((c) => c.args.includes("POST")).stdinText);
    assert.ok(body.includes("@​alice please add a guard."));
    assert.ok(body.includes("@​bob1"));
    assert.doesNotMatch(body, /@(alice|bob1)/);
  }, { prefix: "dev-loops-upsert-earlier-items-mention-" });
});

test("ADR 2149: an earlier item keeps a code span after a number sign, an at sign and an underscore name", async () => {
  await withTempDir(async (tempDir) => {
    const text = "see #`12` and @`alice` and `__tests__`";
    const ledgerPath = await writeReviewGateLedger(tempDir, [], { verdict: "clean", overallVerdict: "clean", followUpFromHead: FOLLOW_UP_FROM, priorItems: [{ id: "PRRT_cs", status: "not_addressed", summary: text, evidence: text }] });
    const { runChild, calls } = makeGhMock([
      ...reviewGateFindingSurfaceEntries({ files: null }),
      { assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"], stdout: '{"id":964,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-964"}\n' },
    ]);
    await upsertCheckpointVerdict(followUpArgs(ledgerPath, { submit: "comment" }), { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
    const { body } = JSON.parse(calls.find((c) => c.args.includes("POST")).stdinText);
    assert.equal(body.split("`12`").length - 1, 2);
    assert.equal(body.split("`alice`").length - 1, 2);
    assert.equal(body.split("`__tests__`").length - 1, 2);
    assert.doesNotMatch(body, /[#@]\w/);
  }, { prefix: "dev-loops-upsert-earlier-items-codespan-" });
});

test("ADR 2149: an earlier item with markdown brackets renders with one escape, not a corrupted entity", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeReviewGateLedger(tempDir, [], { verdict: "clean", overallVerdict: "clean", followUpFromHead: FOLLOW_UP_FROM, priorItems: [{ id: "PRRT_br", status: "not_addressed", summary: "See [the docs](x).", evidence: "see [note] too" }] });
    const { runChild, calls } = makeGhMock([
      ...reviewGateFindingSurfaceEntries({ files: null }),
      { assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"], stdout: '{"id":965,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-965"}\n' },
    ]);
    await upsertCheckpointVerdict(followUpArgs(ledgerPath, { submit: "comment" }), { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: tempDir });
    const { body } = JSON.parse(calls.find((c) => c.args.includes("POST")).stdinText);
    assert.match(body, /&#91;/);
    assert.doesNotMatch(body, /&91;/);
  }, { prefix: "dev-loops-upsert-earlier-items-escape-" });
});

// GATE-EXEC-OPERATOR-FOCUS: an operator-closed act item holds back no verified row, and the entry check admits a round whose only open threads are the gate threads of closed fingerprints.
const FOCUS_ACT = openAct({ judgeCriterion: "ac:0" });
const FOCUS_FP = fingerprintFinding(FOCUS_ACT);
const gateThreadNode = (fp, author = "gate-bot", id = "T-focus") => ({
  id,
  isResolved: false,
  isOutdated: false,
  path: "a.mjs",
  line: 1,
  comments: { nodes: [{ id: `gid-${id}`, databaseId: 701, body: `${buildFindingMarker({ fp, severity: "medium", angle: "acceptance-criteria", round: 1 })}\nfinding ${fp}`, authorAssociation: "OWNER", author: { login: author, __typename: "User" } }] },
});
async function withFocusRound(items, round, fn) {
  await withTempDir(async (tempDir) => {
    const focus = path.join(tempDir, "focus.json");
    await writeFile(focus, JSON.stringify({ items }), "utf8");
    // The pin is a linked-issue digest, not the PR body's: no spec id resolves, as in a real run on a tracker-backed PR.
    const pin = await writeTickPin("issue-pin.json", `sha256:${"e".repeat(64)}`);
    await withCompositionRound({ overallVerdict: "clean", prBody: TICK_PR_BODY, verifiedItems: TICK_ITEMS, findings: [FOCUS_ACT], ...round }, (ctx) => fn({ ...ctx, focus, post: (overrides = {}, deps) => ctx.post({ specAuthority: pin, ...overrides }, deps) }));
  }, { prefix: "dev-loops-operator-closed-tick-" });
}

test("tick: an operator-deferred or operator-rejected act item naming ac:0 holds back no row and the verdict is clean", async () => {
  for (const decision of ["defer", "reject: the row is out of scope"]) {
    await withFocusRound([{ fingerprint: FOCUS_FP, decision }], {}, async ({ post, editedBodies, postedBody, focus }) => {
      const result = await post({ findingsSeverityCounts: CLEAN_COUNTS, operatorFocusFile: focus });
      assert.doesNotMatch(editedBodies[0].body, /- \[ \]/, decision);
      assert.equal(result.gateBlockers, undefined, decision);
      assert.match(postedBody(), /\*\*Verdict:\*\* clean/, decision);
    });
  }
});

test("tick: the same act item without a focus file, or with a focus file that closes another fingerprint, still holds its row and composes blocked", async () => {
  await withFocusRound([{ fingerprint: "0000000000000000", decision: "defer" }], {}, async ({ post, editedBodies, focus }) => {
    for (const operatorFocusFile of [undefined, focus]) {
      const result = await post({ findingsSeverityCounts: CLEAN_COUNTS, operatorFocusFile });
      assert.ok(result.gateBlockers?.length > 0, `focus ${operatorFocusFile}`);
    }
    for (const edited of editedBodies) assert.match(edited.body, /- \[ \] criterion number 1$/m);
  });
});

test("entry: a ready PR whose only open thread is the gate thread of a deferred fingerprint is admitted; every other open-thread shape still refuses", async () => {
  const items = [{ fingerprint: FOCUS_FP, decision: "defer" }];
  const admit = async (reviewThreadNodes, withFocus = true) => {
    let outcome;
    await withFocusRound(items, { reviewThreadNodes }, async ({ post, focus }) => {
      outcome = await post({ findingsSeverityCounts: CLEAN_COUNTS, ...(withFocus ? { operatorFocusFile: focus } : {}) }).then(() => "admitted", (error) => error.message);
    });
    return outcome;
  };
  assert.equal(await admit([gateThreadNode(FOCUS_FP)]), "admitted");
  assert.match(await admit([gateThreadNode(FOCUS_FP), gateThreadNode("1111111111111111", "gate-bot", "T-other")]), /Actionable unresolved feedback/);
  assert.match(await admit([gateThreadNode(FOCUS_FP), gateThreadNode(FOCUS_FP, "someone-else", "T-foreign")]), /Actionable unresolved feedback/);
  assert.match(await admit([gateThreadNode("1111111111111111")]), /Actionable unresolved feedback/);
  assert.match(await admit([gateThreadNode(FOCUS_FP)], false), /Actionable unresolved feedback/);
  // A failed thread read after the coordination load leaves the flag false, so the refusal stands.
  await withFocusRound(items, { reviewThreadNodes: [gateThreadNode(FOCUS_FP)] }, async ({ post, focus, control }) => {
    control.failThreadsAfter = 1;
    await assert.rejects(() => post({ findingsSeverityCounts: CLEAN_COUNTS, operatorFocusFile: focus }), /Actionable unresolved feedback/);
    assert.ok(control.threadReads > 1, "the poster's own thread read ran and failed");
  });
  // A failed login lookup leaves the flag false, so the refusal stands.
  await withFocusRound(items, { reviewThreadNodes: [gateThreadNode(FOCUS_FP)] }, async ({ post, focus, control }) => {
    control.failUser = true;
    await assert.rejects(() => post({ findingsSeverityCounts: CLEAN_COUNTS, operatorFocusFile: focus }), /Actionable unresolved feedback/);
  });
});

test("entry: a Copilot review on an earlier head (already_fixed_needs_reply_resolve) admits a round whose only open thread is the gate thread of a deferred fingerprint", async () => {
  const items = [{ fingerprint: FOCUS_FP, decision: "defer" }];
  await withFocusRound(items, { reviewThreadNodes: [gateThreadNode(FOCUS_FP)], copilotOnEarlierHead: true }, async ({ post, focus }) => {
    await post({ findingsSeverityCounts: CLEAN_COUNTS, operatorFocusFile: focus });
  });
  await withFocusRound(items, { reviewThreadNodes: [gateThreadNode("1111111111111111")], copilotOnEarlierHead: true }, async ({ post, focus }) => {
    await assert.rejects(() => post({ findingsSeverityCounts: CLEAN_COUNTS, operatorFocusFile: focus }), /reply\/resolve/);
  });
});

test("entry: at the Copilot round cap (round_cap_reached) the absent-review fallback admits a round whose only open thread is the gate thread of a deferred fingerprint", async () => {
  const items = [{ fingerprint: FOCUS_FP, decision: "defer" }];
  const atCap = { copilotOnEarlierHead: true, maxCopilotRounds: 2 };
  await withFocusRound(items, { reviewThreadNodes: [gateThreadNode(FOCUS_FP)], ...atCap }, async ({ post, focus }) => {
    await post({ findingsSeverityCounts: CLEAN_COUNTS, operatorFocusFile: focus });
  });
  await withFocusRound(items, { reviewThreadNodes: [gateThreadNode("1111111111111111")], ...atCap }, async ({ post, focus }) => {
    await assert.rejects(() => post({ findingsSeverityCounts: CLEAN_COUNTS, operatorFocusFile: focus }), /GATE-EXEC-ROUND-CAP-THREAD-ROUTE/);
  });
});

const reviewRuntime = (runChild, repoRoot) => ({ env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot });

test("--gate review preview of a create returns previewComments equal to the comments the confirmed call sends", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeRoundLedger(tempDir, ROUND_LOGGED_AT);
    const args = { ...pendingRoundArgs(ledgerPath), submit: "comment", interactiveConfirm: true };
    const surface = () => reviewGateFindingSurfaceEntries({ files: [{ filename: "src/db.mjs", patch: SINGLE_SURFACE_PATCH }] });
    const preview = makeGhMock(surface());
    const previewed = await upsertCheckpointVerdict(args, reviewRuntime(preview.runChild, tempDir));
    assert.equal(writeCalls(preview.calls).length, 0);
    const confirm = makeGhMock([...surface(), { assertArgs: ["api", "-X", "POST", SAME_HEAD_REVIEWS_PATH, "--input", "-"], stdout: '{"id":970,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-970"}\n' }]);
    await upsertCheckpointVerdict({ ...args, confirmedPreview: previewed.previewSha256 }, reviewRuntime(confirm.runChild, tempDir));
    const sent = JSON.parse(writeCalls(confirm.calls)[0].stdinText).comments;
    assert.equal(sent.length, 1);
    assert.deepEqual(previewed.previewComments, sent.map(({ path: file, line, body }) => ({ path: file, line, body })));
  }, { prefix: "dev-loops-upsert-preview-comments-" });
});

test("--gate review preview refuses an inline comment that carries a raw issue id, with zero writes", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeReviewGateLedger(tempDir, [{ ...LOCATABLE_FINDING, summary: "SQL injection as in #123" }], { overallVerdict: "findings_present", loggedAt: ROUND_LOGGED_AT });
    const mock = makeGhMock(reviewGateFindingSurfaceEntries({ files: [{ filename: "src/db.mjs", patch: SINGLE_SURFACE_PATCH }] }));
    await assert.rejects(upsertCheckpointVerdict({ ...pendingRoundArgs(ledgerPath), submit: "comment", interactiveConfirm: true }, reviewRuntime(mock.runChild, tempDir)), /inline finding comment.*#123/);
    assert.equal(writeCalls(mock.calls).length, 0);
  }, { prefix: "dev-loops-upsert-preview-id-" });
});

for (const submit of ["pending", "comment", "discard"]) {
  test(`--gate review --submit ${submit} preview over an own same-head draft ${submit === "discard" ? "reads no draft comments" : "returns every draft comment"} and writes nothing`, async () => {
    await withTempDir(async (tempDir) => {
      const ledgerPath = await writeReviewGateLedger(tempDir, [], { verdict: "clean", overallVerdict: "clean" });
      const { runChild, calls } = makeGhMock([
        { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"], stdout: `${JSON.stringify([OWN_PENDING_REVIEW])}\n` },
        ...(submit === "discard" ? [] : [draftCommentsEntry([[{ path: "a.mjs", line: 3, body: "one" }], [{ path: "b.mjs", line: null, body: "two" }]])]),
      ]);
      const result = await upsertCheckpointVerdict({ ...pendingRoundArgs(ledgerPath), submit, interactiveConfirm: true }, reviewRuntime(runChild, tempDir));
      assert.equal(result.action, "preview");
      assert.deepEqual(result.previewComments, submit === "discard" ? undefined : [{ path: "a.mjs", line: 3, body: "one" }, { path: "b.mjs", body: "two" }]);
      assert.equal(calls.length, submit === "discard" ? 1 : 2);
      assert.equal(writeCalls(calls).length, 0);
    }, { prefix: "dev-loops-upsert-preview-draft-comments-" });
  });
}

test("--gate review preview over an own draft fails with the read error when the comments read fails", async () => {
  await withTempDir(async (tempDir) => {
    const ledgerPath = await writeReviewGateLedger(tempDir, [], { verdict: "clean", overallVerdict: "clean" });
    const { runChild } = makeGhMock([
      { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"], stdout: `${JSON.stringify([OWN_PENDING_REVIEW])}\n` },
      { assertArgs: ["api", "repos/owner/repo/pulls/17/reviews/8001/comments?per_page=100"], exitCode: 1, stderr: "HTTP 502: bad gateway\n" },
    ]);
    await assert.rejects(upsertCheckpointVerdict({ ...pendingRoundArgs(ledgerPath), submit: "comment", interactiveConfirm: true }, reviewRuntime(runChild, tempDir)), /HTTP 502/);
  }, { prefix: "dev-loops-upsert-preview-draft-read-error-" });
});

test("--amend-text then --submit pending replaces the draft: the new review holds the amended text and never the old", async () => {
  await withTempDir(async (tempDir) => {
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: false\n", "utf8");
    const tmpRoot = path.join(tempDir, "tmp");
    const ledgerPath = path.resolve(tempDir, buildLogPath({ repo: "owner/repo", pr: 17, gate: "review", headSha: SINGLE_SURFACE_HEAD, tmpRoot }));
    const inline = { ...LOCATABLE_FINDING, summary: "Backoff takes about 0.8 days" };
    const bodyFiled = { ...BODY_FILED_FINDING, summary: "The docs say about 0.8 days" };
    await mkdir(path.dirname(ledgerPath), { recursive: true });
    await writeSealed(ledgerPath, JSON.stringify({ repo: "owner/repo", pr: 17, gate: "review", headSha: SINGLE_SURFACE_HEAD, verdict: "findings_present", overallVerdict: "findings_present", loggedAt: OLDER_LOGGED_AT, findings: [inline, bodyFiled] }));
    const amendPath = path.join(tempDir, "amend.json");
    await writeFile(amendPath, JSON.stringify({ amendedBy: "operator x", changes: [inline, bodyFiled].map((f) => ({ fingerprint: fingerprintFinding(f), from: "about 0.8 days", to: "about 1.5 days" })) }), "utf8");
    await writeGateFindingsLog({ repo: "owner/repo", pr: 17, gate: "review", headSha: SINGLE_SURFACE_HEAD, tmpRoot, amendText: amendPath }, { repoRoot: tempDir });

    const { runChild, calls } = makeGhMock(replaceEntries(draftBody(ledgerLine(OLDER_LOGGED_AT))));
    const result = await upsertCheckpointVerdict(pendingRoundArgs(ledgerPath), reviewRuntime(runChild, tempDir));
    assert.equal(result.action, "created");
    const writes = writeCalls(calls);
    assert.deepEqual(writes.map((c) => c.args[c.args.indexOf("-X") + 1]), ["DELETE", "POST"]);
    const payload = JSON.parse(writes[1].stdinText);
    assert.match(payload.body, /about 1\.5 days/);
    assert.match(payload.comments[0].body, /about 1\.5 days/);
    assert.doesNotMatch(JSON.stringify(payload), /0\.8 days/);
  }, { prefix: "dev-loops-upsert-amend-replace-" });
});

// SPEC-AUTHORITY-SPEC-CHANGE-RECORD: the Spec change line against the earliest draft_gate digest.
const SPEC_HEAD = "abc1234000000000000000000000000000000000";
const FIRST_HEAD = "a".repeat(40);
const SPEC_A = `sha256:${"1".repeat(64)}`;
const SPEC_B = `sha256:${"2".repeat(64)}`;
const SPEC_C = `sha256:${"3".repeat(64)}`;

async function seedSpecLog(root, { head = FIRST_HEAD, round, loggedAt = "2026-06-01T00:00:00Z", digest = SPEC_A, repo = "owner/repo", raw, seal } = {}) {
  const file = path.join(root, "tmp", "gate-findings", "owner-repo", "pr-17", `draft_gate-${head}${round ? `.round-${round}` : ""}.json`);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, raw ?? JSON.stringify({ repo, pr: 17, gate: "draft_gate", headSha: head, verdict: "clean", findings: [], loggedAt, ...(digest ? { specAuthority: { specDigest: digest } } : {}) }), "utf8");
  if (seal) await writeFile(`${file}.seal`, `${seal}\n`, "utf8");
}

async function writeSpecIdentity(root, specDigest) {
  const file = path.join(root, "identity.json");
  await writeFile(file, JSON.stringify({ specDigest, headSha: SPEC_HEAD, contentDigest: `sha256:${"f".repeat(64)}`, checkedCriteria: ["ac:1"] }), "utf8");
  return file;
}

// Posts one verdict through the script entry point in `root` and returns the result JSON and the posted body.
async function postSpecVerdict(root, { gate = "draft_gate", digest, extraArgs = [], issueComments } = {}) {
  await writeFile(path.join(root, ".devloops"), await readFile(path.join(fanoutDisabledRepoRoot, ".devloops"), "utf8"), "utf8");
  const preApproval = gate === "pre_approval_gate";
  const env = await writeGhStub(root, [
    ...buildGateCoordinationEntries({
      isDraft: !preApproval,
      statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
      reviews: preApproval ? PRE_APPROVAL_READY_REVIEWS : [],
      issueComments: issueComments ?? (preApproval ? [buildGateComment({})] : []),
    }).map((entry) => ({ ...entry, matchByClaims: true })),
    { matchByClaims: true, assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "baseRefOid,labels"], stdout: '{"baseRefOid":"0000000000000000000000000000000000000000","labels":[]}\n' },
    { matchByClaims: true, assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"], stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-101"}\n' },
    { matchByClaims: true, assertArgs: ["api", "-X", "PATCH", "repos/owner/repo/issues/comments/101"], stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/17#issuecomment-101"}\n' },
    // The posted body a same-head rerun compares.
    ...(issueComments ?? []).filter((c) => c.id === 101).map((c) => ({ matchByClaims: true, assertArgs: ["api", "repos/owner/repo/issues/comments/101"], stdout: JSON.stringify(c) })),
    // The reads of a --findings-ledger round.
    ...[1, 2, 3].flatMap(() => [
      { matchByClaims: true, assertArgs: ["api", "user"], stdout: '{"login":"gate-bot"}\n' },
      { matchByClaims: true, assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/pulls/17/reviews?per_page=100"], stdout: "[]\n" },
      { matchByClaims: true, assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/issues/17/comments?per_page=100"], stdout: "[]\n" },
      { matchByClaims: true, assertArgs: ["api", "graphql", "pr=17"], stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n' },
    ]),
  ]);
  const result = await runNode([
    "--repo", "owner/repo", "--pr", "17", "--gate", gate, "--head-sha", SPEC_HEAD,
    "--verdict", "clean", "--findings-severity-counts", '{"high":0,"medium":0,"low":0}',
    "--findings-summary", "no issues found", "--next-action", preApproval ? "await final human approval" : "mark ready for review",
    ...(digest ? ["--spec-authority", await writeSpecIdentity(root, digest)] : []),
    ...extraArgs,
  ], { env, cwd: root, evaluatePrSizeBudget: async () => ({ outcome: "pass", t1SliceLoc: 0 }) });
  assert.equal(result.code, 0, result.stderr);
  const created = result.calls.find((c) => c.args.includes("repos/owner/repo/pulls/17/reviews") && c.args.includes("POST"));
  const patched = result.calls.find((c) => c.args.includes("PATCH"));
  const body = created ? JSON.parse(created.stdinText).body : patched?.args.find((a) => a.startsWith("body="))?.slice(5);
  return { json: JSON.parse(result.stdout), body: body ?? null };
}

const specLines = (body) => body.split("\n").filter((line) => line.startsWith("**Spec change:**"));

for (const gate of ["draft_gate", "pre_approval_gate"]) {
  test(`a ${gate} post whose spec digest differs from the first draft_gate round reports the change and nothing else`, async () => {
    await withTempDir(async (root) => {
      await seedSpecLog(root);
      const same = await postSpecVerdict(root, { gate, digest: SPEC_A });
      const moved = await postSpecVerdict(root, { gate, digest: SPEC_B });
      assert.equal(specLines(moved.body).length, 1);
      assert.match(specLines(moved.body)[0], new RegExp(FIRST_HEAD));
      assert.deepEqual(moved.json.specChange, { baselineHeadSha: FIRST_HEAD });
      assert.equal(same.json.specChange, undefined);
      assert.equal(specLines(same.body).length, 0);
      assert.deepEqual(parseGateReviewCommentBody(moved.body), parseGateReviewCommentBody(same.body));
      assert.equal(parseGateReviewCommentBody(moved.body).verdict, "clean");
      assert.equal(moved.body.replace(`${specLines(moved.body)[0]}\n`, ""), same.body);
      const { specChange: _change, specAuthority: _movedAuthority, ...movedRest } = moved.json;
      const { specAuthority: _sameAuthority, ...sameRest } = same.json;
      assert.deepEqual(movedRest, sameRest);
    }, { prefix: "dev-loops-upsert-spec-change-" });
  });
}

test("the baseline is the earliest draft_gate log with a digest, a retained same-head round included", async () => {
  await withTempDir(async (root) => {
    await seedSpecLog(root, { head: SPEC_HEAD, round: 1, loggedAt: "2026-06-01T00:00:00Z", digest: SPEC_A });
    await seedSpecLog(root, { head: FIRST_HEAD, loggedAt: "2026-06-02T00:00:00Z", digest: SPEC_B });
    await seedSpecLog(root, { head: SPEC_HEAD, loggedAt: "2026-06-03T00:00:00Z", digest: SPEC_C });
    await seedSpecLog(root, { head: "b".repeat(40), loggedAt: "2026-05-01T00:00:00Z", digest: null });
    const moved = await postSpecVerdict(root, { digest: SPEC_C });
    assert.deepEqual(moved.json.specChange, { baselineHeadSha: SPEC_HEAD });
    const restored = await postSpecVerdict(root, { digest: SPEC_A });
    assert.equal(restored.json.specChange, undefined);
    assert.equal(specLines(restored.body).length, 0);
  }, { prefix: "dev-loops-upsert-spec-baseline-" });
});

test("the findings ledger digest is the round digest when --spec-authority is absent", async () => {
  await withTempDir(async (root) => {
    await seedSpecLog(root);
    await seedSpecLog(root, { head: SPEC_HEAD, loggedAt: "2026-06-02T00:00:00Z", digest: SPEC_B });
    const ledger = path.join(root, "tmp", "gate-findings", "owner-repo", "pr-17", `draft_gate-${SPEC_HEAD}.json`);
    const posted = await postSpecVerdict(root, { extraArgs: ["--findings-ledger", ledger] });
    assert.deepEqual(posted.json.specChange, { baselineHeadSha: FIRST_HEAD });
  }, { prefix: "dev-loops-upsert-spec-ledger-" });
});

for (const [name, seed, digest] of [
  ["the digests are equal", [{}], SPEC_A],
  ["there is no earlier draft_gate log", [], SPEC_B],
  ["the earlier log records no spec digest", [{ digest: null }], SPEC_B],
  ["the earlier log cannot be parsed", [{ raw: "{not json" }], SPEC_B],
  ["the earlier log fails its seal check", [{ seal: "0".repeat(64) }], SPEC_B],
  ["the posted round has no digest", [{}], undefined],
]) {
  test(`no Spec change line when ${name}`, async () => {
    await withTempDir(async (root) => {
      for (const log of seed) await seedSpecLog(root, log);
      const posted = await postSpecVerdict(root, { digest });
      assert.equal(posted.json.action, "created");
      assert.equal(posted.json.specChange, undefined);
      assert.equal(specLines(posted.body).length, 0);
    }, { prefix: "dev-loops-upsert-spec-quiet-" });
  });
}

// A posted same-head verdict that differs from the rerun only in its Spec change line.
function postedSpecComment(gate, extraLines = []) {
  const comment = buildGateComment({ gate, headSha: SPEC_HEAD, nextAction: gate === "pre_approval_gate" ? "await final human approval" : "mark ready for review" });
  const mode = "**Execution mode:** inline_single_agent — single-agent inline review (test)";
  return { ...comment, body: comment.body.replace("**Verdict:** clean", ["**Verdict:** clean", ...extraLines, mode].join("\n")) };
}
const STALE_SPEC_LINE = `**Spec change:** the spec differs from the first \`draft_gate\` round at head \`${FIRST_HEAD}\``;

test("a same-head rerun adds only the Spec change line to the posted verdict", async () => {
  await withTempDir(async (root) => {
    await seedSpecLog(root);
    const comment = postedSpecComment("draft_gate");
    const rerun = await postSpecVerdict(root, { digest: SPEC_B, issueComments: [comment] });
    assert.equal(rerun.json.action, "updated");
    assert.equal(rerun.body, comment.body.replace("**Verdict:** clean", `**Verdict:** clean\n${STALE_SPEC_LINE}`));
    assert.deepEqual(rerun.json.specChange, { baselineHeadSha: FIRST_HEAD });
  }, { prefix: "dev-loops-upsert-spec-rerun-" });
});

test("a same-head rerun finds the posted Spec change line below the closure round and Base freshness lines", async () => {
  await withTempDir(async (root) => {
    await seedSpecLog(root);
    const comment = postedSpecComment("draft_gate", [`closure round: diff from ${FIRST_HEAD}`, "**Base freshness:** stale; base moved", STALE_SPEC_LINE]);
    const rerun = await postSpecVerdict(root, { digest: SPEC_B, issueComments: [comment] });
    assert.equal(rerun.json.action, "noop");
    assert.deepEqual(rerun.json.specChange, { baselineHeadSha: FIRST_HEAD });
    assert.equal(rerun.body, null);
  }, { prefix: "dev-loops-upsert-spec-skip-" });
});

for (const gate of ["draft_gate", "pre_approval_gate"]) {
  test(`a same-head ${gate} rerun after a restored spec removes the posted Spec change line`, async () => {
    await withTempDir(async (root) => {
      await seedSpecLog(root);
      // A pre_approval_gate post derives the size budget, so the posted verdict records it too.
      const sizeLines = gate === "pre_approval_gate" ? ["**Size-budget outcome:** pass", "**Size-budget T1 slice:** not touched"] : [];
      const comment = postedSpecComment(gate, [STALE_SPEC_LINE, ...sizeLines]);
      const others = gate === "pre_approval_gate" ? [buildGateComment({ headSha: SPEC_HEAD, commentId: 100 })] : [];
      const rerun = await postSpecVerdict(root, { gate, digest: SPEC_A, issueComments: [...others, comment] });
      assert.equal(rerun.json.action, "updated");
      assert.equal(rerun.json.specChange, undefined);
      assert.equal(rerun.body, comment.body.replace(`${STALE_SPEC_LINE}\n`, ""));
    }, { prefix: "dev-loops-upsert-spec-restore-" });
  });
}

test("a --findings-ledger same-head rerun keeps the posted findings and is a noop once the Spec change line matches", async () => {
  await withTempDir(async (tempDir) => {
    await seedSpecLog(tempDir);
    const ledgerPath = await writeSingleSurfaceLedger(tempDir, [BODY_FILED_FINDING], { specAuthority: { specDigest: SPEC_B } });
    const verdictOptions = {
      repo: "owner/repo", pr: 17, gate: "draft_gate", headSha: SINGLE_SURFACE_HEAD,
      verdict: "findings_present", findingsSummary: "1 finding", nextAction: "stay draft and fix",
      executionMode: "inline_single_agent", inlineReason: "single-agent inline review (test)", findingsLedger: ledgerPath,
    };
    const posted = renderGateReviewCommentBody({ ...verdictOptions, round: 1, nonLocatableFindings: [BODY_FILED_FINDING] });
    const run = async (body) => {
      const review = { id: 708, user: { login: "gate-bot" }, submitted_at: "2026-08-03T10:00:00Z", html_url: "https://github.com/owner/repo/pull/17#pullrequestreview-708", body };
      const mock = makeGhMock([
        ...singleSurfaceLeadingEntries({ reviews: [review], files: null }),
        { matchByClaims: true, assertArgs: ["api", "-X", "PUT", "repos/owner/repo/pulls/17/reviews/708"], stdout: JSON.stringify(review) },
        { matchByClaims: true, assertArgs: ["api", "repos/owner/repo/pulls/17/reviews/708"], stdout: JSON.stringify(review) },
      ]);
      const result = await upsertCheckpointVerdict(verdictOptions, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild: mock.runChild, repoRoot: tempDir });
      return { result, put: mock.calls.find((c) => c.args.includes("PUT")) };
    };

    const first = await run(posted);
    assert.equal(first.result.action, "updated");
    const written = JSON.parse(first.put.stdinText).body;
    assert.equal(written.replace(`${STALE_SPEC_LINE}\n`, ""), posted);
    assert.match(written, /dev-loops:finding /);
    assert.match(written, /inconsistent casing in constants/);

    const second = await run(written);
    assert.equal(second.result.action, "noop");
    assert.deepEqual(second.result.specChange, { baselineHeadSha: FIRST_HEAD });
    assert.equal(second.put, undefined);
  }, { prefix: "dev-loops-upsert-spec-findings-" });
});

test("the baseline read matches the repo of an earlier log without case", async () => {
  await withTempDir(async (root) => {
    await seedSpecLog(root, { repo: "Owner/Repo" });
    const posted = await postSpecVerdict(root, { digest: SPEC_B });
    assert.deepEqual(posted.json.specChange, { baselineHeadSha: FIRST_HEAD });
  }, { prefix: "dev-loops-upsert-spec-repo-case-" });
});

test("the review gate never carries a Spec change line", async () => {
  await withTempDir(async (root) => {
    await seedSpecLog(root);
    const ledgerPath = await writeReviewGateLedger(root, [], { verdict: "clean", overallVerdict: "clean" });
    const { runChild, calls } = makeGhMock([
      ...reviewGateFindingSurfaceEntries({ files: null }),
      { assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/reviews", "--input", "-"], stdout: '{"id":903,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-903"}\n' },
    ]);
    const result = await upsertCheckpointVerdict({
      repo: "owner/repo", pr: 17, gate: "review", headSha: SINGLE_SURFACE_HEAD,
      nextAction: "none", findingsLedger: ledgerPath, judgeSpecSource: "none", executionMode: "fanout_fanin",
      specAuthority: await writeSpecIdentity(root, SPEC_B),
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", runChild, repoRoot: root });
    assert.equal(result.specChange, undefined);
    const post = calls.find((c) => c.args.includes("POST"));
    assert.equal(specLines(JSON.parse(post.stdinText).body).length, 0);
  }, { prefix: "dev-loops-upsert-spec-review-" });
});
