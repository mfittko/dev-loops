#!/usr/bin/env node
import { parseArgs } from "node:util";
import {
  buildParseError,
  formatCliError,
  isDirectCliRun,
  parseReviewThreads,
} from "../_core-helpers.mts";
import { normalizeVerdictSurface, summarizeGateReviewCommentMarkers, summarizeGateReviewComments } from "@dev-loops/core/github/gate-verdict-comment";
// Historical machine-authored gate artifacts (a standalone findings review, a
// deferred-summary comment) are excluded from evidence at the
// true merge point — inside summarizeGateReviewComments/
// summarizeGateReviewCommentMarkers in packages/core/src/github/
// gate-verdict-comment.mts — so every caller of those two
// summarizers (this file, pre-pr-ready-gate.mjs, ready-for-review.mjs,
// request-copilot-review.mjs) is covered by construction rather than needing
// its own per-caller filter.
import { access, readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { parsePrNumber, requireTokenValue, runChild as defaultRunChild } from "../_cli-primitives.mts";
import { fetchGithubReviewThreadsPayload } from "./capture-review-threads.mts";
import { countUnresolvedGateAuthoredThreadsFromRawNodes, normalizePrReviewsPayload } from "./_round-ledger.mts";
import { fingerprintFinding } from "./_gate-finding-text.mts";
import { isGhBinaryMissing, restFetchPrView, restGetPaginatedJson } from "./_gh-rest-fallback.mts";
import { readPrViewOnce } from "./_pr-view-memo.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { shellQuote } from "@dev-loops/core/cli/primitives";
import { ghJson } from "@dev-loops/core/github/gh";
import { isTrustedAssociation } from "@dev-loops/core/github/comment-trust";
import type { ConfigLoadError } from "@dev-loops/core/config";
import { ConfigLoadFailedError, FANOUT_PROVENANCE_MIN_REVIEWERS, assertConfigLoaded, configLoadFailure, loadDevLoopConfig, loadDevLoopConfigStrict, stripConfigKeyPaths, resolveGateConfig, resolveRejectForeignAngles, resolveRequireFanoutEvidence, resolveRequireFanoutProvenance, findAngleEntry, resolveGateAngleScope } from "@dev-loops/core/config";
import { resolveReviewerRole } from "@dev-loops/core/config/role-routing";
import { GATE_FULL_LABEL, resolveFanoutGroups, resolveGateAngleContract, resolveGateDispatchMode, resolveLightMode } from "@dev-loops/core/loop/gate-dispatch-policy";
import { FANOUT_UNAVAILABLE_MESSAGE, JUDGE_DISPOSITIONS, VALID_SEVERITIES, baseAngleName, checkFanoutAngleCoverage, countFreshDispatchUnits, fanoutReviewerPairingError, freshAngleNames, ledgerAngleNames, listOpenActItems, normalizeSeverity, provenanceConsistencyError, resolveGateAngleCatalogKey } from "@dev-loops/core/loop/gate-fanin";
import { detectMergeBaseChangedFiles, detectVersionOnlyManifests } from "../loop/detect-change-scope.mts";
import { evaluatePrSizeBudget } from "../loop/check-size-budget.mts";
import { buildLogPath } from "./write-gate-findings-log.mts";
import { buildGateContextPath } from "./_gate-artifact-paths.mts";
import { REVIEWER_UNIT_MAX_ANGLES, resolveReviewerUnitBound } from "@dev-loops/core/loop/reviewer-unit-bound";
import { prReviewsApiArgs, prReviewsApiPath } from "./_gate-finding-surface.mts";
import { resolveTrustedEvidencePredicate } from "./_finding-markers.mts";
import { flattenPaginatedSlurp } from "./post-gate-findings.mts";
import { resolveAuthenticatedLogin } from "./_viewer-login.mts";
import { ensureAsyncRunnerOwnership } from "../loop/_pr-runner-coordination.mts";
import { detectStaleRunner } from "../loop/_stale-runner-detection.mts";
import { carryFromPostedVerdict } from "./_carried-verdict.mts";
import { gitEnvNoDirOverrides, resolveLedgerCheckouts, resolveMainWorktreeRoot, resolveRepoRoot } from "../loop/_repo-root-resolver.mts";
import { OUT_OF_BAND_WRITE, readSealed } from "./_gate-artifact-seal.mts";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken } from "../lib/jq-output.mts";
import { verifyFreshHumanApproval, projectSubmittedReviewFacts } from "@dev-loops/core/loop/merge-approval";
import { filterAskApprovalComments } from "@dev-loops/core/github/ask-merge-approval";
import { countUnresolvedHumanChangesRequested, resolveSizeBudgetHumanApprovalRequired, signedSizeApprovalBlocker } from "@dev-loops/core/loop/size-budget-merge-gate";
import { computePatchIdWhenIntegrated } from "./_patch-id.mts";
import { parseHeadDeclaredKeys } from "./head-declared-keys-schema.mts";
import { loadCommentTrustConfigOrExit } from "./_comment-trust-config.mts";
import { readOperatorFocusFile, rejectedFingerprints } from "../loop/_operator-focus.mts";
import { readLightTrack } from "./_gate-light-track-grant.mts";
const USAGE = `Usage: detect-checkpoint-evidence.mjs --repo <owner/name> --pr <number>
Fetch the live PR head SHA and visible PR issue comments, then summarize the
latest valid draft-gate and pre-approval checkpoint verdict comments. Always fail
closed (exit 1) unless both requirements hold: the draft requirement is met by a
clean draft_gate comment for the one-time draft boundary; and a clean current-head pre_approval_gate comment exists.
Required:
  --repo <owner/name>   Repository slug (e.g. owner/repo)
  --pr <number>         Pull request number
Optional:
  --base-ref-name <name>  PR base branch; lets the detector derive the patch-id when the head contains origin/<base>,
                          and reads the .devloops and .pi/dev-loop/defaults policy config from origin/<base>.
                          Needs the PR head commit locally with a readable .devloops, and refuses a head that
                          changes the definition of a base mandatory angle unless --skip-fanout-ledger-check is set
  --patch-id <hex>        40-hex patch-id from the approveMergeLine of merge-pr --check (the only supported source: pinned git diff -U3 --binary --no-renames origin/<base>...<head> | git patch-id --verbatim); set only by merge-pr and advisory (merge-pr re-checks); lets an "approve merge <sha> patch-id <hex>" comment satisfy the size gate
  --head-declared-keys <json>  Dotted config key paths the PR head's own schema declares
                          ({"declaredKeys":[...]}); a head-only unknown key listed there is tolerated
  --head-declared-keys-sha <sha>  Head SHA the declared keys were reported for; the keys apply only when it
                          equals the evaluated head, otherwise the declared set is empty
  --read-only             Still report a foreign runner owner, but skip the matching-owner heartbeat write; for read-only callers such as merge-pr --check
  --skip-fanout-ledger-check  Skip the fan-out findings-log ledger/provenance/
                              angle-coverage layer of requireFanoutEvidence
                              enforcement. That evidence lives in a gitignored,
                              worktree-local tmp/ file only the machine that ran
                              the review has on disk, so a stateless remote
                              verifier (the gate-evidence CI check; a gh-less API
                              session) can never see it. The comment-derived
                              executionMode/inlineReason check (including the
                              light-mode inline exception) still applies. Also
                              skips the judge act-list merge checks (open,
                              unjudged, or unreadable act list) and the
                              edited-log failure (gate_artifact_out_of_band_write:
                              a seal mismatch of a findings log in the main
                              checkout). Intended for server-side/CI callers only;
                              client-side callers should omit this flag to keep
                              full enforcement.
  --operator-focus-file <path>  Operator focus file of the gate rounds (GATE-EXEC-OPERATOR-FOCUS). The judge
                              act-list check drops each open act item whose fingerprint the file rejects
                              (a "reject:" decision); a "defer" decision or a fixer decline keeps the
                              failure. A missing or malformed file exits 1 with a recovery.
Optional marker field: carriedFrom (the origin head of a carried verdict). A carried
marker's headSha is the current head and differs from the comment summary's
headSha; carriedFrom names the carry origin head (the fixer commit for a converged
draft_gate marker). Any converged draft_gate marker emits converged and convergedFromHeadSha
(the reviewed head that holds the verdict and ledger); a carried one also emits carriedFrom.
Optional summary field: draftGate.roundStartedAt is the gate context loggedAt read from the
verdict body's dev-loops:round-started line; the key is absent when the body has no such line.
Output (stdout, JSON; always includes preMergeGateCheck):
  {
    "ok": true,
    "repo": "owner/repo",
    "pr": 17,
    "currentHeadSha": "abc1234",
    "draftGate": {
      "visible": true,
      "surface": "review",
      "headSha": "abc1234",
      "verdict": "clean",
      "findingsSummary": "no issues found",
      "nextAction": "mark ready for review",
      "commentId": 101,
      "commentUrl": "https://github.com/owner/repo/pull/17#pullrequestreview-101",
      "updatedAt": "2026-05-29T22:00:00Z"
    },
    "draftGateMarker": {
      "visible": true,
      "surface": "review",
      "headSha": "abc1234",
      "verdict": "clean",
      "findingsSummary": "no issues found",
      "nextAction": "mark ready for review",
      "contractComplete": true,
      "commentId": 101,
      "commentUrl": "https://github.com/owner/repo/pull/17#pullrequestreview-101",
      "updatedAt": "2026-05-29T22:00:00Z"
    },
    "draftGateSatisfied": true,
    "preApprovalGate": {
      "visible": true,
      "surface": "review",
      "headSha": "abc1234",
      "verdict": "clean",
      "findingsSummary": "no issues found",
      "nextAction": "await final human approval",
      "sizeOutcome": "pass",
      "sizeTouchesT1": false,
      "commentId": 102,
      "commentUrl": "https://github.com/owner/repo/pull/17#pullrequestreview-102",
      "updatedAt": "2026-05-29T22:00:00Z"
    },
    "preApprovalGateMarker": {
      "visible": true,
      "surface": "review",
      "headSha": "abc1234",
      "verdict": "clean",
      "findingsSummary": "no issues found",
      "nextAction": "await final human approval",
      "contractComplete": true,
      "sizeOutcome": "pass",
      "sizeTouchesT1": false,
      "commentId": 102,
      "commentUrl": "https://github.com/owner/repo/pull/17#pullrequestreview-102",
      "updatedAt": "2026-05-29T22:00:00Z"
    },
    "preMergeGateCheck": {
      "ok": true,
      "failures": []
    },
    "evidenceState": "satisfied"
  }
  (surface is "review"|"issue_comment" (null when not visible): which GitHub
  surface carries that verdict — new rounds always post a PR review,
  "issue_comment" is a legacy verdict comment still read for back-compat.)
  (evidenceState is "satisfied"|"not_established"|"violation": "not_established"
  means evidence for the current head simply doesn't exist yet (draft,
  mid-Copilot-loop, pre-approval not yet re-run after a fix commit); "violation"
  means a visible current-head comment carries a bad verdict, or another
  pre-merge check failed. Present on both success and failure output.)
  (sizeOutcome is "pass"|"escalate"|"block"|null, sizeTouchesT1 is boolean|null:
  the PR's size-budget result (check-size-budget.mjs's computeSizeBudget),
  round-tripped through the verdict comment. sizeWaiverGranted (boolean|null)
  and sizeWaiverApprovedBy (string|null) appear on every gate summary and
  marker object: non-null only for a verdict posted before the waiver line was
  removed, and a new verdict reads back null for both. null on every field means size evidence is ABSENT — a verdict
  posted before this field set existed, or a gate that never ran the size-budget
  check — which the size-budget merge gate
  (@dev-loops/core/loop/size-budget-merge-gate) reads as "human approval
  required", never as "pass".)
Error output (stderr, JSON):
  { "ok": false, "error": "...", "usage": "..." }
  { "ok": false, "error": "..." }
  { "ok": false, "error": "...", "recovery": "..." }
  A missing or malformed --operator-focus-file writes this shape.
  A failed pre-merge check also carries draftGate and preApprovalGate (headSha, verdict) so a follow-up reviewer can read the latest trusted verdict head.
  { "ok": false, "error": "...", "status": "...", "message": "...", "staleRunner": {...}, "staleRunnerCheck": { "ok": false, "failures": [...] }, "preMergeGateCheck": { "ok": false, "failures": [...] } }
  A stale or signalled runner claim (stale_runner, exit_signal_recorded) writes this shape. Its preMergeGateCheck carries failures only, with no draftGate or preApprovalGate.
${JQ_OUTPUT_USAGE}
Exit codes:
  0  Success (gate evidence is valid)
  1  Argument error, missing or malformed focus file, gh failure, malformed gh JSON, or missing required pre-merge gate evidence.
  2  Invalid --jq filter.
  3  Comment trust config refused (stderr JSON with a state field).`.trim();
