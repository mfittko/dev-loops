#!/usr/bin/env node
import { parseArgs } from "node:util";
import { execFile, execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { defaultComputePatchId, scrubGitEnv } from "./_patch-id.mts";
import { runPostMergeSteps, type PostMergeSteps } from "./_merge-post-steps.mts";
import { cleanupWorktree } from "../loop/cleanup-worktree.mts";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildParseError, isDirectCliRun } from "@dev-loops/core/cli/helpers";
import { parsePrNumber, requireTokenValue, shellQuote } from "@dev-loops/core/cli/primitives";
import { formatCliError } from "../lib/format-cli-error.mts";
import { classifyMergeability } from "@dev-loops/core/loop/copilot-loop-state";
import { detectRepoSlug, parseRepoSlug, repoSlugEquals } from "@dev-loops/core/github/repo-slug";
import { loadDevLoopConfig, resolveEffectiveCopilotRoundCap, resolveEffectiveMergeAuthorizedFromLoad, resolveHumanMergeOnly, resolveWorkflowConfig } from "@dev-loops/core/config";
import { countUnresolvedHumanChangesRequested } from "@dev-loops/core/loop/size-budget-merge-gate";
import { readFile } from "node:fs/promises";
import { resolveLedgerCheckouts, resolveMainWorktreeRoot, resolveRepoRoot } from "../loop/_repo-root-resolver.mts";
import { buildGateArtifactPath } from "./_gate-artifact-paths.mts";
import { readCountedRollup } from "./observe-head-ci.mts";
import { deriveLoopCiStatusFromRollup, resolveNamedContextState, LOOP_DERIVED_CI_CHECK_NAME } from "@dev-loops/core/loop/copilot-ci-status";
import {
  evaluateMergePreconditions,
  projectMergeApproval,
  evaluateCopilotConvergence,
  resolveCiGreenFromRollup,
  isValidGithubLogin,
  COPILOT_CONVERGENCE_STATE,
  MERGE_CLASS,
  toReviewFact,
  projectSubmittedReviewFacts,
} from "@dev-loops/core/loop/merge-approval";
import { consumeMergeOwnerGrant, filterAskApprovalComments } from "@dev-loops/core/github/ask-merge-approval";
import { isClaudeHarness, NATIVE_PI_SESSION_MARKER, resolveNativeCodexContext } from "@dev-loops/core/loop/run-context";
import { buildDecisionHandoff } from "./_signed-decision-handoff.mts";
import { summarizeCopilotReviews } from "@dev-loops/core/github/copilot-helpers";
import { resolveCurrentHeadBodyFeedback } from "./_copilot-body-disposition.mts";
import { resolveCopilotAbsentReviewDisposition, resolveLaterCopilotReviewRefusal, toSharedReviewShape } from "./_merge-copilot-disposition.mts";
import { gateEvidenceRunRecovery, resolveGateEvidenceRunRefusal, GATE_EVIDENCE_POLL_MS, GATE_EVIDENCE_TIMEOUT_MS, type GateRunRefusal } from "./_merge-evidence-run.mts";
import { detectInternalOnly } from "../loop/_internal-only.mts";
import { assertGithubWriteStubbedInTestMode } from "@dev-loops/core/github/test-mode-write-guard";
import { readHeadDevloopsSource } from "./_devloops-source.mts";
import { detectStableRelease } from "./_merge-stable-release.mts";
import { resolvePendingRetrospectives as defaultResolvePendingRetrospectives } from "../loop/_retrospective-checkpoint.mts";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken, preflightFieldsSpec, preflightJqFilter } from "../lib/jq-output.mts";
import { evaluateAdrTripwire as defaultEvaluateAdrTripwire } from "../loop/_adr-tripwire.mts";
import { defaultFetchOrigin } from "../loop/_fetch-origin.mts";
import { hasSpikePrMarker, spikePrRefusal } from "./_spike-pr-marker.mts";
import { resolveOperatorPathRefusal } from "./_operator-path-commits.mts";
import { scanDiffText } from "@dev-loops/core/security/secret-scan";
import { fetchHeadDeclaredKeys as fetchDeclaredKeys } from "./_head-declared-keys.mts";
import { commentIssue, keepSameRepoClosingRefs } from "@dev-loops/core/github/issue-ops";
import { listIssueComments, listRestPrReviews, viewPr } from "@dev-loops/core/github/pr-reads";
import { mergePullRequest } from "@dev-loops/core/github/pr-writes";
import { loadCommentTrustConfigOrExit } from "./_comment-trust-config.mts";
import { isDeferralCommentFromPr, resolveTrustedEvidencePredicate } from "./_finding-markers.mts";
import { closingRefs, prBodyReopensIssue } from "../loop/_slice-linkage.mts";
import { readOperatorFocusFile, rejectedFingerprints } from "../loop/_operator-focus.mts";

const VALID_METHODS = new Set(["squash", "merge", "rebase"]);

type Env = NodeJS.ProcessEnv;
/** A GitHub payload that each reader checks field by field. */
type Payload = any;
interface Refusal { reason: string; recovery?: string; labelled?: true }
/** One failed precondition. The recovery joins the reason only in an output. */
interface Failure extends Refusal { precondition: string }
const failure = (precondition: string, refusal: Refusal): Failure => ({ precondition, ...refusal });
/** `labelled` names the recovery as one in the joined text; the field never holds the label. */
const withRecovery = ({ reason, recovery, labelled }: Refusal) => (recovery ? `${reason}; ${labelled ? "recovery: " : ""}${recovery}` : reason);
const shown = (failed: Failure) => ({ precondition: failed.precondition, reason: withRecovery(failed) });
const PR_VIEW_FIELDS = "mergeable,mergeStateStatus,title,headRefOid,headRefName,baseRefOid,baseRefName,isDraft,state,body,url,statusCheckRollup,closingIssuesReferences";
export interface MergePrOptions {
  help?: boolean;
  repo: string;
  pr: number;
  humanApprovedBy?: string;
  method: "squash" | "merge" | "rebase";
  stableRelease?: boolean;
  standingAuthorization?: boolean;
  lightweight?: boolean;
  check?: boolean;
  operatorFocusFile?: string;
  jq?: string;
  silent?: boolean;
  fields?: string;
}
// A boolean flag token: bare (`--flag`) is true; an explicit inline value
// (`--flag=false`/`=0`/`=no`) is honored so an explicit disable is never read as
// enabled. `=true`/`=1`/`=yes` (and any other value) resolve true.
function flagValueTrue(token: { value?: string | boolean }) {
  if (token.value === undefined || token.value === null || token.value === "") return true;
  return !/^(?:false|0|no)$/i.test(String(token.value).trim());
}

