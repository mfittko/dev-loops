#!/usr/bin/env node
import path from "node:path";
import { randomBytes } from "node:crypto";
import {
  buildParseError,
  formatCliError,
  isDirectCliRun,
  parseReviewThreads,
  resolveDraftGateRoundResetMs,
} from "../_core-helpers.mts";
import { parsePositiveInteger, parsePrNumber, requireTokenValue, runChild as defaultRunChild } from "../_cli-primitives.mts";
import { loadDevLoopConfigStrict, resolveClassifyRules, resolveEffectiveCopilotRoundCap, resolveGateConfig, resolveRefinement } from "@dev-loops/core/config";
import { resolveLightMode } from "@dev-loops/core/loop/gate-dispatch-policy";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { viewIssue } from "@dev-loops/core/github/issue-ops";
import { readPrGateFacts, viewPr } from "@dev-loops/core/github/pr-reads";
import { readReviewRequests } from "@dev-loops/core/github/ci-reads";
import { extractClosingIssueNumbers, extractSliceRef } from "@dev-loops/core/github/issue-references";
import { isSanctionedCopilotReviewerLogin } from "@dev-loops/core/github/comment-trust";
import { buildSnapshotFromPrFacts, interpretLoopState, isCopilotRoundCapReached, reopenRoundCapCycle, STATE, summarizeLoopInterpretation } from "@dev-loops/core/loop/copilot-loop-state";
import { evaluateEarlySurface } from "./early-surface-checks.mts";
import { evaluatePrSizeBudget } from "./check-size-budget.mts";
import { evaluateAdrTripwire } from "./_adr-tripwire.mts";
import { forecastWlocs } from "@dev-loops/core/loop/size-forecast";
import { checkBaseFreshness } from "./pre-write-remote-freshness-guard.mts";
import { applyFormalRequestGuard, applyStaleBase, buildAdrTripwireField, buildSizeBudgetField, evaluatePrGateCoordination, isRoundCapReachedCleanGrant, NOT_READ, PR_CHECKPOINT, PR_CHECKPOINT_ACTION, PRE_APPROVAL_BOUNDARIES, REFINEMENT_ARTIFACT_SPEC_SOURCE, shouldGuardCopilotReviewRequest, type GateCoordinationFacts } from "@dev-loops/core/loop/pr-gate-coordination";
import { consumerFiles } from "./_internal-only.mts";
import { PLAN_FILE_PROMOTION_DOC_PATH_PATTERN } from "@dev-loops/core/loop/plan-file-promote-contract";
import type { UiE2ePolicy } from "@dev-loops/core/loop/ui-e2e-scoping";
import { writeRecord, type RecordIo } from "@dev-loops/core/loop/loop-board";
import { repoSlugFor } from "../github/_gate-artifact-paths.mts";
import { gatePolicyKey } from "@dev-loops/core/loop/gates";
import { OUT_OF_BAND_WRITE, readSealed, writeSealed } from "../github/_gate-artifact-seal.mts";
import {
  evaluateFixerDisposition,
  FIXER_DISPOSITION_FAILED_STEP,
  FIXER_COMMIT_CLAIM_KINDS,
  isBlockedActItem,
  isDeltaBodyItem,
  normalizeFixerDispositionHandoff,
} from "@dev-loops/core/loop/fixer-disposition";
import { buildLogPath } from "../github/write-gate-findings-log.mts";
import { fixerEmitCarryAccepts } from "../github/_carried-verdict.mts";
import { capRoundActList, countCapRounds, isBaseMergeRound, isBodyOnlyRerun, latestActFingerprints, readClosedPriorRoundLogs } from "../github/_gate-rounds.mts";
import { operatorClearsCapStop, readOperatorRoundGrant, refusesPastScopedRound } from "../github/_gate-round-cap.mts";
import { prBodySha256 } from "../github/_gate-context-reader.mts";
import { closedFingerprints, readOperatorFocusFile } from "./_operator-focus.mts";
import { isFixerActItem, isPastRoundCap, listOpenActItems, normalizeSeverity, openActItems, pastCapBlockers } from "@dev-loops/core/loop/gate-fanin";
import { decideCapRound, isFocusFileSpent } from "@dev-loops/core/loop/review-round-cap";
import { HUMAN_DECISION_RECOVERY, specDigestFromBody } from "@dev-loops/core/loop/spec-authority";
import { buildContainmentMap, isCommitContainedByHead } from "../github/_commit-containment.mts";
import { readCountedRollup } from "../github/observe-head-ci.mts";
import { workOrderDigest } from "../github/_work-order-protocol.mts";
import { checkLowOnlyDraftExit, loadDeliveredHandoff, verifyFixerDisposition } from "../github/verify-fixer-disposition.mts";
import { fetchGithubReviewThreadsPayload } from "../github/capture-review-threads.mts";
import { countUnresolvedGateAuthoredThreadsFromRawNodes, declineClosedFingerprints, isStaleJudgeActFingerprint, priorPreApprovalCodeAct } from "../github/_round-ledger.mts";
import { fingerprintFinding } from "../github/_gate-finding-text.mts";
import { fixedActThreadMembers, isDeferredGateThread, parseFindingMarker, readableFindingMarkers, resolvedGateThreadsOf, startsUnreadable } from "../github/_finding-markers.mts";
import { resolveAuthenticatedLogin } from "../github/_viewer-login.mts";
import { detectPostConvergenceSignificantChange } from "./_post-convergence-change.mts";
import { detectCheckpointEvidence, loadPolicyConfig } from "../github/detect-checkpoint-evidence.mts";
import { evaluateCopilotConvergence } from "@dev-loops/core/loop/merge-approval";
import { resolveCarriedConvergence, resolvePostConvergenceReviewSuppressed } from "./_copilot-convergence-carry.mts";
import { copilotBodyJudgePath, readReviewMarkerCommits } from "../github/_copilot-body-disposition.mts";
import { readCopilotFacts } from "./_copilot-loop-snapshot.mts";
import { evaluateToolchainAuthority, gitEnvNoDirOverrides, resolveGateArtifactTmpRoot, resolveLedgerCheckouts, resolveRepoRoot } from "./_repo-root-resolver.mts";
import { releaseAsyncRunnerOwnership } from "./_pr-runner-coordination.mts";
import { fetchCopilotRequested } from "./_copilot-review-request-status.mts";
import { renderCliText } from "@dev-loops/core/loop/cli-command";
import { gateActionsWith } from "@dev-loops/core/loop/gate-actions";
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken, type Sink } from "../lib/jq-output.mts";
import { loadCommentTrustConfigOrExit } from "../github/_comment-trust-config.mts";
// Gate-coordination terminal stop actions where the dev-loop run is completing
// or stopping (success OR stop). The runner-coordination lock is auto-released
// at these boundaries so a fresh re-dispatch on the same PR acquires the lock
// without a takeover. The Copilot-loop terminal release in `loop handoff`
// only covers Copilot-loop terminal states (CLEAN_CONVERGED / BLOCKED / DONE);
// a merge-ready PR that is NOT in a Copilot-loop terminal state would
// otherwise hold a stale claim until the 30-min TTL. This set is the
// gate-coordination counterpart: it fires at every run-completion/stop
// boundary the agent reaches via this command (`main`). `releaseAsyncRunnerOwnership`
// is env-aware (no-op without DEVLOOPS_RUN_ID) and best-effort/non-fatal, so
// it is safe for the conductor (polls all PRs with no run id). It only ever
// clears a claim THIS run owns. A readOnly reader releases nothing.
export const TERMINAL_RUNNER_RELEASE_ACTIONS = new Set(gateActionsWith("releasesClaim"));
const UNMERGED_GIT_STATUS_CODES = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);
const USAGE = `Usage: detect-pr-gate-coordination-state.mjs --repo <owner/name> --pr <number>
Determine which PR gate/transition is legal next for a pull request.
Required:
  --repo <owner/name>   Repository slug (e.g. owner/repo)
  --pr <number>         Pull request number
Optional:
  --lightweight   This PR is light-dispatched (#1210): compose the Copilot
                  round cap with localImplementation.lightMode.maxCopilotRounds
                  (default 1) via min(lightMode.maxCopilotRounds,
                  refinement.maxCopilotRounds) instead of using
                  refinement.maxCopilotRounds alone. refinement.maxCopilotRounds:
                  0 still disables Copilot rounds even with --lightweight.
  --spike          This PR is a spike run: relax the required designer/vision
                  recorded-evidence check like the other relaxed-gate
                  carve-outs (#1443).
  --read-only     Post and edit no PR comment (a base-merge carry that is not
                  yet recorded reports at its earlier head), write no Copilot
                  body judge file and no coordination snapshot, read no local
                  conflict files, skip the stale or exited runner claim
                  refusal, release no runner claim and write no gate state
                  record. The base ref fetch is unchanged.
                  Without it, the result is also recorded for \`loop board\` in
                  tmp/gate-coordination/<repo-slug>/pr-<n>/result.json of the
                  main checkout; no gate reads that record.
  --operator-focus-file <path>
                  Operator decision file (GATE-EXEC-OPERATOR-FOCUS, items with
                  fingerprint and decision): a decision on every act item of
                  the latest judged round clears a cap brake stop.
                  Deferred and rejected items also select the body-only
                  rerun after a PR-body edit (GATE-EXEC-BODY-ONLY-RERUN).
  --designer-review-evidence <path>
                  Path to the designer/vision loop's recorded evidence JSON
                  (the existing outcome + artifact bundle, no new schema).
                  Surfaces the recorded evidence so AC1's pass branch is
                  reachable (#1443) — a rendered-HTML diff with satisfied
                  recorded evidence passes; without recorded evidence it blocks.
  --expected-issue <n>  Declare the tracker issue this PR is expected to close
                  (ARTIFACT-LIGHTWEIGHT-BODY-INVARIANTS, #1628). For a draft PR
                  with no linked issue this switches the body-spec validation
                  from issue-less mode to expectedIssue mode, so a dropped
                  \`Closes #N\` surfaces missing_closing_issue_reference instead
                  of validating clean as an issue-less body.
Output (stdout, JSON):
  {
    "ok": true,
    "repo": "owner/repo",
    "pr": 266,
    "currentHeadSha": "...",
    "mergeStateStatus": "DIRTY",
    "conflictFiles": ["config.test.mjs", "extension/README.md"],
    "lifecycleState": "pr_ready_no_feedback",
    "loopDisposition": "action_required",
    "gateBoundary": "conflict_resolution",
    "draftGate": {
      "visible": true,
      "markerVisible": false,
      "anyVisible": true,
      "currentHead": false,
      "contractComplete": false,
      "currentHeadClean": false,
      "headSha": "c94679e",
      "verdict": "clean"
    },
    "preApprovalGate": {
      "visible": false,
      "markerVisible": false,
      "anyVisible": false,
      "currentHead": false,
      "contractComplete": false,
      "currentHeadClean": false,
      "headSha": null,
      "verdict": null
    },
    "refinementArtifact": {
      "status": "present",
      "specSource": "linked_issue",
      "reason": "...",
      "finding": "missing_refinement_artifact" | "missing_ac_dod_matrix" | "malformed_ac_dod_matrix" | "missing_explicit_non_goals" | null
    },
    "allowedNextActions": ["resolve_merge_conflicts"],
    "forbiddenActions": ["run_pre_approval_gate", "declare_merge_ready"],
    "nextAction": "resolve_merge_conflicts",
    "reason": "...",
    "fixerDispositionWarning"?: { "warning": "...", "incomplete": [{ "threadId": "...", "failedStep": "..." }] },
    "capBrakesWarning"?: "GATE-EXEC-CAP-BRAKES (advisory): ...",
    "baseFreshness"?: { "status": "...", "base": "main", "newerCommits"?: ["..."], "recovery"?: "..." },
    "blockedOn"?: "operator_decision",
    "agentRemedy"?: { "command": "...", "summary": "..." },
    "recovery"?: "...",
    "toolchain": { "root": "...", "headSha": "..."|null, "selfHosting": true|false }
  }
  (toolchain names the checkout that answered, its HEAD, and whether the PR changes the gate toolchain of this repository; headSha is null when selfHosting is false)
  (a self-hosting PR whose head is neither the toolchain HEAD nor one of its ancestors is refused with toolchain_head_mismatch: run this script from the worktree that holds the PR head)
  (recovery names the focus-file commands and latest fingerprints for a round ceiling refusal, or the fix_ci_failure route including agentRemedy.command and the emit-fixer-work-order.mjs --phase full --ci-file step for failing CI)
  (a report_blocked result, and a reply_resolve_review_threads or
  address_review_feedback result that carries a remedy, has exactly one of
  agentRemedy (when the repo and PR form an agent command) or blockedOn (when
  they cannot, or the state needs an operator decision; a reconcile_draft_gate
  result carries neither). Results listed in KNOWN_GAPS in
  packages/core/src/loop/gate-no-dead-end.mts carry neither until the
  issue 3105 slices that remove them land)
  (the draft-branch and ciHold pending wait_for_ci results carry the wait
  agentRemedy when the repo and PR form an agent command; the waiting_for_ci
  lifecycle result, the round_cap_reached pending-CI hold and the
  mergeable=UNKNOWN wait_for_ci hold carry none)
  (fixerDispositionWarning is present only when the fixer disposition is
  incomplete; it is advisory and blocks nothing, ADR 0155)
  (refinementArtifact.planDocPath is present only when specSource is
  "plan_file"; the key is omitted entirely for "linked_issue" and "pr_body")
Error output (stderr, JSON):
  { "ok": false, "error": "...", "usage": "..." }
  { "ok": false, "error": "..." }
  An unusable compare answer prints one plain-text line on stderr, before any JSON error, and does not change the exit code.
  An open PR with changed files whose origin/<base> settings cannot be read or do not load is refused with config_load_failed.
${JQ_OUTPUT_USAGE}
Exit codes:
  0  Success
  1  Argument error or gh/runtime failure
  2  Invalid --jq filter
  3  Comment trust config refused (stderr JSON with a state field)`.trim();
const parseError = buildParseError(USAGE);
// The target and the GitHub answers are parsed JSON; each field is checked where it is read.
type Json = any;
interface DetectOptions {
  help: boolean;
  repo?: string;
  pr?: number;
  lightweight: boolean;
  expectedIssue?: number;
  designerReviewEvidence?: string;
  spike: boolean;
  readOnly?: boolean;
  operatorFocusFile?: string;
  jq?: string;
  silent?: boolean;
  fields?: string;
}
/** A run of one PR; every other option is optional. */
type DetectTarget = Partial<DetectOptions> & { repo: string; pr: number };
type BaseOnlyMerge = (merge: { fromHead: string; head: string; mainRef: string; repoRoot: string }, read?: { onUnread?: () => void }) => Promise<boolean>;
type ThreadsInput = ReturnType<typeof parseReviewThreads>;
interface FixerDispositionArgs {
  repo: string;
  pr: number;
  currentHeadSha: string;
  parsedThreads: ThreadsInput | (() => ThreadsInput | Promise<ThreadsInput>);
}
/** The fields of a PR read that a gate-thread scan uses. */
interface ThreadScan {
  threadsPayload: Json[];
  repo: string;
  pr: number;
  currentHeadSha: string;
  runtime: DetectRuntime;
}
interface CapBrakeFacts {
  gate: string;
  round: number;
  cap?: number;
  forecastWloc: number | null;
  wholeLogicLoc?: number;
  growthReadError?: string;
  items: string[];
  operatorCleared?: boolean;
}
interface FixerEvidence {
  complete: boolean;
  incomplete: Array<{ threadId?: string; reviewId?: string; expectedCommit?: unknown; failedStep: string }>;
  carriedFromHead?: string;
  activeFixer?: unknown;
}
// The arguments of buildGateCoordinationEvaluatorInput beside the loaded context.
interface EvaluatorArgs {
  context: Json;
  maxCopilotRounds: number | null;
  draftGateConfig: Json;
  preApprovalGateConfig: Json;
  postConvergenceSignificantChange: boolean;
  designerReviewExempt?: boolean;
  designerReviewEvidence?: Json;
  uiE2ePolicy?: UiE2ePolicy | null;
  earlySurface?: { adrTripwire?: Json; sizeBudget?: Json } | null;
  conflictFiles?: string[] | typeof NOT_READ;
  draftRoundRefused?: boolean | typeof NOT_READ | null;
  preApprovalRefusal?: Json;
  draftFocusSpent?: boolean | typeof NOT_READ;
  draftRefusedItems?: string[] | typeof NOT_READ;
  roundGrant?: Json;
  draftOpenActList?: Json;
  bodyOnlyRetire?: boolean | typeof NOT_READ;
  lowOnlyExit?: { headSha: string; fixedHeadSha: string; operatorFocus?: boolean } | typeof NOT_READ | null;
  operatorFocus?: boolean;
  capBrakes?: CapBrakeFacts | typeof NOT_READ | null;
}
// The injected seams of a run; every one is optional.
interface DetectRuntime {
  env?: NodeJS.ProcessEnv;
  ghCommand?: string;
  runChild?: typeof defaultRunChild;
  cwd?: string;
  repoRoot?: string;
  readOnly?: boolean;
  guardToolchain?: boolean;
  toolchain?: Parameters<typeof evaluateToolchainAuthority>[1];
  deferred?: Set<string>;
  loginOnce?: () => ReturnType<typeof resolveAuthenticatedLogin>;
  checkpointDir?: string;
  baseOnlyMerge?: typeof fixerEmitCarryAccepts;
  coordinationSnapshotRoot?: string;
  // early-surface-checks has no parameter types yet, so its inferred signature lacks the required keys.
  evaluateEarlySurface?: (args: Json) => Promise<EvaluatorArgs["earlySurface"]>;
  checkBaseFreshness?: typeof checkBaseFreshness;
  evaluateSize?: typeof evaluatePrSizeBudget;
  releaseAsyncRunnerOwnershipImpl?: (args: Parameters<typeof releaseAsyncRunnerOwnership>[0]) => Promise<{ status?: string }>;
  recordIo?: RecordIo;
}