const parseError = buildParseError(USAGE);
type Json = any; // parsed gh, ledger or comment JSON
type Config = Awaited<ReturnType<typeof loadDevLoopConfig>>["config"];
type RunGhOptions = { env?: NodeJS.ProcessEnv; ghCommand?: string; runChild?: typeof defaultRunChild };
type ReadLedger = (root: string, ledgerPath: string) => Promise<string>;
type ContextUnit = { bounds: number[]; tiered: boolean };
type Groups = ReturnType<typeof resolveFanoutGroups>;
type LightTrack = Awaited<ReturnType<typeof readLightTrack>>;
interface CliOptions {
  help: boolean; repo?: string; pr?: number; skipFanoutLedgerCheck: boolean; readOnly?: boolean;
  headDeclaredKeys?: string[]; headDeclaredKeysSha?: string; operatorFocusFile?: string; baseRefName?: string; patchId?: string;
  rejectedActFps?: Set<string>; jq?: string; silent?: boolean; fields?: string;
}
type GatherOptions = Partial<CliOptions> & { repo: string; pr: number };
interface GatherContext extends RunGhOptions {
  cwd?: string; recordCarry?: boolean; prViewMemo?: Parameters<typeof readPrViewOnce>[1]; requireViewer?: boolean;
  readOnly?: boolean; unresolvedGateThreadCount?: number;
}
interface MarkerView {
  visible: boolean; headSha?: string | null; verdict?: string | null; executionMode?: string | null; inlineReason?: string | null;
  contractComplete?: boolean; converged?: { malformed?: boolean }; convergedFromHeadSha?: string | null; carriedFrom?: string | null;
  ledgerPath?: string | null; sizeOutcome?: Json; sizeTouchesT1?: Json;
}
interface Evidence {
  repo: string; pr: number; currentHeadSha: string; draftGate: MarkerView; preApprovalGateMarker: MarkerView;
  reviews?: Json[]; comments?: Json[]; reviewsReadFailed?: boolean;
}
interface GateEntry {
  name: string; executionMode: string | null; inlineReason: string | null; scopeUnderThreshold: boolean;
  lightTrack?: LightTrack; scopeCause?: string; ledgerPath: string; ledgerExists: boolean; logEdited?: boolean;
  provenance: Json; contextUnitBound: ContextUnit; resolvedGroups: Groups; baseResolvedGroups?: Groups; basePerAngle?: boolean;
  mandatoryAngles: string[]; anglePool: string[] | null; weakenedMandatory: { angle: string; fields: string[]; variants?: string[] }[];
}
interface FanoutEnforcement {
  required: boolean; gates: GateEntry[]; requireProvenance?: boolean; rejectForeignAngles?: boolean; lightMode?: boolean;
  hasFullLabel?: boolean; actList?: Awaited<ReturnType<typeof readActListInAny>>; editedLogs?: string[];
}
export function parseDetectCheckpointEvidenceCliArgs(argv: readonly string[]): CliOptions {
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      repo: { type: "string" },
      pr: { type: "string" },
      "skip-fanout-ledger-check": { type: "boolean" },
      "read-only": { type: "boolean" },
      "base-ref-name": { type: "string" },
      "patch-id": { type: "string" },
      "head-declared-keys": { type: "string" },
      "head-declared-keys-sha": { type: "string" },
      "operator-focus-file": { type: "string" },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  const options: CliOptions = {
    help: false,
    repo: undefined,
    pr: undefined,
    skipFanoutLedgerCheck: false,
  };
  for (const token of tokens) {
    if (token.kind === "positional") {
      throw parseError(`Unknown argument: ${token.value}`);
    }
    if (token.kind !== "option") {
      continue;
    }
    if (token.name === "help") {
      options.help = true;
      return options;
    }
    if (token.name === "repo") {
      options.repo = requireTokenValue(token, parseError).trim();
      continue;
    }
    if (token.name === "pr") {
      options.pr = parsePrNumber(requireTokenValue(token, parseError), parseError);
      continue;
    }
    if (token.name === "skip-fanout-ledger-check") {
      // node:util parseArgs has no `--no-` boolean negation (unlike commander/
      // yargs): `--no-skip-fanout-ledger-check` is rejected as an unknown token
      // below, never silently enabling the skip. So presence => enable, and the
      // only way to keep full enforcement is to omit the flag (the default).
      options.skipFanoutLedgerCheck = true;
      continue;
    }
    if (token.name === "read-only") {
      options.readOnly = true;
      continue;
    }
    if (token.name === "head-declared-keys") {
      options.headDeclaredKeys = parseHeadDeclaredKeys(token.value ?? "");
      continue;
    }
    if (token.name === "head-declared-keys-sha") {
      options.headDeclaredKeysSha = (token.value ?? "").trim();
      continue;
    }
    if (token.name === "operator-focus-file") {
      options.operatorFocusFile = requireTokenValue(token, parseError).trim();
      if (!options.operatorFocusFile) throw parseError("Missing value for --operator-focus-file");
      continue;
    }
    if (token.name === "base-ref-name") {
      options.baseRefName = requireTokenValue(token, parseError).trim();
      continue;
    }
    if (token.name === "patch-id") {
      options.patchId = requireTokenValue(token, parseError).trim();
      if (!/^[0-9a-f]{40}$/i.test(options.patchId)) throw parseError("--patch-id must be a 40-hex git patch-id");
      continue;
    }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    if (token.name === "require-before-merge") {
      throw parseError(`--require-before-merge has been removed: gate evidence enforcement is now always-on by default. Omit the flag.`);
    }
    throw parseError(`Unknown argument: ${token.rawName}`);
  }
  if (options.repo === undefined || options.pr === undefined) {
    throw parseError("detect-checkpoint-evidence requires both --repo <owner/name> and --pr <number>");
  }
  try {
    parseRepoSlug(options.repo);
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  return options;
}
// restFallback, when provided, is invoked ONLY when spawning the `gh` binary
// itself fails (ENOENT — the binary is not on PATH); a `gh` invocation that runs
// and fails for any other reason (auth, rate limit, a real 404) is a genuine
// error and is never silently retried through the REST fallback.
async function runGhJson(args: string[], { env, ghCommand, runChild = defaultRunChild, restFallback = null }: RunGhOptions & { restFallback?: (() => Promise<Json>) | null }): Promise<Json> {
  try {
    return await ghJson(args, { env, ghCommand, runChild });
  } catch (error) {
    if (restFallback && isGhBinaryMissing(error)) {
      return await restFallback();
    }
    throw error;
  }
}
function normalizeIssueCommentsPayload(payload: Json): Json[] {
  if (!Array.isArray(payload)) {
    throw new Error("Invalid gh issue comments payload: expected an array");
  }
  if (payload.every((entry) => Array.isArray(entry))) {
    return payload.flat();
  }
  return payload;
}
function emptyGateSummary() {
  return {
    visible: false,
    surface: null,
    headSha: null,
    verdict: null,
    findingsSummary: null,
    nextAction: null,
    // Size-budget fields (phase 3 of the fail-closed PR size budget): null on every path where no
    // comment/marker is visible OR the visible comment predates this field
    // set — both read identically as "size evidence absent", which the
    // size-budget merge gate (@dev-loops/core/loop/size-budget-merge-gate)
    // fails closed on.
    sizeOutcome: null,
    sizeTouchesT1: null,
    sizeWaiverGranted: null,
    sizeWaiverApprovedBy: null,
    commentId: null,
    commentUrl: null,
    updatedAt: null,
  };
}
function normalizeGateSummary(summary: Json) {
  if (!summary) {
    return emptyGateSummary();
  }
  return {
    visible: true,
    surface: normalizeVerdictSurface(summary.surface),
    headSha: summary.headSha,
    ...(summary.converged ? { converged: summary.converged } : {}),
    ...(summary.roundStartedAt ? { roundStartedAt: summary.roundStartedAt } : {}),
    verdict: summary.verdict,
    findingsSummary: summary.findingsSummary,
    nextAction: summary.nextAction,
    sizeOutcome: summary.sizeOutcome ?? null,
    sizeTouchesT1: summary.sizeTouchesT1 ?? null,
    sizeWaiverGranted: summary.sizeWaiverGranted ?? null,
    sizeWaiverApprovedBy: summary.sizeWaiverApprovedBy ?? null,
    commentId: summary.commentId,
    commentUrl: summary.commentUrl,
    updatedAt: summary.updatedAt,
  };
}
function emptyGateMarkerSummary() {
  return {
    visible: false,
    surface: null,
    headSha: null,
    verdict: null,
    findingsSummary: null,
    nextAction: null,
    executionMode: null,
    inlineReason: null,
    sizeOutcome: null,
    sizeTouchesT1: null,
    sizeWaiverGranted: null,
    sizeWaiverApprovedBy: null,
    contractComplete: false,
    commentId: null,
    commentUrl: null,
    updatedAt: null,
  };
}
function normalizeGateMarkerSummary(summary: Json) {
  if (!summary) {
    return emptyGateMarkerSummary();
  }
  return {
    visible: true,
    surface: normalizeVerdictSurface(summary.surface),
    headSha: summary.headSha,
    ...(summary.converged ? { converged: summary.converged } : {}),
    ...(summary.convergedFromHeadSha ? { convergedFromHeadSha: summary.convergedFromHeadSha } : {}),
    verdict: summary.verdict,
    findingsSummary: summary.findingsSummary,
    nextAction: summary.nextAction,
    executionMode: summary.executionMode ?? null,
    inlineReason: summary.inlineReason ?? null,
    sizeOutcome: summary.sizeOutcome ?? null,
    sizeTouchesT1: summary.sizeTouchesT1 ?? null,
    sizeWaiverGranted: summary.sizeWaiverGranted ?? null,
    sizeWaiverApprovedBy: summary.sizeWaiverApprovedBy ?? null,
    contractComplete: summary.contractComplete === true,
    commentId: summary.commentId,
    commentUrl: summary.commentUrl,
    updatedAt: summary.updatedAt,
  };
}
/**
 * True when at least one non-bot human login present in `reviews`/`comments`
 * has a fresh, head-pinned approval per the sanctioned resolver
 * `verifyFreshHumanApproval` (merge-approval.mts): a head-pinned APPROVED
 * review OR a head-pinned "approve merge <headSha>" comment (or an
 * "approve merge <sha> patch-id <patchId>" comment) authored by that
 * SAME login. `buildPreMergeGateCheck` has no single named approver to check
 * (unlike merge-pr.mjs's `--human-approved-by`), so this tries every distinct
 * human login the two streams surface against the one existing resolver
 * rather than reimplementing its bot-exclusion/head-pinning/marker rules.
 */
function anyFreshHumanApproval({ repo, pr, currentHeadSha, currentPatchId = null, reviews: allReviews, comments: allComments, env = process.env }: { repo: string; pr: number; currentHeadSha: string; currentPatchId?: string | null; reviews: Json[]; comments: Json[]; env?: NodeJS.ProcessEnv }) {
  // Only association-trusted entries can approve (ADR 0248); a stranger's
  // "approve merge <head>" comment or APPROVED review never satisfies the gate.
  const reviews = allReviews.filter((e) => e?.trusted === true);
  // The record check of MERGE-ASK-APPROVAL runs here too, so this gate and the merge wrapper read one approval rule.
  const { comments, refusals, codexRecovery } = filterAskApprovalComments({ comments: allComments.filter((e) => e?.trusted === true), repo, pr: Number(pr), currentHeadSha, currentPatchId, env });
  const candidateLogins = new Set<string>();
  for (const entry of reviews) {
    if (typeof entry?.login === "string" && entry.login.length > 0) candidateLogins.add(entry.login);
  }
  for (const entry of comments) {
    if (typeof entry?.login === "string" && entry.login.length > 0) candidateLogins.add(entry.login);
  }
  for (const login of candidateLogins) {
    if (verifyFreshHumanApproval({ approvedBy: login, currentHeadSha, currentPatchId, reviews, comments }).satisfied) return { satisfied: true, refusals: [], codexRecovery };
  }
  return { satisfied: false, refusals, codexRecovery };
}

/**
 * Decide whether a gate's execution mode satisfies fan-out evidence
 * enforcement (fanout_fanin, or a light-mode-accepted inline verdict),
 * independent of the ledger/provenance/angle-coverage layer below it. Returns
 * null when it qualifies, else an error message.
 *
 * The ONE place mode qualification is decided: buildPreMergeGateCheck
 * (merge-time) and upsert-checkpoint-verdict.mjs (post-time) both call this
 * against the same `gate` descriptor so the two can never drift apart.
 */
export function evaluateInlineFanoutMode(gate: Pick<GateEntry, "name" | "executionMode" | "inlineReason" | "scopeUnderThreshold" | "lightTrack" | "scopeCause">, fanoutEnforcement: Pick<FanoutEnforcement, "lightMode" | "hasFullLabel">) {
  // Light-mode acceptance: fail CLOSED unless every condition below
  // holds. Any non-light inline verdict falls through to the rejection below.
  const lightAccepted =
    gate.executionMode === "inline_single_agent"
    && fanoutEnforcement.lightMode === true
    && fanoutEnforcement.hasFullLabel !== true
    && gate.scopeUnderThreshold === true
    && typeof gate.inlineReason === "string"
    && gate.inlineReason.trim().length > 0;
  if (gate.executionMode !== "fanout_fanin" && !lightAccepted) {
    // An over-threshold inline verdict without a verified light-track grant names how to get one (GATE-EXEC-PROPORTIONALITY).
    const recovery = gate.lightTrack?.granted === false && gate.lightTrack.recovery ? `. Recovery: ${gate.lightTrack.recovery}.` : "";
    const cause = gate.scopeCause ? `. Cause: ${gate.scopeCause}` : "";
    return `${gate.name}: requireFanoutEvidence is enabled but executionMode is "${gate.executionMode ?? "unset"}" (expected "fanout_fanin"); inline gate verdicts are not accepted${cause}${recovery}`;
  }
  return null;
}
/**
 * Coerce the parsed review-thread unresolved count to the value
 * buildPreMergeGateCheck consumes. A missing/malformed/non-numeric
 * unresolvedThreads is UNKNOWN, not zero: return -1 (the existing
 * "unknown thread state" sentinel that fails CLOSED at merge), never 0.
 * A genuine non-negative integer count passes through unchanged.
 */
export function coerceUnresolvedThreadCount(parsedThreads: Json) {
  const raw = parsedThreads?.summary?.unresolvedThreads;
  return Number.isInteger(raw) && raw >= 0 ? raw : -1;
}
export function buildPreMergeGateCheck(evidence: Evidence, unresolvedThreadCount: number | null = null, staleRunnerCheck: { ok: boolean; failures: string[] } | null = null, fanoutEnforcement: FanoutEnforcement | null = null, { skipFanoutLedgerCheck = false, patchId = null, env = process.env }: { skipFanoutLedgerCheck?: boolean; patchId?: string | null; env?: NodeJS.ProcessEnv } = {}) {
  const failures: string[] = [];
  const warnings: string[] = [];
  if (!(evidence.draftGate.visible && evidence.draftGate.verdict === "clean")) {
    failures.push("missing visible clean draft_gate comment");
  } else if (evidence.draftGate.converged?.malformed) {
    failures.push("draft_gate comment carries a malformed Converged marker (expected `fixer <sha> delta sha256:<digest>`)");
  }
  const preApproval = evidence.preApprovalGateMarker;
  const preApprovalEstablished =
    preApproval.visible
    && preApproval.contractComplete
    && preApproval.verdict === "clean"
    && preApproval.headSha === evidence.currentHeadSha;
  if (!preApprovalEstablished) {
    failures.push("missing visible clean current-head pre_approval_gate comment");
  }
  // Size-budget merge gate (resolveSizeBudgetHumanApprovalRequired), consulted
  // LIVE on this authoritative pre-merge path — but only once the base
  // pre_approval_gate verdict is itself established: an absent/stale verdict
  // already fails closed above (not_established/violation), so a redundant
  // size failure would add no signal. sizeTouchesT1 is remapped to touchesT1
  // (see size-budget-merge-gate.mts's own naming note). The human approval
  // signal accepts EITHER a human APPROVED review OR a head-pinned
  // "approve merge <headSha>" or patch-id "approve merge <sha> patch-id <id>"
  // operator comment — see anyFreshHumanApproval
  // above — so a solo-owner PR (which GitHub forbids from self-APPROVED) is
  // never unsatisfiable.
  if (preApprovalEstablished) {
    const reviews = Array.isArray(evidence.reviews) ? evidence.reviews : [];
    const comments = Array.isArray(evidence.comments) ? evidence.comments : [];
    // A reviews-read failure (evidence.reviewsReadFailed) must never be
    // consumed here as "zero reviews" — an unreadable stream could hide a
    // real unresolved CHANGES_REQUESTED. Force a non-zero count so the
    // resolver below fails closed (still requires approval) regardless of
    // any comment-marker approval, without touching how a genuine zero
    // reads when reviews WERE read successfully.
    const unresolvedChangesRequestedCount = evidence.reviewsReadFailed === true
      ? Number.POSITIVE_INFINITY
      : countUnresolvedHumanChangesRequested(reviews);
    const humanApproval = anyFreshHumanApproval({ repo: evidence.repo, pr: evidence.pr, currentHeadSha: evidence.currentHeadSha, currentPatchId: patchId, reviews, comments, env });
    if (resolveSizeBudgetHumanApprovalRequired({
      sizeOutcome: preApproval.sizeOutcome,
      touchesT1: preApproval.sizeTouchesT1,
      humanApprovalSatisfied: humanApproval.satisfied,
      unresolvedChangesRequestedCount,
    })) {
      failures.push(
        evidence.reviewsReadFailed === true
          ? "size-budget merge gate cannot verify human approval/unresolved CHANGES_REQUESTED state for this escalated/T1 PR: PR reviews could not be read (fail closed)"
          : humanApproval.codexRecovery
            ? [
                signedSizeApprovalBlocker(unresolvedChangesRequestedCount),
                ...(unresolvedChangesRequestedCount === 0 ? [humanApproval.codexRecovery, ...humanApproval.refusals] : []),
              ].join(" ")
            : `size-budget requires a human APPROVED review OR a head-pinned "approve merge <headSha>" operator comment (or an "approve merge <sha> patch-id <patch-id>" comment matching the current diff), with zero unresolved CHANGES_REQUESTED, for this escalated/T1 PR; under Claude Code the operator answers the approval question (MERGE-ASK-APPROVAL)${humanApproval.refusals.length > 0 ? `. ${humanApproval.refusals.join(" ")}` : ""}`,
      );
    }
  }
  // Fail-closed fan-out evidence enforcement (gates.requireFanoutEvidence, ON by
  // default / opt-out). When disabled, fanoutEnforcement is
  // { required: false, gates: [] } so the `.required` guard skips this block.
  if (fanoutEnforcement && fanoutEnforcement.required) {
    for (const gate of fanoutEnforcement.gates) {
      const modeFailure = evaluateInlineFanoutMode(gate, fanoutEnforcement);
      if (modeFailure) {
        failures.push(modeFailure);
        continue;
      }
      // A stateless remote verifier (the gate-evidence CI check, or a gh-less API
      // session) never has the gitignored, machine-local tmp/gate-findings ledger
      // on disk (it lives under the main worktree's tmp/) — only the machine
      // that ran the review does. skipFanoutLedgerCheck
      // scopes enforcement down to what IS remotely verifiable from the PR's public
      // comment history: the comment-derived executionMode/inlineReason check above
      // (including the light-mode inline exception). The deeper ledger/provenance/
      // angle-coverage layer stays client-side-only (skills/docs/gate-review-sub-loop-contract.md's
      // existing "not un-forgeable" caveat covers that gap).
      if (skipFanoutLedgerCheck) {
        continue;
      }
      for (const { angle, fields, variants = [] } of gate.weakenedMandatory ?? []) {
        const variantNote = variants.length > 0 ? ` Differing name variants of ${angle}: ${variants.join(", ")}; remove each one or make it match the base definition.` : "";
        failures.push(
          `${gate.name}: base mandatory angle ${angle} differs from the base in: ${fields.join(", ")}; restore the base definition at the PR head .devloops, or align the invoking checkout's .pi/dev-loop/defaults with the base, then rerun the gate round at the new head. To change the definition of an angle that .devloops marks mandatory: true, first merge a PR that drops mandatory: true and keeps the base definition, then change the definition in a second PR. An angle that the toolchain's extension-defaults.yaml marks mandatory changes through a toolchain release.${variantNote}`,
        );
      }
      if (!gate.ledgerExists) {
        failures.push(
          `${gate.name}: requireFanoutEvidence is enabled but no findings-log ledger exists for the reviewed head (${gate.ledgerPath})`,
        );
        continue;
      }
      // The seal failure below names the cause; provenance and coverage text would point to the wrong one.
      if (gate.logEdited) continue;
      // Opt-in provenance enforcement (gates.requireFanoutProvenance), layered on
      // top of fan-out evidence. When off (default) requireProvenance is falsy so
      // NO new failure is added — behavior is byte-identical to today. When on, a
      // fanout_fanin ledger must record INTERNALLY-CONSISTENT provenance (checked
      // the same way the write path validates it — a hand-edited or shadow ledger
      // is re-validated here, not trusted) with distinctReviewers >= the floor.
      // Provenance is enforced ONLY for fanout_fanin verdicts: a
      // light-accepted inline verdict is already scope-bounded and has no
      // multi-reviewer provenance to record, so requiring it would make the
      // light path unmergeable — the inverse of this issue's fix.
      if (fanoutEnforcement.requireProvenance && gate.executionMode === "fanout_fanin") {
        const prov = gate.provenance;
        const consistencyErr = provenanceConsistencyError(prov);
        const reviewers = prov && Number.isInteger(prov.distinctReviewers) ? prov.distinctReviewers : null;
        if (consistencyErr) {
          failures.push(
            `${gate.name}: requireFanoutProvenance is enabled but the findings-log ledger lacks valid fan-out provenance (${consistencyErr}); ${FANOUT_UNAVAILABLE_MESSAGE}`,
          );
        } else {
          // The floor scales with the fresh DISPATCH UNITS actually recorded
          // (one reviewer per fresh angle, but one reviewer per declared
          // GROUP of fresh angles), at minimum
          // FANOUT_PROVENANCE_MIN_REVIEWERS — a ledger recording more fresh
          // dispatch units than distinct reviewers could only have paired one
          // reviewer across units.
          const freshUnitCount = countFreshDispatchUnits(prov.perAngle);
          const requiredReviewers = requiredFanoutReviewers(prov, gate.contextUnitBound);
          // Re-validate the per-identity pairing here too: the ledger is a
          // worktree-local file, so the read path must not trust that the
          // write-time floor produced it (a hand-crafted padded ledger can
          // satisfy the cardinality floor while one reviewer covers two
          // fresh angles/groups). gate.resolvedGroups cross-checks a claimed
          // `group` against this round's actual dispatch-group resolution
          // (mode/gate:full-aware) rather than accepting any self-attested label.
          const trustedBound = corroboratedUnitBound(prov, gate.contextUnitBound);
          const pairingErr = fanoutReviewerPairingError(prov.perAngle, gate.resolvedGroups, prov.dispatchUnits, trustedBound);
          if (reviewers === null || reviewers < requiredReviewers) {
            failures.push(
              `${gate.name}: requireFanoutProvenance is enabled but the findings-log ledger lacks valid fan-out provenance (need provenance.distinctReviewers >= ${requiredReviewers}${requiredReviewers > FANOUT_PROVENANCE_MIN_REVIEWERS ? ` [max(${FANOUT_PROVENANCE_MIN_REVIEWERS}, ${freshUnitCount} fresh dispatch unit(s))]` : ""}, got ${reviewers === null ? "none" : reviewers}); ${FANOUT_UNAVAILABLE_MESSAGE}`,
            );
          } else if (pairingErr !== null) {
            const ledgerBound = resolveReviewerUnitBound(prov.unitBound);
            // The message derives from the same corroboration decision the gate used.
            const uncorroborated = trustedBound !== undefined && trustedBound !== ledgerBound
              ? `; the ledger's unit bound ${ledgerBound} is not corroborated by the gate-context artifact, so re-run the gate-context build and emit-fanout-dispatch for this head so the ledger and artifact agree (a pruned worktree also loses the artifact, and the read path reads only the default tmp root, so for a bundle relocated with --tmp-root rebuild the gate-context artifact and re-emit at the default root)`
              : "";
            failures.push(
              `${gate.name}: requireFanoutProvenance is enabled but the findings-log ledger lacks valid fan-out provenance (${pairingErr}${uncorroborated}); ${FANOUT_UNAVAILABLE_MESSAGE}`,
            );
          }
          // Base unit floor: the PR head must not lower its own reviewer count through gates.fanout.
          if (gate.baseResolvedGroups) {
            const fresh = new Set(freshAngleNames(prov.perAngle).map(baseAngleName));
            const headUnits = countUnitsWithFreshAngle(gate.resolvedGroups, fresh);
            const baseUnits = countUnitsWithFreshAngle(gate.baseResolvedGroups, fresh);
            if (headUnits < baseUnits) {
              failures.push(
                `${gate.name}: the head gates.fanout settings resolve the round's fresh angles into ${headUnits} dispatch unit(s), fewer than the ${baseUnits} dispatch unit(s) the base gates.fanout settings resolve; restore the base gates.fanout settings at the PR head, or align the invoking checkout's .pi/dev-loop/defaults with the base, then rerun the gate round`,
              );
            }
            // No recorded dispatch units here: they must not admit a shared reviewer under a per-angle base.
            if (gate.basePerAngle && fanoutReviewerPairingError(prov.perAngle, gate.baseResolvedGroups) !== null) {
              failures.push(
                `${gate.name}: the base gates.fanout.mode is per-angle, but the ledger records one reviewer for two fresh angles or a fresh angle with no reviewer; restore the base gates.fanout.mode: per-angle at the PR head, then rerun the gate round (per-angle mode skips single-wave packing)`,
              );
            }
          }
        }
      }
      // Angle-coverage enforcement: independent of requireFanoutProvenance.
      // When the gate configures mandatory angles, a fanout_fanin ledger MUST
      // record internally-consistent provenance — otherwise a shadow ledger
      // that simply omits provenance would bypass mandatory-angle coverage.
      // Recorded provenance is then re-validated: perAngle must cover every
      // mandatory angle and (default) stay within the configured pool. Gates
      // without mandatory angles keep today's behavior (absent provenance adds
      // no failure; that stricter gap is requireFanoutProvenance's opt-in).
      if (gate.executionMode === "fanout_fanin") {
        const mandatoryAngles = gate.mandatoryAngles ?? [];
        const provValid = gate.provenance != null && provenanceConsistencyError(gate.provenance) === null;
        if (mandatoryAngles.length > 0 && !provValid) {
          failures.push(
            `${gate.name}: mandatory angle coverage is configured (${mandatoryAngles.join(", ")}) but the findings-log ledger records no valid fan-out provenance to verify it against; in the worktree of the round, rerun its consolidate-fanin command with --emit-plan and --ledger-out, then its gate write-findings-log command; if the emit plan is gone, run the gate round again; ${FANOUT_UNAVAILABLE_MESSAGE}`,
          );
        } else if (provValid) {
          const { missingMandatory, foreignAngles } = checkFanoutAngleCoverage(gate.provenance.perAngle, {
            mandatoryAngles,
            pool: gate.anglePool ?? null,
          });
          if (missingMandatory.length > 0) {
            failures.push(
              `${gate.name}: fan-out provenance is missing mandatory angle(s): ${missingMandatory.join(", ")}; keep each missing angle enabled at the PR head and rerun the gate round with that angle in it; ${FANOUT_UNAVAILABLE_MESSAGE}`,
            );
          }
          if (foreignAngles.length > 0) {
            const message = `${gate.name}: fan-out provenance names angle(s) outside the configured pool: ${foreignAngles.join(", ")}`;
            if (fanoutEnforcement.rejectForeignAngles ?? true) {
              failures.push(`${message}; ${FANOUT_UNAVAILABLE_MESSAGE}`);
            } else {
              // rejectForeignAngles: false is WARNING mode, not silence.
              warnings.push(`${message} (gates.rejectForeignAngles is false; recorded as a warning)`);
            }
          }
        }
      }
    }
  }
  if (!skipFanoutLedgerCheck) failures.push(...(fanoutEnforcement?.editedLogs ?? []));
  // ADR 0089: the current-head pre_approval_gate ledger's judge act list keeps
  // the round from clean. It runs whether or not requireFanoutEvidence is on,
  // and client-side only: a stateless verifier has no ledger on disk.
  const actList = fanoutEnforcement?.actList;
  if (actList && !skipFanoutLedgerCheck) {
    if (actList.unreadable) {
      failures.push(`pre_approval_gate: findings-log ledger is unreadable or malformed (${actList.unreadable.path}); cannot verify the judge act list (GATE-COMMENT-VERDICT-VALUES)`);
    }
    if (actList.unjudged) {
      failures.push(`pre_approval_gate: judge act list unknown in ${actList.unjudged.path} (${actList.unjudged.count} finding(s) carry no judge disposition); write the ledger with --judge-verdict (GATE-COMMENT-VERDICT-VALUES)`);
    }
    if (actList.open) {
      const { path: openPath, items } = actList.open;
      failures.push(
        `pre_approval_gate: judge act list is not empty in ${openPath} (${items.length} open act item(s): ${items.map((f) => `[${f.severity}] ${f.summary}`).join("; ")}); fix each item and re-gate, or, for an item closed without a commit that the fixer did not decline, rerun the judge at this head, rewrite the ledger with --judge-verdict, and re-post the verdict; for an item the operator rejected, rerun with --operator-focus-file <path>; an operator \`defer\` does not close an item at this check, and the operator may change it to \`reject:\`; for an item the fixer declined, ask the operator for a \`reject:\` decision, record it in that file for the item's fingerprint (${items.map((f) => fingerprintFinding(f)).join(", ")}, in item order) and rerun with the flag (GATE-COMMENT-VERDICT-VALUES)`,
      );
    }
  }
  if (typeof unresolvedThreadCount === "number" && unresolvedThreadCount !== 0) {
    if (unresolvedThreadCount === -1) {
      failures.push("could not fetch review thread state from GitHub API; re-run gate evidence check when API connectivity is restored");
    } else {
      failures.push(`unresolved review threads present (${unresolvedThreadCount}); must resolve all threads before merge`);
    }
  }
  if (staleRunnerCheck && !staleRunnerCheck.ok) {
    for (const failure of staleRunnerCheck.failures) {
      failures.push(failure);
    }
  }
  return {
    ok: failures.length === 0,
    failures,
    // Additive: only present when non-empty, preserving the existing {ok, failures} shape.
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}
/** Canonical evidenceState values (single source of truth for the gate-evidence status mapping). */
export const EVIDENCE_STATE = Object.freeze({
  SATISFIED: "satisfied",
  NOT_ESTABLISHED: "not_established",
  VIOLATION: "violation",
});

// "absent" (no visible comment yet for this head) vs "bad" (a comment exists for
// this exact head but its verdict/contract is not clean) — the distinction
// evidenceState needs: absent is the normal in-progress gap (not_established),
// bad is an actual problem (violation). Head-mismatch is not a separate case
// here: summarizeGateReviewCommentMarkers already filters markers to the exact
// current head, so a marker for a stale/older head is simply invisible (absent).
function gateVerdictState({ visible, verdict, contractComplete = true }: Pick<MarkerView, "visible" | "verdict" | "contractComplete">) {
  if (!visible) return "absent";
  if (contractComplete === false) return "bad";
  return verdict === "clean" ? "clean" : "bad";
}

/**
 * Classify WHY the checkpoint-evidence pre-merge check is (un)satisfied, for
 * the gate-evidence commit-status mapping: `not_established` (evidence for
 * the current head doesn't exist yet — draft, mid-Copilot-loop, or right
 * after a fix commit before pre_approval_gate re-runs) reads as `pending`;
 * `violation` (a visible current-head comment carries a bad verdict, or
 * another pre-merge check failed) reads as `failure`; `satisfied` reads as
 * `success`. Both gates clean is a precondition for `satisfied`, not its
 * definition — a clean-gates PR can still fail on an unrelated pre-merge
 * check, which is a real problem (violation), not "waiting".
 */
export function deriveEvidenceState(evidence: Pick<Evidence, "draftGate" | "preApprovalGateMarker">, preMergeGateCheck?: { ok?: boolean } | null) {
  const draftState = gateVerdictState({ visible: evidence.draftGate.visible, verdict: evidence.draftGate.verdict });
  const preApprovalState = gateVerdictState({
    visible: evidence.preApprovalGateMarker.visible,
    verdict: evidence.preApprovalGateMarker.verdict,
    contractComplete: evidence.preApprovalGateMarker.contractComplete,
  });
  if (draftState === "bad" || preApprovalState === "bad") {
    return EVIDENCE_STATE.VIOLATION;
  }
  if (draftState === "absent" || preApprovalState === "absent") {
    return EVIDENCE_STATE.NOT_ESTABLISHED;
  }
  return preMergeGateCheck?.ok === true ? EVIDENCE_STATE.SATISFIED : EVIDENCE_STATE.VIOLATION;
}

async function ledgerExists(fullPath: string) {
  try {
    await access(fullPath);
    return true;
  } catch {
    return false;
  }
}
/**
 * True if the ledger (relative path) exists under ANY enumerated checkout
 * (main + every worktree). A ledger written in the PR worktree is
 * found even when the check runs from a different checkout's git-toplevel.
 */
async function ledgerExistsInAny(checkouts: string[], ledgerPath: string) {
  for (const root of checkouts) {
    if (await ledgerExists(path.resolve(root, ledgerPath))) {
      return true;
    }
  }
  return false;
}
/**
 * The pairing bound the read path trusts for a ledger. The ledger is a
 * worktree-local file, so a recorded `unitBound` above the default counts only
 * when the gate-context artifact at the same head records the same value;
 * otherwise the default bound applies and the pairing check fails closed.
 * The exit is to rebuild the gate-context artifact and re-run
 * emit-fanout-dispatch for the head.
 * Returns undefined (the default) for a ledger with no recorded dispatch units.
 */
const DEFAULT_CONTEXT_UNIT: ContextUnit = { bounds: [REVIEWER_UNIT_MAX_ANGLES], tiered: false };
function corroboratedUnitBound(prov: Json, contextUnit: ContextUnit) {
  if (prov?.dispatchUnits == null) return undefined;
  const ledgerBound = resolveReviewerUnitBound(prov.unitBound);
  return ledgerBound > REVIEWER_UNIT_MAX_ANGLES && !contextUnit.bounds.includes(ledgerBound) ? REVIEWER_UNIT_MAX_ANGLES : ledgerBound;
}
// Units (cap-split in order, as the emitter does) that hold at least one fresh angle.
function countUnitsWithFreshAngle(groups: Groups, fresh: Set<string>) {
  let count = 0;
  for (const { angles } of groups) {
    for (let i = 0; i < angles.length; i += REVIEWER_UNIT_MAX_ANGLES) {
      if (angles.slice(i, i + REVIEWER_UNIT_MAX_ANGLES).some((angle) => fresh.has(angle))) count += 1;
    }
  }
  return count;
}
// A corroborated applied size tier (context sizeTier.tier, independent of its numeric bound) legitimately packs a small round into one unit, so one reviewer suffices there.
function requiredFanoutReviewers(prov: Json, contextUnit: ContextUnit) {
  const tiered = (corroboratedUnitBound(prov, contextUnit) ?? REVIEWER_UNIT_MAX_ANGLES) > REVIEWER_UNIT_MAX_ANGLES || (prov?.dispatchUnits != null && contextUnit.tiered);
  return Math.max(tiered ? 1 : FANOUT_PROVENANCE_MIN_REVIEWERS, countFreshDispatchUnits(prov.perAngle));
}
/**
 * The resolved `fanout.unitBound` of every readable gate-context artifact across
 * the enumerated checkouts, so a stale checkout's artifact cannot shadow the
 * one that matches the ledger. No readable artifact resolves to the default bound.
 * Ceiling: the artifact is not tied to the ledger's own checkout, and a pruned worktree loses the artifact, so a
 * legitimate packed ledger above 5 angles then fails closed. The read path
 * reads only the default tmp root, so a bundle relocated with --tmp-root is
 * never found. The exit is to rebuild the gate-context artifact and re-emit at
 * the default root for that head.
 */
async function readContextUnitBoundInAny(checkouts: string[], contextPath: string): Promise<ContextUnit> {
  const bounds = new Set<number>();
  let tiered = false;
  for (const root of checkouts) {
    try {
      const fanout = JSON.parse(await readFile(path.resolve(root, contextPath), "utf8"))?.fanout;
      bounds.add(resolveReviewerUnitBound(fanout?.unitBound));
      if (fanout?.sizeTier?.tier != null) tiered = true;
    } catch { /* absent or unreadable: try the next checkout */ }
  }
  return { bounds: bounds.size > 0 ? [...bounds] : [REVIEWER_UNIT_MAX_ANGLES], tiered };
}
/**
 * Read the recorded fan-out `provenance` object from a ledger across the
 * enumerated checkouts. Mirrors ledgerExistsInAny's "ANY checkout satisfies"
 * semantics: prefers the FIRST checkout whose ledger provenance actually
 * SATISFIES the FULL active enforcement — internally consistent, meeting the
 * distinctReviewers floor when requireFanoutProvenance is on, AND passing the
 * gate's angle contract (mandatory-angle coverage; pool membership when
 * foreign angles are rejected) — so a stale checkout's below-floor,
 * provenance-less, or angle-contract-failing ledger cannot SHADOW a valid one
 * in the PR worktree (which would falsely fail closed). Falls back to the
 * first non-null provenance (for a useful diagnostic message) only when NO
 * checkout satisfies, and null only when none is present. Called whenever
 * requireFanoutProvenance is enabled OR the gate's verdict is fanout_fanin —
 * inline verdicts never trigger this read. Every copy is read, so a satisfying
 * earlier copy never skips the seal check of the main checkout's copy.
 */
async function readLedgerProvenanceInAny(checkouts: string[], ledgerPath: string, readLedger: ReadLedger, criteria: {
  requireProvenance?: boolean; mandatoryAngles?: string[]; anglePool?: string[] | null; rejectForeignAngles?: boolean;
  config?: Config; gateKey?: string; hasFullLabel?: boolean; contextUnitBound?: ContextUnit;
} = {}): Promise<Json> {
  const {
    requireProvenance = false, mandatoryAngles = [], anglePool = null, rejectForeignAngles = true,
    config = null, gateKey = "draft_gate", hasFullLabel = false, contextUnitBound = DEFAULT_CONTEXT_UNIT,
  } = criteria;
  const satisfies = (prov: Json) => {
    if (provenanceConsistencyError(prov) !== null) return false;
    // The floor and the pairing cross-check both key off this candidate
    // ledger's OWN angles/groups (resolveFanoutGroups over its fresh and
    // carried angles in angle-pool order, matching the emitted chunking) — per
    // candidate, not once up front, since a stale checkout can record a
    // different fresh angle set than the worktree ledger.
    const resolvedGroups = resolveFanoutGroups(config, resolveGateAngleCatalogKey(gateKey), ledgerAngleNames(prov.perAngle, anglePool ?? []), { fullLabel: hasFullLabel });
    if (requireProvenance && prov.distinctReviewers < requiredFanoutReviewers(prov, contextUnitBound)) return false;
    if (requireProvenance && fanoutReviewerPairingError(prov.perAngle, resolvedGroups, prov.dispatchUnits, corroboratedUnitBound(prov, contextUnitBound)) !== null) return false;
    const { missingMandatory, foreignAngles } = checkFanoutAngleCoverage(prov.perAngle, { mandatoryAngles, pool: anglePool });
    if (missingMandatory.length > 0) return false;
    if (foreignAngles.length > 0 && rejectForeignAngles) return false;
    return true;
  };
  let firstNonNull = null;
  let satisfying = null;
  for (const root of checkouts) {
    try {
      const parsed = JSON.parse(await readLedger(root, ledgerPath));
      const prov = parsed && typeof parsed === "object" ? parsed.provenance : null;
      if (prov == null) continue; // ledger present but no provenance — keep scanning.
      if (satisfies(prov)) {
        satisfying ??= prov; // satisfying ledger — prefer it over any earlier failing one.
      }
      if (firstNonNull === null) firstNonNull = prov; // remember for diagnostics.
    } catch {
      // Missing/unreadable/malformed/edited ledger in this checkout — try the next.
    }
  }
  return satisfying ?? firstNonNull;
}
/**
 * The judge act list of the pre_approval_gate ledger across the enumerated
 * checkouts, or null when no copy exists. Fails closed: the first existing
 * copy that does not parse to an object with a `findings` array is
 * `unreadable`, even when another copy parses. The first copy with open act
 * items (or with unjudged fan-out findings) wins, so a copy with an empty act
 * list can never shadow one that still has them. `markerExecutionMode` is the
 * posted pre_approval_gate marker's mode; the ledger's own field defaults to
 * inline when unset, so it never grants the no-judge exemption.
 */
async function readActListInAny(checkouts: string[], ledgerPath: string, readLedger: ReadLedger, markerExecutionMode: string | null | undefined, rejectedActFps = new Set<string>()) {
  let exists = false;
  let unreadable: { path: string } | null = null;
  let open: { path: string; items: ReturnType<typeof listOpenActItems> } | null = null;
  let unjudged: { path: string; count: number } | null = null;
  const dropped = new Set<string>();
  for (const root of checkouts) {
    const full = path.resolve(root, ledgerPath);
    let parsed;
    try {
      parsed = JSON.parse(await readLedger(root, ledgerPath));
    } catch (error: any) {
      if (error?.code !== "ENOENT") {
        exists = true;
        // An edited log has its own seal failure.
        if (error?.code !== OUT_OF_BAND_WRITE) unreadable ??= { path: full };
      }
      continue;
    }
    exists = true;
    // A finding that is not a plain object, lacks a non-empty string summary, a
    // canonical severity, or a non-empty angle, or carries a disposition outside the
    // canonical set is malformed, not judged.
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.findings)
      || parsed.findings.some((f: Json) => !f || typeof f !== "object" || Array.isArray(f) || typeof f.summary !== "string" || f.summary.trim().length === 0
        || !VALID_SEVERITIES.has(normalizeSeverity(f.severity)) || typeof f.angle !== "string" || f.angle.trim().length === 0
        || (f.judgeDisposition != null && !JUDGE_DISPOSITIONS.includes(f.judgeDisposition)))) {
      unreadable ??= { path: full };
      continue;
    }
    // Filtered per copy, so a copy that holds only rejected items never shadows one with a still-open item.
    const items = listOpenActItems(parsed.findings).filter((f) => {
      const fingerprint = fingerprintFinding(f);
      if (!rejectedActFps.has(fingerprint)) return true;
      dropped.add(fingerprint);
      return false;
    });
    if (!open && items.length > 0) open = { path: full, items };
    // An inline (light-mode) round carries no judge pass, so only a non-inline marker is checked.
    const unjudgedCount = parsed.findings.filter((f: Json) => !f?.judgeDisposition).length;
    if (!unjudged && markerExecutionMode !== "inline_single_agent" && unjudgedCount > 0) unjudged = { path: full, count: unjudgedCount };
  }
  return exists ? { ledgerPath, unreadable, open, unjudged, dropped: [...dropped] } : null;
}
// The --head-declared-keys value uses the shared strict schema (invalid input is an empty set).
export { parseHeadDeclaredKeys };