const USAGE = `Usage: merge-pr.mjs --repo <owner/name> --pr <number> [--human-approved-by <github-login>]
                   [--standing-authorization] [--method squash|merge|rebase] [--stable-release] [--lightweight] [--check]
                   [--operator-focus-file <path>]

Sanctioned dev-loops merge wrapper (issue #1939). Runs the FULL merge-precondition
set fail-closed, then performs the merge. Raw \`gh pr merge\` is forbidden — route
every merge through this wrapper. This wrapper NEVER tags or publishes and NEVER
satisfies the operator-owned stable-release approval gate: it only merges the PR
into its base.

Required:
  --repo <owner/name>          Repository slug
  --pr <number>                Pull request number
  --human-approved-by <login>  The human approver's GitHub login. Validated as a
                               real login (not a boolean or free text). Stamped on
                               the machine-readable result and audit trail.
                               Required unless --check is given.

Optional:
  --check                      Read-only mode. Runs the full precondition set, never
                               merges or comments, writes only the hook diff file
                               of operator_path_commit under tmp/hook-diffs/, and
                               prints JSON with
                               mergeClass (drain|escalated|null), approvalPath
                               (standing_authorization | human_review |
                               comment_marker; null with mergeClass null when the
                               evidence is for another head or lacks the size
                               outcome or the T1 fact). Signed Codex clears
                               approveMergeLine and reports codexRecovery on
                               fresh approval failures. Otherwise approveMergeLine (the exact
                               "approve merge <headSha>" line for comment_marker,
                               with " patch-id <id>" appended when the head
                               contains origin/<base>), approvalMatch (head |
                               patch_id | null), sizeClass, and EVERY failing precondition
                               (an active run, a failed newest non-cancelled run, a read
                               timeout and, after a failed-run read, a head change are gate_evidence_run entries;
                               --check reads the runs once and never waits). Exit 0
                               whenever the preconditions could be evaluated
                               (ok:false carries the failures; under
                               autonomy.humanMergeOnly it carries a
                               human_merge_only failure). A config load error
                               still refuses with a nonzero exit and the stderr
                               refusal JSON. --human-approved-by
                               is optional with --check. Only the orchestrator runs it.
                               Under signed enforcement in Codex, approvalPath is
                               also null when no approval is accepted.
                               Without --human-approved-by the approval path assumes
                               no approval exists (approverAssumed: true).
  --method <m>                 Merge method: squash (default) | merge | rebase
  --stable-release             Mark this as a stable-release merge, forcing the
                               escalated approval class (a standing authorization
                               never satisfies it). Does NOT tag or publish.
                               The wrapper also detects one without the flag: the
                               head changes the root package.json version to one
                               without a prerelease suffix, or changes that
                               version's CHANGELOG.md section, since its merge
                               base with origin/<base> (a failed merge-base, read
                               or parse counts as one).
  --standing-authorization     Assert a recorded standing merge authorization
                               applies (autonomy.humanMergeOnly:false is not, by
                               itself, a standing authorization). Only then can a
                               drain merge proceed without a fresh operator
                               approval; absent this flag, a drain merge also
                               requires a fresh approval. Ignored under
                               humanMergeOnly (the wrapper refuses outright).
  --lightweight                This PR is light-dispatched: resolve the Copilot
                               round cap as the composed cap min(localImplementation.
                               lightMode.maxCopilotRounds ?? 1, refinement.
                               maxCopilotRounds), as the loop does. Applies only
                               when the gate evidence's pre_approval_gate entry has
                               executionMode inline_single_agent and
                               scopeUnderThreshold true (light dispatch re-derived
                               from the merge-base diff) and carries no granted
                               operator light track; in every other case, an
                               unreadable entry included, merge ignores the flag
                               and uses the full cap. A repo without required
                               fan-out evidence records no such entry, and a repo
                               with light mode disabled records one with
                               scopeUnderThreshold false, so neither gets the
                               lightweight cap. When the flag was ignored and the
                               lightweight cap is lower than the full cap, a
                               no_current_head_review refusal names the entry's
                               facts.
  --operator-focus-file <path> The operator focus file the gate rounds of this PR
                               used. The evidence probe gets the same path, and the
                               act-list check drops each open act item whose
                               fingerprint the file rejects (a "reject:" decision);
                               a "defer" decision or a fixer decline keeps the
                               failure. The deferral follow-up step drops each deferred
                               finding the file rejects; a "defer" decision keeps it.
                               Read before any other step, also under --check; a
                               missing, unreadable or malformed file refuses with a
                               recovery. Without the flag no act item is closed
                               this way and every bullet is recorded.

Preconditions (each refuses with a machine-readable reason naming the failing one):
  merge_owner_required (under CLAUDECODE=1 or ${NATIVE_PI_SESSION_MARKER}, a merge run needs a
  one-use grant that the Bash gate hook writes for a main-session command that
  names this script; checked before the first GitHub read; a verified native Codex
  child without either marker always refuses; --check needs no grant),
  gate_evidence_run (waits up to 540 s for a queued or in-progress Gate
  evidence run of the head, one run-list read per 15 s; the caller's tool timeout
  must cover the wait; refuses with one recovery, the same text in the reason
  and in the recovery field, when the newest non-cancelled run failed and the
  gate-evidence status is not success, the wait or a run read timed out, or the
  head changed during a wait or after a failed-run read; --check reports these (the head change only after a failed-run read) and an
  active run as failures instead; the reason names the run id when one is known, and a head
  change names the old and the new head; after an optional wait line, the
  refusal JSON is the last stderr line),
  human_approver, mergeable, ci_green (merge.requireCi:false in the base .devloops
  lets a passing local validation artifact stand in for absent, pending or cancelled
  checks and adds ciRequirement:"waived_by_config" to the --check and merge results;
  item 2 of skills/docs/merge-preconditions.md), title_markers, gate_evidence,
  copilot_convergence, size_budget_human_approval, merge_approval, adr_tripwire,
  secret_scan, operator_path_commit, deferral_target_closing (a same-repository closing issue holds a
  trusted deferral comment from this PR and the PR body has a Non-goals reopen line
  naming that issue, a non-last slice; ADR 3892, ADR 4122: replace a body closing reference
  with "Refs #N [slice: <id>]" through edit-pr.mjs, or remove a manual issue link,
  then run merge-pr again; a last slice with no reopen line passes and records
  its deferred findings on the release issue after the merge), spike_pr (the PR body carries the ADR 0293 spike no-merge marker),
  retrospective_checkpoint (only when workflow.requireRetrospective is true),
  base_not_integrated (one base + PR-head fetch with an explicit refspec runs at
  the top; after the ADR step, origin/<base> must be an ancestor of the PR head,
  checked once with no refetch; a fetch or git failure refuses).
  adr_tripwire reuses that fetch and evaluates the ADR tripwire at
  origin/<base>...<head> against the current PR body, on every merge class. It
  refuses when the tripwire blocks or cannot be evaluated.
  secret_scan reuses that fetch and scans the lines origin/<base>...<head> adds
  with secretlint. It refuses on any hit (file, line, rule) or when the scan
  fails. Exits: remove and rotate the credential, or add a same-line
  "secret-scan:allow <reason>" marker for a public value.
  operator_path_commit reuses that fetch. It passes when origin/<base>...<head>
  changes none of this script, scripts/github/_merge-post-steps.mjs,
  scripts/github/_merge-evidence-run.mjs, scripts/github/_merge-copilot-disposition.mjs
  and .claude/hooks/, when a signed hook diff
  record holds the sha256 of that diff (HOOK-DIFF-ASK-APPROVAL), or, on a
  machine without the hook key, when a fresh operator approval of the merge
  exists (a standing authorization does not count). Otherwise it writes the
  diff to <main checkout>/tmp/hook-diffs/<sha256>.diff, also under --check,
  and refuses; it also refuses a diff with a control or invisible format
  character and a git failure. The refusal carries the recovery.
  copilot_convergence refuses a current-head Copilot "Changes recommended" (🟡)
  or unrecognized non-approval disposition (🔵 "Needs a closer look" is
  conductor-overridable; unresolved threads still gate it). A trusted
  copilot-body-disposition record for the current head clears a current-head
  body finding. A later Copilot review on an earlier commit that is not
  converged refuses even when the current head has its own review. With no current-head
  Copilot review it passes only via a sanctioned disposition for the current
  head: copilot_gate_disabled (round cap 0, or an internal-only PR),
  converged_once (the latest Copilot review converged on an
  earlier head, with zero unresolved threads and no Copilot review outstanding
  on the current head; the delta is not checked; below the effective round cap and
  before a pre_approval_gate marker, a review with findings, meaning its own thread or a
  fix-form record, does not grant it: COPILOT-STATE-CONVERGED-BELOW-CAP),
  round_cap_clean_fallback (round cap reached, unless the last review was clean
  and a significant change landed since), or
  copilot_unavailable (the loop's request_not_observable record for the current
  head, or carried to it across a base-only merge: Copilot accepted review requests that never became observable, and no
  Copilot review is outstanding on the current head). gate_evidence reuses
  detect-checkpoint-evidence (draft_gate + current-head pre_approval_gate with
  fan-out provenance, zero unresolved threads, a non-stale/non-foreign runner lock).

Merge classes:
  drain      normal merge — satisfied by a recorded standing authorization
             (asserted via --standing-authorization, and only when
             autonomy.humanMergeOnly is false) OR a fresh operator approval.
  escalated  size escalate/block, T1-touching, or a stable release (detected or --stable-release) — requires a
             fresh per-merge operator approval; a standing authorization does not
             satisfy it. Fresh approval = a head-pinned APPROVED review by
             <login>, else a head-pinned operator comment "approve merge <headSha>",
             or, when the head contains origin/<base>, "approve merge <any sha>
             patch-id <id>" where <id> is the patch-id printed in the
             approveMergeLine of merge-pr --check (the only supported source:
             git diff -U3 --binary --no-renames origin/<base>...<head> with pinned
             options, piped to git patch-id --verbatim; a base-only head change
             keeps it valid). On a machine that holds the hook key, the comment
             counts only with its harness record (MERGE-ASK-APPROVAL): answer the
             approval question under Claude Code, or use an APPROVED review on the
             current head.

Output (stdout, JSON): { ok, merged, mergeCommit, approvedBy, mergeClass, approvalVia, approvalMatch, approveMergeLine, method, repo, pr, headSha, copilotConvergenceState, copilotDisposition, copilotCarriedConvergence, copilotBodyDisposition, droppedActItems, postMerge, ciRequirement }
  A refused merge prints the stderr refusal JSON with merged:false. A refused merge write names a recovery
  there when it is known (a new run after a moved head or base, or after a 405 whose second merge state
  read fails; the reconcile command after a 405 whose second read is BLOCKED while the gate-evidence status
  is not green and the workflow exists; on a rate limit, the recovery of the error, else a new run after
  the limit resets). merged:null means the answer of the merge
  write was lost and the read of the PR did not show the merge; the recovery is to read the PR state and,
  when it is MERGED, to run the later steps by hand.
  A real run reads the merge state again directly before the write and refuses with no write unless it is
  clean: merge_state_blocked, merge_state_behind, merge_state_conflict or merge_state_unreadable.
  ciRequirement: "waived_by_config" when a local validation artifact satisfied ci_green; else absent
  droppedActItems: [{ fingerprint, decision }] for each open act item that the --operator-focus-file rejected at the
  act-list check, on the merge and --check results; [] without the flag, without an act list, or when the
  evidence check failed; absent on a refusal
  copilotConvergenceState: current_head_clean | current_head_findings | no_current_head_review,
  or null when the current head SHA is unknown
  copilotDisposition: the current-head review disposition, or for
  no_current_head_review the sanctioned disposition that satisfied it
  copilotCarriedConvergence: for converged_once, the carried review
  { source, sourceReviewId, sourceHeadSha, bodyDisposition }; else null
  copilotBodyDisposition: the copilot-body-disposition record that cleared a
  current-head body finding; else null
  postMerge: { fastForward, worktreeCleanup: { ok, removed, reason, branch: { deleted, reason } }, deferralFollowUp: { ok, releaseIssue, comment, reason, recovery }, board: { ok, results: [{ target, ok, skipped, reason?, result? }], reason? }, actions }, the
  results of the post-merge steps run after a confirmed MERGED state, in order:
  fast-forward the main checkout's main to origin/main (a not_on_main result
  carries its diagnostic message), remove the linked worktree under
  tmp/worktrees/dev-loops/ that has the PR's head branch checked out at the
  merged head SHA and delete the local head branch at the merged head SHA when
  no worktree has it checked out (branch reports that; absent when the step does
  not run the cleanup), post one comment on the release issue of the closing issue's
  milestone (the one open issue there titled "Release <milestone title>") that holds
  the trusted deferral bullets on the closing issue since its last follow-up link
  comment, minus each finding the --operator-focus-file rejects and each finding a
  trusted deferral-resolved comment on the closing issue names, and post the link
  comment on the closing issue (ADR 4122, ADR 4242, ADR 4137, ADR 4362; comment is the
  release-issue comment URL; skips when no bullet remains, with a reason that names an
  all-rejected set or a resolved-or-rejected set, and skips with a manual recovery when
  no single release issue resolves; a failure carries a manual recovery),
  move the board card of each same-repo closing issue (the PR
  when it closes none) to the Done column when a board is configured (a board
  failure is a skipped entry with its reason), and run the repo's
  postMerge.actions. Each step is
  fail-soft and independent; none changes ok, merged, or the exit code. All
  five steps skip with a reason when the main checkout's origin remote is not
  --repo. The cleanup skips when the merge's cwd or this script file is inside
  the worktree. After a successful merge the command waits for these steps, so
  it can run for up to the postMerge.actions time budget.
${JQ_OUTPUT_USAGE}
Exit codes:
  0  Merge succeeded
  1  Argument error, gh failure, or a failed precondition
  2  Invalid --jq filter
  3  Comment trust config refused (stderr JSON with a state field)`.trim();