export function parseDetectPrGateCoordinationCliArgs(argv: string[]) {
  const options: DetectOptions = {
    help: false,
    repo: undefined,
    pr: undefined,
    lightweight: false,
    expectedIssue: undefined,
    designerReviewEvidence: undefined,
    spike: false,
  };
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      repo: { type: "string" },
      pr: { type: "string" },
      lightweight: { type: "boolean" },
      spike: { type: "boolean" },
      "read-only": { type: "boolean" },
      "expected-issue": { type: "string" },
      "designer-review-evidence": { type: "string" },
      "operator-focus-file": { type: "string" },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  for (const token of tokens) {
    if (token.kind === "positional") {
      throw parseError(`Unknown argument: ${token.value}`);
    }
    if (token.kind !== "option") {
      continue;
    }
    if (token.name === "help") {
      options.help = true;
      return options as DetectOptions & DetectTarget; // a help result is read for `help` only
    }
    if (token.name === "repo") {
      options.repo = requireTokenValue(token, parseError).trim();
      continue;
    }
    if (token.name === "pr") {
      options.pr = parsePrNumber(requireTokenValue(token, parseError), parseError);
      continue;
    }
    if (token.name === "lightweight") {
      options.lightweight = true;
      continue;
    }
    if (token.name === "spike") {
      options.spike = true;
      continue;
    }
    if (token.name === "read-only") {
      options.readOnly = true;
      continue;
    }
    if (token.name === "expected-issue") {
      options.expectedIssue = parsePositiveInteger(requireTokenValue(token, parseError), "--expected-issue", parseError);
      continue;
    }
    if (token.name === "designer-review-evidence") {
      options.designerReviewEvidence = requireTokenValue(token, parseError).trim();
      continue;
    }
    if (token.name === "operator-focus-file") {
      options.operatorFocusFile = requireTokenValue(token, parseError).trim();
      if (options.operatorFocusFile.length === 0) throw parseError("--operator-focus-file must not be empty/whitespace-only");
      continue;
    }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    throw parseError(`Unknown argument: ${token.rawName}`);
  }
  if (options.repo === undefined || options.pr === undefined) {
    throw parseError("detect-pr-gate-coordination-state requires both --repo <owner/name> and --pr <number>");
  }
  try {
    parseRepoSlug(options.repo);
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  return options as DetectOptions & DetectTarget; // the missing --repo and --pr check ran above
}
export function parseGitStatusConflictFiles(text: unknown) {
  if (typeof text !== "string" || text.length === 0) {
    return [];
  }
  const records = text.includes("\0")
    ? text.split("\0")
    : text.split(/\r?\n/);
  const conflictFiles: string[] = [];
  for (const rawRecord of records) {
    if (rawRecord.length < 4) {
      continue;
    }
    const status = rawRecord.slice(0, 2);
    if (!UNMERGED_GIT_STATUS_CODES.has(status)) {
      continue;
    }
    const rawPath = rawRecord.slice(3);
    if (rawPath.trim().length > 0 && !conflictFiles.includes(rawPath)) {
      conflictFiles.push(rawPath);
    }
  }
  return conflictFiles;
}
// The target also carries the command's own `--fields`, which are no pull request fields.
const fetchPrFacts = ({ repo, pr }: Json, { env }: Json) => readPrGateFacts({ repo, pr }, { env });

// Only `mergeable` and `mergeStateStatus` change while GitHub settles, so the
// re-polls read just those two plus `headRefOid`. A re-poll that sees a different
// head falls back to one full fetch, so `mergeable` always belongs to the head returned.
const fetchPrMergeable = async (target: Json, { env }: Json) => (await viewPr({ ...target, fields: "headRefOid,mergeable,mergeStateStatus" }, { env })).pr;

// GitHub computes `mergeable` asynchronously, so a freshly-pushed head briefly
// reads `UNKNOWN`. After the initial fetch, re-poll up to `maxPolls` more times
// while the value stays UNKNOWN (so at most 1 + maxPolls total fetches) before
// deciding; never treat a transient UNKNOWN as a pass — the caller fails closed
// to recheck if it never settles. If the last allowed re-poll sees a new head, the
// result is `{ headRefOid: <new>, headMoved: true, mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN", stale: true }`
// with no other field; loadPrGateCoordinationContext fails closed on it.
export async function fetchPrFactsWithSettledMergeable(
  options: Json,
  {
    env = process.env,
    maxPolls = 3,
    pollDelayMs = 1500,
    sleep = (ms: number) => new Promise((r) => setTimeout(r, ms)),
  }: Json = {},
) {
  let prData = await fetchPrFacts(options, { env });
  let polls = 0;
  while (String(prData?.mergeable || "").toUpperCase() === "UNKNOWN" && polls < maxPolls) {
    polls += 1;
    await sleep(pollDelayMs);
    const next = await fetchPrMergeable(options, { env });
    if (typeof next?.headRefOid === "string" && next.headRefOid !== "" && next.headRefOid === prData?.headRefOid) {
      prData = { ...prData, mergeable: next.mergeable ?? prData.mergeable, mergeStateStatus: next.mergeStateStatus ?? prData.mergeStateStatus };
    } else if (polls < maxPolls) {
      // The head-change full fetch counts against the cap too.
      polls += 1;
      prData = await fetchPrFacts(options, { env });
    } else {
      // Cap edge: the last narrow re-poll saw a new head and no further gh call is allowed.
      // Return only the new head with `stale: true`, so no superseded-head field reads as current.
      return { headRefOid: next.headRefOid, headMoved: true, mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN", stale: true };
    }
  }
  return prData;
}
// Changed-file paths from the `files` of the pull request read. Feeds the path-triggered
// UI e2e scoping precondition in the evaluator.
export function extractChangedFiles(prData: Json): string[] {
  const files = Array.isArray(prData?.files) ? prData.files : [];
  return files
    .map((entry: Json) => (typeof entry?.path === "string" ? entry.path : null))
    .filter((p: unknown) => typeof p === "string" && p.length > 0);
}

// Whether the browser tests passed for this head, read deterministically from
// the statusCheckRollup: every check of `uiE2e.checks` that is present must be
// SUCCESS or SKIPPED. Returns null when none is present in the rollup (unknown → the
// evaluator fails closed), false if any present one is neither, true if
// all present ones are one of the two.
export function deriveUiE2ePassed(prData: Json, checkNames: readonly string[]) {
  const rollup = Array.isArray(prData?.statusCheckRollup) ? prData.statusCheckRollup : [];
  const wanted = new Set(checkNames);
  const present = rollup.filter((entry: Json) => wanted.has(entry?.name) || wanted.has(entry?.context));
  if (present.length === 0) return null;
  return present.every((entry: Json) => {
    const conclusion = String(entry?.conclusion ?? "").toUpperCase();
    const state = String(entry?.state ?? "").toUpperCase();
    // SKIPPED = "not applicable to this run" (e.g. viewer-smoke when no viewer files changed) — not a failure.
    return conclusion === "SUCCESS" || conclusion === "SKIPPED" || state === "SUCCESS" || state === "SKIPPED";
  });
}

// Load the loop's recorded designer/vision evidence from a JSON file passed via
// the --designer-review-evidence read seam. Returns null when the path is absent
// (nothing recorded -> the evaluator fails closed); throws on an unreadable or
// malformed file rather than silently treating it as absent.
export async function loadRecordedDesignerEvidence(evidencePath: unknown) {
  if (!evidencePath || typeof evidencePath !== "string" || evidencePath.length === 0) {
    return null;
  }
  const text = await readFile(evidencePath, "utf8");
  const parsed = JSON.parse(text);
  // Reject a JSON value whose type cannot describe recorded evidence. A bare
  // string/number/boolean parses fine but would surface downstream as a
  // misleading "missing evidence" gate failure; report the malformed type
  // directly instead of silently falling through to a confusing verdict.
  if (parsed !== null && typeof parsed !== "object") {
    throw new Error(
      `--designer-review-evidence file must contain a JSON object or array, got ${typeof parsed}`,
    );
  }
  return parsed;
}

// Total changed lines across a PR's changed files (additions + deletions),
// as a raw-diff line total, independent of the weighted size-budget LOC that
// resolveGateDispatchMode caps on. Returns 0 when no line data is available.
export function countPrChangedLines(prData: Json) {
  const files = Array.isArray(prData?.files) ? prData.files : [];
  let total = 0;
  for (const f of files) {
    const additions = Number(f?.additions);
    const deletions = Number(f?.deletions);
    total += (Number.isFinite(additions) ? additions : 0) + (Number.isFinite(deletions) ? deletions : 0);
  }
  return total;
}

// Whether a light/spike relaxed-gate carve-out exempts the required
// designer/vision recorded-evidence check. Light-dispatched, spike,
// or a change under the configured light-mode threshold (files AND lines)
// exempts. The threshold uses raw file and line counts, independent of the
// weighted cap in resolveGateDispatchMode. When changed-lines data is unavailable the line dimension is
// treated as within threshold, preserving files-only behavior for callers
// that lack it.
export function deriveUiDesignerReviewExempt({
  lightweight = false,
  spike = false,
  changedFiles = [],
  changedLines,
  config = {},
}: { lightweight?: boolean; spike?: boolean; changedFiles?: string[]; changedLines?: number; config?: Json } = {}) {
  if (lightweight || spike) return true;
  const threshold = resolveLightMode(config);
  if (!threshold) return false;
  const filesExempt = Array.isArray(changedFiles) && changedFiles.length <= threshold.maxFiles;
  if (!filesExempt) return false;
  if (typeof changedLines === "number" && Number.isFinite(changedLines)) {
    return changedLines <= threshold.maxLines;
  }
  return true;
}

// Ordered, de-duplicated list of ALL closing-referenced issue numbers for a PR.
// Umbrella PRs legitimately close multiple issues, so the refinement guard
// resolves against every one of them, not just a unique single ref. Falls back to
// the body's closing keywords (bare `#N` only, so another repository's number never resolves here), then to a `Refs #N [slice: <id>]` line.
export function resolveLinkedIssuesFromPr(prData: Json) {
  if (!prData || typeof prData !== "object") return [];
  const dedupe = (nums: number[]) => {
    const seen = new Set();
    const out: number[] = [];
    for (const n of nums) {
      if (Number.isInteger(n) && n > 0 && !seen.has(n)) {
        seen.add(n);
        out.push(n);
      }
    }
    return out;
  };
  const closing = Array.isArray(prData.closingIssuesReferences) ? prData.closingIssuesReferences : [];
  const closingNumbers = dedupe(closing.map((entry: Json) => Number(entry?.number)));
  if (closingNumbers.length > 0) {
    return closingNumbers;
  }
  const body = typeof prData.body === "string" ? prData.body : "";
  if (body.length === 0) return [];
  const closingFromBody = extractClosingIssueNumbers(body, { bareOnly: true });
  if (closingFromBody.length > 0) return closingFromBody;
  // A Refs slice body with no real closing reference (code-span quotes do not count) resolves its slice issue, like the PR-body checks.
  const slice = extractSliceRef(body);
  return slice?.keyword === "Refs" ? [slice.issue] : [];
}

// The digests the spec sources have now: the single linked issue body and the PR description, the issue when it holds a formal spec, the description when it holds a formal or scope-only spec. A round may have used either, so a pending human decision is answered only when its digest differs from both. Empty when the issue was not read or several are linked, so it stays open.
function currentSpecDigests(prData: Json, issueBodies: Map<number, string>) {
  const linked = resolveLinkedIssuesFromPr(prData);
  if (linked.length > 1 || linked.some((n) => !issueBodies.has(n))) return [];
  const digestOf = (body: string | undefined, options?: Parameters<typeof specDigestFromBody>[1]) => {
    try {
      return specDigestFromBody(body ?? "", options);
    } catch {
      return null;
    }
  };
  const issueDigest = linked.length === 1 ? digestOf(issueBodies.get(linked[0])) : null;
  return [issueDigest, digestOf(prData?.body, { prDescription: true })].filter(Boolean);
}

async function fetchIssueBody({ repo, issue }: Json, { env = process.env } = {}) {
  try {
    const { issue: payload } = await viewIssue({ repo, issue, fields: "body" }, { env });
    return typeof payload?.body === "string" ? payload.body : "";
  } catch {
    return null;
  }
}
// Plan-file promotion PRs (P4, `buildPromotionPrBody`) carry no linked issue by
// design; the PR body instead names the committed plan doc as the spec-of-record
// verbatim (marker owned by plan-file-promote-contract.mts). Matching that
// literal marker is how the refinement check tells a promoted plan-file PR
// apart from an ordinary issue-less body.

// Resolve the refinement artifact for a PR with zero linked issues,
// directly from its own body. The sanctioned three-origin model
// (artifact-authority-contract.md) backs a draft PR with a linked issue, a
// promoted plan file, or the PR body itself as the spec-of-record; only the
// first fetches an issue body, so this never needs a network call.
// `specSource` here (linked_issue|pr_body|plan_file) is a distinct enum from
// handoff-envelope.mts's CANONICAL_SPEC_SOURCE (phase_doc|pr_body): same field
// name, different object, different value space — never conflate the two.
async function resolveNoIssueRefinementArtifact(body: string, expectedIssue: number | null) {
  const { detectIssueRefinementArtifact } = await import("@dev-loops/core/loop/issue-refinement-artifact");
  const { validatePrBodySpec } = await import("@dev-loops/core/loop/pr-body-spec");
  const planDocMatch = PLAN_FILE_PROMOTION_DOC_PATH_PATTERN.exec(body);
  if (planDocMatch) {
    const planDocPath = planDocMatch[1].trim();
    // The marker sentence alone is spoofable (any body can paste it): require the
    // body to still carry real AC/DoD checklist content, the same invariant
    // `buildPromotionPrBody` actually embeds, before trusting the plan-file claim.
    // Deliberately narrower than `artifact.hasACs`: that flag also turns true on a
    // bare linked-refinement-doc mention (no checklist items at all), which is the
    // right OR for a linked ISSUE body but not for a plan-file promotion PR body —
    // a plan-file claim must be backed by actual AC/DoD checklist items, not just
    // another doc mention next to the marker.
    // Plan-file promotion is issue-less by design (`buildPromotionPrBody`
    // neutralizes closing keywords): any closing reference the body carries —
    // including the cross-repo `owner/repo#N` form validatePrBodySpec also
    // accepts — means the body would auto-close an issue it doesn't actually
    // back. Reuse validatePrBodySpec's closing-reference extraction
    // (issueLess mode's `closesIssues`) instead of a second regex.
    const closesIssues = validatePrBodySpec({ body, issueLess: true }).closesIssues;
    if (closesIssues.length > 0) {
      return {
        status: "missing",
        linkedIssue: null,
        linkedIssues: [],
        specSource: REFINEMENT_ARTIFACT_SPEC_SOURCE.PLAN_FILE,
        planDocPath,
        reason: `PR body names the promoted plan doc \`${planDocPath}\` as the spec-of-record but also carries a GitHub closing reference (${closesIssues.map((n) => `#${n}`).join(", ")}); plan-file promotion is issue-less by design and must not carry a reference that would auto-close an issue it doesn't back.`,
        finding: "missing_refinement_artifact",
      };
    }
    const artifact = detectIssueRefinementArtifact({ body });
    if (artifact.acItems.length > 0 || artifact.dodItems.length > 0) {
      return {
        status: "present",
        linkedIssue: null,
        linkedIssues: [],
        specSource: REFINEMENT_ARTIFACT_SPEC_SOURCE.PLAN_FILE,
        planDocPath,
        acItems: artifact.acItems,
        dodItems: artifact.dodItems,
        sections: artifact.sections,
        reason: `Refinement artifact present via the promoted plan doc \`${planDocPath}\` the PR body carries as the spec-of-record (plan-file promotion; no linked issue required).`,
        finding: null,
      };
    }
    return {
      status: "missing",
      linkedIssue: null,
      linkedIssues: [],
      specSource: REFINEMENT_ARTIFACT_SPEC_SOURCE.PLAN_FILE,
      planDocPath,
      reason: `PR body names the promoted plan doc \`${planDocPath}\` as the spec-of-record but carries no Acceptance criteria / DoD checklist content (${artifact.reason}); a bare marker sentence cannot satisfy the refinement check.`,
      finding: "missing_refinement_artifact",
    };
  }
  const specResult = Number.isInteger(expectedIssue)
    ? validatePrBodySpec({ body, expectedIssue })
    : validatePrBodySpec({ body, issueLess: true });
  if (specResult.ok) {
    return {
      status: "present",
      linkedIssue: expectedIssue,
      linkedIssues: expectedIssue ? [expectedIssue] : [],
      specSource: REFINEMENT_ARTIFACT_SPEC_SOURCE.PR_BODY,
      acItems: specResult.acItems,
      dodItems: specResult.dodItems,
      sections: specResult.sections,
      reason: Number.isInteger(expectedIssue)
        ? `Refinement artifact present via the PR body itself for tracker-backed issue #${expectedIssue} (validate-pr-body-spec clean).`
        : "Refinement artifact present via the PR body itself (issue-less lightweight PR-body-as-spec; validate-pr-body-spec --no-issue clean).",
      finding: null,
    };
  }
  const reason = Number.isInteger(expectedIssue)
    ? `PR body fails the tracker-backed spec-of-record validation for expected issue #${expectedIssue} (validate-pr-body-spec: ${specResult.errors.map((e) => e.code).join(", ")}).`
    : `No usable spec: the PR closes no resolvable same-repo issue (no closing keyword with a bare #n was found outside code, and no \`Refs #<n> [slice: <id>]\` line) and names no promoted plan doc, and the PR body fails the issue-less lightweight spec-of-record validation (validate-pr-body-spec --no-issue: ${specResult.errors.map((e) => e.code).join(", ")}). Recovery: add the slice line \`Refs #<n> [slice: <id>]\`, or use \`Closes #<n>\`.`;
  return {
    status: "missing",
    linkedIssue: null,
    linkedIssues: [],
    specSource: REFINEMENT_ARTIFACT_SPEC_SOURCE.PR_BODY,
    reason,
    finding: "missing_refinement_artifact",
  };
}

// Fetch and evaluate every closing-referenced issue. An umbrella PR's scope is
// refined if AT LEAST ONE linked issue carries a refinement artifact. Shared
// by the draft/closed/merged enforcement path AND the ready-PR informational
// path so the two never drift on what counts as a fetched/evaluated artifact.
// The ready-PR path reuses the SAME evaluated results to surface the
// spec-of-record's AC data (acItems/uncheckedAcItems) for the pre_approval_gate
// unticked-AC check without re-deriving it.
async function evaluateLinkedIssueArtifacts(linkedIssues: number[], { repo, env, issueBodies }: { repo?: string; env?: NodeJS.ProcessEnv; issueBodies?: Map<number, string> }) {
  const { detectIssueRefinementArtifact } = await import("@dev-loops/core/loop/issue-refinement-artifact");
  // Anchor linked refinement doc resolution to the repo root, never the
  // ambient cwd — cwd is untrusted in this script (children run with
  // cwd: repoRoot) and a subdirectory invocation would false-block refined
  // issues whose tmp/refinement/*.md docs resolve only from the root.
  const docAnchor = resolveRepoRoot(process.cwd());
  const evaluated: Array<{ issue: number; artifact: Json; forecastWloc?: number | null }> = [];
  for (const issue of linkedIssues) {
    const body = await fetchIssueBody({ repo, issue }, { env });
    if (body === null) {
      evaluated.push({ issue, artifact: null });
      continue;
    }
    issueBodies?.set(issue, body);
    // A linked refinement doc satisfies the artifact check only when it
    // actually resolves. Paths follow the `tmp/refinement/*.md` convention,
    // anchored to the repo root (see docAnchor above).
    evaluated.push({
      forecastWloc: Math.max(0, ...forecastWlocs(body)) || null,
      issue,
      artifact: detectIssueRefinementArtifact({
        body,
        resolveLinkedDoc: (p: string) => existsSync(path.isAbsolute(p) ? p : path.resolve(docAnchor, p)),
      }),
    });
  }
  const refinedIssues = evaluated
    .filter((e) => e.artifact && e.artifact.hasACs === true)
    .map((e) => e.issue);
  const firstPresent = evaluated.find((e) => e.artifact && e.artifact.hasACs === true);
  const firstFetched = evaluated.find((e) => e.artifact !== null);
  const allFailed = evaluated.every((e) => e.artifact === null);
  // A failed body fetch leaves the forecast unread only when that issue could be the forecast source: one listed before the first issue with ACs, or any failed issue when none has ACs. With no forecast, that is a read error and never a missing forecast line.
  const sourceIndex = firstPresent ? evaluated.indexOf(firstPresent) : evaluated.length;
  const failedIssues = evaluated.filter((e, i) => e.artifact === null && i < sourceIndex).map((e) => `#${e.issue}`);
  // `!`: a null or missing forecast compares as not above 0.
  const forecastReadFor = (forecastWloc: number | null | undefined) => (forecastWloc! > 0 || failedIssues.length === 0 ? {} : { forecastReadError: `the body of linked issue ${failedIssues.join(", ")} could not be fetched` });
  return { evaluated, refinedIssues, firstPresent, firstFetched, allFailed, forecastReadFor };
}

export async function loadRefinementArtifact({ repo, prData, prDraft, prClosed, prMerged, expectedIssue = null, issueBodies }: { repo?: string; prData: Json; prDraft?: boolean; prClosed?: boolean; prMerged?: boolean; expectedIssue?: number | null; issueBodies?: Map<number, string> }, { env = process.env }: { env?: NodeJS.ProcessEnv } = {}) {
  const linkedIssues = resolveLinkedIssuesFromPr(prData);
  if (linkedIssues.length === 0) {
    if (prDraft || (!prClosed && !prMerged)) {
      const body = typeof prData?.body === "string" ? prData.body : "";
      const artifact = await resolveNoIssueRefinementArtifact(body, Number.isInteger(expectedIssue) ? expectedIssue : null);
      if (prDraft) return artifact;
      // Ready PRs expose validated authority without re-enforcing the draft boundary.
      const prBodySpecValid = artifact.status === "present" && artifact.specSource === REFINEMENT_ARTIFACT_SPEC_SOURCE.PR_BODY;
      return { ...artifact, status: "unknown", finding: null, _onlyEnforcedWhenDraft: false, prBodySpecValid,
        reason: `Refinement enforcement applies only to draft PRs; the ready PR's spec-of-record validity is reported separately (${artifact.specSource ?? "no spec source"}, ${artifact.status === "present" ? "valid" : "not valid"}).` };
    }
    return {
      status: "unknown",
      linkedIssue: null,
      linkedIssues: [],
      reason: "No deterministically resolvable linked issue (no closingIssuesReferences and no closing keyword with a bare #n was found outside code in the body).",
    };
  }
  const scopeLabel = linkedIssues.map((n) => `#${n}`).join(", ");
  const isUmbrella = linkedIssues.length > 1;
  if (!prDraft && !prClosed && !prMerged) {
    // Ready PR: the refinement ENFORCEMENT (missing_refinement_artifact) is a
    // draft-gate boundary, so the status stays "unknown" and no finding is
    // recorded. But the linked issue's AC data is also the spec-of-record for
    // the pre_approval_gate unticked-AC check (ACCEPT-CRITERIA-VERIFY-AND-
    // REFLECT), so fetch the linked issue bodies and surface
    // acItems/uncheckedAcItems alongside the unknown status — the
    // pre_approval_gate refuses a `clean` verdict while unticked AC items
    // remain, reading exactly this field. `_onlyEnforcedWhenDraft: false`
    // keeps the draft-gate missing-enforcement off for ready PRs.
    const { evaluated, refinedIssues, firstPresent, firstFetched, allFailed, forecastReadFor } =
      await evaluateLinkedIssueArtifacts(linkedIssues, { repo, env, issueBodies });
    const base = {
      status: "unknown",
      linkedIssue: linkedIssues.length === 1 ? linkedIssues[0] : null,
      linkedIssues,
      specSource: REFINEMENT_ARTIFACT_SPEC_SOURCE.LINKED_ISSUE,
      refinedIssues,
      _onlyEnforcedWhenDraft: false,
    };
    // The PR body's own AC/DoD checklist is the derived, self-contained
    // checklist mirroring the issue matrix. Surface its unchecked boxes so the
    // pre_approval_gate can fail closed on ANY open acceptance criterion in the
    // PR body itself (completeness check), independent of the spec-of-record
    // unticked-AC read above. Sections absent from the body contribute no
    // items — the draft-exit validateTrackerBackedPrBodySpec check owns
    // requiring the sections to exist. Computed BEFORE the allFailed early
    // return: the extractor is pure and its only input (prData.body) is
    // already in hand, so this block must not be hostage to a linked-issue
    // fetch failure ("cannot verify what it cannot read" covers the
    // spec-of-record check, not this one).
    const { extractPrBodyUncheckedChecklistItems } = await import("@dev-loops/core/loop/pr-body-spec");
    const prBody = typeof prData?.body === "string" ? prData.body : "";
    const prBodyUnchecked = extractPrBodyUncheckedChecklistItems({ body: prBody });
    const prBodyUncheckedFields = {
      prBodyUncheckedAcItems: prBodyUnchecked.uncheckedAcItems,
      prBodyUncheckedDodItems: prBodyUnchecked.uncheckedDodItems,
    };
    if (allFailed) {
      return {
        ...base,
        ...prBodyUncheckedFields,
        ...forecastReadFor(null),
        reason: `Linked issue(s) ${scopeLabel} detected (${linkedIssues.length}); refinement enforcement is a draft-gate boundary and the PR is not draft. Failed to fetch issue bodies, so the spec-of-record AC data is unavailable.`,
      };
    }
    // `!`: allFailed returned above, so at least one issue was fetched and each one found has an artifact.
    const a = (firstPresent ?? firstFetched)!.artifact;
    // Union the spec-of-record AC data across EVERY successfully-fetched linked
    // issue, not just the first present one: an umbrella PR closing several
    // refined issues must refuse a clean pre_approval_gate while ANY sibling
    // issue still has an unticked AC (ACCEPT-CRITERIA-VERIFY-AND-REFLECT).
    // Reporting only the first-present issue's uncheckedAcItems would let a PR
    // whose first-linked issue is fully ticked pass clean while a later sibling
    // still has open ACs. The first-present artifact still anchors the single-
    // value fields (source/sections/linkedDoc/reason) for shape parity with the
    // draft branch.
    const fetchedArtifacts = evaluated
      .filter((e) => e.artifact !== null)
      .map((e) => e.artifact);
    // Dedupe by text (an AC repeating across sibling issues is the same AC) so an
    // umbrella PR with two issues sharing an AC wording does not double-count.
    const dedupe = (arr: Json[]) => [...new Set(arr)];
    const unionUnchecked = dedupe(fetchedArtifacts.flatMap((x) => x.uncheckedAcItems ?? []));
    const unionAc = dedupe(fetchedArtifacts.flatMap((x) => x.acItems ?? []));
    const unionDod = dedupe(fetchedArtifacts.flatMap((x) => x.dodItems ?? []));
    return {
      ...base,
      linkedIssue: (firstPresent ?? firstFetched)!.issue,
      // The forecast comes from the issue `linkedIssue` names, so the capBrakesWarning names the right gap.
      forecastWloc: (firstPresent ?? firstFetched)!.forecastWloc ?? null,
      ...forecastReadFor((firstPresent ?? firstFetched)!.forecastWloc),
      source: a.source,
      acItems: unionAc.length > 0 ? unionAc : a.acItems,
      uncheckedAcItems: unionUnchecked,
      // The fetched issues whose unticked AC items fed uncheckedAcItems.
      uncheckedAcIssues: evaluated.filter((e) => (e.artifact?.uncheckedAcItems?.length ?? 0) > 0).map((e) => e.issue),
      dodItems: unionDod.length > 0 ? unionDod : a.dodItems,
      ...prBodyUncheckedFields,
      sections: a.sections,
      linkedDoc: a.linkedDoc,
      reason: `Linked issue(s) ${scopeLabel} detected (${linkedIssues.length}); refinement enforcement is a draft-gate boundary and the PR is not draft, so the check is informational only. The spec-of-record AC data is fetched for the pre_approval_gate unticked-AC precondition (#1621).`,
      finding: null,
    };
  }
  const { evaluated, refinedIssues, firstPresent, firstFetched, allFailed, forecastReadFor } =
    await evaluateLinkedIssueArtifacts(linkedIssues, { repo, env, issueBodies });

  if (firstPresent) {
    const a = firstPresent.artifact;
    return {
      status: "present",
      linkedIssue: firstPresent.issue,
      forecastWloc: firstPresent.forecastWloc,
      ...forecastReadFor(firstPresent.forecastWloc),
      linkedIssues,
      specSource: REFINEMENT_ARTIFACT_SPEC_SOURCE.LINKED_ISSUE,
      refinedIssues,
      source: a.source,
      acItems: a.acItems,
      uncheckedAcItems: a.uncheckedAcItems ?? [],
      dodItems: a.dodItems,
      sections: a.sections,
      linkedDoc: a.linkedDoc,
      reason: isUmbrella
        ? `Refinement artifact present via linked issue #${firstPresent.issue} (umbrella PR closes ${scopeLabel}).`
        : a.reason,
      finding: a.finding,
      _onlyEnforcedWhenDraft: prDraft === true,
    };
  }

  // None of the linked issues carry a refinement artifact (or all bodies failed
  // to fetch). Report against the first linked issue for single-value consumers.
  // Note: `finding`/`missing` here is only enforced by the gate when the PR is
  // draft (`_onlyEnforcedWhenDraft`); closed/merged PRs surface it informationally.
  const firstEvaluated = evaluated[0];
  if (allFailed) {
    // Preserve prior single-issue semantics: draft → missing, else unknown.
    if (prDraft) {
      return {
        status: "missing",
        linkedIssue: firstEvaluated.issue,
        linkedIssues,
        specSource: REFINEMENT_ARTIFACT_SPEC_SOURCE.LINKED_ISSUE,
        refinedIssues,
        ...forecastReadFor(null),
        reason: `Failed to fetch body for linked issue(s) ${scopeLabel}; draft gate cannot verify a refinement artifact, treating as missing.`,
        finding: "missing_refinement_artifact",
      };
    }
    return {
      status: "unknown",
      linkedIssue: linkedIssues.length === 1 ? linkedIssues[0] : firstEvaluated.issue,
      linkedIssues,
      refinedIssues,
      ...forecastReadFor(null),
      reason: `Failed to fetch body for linked issue(s) ${scopeLabel}; refinement status is unknown.`,
    };
  }
  // Mixed branch: not allFailed, so at least one body fetched but none is
  // refined. Report against the first successfully-fetched (non-null) issue —
  // `evaluated[0]` may be a failed fetch: it still retains its `issue` field but
  // has `artifact: null` (body fetch / artifact detection failed for that issue).
  // `!`: not allFailed (returned above), so a fetched issue exists.
  const first = firstFetched!.artifact;
  return {
    status: "missing",
    linkedIssue: firstFetched!.issue,
    forecastWloc: firstFetched!.forecastWloc ?? null,
    ...forecastReadFor(firstFetched!.forecastWloc),
    linkedIssues,
    specSource: REFINEMENT_ARTIFACT_SPEC_SOURCE.LINKED_ISSUE,
    refinedIssues,
    source: first.source,
    acItems: first.acItems,
    uncheckedAcItems: first.uncheckedAcItems ?? [],
    dodItems: first.dodItems,
    sections: first.sections,
    linkedDoc: first.linkedDoc,
    reason: isUmbrella
      ? `No linked issue (${scopeLabel}) carries a refinement artifact (ACs/DoD); draft gate cannot verify a refinement artifact.`
      : first.reason,
    // Thread the detector's per-finding taxonomy through (a checklist-only
    // linked issue is a missing_ac_dod_matrix miss, not a bare artifact miss)
    // so the draft gate — the unconditional backstop for the enqueue gate's
    // matrix floor — surfaces the same finding vocabulary and guidance naming
    // the actually-missing/invalid artifact. The umbrella arm keeps the
    // generic finding: the first evaluated issue is not necessarily the one
    // whose specific matrix arm is missing across the umbrella's scope.
    finding: isUmbrella ? "missing_refinement_artifact" : (first.finding ?? "missing_refinement_artifact"),
    _onlyEnforcedWhenDraft: prDraft === true,
  };
}
async function fetchLocalConflictFiles({ env = process.env, gitCommand = "git", runChild = defaultRunChild } = {}): Promise<string[] | typeof NOT_READ> {
  let result;
  try {
    result = await runChild(
      gitCommand,
      ["-c", "core.quotepath=false", "status", "--porcelain=v1", "-z", "--untracked-files=no"],
      gitEnvNoDirOverrides(env),
    );
  } catch {
    return NOT_READ;
  }
  if (result.code !== 0) {
    return NOT_READ;
  }
  return parseGitStatusConflictFiles(result.stdout);
}
// GATE-EXEC-FIXER-DISPOSITION-BOUNDARY surface: read the durable checkpoint
// (if any) verify-fixer-disposition.mjs wrote for this exact head and
// re-verify it against LIVE thread state, never the checkpoint's own claims.
// No checkpoint recorded for this head and no delivered tackled handoff for the live head means nothing
// to enforce here (a PR with no fixer-disposition ledger entry behaves exactly as before this
// boundary existed) — returns null so the evaluator input omits the field.
// A fixer handoff delivered for the live head that lists a tackled or partially_fixed thread, or a tackled review entry, with no checkpoint, means
// verify-fixer-disposition never completed (a failed run writes none): report it incomplete as not_verified.
// Scans every execution's handoff, not the latest plan: a later emission overwrites the plan but not the handoff.
// Only absence (ENOENT) means "no handoff"; any other read or parse failure is reported incomplete like unreadable_checkpoint.
async function resolveUnverifiedFixerHandoff({ repo, pr, currentHeadSha, tmpRoot }: { repo: string; pr: number; currentHeadSha: string; tmpRoot: string }) {
  const prDir = path.join(tmpRoot, "gate-fixer", repoSlugFor(repo), `pr-${pr}`);
  const unreadable = (error: unknown) => ({
    complete: false,
    incomplete: [{ threadId: "unknown", expectedCommit: null, failedStep: `unreadable_handoff: ${error instanceof Error ? error.message : String(error)}` }],
  });
  let executions;
  try {
    executions = (await readdir(prDir)).filter((name) => /^f\d+-[0-9a-f]{8}$/.test(name));
  } catch (error: any) {
    return error?.code === "ENOENT" ? null : unreadable(error);
  }
  const incomplete = [];
  // One match rule for both branches: trimmed, case-insensitive, full head or a hex prefix of at least 7 chars.
  const matchesLiveHead = (stated: unknown) => {
    if (typeof stated !== "string") return false;
    const head = stated.trim().toLowerCase();
    const live = currentHeadSha.toLowerCase();
    return head === live || (/^[0-9a-f]{7,}$/.test(head) && live.startsWith(head));
  };
  for (const execution of executions) {
    let handoff;
    let raw;
    try {
      raw = await readFile(path.join(prDir, execution, "fixer-disposition.json"), "utf8");
      handoff = JSON.parse(raw);
    } catch (error: any) {
      if (error?.code === "ENOENT") continue;
      // A malformed handoff for another head must not block this one: read the head first.
      const stated = typeof raw === "string" ? /"headSha"\s*:\s*"([^"]*)/.exec(raw)?.[1] : undefined;
      if (stated !== undefined && !matchesLiveHead(stated)) continue;
      return unreadable(error);
    }
    if (!matchesLiveHead(handoff?.headSha)) continue;
    for (const entry of Array.isArray(handoff.dispositions) ? handoff.dispositions : []) {
      if (FIXER_COMMIT_CLAIM_KINDS.includes(entry?.disposition) && typeof entry.threadId === "string") {
        incomplete.push({ threadId: entry.threadId, expectedCommit: entry.fixingCommitSha ?? null, failedStep: FIXER_DISPOSITION_FAILED_STEP.NOT_VERIFIED });
      } else if (entry?.disposition === "tackled" && typeof entry.reviewId === "string") {
        incomplete.push({ reviewId: entry.reviewId, expectedCommit: entry.fixingCommitSha ?? null, failedStep: FIXER_DISPOSITION_FAILED_STEP.NOT_VERIFIED });
      }
    }
  }
  return incomplete.length > 0 ? { complete: false, incomplete } : null;
}