/** The declared set applies only to the head it was reported for; a missing or different SHA yields the empty set (fail closed). */
export function bindHeadDeclaredKeys(keys: string[] | null | undefined, keysSha: string | null | undefined, currentHeadSha: string | null | undefined) {
  return keysSha && keysSha === currentHeadSha ? (keys ?? []) : [];
}

// A committed `.devloops` is a small hand-authored config file; 8 MiB is
// already many times larger than any legitimate one, so bounding `git show`
// here only guards against a runaway/corrupt blob, never a real config.
const HEAD_DEVLOOPS_MAX_BUFFER_BYTES = 8 * 1024 * 1024;

/**
 * Read a commit-ish's committed config file `baseName` (default `.devloops`;
 * bare, then `.yaml`/`.yml`/`.json`, matching loadDevLoopConfig's own disk
 * precedence) via `git show`.
 * The ref is any commit-ish: a PR head SHA or `origin/<base>`.
 * Git worktrees of the same repo share one object store, so this succeeds
 * from ANY checkout as long as the head commit was fetched into ANY of
 * them — no need to loop over `resolveLedgerCheckouts` the way ledger BYTE
 * reads do (those are gitignored tmp/ files, not git objects).
 * @returns {{ ok: true, raw: string|null, path: string } | { ok: false }}
 *   `ok: false` means either the COMMIT itself isn't resolvable locally
 *   (never fetched anywhere sharing this .git) OR a `baseName` file that DOES
 *   exist at this ref failed to read for some other reason (oversized blob,
 *   object-store error, or a listed file whose blob is missing) — either way
 *   the caller decides: the checkpoint detector fails with `config_load_failed`
 *   for the base read and, with a base ref name, for the head read (without
 *   one the head read falls back to its policy config), and merge-pr
 *   refuses with `configError`. Never silently take DEFAULTS in place of
 *   an override that actually exists. `raw: null` (`ok: true`) means the
 *   commit resolves and every extension was confirmed genuinely ABSENT at
 *   this ref — the commit holds no such file, a legitimate state and not a
 *   failure.
 */