const parseError = buildParseError(USAGE);

export function parseMergePrCliArgs(argv: readonly string[]): MergePrOptions {
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      repo: { type: "string" },
      pr: { type: "string" },
      "human-approved-by": { type: "string" },
      method: { type: "string" },
      "stable-release": { type: "boolean" },
      "standing-authorization": { type: "boolean" },
      lightweight: { type: "boolean" },
      "operator-focus-file": { type: "string" },
      check: { type: "boolean" },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  const options: any = { help: false, repo: undefined, pr: undefined, humanApprovedBy: undefined, method: "squash", stableRelease: false, standingAuthorization: false, lightweight: false, check: false, operatorFocusFile: undefined };
  for (const token of tokens) {
    if (token.kind === "positional") throw parseError(`Unknown argument: ${token.value}`);
    if (token.kind !== "option") continue;
    if (token.name === "help") { options.help = true; return options; }
    if (token.name === "repo") { options.repo = requireTokenValue(token, parseError).trim(); continue; }
    if (token.name === "pr") { options.pr = parsePrNumber(requireTokenValue(token, parseError), parseError); continue; }
    if (token.name === "human-approved-by") { options.humanApprovedBy = requireTokenValue(token, parseError).trim(); continue; }
    if (token.name === "method") { options.method = requireTokenValue(token, parseError).trim().toLowerCase(); continue; }
    // Honor an explicit `=false`/`=0` value so `--stable-release=false` /
    // `--standing-authorization=false` cannot be silently treated as enabled — a
    // presence-means-true parse would fail OPEN on an explicit disable.
    if (token.name === "stable-release") { options.stableRelease = flagValueTrue(token); continue; }
    if (token.name === "standing-authorization") { options.standingAuthorization = flagValueTrue(token); continue; }
    if (token.name === "lightweight") { options.lightweight = flagValueTrue(token); continue; }
    if (token.name === "operator-focus-file") {
      options.operatorFocusFile = requireTokenValue(token, parseError).trim();
      if (!options.operatorFocusFile) throw parseError("Missing value for --operator-focus-file");
      continue;
    }
    if (token.name === "check") { options.check = flagValueTrue(token); continue; }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    throw parseError(`Unknown argument: ${token.rawName}`);
  }
  if (options.help) return options;
  if (options.repo === undefined || options.pr === undefined) {
    throw parseError("merge-pr requires both --repo <owner/name> and --pr <number>");
  }
  const checkWithoutApprover = options.check && options.humanApprovedBy === undefined;
  if (!checkWithoutApprover && (options.humanApprovedBy === undefined || options.humanApprovedBy === "")) {
    throw parseError("merge-pr requires --human-approved-by <github-login> (fail-closed: a merge cannot proceed without a recorded human approver)");
  }
  if (!checkWithoutApprover && !isValidGithubLogin(options.humanApprovedBy)) {
    throw parseError(`--human-approved-by must be a real GitHub login, got "${options.humanApprovedBy}"`);
  }
  if (!VALID_METHODS.has(options.method)) {
    throw parseError(`--method must be one of squash|merge|rebase, got "${options.method}"`);
  }
  try {
    parseRepoSlug(options.repo);
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  return options;
}

// Default gate-evidence probe: shell the sanctioned detect-checkpoint-evidence
// CLI and read its verdict. It is the single source of truth for draft_gate /
// current-head pre_approval_gate verdicts, unresolved threads, the runner lock,
// and fan-out provenance — reused wholesale (non-goal: do not re-derive the set).
const DETECT_EVIDENCE_PATH = fileURLToPath(new URL("./detect-checkpoint-evidence.mts", import.meta.url));
interface EvidenceTarget { repo: string; pr: number; baseRefName?: string; readOnly?: boolean; patchId?: string | null; headDeclaredKeys?: unknown[]; headDeclaredKeysSha?: string; operatorFocusFile?: string }
export function buildDetectEvidenceArgv({ repo, pr, baseRefName, readOnly, patchId, headDeclaredKeys, headDeclaredKeysSha, operatorFocusFile }: EvidenceTarget) {
  // ADR 0234: head-declared keys are untrusted data; the detector binds them to the head SHA and only widens what the trusted schema tolerates.
  const keys = Array.isArray(headDeclaredKeys) && headDeclaredKeys.length > 0 && headDeclaredKeysSha
    ? [`--head-declared-keys=${JSON.stringify({ declaredKeys: headDeclaredKeys })}`, `--head-declared-keys-sha=${headDeclaredKeysSha}`]
    : [];
  return [DETECT_EVIDENCE_PATH, "--repo", repo, "--pr", String(pr), ...(baseRefName ? ["--base-ref-name", baseRefName] : []), ...(readOnly ? ["--read-only"] : []), ...(patchId ? ["--patch-id", patchId] : []), ...(operatorFocusFile ? ["--operator-focus-file", operatorFocusFile] : []), ...keys];
}
function defaultDetectEvidence({ repo, pr, env, cwd, baseRefName, readOnly, patchId, headDeclaredKeys, headDeclaredKeysSha, operatorFocusFile }: EvidenceTarget & { env: Env; cwd: string }) {
  return new Promise<Payload>((resolve) => {
    execFile(
      process.execPath,
      buildDetectEvidenceArgv({ repo, pr, baseRefName, readOnly, patchId, headDeclaredKeys, headDeclaredKeysSha, operatorFocusFile }),
      { env, cwd, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        let parsed = null;
        try { parsed = JSON.parse(error ? stderr : stdout); } catch { parsed = null; }
        // A zero exit with unparseable output must NOT pass as satisfied evidence:
        // we could no longer read the size-budget outcome (which sets the merge
        // class), so treat it as a gate_evidence failure and fail closed.
        const ok = !error && parsed !== null;
        // Size facts come from the current-head pre_approval marker the detector validates, and survive its size-approval failure.
        const marker = parsed?.preApprovalGateMarker;
        const size = marker && marker.headSha === parsed?.currentHeadSha ? marker : {};
        const failures = Array.isArray(parsed?.preMergeGateCheck?.failures)
          ? parsed.preMergeGateCheck.failures
          : parsed?.error
            ? [parsed.error]
            : ok
              ? []
              : ["detect-checkpoint-evidence output could not be read"];
        resolve({
          ok,
          sizeOutcome: typeof size.sizeOutcome === "string" ? size.sizeOutcome : null,
          // Preserve a missing/non-boolean T1 signal as null so the size gate
          // fails closed on absent evidence rather than reading it as "untouched".
          touchesT1: typeof size.sizeTouchesT1 === "boolean" ? size.sizeTouchesT1 : null,
          currentHeadSha: typeof parsed?.currentHeadSha === "string" ? parsed.currentHeadSha : null,
          draftGate: parsed?.draftGate ?? null,
          failures,
          droppedActFps: parsed?.fanoutEnforcement?.actList?.dropped,
          preApprovalGateEntry: (Array.isArray(parsed?.fanoutEnforcement?.gates) ? parsed.fanoutEnforcement.gates : []).find((g: Payload) => g?.name === "pre_approval_gate") ?? null,
        });
      },
    );
  });
}

export const defaultFetchPrHead = ({ pr, baseRefName, repoRoot }: { pr: number; baseRefName: string; repoRoot: string }, exec?: Parameters<typeof defaultFetchOrigin>[2]) => {
  // An explicit destination refspec updates the checked ref even when remote.origin.fetch excludes the base.
  defaultFetchOrigin(`+refs/heads/${baseRefName}:refs/remotes/origin/${baseRefName}`, { repoRoot }, exec);
  defaultFetchOrigin(`pull/${pr}/head`, { repoRoot }, exec);
};

// Returns an adr_tripwire refusal, or null when the tripwire passes.
// Uses the origin/<base> and PR head already fetched at the top of the merge; any evaluator error is a refusal (fail closed).
interface Refs { base: string; head: string; repoRoot: string }
interface LateFacts {
  baseRefName: string; headSha: string; repoRoot: string; env: Env; body: string;
  evaluateAdrTripwire: typeof defaultEvaluateAdrTripwire; readMergeDiff: typeof defaultReadMergeDiff;
  checkOperatorPathCommits: typeof resolveOperatorPathRefusal; isAncestor: typeof defaultIsAncestor;
  operatorPathArgs: Parameters<typeof resolveOperatorPathRefusal>[0];
}
async function resolveAdrTripwireRefusal({ baseRefName, body, headSha, repoRoot, env, evaluateAdrTripwire }: LateFacts) {
  try {
    const result = await evaluateAdrTripwire({ base: `origin/${baseRefName}`, head: headSha, prBody: body, repoRoot, env });
    return result.outcome === "pass" ? null : { reason: `the ADR tripwire blocks at head ${headSha}: ${(result.reasons ?? []).join(" ")}` };
  } catch (error) {
    return { reason: `the ADR tripwire could not be evaluated (unevaluable): ${error instanceof Error ? error.message : String(error)}` };
  }
}

export function defaultReadMergeDiff({ base, head, repoRoot }: Refs) {
  return execFileSync("git", ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--text", "-U1000000", `${base}...${head}`], { cwd: repoRoot, env: scrubGitEnv(process.env) as Env, encoding: "utf8", maxBuffer: 512 * 1024 * 1024, timeout: 120_000 });
}

const SECRET_SCAN_EXITS = 'remove the credential and rotate it, or add a same-line "secret-scan:allow <reason>" marker for a public value';

// Returns a secret_scan refusal, or null when origin/<base>...<head> adds no hit.
// Reuses the fetch at the top of the merge; a read or scan error is a refusal (fail closed).
async function resolveSecretScanRefusal({ baseRefName, headSha, repoRoot, readMergeDiff }: LateFacts) {
  try {
    const result = await scanDiffText(await readMergeDiff({ base: `origin/${baseRefName}`, head: headSha, repoRoot }));
    if (result.ok) return null;
    const hits = result.findings.map((f) => `${f.file}:${f.line ?? "line unknown"} ${f.ruleId}`).join(", ");
    return { reason: `secret scan hit in origin/${baseRefName}...${headSha}: ${hits}; ${SECRET_SCAN_EXITS}` };
  } catch (error) {
    return { reason: `the secret scan could not run: ${error instanceof Error ? error.message : String(error)}; ${SECRET_SCAN_EXITS}` };
  }
}

export function defaultIsAncestor({ base, head, repoRoot }: Refs) {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", base, head], { cwd: repoRoot, env: scrubGitEnv(process.env) as Env, stdio: "ignore", timeout: 30_000 });
    return true;
  } catch (error) {
    if ((error as { status?: number })?.status === 1) return false;
    throw error;
  }
}

const couldNotVerify = (baseRefName: string, error: unknown) =>`could not verify that the head contains origin/${baseRefName || "<base>"}: ${error instanceof Error ? error.message : String(error)}`;

// The single base + PR-head fetch of the merge. Returns a base_not_integrated refusal reason, or null.
// Any unreadable ref, origin mismatch or fetch error is a refusal (fail closed).
function resolveBaseFetchRefusal({ options, baseRefName, headSha, repoRoot, fetchPrHead, detectOriginSlug }: { options: MergePrOptions; baseRefName: string; headSha: string; repoRoot: string; fetchPrHead: typeof defaultFetchPrHead; detectOriginSlug: typeof detectRepoSlug }) {
  try {
    if (!baseRefName) throw new Error("the PR base branch is unreadable");
    if (!headSha) throw new Error("the PR head is unreadable");
    const originSlug = detectOriginSlug(repoRoot);
    if (!originSlug || !repoSlugEquals(originSlug, options.repo)) {
      throw new Error(`the checkout origin (${originSlug ?? "unresolved"}) is not ${options.repo}`);
    }
    fetchPrHead({ pr: options.pr, baseRefName, repoRoot });
    return null;
  } catch (error) {
    return couldNotVerify(baseRefName, error);
  }
}

// Pure ancestry check against the already-fetched origin/<base> (no fetch). Returns a refusal, or null.
function resolveBaseNotIntegratedRefusal({ baseRefName, headSha, repoRoot, isAncestor }: LateFacts) {
  try {
    if (isAncestor({ base: `origin/${baseRefName}`, head: headSha, repoRoot })) return null;
    return { reason: `head ${headSha} does not contain origin/${baseRefName} (GATE-EXEC-BASE-REFRESH); merge origin/${baseRefName} into the branch, push, and re-run the gate round at the new head` };
  } catch (error) {
    return { reason: couldNotVerify(baseRefName, error) };
  }
}

// The checks after the verdict, in the order --check reports them and the merge stops at them.
// Each needs the fetch at the top of the merge and returns null or { reason, recovery? }.
const LATE_CHECKS: [string, (facts: LateFacts) => Refusal | null | Promise<Refusal | null>][] = [
  ["adr_tripwire", resolveAdrTripwireRefusal],
  ["secret_scan", resolveSecretScanRefusal],
  ["operator_path_commit", ({ checkOperatorPathCommits, operatorPathArgs }: LateFacts) =>checkOperatorPathCommits(operatorPathArgs)],
  ["base_not_integrated", resolveBaseNotIntegratedRefusal],
];

// merge.requireCi:false (MERGE-PRECOND-REQUIRED item 2): the identity and pass checks of the artifact reuse in
// resolve-validation. The lane worktree writes the file, so every linked checkout is read and one passing copy is enough.
async function hasPassingValidationArtifact({ repo, pr, headSha, cwd }: { repo: string; pr: number; headSha: string; cwd: string }) {
  const relPath = buildGateArtifactPath({ repo, pr, gate: "pre_approval_gate", headSha, suffix: ".validation.json" });
  for (const root of resolveLedgerCheckouts(cwd)) {
    try {
      const a = JSON.parse(await readFile(path.resolve(root, relPath), "utf8"));
      // run-gate-validation.mjs writes this path without `profile`; only a resolve-validation artifact counts.
      if (typeof a.profile === "string" && a.ok === true && a.allPassed === true && a.repo === repo && a.pr === pr && String(a.headSha).toLowerCase() === headSha.toLowerCase()
        && a.suites.length > 0 && a.suites.every((s: Payload) =>s.exitCode === 0)) return true;
    } catch { /* an absent, unreadable or malformed artifact is not evidence */ }
  }
  return false;
}

// Only absent, pending or cancelled checks are waived; a failed check and an unreadable rollup keep their refusal.
// A failed check of either read is not waived either, also when the replaced-run rule drops it.
async function resolveCiFact({ firstRollup, config, repo, pr, headSha, baseRefName, cwd, env }: { firstRollup: Payload; config: Payload; repo: string; pr: number; headSha: string; baseRefName: string; cwd: string; env: Env }) {
  const { rollup, rawRollup, unfinishedRunIds } = await readCountedRollup({ repo, pr, headSha }, { env });
  let ciGreen = resolveCiGreenFromRollup(rollup);
  if (unfinishedRunIds.length > 0 && !ciGreen.green && deriveLoopCiStatusFromRollup(rollup).status === "pending") {
    ciGreen = { ...ciGreen, reason: `${ciGreen.reason}; workflow run ${unfinishedRunIds.join(", ")} at head ${headSha} is unfinished; recovery: wait for the run, or cancel it when it never starts` };
  }
  if (!ciGreen.green && config?.merge?.requireCi !== false && Array.isArray(rollup) && deriveLoopCiStatusFromRollup(rollup).status === "none") {
    const reason = `${ciGreen.reason}; for a repository without a CI workflow, set merge.requireCi: false and validation.mode: local in .devloops; merge.requireCi: false counts when the PR base branch holds it, and validation.mode: local counts when the default branch holds it`;
    return { ciGreen: { ...ciGreen, reason }, waived: false };
  }
  if (ciGreen.green || config?.merge?.requireCi !== false || !Array.isArray(rollup)
    || !["pending", "none"].includes(deriveLoopCiStatusFromRollup(rollup).status)
    || [firstRollup, rawRollup].some((read) => deriveLoopCiStatusFromRollup(read).status === "failure")) return { ciGreen, waived: false };
  if (await hasPassingValidationArtifact({ repo, pr, headSha, cwd })) return { ciGreen: { green: true, reason: null }, waived: true };
  const command = `dev-loops-run --repo-root <checkout> cli/index.mjs gate resolve-validation --profile auto --repo ${repo} --pr ${pr} --gate pre_approval_gate --head-sha ${headSha} --base ${shellQuote(baseRefName)}`;
  const reason = `${ciGreen.reason}; merge.requireCi is false and no passing local validation artifact exists for head ${headSha}; recovery: in a clean worktree at the head, run \`${command}\`, with validation.mode: local on the default branch, then call merge-pr again`;
  return { ciGreen: { ...ciGreen, reason }, waived: false };
}

// The approval the merge needs or used: a standing authorization, a human APPROVED review, or the
// head-pinned comment marker (the path to name when nothing satisfied the gate yet).
// --check without --human-approved-by: not a valid GitHub login, so no review or comment can match it.
const CHECK_NO_APPROVER = "(no approver)";

// The merge record comment. No line starts with the approval marker, so it never reads as an approval.
export function buildMergeRecordComment({ approvalVia, approvedBy, headSha, mergeClass }: { approvalVia?: string | null;approvedBy?: string; headSha: string; mergeClass: string | null }) {
  return `merge-pr record: merged head \`${headSha}\` (${mergeClass} merge); approvalVia \`${approvalVia}\`; approver \`${approvedBy}\`.`;
}

const POST_MERGE_COMMENT_TIMEOUT_MS = 60_000;
export async function defaultPostMergeComment({ repo, pr, body, env, timeoutMs = POST_MERGE_COMMENT_TIMEOUT_MS }: { repo: string; pr: number; body: string; env: Env; timeoutMs?: number }) {
  // The signal aborts the request at the bound, so a hung request cannot keep the CLI alive.
  await commentIssue({ repo, issue: pr, body }, { env, signal: AbortSignal.timeout(timeoutMs) });
}

// ADR 3892 as amended by ADR 4122, merge-preconditions.md item 17: a same-repository closing issue that holds a trusted deferral comment from this PR, while the PR body has a Non-goals reopen line naming it (a non-last slice that must not close it).
// A last slice (no reopen line) keeps its closing reference; the post-merge deferralFollowUp step records the deferred findings on the release issue.
// Returns the failure, or null.
async function resolveDeferralTargetClosingRefusal({ options, prView }: { options: MergePrOptions; prView: Payload }, env: Env): Promise<Failure | null> {
  const issues = (keepSameRepoClosingRefs(prView, options.repo).closingIssuesReferences ?? []).map((ref: Payload) =>ref?.number).filter(Number.isInteger);
  for (const issue of issues) {
    if (!prBodyReopensIssue(prView?.body, issue)) continue;
    const comments = await listIssueComments({ repo: options.repo, pr: issue }, { env }) as Payload[];
    const isTrusted = await resolveTrustedEvidencePredicate(comments, { env });
    if (!comments.filter(isTrusted).some((comment) => isDeferralCommentFromPr(comment?.body, { repo: options.repo, pr: options.pr }))) continue;
    const bodyCloses = closingRefs(prView?.body, options.repo).some((ref) => ref.repo === "" && ref.number === issue);
    return failure("deferral_target_closing", {
      reason: `issue ${issue} still closes with this PR and holds a deferral comment from it (source: ${bodyCloses ? "the PR body" : "a manual issue link"})`,
      recovery: `${bodyCloses ? `replace the closing reference with "Refs #${issue} [slice: <id>]" through edit-pr.mjs` : "remove the manual issue link"}, then run merge-pr again`,
      labelled: true,
    });
  }
  return null;
}

const HAND_BACK = "a subagent stops and hands back the merge-ready evidence, and the orchestrator merges";
const MERGE_OWNER_RECOVERY = `${HAND_BACK}. The main session reruns the merge as its own Bash command that names scripts/github/merge-pr.mjs (one command that runs the script twice, --check and then the merge, leaves the second run without a grant). That command is one plain command with literal arguments (no variable, substitution, glob, subshell or wrapper with options), and the run starts within 30 seconds of the hook run. When a main-session rerun refuses again, the Bash gate hook that writes grants is missing or older than this script: update or enable the dev-loops plugin, or run the merge in a terminal. Outside Claude Code and Pi, the operator runs the merge in a terminal`;
const MERGE_OWNER_DIR_RECOVERY = "remove <approval directory>/merge-owner or set it to mode 0700 (the default approval directory is ~/.config/dev-loops/merge-approvals), then rerun the merge from the main session";

// Returns the merge_owner_required refusal ({ reason, recovery }) or null. A spelling check in a hook cannot see every way a shell names
// this file, so the run itself requires the main session's grant. --check never refuses; it only spends the grant its command produced.
function resolveMergeOwnerRefusal(options: MergePrOptions, { env, now, consumeGrant, resolveCodexContext }: { env: Env; now: () => number; consumeGrant: typeof consumeMergeOwnerGrant; resolveCodexContext: typeof resolveNativeCodexContext }): Refusal | null {
  if (!isClaudeHarness(env) && !env[NATIVE_PI_SESSION_MARKER]) {
    if (options.check || resolveCodexContext({ env }).status !== "valid") return null;
    return { reason: "a native Codex child thread may not merge", recovery: HAND_BACK };
  }
  try {
    if (consumeGrant({ now: now() }) || options.check) return null;
  } catch (error) {
    if (options.check) return null;
    return { reason: `the merge-owner grant directory is unusable: ${error instanceof Error ? error.message : String(error)}`, recovery: MERGE_OWNER_DIR_RECOVERY };
  }
  return { reason: "no fresh main-session merge grant matches this command", recovery: MERGE_OWNER_RECOVERY };
}

/** The test seams of the merge. No GitHub client and no `gh` program: every GitHub call is a typed operation. */
export interface MergePrRuntime {
  env?: Env;
  cwd?: string;
  detectEvidence?: typeof defaultDetectEvidence;
  fetchHeadDeclaredKeys?: typeof fetchDeclaredKeys;
  loadConfig?: typeof loadDevLoopConfig;
  readDevloopsSource?: typeof readHeadDevloopsSource;
  detectInternalOnlyPr?: typeof detectInternalOnly;
  resolvePendingRetrospectives?: typeof defaultResolvePendingRetrospectives;
  postMergeSteps?: Partial<PostMergeSteps>;
  stderr?: { write: (text: string) => unknown };
  stdout?: { write: (text: string) => unknown };
  fetchPrHead?: typeof defaultFetchPrHead;
  detectOriginSlug?: typeof detectRepoSlug;
  evaluateAdrTripwire?: typeof defaultEvaluateAdrTripwire;
  readMergeDiff?: typeof defaultReadMergeDiff;
  checkOperatorPathCommits?: typeof resolveOperatorPathRefusal;
  isAncestor?: typeof defaultIsAncestor;
  mergeBase?: Parameters<typeof detectStableRelease>[0]["mergeBase"];
  computePatchId?: typeof defaultComputePatchId;
  postMergeComment?: typeof defaultPostMergeComment;
  checkpointDir?: string;
  sleep?: (ms: number) => Promise<unknown>;
  now?: () => number;
  gateEvidenceWait?: { intervalMs?: number; timeoutMs?: number };
  consumeGrant?: typeof consumeMergeOwnerGrant;
  resolveCodexContext?: typeof resolveNativeCodexContext;
}

export async function mergePr(options: MergePrOptions, runtime: MergePrRuntime = {}): Promise<Payload> {
  const {
    env = process.env,
    cwd = process.cwd(),
    detectEvidence = defaultDetectEvidence,
    fetchHeadDeclaredKeys = fetchDeclaredKeys,
    loadConfig = loadDevLoopConfig,
    readDevloopsSource = readHeadDevloopsSource,
    detectInternalOnlyPr = detectInternalOnly,
    resolvePendingRetrospectives = defaultResolvePendingRetrospectives,
    postMergeSteps = {},
    stderr = process.stderr,
    fetchPrHead = defaultFetchPrHead,
    detectOriginSlug = detectRepoSlug,
    evaluateAdrTripwire = defaultEvaluateAdrTripwire,
    readMergeDiff = defaultReadMergeDiff,
    checkOperatorPathCommits = resolveOperatorPathRefusal,
    isAncestor = defaultIsAncestor,
    mergeBase,
    computePatchId = defaultComputePatchId,
    postMergeComment = defaultPostMergeComment,
    checkpointDir = undefined,
    sleep = delay,
    now = Date.now,
    gateEvidenceWait = {},
    // The default consume reads process.env, where the approval-directory test override never applies.
    consumeGrant = consumeMergeOwnerGrant,
    resolveCodexContext = resolveNativeCodexContext,
  } = runtime;

  assertGithubWriteStubbedInTestMode(undefined, "pr merge", { env });

  // The one builder of a refusal; `main` prints `mergePrFailure` and the message.
  const mergeRefusal = (message: string, fields: object) =>Object.assign(new Error(message), { mergePrFailure: { ok: false, merged: false, repo: options.repo, pr: options.pr, ...fields } });
  // The recovery is its own field. It joins the reason in the message, and in the entry only when `entry` says so.
  const preconditionRefusal = (failed: Failure, fields: object, entry = { precondition: failed.precondition, reason: failed.reason }) => mergeRefusal(
    `Merge preconditions not satisfied: ${failed.precondition} (${withRecovery(failed)})`,
    { ...fields, failures: [entry], ...(failed.recovery ? { recovery: failed.recovery } : {}) },
  );

  // ADR 4242: the focus file is read first, also under --check, so a bad file refuses before any read or merge write.
  let focus = null;
  let rejected = new Set<string>();
  if (options.operatorFocusFile) {
    try {
      focus = await readOperatorFocusFile(options.operatorFocusFile);
      rejected = rejectedFingerprints(focus) as Set<string>;
    } catch (cause) {
      throw mergeRefusal(`merge refused: ${cause instanceof Error ? cause.message : String(cause)}`, {
        approvedBy: options.humanApprovedBy,
        recovery: `run dev-loops-run --repo-root <checkout> cli/index.mjs gate check-operator-focus --operator-focus-file ${shellQuote(options.operatorFocusFile)}, fix the file, then run merge-pr again`,
      });
    }
  }

  const ownerRefusal = resolveMergeOwnerRefusal(options, { env, now, consumeGrant, resolveCodexContext });
  if (ownerRefusal !== null) {
    const { reason, recovery } = ownerRefusal;
    throw mergeRefusal(`Merge preconditions not satisfied: merge_owner_required (${reason})`, {
      approvedBy: options.humanApprovedBy, failures: [{ precondition: "merge_owner_required", reason }], recovery,
    });
  }

  const readPrView = async (): Promise<Payload> => (await viewPr({ repo: options.repo, pr: options.pr, fields: PR_VIEW_FIELDS }, { env })).pr;
  const headOf = (view: Payload): string => {
    const sha = typeof view?.headRefOid === "string" && view.headRefOid.trim().length > 0 ? view.headRefOid.trim() : null;
    if (!sha) throw new Error("Invalid gh pr view payload: missing headRefOid");
    return sha;
  };
  let prView = await readPrView();
  let currentHeadSha = headOf(prView);
  const headFields = () => ({ headSha: currentHeadSha, approvedBy: options.humanApprovedBy });

  // A spike PR refuses first and alone (merge-preconditions.md item 15), so it runs before the config checks and again after a wait (the body can change during a wait).
  const spikeResult = () => {
    if (!hasSpikePrMarker(prView?.body)) return null;
    const reason = spikePrRefusal(options.pr);
    const refusal = preconditionRefusal(failure("spike_pr", { reason }), headFields());
    // --check exits 0 with the check-shaped result whenever the preconditions could be evaluated.
    if (options.check) return { ...refusal.mergePrFailure, check: true };
    throw refusal;
  };
  const spikeFirst = spikeResult();
  if (spikeFirst !== null) return spikeFirst;

  // The local config checks need no GitHub read, so they run before the wait and again once after the run-list resolution ends (the policy can change during a read or a wait).
  // loadAndCheckConfig sets both before the first read of them.
  let configLoad: Payload;
  let humanMergeOnly: boolean | undefined;
  const loadAndCheckConfig = async () => {
    // The repo config layers (`.devloops`, `.pi/dev-loop/defaults`) come from the base branch, never from the PR head checkout.
    const baseName = typeof prView?.baseRefName === "string" ? prView.baseRefName.trim() : "";
    if (baseName.length === 0) {
      throw mergeRefusal("merge refused: the PR base branch is unreadable", { ...headFields(), configError: true, recovery: `confirm that PR ${options.pr} of ${options.repo} reports a base branch, then call merge-pr again` });
    }
    const repoRootForConfig = resolveRepoRoot(cwd);
    const baseSource = readDevloopsSource(repoRootForConfig, `origin/${baseName}`);
    const defaultsSource = readDevloopsSource(repoRootForConfig, `origin/${baseName}`, ".pi/dev-loop/defaults");
    if (!baseSource?.ok || !defaultsSource?.ok) {
      throw mergeRefusal(`merge refused: the base .devloops or .pi/dev-loop/defaults could not be read from origin/${baseName} — run \`git fetch origin ${baseName}\` or fix the base .devloops or .pi/dev-loop/defaults, then call merge-pr again`, { ...headFields(), configError: true, recovery: `git fetch origin ${baseName}` });
    }
    configLoad = await loadConfig({ repoRoot: repoRootForConfig, devloopsOverride: { raw: baseSource.raw, path: baseSource.path }, defaultsOverride: { raw: defaultsSource.raw, path: defaultsSource.path } } as Parameters<typeof loadDevLoopConfig>[0]);

    // Fail closed on a config load/validation error: an unreadable `.devloops` is
    // the very file that would declare humanMergeOnly and drive fan-out-evidence
    // enforcement, so a fresh approval must not be able to merge past a config we
    // could not verify.
    if (Array.isArray(configLoad?.errors) && configLoad.errors.length > 0) {
      const detail = configLoad.errors.map((e: Payload) => `${e.layer === "merged" ? ".devloops or .pi/dev-loop/defaults" : e.path}: ${e.message}`).join("; ");
      const recovery = `fix the named file on branch ${baseName}, run \`git fetch origin ${baseName}\`, then call merge-pr again`;
      throw mergeRefusal(`merge refused: dev-loop config could not be loaded/validated (${configLoad.errors.length} error(s)): ${detail} — cannot verify humanMergeOnly or standing authorization; ${recovery}`, { ...headFields(), configError: true, recovery });
    }

    // Under autonomy.humanMergeOnly, merge is a fixed human-only action: the agent
    // must hand off and NOT run even this wrapper (merge-preconditions.md, the
    // humanMergeOnly section). Fail closed before any precondition/merge work.
    // --check is read-only, so it reports this as a failure instead of refusing.
    humanMergeOnly = resolveHumanMergeOnly(configLoad?.config);
    if (humanMergeOnly && !options.check) {
      throw mergeRefusal("merge refused: autonomy.humanMergeOnly is set — merge is a human-only action and the agent must hand off, not run the merge wrapper", { ...headFields(), humanMergeOnly: true });
    }
  };
  await loadAndCheckConfig();

  // The wait comes right after the first head read and the local checks, so every GitHub read below is taken after it (a wait can last minutes).
  // --check records the run state as a failure instead of refusing; a real run refuses before any other read.
  const gateRun = await resolveGateEvidenceRunRefusal(
    { repo: options.repo, headSha: currentHeadSha, check: options.check === true },
    { env, sleep, now, stderr, intervalMs: gateEvidenceWait.intervalMs ?? GATE_EVIDENCE_POLL_MS, timeoutMs: gateEvidenceWait.timeoutMs ?? GATE_EVIDENCE_TIMEOUT_MS },
  );
  let gateRefusal: GateRunRefusal | null = gateRun.refusal;
  // The facts read before the run list are stale after a wait, and a failed run is judged against a `gate-evidence` status read after the list.
  if (gateRun.waited || gateRefusal?.kind === "failed") {
    const readHeadSha = currentHeadSha;
    prView = await readPrView();
    currentHeadSha = headOf(prView);
    if (currentHeadSha !== readHeadSha) {
      gateRefusal = { kind: "head_changed", detail: `the head changed from ${readHeadSha} to ${currentHeadSha} while ${gateRun.waited ? "waiting for" : "reading"} the Gate evidence run` };
    }
    // The body can change while the run list or the wait lasts.
    const spikeAfterRead = spikeResult();
    if (spikeAfterRead !== null) return spikeAfterRead;
  }
  const gateEvidenceStatus = resolveNamedContextState(prView?.statusCheckRollup, LOOP_DERIVED_CI_CHECK_NAME);
  // A failed run does not refuse while the head's `gate-evidence` commit status is `success` (reconcile reports already-success).
  if (gateRefusal?.kind === "failed" && gateEvidenceStatus === "success") gateRefusal = null;
  const gateRunRecovery = gateRefusal === null ? null : gateEvidenceRunRecovery(gateRefusal, { repo: options.repo, pr: options.pr, statusState: gateEvidenceStatus });
  const gateRunFailure = gateRefusal === null ? null : failure("gate_evidence_run", { reason: gateRefusal.detail, recovery: gateRunRecovery! });
  // The entry holds the joined text, and the recovery field repeats the recovery.
  if (gateRunFailure !== null && !options.check) throw preconditionRefusal(gateRunFailure, headFields(), shown(gateRunFailure));

  const baseRefName = typeof prView?.baseRefName === "string" ? prView.baseRefName.trim() : "";
  const repoRoot = resolveRepoRoot(cwd);
  const refuseBaseNotIntegrated = (reason: string, classFields: object) => {
    throw preconditionRefusal(failure("base_not_integrated", { reason }), { ...headFields(), ...classFields });
  };
  const apiReviews = await listRestPrReviews({ repo: options.repo, pr: options.pr }, { env }) as Payload[];
  const rawReviews = apiReviews.map(toReviewFact);
  // The approval gate sees only submitted reviews, as gate evidence does: a PENDING draft never shadows an earlier APPROVED review.
  const submittedReviews = projectSubmittedReviewFacts(apiReviews);
  const comments = (await listIssueComments({ repo: options.repo, pr: options.pr }, { env }) as Payload[])
    .map((c: Payload) => ({ login: c?.user?.login ?? null, body: c?.body ?? "", type: c?.user?.type ?? null }));

  // The only base + PR-head fetch of the merge; the ADR tripwire, the secret scan and the ancestry check reuse it.
  const fetchReason = resolveBaseFetchRefusal({ options, baseRefName, headSha: currentHeadSha, repoRoot, fetchPrHead, detectOriginSlug });
  // The policy reloads once here, after the run-list resolution and the base fetch, so it reads the base the fetch just updated (ADR 0234 keeps the gate-evidence head read separate).
  await loadAndCheckConfig();
  const stableRelease = options.stableRelease === true
    || detectStableRelease({ repoRoot, base: `origin/${baseRefName}`, head: currentHeadSha, readSource: readDevloopsSource, mergeBase });
  // A patch-id approval marker counts only when the head contains the base tip (ADR 0279); any error leaves head-only matching.
  let currentPatchId = null;
  if (fetchReason === null) {
    try {
      if (isAncestor({ base: `origin/${baseRefName}`, head: currentHeadSha, repoRoot })) {
        currentPatchId = computePatchId({ base: `origin/${baseRefName}`, head: currentHeadSha, repoRoot });
      }
    } catch { currentPatchId = null; }
  }

  // The artifact is untrusted data bound to this head; a missing, expired or mismatched one yields [] and keeps the fail-closed result.
  const headDeclaredKeys = await fetchHeadDeclaredKeys({ repo: options.repo, pr: options.pr, headSha: currentHeadSha });
  const evidence = await detectEvidence({ repo: options.repo, pr: options.pr, env, cwd, baseRefName, readOnly: options.check === true, patchId: currentPatchId, headDeclaredKeys, headDeclaredKeysSha: currentHeadSha, operatorFocusFile: options.operatorFocusFile });
  if (!headDeclaredKeys?.length && Array.isArray(evidence.failures)) {
    const recovery = "recovery: when the head schema declares the key, rerun the head's pull_request Gate evidence run (gh run rerun <run-id>) or push a new commit, then call merge-pr again; otherwise remove the key from .devloops";
    evidence.failures = evidence.failures.map((f: unknown) =>(String(f).includes("config_load_failed") ? `${f}; ${recovery}` : f));
  }

  // The decision is null when the focus file changed between this run's read and the detector's read.
  const droppedActItems = (Array.isArray(evidence.droppedActFps) ? evidence.droppedActFps : [])
    .map((fingerprint: string) => ({ fingerprint, decision: (focus as Payload)?.items?.find((item: Payload) =>item.fingerprint === fingerprint)?.decision ?? null }));

  // A standing authorization is NOT established by config alone
  // (autonomy.humanMergeOnly:false authorizes nothing). The orchestrator asserts
  // a recorded standing authorization exists via --standing-authorization; the
  // config guard then only rejects the humanMergeOnly case (already handled
  // above). Absent the flag, a drain merge requires a fresh operator approval.
  const standingAuthorized = options.standingAuthorization === true && resolveEffectiveMergeAuthorizedFromLoad(true, configLoad);

  // Head race: the gate evidence is read by a separate `gh pr view` inside
  // detect-checkpoint-evidence. If a push landed between our head read and the
  // evidence read, the evidence is for a different head than the approval/title/
  // mergeable facts — fail closed so every head bump re-gates.
  const evidenceHeadMismatch = typeof evidence.currentHeadSha === "string"
    && evidence.currentHeadSha.length > 0
    && evidence.currentHeadSha !== currentHeadSha;

  // --lightweight counts only when the pre_approval_gate entry re-derived light dispatch from the merge-base diff (ADR 0026); otherwise, an unreadable entry included, the full cap applies.
  // A granted operator light track also sets scopeUnderThreshold, but such a PR is not light-dispatched (ADR 4190 decision 10).
  const lightEntry = evidence.preApprovalGateEntry;
  const lightDispatched = lightEntry?.executionMode === "inline_single_agent" && lightEntry.scopeUnderThreshold === true
    && lightEntry.lightTrack?.granted !== true;
  const lightweight = options.lightweight === true && lightDispatched;

  // Only a head without a current-head Copilot review needs a sanctioned
  // disposition, so the extra config/compare work runs only then.
  const rawConvergenceState = evaluateCopilotConvergence({ currentHeadSha, reviews: rawReviews }).state;
  // The next command after an unreadable review request or compare; it joins the copilot_convergence refusal.
  const recoveries = new Set<string>();
  const copilotAbsentReviewDisposition = rawConvergenceState === COPILOT_CONVERGENCE_STATE.NO_CURRENT_HEAD_REVIEW
    ? await resolveCopilotAbsentReviewDisposition(
      { repo: options.repo, pr: options.pr, currentHeadSha, rawReviews, config: configLoad?.config, draftGate: evidence.draftGate, lightweight, baseRefName, repoRoot },
      { env, detectInternalOnlyPr, checkpointDir, recoveries },
    )
    : null;
  // A current-head body finding clears through the same trusted
  // copilot-body-disposition record the loop and gate entry honor. The resolver
  // reads the same review list as the raw convergence state (no draft-gate
  // round reset), so it names the same current-head review the state judged.
  const copilotBodyDisposition = rawConvergenceState === COPILOT_CONVERGENCE_STATE.CURRENT_HEAD_FINDINGS
    ? (await resolveCurrentHeadBodyFeedback({
      repo: options.repo,
      pr: options.pr,
      headSha: currentHeadSha,
      reviewSummary: summarizeCopilotReviews(toSharedReviewShape(rawReviews), { headSha: currentHeadSha }),
    }, { env, cwd })).bodyDisposition
    : null;
  // The latest review decides: when a current-head review exists but the
  // latest submitted Copilot review sits on an earlier commit (Copilot reviewed
  // an older commit after the current head), judge that later review by the
  // shared predicate, as the loop does. The converged-once form applies:
  // the current head has its own review, so no delta is carried.
  const copilotLaterReviewRefusal = await resolveLaterCopilotReviewRefusal(
    { repo: options.repo, pr: options.pr, currentHeadSha, rawReviews, rawConvergenceState, draftGate: evidence.draftGate, effectiveCap: resolveEffectiveCopilotRoundCap(configLoad?.config ?? { version: 1 }, { lightweight }) },
    { env, detectInternalOnlyPr, checkpointDir, recoveries },
  );

  // A hook-marked approval comment counts only with a matching harness record (MERGE-ASK-APPROVAL, ADR 0315). An unmarked operator line passes through only when this machine holds no hook key (Pi path); once the key exists every approve-merge line needs its record (H1).
  const askApproval = filterAskApprovalComments({ comments, repo: options.repo, pr: Number(options.pr), currentHeadSha, currentPatchId, env });
  const approverAssumed = options.check === true && options.humanApprovedBy === undefined;
  const unresolvedChangesRequestedCount = countUnresolvedHumanChangesRequested(rawReviews);
  const ci = await resolveCiFact({ firstRollup: prView?.statusCheckRollup, config: configLoad?.config, repo: options.repo, pr: options.pr, headSha: currentHeadSha, baseRefName, cwd, env });
  const ciRequirementFields = ci.waived ? { ciRequirement: "waived_by_config" } : {};
  const verdict = evaluateMergePreconditions({
    // --check without an approver passes a sentinel isValidGithubLogin rejects, so no account can match it and the report names the approval still needed.
    humanApprovedBy: approverAssumed ? CHECK_NO_APPROVER : options.humanApprovedBy,
    mergeable: typeof prView?.mergeable === "string" ? prView.mergeable : null,
    mergeStateStatus: typeof prView?.mergeStateStatus === "string" ? prView.mergeStateStatus : null,
    ciGreen: ci.ciGreen,
    title: typeof prView?.title === "string" ? prView.title : null,
    gateEvidence: {
      ok: evidence.ok === true && !evidenceHeadMismatch,
      failures: evidenceHeadMismatch
        ? [...(evidence.failures ?? []), `gate evidence head ${evidence.currentHeadSha} does not match the current head ${currentHeadSha} (a push landed mid-check); re-run at the current head`]
        : evidence.failures,
    },
    sizeOutcome: evidence.sizeOutcome,
    touchesT1: evidence.touchesT1,
    unresolvedChangesRequestedCount,
    currentHeadSha,
    currentPatchId,
    reviews: submittedReviews,
    comments: askApproval.comments,
    standingAuthorized,
    stableRelease,
    copilotAbsentReviewDisposition,
    copilotBodyDisposition,
    copilotLaterReviewRefusal,
    // Null when workflow.requireRetrospective is unset/false: nothing is read then.
    retrospective: resolveWorkflowConfig(configLoad?.config, "requireRetrospective") === true
      // The verdict reads the pending list only; the reader types `recordedState` with a null.
      ? await resolvePendingRetrospectives({ config: configLoad.config, cwd, env }) as Payload
      : null,
  });

  // Where the composed cap is lower, a full-cap no-current-head-review refusal
  // names the cap source: the --lightweight remedy for a light-dispatched PR
  // merged without the flag, or the entry facts when the flag was ignored.
  const capConfig = configLoad?.config ?? { version: 1 };
  const capNoteApplies = !verdict.ok
    && verdict.copilotConvergenceState === COPILOT_CONVERGENCE_STATE.NO_CURRENT_HEAD_REVIEW
    && resolveEffectiveCopilotRoundCap(capConfig, { lightweight: true }) < resolveEffectiveCopilotRoundCap(capConfig);
  const lightweightNote = !capNoteApplies ? null
    : options.lightweight !== true && lightDispatched
      ? "This PR was light-dispatched: re-run merge-pr with --lightweight so the composed lightweight round cap applies"
      : options.lightweight === true && !lightDispatched
        ? `--lightweight was ignored and the full round cap applies: the pre_approval_gate entry ${lightEntry && typeof lightEntry === "object"
          ? lightEntry.lightTrack?.granted === true
            ? "carries a granted operator light track, which is not light dispatch"
            : `has executionMode ${JSON.stringify(lightEntry.executionMode ?? null)} and scopeUnderThreshold ${JSON.stringify(lightEntry.scopeUnderThreshold ?? null)}, not inline_single_agent under threshold`
          : "is missing or unreadable"}`
        : null;
  const projected = projectMergeApproval({
    verdict, askApproval, currentHeadSha, currentPatchId, evidence, evidenceHeadMismatch,
    stableRelease, unresolvedChangesRequestedCount, humanMergeOnly,
  } as Payload);
  const approval: Payload = projected.approval;
  const preconditionFailures = projected.failures;
  if (approval.codexRecovery && approval.sizeClass && prView?.state === "OPEN" && prView.isDraft === false && fetchReason === null) {
    approval.approvalHandoff = buildDecisionHandoff({
      repo: options.repo, pr: options.pr, operation: "merge", headSha: currentHeadSha, baseSha: prView.baseRefOid,
      patchId: currentPatchId, owner: options.humanApprovedBy, title: prView.title, sizeClass: approval.sizeClass,
      mergeClass: approval.mergeClass, recovery: approval.codexRecovery,
    });
  }
  // The verdict entries are already in their output shape.
  const convergenceNotes = [lightweightNote, ...recoveries].filter(Boolean);
  const failures = preconditionFailures.map((f) => (f.precondition === "copilot_convergence"
    ? { ...f, reason: [f.reason, ...convergenceNotes].join(". ") }
    : f));
  // Escalated with no head-pinned approval: name the class, the exact approval line and the size class.
  const refusalClassFields = verdict.mergeClass === MERGE_CLASS.ESCALATED
    ? approval
    : { mergeClass: approval.mergeClass, ...(approval.codexRecovery ? { codexRecovery: approval.codexRecovery } : {}),
      ...(approval.approvalHandoff ? { approvalHandoff: approval.approvalHandoff } : {}) };
  // --check collects this failure with the rest; a real run raises it after the verdict so an escalated refusal names the approval.
  if (fetchReason !== null && !options.check) refuseBaseNotIntegrated(fetchReason, refusalClassFields);
  const deferralClosing = await resolveDeferralTargetClosingRefusal({ options, prView }, env);

  const lateFacts: LateFacts = {
    baseRefName, headSha: currentHeadSha, repoRoot, env, body: typeof prView?.body === "string" ? prView.body : "",
    evaluateAdrTripwire, readMergeDiff, checkOperatorPathCommits, isAncestor,
    // The check writes the hook diff file, also under --check; the approval facts serve only a host without the hook key.
    operatorPathArgs: {
      base: `origin/${baseRefName}`, head: currentHeadSha, repoRoot, repo: options.repo, pr: Number(options.pr), env,
      approval: { approvedBy: options.humanApprovedBy, currentPatchId, reviews: submittedReviews, comments: askApproval.comments },
    },
  };

  if (options.check) {
    // Read-only: the same remaining steps run, and every failure is collected instead of stopping at the first.
    // The sentinel approver is not a failure: the report names the approval path instead.
    const checkFailures = failures.filter((f) => !(f.precondition === "human_approver" && approverAssumed));
    const report = (failed: Failure) => checkFailures.push(shown(failed));
    if (gateRunFailure !== null) report(gateRunFailure);
    // GitHub blocks the merge (required check or ruleset) even when the CI projection is green; --check cannot know which rule, so it must not report ok.
    if (classifyMergeability({ mergeStateStatus: prView?.mergeStateStatus }) === "blocked") report(failure("merge_state_blocked", { reason: "GitHub reports mergeStateStatus BLOCKED (a required check or ruleset is unmet)" }));
    if (deferralClosing !== null) report(deferralClosing);
    if (humanMergeOnly) report(failure("human_merge_only", { reason: "autonomy.humanMergeOnly is set — merge is a human-only action; the agent hands off and does not run the merge" }));
    if (fetchReason !== null) {
      report(failure("base_not_integrated", { reason: fetchReason }));
    } else {
      for (const [precondition, check] of LATE_CHECKS) {
        const refused = await check(lateFacts);
        if (refused !== null) report(failure(precondition, refused));
      }
    }
    return {
      ok: checkFailures.length === 0,
      check: true,
      merged: false,
      repo: options.repo,
      pr: options.pr,
      headSha: currentHeadSha,
      approvedBy: options.humanApprovedBy ?? null,
      ...approval,
      ...(humanMergeOnly ? { humanMergeOnly: true } : {}),
      approverAssumed,
      approvalVia: verdict.approvalVia,
      approvalMatch: verdict.approvalMatch,
      failures: checkFailures,
      copilotConvergenceState: verdict.copilotConvergenceState,
      copilotDisposition: verdict.copilotDisposition,
      droppedActItems,
      ...ciRequirementFields,
    };
  }

  if (!verdict.ok) {
    throw mergeRefusal(`Merge preconditions not satisfied: ${failures.map((f) => `${f.precondition} (${f.reason})`).join("; ")}`, {
      ...headFields(),
      ...refusalClassFields,
      failures,
      copilotConvergenceState: verdict.copilotConvergenceState,
      copilotDisposition: verdict.copilotDisposition,
      copilotCarriedConvergence: copilotAbsentReviewDisposition?.carriedConvergence ?? null,
      copilotBodyDisposition: verdict.copilotBodyDisposition,
    });
  }

  if (deferralClosing !== null) throw preconditionRefusal(deferralClosing, { ...headFields(), mergeClass: verdict.mergeClass }, shown(deferralClosing));

  for (const [precondition, check] of LATE_CHECKS) {
    const refused = await check(lateFacts);
    if (refused !== null) throw preconditionRefusal(failure(precondition, refused), { ...headFields(), mergeClass: verdict.mergeClass });
  }
  // The id must still match origin/<base> after the earlier steps.
  // Any patch-id in play (the detector accepts any trusted login's marker, so a head match by the named approver does not exempt it).
  if (currentPatchId !== null) {
    let refreshedPatchId = null;
    try { refreshedPatchId = computePatchId({ base: `origin/${baseRefName}`, head: currentHeadSha, repoRoot }); } catch { /* fail closed below */ }
    if (refreshedPatchId !== currentPatchId) {
      if (askApproval.codexRecovery) {
        const reason = refreshedPatchId === null
          ? "Could not recompute the current patch ID. Restore and fetch the base and head refs, then rerun the approval preflight before asking for consent."
          : "The patch ID changed after verification. Rerun the approval preflight on the current head and patch ID before asking for consent.";
        refuseBaseNotIntegrated(reason, { mergeClass: verdict.mergeClass });
      }
      refuseBaseNotIntegrated(`the patch-id of origin/${baseRefName}...${currentHeadSha} changed after the approval was matched (the base moved); MERGE-ASK-APPROVAL recovery: ask the approval question again with the new head and patch-id that merge-pr --check prints, then re-run (a typed approve merge line works only on a machine without the hook key)`, { mergeClass: verdict.mergeClass });
    }
  }

  // A required `gate-evidence` context blocks the merge, and GitHub's text never names it (ADR 0076).
  // Without the workflow there is no run to re-fire.
  const gateEvidenceRecovery = () => {
    const state = resolveNamedContextState(prView?.statusCheckRollup, LOOP_DERIVED_CI_CHECK_NAME);
    if (gateRun.noWorkflow || state === "success") return undefined;
    return `the required \`${LOOP_DERIVED_CI_CHECK_NAME}\` context is ${state} at head ${currentHeadSha}; this required check needs a COMPLETED Gate-evidence run, so run \`dev-loops-run --repo-root <checkout> scripts/github/reconcile-gate-evidence-status.mjs --repo ${options.repo} --pr ${options.pr}\` (it re-runs the Gate-evidence run when the evidence is satisfied; when it reports no-run-to-refire, start a new run with a gate-verdict event for the head, the lost-run recovery in skills/docs/merge-preconditions.md; when it reports evidence-not-satisfied-fail-closed, run merge-pr with --check and fix the other failures it lists), then call merge-pr again (see ADR 0043 / the reporter split in ADR 0076)`;
  };

  // The REST merge lets a token that may bypass a branch rule merge past it, so the state is read again directly before the write.
  // Only a clean state merges; a failed or incomplete read refuses.
  let mergeStateError = "";
  const readMergeability = async () => {
    let mergeState: Payload = null;
    try {
      mergeState = (await viewPr({ repo: options.repo, pr: options.pr, fields: "mergeable,mergeStateStatus" }, { env })).pr;
    } catch (error) {
      mergeStateError = `: ${error instanceof Error ? error.message : String(error)}`;
    }
    return mergeState?.mergeStateStatus ? classifyMergeability(mergeState) : "unknown";
  };
  const mergeability = await readMergeability();
  if (mergeability !== "clean") {
    const baseRefresh = `run \`dev-loops-run --repo-root <lane worktree> scripts/loop/refresh-pr-base.mjs --repo ${options.repo} --pr ${options.pr}\`, pass the gate round at the new head, then run merge-pr again`;
    const [precondition, refusal]: [string, Refusal] = mergeability === "blocked"
      ? ["merge_state_blocked", { reason: "GitHub reports mergeStateStatus BLOCKED (a required check or ruleset is unmet)", recovery: gateEvidenceRecovery() ?? "satisfy the required check, review or ruleset that GitHub names on the PR page, then run merge-pr again" }]
      : mergeability === "behind"
        ? ["merge_state_behind", { reason: `GitHub reports mergeStateStatus BEHIND (head ${currentHeadSha} is behind ${baseRefName})`, recovery: baseRefresh }]
        : mergeability === "conflict"
          ? ["merge_state_conflict", { reason: "GitHub reports a merge conflict", recovery: baseRefresh }]
          : ["merge_state_unreadable", { reason: `the merge state of the PR could not be read${mergeStateError}`, recovery: "wait until GitHub reports the merge state, then run merge-pr again" }];
    throw preconditionRefusal(failure(precondition, refusal), { ...headFields(), mergeClass: verdict.mergeClass });
  }

  // All preconditions satisfied — perform the merge. NEVER a tag or publish.
  // The write carries the head every precondition was checked against, so a push in between merges nothing.
  const outcome = await mergePullRequest({ repo: options.repo, pr: options.pr, method: options.method, sha: currentHeadSha }, { env }).catch((error) => {
    // A rate limit refuses the write itself, so nothing merged.
    if (error?.code !== "RATE_LIMITED") throw error;
    const recovery: string = error.recovery ?? "run merge-pr again after the rate limit resets";
    // An error with its own recovery already names it in the message.
    throw mergeRefusal(`the merge of PR #${options.pr} was refused: ${withRecovery({ reason: error.message, recovery: error.recovery ? undefined : recovery })}`, { ...headFields(), recovery });
  });
  if (outcome.result === "rejected") {
    let recovery;
    // GitHub answers a protection rule with 405; 401, 403 and 451 are no statement about a required check.
    // A 405 has other causes too, so the gate-evidence recovery is named only when the state now reads blocked.
    const again = outcome.reason !== "conflict" && (outcome.error as { status?: number }).status === 405 ? await readMergeability() : null;
    if (outcome.reason === "conflict" || again === "unknown") recovery = "run merge-pr again; it reads the head and the gates again";
    else if (again === "blocked") recovery = gateEvidenceRecovery();
    throw mergeRefusal(`the merge of PR #${options.pr} was refused: ${withRecovery({ reason: outcome.error.message, recovery })}`, { ...headFields(), ...(recovery ? { recovery } : {}) });
  }
  // Only `confirmed` counts as merged.
  if (outcome.result !== "confirmed") {
    // `merged: null`: GitHub may have merged, and the read after the lost answer did not show it.
    const branch = typeof prView?.headRefName === "string" && prView.headRefName ? shellQuote(prView.headRefName) : "<head branch>";
    const tool = "dev-loops-run --repo-root <main checkout> scripts/loop/";
    const recovery = `read the state of PR #${options.pr}; when it is not MERGED, run merge-pr again; when it is MERGED, run the later steps by hand: fast-forward the main checkout (commands in the Post-merge section of skills/docs/merge-preconditions.md), post the deferred findings of its closing issue on the release issue with scripts/github/comment-issue.mjs (deferral follow-up), run \`${tool}run-post-merge-actions.mjs --repo-root <main checkout> --pr ${options.pr}\`, then run \`${tool}cleanup-worktree.mjs --repo-root <main checkout> --branch ${branch} --head-sha ${currentHeadSha}\``;
    const detail = "error" in outcome ? outcome.error.message : `the write answered ${outcome.result}`;
    throw mergeRefusal(`the merge of PR #${options.pr} is unknown: ${detail}; ${recovery}`, { ...headFields(), merged: null, recovery });
  }
  const mergeCommit = outcome.data.sha;

  // Only a confirmed merge reaches the post-merge steps. Record the merge on stderr first: the actions
  // step can outlast a caller's tool timeout, and a killed process must still leave the merge visible.
  stderr.write(`merge-pr: merged ${options.repo}#${options.pr} (merge commit ${mergeCommit ?? "unknown"}); running post-merge steps\n`);
  // Merge record on the PR: fail-soft, never changes ok, merged or the exit code.
  try {
    await postMergeComment({
      repo: options.repo, pr: options.pr, env,
      body: buildMergeRecordComment({ approvalVia: verdict.approvalVia, approvedBy: options.humanApprovedBy, headSha: currentHeadSha, mergeClass: verdict.mergeClass }),
    });
  } catch (error) {
    stderr.write(`merge-pr: merge record comment failed: ${error instanceof Error ? error.message : String(error)}\n`);
  }
  const headRefName = typeof prView?.headRefName === "string" && prView.headRefName.trim().length > 0 ? prView.headRefName.trim() : null;
  const closingIssues = (keepSameRepoClosingRefs(prView, options.repo)?.closingIssuesReferences ?? []).map((ref: Payload) =>ref?.number).filter(Number.isInteger);
  const postMerge = await runPostMergeSteps(
    { mainCheckout: resolveMainWorktreeRoot(cwd), cwd, repo: options.repo, pr: options.pr, branch: headRefName, headSha: currentHeadSha, closingIssues, env, rejected, cleanupWorktree },
    postMergeSteps,
  );

  return {
    ok: true,
    merged: true,
    mergeCommit,
    approvedBy: options.humanApprovedBy,
    mergeClass: verdict.mergeClass,
    approvalVia: verdict.approvalVia,
    approvalMatch: verdict.approvalMatch,
    approveMergeLine: approval.approveMergeLine,
    method: options.method,
    repo: options.repo,
    pr: options.pr,
    headSha: currentHeadSha,
    copilotConvergenceState: verdict.copilotConvergenceState,
    copilotDisposition: verdict.copilotDisposition,
    copilotCarriedConvergence: copilotAbsentReviewDisposition?.carriedConvergence ?? null,
    copilotBodyDisposition: verdict.copilotBodyDisposition,
    droppedActItems,
    postMerge,
    ...ciRequirementFields,
  };
}

export async function main(argv = process.argv.slice(2), runtime: MergePrRuntime = {}) {
  const stdout = runtime.stdout ?? process.stdout;
  const stderr = runtime.stderr ?? process.stderr;
  let options: MergePrOptions;
  try {
    options = parseMergePrCliArgs(argv);
  } catch (error) {
    stderr.write(`${formatCliError(error, { usage: USAGE })}\n`);
    return 1;
  }
  if (options.help) {
    stdout.write(`${USAGE}\n`);
    return 0;
  }
  const preflightError = preflightJqFilter(options.jq, { stderr }) ?? preflightFieldsSpec(options.fields, { jq: options.jq, silent: options.silent, stderr });
  if (preflightError !== undefined) return preflightError;
  try {
    const result = await mergePr(options, runtime);
    // --check exits 0 whenever the preconditions could be evaluated; ok:false in the JSON carries the failures.
    return emitResult(result, { jq: options.jq, silent: options.silent, fields: options.fields, stdout, stderr, ok: options.check ? true : result.ok !== false });
  } catch (error) {
    const refused = error as { mergePrFailure?: object; message?: string } | null;
    if (refused?.mergePrFailure) {
      stderr.write(`${JSON.stringify({ ...refused.mergePrFailure, error: refused.message })}\n`);
      return 1;
    }
    stderr.write(`${JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) })}\n`);
    return 1;
  }
}

if (isDirectCliRun(import.meta.url)) {
  loadCommentTrustConfigOrExit(undefined, () => parseMergePrCliArgs(process.argv.slice(2)).help === true);
  process.exitCode = await main();
}