// ADR 0155: an incomplete disposition is advisory. It keeps its `incomplete` detail and adds a warning,
// with no next action and no forbidden actions, so gate coordination and Copilot requests proceed.
// The one fixer-disposition input: detect-pr-gate-coordination-state and request-copilot-review both read it here.
export async function resolveFixerDispositionInput(args: FixerDispositionArgs, runtime: DetectRuntime = {}): Promise<(FixerEvidence & { warning?: string; nextAction?: null; forbiddenActions?: string[] }) | null> {
  const result = await readFixerDispositionEvidence(args, runtime);
  if (!result || result.complete) return result;
  const detail = result.incomplete.map((entry) => `${entry.reviewId ? `review ${entry.reviewId}` : `thread ${entry.threadId}`}: ${entry.failedStep}`).join("; ");
  return {
    ...result,
    warning: `GATE-EXEC-FIXER-DISPOSITION-BOUNDARY (advisory): the fixer disposition for head ${args.currentHeadSha} is incomplete (${detail}). verify-fixer-disposition.mjs is optional; the merge gates are unchanged.`,
    nextAction: null,
    forbiddenActions: [],
  };
}

async function readFixerDispositionEvidence({ repo, pr, currentHeadSha, parsedThreads }: FixerDispositionArgs, runtime: DetectRuntime = {}): Promise<FixerEvidence | null> {
  const repoRoot = runtime.repoRoot ?? resolveRepoRoot(process.cwd());
  // Same main-anchored default verify-fixer-disposition.mjs writes under.
  const tmpRoot = resolveGateArtifactTmpRoot(repoRoot);
  // The canonical active plan can veto a checkpoint; success still needs the existing boundary below.
  const planPath = path.join(tmpRoot, "gate-fixer", repoSlugFor(repo), `pr-${pr}`, "fixer-emit-plan.json");
  let planBytes: Buffer | undefined;
  try {
    let plan;
    try {
      planBytes = await readFile(planPath);
      // JSON.parse reads a Buffer through its string conversion.
      plan = JSON.parse(planBytes as unknown as string);
    } catch (error: any) {
      if (error?.code !== "ENOENT") throw error;
    }
    if (plan !== undefined) {
      if (!plan?.workOrder || workOrderDigest(plan.workOrder) !== plan.workOrderDigest) throw new Error("active fixer plan does not match its workOrderDigest; re-emit it");
      const order = plan.workOrder;
      const foreign = (typeof order.target?.repo === "string" && order.target.repo !== repo)
        || (Number.isInteger(order.target?.pr) && order.target.pr !== pr);
      // A ci-failure, act-list or threads plan (ADR 0337) writes only { headSha }, plus ciState "pending" after a step 3 ci_pending: its evidence is the settled green CI and the next gate round, so no disposition is verifiable.
      const headOnly = ["ci-failure", "act-list", "threads"].includes(order.source);
      if (!foreign && !headOnly) {
        if (order.phase !== "full" || order.role !== "fixer" || order.target?.repo !== repo || order.target?.pr !== pr || !order.headSha) {
          throw new Error("active fixer plan is not a full-phase fixer work order for this PR");
        }
        let applicable = order.headSha === currentHeadSha;
        if (!applicable) {
          const relation = await isCommitContainedByHead({ repo, commitSha: order.headSha, headSha: currentHeadSha }, runtime);
          if (relation.retryable) throw new Error(`cannot determine active fixer head containment: ${relation.reason}`);
          applicable = relation.contained;
        }
        if (applicable) {
          const currentCheckpoint = buildLogPath({ repo, pr, gate: "fixer-disposition", headSha: currentHeadSha, tmpRoot });
          const legacyCurrent = buildLogPath({ repo, pr, gate: "fixer-disposition", headSha: currentHeadSha, tmpRoot: "tmp" });
          if (![currentCheckpoint, ...resolveLedgerCheckouts(repoRoot).map((root) => path.resolve(root, legacyCurrent))].some(existsSync)) {
            const output = path.join(path.dirname(planPath), plan.executionIdentity, "fixer-disposition.json");
            const head = await readFile(output, "utf8").then((text) => JSON.parse(text).headSha).catch(() => null);
            if (head && head !== currentHeadSha && existsSync(buildLogPath({ repo, pr, gate: "fixer-disposition", headSha: head, tmpRoot }))) {
              const checkpointPath = buildLogPath({ repo, pr, gate: "fixer-disposition", headSha: head, tmpRoot });
              const checkpoint = await readFile(checkpointPath, "utf8").then(JSON.parse);
              if (checkpoint.complete !== true) throw new Error("ancestor checkpoint is not complete; run a full gate round");
              const { handoff, delivery } = await loadDeliveredHandoff({ repo, pr, headSha: head, fixerPlan: planPath }, { repoRoot, receiptTmpRoot: tmpRoot, runtime });
              if (Object.entries(delivery).some(([key, value]) => checkpoint[key] !== value)) throw new Error("ancestor checkpoint belongs to another fixer execution");
              if (JSON.stringify(normalizeFixerDispositionHandoff(checkpoint)) !== JSON.stringify(handoff)) throw new Error("ancestor checkpoint differs from authenticated delivery");
              const relation = await isCommitContainedByHead({ repo, commitSha: head, headSha: currentHeadSha, requireAhead: true }, runtime);
              if (!relation.contained) throw new Error("ancestor checkpoint requires an ahead live head; run a full gate round");
              const threads = typeof parsedThreads === "function" ? await parsedThreads() : parsedThreads;
              const containment = await buildContainmentMap(handoff.dispositions.filter((entry: Json) => FIXER_COMMIT_CLAIM_KINDS.includes(entry.disposition)).map((entry: Json) => entry.fixingCommitSha), { repo, headSha: currentHeadSha }, runtime);
              const liveThreads = threads.threads.map((thread: Json) => ({ threadId: thread.id, isResolved: thread.isResolved, replyBodies: threads.comments.filter((comment: Json) => comment.threadId === thread.id).map((comment: Json) => comment.body) }));
              const evaluation = evaluateFixerDisposition({ handoff, liveThreads, containment, liveReviews: await readHandoffReviewMarkers(handoff, { repo, pr }, runtime) });
              // `!`: a defined plan was parsed from planBytes (this use and the next).
              if (!(await readFile(planPath)).equals(planBytes!)) throw new Error("active fixer plan changed during carry verification");
              return { complete: evaluation.ok, incomplete: evaluation.incomplete, ...(evaluation.ok ? { carriedFromHead: head } : {}) };
            }
          }
          const checked = await verifyFixerDisposition({ repo, pr, headSha: currentHeadSha, fixerPlan: planPath, check: true }, { ...runtime, repoRoot });
          if (!checked.complete) {
            const unchanged = (await readFile(planPath)).equals(planBytes!);
            return { complete: false, incomplete: checked.incomplete,
              ...(unchanged && checked.activeFixer ? { activeFixer: checked.activeFixer } : {}) };
          }
        }
      }
    }
  } catch (error: any) {
    // `!`: the left operand of `&&` checks planBytes; the callback loses the narrowing.
    const unchanged = planBytes && await readFile(planPath).then((bytes) => bytes.equals(planBytes!), () => false);
    return { complete: false, incomplete: [{ threadId: "unknown", expectedCommit: null, failedStep: `unverified_active_fixer: ${error instanceof Error ? error.message : String(error)}` }],
      ...(unchanged && error?.code === "FIXER_RESULT_MISSING" && error.activeFixer ? { activeFixer: error.activeFixer } : {}) };
  }
  const logPath = buildLogPath({ repo, pr, gate: "fixer-disposition", headSha: currentHeadSha, tmpRoot });
  // Main-anchored copy first, then a legacy checkpoint an in-flight PR wrote
  // under a checkout's own tmp/ (the old cwd-relative default), so the
  // boundary never fails open at upgrade time. Writes stay main-anchored.
  const legacyLogPath = buildLogPath({ repo, pr, gate: "fixer-disposition", headSha: currentHeadSha, tmpRoot: "tmp" });
  const candidates = [...new Set([
    path.resolve(repoRoot, logPath),
    ...resolveLedgerCheckouts(repoRoot).map((root) => path.resolve(root, legacyLogPath)),
  ])];
  let raw = null;
  for (const candidate of candidates) {
    try {
      raw = await readFile(candidate, "utf8");
      break;
    } catch (error: any) {
      // A genuine absence (no checkpoint was ever written) is the only case
      // that behaves exactly as before — a PR with no checkpoint is unaffected
      // by this boundary. Any OTHER read error (EACCES, EIO, transient FS
      // error) must be reported incomplete instead of silently looking like "no
      // checkpoint": route it through the same shape used below for a
      // recorded-but-malformed checkpoint.
      if (error?.code === "ENOENT") continue;
      return {
        complete: false,
        incomplete: [{ threadId: "unknown", expectedCommit: null, failedStep: `unreadable_checkpoint: ${error instanceof Error ? error.message : String(error)}` }],
      };
    }
  }
  if (raw === null) return resolveUnverifiedFixerHandoff({ repo, pr, currentHeadSha, tmpRoot });
  let handoff;
  try {
    handoff = normalizeFixerDispositionHandoff(JSON.parse(raw));
  } catch (error) {
    // A recorded-but-malformed checkpoint must be reported incomplete rather than
    // silently no-op — the fixer explicitly claimed tackled work here. No
    // real threadId is known for a checkpoint-level parse/schema failure, so
    // a sentinel ("unknown") is used instead of null: downstream reason
    // formatting renders `thread ${entry.threadId}` verbatim, and a raw null
    // there reads as the illegible "thread null" (matches the "expected
    // commit unknown" sentinel already used for the same reason string).
    return {
      complete: false,
      incomplete: [{ threadId: "unknown", expectedCommit: null, failedStep: `unreadable_checkpoint: ${error instanceof Error ? error.message : String(error)}` }],
    };
  }
  const tackledShas = [...new Set(
    handoff.dispositions
      .filter((entry) => FIXER_COMMIT_CLAIM_KINDS.includes(entry.disposition))
      .map((entry) => entry.fixingCommitSha),
  )];
  const containment = await buildContainmentMap(tackledShas, { repo, headSha: currentHeadSha }, runtime);
  // A caller that has not read the threads yet passes a loader, so a PR with no checkpoint costs no read.
  // A failed thread read (for example HTTP 502) makes the disposition advisory-incomplete instead of aborting the caller (ADR 0155).
  let threads;
  try {
    threads = typeof parsedThreads === "function" ? await parsedThreads() : parsedThreads;
  } catch (error) {
    return {
      complete: false,
      incomplete: [{ threadId: "unknown", expectedCommit: null, failedStep: `unverified_threads: ${error instanceof Error ? error.message : String(error)}` }],
    };
  }
  const liveThreads = threads.threads.map((thread: Json) => ({
    threadId: thread.id,
    isResolved: thread.isResolved,
    replyBodies: threads.comments.filter((comment: Json) => comment.threadId === thread.id).map((comment: Json) => comment.body),
  }));
  let liveReviews;
  try {
    liveReviews = await readHandoffReviewMarkers(handoff, { repo, pr }, runtime);
  } catch (error) {
    return {
      complete: false,
      incomplete: [{ threadId: "unknown", expectedCommit: null, failedStep: `unverified_review_markers: ${error instanceof Error ? error.message : String(error)}` }],
    };
  }
  const evaluation = evaluateFixerDisposition({ handoff, liveThreads, containment, liveReviews });
  return { complete: evaluation.ok, incomplete: evaluation.incomplete };
}