export function readHeadDevloopsSource(repoRoot: string, headSha: string, baseName = ".devloops") {
  for (const ext of ["", ".yaml", ".yml", ".json"]) {
    const relPath = `${baseName}${ext}`;
    const ref = `${headSha}:${relPath}`;
    try {
      // Existence probe FIRST, separate from the content read below, so a
      // read failure on a path that genuinely exists is never confused with
      // the path simply not existing at this extension/ref.
      execFileSync("git", ["cat-file", "-e", ref], { cwd: repoRoot, env: gitEnvNoDirOverrides(), stdio: ["ignore", "ignore", "ignore"] });
    } catch {
      // Absent at this extension for this ref — try the next. cat-file also
      // fails for a listed file whose blob is unreadable, so a file is
      // absent only when the tree does not list it. A listed file or a failed
      // tree check falls through to the content read, which fails closed.
      try {
        const listed = execFileSync("git", ["ls-tree", "--full-tree", headSha, "--", relPath], {
          cwd: repoRoot, env: gitEnvNoDirOverrides(), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 30_000,
        });
        if (!listed) continue;
      } catch {
        // Fall through to the content read.
      }
    }
    try {
      const raw = execFileSync("git", ["show", ref], {
        cwd: repoRoot, env: gitEnvNoDirOverrides(), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
        maxBuffer: HEAD_DEVLOOPS_MAX_BUFFER_BYTES,
      });
      return { ok: true as const, raw, path: relPath };
    } catch {
      // The path exists at this ref but reading it failed (e.g. it exceeds
      // maxBuffer, or another object-store error) — this is NOT absence, so
      // it must fail CLOSED (never fall through to a later extension, and
      // never reach the raw:null/head-defaults branch below), so the caller
      // cannot silently loosen enforcement to head defaults.
      return { ok: false as const };
    }
  }
  return commitResolves(repoRoot, headSha) ? { ok: true as const, raw: null, path: baseName } : { ok: false as const };
}

function commitResolves(repoRoot: string, sha: string) {
  try {
    execFileSync("git", ["cat-file", "-e", `${sha}^{commit}`], {
      cwd: repoRoot, env: gitEnvNoDirOverrides(), stdio: ["ignore", "ignore", "ignore"], timeout: 30_000,
    });
    return true;
  } catch {
    return false;
  }
}

/** The fields of one angle that decide review strength, read with the resolvers the dispatch side calls. */
function angleStrength(config: Config, gateKey: string, name: string) {
  const { persona, prompt } = resolveReviewerRole(config, name);
  const entries = [findAngleEntry(config, name), findAngleEntry(config, name, gateKey)];
  return {
    persona,
    prompt,
    scope: resolveGateAngleScope(config, gateKey, name),
    model: entries.map((entry) => entry?.model ?? null),
    tier: entries.map((entry) => entry?.tier ?? null),
  };
}

// With a base ref name an unreadable head angle layer fails closed: the policy-config fallback would compare the base with itself.
function headConfigUnreadable(message: string) {
  // Casts: configLoadFailure reads only the message of an error, and one error always yields a failure.
  return new ConfigLoadFailedError(configLoadFailure({ errors: [{ message } as ConfigLoadError] })!);
}

/**
 * Resolve the config that governs the angle-pool / fanout-groups layer and the
 * head's own mandatory angles: the PR HEAD commit's committed `.devloops`, not the
 * invoking checkout's. A fan-out that ran conformantly under
 * its own (possibly renamed/regrouped) config must validate from ANY
 * checkout, including a pre-merge main that predates the change — the ledger
 * BYTES already read from any checkout (readLedgerProvenanceInAny), but the
 * angle-contract config they're checked against was still the invoking
 * checkout's, producing false out-of-pool violations for renamed or regrouped
 * angles. A missing base mandatory angle is a real violation: the floor from
 * the policy config (loadPolicyConfig) keeps it required. The base unit-count
 * floor can still refuse a rename or a regroup.
 *
 * extensionDefaults come from the running toolchain and `.pi/dev-loop/defaults`
 * from `repoRoot` on disk — only the `.devloops` primary-override layer is
 * re-sourced from the head commit. An invalid head `.devloops` throws
 * config_load_failed. With `baseRefName`, an empty head SHA, an unresolvable head
 * commit, an unreadable head `.devloops` and an invalid disk
 * `.pi/dev-loop/defaults` throw it too. Without `baseRefName`, the first three
 * fall back to `policyConfig`.
 */
async function resolveAngleLayerConfig({ policyConfig, repoRoot, pr, headSha, headDeclaredKeys = [], baseRefName = null }: { policyConfig: Config; repoRoot: string; pr: number; headSha: string; headDeclaredKeys?: string[]; baseRefName?: string | null }): Promise<Config> {
  const hasHead = typeof headSha === "string" && headSha.trim().length > 0;
  const source = hasHead ? readHeadDevloopsSource(repoRoot, headSha) : null;
  if (!source?.ok) {
    if (!baseRefName) return policyConfig;
    throw headConfigUnreadable(hasHead && commitResolves(repoRoot, headSha)
      ? `.devloops at PR head ${headSha} could not be read; fix the head .devloops, push, then rerun the gate round`
      : `PR head commit "${headSha ?? ""}" cannot be resolved; fetch the PR head with \`git fetch origin pull/${pr}/head\`, then call merge-pr again`);
  }
  let loaded = await loadDevLoopConfig({
    repoRoot,
    devloopsOverride: { raw: source.raw, path: source.path },
  });
  // With a base ref name a disk defaults error fails closed here: the policy load
  // does not read that file, and a dropped layer can lose a mandatory angle.
  const diskFailure = baseRefName ? configLoadFailure({ ...loaded, errors: (loaded.errors ?? []).filter((e) => e.layer === "defaults") }) : null;
  if (diskFailure) {
    throw new ConfigLoadFailedError({
      ...diskFailure,
      errors: [`${diskFailure.errors.join("; ")}; fix .pi/dev-loop/defaults in the invoking checkout, then call merge-pr again`],
    });
  }
  // A HEAD-ATTRIBUTABLE error (the head override itself, or the final merged
  // validation it can break) fails closed with config_load_failed; never fall
  // back to the policy config. Errors in the other layers are not the head's
  // concern.
  const headAttributable = (error: ConfigLoadError) => error.layer === "devloops" || error.layer === "merged";
  const headErrors = (loaded.errors ?? []).filter(headAttributable);
  // A PR that adds a config key only its own (newer) schema knows is rejected by
  // this trusted default-branch schema. When every head error is an
  // unknown-keys-only error and every such key is declared by the head's own
  // schema (headDeclaredKeys, reported by an untrusted credential-less job and
  // treated as data), reload once with those keys stripped. Stripping is safe:
  // the trusted base ignores keys it does not know, so a stripped key cannot
  // change base behavior. The declared set only widens what is tolerated, never
  // what is trusted; a key declared by neither schema still fails below.
  if (headErrors.length > 0 && headErrors.every((e) => e.unknownKeysOnly && e.unknownKeys?.every((k) => headDeclaredKeys.includes(k)))) {
    loaded = await loadDevLoopConfig({
      repoRoot,
      // Cast: a devloops error exists only for a source with content, so raw is not null.
      devloopsOverride: { raw: stripConfigKeyPaths(source.raw!, source.path, headErrors.flatMap((e) => e.unknownKeys!)), path: source.path },
    });
    assertConfigLoaded({ ...loaded, errors: (loaded.errors ?? []).filter(headAttributable) });
    return loaded.config;
  }
  assertConfigLoaded({ ...loaded, errors: headErrors });
  return loaded.config;
}

// With a base ref name the policy config comes from origin/<base>, so a PR head cannot relax its own merge. Never falls back to disk.
async function loadPolicyConfig(repoRoot: string, baseRefName: string | null | undefined): Promise<Config> {
  if (!baseRefName) return (await loadDevLoopConfigStrict({ repoRoot })).config;
  const ref = `origin/${baseRefName}`;
  const source = readHeadDevloopsSource(repoRoot, ref);
  const defaults = readHeadDevloopsSource(repoRoot, ref, ".pi/dev-loop/defaults");
  const loaded: { config?: Config; errors: ConfigLoadError[]; checkoutVersion?: string | null } = source.ok && defaults.ok
    ? await loadDevLoopConfig({ repoRoot, devloopsOverride: { raw: source.raw, path: source.path }, defaultsOverride: { raw: defaults.raw, path: defaults.path } })
    // Cast: this fallback error has no file path, and no reader of it takes one.
    : { errors: [{ message: `${source.ok ? ".pi/dev-loop/defaults" : ".devloops"} could not be read`, layer: source.ok ? "defaults" : "devloops" } as ConfigLoadError] };
  // The base recovery cannot clear an error of the toolchain's extension defaults, so that keeps its own message.
  // Cast: a load with no error comes from loadDevLoopConfig, which sets config.
  if (!(loaded.errors ?? []).some((e: ConfigLoadError) => e.layer !== "extensionDefaults")) return assertConfigLoaded(loaded).config!;
  // Cast: the line above returns when the load has no error, so a failure exists here.
  const failure = configLoadFailure(loaded)!;
  throw new ConfigLoadFailedError({
    ...failure,
    errors: [`base config at ${ref}: ${failure.errors.join("; ")}; run \`git fetch origin ${baseRefName}\` or fix the base .devloops or .pi/dev-loop/defaults, then call merge-pr again`],
  });
}