// The trusted marker commits for every review-body entry of the handoff; no review-body entry means no read.
const readHandoffReviewMarkers = (handoff: Json, ctx: Parameters<typeof readReviewMarkerCommits>[1], runtime: DetectRuntime) => readReviewMarkerCommits(handoff.dispositions.filter((entry: Json) => entry.reviewId).map((entry: Json) => entry.reviewId), ctx, runtime);

// Gate-authored unresolved thread count (ADR 0088) from a raw thread payload; an unreadable payload or login fails closed (-1).
// The login resolves once for every payload given; one count per payload comes back.
// A loadPrGateCoordinationContext run sets runtime.loginOnce, so its three readers share one `gh api user` call; any other caller resolves per call.
const loginOf = (runtime: DetectRuntime) => (runtime.loginOnce ? runtime.loginOnce() : resolveAuthenticatedLogin(runtime));

async function countUnresolvedGateThreadsOf(payloads: Json[], runtime: DetectRuntime) {
  try {
    if (payloads.every((payload: Json) => countUnresolvedGateAuthoredThreadsFromRawNodes(payload) === 0)) return payloads.map(() => 0);
    const login = await loginOf(runtime);
    return payloads.map((payload: Json) => countUnresolvedGateAuthoredThreadsFromRawNodes(payload, login));
  } catch {
    return payloads.map(() => -1);
  }
}
const countUnresolvedGateThreads = async (threadsPayload: Json, runtime: DetectRuntime) => (await countUnresolvedGateThreadsOf([threadsPayload], runtime))[0];

// GATE-EXEC-THREAD-DISPOSITION: true when at least one gate-authored thread is open and every one is a judge-act code thread whose
// recording round ran at a head other than the current head with a PR commit after it (a base merge alone does not count), read from
// the ledgers of the gate whose round the route runs (the same ledgers that round's fixed-act close reads). A question, an ambiguous ledger or a pre_approval_gate
// clean or findings-present verdict already posted at the current head (a blocked verdict does not count) gives false, and a failed read gives NOT_READ; both keep the fixer route. A round whose ledger exists
// but whose verdict is not yet posted does not block the route, so the poster can enter the gate. A thread that starts with an
// unreadable finding marker and holds no readable one does not block it either.
export async function onlyStaleGateRoundThreadsOpen({ threadsPayload, repo, pr, currentHeadSha, preApprovalGate, runtime }: ThreadScan & { preApprovalGate?: { visible?: boolean; headSha?: string | null; verdict?: string | null } | null }) {
  const gate = "pre_approval_gate";
  try {
    const login = await loginOf(runtime);
    const open = threadsPayload.filter((node: Json) => !node?.isResolved && node?.comments?.nodes?.[0]?.author?.login === login);
    if (open.length === 0) return false;
    const repoRoot = runtime.repoRoot ?? resolveRepoRoot(process.cwd());
    const tmpRoot = resolveGateArtifactTmpRoot(repoRoot);
    const head = currentHeadSha.toLowerCase();
    const posted = String(preApprovalGate?.headSha ?? "").trim().toLowerCase();
    const closesRound = preApprovalGate?.verdict === "clean" || preApprovalGate?.verdict === "findings_present";
    if (preApprovalGate?.visible && closesRound && posted && (head.startsWith(posted) || posted.startsWith(head))) return false;
    for (const node of open) {
      const body = typeof node.comments.nodes[0].body === "string" ? node.comments.nodes[0].body : "";
      const marker = parseFindingMarker(body);
      // No fixer can close a thread that starts with an unreadable marker and holds no readable one, so it must not hold the round: the clean post names the comment.
      const readable = readableFindingMarkers(body);
      if (readable.length === 0 && startsUnreadable(body)) continue;
      if (!marker || parseFindingMarker(readable[0]?.[0])?.severity === "question") return false;
      for (const [, fp] of readable) {
        let unread = false;
        if (!(await isStaleJudgeActFingerprint({ repo, pr, gate, headSha: currentHeadSha, tmpRoot, repoRoot, fp, onUnread: () => { unread = true; } }))) return unread ? NOT_READ : false;
      }
    }
    return true;
  } catch {
    return NOT_READ;
  }
}

async function hasPriorPreApprovalCodeActThreads({ threadsPayload, repo, pr, currentHeadSha, runtime }: ThreadScan) {
  const login = await loginOf(runtime);
  const repoRoot = runtime.repoRoot ?? resolveRepoRoot(process.cwd());
  let unread = false;
  const lookup = { repo, pr, repoRoot, tmpRoot: resolveGateArtifactTmpRoot(repoRoot), headSha: currentHeadSha, onUnread: () => { unread = true; } };
  for (const thread of threadsPayload) {
    const root = thread?.comments?.nodes?.[0];
    if (thread?.isResolved || root?.author?.login !== login) continue;
    const marker = parseFindingMarker(root.body);
    if (!marker || marker.severity === "question" || marker.disposition === "deferred") continue;
    for (const member of fixedActThreadMembers(root.body, marker)) {
      // A malformed member has a null fp; priorPreApprovalCodeAct returns on `malformed` before it reads it.
      if (await priorPreApprovalCodeAct({ ...lookup, ...member, review: root.pullRequestReview, round: marker.round } as Parameters<typeof priorPreApprovalCodeAct>[0])) return true;
    }
  }
  return unread ? NOT_READ : false;
}

/** One live thread read: the generic and the gate-authored unresolved counts. */
export async function fetchLiveThreadCounts(options: DetectTarget, runtime: DetectRuntime = {}) {
  const threadsPayload = await fetchGithubReviewThreadsPayload(options, runtime);
  return {
    unresolvedThreadCount: parseReviewThreads(threadsPayload).summary.unresolvedThreads,
    unresolvedGateThreadCount: await countUnresolvedGateThreads(threadsPayload, runtime),
  };
}