/**
 * Build the fan-out evidence enforcement descriptor.
 *
 * Mandatory angles per gate are the union of the floor in `config` (from
 * `origin/<base>` when the caller has a base ref name) and the PR head's own.
 *
 * Enforcement is ON by default (opt-out via gates.requireFanoutEvidence: false).
 * Returns { required: false } when disabled. Both callers strict-load the
 * config and fail closed on a load error before reaching here; the
 * `config == null` branch is only a defensive guard. When enabled, returns
 * { required: true, requireProvenance, lightMode, hasFullLabel, gates } where
 * each per-required-gate entry records executionMode, inlineReason,
 * scopeUnderThreshold, and whether the deterministic findings-log ledger exists
 * for the reviewed head SHA, so the pre-merge check can fail closed on inline
 * verdicts or missing ledgers.
 *
 * Light mode: when gates.lightMode is configured, `hasFullLabel`
 * (gate:full PR label) and `baseRef` feed a fail-closed merge-base scope
 * re-derivation for inline verdicts. A gate's scopeUnderThreshold is true only
 * when light mode is on, the PR has no gate:full label, a base ref is known,
 * and the reviewed head's merge-base diff is genuinely under threshold — which
 * lets the pre-merge check accept an inline single-agent verdict for a
 * small-scope PR instead of always rejecting inline evidence.
 *
 * Light track (GATE-EXEC-PROPORTIONALITY): `readLightTrack`, when given, returns
 * `{ granted, source, recovery }` for the PR. It is called at most once, and only
 * for an inline verdict whose merge-base diff is `over_threshold` and whose lifted
 * predicate (the grant assumed) returns inline. A grant lifts
 * that one check and every floor is recomputed; each gate then records
 * `lightTrack` so a refusal can name the recovery.
 */
export async function buildFanoutEnforcement({ repo, pr, currentHeadSha, draftGateMarker, preApprovalGateMarker, config, cwd, hasFullLabel = false, baseRef = null, headDeclaredKeys = [], readLightTrack = null, rejectedActFps, baseRefName = null }: {
  repo: string; pr: number; currentHeadSha: string; draftGateMarker: Json; preApprovalGateMarker: Json; config: Config; cwd: string;
  hasFullLabel?: boolean; baseRef?: string | null; headDeclaredKeys?: string[]; readLightTrack?: (() => Promise<LightTrack>) | null;
  rejectedActFps?: Set<string>; baseRefName?: string | null;
}): Promise<FanoutEnforcement> {
  // Defensive only: callers strict-load and fail closed before this point, so a
  // null/undefined config never arrives here in practice.
  const checkouts = resolveLedgerCheckouts(cwd);
  // The main checkout's log is read through its seal (ADR 0204). A linked-worktree
  // copy is read plain: the writer and the quarantine refuse that root, so a
  // refusal there would have no exit.
  const mainRoot = resolveMainWorktreeRoot(cwd);
  const edited = new Map(); // log path -> gate
  const ledgerReader = (gate: string) => async (root: string, ledgerPath: string) => {
    const full = path.resolve(root, ledgerPath);
    if (root !== mainRoot) return readFile(full, "utf8");
    try {
      return await readSealed(full);
    } catch (error: any) {
      if (error?.code === OUT_OF_BAND_WRITE) edited.set(full, gate);
      throw error;
    }
  };
  // The act list is read independently of requireFanoutEvidence; `actList` is
  // only added when the current-head pre_approval_gate ledger exists.
  const paHead = preApprovalGateMarker?.headSha ?? currentHeadSha;
  // A carried marker (carriedFrom === its origin head) reads the act list at the origin head, so a carry never loosens the ADR 0089 check.
  const actList = preApprovalGateMarker?.visible && (paHead === currentHeadSha || preApprovalGateMarker.carriedFrom === paHead)
    ? await readActListInAny(checkouts, buildLogPath({ repo, pr, gate: "pre_approval_gate", headSha: paHead, tmpRoot: "tmp" }), ledgerReader("pre_approval_gate"), preApprovalGateMarker.executionMode, rejectedActFps)
    : null;
  // Called after every read, so `edited` is complete. The head comes from the log's file name: a carried log sits at an earlier head.
  const withLedgerFacts = (enforcement: FanoutEnforcement): FanoutEnforcement => {
    const editedLogs = [...edited].map(([file, gate]) =>
      `${gate}: ${OUT_OF_BAND_WRITE}: ${file} was edited after its writer sealed it. Recovery: run \`dev-loops-run --repo-root ${shellQuote(mainRoot)} scripts/github/quarantine-gate-findings-log.mjs --repo ${repo} --pr ${pr} --gate ${gate} --prev-head ${path.basename(file, ".json").slice(gate.length + 1)}\`, then rerun the \`gate write-findings-log\` command of that round in the lane worktree (when its files are gone, run the gate round again; for a draft_gate round on a ready PR, run \`pr convert-to-draft\` first), then rerun the merge check`);
    return { ...enforcement, ...(actList ? { actList } : {}), ...(editedLogs.length > 0 ? { editedLogs } : {}) };
  };
  if (config == null || !resolveRequireFanoutEvidence(config)) {
    // Disabled/unavailable return keeps its shape (no requireProvenance key):
    // buildPreMergeGateCheck only reads `gates` inside the `required` block.
    return withLedgerFacts({ required: false, gates: [] });
  }
  // Provenance enforcement is opt-in and layered ON TOP of fan-out evidence: it
  // only takes effect while evidence enforcement (above) is active.
  const requireProvenance = resolveRequireFanoutProvenance(config);
  // Angle-coverage enforcement (mandatory angles + pool membership) is layered
  // independently of requireProvenance: it re-validates whatever provenance a
  // fanout_fanin ledger actually recorded, regardless of that opt-in flag.
  const rejectForeignAngles = resolveRejectForeignAngles(config);
  // Light-mode facts: the threshold that a re-derived merge-base scope
  // must fall under for an inline verdict to be accepted. null when lightMode is
  // disabled → no inline verdict can ever be accepted (scopeUnderThreshold stays
  // false), preserving today's rejection.
  const lightThreshold = resolveLightMode(config);
  const lightMode = lightThreshold != null;
  // checkouts[0] is always resolveRepoRoot(cwd) (resolveLedgerCheckouts adds it
  // first, unconditionally, and never throws — it falls back to cwd on git
  // failure) — reuse it instead of a second `git rev-parse --show-toplevel`.
  const repoRoot = checkouts[0];
  // Angle-pool / fanout-groups layer authority: the PR
  // HEAD's committed config, not this invoking checkout's — see
  // resolveAngleLayerConfig. ONE resolution, reused for every resolver below
  // (resolveGateConfig, resolveGateAngleContract, resolveFanoutGroups,
  // including the per-candidate resolution inside readLedgerProvenanceInAny)
  // so they can never drift apart on which config governs the angle layer.
  const angleConfig = await resolveAngleLayerConfig({ policyConfig: config, repoRoot, pr, headSha: currentHeadSha, headDeclaredKeys, baseRefName });
  // Gate ACTIVATION (`.required`) stays sourced from the policy `config`,
  // never the head-sourced angleConfig: a PR that sets its own
  // `gates.preApproval.required: false` must not be able to remove a gate
  // from fanoutEnforcement.gates (and thereby skip its ledger/provenance/
  // angle checks). Only the angle-CONTRACT resolvers below (resolveGateAngleContract,
  // resolveFanoutGroups) use angleConfig — activation and angle-contract are
  // deliberately split across two different config sources.
  // Policy config, never the PR head's: a PR must not opt itself into the lowered reviewer floor.
  const sizeTiersConfigured = Array.isArray(config?.gates?.fanout?.sizeTiers) && config.gates.fanout.sizeTiers.length > 0;
  const draftGateConfig = resolveGateConfig(config, "draft");
  const preApprovalGateConfig = resolveGateConfig(config, "preApproval");
  // Shared angle-contract resolver (exclude-filtered mandatory angles +
  // additive-aware pool). The pool matches the write paths; `mandatoryAngles`
  // also includes the base floor, which they do not enforce. The field names here (`mandatoryAngles`/`anglePool`) are exactly what
  // buildPreMergeGateCheck reads off each gate entry.
  const buildAngleFields = (gateKey: "draft" | "preApproval") => {
    const { mandatoryAngles, pool } = resolveGateAngleContract(angleConfig, gateKey);
    const { mandatoryAngles: floor, pool: basePool } = resolveGateAngleContract(config, gateKey);
    const differing = (a: Json, b: Json) => Object.keys(a).filter((field) => JSON.stringify(a[field]) !== JSON.stringify(b[field]));
    const matchName = (name: string) => baseAngleName(name).toLowerCase();
    // Without a base ref name there is no base config to compare with.
    const weakenedMandatory = !baseRefName ? [] : floor.flatMap((angle) => {
      const base = angleStrength(config, gateKey, angle);
      // Coverage accepts variant names (case, -delta-at-) and findAngleEntry resolves a name from any gate key, so compare each variant
      // from the head pool and every gate section, unless the base pools or defines that name with the same values.
      const headNames = ["draft", "preApproval", "spike"].flatMap((key) => {
        const { angles, excludeAngles } = resolveGateConfig(angleConfig, key);
        return [...(angles ?? []), ...excludeAngles];
      });
      const variants = [...new Set([...(pool ?? []), ...headNames])].filter((v) => v !== angle && matchName(v) === matchName(angle)
        && !((basePool?.includes(v) || findAngleEntry(config, v)) && differing(angleStrength(config, gateKey, v), angleStrength(angleConfig, gateKey, v)).length === 0));
      const fields = [...new Set([angle, ...variants].flatMap((name) => differing(base, angleStrength(angleConfig, gateKey, name))))];
      const differingVariants = variants.filter((name) => differing(base, angleStrength(angleConfig, gateKey, name)).length > 0);
      return fields.length > 0 ? [{ angle, fields, variants: differingVariants }] : [];
    });
    return { mandatoryAngles: [...new Set([...floor, ...mandatoryAngles])], anglePool: pool, weakenedMandatory };
  };
  const GATE_ANGLE_CONFIG: Record<string, ReturnType<typeof buildAngleFields>> = {
    draft_gate: buildAngleFields("draft"),
    pre_approval_gate: buildAngleFields("preApproval"),
  };
  const gateSpecs = [
    { name: "draft_gate", marker: draftGateMarker, required: draftGateConfig.required },
    { name: "pre_approval_gate", marker: preApprovalGateMarker, required: preApprovalGateConfig.required },
  ].filter((spec) => spec.required && spec.marker.visible);
  const gates: GateEntry[] = [];
  let lightTrackRead: Promise<LightTrack> | null = null;
  for (const spec of gateSpecs) {
    // A converged draft_gate marker maps to the fixed head; its ledger is the reviewed head's (body-only converged post).
    const headSha = spec.marker.convergedFromHeadSha ?? spec.marker.headSha ?? currentHeadSha;
    // The light-mode scope re-derivation runs against the marker's own head (the fixer commit for a converged marker), never the ledger head A.
    const scopeHeadSha = spec.marker.headSha ?? currentHeadSha;
    // Relative on purpose: writeGateFindingsLog anchors the ledger at the MAIN
    // worktree tmp, and the ledgerExistsInAny / readLedgerProvenanceInAny
    // scans below resolve this relative path against EVERY enumerated checkout
    // (resolveLedgerCheckouts, which always includes the main worktree). So the
    // merge — running from the main checkout — finds the centralized ledger via
    // the main-worktree entry, while the multi-checkout scan still defends
    // against a forged per-worktree shadow ledger. Anchoring this read at the
    // main worktree directly would collapse that shadow-defense scan.
    const ledgerPath = spec.marker.ledgerPath ?? buildLogPath({ repo, pr, gate: spec.name, headSha, tmpRoot: "tmp" });
    // Re-derive scope FAIL-CLOSED for inline verdicts only (the fan-out default
    // path pays no git I/O). scopeUnderThreshold is true ONLY when lightMode is
    // on, the PR has no gate:full label, a base ref is known, and the merge-base
    // diff for the reviewed head is genuinely under threshold AND clears BOTH
    // GATE-EXEC-PROPORTIONALITY floors below. Any git/scope/floor failure leaves
    // it false, so the inline verdict is rejected exactly as today. The
    // recorded `inlineReason` marker is audit-only here — every floor is
    // RECOMPUTED from the actual merge-base diff, never trusted from the
    // marker, mirroring requireFanoutProvenance's re-verify-from-evidence
    // pattern: a recorded light-mode decision whose diff was not eligible
    // fails closed regardless of what it claims.
    let scopeUnderThreshold = false;
    let lightTrack: LightTrack | null = null;
    let scopeCause: string | null | undefined = null;
    if (lightMode && !hasFullLabel && baseRef && spec.marker.executionMode === "inline_single_agent") {
      // The ONE shared resolver (resolveGateDispatchMode) decides the weighted
      // LOC + non-doc file cap, risk-path and T1 floors from the merge-base
      // diff, so the merge check cannot drift from the draft/pre_approval gates.
      const changedFilesResult = detectMergeBaseChangedFiles({ base: baseRef, head: scopeHeadSha, cwd: repoRoot });
      const sizeBase = baseRefName ? `origin/${baseRefName}` : baseRef;
      let sizeOutcome: Json = null;
      if (changedFilesResult.ok === true) {
        try {
          sizeOutcome = await evaluatePrSizeBudget({ base: sizeBase, head: scopeHeadSha, repoRoot });
        } catch {
          sizeOutcome = null; // fails CLOSED on a size-budget computation error
        }
      }
      // The refusal names these two causes only; every other outcome keeps its text.
      const branch = baseRefName ?? (sizeBase.startsWith("origin/") ? sizeBase.slice("origin/".length) : null);
      const unresolved = sizeOutcome === null && branch ? [sizeBase, baseRef].find((ref) => !commitResolves(repoRoot, ref)) : undefined;
      if (unresolved) scopeCause = `the base ref ${unresolved} does not resolve; run \`git fetch origin ${shellQuote(branch)}\``;
      else if (sizeOutcome?.configErrorCount > 0) scopeCause = sizeOutcome.reasons[0];
      const dispatchFacts = {
        changedFiles: changedFilesResult.ok === true ? changedFilesResult.files : undefined,
        sizeOutcome,
        hasFullLabel,
        versionOnlyManifests: detectVersionOnlyManifests({ base: baseRef, head: scopeHeadSha, cwd: repoRoot }),
      };
      const dispatchGate = spec.name === "draft_gate" ? "draft" : "preApproval";
      let dispatch = resolveGateDispatchMode(config, dispatchGate, dispatchFacts);
      // Lazy grant read (GATE-EXEC-PROPORTIONALITY): only an over-threshold verdict whose lifted predicate (the grant assumed) returns inline reads it,
      // once per call; otherwise the over_threshold decision stands and nothing is read. Every floor is measured again with the grant.
      if (dispatch.reason === "over_threshold" && typeof readLightTrack === "function"
        && resolveGateDispatchMode(config, dispatchGate, { ...dispatchFacts, hasLightTrack: true }).mode === "inline") {
        lightTrackRead ??= readLightTrack();
        lightTrack = await lightTrackRead;
        if (lightTrack.granted) dispatch = resolveGateDispatchMode(config, dispatchGate, { ...dispatchFacts, hasLightTrack: true, lightTrackSource: lightTrack.source });
      }
      scopeUnderThreshold = dispatch.mode === "inline";
    }
    // Read ledger provenance for ANY fanout_fanin gate (not just when
    // requireProvenance is on): angle-coverage enforcement re-validates
    // whatever provenance is recorded independently of that opt-in flag.
    // The selection criteria mirror the full active enforcement so a stale
    // checkout's contract-failing ledger cannot shadow a passing one.
    const readProvenance = requireProvenance || spec.marker.executionMode === "fanout_fanin";
    const angleFields = GATE_ANGLE_CONFIG[spec.name];
    // The tier exception to the reviewer floor and the above-5 bound count only in a repo that configures gates.fanout.sizeTiers; a stray artifact never relaxes the floor elsewhere.
    const contextUnitBound = readProvenance && sizeTiersConfigured
      ? await readContextUnitBoundInAny(checkouts, buildGateContextPath({ repo, pr, gate: spec.name, headSha, tmpRoot: "tmp" }))
      : DEFAULT_CONTEXT_UNIT;
    const provenance = readProvenance
      ? await readLedgerProvenanceInAny(checkouts, ledgerPath, ledgerReader(spec.name), {
        requireProvenance, rejectForeignAngles, ...angleFields, config: angleConfig, gateKey: spec.name, hasFullLabel, contextUnitBound,
      })
      : null;
    const unitAngles = ledgerAngleNames(provenance?.perAngle, angleFields.anglePool ?? []);
    const resolveUnits = (source: Config) => resolveFanoutGroups(source, resolveGateAngleCatalogKey(spec.name), unitAngles, { fullLabel: hasFullLabel });
    gates.push({
      name: spec.name,
      executionMode: spec.marker.executionMode ?? null,
      inlineReason: spec.marker.inlineReason ?? null,
      scopeUnderThreshold,
      ...(lightTrack ? { lightTrack } : {}),
      ...(scopeCause ? { scopeCause } : {}),
      ledgerPath,
      ledgerExists: await ledgerExistsInAny(checkouts, ledgerPath),
      ...(edited.has(path.resolve(mainRoot, ledgerPath)) ? { logEdited: true } : {}),
      provenance,
      contextUnitBound,
      // The dispatch units THIS ledger's own angles (fresh and carried) resolve to
      // (grouped or singleton, mode/gate:full-aware) — buildPreMergeGateCheck
      // re-validates the cardinality floor and the pairing exception against
      // this, so both agree with what readLedgerProvenanceInAny already used
      // to pick this ledger.
      resolvedGroups: resolveUnits(angleConfig),
      // With a base ref name the policy config's gates.fanout keys come from origin/<base>.
      ...(baseRefName ? { baseResolvedGroups: resolveUnits(config), basePerAngle: config.gates?.fanout?.mode === "per-angle" } : {}),
      ...angleFields,
    });
  }
  return withLedgerFacts({ required: true, requireProvenance, rejectForeignAngles, lightMode, hasFullLabel, gates });
}
// Internal gatherer — carries the raw reviews/comments facts (comments carry
// FULL PR comment bodies) that buildPreMergeGateCheck needs. NOT exported:
// the only caller allowed to see those raw fields is this module's own
// main() below, which builds preMergeGateCheck from them and then discards
// them before emitting output. The exported detectCheckpointEvidence
// wrapper below strips them so no OTHER caller (e.g.
// detect-pr-gate-coordination-state.mjs, which durably stores the whole
// returned object) can re-expose them.
// Fan-out keeps the origin-head marker for a carried gate so the ledger path stays at the origin head.
// A converged carry takes the non-carried converged shape: headSha F (the scope head), convergedFromHeadSha A (the ledger head).
export const carriedFanoutMarker = (candidate: Json, carried: Json) => (carried.convergedFromHeadSha
  ? { ...candidate, headSha: carried.carriedFrom, convergedFromHeadSha: candidate.headSha, carriedFrom: carried.carriedFrom }
  : { ...candidate, carriedFrom: carried.carriedFrom });
async function gatherCheckpointEvidenceRaw(options: GatherOptions, { env = process.env, ghCommand = "gh", runChild = defaultRunChild, cwd = process.cwd(), recordCarry = false, prViewMemo, requireViewer = false, readOnly = false }: GatherContext = {}) {
  const runnerOwnership = await ensureAsyncRunnerOwnership({
    repo: options.repo,
    pr: options.pr,
    env,
    cwd,
    claimIfMissing: false,
    requireExisting: false,
    readOnly: options.readOnly === true,
  });
  if (!runnerOwnership.ok) {
    const error: Error & { runnerOwnership?: unknown } = new Error(runnerOwnership.message);
    error.runnerOwnership = runnerOwnership;
    throw error;
  }
  const staleRunnerDetection = await detectStaleRunner({
    repo: options.repo,
    pr: options.pr,
    cwd,
  });
  // A read-only caller (the loop board) reports the unit; it proceeds with no merge or write.
  if (!staleRunnerDetection.ok && !readOnly) {
    const error: Error & { staleRunner?: unknown } = new Error(staleRunnerDetection.message);
    error.staleRunner = staleRunnerDetection;
    throw error;
  }
  const prPayload = await runGhJson(
    ["pr", "view", String(options.pr), "--repo", options.repo, "--json", "headRefOid"],
    { env, ghCommand, runChild, restFallback: () => restFetchPrView(options.repo, options.pr, env) },
  );
  const commentsPayload = normalizeIssueCommentsPayload(await runGhJson(
    ["api", "--paginate", "--slurp", `repos/${options.repo}/issues/${options.pr}/comments?per_page=100`],
    { env, ghCommand, runChild, restFallback: () => restGetPaginatedJson(`repos/${options.repo}/issues/${options.pr}/comments?per_page=100`, env) },
  ));
  const currentHeadSha = typeof prPayload?.headRefOid === "string" && prPayload.headRefOid.trim().length > 0
    ? prPayload.headRefOid.trim()
    : null;
  if (!currentHeadSha) {
    throw new Error("Invalid gh pr view payload: missing headRefOid");
  }
  // The PR review stream is the PRIMARY verdict surface: the poster renders the
  // round's single visible surface as a review. The issue-comment scan above is
  // the back-compat read that still sees legacy verdicts and the zero-dep
  // fallback poster's output. Both feed the same summarizers, so a verdict is
  // counted once wherever it lives.
  let rawReviews: Json[] = [];
  // Flat { login, state, commit_id, type } facts for the size-budget merge
  // gate below — the SAME shape merge-pr.mjs's own evaluateMergePreconditions
  // call feeds countUnresolvedHumanChangesRequested/verifyFreshHumanApproval,
  // kept separate from prReviews above (which is
  // normalized for the gate-review-comment marker summarizers instead). Only
  // SUBMITTED_REVIEW_STATES survive — a PENDING (unsubmitted draft) review
  // must never shadow an already-submitted APPROVED review from the same
  // login in the "last entry per login wins" resolvers below.
  // Distinct from "reviews fetched, zero reviews": a genuine read failure
  // must never be consumed by the size-budget merge gate as "zero blocking
  // reviews" (see buildPreMergeGateCheck below). Every other evidence
  // consumer (draftGate/preApprovalGate comment summarizers) still treats a
  // fetch failure as non-fatal, unchanged.
  let reviewsReadFailed = false;
  try {
    const reviewsRaw = await runGhJson(
      prReviewsApiArgs(options.repo, options.pr),
      { env, ghCommand, runChild, restFallback: () => restGetPaginatedJson(prReviewsApiPath(options.repo, options.pr), env) },
    );
    rawReviews = flattenPaginatedSlurp(reviewsRaw);
  } catch {
    // Graceful fallback for the comment/verdict summarizers below: PR reviews
    // fetch failure is non-fatal there, and they continue with issue comments
    // only. The size-budget merge-authorization consumption is different —
    // see reviewsReadFailed above.
    reviewsReadFailed = true;
  }
  // Machine-artifact bodies are filtered inside the two summarizers below, not
  // here — see the import comment above.
  // Trust boundary (ADR 0238/0248): a gate-formatted comment or review from a
  // stranger must not reach the coordinator as evidence text. Trusted means a
  // maintainer-association author, Copilot, or the authenticated viewer (the
  // gate poster's own identity, which may be a bot). The viewer lookup runs
  // only when an untrusted candidate exists; a failed lookup trusts by
  // association only, unless the caller sets requireViewer.
  const isTrustedEvidence = await resolveTrustedEvidencePredicate([...commentsPayload, ...rawReviews], { env, ghCommand, runChild, requireViewer });
  // Size-budget facts: every review/comment still counts toward blocking
  // (CHANGES_REQUESTED fails closed), but only association-trusted entries can
  // supply the human approval (`trusted`, read by anyFreshHumanApproval).
  const trustedByAssociation = (c: Json) => isTrustedAssociation(c?.author_association);
  const reviewFacts = rawReviews.flatMap((r) => projectSubmittedReviewFacts([r]).map((f) => ({ ...f, trusted: trustedByAssociation(r) })));
  const commentFacts = commentsPayload.map((c) => ({
    login: c?.user?.login ?? null, body: c?.body ?? "", type: c?.user?.type ?? null, trusted: trustedByAssociation(c),
  }));
  const prReviews = normalizePrReviewsPayload(rawReviews.filter(isTrustedEvidence));
  const allComments = [...commentsPayload.filter(isTrustedEvidence), ...prReviews];
  const commentSummary = summarizeGateReviewComments(allComments);
  const markerSummary = summarizeGateReviewCommentMarkers(allComments, { headSha: currentHeadSha });
  // The head-filtered summary hides markers at other heads, so the carry candidate is the latest
  // marker per gate from an unfiltered summary. Only an actual carry replaces the output marker.
  const anyHeadSummary = summarizeGateReviewCommentMarkers(allComments);
  // The carry seam (baseRefName fetch with REST fallback, posted carried-heads record) runs only for a
  // clean contract-complete cross-head candidate, so non-carry flows make no extra gh call. Only the
  // coordination path passes recordCarry; a fetch or record failure means no carry (fail closed).
  const carryComments = commentsPayload.filter(isTrustedEvidence);
  const resolveGateMarker = async (gate: "draft_gate" | "pre_approval_gate") => {
    const filtered = normalizeGateMarkerSummary(markerSummary[gate]);
    if (filtered.visible) return { marker: filtered, fanoutMarker: filtered };
    const candidate = normalizeGateMarkerSummary(anyHeadSummary[gate]);
    const carried = await carryFromPostedVerdict(candidate, {
      gate, repo: options.repo, pr: options.pr, currentHeadSha, repoRoot: resolveRepoRoot(cwd), env,
      runJson: (args) => runGhJson(args, { env, ghCommand, runChild }), comments: carryComments, record: recordCarry,
    });
    return carried.carriedFrom ? { marker: carried, fanoutMarker: carriedFanoutMarker(candidate, carried) } : { marker: filtered, fanoutMarker: filtered };
  };
  const { marker: draftGateMarker, fanoutMarker: rawDraftGateMarker } = await resolveGateMarker("draft_gate");
  const { marker: preApprovalGateMarker, fanoutMarker: rawPreApprovalGateMarker } = await resolveGateMarker("pre_approval_gate");
  // A config load error throws config_load_failed: fan-out evidence
  // enforcement is never disabled by an unreadable config.
  const config = await loadPolicyConfig(resolveRepoRoot(cwd), options.baseRefName);
  // Light-mode pre-merge facts: the base commit for the merge-base scope
  // re-derivation and whether the PR forces full fan-out via the gate:full label.
  // Fetched LAZILY — only when fan-out enforcement is active AND lightMode is on
  // AND a gate actually recorded an inline verdict — so the common fan-out path
  // (and every existing caller/test) makes NO extra gh call and stays unchanged.
  let baseRef: string | null = null;
  let hasFullLabel = false;
  const anyInlineVerdict = [draftGateMarker, preApprovalGateMarker].some(
    (marker) => marker.visible && marker.executionMode === "inline_single_agent",
  );
  if (config != null && resolveRequireFanoutEvidence(config) && resolveLightMode(config) != null && anyInlineVerdict) {
    try {
      const lightFacts = await readPrViewOnce({ repo: options.repo, pr: options.pr, fields: "baseRefOid,labels" }, prViewMemo, () => runGhJson(
        ["pr", "view", String(options.pr), "--repo", options.repo, "--json", "baseRefOid,labels"],
        { env, ghCommand, runChild, restFallback: () => restFetchPrView(options.repo, options.pr, env) },
      ));
      baseRef = typeof lightFacts?.baseRefOid === "string" && lightFacts.baseRefOid.trim().length > 0
        ? lightFacts.baseRefOid.trim()
        : null;
      hasFullLabel = Array.isArray(lightFacts?.labels)
        && lightFacts.labels.some((label: Json) => (typeof label === "string" ? label : label?.name) === GATE_FULL_LABEL);
    } catch {
      // Fail CLOSED: without the label/base facts we cannot safely accept an
      // inline verdict, so leave baseRef null (scope underivable → rejected).
    }
  }
  const fanoutEnforcement = await buildFanoutEnforcement({
    repo: options.repo,
    pr: options.pr,
    currentHeadSha,
    draftGateMarker: rawDraftGateMarker,
    preApprovalGateMarker: rawPreApprovalGateMarker,
    config,
    cwd,
    rejectedActFps: options.rejectedActFps,
    hasFullLabel,
    baseRef,
    baseRefName: options.baseRefName,
    headDeclaredKeys: bindHeadDeclaredKeys(options.headDeclaredKeys, options.headDeclaredKeysSha, currentHeadSha),
    readLightTrack: () => readLightTrack({ repo: options.repo, pr: options.pr, boundary: "merge", env, ghCommand, runChild, prComments: commentsPayload }),
  });
  return {
    ok: true,
    repo: options.repo,
    pr: options.pr,
    currentHeadSha,
    draftGate: normalizeGateSummary(commentSummary.draft_gate),
    preApprovalGate: normalizeGateSummary(commentSummary.pre_approval_gate),
    draftGateMarker,
    preApprovalGateMarker,
    draftGateSatisfied: commentSummary.draft_gate?.verdict === "clean" && typeof commentSummary.draft_gate?.headSha === "string",
    // Additive: reviews/comments in the flat shape the size-budget merge gate
    // needs (buildPreMergeGateCheck below). Never consumed by the gate-review-
    // comment marker summarizers above — those use prReviews/allComments. Kept
    // on THIS internal object only — the exported detectCheckpointEvidence
    // wrapper strips them before returning (see the comment on
    // gatherCheckpointEvidenceRaw above).
    reviews: reviewFacts,
    comments: commentFacts,
    // A small flag (not raw data) — safe to keep on every projection,
    // including the exported wrapper's public result, so
    // buildPreMergeGateCheck's fail-closed handling is reachable without
    // threading the raw reviews array through it.
    reviewsReadFailed,
    fanoutEnforcement,
    ...(runnerOwnership.status !== "skipped_no_async_run_id" ? { runnerOwnership } : {}),
    staleRunner: {
      status: staleRunnerDetection.status,
      activeRun: staleRunnerDetection.activeRun,
      exitSignals: staleRunnerDetection.exitSignal?.signals ?? [],
      staleRunner: staleRunnerDetection.staleRunner,
      maxAgeMs: staleRunnerDetection.maxAgeMs,
      filePath: staleRunnerDetection.filePath,
    },
  };
}
/**
 * Public entry point. Same facts as {@link gatherCheckpointEvidenceRaw} minus
 * the raw `reviews`/`comments` arrays (comments carry full PR comment
 * bodies) — those are size-budget-gate input facts consumed only inside this
 * module's own main() via buildPreMergeGateCheck, and must never be a
 * durable field on the object handed to callers outside this file (e.g.
 * detect-pr-gate-coordination-state.mjs, which stores this whole result
 * under `gateEvidence`) — kept off every public projection regardless of how
 * many comments the PR has accumulated.
 *
 * ADR 0088 fold: `draftGateSatisfied` must assert 0
 * unresolved gate-authored threads, not just a clean verdict marker — the
 * same invariant main() below computes (its own fetch + login-narrowed
 * count). Previously this library entry point returned ONLY the
 * marker-only value, so the identical unresolved gate-authored question
 * could read `draftGateSatisfied: true` here (e.g. via
 * detect-pr-gate-coordination-state.mjs's own `gateEvidence`) while the CLI
 * reported it blocked.
 *
 * Deliberately caller-INJECTED rather than self-fetched here:
 * `ctx.unresolvedGateThreadCount`, when a finite number, folds it in; when
 * omitted, this returns the unchanged marker-only value. This entry point
 * never spends an unconditional extra thread-payload fetch (and conditional
 * `gh api user` round-trip) on every caller regardless of whether that
 * caller even reads `draftGateSatisfied` (most don't — e.g.
 * reconcile-draft-gate.mjs never does). detect-pr-gate-coordination-state.mjs
 * already resolves this identical login-narrowed count for its own
 * unrelated bookkeeping (ADR 0088) and injects it here, so the fold costs it
 * no second thread-payload fetch or second `gh api user` round-trip for the
 * same fact.
 */