export async function loadPrGateCoordinationContext(options: DetectTarget, baseRuntime: DetectRuntime = {}) {
  let loginPromise: ReturnType<typeof resolveAuthenticatedLogin> | undefined;
  const runtime = { ...baseRuntime, loginOnce: () => (loginPromise ??= resolveAuthenticatedLogin(baseRuntime)) };
  // Loaded first: the carried-heads record and the judge file below are writes.
  const interpreterRepoRoot = runtime.repoRoot ?? resolveRepoRoot(process.cwd());
  const interpreterConfigResult = await loadDevLoopConfigStrict({ repoRoot: interpreterRepoRoot });
  const prData =await fetchPrFactsWithSettledMergeable(options, runtime);
  // A cap-edge result carries only the new head: no state or files, so the toolchain guard below would silently pass. Fail closed; the next run re-fetches.
  if (prData?.stale) throw new Error(`PR head moved while mergeable was still UNKNOWN (new head ${prData.headRefOid}); rerun to re-fetch`);
  const currentHeadSha = typeof prData?.headRefOid === "string" && prData.headRefOid.trim().length > 0
    ? prData.headRefOid.trim()
    : null;
  if (!currentHeadSha) {
    throw new Error("Invalid gh pr view payload: missing headRefOid");
  }
  // ADR 0117 (issue 3139): a run the toolchain guard refuses must not write or remove the shared Copilot body judge file, so the guard runs before any such write.
  const toolchain = runtime.guardToolchain ? evaluateToolchainAuthority({ repo: options.repo, pr: options.pr, prState: prData?.state, prHeadSha: currentHeadSha, changedFiles: extractChangedFiles(prData) }, runtime.toolchain) : null;
  if (toolchain?.refusal) throw new Error(toolchain.refusal);
  // The first rollup names the PR-visible checks; the counted one drops the checks of replaced runs.
  const visibleRollup = prData.statusCheckRollup;
  // Every later reader of prData judges the counted checks of this head. A moved head or an unreadable second read counts as pending.
  if (!["MERGED", "CLOSED"].includes(String(prData.state || "").toUpperCase())) {
    const { env, runChild } = runtime;
    const counted = await readCountedRollup({ repo: options.repo, pr: options.pr, headSha: currentHeadSha as string }, { env, runChild });
    prData.statusCheckRollup = counted.rollup ?? [{ status: "in_progress" }];
  }
  // Fetch Copilot requested-reviewers at the original position (before threads/graphql)
  // to preserve the gh call order existing tests expect; the reconciliation (timeline
  // fetch) is deferred to after reviewSummary is computed.
  const copilotRequested = await fetchCopilotRequested(options, runtime);
  const threadsPayload = await fetchGithubReviewThreadsPayload(options, runtime);
  const parsedThreads = parseReviewThreads(threadsPayload);
  // Gate-authored unresolved thread count (ADR 0088), reusing the SAME
  // raw thread payload already fetched above. This must count the EXACT SAME
  // set close-gate-findings.mjs/ready-for-review.mjs's own gate-close
  // assertion counts — author identity, not the marker-only superset — or
  // the two can disagree on which threads are "unresolved gate-authored" for
  // the identical PR state. A login-resolution failure fails closed (-1),
  // same as an unreadable thread payload: the detector must never guess a
  // marker-only (broader) count when the exact-author count is unavailable.
  // The `gh api user` round-trip to resolve that login only runs when the
  // cheap marker-only pass below finds at least one candidate: author
  // identity can only NARROW that count (never widen it), so a marker-only
  // 0 already proves the exact-author count is 0 too, with no gh call
  // needed. Feeding this into evaluatePrGateCoordination
  // (buildGateCoordinationEvaluatorInput below) is what reconciles this
  // detector with detect-checkpoint-evidence.mjs: neither can report
  // mark_ready_for_review/clean while the other reports unresolved threads.
  // GATE-EXEC-OPERATOR-FOCUS: the count without the threads of operator-deferred or operator-rejected findings; the deferred-clean route reads it. A -1 or malformed count still blocks.
  const deferred = runtime.deferred ?? new Set();
  const [unresolvedGateThreadCount, unresolvedUndeferredGateThreadCount = unresolvedGateThreadCount] = await countUnresolvedGateThreadsOf(
    deferred.size === 0 ? [threadsPayload] : [threadsPayload, threadsPayload.filter((node) => !isDeferredGateThread(node?.comments?.nodes?.[0]?.body, deferred))],
    runtime,
  );
  // Injects the login-narrowed count computed just above so
  // detectCheckpointEvidence's own draftGateSatisfied fold (ADR 0088) agrees
  // with this detector without a second thread-payload fetch or a second
  // `gh api user` round-trip for the identical fact.
  const gateEvidence = await detectCheckpointEvidence(options, {
    ...runtime,
    cwd: runtime.cwd ?? runtime.repoRoot,
    unresolvedGateThreadCount,
    recordCarry: !runtime.readOnly,
  });
  // When draft gate was re-passed on a different head, reset the Copilot round
  // count — only reviews after the boundary that resolveDraftGateRoundResetMs returns count.
  // Shared with request-copilot-review so both scripts compute the same
  // completed round count / cap. Prefix matching for the head SHA lets
  // shortened SHAs (7+) from gate comments match the full headRefOid.
  const draftGateResetAtMs = resolveDraftGateRoundResetMs({
    draftGate: gateEvidence.draftGate,
    currentHeadSha,
  });
  let copilotRequestNotObservableUnread = false;
  const { facts, reviewSummary, bodyFeedback } = await readCopilotFacts(
    { repo: options.repo, pr: options.pr, prData, visibleRollup, draftGateResetAtMs, parsedThreads, copilotRequested },
    { currentHeadCi: "keep_rollup", requestNotObservable: { repoRoot: runtime.repoRoot ?? resolveRepoRoot(process.cwd()), checkpointDir: runtime.checkpointDir, baseOnlyMerge: runtime.baseOnlyMerge, onUnread: () => { copilotRequestNotObservableUnread = true; } } },
    runtime,
  );
  // The gate-ENTRY body-feedback check consumes the same evaluateCopilotConvergence
  // eval the MERGE gate uses, not the raw current-head body finding.
  // `hasBodyFindingOnCurrentHead` is true for BOTH 🟡 CHANGES_RECOMMENDED
  // and 🔵 NEEDS_CLOSER_LOOK. A body-only failure no longer blocks entry
  // (the judge gets it); unresolved THREADS still block independently via
  // unresolvedThreadCount.
  //
  // A trusted copilot-body-disposition record naming the review that raised
  // the body finding clears it (readCopilotFacts). Without a
  // record, GATE-EXEC-COPILOT-BODY-TO-JUDGE routes a current-head or
  // earlier-head body-only finding to the judge and gate entry stays open
  // (see bodyRoutedToJudge below).
  const evaluatedBodyConvergence = evaluateCopilotConvergence({
    currentHeadSha,
    reviews: reviewSummary.effectiveCopilotReviews,
  });
  // GATE-EXEC-COPILOT-BODY-TO-JUDGE: a body-only finding (current or earlier
  // head) with no operator marker goes to the judge and never blocks gate entry.
  const copilotBodyJudgeFinding = bodyFeedback.judgeFinding ?? null;
  // The judge emit pins this file by default (keyed by head, shared by both
  // gates); a stale file for the head is removed. The write is atomic (temp
  // file + rename). A failure sets copilotBodyJudgeFileError and the result
  // still carries the finding.
  let copilotBodyJudgeFile = null;
  let copilotBodyJudgeFileError = null;
  // `runtime.readOnly` leaves the judge file as it is.
  if (!runtime.readOnly) try {
    const judgeFilePath = copilotBodyJudgePath({
      tmpRoot: resolveGateArtifactTmpRoot(runtime.repoRoot ?? resolveRepoRoot(process.cwd())),
      repo: options.repo,
      pr: options.pr,
      headSha: currentHeadSha,
    });
    if (copilotBodyJudgeFinding) {
      await mkdir(path.dirname(judgeFilePath), { recursive: true });
      const tempPath = `${judgeFilePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      await writeFile(tempPath, `${JSON.stringify(copilotBodyJudgeFinding, null, 2)}\n`);
      await rename(tempPath, judgeFilePath);
      copilotBodyJudgeFile = judgeFilePath;
    } else {
      await rm(judgeFilePath, { force: true });
    }
  } catch (error) {
    // Removing a stale file is best effort; only an unwritten finding is an error.
    if (copilotBodyJudgeFinding) copilotBodyJudgeFileError = error instanceof Error ? error.message : String(error);
  }
  // A finding the judge cannot receive (failed write) stays blocking: fail closed.
  const bodyFindingPresent = bodyFeedback.copilotBodyFeedbackUnresolved || bodyFeedback.copilotPriorHeadBodyFeedbackUnresolved;
  const bodyRoutedToJudge = bodyFindingPresent && copilotBodyJudgeFileError === null;
  // One rule for every finding shape: a finding that is not routed keeps gate
  // entry blocked, even when evaluateCopilotConvergence (current-head reviews
  // only) is ok for a clean current-head review.
  const copilotBodyConvergence = bodyRoutedToJudge
    ? { ...evaluatedBodyConvergence, ok: true, reason: "Copilot body feedback is routed to the judge (GATE-EXEC-COPILOT-BODY-TO-JUDGE)" }
    : bodyFindingPresent
    ? { ...evaluatedBodyConvergence, ok: false, reason: "Copilot body finding is not routed to the judge (derived file write failed); gate entry stays blocked" }
    : (bodyFeedback.bodyDisposition && !evaluatedBodyConvergence.ok
      ? { ...evaluatedBodyConvergence, ok: true, reason: "body finding cleared by a recorded copilot-body-disposition", bodyDisposition: bodyFeedback.bodyDisposition }
      : evaluatedBodyConvergence);
  const snapshot = buildSnapshotFromPrFacts({
    ...facts,
    // A finding the judge cannot receive (failed write) keeps blocking, for both shapes.
    copilotBodyFeedbackUnresolved: bodyFeedback.copilotBodyFeedbackUnresolved && !bodyRoutedToJudge,
    copilotPriorHeadBodyFeedbackUnresolved: bodyFeedback.copilotPriorHeadBodyFeedbackUnresolved && !bodyRoutedToJudge,
  });
  if (snapshot.unresolvedThreadCount > 0
      && !snapshot.copilotReviewOnCurrentHead
      && snapshot.copilotReviewPresent) {
    snapshot.agentFixStatus = "applied";
  }
  // A readOnly reader may read many PRs from one checkout, so its unmerged files belong to none of them.
  const conflictFiles = runtime.readOnly ? [] : await fetchLocalConflictFiles(runtime);
  let resolvedGateThreadsUnread = false;
  if (gateEvidence.currentHeadSha !== currentHeadSha) {
    throw new Error(`PR head changed while loading gate coordination facts for ${options.repo}#${options.pr}; refuse to evaluate mixed-head gate state.`);
  }
  // Resolve the refinement config (round cap, low-signal heuristic) and feed it to
  // the interpreter. Without it, the interpreter cannot see maxCopilotRounds and so
  // never resolves ROUND_CAP_CLEAN_FALLBACK — a post-cap clean head would fall to
  // READY_TO_REREQUEST_REVIEW, dead-ending the loop at the round cap. This
  // keeps the gate-coordination interpretation consistent with the standalone
  // detect-copilot-loop-state path and with request-copilot-review's cap logic.
  // preApprovalRequireCi is resolved centrally inside resolveRefinement, so
  // the interpreter honors gates.preApproval.requireCi:false here (shared by
  // detect and upsert via this context builder) without a separate threading step.
  const interpreterRefinementConfig = resolveRefinement(interpreterConfigResult.config ?? { version: 1 });
  if (options.lightweight) {
    // Compose (not replace) the round cap for light-dispatched PRs:
    // min(lightMode.maxCopilotRounds ?? 1, refinement.maxCopilotRounds), so
    // maxCopilotRounds: 0 still disables Copilot rounds everywhere. Shared with
    // the maxCopilotRounds resolution below (the two must agree).
    interpreterRefinementConfig.maxCopilotRounds = resolveEffectiveCopilotRoundCap(
      interpreterConfigResult.config ?? { version: 1 },
      { lightweight: true },
    );
  }
  const interpretation = interpretLoopState(snapshot, interpreterRefinementConfig);
  const disposition = summarizeLoopInterpretation(interpretation, interpreterRefinementConfig);
  const mergeStateStatus = typeof prData?.mergeStateStatus === "string" && prData.mergeStateStatus.trim().length > 0
    ? prData.mergeStateStatus.trim().toUpperCase()
    : null;
  const mergeable = typeof prData?.mergeable === "string" && prData.mergeable.trim().length > 0
    ? prData.mergeable.trim().toUpperCase()
    : null;
  const isDraft = Boolean(prData?.isDraft);
  const isClosed = String(prData?.state || "").toUpperCase() === "CLOSED";
  const isMerged = String(prData?.state || "").toUpperCase() === "MERGED";
  const issueBodies = new Map();
  const refinementArtifact = await loadRefinementArtifact(
    { repo: options.repo, prData, prDraft: isDraft, prClosed: isClosed, prMerged: isMerged, expectedIssue: options.expectedIssue, issueBodies },
    runtime,
  );
  // postConvergenceReviewSuppressed comes from the shared
  // _copilot-convergence-carry.mjs resolvers (operator marker path, then
  // carried convergence) with the same request-status and thread facts the
  // request tool sees, so the detector never reports carried on a head where
  // request-copilot-review.mjs would re-request.
  const suppressionFacts = {
    repo: options.repo,
    pr: options.pr,
    currentHeadSha,
    prData,
    copilotReviewRequestStatus: snapshot.copilotReviewRequestStatus,
    unresolvedThreadCount: snapshot.unresolvedThreadCount,
    reviewThreads: parsedThreads.threads,
    rules: resolveClassifyRules(interpreterConfigResult.config),
    copilotReviewRoundCount: snapshot.copilotReviewRoundCount,
    effectiveCap: interpreterRefinementConfig.maxCopilotRounds,
  };
  // ponytail: the carry predicate re-reads the disposition comment stream the
  // body-feedback resolver above already read; share the result if gh call
  // volume matters.
  let carryUnread = false;
  const carryRuntime = { ...runtime, onUnread: () => { carryUnread = true; } };
  const markerCarry = await resolvePostConvergenceReviewSuppressed(suppressionFacts, carryRuntime);
  // The cast names the carried fields; the inferred union of the two resolvers loses them, and they are read only when `carried` is true.
  const carried = (markerCarry.carried ? markerCarry : await resolveCarriedConvergence(suppressionFacts, carryRuntime)) as { carried: boolean; source?: string; sourceReviewId?: string | null; sourceHeadSha?: string; reason?: string; bodyDisposition?: unknown };
  const carriedConvergence = carried.carried
    ? {
        source: carried.source,
        sourceReviewId: carried.sourceReviewId,
        sourceHeadSha: carried.sourceHeadSha,
        reason: carried.reason,
        bodyDisposition: carried.bodyDisposition,
      }
    : null;
  const postConvergenceReviewSuppressed = carried.carried || (carryUnread ? NOT_READ : false);
  const fixerDisposition = await resolveFixerDispositionInput(
    { repo: options.repo, pr: options.pr, currentHeadSha, parsedThreads },
    runtime,
  );
  // Internal-only files need no Copilot review, as in the hand-off; the `files` of the PR read are the full list.
  const changedFiles = extractChangedFiles(prData);
  const reviewMode = changedFiles.length > 0 && consumerFiles(changedFiles, interpreterConfigResult.config?.internalPathPatterns ?? []).length === 0
    ? "internal_only"
    : null;
  return {
    repo: options.repo,
    pr: options.pr,
    currentHeadSha,
    reviewMode,
    mergeStateStatus,
    mergeable,
    conflictFiles,
    prData,
    snapshot,
    copilotRequestNotObservableUnread,
    skippedUntrusted: parsedThreads.skippedUntrusted,
    gateEvidence,
    unresolvedGateThreadCount,
    unresolvedUndeferredGateThreadCount,
    // Resolved gate-authored threads (root author is the gate login) with their reply times; resolveDraftOpenActList binds them to the current head's round.
    // The login lookup runs only when a resolved thread carries a finding marker.
    resolvedGateThreads: threadsPayload.some((node) => node?.isResolved && parseFindingMarker(node?.comments?.nodes?.[0]?.body))
      ? resolvedGateThreadsOf(threadsPayload, await loginOf(runtime).catch(() => { resolvedGateThreadsUnread = true; return null; }))
      : [],
    resolvedGateThreadsUnread,
    // A count below 0 is a failed read, so neither thread fact was read. An unread draft marker hides whether the draft round was clean.
    hasPriorPreApprovalCodeActThreads: isDraft && (unresolvedGateThreadCount < 0 || (unresolvedGateThreadCount > 0 && gateEvidence.unreadVerdicts?.includes("draftGateMarker"))) ? NOT_READ : isDraft && unresolvedGateThreadCount > 0
      && gateEvidence.draftGateMarker?.visible && gateEvidence.draftGateMarker.verdict === "clean"
      && gateEvidence.draftGateMarker.contractComplete === true
      && Boolean(gateEvidence.draftGateMarker.headSha) && currentHeadSha.startsWith(gateEvidence.draftGateMarker.headSha)
      && await hasPriorPreApprovalCodeActThreads({ threadsPayload, repo: options.repo, pr: options.pr, currentHeadSha, runtime }),
    // An unread verdict keeps the value here: true selects run_pre_approval_gate, so NOT_READ would change the action, and false never comes from a missing verdict.
    // The draft round reset of the Copilot review count keeps its value for the same reason.
    staleGateRoundThreadsOnly: unresolvedGateThreadCount < 0 ? NOT_READ : unresolvedGateThreadCount > 0 && snapshot.unresolvedThreadCount === unresolvedGateThreadCount
      && await onlyStaleGateRoundThreadsOpen({ threadsPayload, repo: options.repo, pr: options.pr, currentHeadSha, preApprovalGate: gateEvidence.preApprovalGate, runtime }),
    interpretation,
    disposition,
    copilotBodyConvergence,
    refinementArtifact,
    currentSpecDigests: currentSpecDigests(prData, issueBodies),
    refinementConfig: interpreterRefinementConfig,
    postConvergenceReviewSuppressed,
    carriedConvergence,
    copilotBodyDisposition: bodyFeedback.bodyDisposition,
    copilotBodyDispositionRequired: bodyFeedback.dispositionRequired ?? null,
    copilotBodyJudgeFinding,
    copilotBodyJudgeFile,
    copilotBodyJudgeFileError,
    fixerDisposition,
    toolchain,
  };
}

/** A snapshot older than this is refetched; one gate round finishes well inside it. */
export const PR_GATE_COORDINATION_SNAPSHOT_MAX_AGE_MS = 10 * 60 * 1000;

const coordinationSnapshotPath = (options: DetectTarget, runtime: DetectRuntime) => {
  const root = runtime.coordinationSnapshotRoot ?? resolveGateArtifactTmpRoot(runtime.repoRoot ?? resolveRepoRoot(process.cwd()));
  return path.join(root, "gate-coordination", repoSlugFor(options.repo), `pr-${options.pr}`, "context-snapshot.json");
};

const deletionStampPath = (file: string) => `${file}.deleted`;

/** Persists the loaded context sealed; `nowMs` is the fetch time and must be captured before the load. A write failure never fails the caller. */
export async function writePrGateCoordinationSnapshot(options: DetectTarget, runtime: DetectRuntime, context: { currentHeadSha?: string | null }, nowMs = Date.now()) {
  // A read-only context lacks unrecorded carries and local conflict files, so no writer may reuse it.
  if (runtime.readOnly) return;
  try {
    const file = coordinationSnapshotPath(options, runtime);
    await mkdir(path.dirname(file), { recursive: true });
    // A delete at or after the fetch time means the loaded data predates a draft flip or a verdict post: do not resurrect it.
    if (Number(await readFile(deletionStampPath(file), "utf8").catch(() => 0)) >= nowMs) return;
    const snapshot = { repo: options.repo, pr: options.pr, headSha: context.currentHeadSha, lightweight: options.lightweight === true, fetchedAtMs: nowMs, context };
    await writeSealed(file, JSON.stringify(snapshot));
    // A delete that landed after the check above stamped before it removed, so the stamp now shows it: take the snapshot back.
    if (Number(await readFile(deletionStampPath(file), "utf8").catch(() => 0)) >= nowMs) await rm(file, { force: true });
  } catch { /* best effort */ }
}

export async function deletePrGateCoordinationSnapshot(options: DetectTarget, runtime: DetectRuntime = {}) {
  try {
    const file = coordinationSnapshotPath(options, runtime);
    await mkdir(path.dirname(file), { recursive: true });
    // Stamp first: a writer that checks the stamp after this point skips, and one that wrote earlier sees the stamp on its re-read.
    await writeFile(deletionStampPath(file), String(Date.now()));
    await rm(file, { force: true });
  } catch { /* best effort */ }
}

/**
 * Returns `{ context, reused }`: the persisted context when it matches repo, PR, lightweight (unless `matchLightweight` is false), the exact full expected head and the age bound; otherwise a fresh load. Only the pre-flight writes snapshots.
 */
export async function loadPrGateCoordinationContextReusingSnapshot(options: DetectTarget, runtime: DetectRuntime = {}, { expectedHeadSha, matchLightweight = true, nowMs = Date.now() }: { expectedHeadSha?: string | null; matchLightweight?: boolean; nowMs?: number } = {}) {
  if (typeof expectedHeadSha === "string" && /^([0-9a-f]{40}|[0-9a-f]{64})$/i.test(expectedHeadSha)) {
    try {
      // A seal mismatch (out-of-band edit) throws and falls to the fresh load.
      const snap = JSON.parse(await readSealed(coordinationSnapshotPath(options, runtime)));
      if (snap.repo === options.repo && snap.pr === options.pr && (!matchLightweight || snap.lightweight === (options.lightweight === true))
        && typeof snap.headSha === "string" && snap.headSha.toLowerCase() === expectedHeadSha.toLowerCase()
        && Number.isFinite(snap.fetchedAtMs) && nowMs >= snap.fetchedAtMs && nowMs - snap.fetchedAtMs < PR_GATE_COORDINATION_SNAPSHOT_MAX_AGE_MS && snap.context) {
        return { context: snap.context, reused: true };
      }
    } catch { /* missing or unparsable: fetch fresh */ }
  }
  const context = await loadPrGateCoordinationContext(options, runtime);
  return { context, reused: false };
}

// Composes the formal-request guard's round-cap exemption from both shapes
// that must suppress it — the interpreter's own roundCapCleanEligible
// (round_cap_clean_fallback) and the evaluator's independent ROUND_CAP_REACHED
// grant (isRoundCapReachedCleanGrant, imported from packages/core, the same
// predicate the core-side applyUnsettledCopilotReviewEntryGuard mirror uses).
// Exported so a test can exercise this exact composition instead of
// re-implementing it.
export function resolveRoundCapCleanFallback({ roundCapCleanEligible, evaluatorResult }: { roundCapCleanEligible?: boolean; evaluatorResult: Parameters<typeof isRoundCapReachedCleanGrant>[0] }) {
  return roundCapCleanEligible === true || isRoundCapReachedCleanGrant(evaluatorResult);
}

export async function fetchCopilotEverFormallyRequested({ repo, pr }: { repo: string; pr: number }, { env = process.env }: DetectRuntime = {}) {
  let requests;
  try {
    requests = await readReviewRequests({ repo, pr }, { env });
  } catch {
    return false;
  }
  return requests.some(({ login }) => typeof login === "string" && isSanctionedCopilotReviewerLogin(login));
}

/**
 * GATE-EXEC-THREAD-DISPOSITION: the fingerprints of `items` the coordinator closed with a decline reply for the current head's round.
 * The detector and the clean verdict poster both read this set, so they agree on which act items are closed.
 * `logs` are the gate's round logs; the one at the current head fixes the round time the decline reply must follow.
 */
export function declineClosedActFps(context: Json, logs: Json[], items: Json[]) {
  if (!context?.resolvedGateThreads?.length) return new Set();
  const head = String(context.currentHeadSha ?? "").trim().toLowerCase();
  const log = logs.find((entry: Json) => String(entry.headSha).trim().toLowerCase() === head);
  return declineClosedFingerprints(context.resolvedGateThreads, Date.parse(log?.loggedAt), new Set(items.map((f: Json) => fingerprintFinding(f))));
}

/**
 * The current head's open act list for the active gate. Pre-approval excludes nit-only and body-only fixer work; a low act list reaches the fixer.
 * Draft rules (ADR 0288):
 * Null when the head has no live ledger with an open act item, past the ceiling (cap > 0 and round > cap + 2) unless `operatorCleared` (then `{ operatorCleared: true }`, which routes the fixer with `--operator-focus-file`), and when every open item is a nit outside draft round 1.
 * At every round up to the ceiling an all-PR-body list is `{ bodyOnly: true }`: its exit is the body-only converged post (GATE-EXEC-NO-DEAD-END, ADR 0332).
 * An all-PR-body list beside a pending human decision is not `bodyOnly`: its `blockers` are `pending_human_decision`, and it is null past the ceiling or once neither the linked issue nor the PR description yields the recorded spec digest.
 * On either gate, a list whose every decidable act item is closed (deferred, rejected or declined) beside a pending human decision carries the same blockers, with `openActCount` the number of pending items, under the same two null conditions.
 * A head with no live ledger that is a base-only merge of the reviewed head carries that list as `carriedToHead` at every round up to the ceiling (ADR 0294, ADR 0332 decision 4).
 * Past the cap round, with `operatorCleared`, a head that follows the reviewed head by merges only (a conflicted merge included, `isBaseMergeRound`) carries the decided list the same way, as `{ carriedToHead, operatorCleared: true }`.
 * `blockers` are the GATE-EXEC-SOFT-CAP blockers (those past the round cap, plus the blocked items of a body-only list at any round; below the cap every other act item goes to the fixer), or the `pending_human_decision` blockers above.
 * A hand-edited sealed ledger throws OUT_OF_BAND_WRITE.
 */
export async function resolveDraftOpenActList(context: Json, { repoRoot, cap, operatorCleared = false, deferred = new Set(), gate = "draft_gate", baseMergeRound = isBaseMergeRound, baseOnlyMerge = ({ fromHead, head, mainRef, repoRoot: root }, read) => fixerEmitCarryAccepts({ originHead: fromHead, headSha: head, baseRef: mainRef, repoRoot: root }, read), onUnread }: { repoRoot: string; cap: number; operatorCleared?: boolean; deferred?: Set<string>; gate?: string; baseMergeRound?: typeof isBaseMergeRound; baseOnlyMerge?: BaseOnlyMerge; onUnread?: () => void }) {
  const head = String(context.currentHeadSha ?? "").trim().toLowerCase();
  if (!/^[0-9a-f]{40,64}$/.test(head)) return null;
  const options = { repo: context.repo, pr: context.pr, gate, headSha: head };
  // The live ledger at the current head is that head's latest round; retained same-head rounds are earlier rounds.
  const logs = await readClosedPriorRoundLogs(options, { repoRoot, includeLiveCurrentHead: true });
  let log = logs.find((entry) => String(entry.headSha).trim().toLowerCase() === head);
  // The posted verdict is findings_present (the evaluator checks it); a legacy ledger may persist `clean` beside open act items.
  const allOpen = log ? listOpenActItems(log.findings) : [];
  // GATE-EXEC-OPERATOR-FOCUS: an act item the operator deferred or rejected is closed for routing.
  // Fingerprinting runs only with a deferral, so a malformed finding never throws on the no-focus path.
  // An act item the coordinator declined for this head's list is closed the same way, so an all-declined list reaches the clean post.
  const declined = declineClosedActFps(context, logs, allOpen);
  const closedFps = new Set([...deferred, ...declined]);
  // Past the cap the fixer runs only on an operator clear, so an operator clear keeps the focus file on the clean post as well.
  const operatorClosed = operatorCleared || allOpen.some((f) => deferred.size > 0 && deferred.has(fingerprintFinding(f)));
  // A pending human decision never reaches the fixer, and it keeps an emptied list off the clean post.
  const notDeferred = (items: Json[]): Json[] => openActItems(items, closedFps, fingerprintFinding).filter(isFixerActItem);
  const allDeferred = allOpen.length > 0 && allOpen.every(isFixerActItem);
  let open = notDeferred(allOpen);
  // Focus decisions cover open acts only. Evidence disagreements still block the fixer.
  // `!` on `log` here and below: every use follows a non-empty open list, which only a ledger gives.
  const routingBlockers = (round: number) => pastCapBlockers(log!.findings, { round, cap })
    .filter((blocker) => !operatorCleared || blocker.reason === "severity_disagreement");
  const baseRefName = typeof context.prData?.baseRefName === "string" ? context.prData.baseRefName.trim() : "";
  // The poster refuses a clean post while a human decision is pending, so that list is the operator's.
  // Null past the ceiling, and once no spec source yields the recorded digest, which shows the operator answered: the route then yields to the next gate round.
  // With two spec sources, an edit of one text alone leaves the recorded digest in the other, so the item names how to update both.
  const bothTexts = context.currentSpecDigests?.length === 2
    ? `. After the operator answers, the agent writes the answer into both texts and runs gate coordination again: for Acceptance criteria and Definition of done it edits the issue and runs \`dev-loops-run --repo-root <checkout> scripts/github/edit-pr.mjs --repo ${context.repo} --pr ${context.pr} --sync-checklists\`; for Non-goals it makes the same edit in the issue and in the description`
    : "";
  const pendingDecision = (ledger: Json, ledgerHead: string, round: number, openActCount: number) => {
    const pinned = ledger.specAuthority?.specDigest;
    const answered = Boolean(pinned) && context.currentSpecDigests?.length > 0 && !context.currentSpecDigests.includes(pinned);
    if (answered || decideCapRound({ round, cap }).reason === "round_cap_reached") return null;
    const blockers = listOpenActItems(ledger.findings).filter((f) => f.pendingHumanDecision).map((f) => ({ kind: "human_decision", reason: "pending_human_decision", item: `[${normalizeSeverity(f.severity)}] ${String(f.summary ?? "").trim()} (${HUMAN_DECISION_RECOVERY}${bothTexts})` }));
    return { headSha: ledgerHead, ...(ledgerHead !== head ? { carriedToHead: head } : {}), openActCount, blockers };
  };
  const pendingCount = allOpen.filter((f) => f.pendingHumanDecision).length;
  // A ready PR can have actionable findings even when no inline thread exists.
  if (gate === "pre_approval_gate") {
    if (open.length === 0 && pendingCount > 0) return pendingDecision(log, head, await countCapRounds(options, { repoRoot, prBase: baseRefName, includeLiveCurrentHead: true, onUnread }) - 1, pendingCount);
    if (open.length === 0) return allDeferred ? { headSha: head, openActCount: 0, deferredAll: true, ...(operatorClosed ? { operatorClosed: true } : {}), blockers: [] } : null;
    const round = await countCapRounds(options, { repoRoot, prBase: baseRefName, includeLiveCurrentHead: true, onUnread }) - 1;
    const blockers = isPastRoundCap(round, cap) ? routingBlockers(round) : [];
    const severities = open.flatMap((f: Json) => Array.isArray(f.clusterSeverities) && f.clusterSeverities.length ? f.clusterSeverities : [f.severity]);
    if (!blockers.length && (open.every(isDeltaBodyItem) || severities.every((s: Json) => normalizeSeverity(s) === "nit"))) return null;
    return { headSha: head, openActCount: open.length, blockers, ...(operatorCleared ? { operatorCleared: true } : {}) };
  }
  let ledgerHead = head;
  // GATE-EXEC-NO-DEAD-END: a head with no live ledger that is a base-only merge of the reviewed head A keeps A's body-only list, so the post stays reachable after the base merge.
  if (allOpen.length === 0 && baseRefName) {
    // Only a head's live ledger (its latest round) counts: it sorts after its retained `.round-N` siblings, so the last entry per head wins.
    const latestPerHead = new Map(logs.map((entry) => [String(entry.headSha).trim().toLowerCase(), entry]));
    // Newest head first (logs sort oldest first): a later ledger supersedes an older one, so only the newest accepted head decides and a mixed list there carries nothing.
    for (const [from, prior] of [...latestPerHead].reverse()) {
      const priorOpen = notDeferred(prior.findings ?? []);
      if (from === head || priorOpen.length === 0) continue;
      const merge = { fromHead: from, head, mainRef: `origin/${baseRefName}`, repoRoot };
      const baseOnly = await baseOnlyMerge(merge, { onUnread });
      // Issue 3691: an operator-decided list is carried across any merges-only round, a conflicted merge included; the past-cap return below keeps the carry to heads past the cap.
      if ((baseOnly && priorOpen.every(isDeltaBodyItem)) || (operatorCleared && await baseMergeRound({ ...merge, onUnread }))) { log = prior; open = priorOpen; ledgerHead = from; break; }
      if (baseOnly) break;
    }
  }
  if (open.length === 0 && pendingCount > 0) return pendingDecision(log, head, await countCapRounds(options, { repoRoot, prBase: baseRefName, includeLiveCurrentHead: true, onUnread }) - 1, pendingCount);
  if (open.length === 0) return allDeferred && ledgerHead === head ? { headSha: head, openActCount: 0, deferredAll: true, ...(operatorClosed ? { operatorClosed: true } : {}), blockers: [] } : null;
  // countCapRounds (countCompletedRounds without the base-merge-forced rounds) counts the round being posted, so the live ledger's round is one less; a base-merge-forced round never counts, as in the poster and the emitter.
  const round = await countCapRounds({ ...options, headSha: ledgerHead }, { repoRoot, prBase: baseRefName, includeLiveCurrentHead: true, onUnread }) - 1;
  // The emitter refuses an all-PR-body act list (delta_body_only_act_set): its only exit is the ADR 0271 body-only converged post at every round up to the cap (ADR 0332); past the ceiling (cap+2) the earlier routing holds.
  const pastCeiling = decideCapRound({ round, cap }).reason === "round_cap_reached";
  // A body-only list beside a pending decision is never `bodyOnly`.
  if (open.every(isDeltaBodyItem) && listOpenActItems(log!.findings).some((f) => f.pendingHumanDecision)) return pendingDecision(log, ledgerHead, round, open.length);
  if (open.every(isDeltaBodyItem)) return !pastCeiling ? { headSha: ledgerHead, ...(ledgerHead !== head ? { carriedToHead: head } : {}), openActCount: open.length, blockers: [...pastCapBlockers(log!.findings, { round, cap }), ...open.filter(isBlockedActItem).map((f: Json) => ({ kind: "round_cap_reached", reason: f.resurfaces ? "resurfaced" : "new_act", item: `[${normalizeSeverity(f.severity)}] ${String(f.summary ?? "").trim()} (blocked_item)` }))], bodyOnly: true } : null;
  const pastCap = cap > 0 && round > cap;
  // A carried list (a base-only merge of the reviewed head) is body-only or nothing, except an operator-decided list past the cap (issue 3691).
  if (ledgerHead !== head && !(pastCap && operatorCleared)) return null;
  // An operator decision that names the act items clears a stop past the cap round, a security-floor blocker included (GATE-EXEC-CAP-BRAKES).
  if (pastCap && operatorCleared) return { headSha: ledgerHead, ...(ledgerHead !== head ? { carriedToHead: head } : {}), openActCount: open.length, blockers: routingBlockers(round), operatorCleared: true };
  // Past the ceiling (cap+2) the act list belongs to the operator: this route offers the fixer only once an operator decision cleared the stop. Rounds cap+1 and cap+2 route like the rounds below the cap.
  if (pastCeiling) return null;
  // The emitter refuses a nit-only act list outside draft round 1 (low_floor), so that list keeps the earlier routing.
  const severities = open.flatMap((f: Json) => (Array.isArray(f.clusterSeverities) && f.clusterSeverities.length > 0 ? f.clusterSeverities : [f.severity]));
  if (round !== 1 && severities.every((s: Json) => normalizeSeverity(s) === "nit")) return null;
  return { headSha: head, openActCount: open.length, blockers: isPastRoundCap(round, cap) ? pastCapBlockers(log!.findings, { round, cap }) : [] };
}

/**
 * GATE-EXEC-NO-DEAD-END low-only draft exit: the current head F has no draft round of its own, and the newest draft round at head A, posted
 * findings_present, holds only low and nit accepted findings whose fix was delivered (checkLowOnlyDraftExit). Returns `{ headSha: A, fixedHeadSha: F }` or null.
 * An unreadable ledger is null, so the draft round runs as before. A null after a failed delivery or PR-body read is NOT_READ.
 */
export async function resolveLowOnlyDraftExit(context: Json, { repoRoot, deferred = new Set(), runtime = {} }: { repoRoot: string; deferred?: Set<string>; runtime?: DetectRuntime }) {
  const head = String(context.currentHeadSha ?? "").trim().toLowerCase();
  const posted = context.gateEvidence?.draftGate;
  if (context.prData?.isDraft === true && /^[0-9a-f]{40,64}$/.test(head) && context.gateEvidence?.unreadVerdicts?.includes("draftGate")) return NOT_READ;
  if (context.prData?.isDraft !== true || !/^[0-9a-f]{40,64}$/.test(head) || posted?.verdict !== "findings_present" || posted.converged) return null;
  const logs = await readClosedPriorRoundLogs({ repo: context.repo, pr: context.pr, gate: "draft_gate", headSha: head }, { repoRoot, includeLiveCurrentHead: true });
  const last = logs.at(-1);
  const reviewed = String(last?.headSha ?? "").trim().toLowerCase();
  if (!last || reviewed === head || !posted.headSha || !reviewed.startsWith(String(posted.headSha).toLowerCase())) return null;
  const open = listOpenActItems(last.findings);
  // Accepted: not deferred or rejected by the operator and not declined by the coordinator.
  const closed = new Set([...deferred, ...declineClosedActFps({ ...context, currentHeadSha: reviewed }, [last], open)]);
  const actItems = openActItems(open, closed, fingerprintFinding);
  let unread = false;
  const exit = await checkLowOnlyDraftExit({ repo: context.repo, pr: context.pr, reviewedHeadSha: reviewed, fixedHeadSha: head, findings: last.findings, actItems, /* RoundLog does not declare specAuthority; a ledger can hold it. */ specDigest: (last as { specAuthority?: { specDigest?: string } }).specAuthority?.specDigest }, { repoRoot, runtime: { ...runtime, onUnread: () => { unread = true; } } });
  return exit.ok ? { headSha: reviewed, fixedHeadSha: head, ...(deferred.size > 0 ? { operatorFocus: true } : {}) } : unread ? NOT_READ : null;
}

/**
 * Issue 3604: whether the gate whose round is posted at the current head (draft_gate while the PR is draft, else pre_approval_gate) holds a round of only PR-body act items (the `operatorClosed` items of a mixed list left out)
 * that read an older PR body than the live one. That round retires automatically and the body-only rerun follows, so the gate round is the next action
 * (GATE-EXEC-ROUND-RETIREMENT, GATE-EXEC-BODY-ONLY-RERUN). A probe that throws, or a "no" after an unreadable gate context, is NOT_READ: the earlier routing stays.
 */
export async function resolveBodyOnlyRetire(context: Json, { repoRoot, config = null, operatorClosed }: { repoRoot: string; config?: Json; operatorClosed?: Set<string> }): Promise<boolean | typeof NOT_READ> {
  const head = String(context.currentHeadSha ?? "").trim().toLowerCase();
  if (!/^[0-9a-f]{40,64}$/.test(head) || typeof context.prData?.body !== "string") return false;
  const gate = context.prData.isDraft === true ? "draft_gate" : "pre_approval_gate";
  // The one probe the context writer uses: the latest round at the head, live or retained (the crash-resume state, AC5).
  let unread = false;
  return isBodyOnlyRerun({ repo: context.repo, pr: context.pr, gate, headSha: head }, { repoRoot, bodySha256: prBodySha256(context.prData.body), config, operatorClosed, onUnread: () => { unread = true; } })
    .then((retire) => retire || (unread ? NOT_READ : false), (): typeof NOT_READ => NOT_READ);
}

/**
 * GATE-EXEC-CAP-BRAKES: the facts of the gate whose judged round is posted at the current head (draft_gate while the PR is draft, else pre_approval_gate),
 * or null when that head holds no judged round with an open act item. A head with no ledger of its own that follows the latest round head by merges only (a conflicted merge included, `isBaseMergeRound`) reads that round only when an operator focus decision clears it (`operatorCleared: true`), and is null otherwise so the forced round runs. The evaluator applies the one policy (decideCapRound) to them.
 * It also carries the growth numbers: `forecastWloc` of the linked issue now (null with no linked issue or forecast line) and `wholeLogicLoc` of the head.
 * It adds `operatorCleared: true` when an operator focus decision covers every act fingerprint of that round (see operatorClearsCapStop), which routes past the stop.
 */
export async function resolveCapBrakes(context: Json, { repoRoot, config, operatorFocusFile, evaluateSize = evaluatePrSizeBudget, refreshBase, onUnread }: { repoRoot: string; config?: Json; operatorFocusFile?: string; evaluateSize?: typeof evaluatePrSizeBudget; onUnread?: () => void; refreshBase: (base: string, head: string) => Promise<{ ok: boolean; error?: string; message?: string; recovery?: string }> }) {
  const head = String(context.currentHeadSha ?? "").trim().toLowerCase();
  if (!/^[0-9a-f]{40,64}$/.test(head)) return null;
  const gate = context.prData?.isDraft === true ? "draft_gate" : "pre_approval_gate";
  // An unreadable ledger leaves a gap in the round list: throw so the caller sets capBrakesWarning and leaves the brakes unevaluated (AC7).
  const logs = await readClosedPriorRoundLogs({ repo: context.repo, pr: context.pr, gate, headSha: head }, { repoRoot, includeLiveCurrentHead: true, onUnreadable: (name) => { throw new Error(`prior round ledger ${name} is unreadable`); }, onDirUnreadable: () => { throw new Error("prior round ledger directory is unreadable"); } });
  const last = logs.at(-1);
  if (!last) return null;
  // Issue 3691: a head with no ledger of its own that follows the latest round head by merges only (a conflicted merge included) is that round, not a new one.
  const lastHead = String(last.headSha).trim().toLowerCase();
  const prBase = context.prData?.baseRefName;
  if (lastHead !== head && !(prBase && await isBaseMergeRound({ fromHead: lastHead, head, mainRef: `origin/${prBase}`, repoRoot, onUnread }))) return null;
  const open = listOpenActItems(last.findings);
  if (open.length === 0) return null;
  const forecastWloc = context.refinementArtifact?.forecastWloc ?? null;
  // A failed growth read leaves the growth limit unevaluated (the caller warns); the other brakes still stand.
  // A failed linked-issue body fetch left the forecast unread: it is the same stop as a failed size read, never a missing forecast line.
  let growth: { wholeLogicLoc?: number } = {}, growthReadError = forecastWloc > 0 ? undefined : context.refinementArtifact?.forecastReadError;
  if (forecastWloc > 0) {
    try {
      // The growth diff is `origin/<base>...head`: a stale local ref counts every base commit a merge brought as PR logic, so the ref is fetched first (a stale head is fine, a failed fetch is not).
      const refreshed = await refreshBase(context.prData?.baseRefName, head);
      // `!`: includes() is false for a missing error.
      if (!refreshed.ok && ["base_fetch_failed", "base_not_origin_branch"].includes(refreshed.error!)) throw new Error(`${refreshed.error}: ${refreshed.message ?? "origin/<base> was not refreshed"}${refreshed.recovery ? `; recovery: ${refreshed.recovery}` : ""}`);
      growth = { wholeLogicLoc: (await evaluateSize({ base: `origin/${context.prData?.baseRefName}`, head, repoRoot })).wholeLogicLoc };
    } catch (error: any) { growthReadError = error?.message ?? String(error); }
  }
  // countCapRounds counts the round being posted, so the posted round is one less at a head with its own ledger; a merges-only head is that same round (a base-merge-forced round never counts, as in the poster and the emitter).
  const round = await countCapRounds({ repo: context.repo, pr: context.pr, gate, headSha: head }, { repoRoot, prBase: context.prData?.baseRefName, includeLiveCurrentHead: true }) - (lastHead === head ? 1 : 0);
  const cap = resolveGateConfig(config, gatePolicyKey(gate)).maxReviewRounds;
  const facts: CapBrakeFacts = {
    gate,
    // The posted round: its act items reach the fixer through round cap+2; a posted round past that is the operator's (decideCapRound).
    round,
    cap,
    forecastWloc,
    ...growth,
    ...(growthReadError === undefined ? {} : { growthReadError }),
    // One item per acted cluster: the emitter binds an operator focus item only to an act-list fingerprint (GATE-EXEC-CAP-BRAKES).
    items: capRoundActList(last.findings, last.headSha).map((a) => `${a.fingerprint} [${normalizeSeverity(a.severity)}] ${String(a.summary ?? "").trim()}`),
  };
  // Fail closed: a focus file that fails to read here clears nothing, and the cap stop stays.
  const cleared = await operatorClearsCapStop({ operatorFocusFile }, { repoRoot, logs }).catch(() => false);
  // A merges-only head carries the round's facts only with the operator's decision; an undecided head keeps the forced round.
  if (cleared) return { ...facts, operatorCleared: true };
  return lastHead === head ? facts : null;
}

// A context field that holds NOT_READ passes through; every other value reads as `=== true`.
const readBool = (value: unknown): boolean | typeof NOT_READ => value === NOT_READ ? NOT_READ : value === true;

// The evaluator input fields that the detector and the checkpoint poster share; each adds its own after it.
export function buildSharedEvaluatorInput({ context, maxCopilotRounds, draftGateConfig, preApprovalGateConfig }: Pick<EvaluatorArgs, "context" | "maxCopilotRounds" | "draftGateConfig" | "preApprovalGateConfig">) {
  const verdictFact = (name: string) => (context.gateEvidence.unreadVerdicts?.includes(name) ? NOT_READ : context.gateEvidence[name]);
  return {
    repo: context.repo,
    pr: context.pr,
    currentHeadSha: context.currentHeadSha,
    prDraft: Boolean(context.prData?.isDraft),
    prClosed: String(context.prData?.state || "").toUpperCase() === "CLOSED",
    prMerged: String(context.prData?.state || "").toUpperCase() === "MERGED",
    lifecycleState: context.interpretation.state,
    loopDisposition: context.disposition.loopDisposition,
    ciStatus: context.snapshot?.ciStatus ?? null,
    copilotReviewRoundCount: context.snapshot?.copilotReviewRoundCount ?? 0,
    maxCopilotRounds,
    // Lets the evaluator's ROUND_CAP_REACHED handling independently confirm
    // "zero unresolved threads" (the exhaustion note's own promise) rather
    // than trusting a stale/compound lifecycleState label alone.
    unresolvedThreadCount: context.snapshot?.unresolvedThreadCount ?? null,
    staleGateRoundThreadsOnly: readBool(context.staleGateRoundThreadsOnly),
    sameHeadCleanConverged: context.interpretation.sameHeadCleanConverged,
    copilotConvergenceOk: context.copilotBodyConvergence?.ok === true,
    // Current-head Copilot review evidence, fed alongside sameHeadCleanConverged so
    // the absent/never-driven entry guard keys on a round driven for THIS head
    // (never a raw across-PR copilotReviewRoundCount, which counts prior-head rounds).
    copilotReviewOnCurrentHead: context.snapshot?.copilotReviewOnCurrentHead === true,
    // Without it the evaluator refuses gate entry for an unavailable Copilot that the lifecycle state already reports.
    copilotRequestNotObservable: readBool(context.copilotRequestNotObservableUnread === true ? NOT_READ : context.snapshot?.copilotRequestNotObservable),
    // Blocks the evaluator's absent-review round-cap grant.
    copilotPriorHeadBodyFeedbackUnresolved: context.snapshot?.copilotPriorHeadBodyFeedbackUnresolved ?? null,
    // Operator-marker suppression OR carried convergence: see
    // loadPrGateCoordinationContext and _copilot-convergence-carry.mjs.
    postConvergenceReviewSuppressed: readBool(context.postConvergenceReviewSuppressed),
    // Independent gate-ENTRY re-check: fed alongside (not derived from)
    // sameHeadCleanConverged, so an outstanding request on the current head refuses
    // RUN_PRE_APPROVAL_GATE even if sameHeadCleanConverged were somehow stale/wrong.
    copilotReviewRequestStatus: context.snapshot?.copilotReviewRequestStatus ?? "none",
    reviewMode: context.reviewMode ?? null,
    draftGateRequireCi: draftGateConfig.requireCi,
    preApprovalRequireCi: preApprovalGateConfig.requireCi,
    draftGate: verdictFact("draftGate"),
    draftGateMarker: verdictFact("draftGateMarker"),
    preApprovalGate: verdictFact("preApprovalGate"),
    preApprovalGateMarker: verdictFact("preApprovalGateMarker"),
    refinementArtifact: context.refinementArtifact,
  };
}

function gateFullInvalidatedOf({ fanoutEnforcement, unreadVerdicts }: Json): string[] | typeof NOT_READ {
  if (fanoutEnforcement?.fullLabelUnread === true) return NOT_READ;
  const names: string[] = fanoutEnforcement?.hasFullLabel === true
    ? fanoutEnforcement.gates.filter((gate: Json) => gate.executionMode === "inline_single_agent").map((gate: Json) => gate.name)
    : [];
  // The label is read only after an inline verdict was seen, so an unread marker leaves an empty list unread.
  return names.length === 0 && unreadVerdicts?.some((name: string) => name.endsWith("Marker")) ? NOT_READ : names;
}

// Builds the exact input object passed to evaluatePrGateCoordination.
// Exported (and used by detectPrGateCoordinationState below, not duplicated)
// so a test can assert the real production wiring.
export function buildGateCoordinationEvaluatorInput({
  context,
  maxCopilotRounds,
  draftGateConfig,
  preApprovalGateConfig,
  postConvergenceSignificantChange,
  designerReviewExempt = false,
  designerReviewEvidence = null,
  earlySurface = null,
  conflictFiles = context.conflictFiles,
  draftRoundRefused = false,
  preApprovalRefusal = null,
  draftFocusSpent = false,
  draftRefusedItems = [],
  roundGrant = null,
  draftOpenActList = null,
  bodyOnlyRetire = false,
  lowOnlyExit = null,
  operatorFocus = false,
  capBrakes = null,
  uiE2ePolicy = null,
}: EvaluatorArgs): GateCoordinationFacts {
  return {
    // GATE-EXEC facts this run does not read; a later spread replaces the ones it does.
    operatorClosedGateThreadsOnly: NOT_READ,
    adrTripwire: NOT_READ,
    sizeBudget: NOT_READ,
    ...buildSharedEvaluatorInput({ context, maxCopilotRounds, draftGateConfig, preApprovalGateConfig }),
    prTitle: context.prData?.title,
    mergeStateStatus: context.mergeStateStatus,
    mergeable: context.mergeable,
    conflictFiles,
    // UI e2e auto-scoping: path-triggered + fail-closed precondition.
    changedFiles: extractChangedFiles(context.prData),
    uiE2ePassed: deriveUiE2ePassed(context.prData, uiE2ePolicy?.checks ?? []),
    uiE2ePolicy,
    // Designer/vision recorded-evidence scoping (ADR 0041 UI half):
    // path-triggered + fail-closed, modeled on the UI e2e precondition above.
    // The recorded evidence flows through the --designer-review-evidence read
    // seam (AC1's reachable pass branch); absent it, fails closed (null).
    designerReviewEvidence: designerReviewEvidence ?? null,
    designerReviewExempt,
    // Gate-authored unresolved thread count (ADR 0088) — distinct from the
    // generic unresolvedThreadCount above (every open PR review thread): this
    // is the SAME count close-gate-findings.mjs/ready-for-review.mjs's own
    // gate-close assertion uses, folded ONLY into draftGate.currentHeadClean
    // (toGateStatus, pr-gate-coordination.mts) so it reconciles this
    // detector's MARK_READY_FOR_REVIEW decision with detect-checkpoint-
    // evidence.mjs's own unresolved-thread report for the same PR state.
    unresolvedGateThreadCount: context.unresolvedGateThreadCount ?? null,
    unresolvedUndeferredGateThreadCount: context.unresolvedUndeferredGateThreadCount ?? null,
    hasPriorPreApprovalCodeActThreads: readBool(context.hasPriorPreApprovalCodeActThreads),
    // GATE-EXEC-LIGHT-ESCALATION: the inline verdicts that the merge check refuses for the gate:full label, from the same facts it reads.
    gateFullInvalidated: gateFullInvalidatedOf(context.gateEvidence),
    postConvergenceSignificantChange,
    draftRoundRefused,
    preApprovalRefusal,
    draftFocusSpent,
    draftRefusedItems,
    roundGrant,
    draftOpenActList,
    bodyOnlyRetire,
    lowOnlyExit,
    operatorFocus,
    capBrakes,
    ...(earlySurface ?? {}),
  };
}

export async function detectPrGateCoordinationState(options: DetectTarget, baseRuntime: DetectRuntime = {}) {
  const runtime: DetectRuntime = options.readOnly ? { ...baseRuntime, readOnly: true } : baseRuntime;
  const repoRoot = runtime.repoRoot ?? resolveRepoRoot(process.cwd());
  // The config loads first: a config load error refuses before any gh read.
  const config = (await loadDevLoopConfigStrict({ repoRoot })).config ?? {};
  // A malformed operator focus file refuses here (GATE-EXEC-OPERATOR-FOCUS), before any gh read.
  // Resolved against cwd once, as emit-fixer-work-order.mjs does, so both readers name the same file.
  const operatorFocusFile = options.operatorFocusFile ? path.resolve(process.cwd(), options.operatorFocusFile) : undefined;
  const deferred = closedFingerprints(await readOperatorFocusFile(operatorFocusFile));
  // ADR 0117 (issue 3139): an open self-hosting PR is answered by its own head's toolchain; another checkout refuses inside the loader, before any shared gate state is written.
  const fetchedAtMs = Date.now();
  const context = await loadPrGateCoordinationContext(options, { ...runtime, guardToolchain: true, deferred });
  const prBaseRefName = typeof context.prData?.baseRefName === "string" ? context.prData.baseRefName.trim() : "";
  // The base branch owns `uiE2e`, so a PR head cannot drop its own browser test; an unreadable base refuses.
  const uiE2ePolicy = !["MERGED", "CLOSED"].includes(String(context.prData?.state ?? "").toUpperCase()) && extractChangedFiles(context.prData).length > 0
    ? (await loadPolicyConfig(repoRoot, prBaseRefName)).uiE2e ?? null
    : null;
  await writePrGateCoordinationSnapshot(options, runtime, context, fetchedAtMs);
  const { toolchain } = context;
  const draftGateConfig = resolveGateConfig(config, "draft");
  const preApprovalGateConfig = resolveGateConfig(config, "preApproval");
  // The context already resolved the cap (lightweight composition included).
  const maxCopilotRounds = context.refinementConfig.maxCopilotRounds;
  // Shared with interpretLoopState (consumed by copilot-pr-handoff.mjs) and
  // evaluatePrGateCoordination — the single source of truth for "is the
  // Copilot round cap reached" so this detector cannot disagree with the
  // handoff at the cap boundary.
  const roundCapReached = isCopilotRoundCapReached({
    copilotReviewRoundCount: context.snapshot?.copilotReviewRoundCount,
    maxCopilotRounds,
  });
  // Designer/vision recorded-evidence read seam (ADR 0041 UI half): load the
  // loop's recorded evidence (if the operator supplied
  // --designer-review-evidence) so AC1's pass branch is reachable end-to-end;
  // absent it, the evaluator fails closed (a rendered-artifact change blocks
  // until recorded evidence is supplied).
  const designerReviewEvidence = await loadRecordedDesignerEvidence(options.designerReviewEvidence);
  // Converged-once: a converged latest review stands for this head, so a
  // post-convergence change never reopens a Copilot cycle (the request tool
  // and the handoff suppress the same head).
  const convergedOnce = context.carriedConvergence?.source === "converged_once";
  const postConvergenceSignificantChange = !convergedOnce && await detectPostConvergenceSignificantChange(
    {
      repo: context.repo,
      pr: context.pr,
      currentHeadSha: context.currentHeadSha,
      reviews: context.prData?.reviews,
      changedFiles: context.prData?.files,
      roundCapReached: roundCapReached && context.interpretation?.roundCapReopenEligible === true,
      regularCopilotRounds: (context.snapshot?.copilotReviewRoundCount ?? 0) > 0,
      rules: resolveClassifyRules(config),
    },
    runtime,
  );
  // GATE-EXEC-COPILOT-BODY-TO-JUDGE routes an earlier-head body-only finding to
  // the judge, so it no longer blocks the clean fallback here. A significant
  // post-convergence change on any other ROUND_CAP_REACHED shape opens a new
  // Copilot cycle instead. For the earlier-head body-only shape this
  // intentionally diverges from the cap reopen in copilot-pr-handoff.mjs until
  // S3b: gate coordination wins and goes to the judge.
  const reopenedInterpretation = postConvergenceSignificantChange
    && context.interpretation?.state === STATE.ROUND_CAP_REACHED
    ? reopenRoundCapCycle(context.interpretation)
    : null;
  const evaluatorContext = reopenedInterpretation
    ? { ...context, interpretation: reopenedInterpretation, disposition: summarizeLoopInterpretation(reopenedInterpretation) }
    : context;
  // ADR-TRIPWIRE-EARLY-SURFACE: draft PRs only; a payload without baseRefName yields unknown.
  const earlySurface = context.prData?.isDraft !== true ? null : prBaseRefName.length === 0
    ? { adrTripwire: buildAdrTripwireField(null), sizeBudget: buildSizeBudgetField(null) }
    : await (runtime.evaluateEarlySurface ?? evaluateEarlySurface)({
        baseRefName: prBaseRefName,
        head: context.currentHeadSha,
        prBody: typeof context.prData?.body === "string" ? context.prData.body : "",
        repoRoot,
        evaluateAdrTripwireFn: evaluateAdrTripwire,
        evaluatePrSizeBudgetFn: evaluatePrSizeBudget,
      });
  // Probe the next review independently of the posted round, including a fresh head after a fixer push.
  const isDraft = context.prData?.isDraft;
  const gate = isDraft ? "draft_gate" : "pre_approval_gate";
  const review = { repo: context.repo, pr: context.pr, gate, headSha: context.currentHeadSha, operatorFocusFile };
  const cap = resolveGateConfig(config, gatePolicyKey(gate)).maxReviewRounds ?? 0;
  let capBrakesError: any = null;
  let capBrakesUnread = false;
  // With no boolean isDraft the gate is unknown, so the round facts are not read.
  let roundUnread = typeof isDraft !== "boolean";
  const round = typeof isDraft === "boolean" && cap > 0
    ? await countCapRounds(review, { repoRoot, prBase: prBaseRefName, includeLiveCurrentHead: true }).catch((error) => {
        if (error?.code === OUT_OF_BAND_WRITE) throw error;
        capBrakesError = error;
        roundUnread = true;
        return null;
      })
    : null;
  const grantEnv = runtime.env ?? process.env;
  const refused = round !== null && await refusesPastScopedRound(review, { repoRoot, cap, round, includeLiveCurrentHead: true, env: grantEnv });
  const spent = refused && isFocusFileSpent(round, cap);
  // The refusal names the grant question of the refused round, and the key recovery when the hook key is unusable.
  const roundGrant = refused ? { round, keyProblem: readOperatorRoundGrant(review, { round, env: grantEnv }).keyProblem } : null;
  const items = refused ? await latestActFingerprints(review, { repoRoot, includeLiveCurrentHead: true }).catch((error) => {
    if (error?.code === OUT_OF_BAND_WRITE) throw error;
    capBrakesError = new Error(`could not read open act fingerprints: ${error.message}`);
    return null;
  }) : [];
  const checkFreshness = runtime.checkBaseFreshness ?? checkBaseFreshness;
  const refreshBase = (base: string, head: string) => checkFreshness({ base, head, cwd: repoRoot, env: runtime.env ?? process.env, trusted: true }).catch(() => ({ ok: false, error: "base_fetch_failed", recovery: "retry the detector; fix the network or git remote access if the fetch keeps failing" }));
  const capBrakes = await resolveCapBrakes(context, { repoRoot, config, operatorFocusFile, evaluateSize: runtime.evaluateSize, refreshBase, onUnread: () => { capBrakesUnread = true; } }).catch((error) => { if (error?.code === OUT_OF_BAND_WRITE) throw error; capBrakesError = error; capBrakesUnread = true; return null; });
  // A failed login lookup leaves the declined set empty, so an empty answer that depends on it was not read.
  let actListUnread = context.resolvedGateThreadsUnread;
  const draftOpenActList = typeof isDraft === "boolean"
    ? await resolveDraftOpenActList(context, { repoRoot, cap, operatorCleared: capBrakes?.operatorCleared === true, deferred, gate, onUnread: () => { actListUnread = true; } }).catch((error) => { if (error?.code === OUT_OF_BAND_WRITE) throw error; return NOT_READ; })
    : NOT_READ;
  const bodyOnlyRetire = await resolveBodyOnlyRetire(context, { repoRoot, config, operatorClosed: deferred });
  const lowOnlyExit = await resolveLowOnlyDraftExit(context, { repoRoot, deferred, runtime }).catch((error): typeof NOT_READ => { if (error?.code === OUT_OF_BAND_WRITE) throw error; return NOT_READ; });
  // The three probes above skip an unreadable ledger, so their empty answer then comes from a partial read.
  // An out-of-band edit already threw in resolveCapBrakes.
  let ledgerUnread = typeof isDraft !== "boolean";
  let ledgerDirUnread = false;
  if (typeof isDraft === "boolean") await readClosedPriorRoundLogs(review, { repoRoot, includeLiveCurrentHead: true, includeRetainedCurrentHead: true, onUnreadable: () => { ledgerUnread = true; }, onOutOfBand: () => { ledgerUnread = true; }, onDirUnreadable: () => { ledgerUnread = ledgerDirUnread = true; } });
  // An unreadable ledger directory gives an empty round count, so its "not refused" answer was not read.
  const refusalUnread = roundUnread || (ledgerDirUnread && !refused);
  let result: ReturnType<typeof evaluatePrGateCoordination> & Record<string, any> = evaluatePrGateCoordination(buildGateCoordinationEvaluatorInput({
    context: evaluatorContext,
    maxCopilotRounds,
    draftGateConfig,
    preApprovalGateConfig,
    postConvergenceSignificantChange,
    uiE2ePolicy,
    designerReviewExempt: deriveUiDesignerReviewExempt({
      lightweight: options.lightweight,
      spike: options.spike === true,
      changedFiles: extractChangedFiles(context.prData),
      changedLines: countPrChangedLines(context.prData),
      config,
    }),
    designerReviewEvidence,
    earlySurface,
    // A readOnly run skipped the local conflict read; undefined keeps the context value.
    conflictFiles: runtime.readOnly ? NOT_READ : undefined,
    draftRoundRefused: refusalUnread ? NOT_READ : isDraft && refused,
    draftFocusSpent: refusalUnread ? NOT_READ : spent,
    // The act items come from the latest ledger that reads, so an unreadable ledger can leave them stale.
    draftRefusedItems: refusalUnread || ledgerUnread ? NOT_READ : items ?? NOT_READ,
    roundGrant: refusalUnread ? NOT_READ : roundGrant,
    preApprovalRefusal: refusalUnread ? NOT_READ : !isDraft && refused ? { spent, ...(ledgerUnread || items === null ? {} : { items }) } : null,
    draftOpenActList: draftOpenActList ?? (ledgerUnread || actListUnread ? NOT_READ : null),
    bodyOnlyRetire: bodyOnlyRetire || (ledgerUnread ? NOT_READ : false),
    lowOnlyExit: lowOnlyExit ?? (ledgerUnread || context.resolvedGateThreadsUnread ? NOT_READ : null),
    operatorFocus: deferred.size > 0,
    // A read fact keeps its value: only an absent one turns into "not read".
    capBrakes: capBrakes ?? (capBrakesUnread || typeof isDraft !== "boolean" ? NOT_READ : null),
  }));
  // Copilot review request guard: when Copilot has reviewed the PR but no
  // formal review request was made, block pre-approval gate entry. Only
  // query timeline when cheap preconditions pass — avoids unnecessary API
  // call when guard cannot possibly trigger.
  const copilotReviewRequestStatus = context.snapshot?.copilotReviewRequestStatus ?? "none";
  const sameHeadCleanConverged = context.interpretation?.sameHeadCleanConverged ?? false;
  // Round-cap clean fallback: the interpreter resolved a clean post-cap head
  // (zero unresolved threads + green CI) that Copilot will not re-review. The formal
  // request guard must not fire here — pre_approval_gate reviews the post-cap head.
  //
  // Without this, the guard below would rewrite the evaluator's
  // ROUND_CAP_REACHED grant (see isRoundCapReachedCleanGrant) to
  // request_copilot_review whenever Copilot was never formally requested,
  // re-blocking the exact fallback the grant just opened. Widen the exemption
  // to cover that shape too — it is the same "no further Copilot round is
  // legal" fact pattern roundCapCleanEligible already exempts.
  const roundCapCleanFallback = resolveRoundCapCleanFallback({
    roundCapCleanEligible: context.interpretation?.roundCapCleanEligible ?? false,
    evaluatorResult: result,
  });
  const guardFacts = {
    copilotReviewRequestStatus,
    copilotReviewRoundCount: context.snapshot?.copilotReviewRoundCount ?? 0,
    maxCopilotRounds,
    sameHeadCleanConverged,
    roundCapCleanFallback,
    postConvergenceSignificantChange,
    postConvergenceReviewSuppressed: context.postConvergenceReviewSuppressed === true,
    copilotUnavailable: context.interpretation?.state === STATE.COPILOT_UNAVAILABLE,
    reviewMode: context.reviewMode,
  };
  // The timeline read is needed only when the guard can still fire.
  const copilotReviewEverFormallyRequested = shouldGuardCopilotReviewRequest({ ...guardFacts, gateBoundary: result.gateBoundary })
    ? await fetchCopilotEverFormallyRequested(
        { repo: context.repo, pr: context.pr },
        runtime,
      )
    : false;
  result = applyFormalRequestGuard(result, { ...guardFacts, copilotReviewEverFormallyRequested });

  const preApprovalNeverEntered = !(result.preApprovalGate?.contractComplete === true);
  if (preApprovalNeverEntered && PRE_APPROVAL_BOUNDARIES.includes(result.gateBoundary)) {
    result.gateBoundary = PR_CHECKPOINT.PRE_APPROVAL_GATE_NEEDED;
    result.nextAction = PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE;
    result.reason = "No contract-complete pre_approval_gate marker exists for the current head SHA; run pre_approval_gate before proceeding.";
    result.allowedNextActions = [PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE];
  }
  // GATE-EXEC-BASE-REFRESH: a stale head must integrate the base before run_pre_approval_gate or await_final_human_approval only (ADR 0326). A fetch failure or unresolved head keeps the action (write-gate-context still refuses a pre_approval_gate dispatch, and a draft_gate dispatch on those two errors).
  // ADR 0299: the same check guards the routes a clean verdict posted with the stale-base line would otherwise reach.
  // `as string[]` widens the element type, so `includes` accepts any action string.
  if (([PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE, PR_CHECKPOINT_ACTION.AWAIT_FINAL_HUMAN_APPROVAL] as string[]).includes(result.nextAction)) {
    if (prBaseRefName.length > 0 && typeof context.currentHeadSha === "string" && context.currentHeadSha.length > 0) {
      const freshness = await checkFreshness({ base: prBaseRefName, head: context.currentHeadSha, cwd: repoRoot, env: runtime.env ?? process.env, trusted: true })
        .catch(() => ({ ok: false, error: "base_fetch_failed" }));
      result = applyStaleBase(result, { freshness, base: prBaseRefName, currentHeadSha: context.currentHeadSha });
    }
  }
  // Expose effective round count in output for testability
  result.copilotReviewRoundCount = context.snapshot?.copilotReviewRoundCount ?? 0;
  // ADR 0238: all-untrusted open threads are non-blocking but visible, with authors and the remedy.
  if (context.skippedUntrusted?.length > 0) result.skippedUntrusted = context.skippedUntrusted;
  // GATE-EXEC-CAP-BRAKES: an unreadable ledger leaves the brakes unevaluated; the warning keeps that visible (the context writer still refuses the round).
  if (capBrakesError) result.capBrakesWarning = `GATE-EXEC-CAP-BRAKES (advisory): the cap brakes could not be evaluated (${capBrakesError.message}); write-gate-context.mjs still refuses the round-count brake of the next gate round, but only this detector evaluates the growth limit.`;
  // GATE-EXEC-CAP-BRAKES: a judged round with no forecast to compare has no growth limit; the warning names the gap and the lane does not stop.
  else if (capBrakes?.growthReadError !== undefined) result.capBrakesWarning = `GATE-EXEC-CAP-BRAKES (advisory): the growth limit could not be evaluated (${capBrakes.growthReadError}); the lane stops until a rerun reads it or an operator decision clears it, and the other cap brakes still apply.`;
  // `!`: a null forecast compares as not above 0.
  else if (capBrakes && !(capBrakes.forecastWloc! > 0)) result.capBrakesWarning = `GATE-EXEC-CAP-BRAKES (advisory): the growth limit is not evaluated because ${context.refinementArtifact?.linkedIssue ? `linked issue #${context.refinementArtifact.linkedIssue} has no \`- forecast: slice=<id> wloc=<n> files=<paths>\` line with wloc above 0 under \`## Size forecast\`` : "the PR has no linked issue"}.`;
  // ADR 0155: an incomplete fixer disposition is a visible warning, never a block.
  if (context.fixerDisposition?.warning) {
    result.fixerDispositionWarning = { warning: context.fixerDisposition.warning, incomplete: context.fixerDisposition.incomplete };
  }
  // Recorded dispositions: the carried convergence (source review and head)
  // and the body-feedback disposition record, each null when none applies.
  // copilotBodyDispositionRequired is a non-blocking advisory: the review and
  // exact marker line an operator may post to override the judge routing.
  result.carriedConvergence = context.carriedConvergence ?? null;
  result.copilotBodyDisposition = context.copilotBodyDisposition ?? null;
  result.copilotBodyDispositionRequired = context.copilotBodyDispositionRequired ?? null;
  result.copilotBodyJudgeFinding = context.copilotBodyJudgeFinding ?? null;
  result.copilotBodyJudgeFile = context.copilotBodyJudgeFile ?? null;
  result.copilotBodyJudgeFileError = context.copilotBodyJudgeFileError ?? null;
  // `!`: guardToolchain is set above, so the load returns a verdict.
  result.toolchain = { root: toolchain!.root, headSha: toolchain!.headSha, selfHosting: toolchain!.selfHosting };
  // The evaluator names CLI calls in the package-root form; render them for the active harness.
  const renderEnv = runtime.env ?? process.env;
  // The cast lets the loop read the fields by name; `agentRemedy` can be absent.
  for (const holder of [result, result.agentRemedy] as (Record<string, any> | undefined)[]) {
    if (!holder) continue;
    for (const key of ["command", "summary", "recovery", "reason"]) {
      if (typeof holder[key] === "string") holder[key] = renderCliText(holder[key], { env: renderEnv });
    }
  }
  return result;
}
/**
 * The gate state record that `loop board` displays. No gate, merge or claim reads it, and a failed
 * write changes neither the output nor the exit code.
 */
export async function recordGateState(options: DetectTarget & { readOnly?: boolean }, result: Json, runtime: DetectRuntime = {}, readAtMs = Date.now()) {
  if (options.readOnly) return;
  // An injected runChild without a snapshot root writes nothing.
  if (!runtime.coordinationSnapshotRoot && runtime.runChild !== undefined && runtime.runChild !== defaultRunChild) return;
  try {
    // The board reads the directory of the lower-case slug.
    const snapshot = coordinationSnapshotPath({ ...options, repo: options.repo.toLowerCase() }, runtime);
    const { currentHeadSha: headSha, lifecycleState, nextAction, reason, blockedOn = null, mergeStateStatus } = result;
    const record = { headSha, readAt: new Date(readAtMs).toISOString(), lifecycleState, nextAction, reason, blockedOn, mergeStateStatus };
    await writeRecord(path.join(path.dirname(snapshot), "result.json"), record, runtime.recordIo);
  } catch { /* display only */ }
}

export async function main(argv = process.argv.slice(2), { stdout = process.stdout, stderr = process.stderr, ...runtime }: DetectRuntime & { stdout?: Sink; stderr?: Sink } = {}) {
  let options;
  try {
    options = parseDetectPrGateCoordinationCliArgs(argv);
  } catch (error) {
    stderr.write(`${formatCliError(error, { usage: USAGE })}\n`);
    process.exitCode = 1;
    return;
  }
  if (options.help) {
    stdout.write(`${USAGE}\n`);
    return;
  }
  try {
    const readAtMs = Date.now();
    const result = await detectPrGateCoordinationState(options, runtime);
    await recordGateState(options as DetectTarget & { readOnly?: boolean }, result, runtime, readAtMs);
    // Auto-release the runner claim at gate-coordination terminal stop boundaries — see
    // TERMINAL_RUNNER_RELEASE_ACTIONS. Only the command releases; a direct call keeps the claim.
    // `as Set<string>` widens the element type, so `has` accepts any action string.
    if (!(options.readOnly || runtime.readOnly) && (TERMINAL_RUNNER_RELEASE_ACTIONS as Set<string>).has(result.nextAction)) {
      const releaseImpl = runtime.releaseAsyncRunnerOwnershipImpl ?? releaseAsyncRunnerOwnership;
      try {
        const released = await releaseImpl({
          repo: options.repo,
          pr: options.pr,
          env: runtime.env ?? process.env,
          cwd: runtime.repoRoot ?? resolveRepoRoot(process.cwd()),
        });
        // RUNNER-HANDOFF-TEARDOWN: with no env run id the claim stays; surface the explicit-handoff remedy.
        if (released?.status === "skipped_no_async_run_id") result.runnerRelease = released;
      } catch {
        // Best-effort: a release failure must never block gate-coordination detection.
      }
    }
    process.exitCode = emitResult(result, { jq: options.jq, silent: options.silent, fields: options.fields, stdout, stderr });
  } catch (error) {
    stderr.write(`${formatCliError(error)}\n`);
    process.exitCode = 1;
  }
}
if (isDirectCliRun(import.meta.url)) {
  loadCommentTrustConfigOrExit(undefined, () => parseDetectPrGateCoordinationCliArgs(process.argv.slice(2)).help);
  await main();
}