export async function detectCheckpointEvidence(options: GatherOptions, ctx?: GatherContext) {
  const { reviews: _reviews, comments: _comments, ...publicResult } = await gatherCheckpointEvidenceRaw(options, ctx);
  if (typeof ctx?.unresolvedGateThreadCount === "number") {
    publicResult.draftGateSatisfied = publicResult.draftGateSatisfied && ctx.unresolvedGateThreadCount === 0;
  }
  return publicResult;
}
async function main() {
  let options;
  try {
    options = parseDetectCheckpointEvidenceCliArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${formatCliError(error, { usage: USAGE })}\n`);
    process.exitCode = 1;
    return;
  }
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  // The focus file is read first, so a bad file refuses before any GitHub read.
  if (options.operatorFocusFile) {
    try {
      options.rejectedActFps = rejectedFingerprints(await readOperatorFocusFile(options.operatorFocusFile));
    } catch (error: any) {
      const recovery = `run dev-loops-run --repo-root <checkout> cli/index.mjs gate check-operator-focus --operator-focus-file ${shellQuote(options.operatorFocusFile)}, fix the file, then run detect-checkpoint-evidence again`;
      process.stderr.write(`${formatCliError(Object.assign(error, { recovery }))}\n`);
      process.exitCode = 1;
      return;
    }
  }
  try {
    // Deliberately the internal raw gatherer, not the exported
    // detectCheckpointEvidence wrapper: this main() needs the raw
    // reviews/comments facts for buildPreMergeGateCheck below, and strips
    // them itself before emitting output (see serializableResult below).
    // Cast: the parser refused a missing --repo or --pr.
    const result = await gatherCheckpointEvidenceRaw(options as GatherOptions);
    let unresolvedThreadCount = -1;
    let unresolvedGateThreadCount = -1;
    let skippedUntrusted: Json[] = [];
    try {
      const threadsPayload = await fetchGithubReviewThreadsPayload(options, { env: process.env });
      const parsedThreads = parseReviewThreads(threadsPayload);
      unresolvedThreadCount = coerceUnresolvedThreadCount(parsedThreads);
      skippedUntrusted = parsedThreads.skippedUntrusted ?? [];
      // The draftGateSatisfied field must assert 0 unresolved gate-authored
      // threads (high, medium, low, question, AND nit), not just a clean
      // verdict. Narrowed by the authenticated gate login (ADR 0088), the
      // same way detect-pr-gate-coordination-state.mjs narrows its own
      // count from the same raw payload shape: a marker-only match from a
      // FOREIGN author (a thread that merely quotes a gate marker) must not
      // count here either, or the two detectors can disagree on the same PR
      // state (a foreign marker-quoting thread would block this detector's
      // draftGateSatisfied while the coordination detector's login-narrowed
      // count already reports 0). The `gh api user` round-trip only runs
      // when the cheap marker-only pass finds at least one candidate —
      // login narrowing can only SHRINK that count, so a marker-only 0
      // already proves the exact-author count is 0 too. A login-resolution
      // failure fails closed to -1, same as an unreadable thread payload.
      // Its own try/catch: a `gh api user` failure here must fail closed
      // ONLY unresolvedGateThreadCount, never overwrite the already-computed
      // unresolvedThreadCount above (that count is unrelated to the login
      // lookup and buildPreMergeGateCheck's diagnostic depends on it staying
      // accurate).
      try {
        const markerOnlyGateThreadCount = countUnresolvedGateAuthoredThreadsFromRawNodes(threadsPayload);
        if (markerOnlyGateThreadCount === 0) {
          unresolvedGateThreadCount = 0;
        } else {
          const login = await resolveAuthenticatedLogin({ env: process.env });
          unresolvedGateThreadCount = countUnresolvedGateAuthoredThreadsFromRawNodes(threadsPayload, login);
        }
      } catch {
        unresolvedGateThreadCount = -1;
      }
    } catch {
      unresolvedThreadCount = -1;
      unresolvedGateThreadCount = -1;
    }
    // Fold the gate-authored thread invariant into draftGateSatisfied.
    result.draftGateSatisfied = result.draftGateSatisfied && unresolvedGateThreadCount === 0;
    const staleRunnerCheck = {
      ok: result.staleRunner.status === "fresh_runner" || result.staleRunner.status === "no_owner_record",
      failures: result.staleRunner.status === "stale_runner"
        ? [`stale runner: ${result.staleRunner.staleRunner?.runId} claimed ${result.staleRunner.staleRunner?.claimedAgeMs}ms ago, last updated ${result.staleRunner.staleRunner?.updatedAgeMs}ms ago (max age ${result.staleRunner.staleRunner?.maxAgeMs}ms)`]
        : result.staleRunner.status === "exit_signal_recorded"
        ? [`exit signal recorded for run ${result.staleRunner.activeRun?.runId}: refuse to merge`]
        : [],
    };
    // Without --patch-id (the CI path) the detector derives it itself when the head contains origin/<base> (ADR 0279); any git error leaves head-only matching.
    const patchId = options.patchId ?? (options.baseRefName
      ? computePatchIdWhenIntegrated({ base: `origin/${options.baseRefName}`, head: result.currentHeadSha, repoRoot: resolveRepoRoot(process.cwd()) })
      : null);
    const preMergeGateCheck = buildPreMergeGateCheck(result, unresolvedThreadCount, staleRunnerCheck, result.fanoutEnforcement, { skipFanoutLedgerCheck: options.skipFanoutLedgerCheck === true, patchId });
    const evidenceState = deriveEvidenceState(result, preMergeGateCheck);
    // reviews/comments are raw size-budget-gate input facts (comments carry
    // FULL PR comment bodies) consumed internally by buildPreMergeGateCheck
    // above; no consumer reads them from the CLI's own JSON output (merge-pr.mjs
    // reads the failures, the gate markers and fanoutEnforcement), so they
    // are excluded here to keep emitted output bounded regardless of how many
    // comments the PR has accumulated.
    const { reviews: _reviews, comments: _comments, ...serializableResult } = result;
    const output = { ...serializableResult, preMergeGateCheck, staleRunnerCheck, evidenceState, ...(skippedUntrusted.length > 0 ? { skippedUntrusted } : {}) };
    if (!preMergeGateCheck.ok) {
      process.stderr.write(`${JSON.stringify({
        ok: false,
        error: `Pre-merge gate evidence check failed: ${preMergeGateCheck.failures.join("; ")}`,
        repo: result.repo,
        pr: result.pr,
        currentHeadSha: result.currentHeadSha,
        // Size facts survive a size-approval failure so merge-pr --check can still name the escalated class.
        preApprovalGateMarker: result.preApprovalGateMarker,
        // The gate entries survive so merge-pr can verify --lightweight against the pre_approval_gate light-dispatch facts.
        fanoutEnforcement: { gates: result.fanoutEnforcement?.gates ?? [] },
        // The latest trusted verdict heads survive a failed check so a follow-up reviewer can bound its delta.
        draftGate: result.draftGate,
        preApprovalGate: result.preApprovalGate,
        preMergeGateCheck,
        staleRunnerCheck,
        staleRunner: result.staleRunner,
        evidenceState,
      })}\n`);
      process.exitCode = 1;
      return;
    }
    // Warnings (e.g. foreign angles under gates.rejectForeignAngles: false) do
    // not fail the check but must not pass silently. Suppressed under --silent.
    if (Array.isArray(preMergeGateCheck.warnings) && !options.silent) {
      for (const warning of preMergeGateCheck.warnings) {
        process.stderr.write(`WARNING: ${warning}\n`);
      }
    }
    process.exitCode = emitResult(output, { jq: options.jq, silent: options.silent, fields: options.fields });
  } catch (error: any) {
    if (error && typeof error === "object" && "staleRunner" in error && error.staleRunner) {
      const staleRunnerCheck = {
        ok: false,
        failures: error.staleRunner.status === "stale_runner"
          ? [`stale runner: ${error.staleRunner.staleRunner?.runId} claimed ${error.staleRunner.staleRunner?.claimedAgeMs}ms ago, last updated ${error.staleRunner.staleRunner?.updatedAgeMs}ms ago (max age ${error.staleRunner.staleRunner?.maxAgeMs}ms)`]
          : error.staleRunner.status === "exit_signal_recorded"
          ? [`exit signal recorded for run ${error.staleRunner.activeRun?.runId}: refuse to merge`]
          : [`runner claim check failed (${error.staleRunner.status}): ${error.staleRunner.message}; release or clear the runner claim`],
      };
      process.stderr.write(`${JSON.stringify({
        ok: false,
        error: error.staleRunner.error,
        status: error.staleRunner.status,
        message: error.staleRunner.message,
        staleRunner: {
          status: error.staleRunner.status,
          activeRun: error.staleRunner.activeRun,
          exitSignals: error.staleRunner.exitSignal?.signals ?? [],
          staleRunner: error.staleRunner.staleRunner,
          maxAgeMs: error.staleRunner.maxAgeMs,
          filePath: error.staleRunner.filePath,
        },
        staleRunnerCheck,
        // The merge gate reads preMergeGateCheck.failures, so a stale claim names its run there instead of a bare error string.
        preMergeGateCheck: { ok: false, failures: [...staleRunnerCheck.failures, "the posted gate verdicts were not read"] },
      })}\n`);
      process.exitCode = 1;
      return;
    }
    if (error && typeof error === "object" && "runnerOwnership" in error && error.runnerOwnership) {
      process.stderr.write(`${JSON.stringify(error.runnerOwnership)}\n`);
      process.exitCode = 1;
      return;
    }
    process.stderr.write(`${formatCliError(error)}\n`);
    process.exitCode = 1;
  }
}
if (isDirectCliRun(import.meta.url)) {
  loadCommentTrustConfigOrExit(undefined, () => parseDetectCheckpointEvidenceCliArgs(process.argv.slice(2)).help);
  await main();
}
