#!/usr/bin/env node
import { parseArgs } from "node:util";
import { exec, execFile, execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { defaultComputePatchId } from "./_patch-id.mjs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildParseError, formatCliError, isCopilotLogin, isDirectCliRun } from "../_core-helpers.mjs";
import { parsePrNumber, requireTokenValue, runChild as defaultRunChild, shellQuote } from "../_cli-primitives.mjs";
import { detectRepoSlug, parseRepoSlug, repoSlugEquals } from "@dev-loops/core/github/repo-slug";
import { ghJson as defaultGhJson } from "@dev-loops/core/github/gh";
import { loadDevLoopConfig, resolveClassifyRules, resolveEffectiveCopilotRoundCap, resolveEffectiveMergeAuthorizedFromLoad, resolveHumanMergeOnly, resolveWorkflowConfig } from "@dev-loops/core/config";
import { countUnresolvedHumanChangesRequested } from "@dev-loops/core/loop/size-budget-merge-gate";
import { readFile } from "node:fs/promises";
import { resolveLedgerCheckouts, resolveMainWorktreeRoot, resolveRepoRoot } from "../loop/_repo-root-resolver.mjs";
import { buildGateArtifactPath } from "./_gate-artifact-paths.mjs";
import { readCountedRollup } from "./observe-head-ci.mjs";
import { deriveLoopCiStatusFromRollup, resolveNamedContextState, LOOP_DERIVED_CI_CHECK_NAME } from "@dev-loops/core/loop/copilot-ci-status";
import { cleanupWorktree } from "../loop/cleanup-worktree.mjs";
import { realpathNearestExisting } from "@dev-loops/core/loop/worktree-guard";
import { syncMainCheckout, MAIN_CHECKOUT_FF_MERGE_TIMEOUT_MS, POST_MERGE_ACTIONS_TIMEOUT_MS } from "@dev-loops/core/loop/main-checkout-ff";
import {
  evaluateMergePreconditions,
  projectMergeApproval,
  evaluateCopilotConvergence,
  resolveCiGreenFromRollup,
  isValidGithubLogin,
  COPILOT_CONVERGENCE_STATE,
  COPILOT_ABSENT_REVIEW_DISPOSITION,
  MERGE_CLASS,
  toReviewFact,
  projectSubmittedReviewFacts,
} from "@dev-loops/core/loop/merge-approval";
import { consumeMergeOwnerGrant, filterAskApprovalComments } from "@dev-loops/core/github/ask-merge-approval";
import { isClaudeHarness, NATIVE_PI_SESSION_MARKER, resolveNativeCodexContext } from "@dev-loops/core/loop/run-context";
import { buildDecisionHandoff } from "./_signed-decision-handoff.mjs";
import { summarizeCopilotReviews, resolveDraftGateRoundResetMs } from "@dev-loops/core/github/copilot-helpers";
import { isCopilotReviewObservableViaGraphql } from "./request-copilot-review.mjs";
import { getLastCopilotReview, getLastCopilotReviewHeadSha, fetchDeltaChangedFiles, resolveCarriedConvergence } from "../loop/_copilot-convergence-carry.mjs";
import { resolveCurrentHeadBodyFeedback } from "./_copilot-body-disposition.mjs";
import { detectPostConvergenceSignificantChange } from "../loop/_post-convergence-change.mjs";
import { detectInternalOnly } from "../loop/detect-internal-only-pr.mjs";
import { readRequestNotObservable } from "../loop/_unobservable-review-request-record.mjs";
import { assertGithubWriteStubbedInTestMode } from "@dev-loops/core/github/test-mode-write-guard";
import { flattenPaginatedSlurp } from "./post-gate-findings.mjs";
import { readHeadDevloopsSource } from "./detect-checkpoint-evidence.mjs";
import { detectStableRelease } from "./_merge-stable-release.mjs";
import { resolvePendingRetrospectives as defaultResolvePendingRetrospectives } from "../loop/resolve-dev-loop-startup.mjs";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken, preflightFieldsSpec, preflightJqFilter } from "../lib/jq-output.mjs";
import { evaluateAdrTripwire as defaultEvaluateAdrTripwire } from "../loop/check-adr-tripwire.mjs";
import { defaultFetchOrigin } from "../loop/standing-authorization.mjs";
import { hasSpikePrMarker, spikePrRefusal } from "./_spike-pr-marker.mjs";
import { resolveOperatorPathRefusal } from "./_operator-path-commits.mjs";
import { scanDiffText } from "@dev-loops/core/security/secret-scan";
import { fetchHeadDeclaredKeys as unboundedFetchHeadDeclaredKeys } from "./fetch-head-declared-keys.mjs";
import { ghAsync } from "@dev-loops/core/github/gh-call-log";
import { promisify } from "node:util";
import { loadCommentTrustConfigOrExit } from "./_comment-trust-config.mjs";
import { DEFERRED_SUMMARY_MARKER, LISTED_FINGERPRINT_RE, isDeferralCommentFromPr, resolveTrustedEvidencePredicate } from "./_gate-finding-surface.mjs";
import { commentIssue as coreCommentIssue, keepSameRepoClosingRefs } from "@dev-loops/core/github/issue-ops";
import { closingRefs, prBodyReopensIssue } from "../loop/_slice-linkage.mjs";
import { readOperatorFocusFile, rejectedFingerprints } from "../loop/_operator-focus.mjs";
import { LOGICAL_COLUMN, loadStateColumnMap, syncBoardStatus } from "@dev-loops/core/loop/queue-board-sync";

const VALID_METHODS = new Set(["squash", "merge", "rebase"]);

const HEAD_KEYS_FETCH_TIMEOUT_MS = 60_000;
const execFileAsync = promisify(execFile);

// A timeout kills the child and throws; the fetcher turns that into [] (fail closed).
export const boundedHeadKeysExec = async (file, args, timeout = HEAD_KEYS_FETCH_TIMEOUT_MS) => {
  const options = { encoding: "buffer", maxBuffer: 1024 * 1024, timeout };
  return (await (file === "gh" ? ghAsync(args, options) : execFileAsync(file, args, options))).stdout;
};
const defaultFetchHeadDeclaredKeys = (opts) => unboundedFetchHeadDeclaredKeys({ ...opts, exec: boundedHeadKeysExec });

// A boolean flag token: bare (`--flag`) is true; an explicit inline value
// (`--flag=false`/`=0`/`=no`) is honored so an explicit disable is never read as
// enabled. `=true`/`=1`/`=yes` (and any other value) resolve true.
function flagValueTrue(token) {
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
  evidence run of the head, one gh run list per 15 s; the caller's tool timeout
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
  changes neither this script nor a .claude/hooks/ path, when a signed hook diff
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

export function parseMergePrCliArgs(argv) {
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
  const options = { help: false, repo: undefined, pr: undefined, humanApprovedBy: undefined, method: "squash", stableRelease: false, standingAuthorization: false, lightweight: false, check: false, operatorFocusFile: undefined };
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
const DETECT_EVIDENCE_PATH = fileURLToPath(new URL("./detect-checkpoint-evidence.mjs", import.meta.url));
export function buildDetectEvidenceArgv({ repo, pr, baseRefName, readOnly, patchId, headDeclaredKeys, headDeclaredKeysSha, operatorFocusFile }) {
  // ADR 0234: head-declared keys are untrusted data; the detector binds them to the head SHA and only widens what the trusted schema tolerates.
  const keys = Array.isArray(headDeclaredKeys) && headDeclaredKeys.length > 0 && headDeclaredKeysSha
    ? [`--head-declared-keys=${JSON.stringify({ declaredKeys: headDeclaredKeys })}`, `--head-declared-keys-sha=${headDeclaredKeysSha}`]
    : [];
  return [DETECT_EVIDENCE_PATH, "--repo", repo, "--pr", String(pr), ...(baseRefName ? ["--base-ref-name", baseRefName] : []), ...(readOnly ? ["--read-only"] : []), ...(patchId ? ["--patch-id", patchId] : []), ...(operatorFocusFile ? ["--operator-focus-file", operatorFocusFile] : []), ...keys];
}
function defaultDetectEvidence({ repo, pr, env, cwd, baseRefName, readOnly, patchId, headDeclaredKeys, headDeclaredKeysSha, operatorFocusFile }) {
  return new Promise((resolve) => {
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
          preApprovalGateEntry: (Array.isArray(parsed?.fanoutEnforcement?.gates) ? parsed.fanoutEnforcement.gates : []).find((g) => g?.name === "pre_approval_gate") ?? null,
        });
      },
    );
  });
}

// Resolve the sanctioned disposition that lets a head WITHOUT a current-head
// Copilot review converge, in order: the Copilot gate is disabled (cap 0);
// converged-once (the loop's shared predicate finds the
// latest Copilot review converged on an earlier head, whatever the delta);
// the round cap is exhausted (round-cap clean fallback); Copilot is unavailable (the
// per-head unobservable-request record reached its threshold and no review is
// outstanding: copilot_unavailable); last, an internal-only PR
// (the loop's reviewMode internal_only, which skips the Copilot cycle) maps
// to copilot_gate_disabled. Returns `{ kind, headSha }` pinned to the current
// head, plus `carriedConvergence` (the source review and its commit) for
// converged_once, or null (copilot_convergence then
// refuses).
async function resolveCopilotAbsentReviewDisposition({ repo, pr, currentHeadSha, rawReviews, config, draftGate, lightweight, baseRefName, repoRoot }, runtime) {
  const pinned = (kind) => ({ kind, headSha: currentHeadSha });
  const cap = resolveEffectiveCopilotRoundCap(config ?? { version: 1 }, { lightweight });
  if (cap === 0) return pinned(COPILOT_ABSENT_REVIEW_DISPOSITION.COPILOT_GATE_DISABLED);
  const reviews = toSharedReviewShape(rawReviews);
  // A missing draftGate means no round reset (the permissive direction); it only occurs when evidence is unreadable, which already fails gate_evidence.
  const { completedCopilotReviewRounds } = summarizeCopilotReviews(reviews, {
    headSha: currentHeadSha,
    draftGateResetAtMs: resolveDraftGateRoundResetMs({ draftGate, currentHeadSha }),
  });
  // The request status is checked separately, with merge-side fail-closed reads.
  const carried = await resolveCarriedConvergence(
    { repo, pr, currentHeadSha, prData: { reviews }, copilotReviewRequestStatus: "none", copilotReviewRoundCount: completedCopilotReviewRounds, effectiveCap: cap },
    runtime,
  );
  if (carried.carried && !(await isCopilotReviewOutstanding({ repo, pr, currentHeadSha, rawReviews }, runtime))) {
    const { source, sourceReviewId, sourceHeadSha, bodyDisposition } = carried;
    return { ...pinned(COPILOT_ABSENT_REVIEW_DISPOSITION.CONVERGED_ONCE), carriedConvergence: { source, sourceReviewId, sourceHeadSha, bodyDisposition } };
  }
  const lastReviewedHead = getLastCopilotReviewHeadSha({ reviews });
  const lastReviewConverged = lastReviewedHead !== null && lastReviewedHead !== currentHeadSha
    && evaluateCopilotConvergence({ currentHeadSha: lastReviewedHead, reviews }).state === COPILOT_CONVERGENCE_STATE.CURRENT_HEAD_CLEAN;
  // ADR 0012: at the cap, a significant change after a converged review opens a
  // new cycle regardless of the spent cap. A fix pushed after a findings review
  // keeps the fallback.
  if (completedCopilotReviewRounds >= cap
    && (!lastReviewConverged || !(await hasSignificantChangeSinceLastReview({ repo, pr, currentHeadSha, reviews, rules: resolveClassifyRules(config) }, runtime)))) {
    return pinned(COPILOT_ABSENT_REVIEW_DISPOSITION.ROUND_CAP_CLEAN_FALLBACK);
  }
  // Copilot accepted review requests on this head, or on an earlier head carried
  // to it across a base-only merge, that never became observable (the loop's
  // copilot_unavailable); no review can ever land on it. A request
  // that became observable later is a normal round, so an outstanding review refuses.
  if (await readRequestNotObservable({ repo, pr, headSha: currentHeadSha, baseRef: baseRefName ? `origin/${baseRefName}` : null, repoRoot }, { checkpointDir: runtime.checkpointDir })
    && !(await isCopilotReviewOutstanding({ repo, pr, currentHeadSha, rawReviews }, runtime))) {
    return pinned(COPILOT_ABSENT_REVIEW_DISPOSITION.COPILOT_UNAVAILABLE);
  }
  return (await isInternalOnlyPr({ repo, pr, patterns: config?.internalPathPatterns }, runtime)) ? pinned(COPILOT_ABSENT_REVIEW_DISPOSITION.COPILOT_GATE_DISABLED) : null;
}

// Returns a copilot_convergence refusal reason when a current-head Copilot
// review exists but the latest submitted Copilot review sits on an earlier
// commit and is not converged by the shared predicate, or is converged while a
// Copilot review is outstanding on the current head; null otherwise.
async function resolveLaterCopilotReviewRefusal({ repo, pr, currentHeadSha, rawReviews, rawConvergenceState, effectiveCap, draftGate }, runtime) {
  if (rawConvergenceState === null || rawConvergenceState === COPILOT_CONVERGENCE_STATE.NO_CURRENT_HEAD_REVIEW) return null;
  const prData = { reviews: toSharedReviewShape(rawReviews) };
  const latestHead = getLastCopilotReviewHeadSha(prData);
  if (latestHead === null || latestHead === currentHeadSha) return null;
  const carried = await resolveCarriedConvergence({ repo, pr, currentHeadSha, prData, copilotReviewRequestStatus: "none", copilotReviewRoundCount: summarizeCopilotReviews(prData.reviews, { headSha: currentHeadSha, draftGateResetAtMs: resolveDraftGateRoundResetMs({ draftGate, currentHeadSha }) }).completedCopilotReviewRounds, effectiveCap }, runtime);
  const later = `a later Copilot review ${getLastCopilotReview(prData)?.id ?? "(unknown id)"} on an earlier commit (${latestHead})`;
  if (!carried.carried) return `${later} is not converged and supersedes the current-head review: ${carried.reason}`;
  // The carry reads the request status as "none"; check it here with the fail-closed reads.
  return (await isCopilotReviewOutstanding({ repo, pr, currentHeadSha, rawReviews }, runtime))
    ? `${later} is converged, but a Copilot review is outstanding on the current head`
    : null;
}

// The shared loop helpers read the GraphQL review shape (`id` is the review's
// node id, the id a copilot-body-disposition record names).
function toSharedReviewShape(rawReviews) {
  return rawReviews.map((r) => ({ ...r, author: { login: r.login }, submittedAt: r.submitted_at }));
}

// The loop's round-cap new-cycle rule, reusing its shared significance helper.
// That helper fails open on an unreadable compare; here an untrusted delta
// counts as significant (fail closed). Trust follows the shared compare
// contract of fetchDeltaChangedFiles (linear "ahead", no rename/copy, below the
// files page cap, a files array whose every entry names a file), replayed
// over the helper's own compare result.
async function hasSignificantChangeSinceLastReview({ repo, pr, currentHeadSha, reviews, rules }, { env, ghCommand, runChild }) {
  let compareReadable = false;
  const probe = async (cmd, args, childEnv) => {
    const result = await runChild(cmd, args, childEnv);
    compareReadable = (await fetchDeltaChangedFiles({ repo, base: "", head: currentHeadSha }, { env, ghCommand, runChild: async () => result })) !== null;
    return result;
  };
  try {
    const significant = await detectPostConvergenceSignificantChange(
      // ponytail: changedFiles only feeds the helper's "PR has files" guard; a PR at merge has files.
      { repo, pr, currentHeadSha, reviews, changedFiles: [currentHeadSha], roundCapReached: true, regularCopilotRounds: true, rules },
      { env, ghCommand, runChild: probe },
    );
    return significant || !compareReadable;
  } catch {
    return true;
  }
}

// A PENDING Copilot review on the current head or a live Copilot review request
// means a review is outstanding. REST goes blind once a request turns into an
// in-progress review, so the GraphQL reviewRequests/review-node probe is also
// consulted. That probe is fail-soft (an error reads as "not observed"); here an
// unobservable GraphQL state or any read failure counts as outstanding.
async function isCopilotReviewOutstanding({ repo, pr, currentHeadSha, rawReviews }, { env, ghCommand, runChild, ghJson }) {
  if (rawReviews.some((r) => isCopilotLogin(r.login) && String(r.state).toUpperCase() === "PENDING" && r.commit_id === currentHeadSha)) return true;
  try {
    const requested = await ghJson(["api", `repos/${repo}/pulls/${pr}/requested_reviewers`], { env, ghCommand, runChild });
    if (!Array.isArray(requested?.users) || requested.users.some((u) => isCopilotLogin(u?.login))) return true;
    let observable = false;
    const probe = async (cmd, args, childEnv) => {
      const result = await runChild(cmd, args, childEnv);
      try {
        const pull = JSON.parse(result.stdout)?.data?.repository?.pullRequest;
        observable = result.code === 0 && Array.isArray(pull?.reviewRequests?.nodes) && Array.isArray(pull?.reviews?.nodes);
      } catch { observable = false; }
      return result;
    };
    const seen = await isCopilotReviewObservableViaGraphql({ repo, pr, headSha: currentHeadSha }, { env, ghCommand, runChild: probe });
    return seen || !observable;
  } catch {
    return true;
  }
}

// Internal-only needs two agreeing verdicts: the detector's own verdict (the
// rule the loop uses to skip Copilot) AND a match against the
// internalPathPatterns of the config merge-pr loaded for its own repo root.
// A disagreement, no patterns, an invalid pattern, no files, or a detection
// error fails closed.
async function isInternalOnlyPr({ repo, pr, patterns }, { env, ghCommand, runChild, detectInternalOnlyPr }) {
  if (!Array.isArray(patterns) || patterns.length === 0) return false;
  try {
    const matchers = patterns.map((p) => new RegExp(p));
    const result = await detectInternalOnlyPr({ repo, pr }, { env, ghCommand, runChild });
    if (result?.ok !== true || result.internalOnly !== true) return false;
    const files = Array.isArray(result.files) ? result.files : [];
    return files.length > 0 && files.every((f) => matchers.some((r) => r.test(f)));
  } catch {
    return false;
  }
}

export const defaultFetchPrHead = ({ pr, baseRefName, repoRoot }, exec) => {
  // An explicit destination refspec updates the checked ref even when remote.origin.fetch excludes the base.
  defaultFetchOrigin(`+refs/heads/${baseRefName}:refs/remotes/origin/${baseRefName}`, { repoRoot }, exec);
  defaultFetchOrigin(`pull/${pr}/head`, { repoRoot }, exec);
};

// Returns an adr_tripwire refusal reason, or null when the tripwire passes.
// Uses the origin/<base> and PR head already fetched at the top of the merge; any evaluator error is a refusal (fail closed).
async function resolveAdrTripwireRefusal({ baseRefName, body, headSha, repoRoot, env, evaluateAdrTripwire }) {
  try {
    const result = await evaluateAdrTripwire({ base: `origin/${baseRefName}`, head: headSha, prBody: body, repoRoot, env });
    return result.outcome === "pass" ? null : `the ADR tripwire blocks at head ${headSha}: ${(result.reasons ?? []).join(" ")}`;
  } catch (error) {
    return `the ADR tripwire could not be evaluated (unevaluable): ${error instanceof Error ? error.message : String(error)}`;
  }
}

export function defaultReadMergeDiff({ base, head, repoRoot }) {
  return execFileSync("git", ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--text", "-U1000000", `${base}...${head}`], { cwd: repoRoot, env: scrubGitEnv(process.env), encoding: "utf8", maxBuffer: 512 * 1024 * 1024 });
}

const SECRET_SCAN_EXITS = 'remove the credential and rotate it, or add a same-line "secret-scan:allow <reason>" marker for a public value';

// Returns a secret_scan refusal reason, or null when origin/<base>...<head> adds no hit.
// Reuses the fetch at the top of the merge; a read or scan error is a refusal (fail closed).
async function resolveSecretScanRefusal({ baseRefName, headSha, repoRoot, readMergeDiff }) {
  try {
    const result = await scanDiffText(await readMergeDiff({ base: `origin/${baseRefName}`, head: headSha, repoRoot }));
    if (result.ok) return null;
    const hits = result.findings.map((f) => `${f.file}:${f.line ?? "line unknown"} ${f.ruleId}`).join(", ");
    return `secret scan hit in origin/${baseRefName}...${headSha}: ${hits}; ${SECRET_SCAN_EXITS}`;
  } catch (error) {
    return `the secret scan could not run: ${error instanceof Error ? error.message : String(error)}; ${SECRET_SCAN_EXITS}`;
  }
}

export function defaultIsAncestor({ base, head, repoRoot }) {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", base, head], { cwd: repoRoot, env: scrubGitEnv(process.env), stdio: "ignore" });
    return true;
  } catch (error) {
    if (error?.status === 1) return false;
    throw error;
  }
}

export { defaultComputePatchId };

const couldNotVerify = (baseRefName, error) => `could not verify that the head contains origin/${baseRefName || "<base>"}: ${error instanceof Error ? error.message : String(error)}`;

// The single base + PR-head fetch of the merge. Returns a base_not_integrated refusal reason, or null.
// Any unreadable ref, origin mismatch or fetch error is a refusal (fail closed).
function resolveBaseFetchRefusal({ options, baseRefName, headSha, repoRoot, fetchPrHead, detectOriginSlug }) {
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

// Pure ancestry check against the already-fetched origin/<base> (no fetch). Returns a refusal reason, or null.
function resolveBaseNotIntegratedRefusal({ baseRefName, headSha, repoRoot, isAncestor }) {
  try {
    if (isAncestor({ base: `origin/${baseRefName}`, head: headSha, repoRoot })) return null;
    return `head ${headSha} does not contain origin/${baseRefName} (GATE-EXEC-BASE-REFRESH); merge origin/${baseRefName} into the branch, push, and re-run the gate round at the new head`;
  } catch (error) {
    return couldNotVerify(baseRefName, error);
  }
}

const POST_MERGE_ACTIONS_PATH = fileURLToPath(new URL("../loop/run-post-merge-actions.mjs", import.meta.url));
const SELF_PATH = fileURLToPath(import.meta.url);

// Every post-merge git call targets the main checkout the origin check validated.
const scrubGitEnv = (env) => ({ ...env, GIT_DIR: undefined, GIT_WORK_TREE: undefined });

// merge.requireCi:false (MERGE-PRECOND-REQUIRED item 2): the identity and pass checks of the artifact reuse in
// resolve-validation. The lane worktree writes the file, so every linked checkout is read and one passing copy is enough.
async function hasPassingValidationArtifact({ repo, pr, headSha, cwd }) {
  const relPath = buildGateArtifactPath({ repo, pr, gate: "pre_approval_gate", headSha, suffix: ".validation.json" });
  for (const root of resolveLedgerCheckouts(cwd)) {
    try {
      const a = JSON.parse(await readFile(path.resolve(root, relPath), "utf8"));
      // run-gate-validation.mjs writes this path without `profile`; only a resolve-validation artifact counts.
      if (typeof a.profile === "string" && a.ok === true && a.allPassed === true && a.repo === repo && a.pr === pr && String(a.headSha).toLowerCase() === headSha.toLowerCase()
        && a.suites.length > 0 && a.suites.every((s) => s.exitCode === 0)) return true;
    } catch { /* an absent, unreadable or malformed artifact is not evidence */ }
  }
  return false;
}

// Only absent, pending or cancelled checks are waived; a failed check and an unreadable rollup keep their refusal.
// A failed check of either read is not waived either, also when the replaced-run rule drops it.
async function resolveCiFact({ firstRollup, config, repo, pr, headSha, baseRefName, cwd, env, ghCommand, runChild }) {
  const { rollup, rawRollup, unfinishedRunIds } = await readCountedRollup({ repo, pr, headSha }, { env, ghCommand, runChild });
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

async function defaultFastForward({ mainCheckout, env }) {
  const run = (command) => new Promise((resolve) => {
    exec(command, { cwd: mainCheckout, env: scrubGitEnv(env), timeout: MAIN_CHECKOUT_FF_MERGE_TIMEOUT_MS }, (error, stdout, stderr) => {
      resolve(error ? { ok: false, reason: String(stderr || error.message).trim() } : { ok: true, stdout });
    });
  });
  return syncMainCheckout(mainCheckout, run);
}

function defaultWorktreeCleanup({ mainCheckout, cwd, branch, headSha }) {
  if (!branch) return { ok: true, removed: null, reason: "skipped: the merged PR reported no head branch" };
  return cleanupWorktree({ repoRoot: mainCheckout, branch, headSha, protectedPaths: [cwd, SELF_PATH], deleteMergedBranch: true });
}

// The runner prints nothing when the repo declares no postMerge.actions, so
// empty stdout is an empty result. A non-zero exit with a JSON result (a
// failed action) is still that result.
function defaultPostMergeActions({ mainCheckout, pr, env }) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [POST_MERGE_ACTIONS_PATH, "--repo-root", mainCheckout, "--pr", String(pr)],
      { cwd: mainCheckout, env: scrubGitEnv(env), timeout: POST_MERGE_ACTIONS_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (!stdout.trim()) {
          resolve(error ? { ok: false, results: [], reason: String(stderr || error.message).trim() } : { ok: true, results: [] });
          return;
        }
        try {
          resolve(JSON.parse(stdout));
        } catch {
          resolve({ ok: false, results: [], reason: `unreadable post-merge actions output: ${stdout.trim().slice(0, 200)}` });
        }
      },
    );
  });
}

// Moves each same-repo closing issue, or the PR when it closes none, to the Done column. syncBoardStatus
// is fail-open: a board failure comes back as a skipped result with its reason and is never thrown. A
// missed move is repaired by the next startup self-heal or `queue reconcile`, which read the merged state
// from GitHub, so no record of it is kept. The step has one 60 s deadline: each gh call is killed at
// the time left, and no call starts after the deadline, so a hung Projects call cannot keep the CLI
// alive. Every backoff retry is refused, because its wait plus its timeout would end at or after the deadline.
// Accepted residual (operator decision, 2026-12-12): a gh call that waits for a gh-throttle slot can
// start after the deadline; it then runs for at most the time that was left when it was called.
const BOARD_MOVE_TIMEOUT_MS = 60_000;
async function defaultBoardMove({ mainCheckout, repo, pr, closingIssues, env, runChild }) {
  const done = loadStateColumnMap(mainCheckout).columnNames[LOGICAL_COLUMN.DONE];
  const deadline = Date.now() + BOARD_MOVE_TIMEOUT_MS;
  const timedRunChild = (command, args, childEnv, stdinText, opts) => {
    if (Date.now() >= deadline) throw new Error(`board move deadline of ${BOARD_MOVE_TIMEOUT_MS} ms passed`);
    const timeoutMs = Math.max(1, deadline - Date.now());
    // The gh backoff waits at least 30 s and a retry reuses this timeout, so every retry would end at or after the deadline.
    const sleep = () => Promise.reject(new Error(`gh rate limit or transport failure: the backoff retry would end after the board move deadline of ${BOARD_MOVE_TIMEOUT_MS} ms`));
    return runChild(command, args, childEnv, stdinText, { ...opts, sleep, timeoutMs });
  };
  const results = [];
  for (const target of closingIssues.length > 0 ? closingIssues : [pr]) {
    results.push({ target, ...await syncBoardStatus(repo, mainCheckout, target, done, env, { runChild: timedRunChild, log: () => {} }) });
  }
  return { ok: true, results };
}

const FOLLOW_UP_LINK_MARKER = "<!-- dev-loops:deferral-follow-up-link -->";
const FOLLOW_UP_MARKER = "<!-- dev-loops:deferral-follow-up -->";
// ADR 4122, ADR 4362: the last slice PR closes its issue at merge, so the deferred gate findings that sit on that issue are recorded on the release issue of its milestone.
// Issue N is the closing issue holding a trusted deferral comment from this PR. The bullets are the trusted deferral bullets on N posted after the newest trusted link comment, deduplicated by fingerprint.
// The release issue is the one open issue (not a PR) in N's milestone titled exactly `Release <milestone title>`.
// The link comment on N is the replacement record: it ends the bullet window, so a reopened issue that closes again records no duplicate. A failure after the release-issue comment keeps it and names it in the recovery.
// ADR 4242: `rejected` holds the fingerprints the operator rejected in the focus file passed to merge-pr; their bullets are not recorded.
// ADR 4137: a trusted `deferral-resolved` comment on the closing issue names deferred findings that a later change fixed; their bullets are not recorded.
const DEFERRAL_RESOLVED_MARKER = "<!-- dev-loops:deferral-resolved -->";
export async function runDeferralFollowUp({ repo, pr, closingIssues, env, ghCommand = "gh", runChild, ghJson, rejected = new Set() }) {
  const skipped = (reason, recovery = null) => ({ ok: true, releaseIssue: null, comment: null, reason: `skipped: ${reason}`, recovery });
  let droppedRejected = false;
  let droppedResolved = false;
  let releaseIssue = null;
  let comment = null;
  let issue = null;
  try {
    const bullets = [];
    for (const candidate of closingIssues) {
      const comments = flattenPaginatedSlurp(await ghJson(["api", "--paginate", "--slurp", `repos/${repo}/issues/${candidate}/comments?per_page=100`], { env, ghCommand, runChild }));
      const isTrusted = await resolveTrustedEvidencePredicate(comments, { env, ghCommand, runChild });
      const trusted = comments.filter((comment) => isTrusted(comment) && typeof comment?.body === "string");
      if (!trusted.some((comment) => isDeferralCommentFromPr(comment.body, { repo, pr }))) continue;
      issue = candidate;
      const cutoff = Math.max(0, ...trusted.filter((comment) => comment.body.startsWith(FOLLOW_UP_LINK_MARKER)).map((comment) => Date.parse(comment.created_at) || 0));
      const windowed = trusted.filter((c) => (Date.parse(c.created_at) || 0) > cutoff);
      const resolved = new Set(windowed.filter((c) => c.body.startsWith(DEFERRAL_RESOLVED_MARKER)).flatMap((c) => [...c.body.matchAll(LISTED_FINGERPRINT_RE)].map((m) => m[1])));
      const seen = new Set();
      for (const comment of windowed.filter((c) => c.body.startsWith(DEFERRED_SUMMARY_MARKER))) {
        // A bullet runs from its fingerprint line to the next bullet or the end of the comment, so a multi-line summary stays whole.
        const matches = [...comment.body.matchAll(LISTED_FINGERPRINT_RE)];
        matches.forEach((match, i) => {
          if (seen.has(match[1])) return;
          seen.add(match[1]);
          if (resolved.has(match[1])) { droppedResolved = true; return; }
          if (rejected.has(match[1])) { droppedRejected = true; return; }
          bullets.push(comment.body.slice(match.index, matches[i + 1]?.index).trimEnd());
        });
      }
      break;
    }
    if (issue === null) return skipped("no closing issue holds a trusted deferral comment from this PR");
    if (bullets.length === 0 && droppedResolved) return skipped(`every remaining deferred finding on issue ${issue} is resolved or rejected by the operator`);
    if (bullets.length === 0 && droppedRejected) return skipped(`the operator rejected every remaining deferred finding on issue ${issue}`);
    if (bullets.length === 0) return skipped(`no deferred finding on issue ${issue} is newer than its last follow-up link comment`);

    const milestone = (await ghJson(["api", `repos/${repo}/issues/${issue}`], { env, ghCommand, runChild }))?.milestone;
    const manual = (target) => `post the deferral bullets of issue ${issue} on ${target} with scripts/github/comment-issue.mjs (first line ${FOLLOW_UP_MARKER}), then post the link comment on issue ${issue} (first line ${FOLLOW_UP_LINK_MARKER}); the combined retro also reads them on issue ${issue}`;
    if (!milestone?.title) return skipped(`issue ${issue} has no milestone`, manual("the release issue of milestone <title>"));
    const title = `Release ${milestone.title}`;
    const open = flattenPaginatedSlurp(await ghJson(["api", "--paginate", "--slurp", `repos/${repo}/issues?milestone=${milestone.number}&state=open&per_page=100`], { env, ghCommand, runChild }));
    const matches = open.filter((entry) => !entry?.pull_request && entry?.title === title);
    if (matches.length !== 1) return skipped(`milestone ${milestone.title} holds ${matches.length} open issues titled "${title}"`, manual(`the release issue of milestone ${milestone.title}`));
    releaseIssue = matches[0].number;
    const prUrl = `https://github.com/${repo}/pull/${pr}`;
    const issueUrl = `https://github.com/${repo}/issues/${issue}`;
    ({ commentUrl: comment } = await coreCommentIssue({ repo, issue: releaseIssue, body: [FOLLOW_UP_MARKER, `Deferred gate findings from ${prUrl}, which closed ${issueUrl}:`, "", ...bullets].join("\n") }, { env, ghCommand, run: runChild }));
    await coreCommentIssue({ repo, issue, body: `${FOLLOW_UP_LINK_MARKER}\nDeferred gate findings recorded on ${comment} when ${prUrl} closed this issue.` }, { env, ghCommand, run: runChild });
    return { ok: true, releaseIssue, comment, reason: null, recovery: null };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    // A failed post can still have landed, so a resolved release issue is checked before a manual repost.
    const check = releaseIssue === null ? "" : `check release issue ${releaseIssue} for a ${FOLLOW_UP_MARKER} comment that names https://github.com/${repo}/pull/${pr}; if none exists, `;
    const link = releaseIssue === null ? ", then" : "; in both cases";
    const recovery = comment === null
      ? `${check}post the deferral bullets of issue ${issue ?? "<closing issue>"} on the release issue ${releaseIssue ?? "<release issue>"} with scripts/github/comment-issue.mjs (first line ${FOLLOW_UP_MARKER})${link} post the link comment on issue ${issue ?? "<closing issue>"} (first line ${FOLLOW_UP_LINK_MARKER})`
      : `the release-issue comment ${comment} exists; post the link comment on issue ${issue} (first line ${FOLLOW_UP_LINK_MARKER})`;
    return { ok: false, releaseIssue, comment, reason, recovery };
  }
}

const DEFAULT_POST_MERGE_STEPS = {
  fastForward: defaultFastForward,
  worktreeCleanup: defaultWorktreeCleanup,
  deferralFollowUp: (context) => runDeferralFollowUp(context),
  board: defaultBoardMove,
  actions: defaultPostMergeActions,
};

// Result shape of a skipped (ok true) or thrown (ok false) step.
const STEP_RESULT = {
  fastForward: (reason) => ({ status: "skipped", reason }),
  worktreeCleanup: (reason, ok) => ({ ok, removed: null, reason }),
  deferralFollowUp: (reason, ok) => ({ ok, releaseIssue: null, comment: null, reason, recovery: null }),
  board: (reason, ok) => ({ ok, results: [], reason }),
  actions: (reason, ok) => ({ ok, results: [], reason }),
};

// The configured origin URL, read before any insteadOf rewrite, names the repo.
// Only its trailing owner/name path is compared, so SSH host aliases and
// GitHub Enterprise hosts match too.
function originMismatchReason({ mainCheckout, repo, env }) {
  let slug = null;
  try {
    const url = execFileSync("git", ["config", "--get", "remote.origin.url"], {
      cwd: mainCheckout, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
      env: scrubGitEnv(env),
    }).trim();
    const seg = url.match(/([^/:]+)\/([^/]+?)(?:\.git)?\/?$/);
    slug = seg ? `${seg[1]}/${seg[2]}` : null;
  } catch { /* no origin or not a git repo: slug stays null */ }
  if (slug === null) return `skipped: the main checkout ${mainCheckout} has no readable origin remote to match --repo ${repo}`;
  if (!repoSlugEquals(slug, repo)) return `skipped: the main checkout ${mainCheckout} has origin ${slug}, not --repo ${repo}`;
  return null;
}

// In test mode the default steps only touch a main checkout under the OS tmp dir.
function testModeSkipReason(mainCheckout) {
  if (process.env.NODE_ENV !== "test") return null;
  const tmp = realpathNearestExisting(tmpdir());
  if (realpathNearestExisting(mainCheckout).startsWith(tmp + path.sep)) return null;
  return `skipped: test mode and the main checkout ${mainCheckout} is outside ${tmp}`;
}

// Post-merge steps, in the harness hooks' order: fast-forward the main
// checkout, remove the merged branch's linked worktree, record the deferred
// findings on the release issue (ADR 4122, ADR 4362), move the board card to
// Done, run the repo's postMerge.actions. Each step receives { mainCheckout, cwd,
// repo, pr, branch, headSha, closingIssues, env, ghCommand, ghJson, runChild, rejected } and resolves its own result; a thrown step is recorded as a
// failed result, so every step is fail-soft and independent of the others.
// No step runs when the main checkout's origin is not --repo. In test mode a
// default (non-injected) step also refuses a main checkout outside the tmp dir.
async function runPostMergeSteps(context, injected = {}) {
  const steps = { ...DEFAULT_POST_MERGE_STEPS, ...injected };
  const originSkip = originMismatchReason(context);
  const testModeSkip = testModeSkipReason(context.mainCheckout);
  const result = {};
  for (const name of ["fastForward", "worktreeCleanup", "deferralFollowUp", "board", "actions"]) {
    const skip = originSkip ?? (name in injected ? null : testModeSkip);
    if (skip !== null) {
      result[name] = STEP_RESULT[name](skip, true);
      continue;
    }
    try {
      result[name] = await steps[name](context);
    } catch (error) {
      result[name] = STEP_RESULT[name](error instanceof Error ? error.message : String(error), false);
    }
  }
  return result;
}

// The approval the merge needs or used: a standing authorization, a human APPROVED review, or the
// head-pinned comment marker (the path to name when nothing satisfied the gate yet).
// --check without --human-approved-by: not a valid GitHub login, so no review or comment can match it.
const CHECK_NO_APPROVER = "(no approver)";

// The merge record comment. No line starts with the approval marker, so it never reads as an approval.
export function buildMergeRecordComment({ approvalVia, approvedBy, headSha, mergeClass }) {
  return `merge-pr record: merged head \`${headSha}\` (${mergeClass} merge); approvalVia \`${approvalVia}\`; approver \`${approvedBy}\`.`;
}

const POST_MERGE_COMMENT_TIMEOUT_MS = 60_000;
export async function defaultPostMergeComment({ repo, pr, body, env, ghCommand, runChild, timeoutMs = POST_MERGE_COMMENT_TIMEOUT_MS }) {
  // runChild kills the gh child at the bound, so a hung request cannot keep the CLI alive.
  const result = await runChild(ghCommand, ["pr", "comment", String(pr), "--repo", repo, "--body", body], env, undefined, { timeoutMs });
  if (!result || result.code !== 0) throw new Error(String(result?.stderr ?? "").trim() || (result?.timedOut ? "gh pr comment timed out" : "gh pr comment returned no result"));
}

const GATE_EVIDENCE_WORKFLOW = "gate-evidence.yml";
const GATE_EVIDENCE_POLL_MS = 15_000;
// 540 s: the caller's tool timeout (the Bash tool allows 600 s at most) must cover the wait plus the rest of the merge.
const GATE_EVIDENCE_TIMEOUT_MS = 540_000;
const GATE_EVIDENCE_MIN_READ_MS = 5_000;
const GATE_EVIDENCE_OK_CONCLUSIONS = new Set(["success", "neutral", "skipped"]);

// Reads the Gate evidence runs of the head with one `gh run list` per poll and waits (wall-clock deadline) while any run is
// queued or in progress. A cancelled run never decides: cancellation order follows concurrency-group join order and
// createdAt ties at one second, so only the newest (highest id) NON-cancelled completed run can refuse. When every run is
// cancelled or none exists there is no refusal. A refusal of kind `failed` is one the caller drops when the
// head's `gate-evidence` commit status is `success` (reconcile reports already-success; a failed detector job or a
// cancelled newer run can sit next to a success status). A run that concluded success can still have posted a failure
// status: branch protection blocks it at `gh pr merge`.
// shortcut: issue_comment-triggered runs carry the default-branch SHA, so `--commit <head>` never lists them and they are
// not waited on; upgrade by listing without --commit only if that read stays one call per poll.
// `check` reads once and never sleeps. Each `gh run list` child is killed at the remaining deadline, so a hung read ends in a
// timeout refusal. Returns { refusal: { kind: "failed"|"active", runId?, conclusion?, detail }|null, waited: boolean }.
async function resolveGateEvidenceRunRefusal({ repo, pr, headSha, check }, { env, ghCommand, runChild, ghJson, sleep, now, intervalMs, timeoutMs, stderr }) {
  const deadline = now() + timeoutMs;
  const readRuns = async () => {
    let runs;
    try {
      runs = await ghJson(
        ["run", "list", "--repo", repo, "--workflow", GATE_EVIDENCE_WORKFLOW, "--commit", headSha, "--limit", "100", "--json", "databaseId,status,conclusion"],
        // The last poll starts at the deadline, so it keeps a usable bound (never longer than the whole wait).
        { env, ghCommand, runChild, label: "gh run list", timeoutMs: Math.max(deadline - now(), Math.min(GATE_EVIDENCE_MIN_READ_MS, timeoutMs)) },
      );
    } catch (error) {
      // A repo without the workflow has no Gate evidence run to wait for; every other error stays fail-closed.
      if (/HTTP 404: workflow .* not found on the default branch/.test(String(error?.message ?? ""))) return null;
      if (error?.code === "GH_TIMEOUT") return GATE_EVIDENCE_READ_TIMED_OUT;
      throw error;
    }
    if (!Array.isArray(runs)) throw new Error("gh run list returned a non-array payload");
    return runs;
  };
  const newestFirst = (a, b) => Number(b?.databaseId) - Number(a?.databaseId);
  let waited = false;
  let lastActiveId = null;
  for (;;) {
    const runs = await readRuns();
    if (runs === null) return { refusal: null, waited };
    if (runs === GATE_EVIDENCE_READ_TIMED_OUT) {
      return { refusal: { kind: "active", runId: lastActiveId ?? undefined, detail: `the Gate evidence run read for head ${headSha} timed out after ${Math.round(timeoutMs / 1000)}s${lastActiveId === null ? "" : ` (last active run ${lastActiveId})`}` }, waited };
    }
    // A missing status counts as active-unknown: it waits until the deadline, then refuses with that status named.
    const active = runs.filter((r) => r?.status !== "completed").sort(newestFirst)[0];
    if (active === undefined) {
      const decided = runs.filter((r) => r?.conclusion !== "cancelled").sort(newestFirst)[0];
      if (decided === undefined || GATE_EVIDENCE_OK_CONCLUSIONS.has(decided.conclusion)) return { refusal: null, waited };
      return { refusal: { kind: "failed", runId: decided.databaseId, conclusion: decided.conclusion ?? "unknown", detail: `the newest non-cancelled Gate evidence run ${decided.databaseId} for head ${headSha} completed as ${decided.conclusion ?? "unknown"}` }, waited };
    }
    lastActiveId = active.databaseId;
    const status = typeof active.status === "string" && active.status.length > 0 ? active.status : "an unknown status";
    // Refuse when the next poll would start after the deadline, so a read with latency never runs past the wait.
    if (check || now() + intervalMs > deadline) {
      return { refusal: { kind: "active", runId: active.databaseId, detail: `Gate evidence run ${active.databaseId} for head ${headSha} is still ${status}${check ? " (--check does not wait)" : ` after ${Math.round(timeoutMs / 1000)}s`}` }, waited };
    }
    if (!waited) stderr?.write?.(`merge-pr: waiting for Gate evidence run ${active.databaseId} (up to ${Math.round(timeoutMs / 1000)}s)\n`);
    waited = true;
    await sleep(intervalMs);
  }
}

const GATE_EVIDENCE_READ_TIMED_OUT = Symbol("gate-evidence-read-timed-out");

// The one next action of a gate_evidence_run refusal; the refusal reason and the `recovery` field carry this same text.
// `statusState` is the head's `gate-evidence` commit status: reconcile takes the run id only from that status, so with none
// it has no run to re-fire and the refusal names the failed run itself.
function gateEvidenceRunRecovery(refusal, { repo, pr, statusState }) {
  if (refusal.kind === "head_changed") return "call merge-pr again to re-gate the new head";
  if (refusal.kind === "active") return refusal.runId === undefined ? "call merge-pr again" : "wait for it to complete, then call merge-pr again";
  if (statusState === "none") {
    // GitHub rejects a rerun of a startup_failure run, and the approve endpoint covers public-fork runs only.
    const newRun = "start a new run with a gate-verdict event for the head (the lost-run recovery in skills/docs/merge-preconditions.md)";
    let act = `rerun it with \`gh run rerun ${refusal.runId} --repo ${repo}\``;
    if (refusal.conclusion === "startup_failure") act = `the run cannot be rerun, so ${newRun}`;
    else if (refusal.conclusion === "action_required") act = `approve a public-fork run with \`gh api -X POST repos/${repo}/actions/runs/${refusal.runId}/approve\`, or otherwise ${newRun}`;
    return `${act}, then call merge-pr again (the head has no gate-evidence status, so reconcile has no run to re-fire)`;
  }
  return `run \`dev-loops-run --repo-root <checkout> scripts/github/reconcile-gate-evidence-status.mjs --repo ${repo} --pr ${pr}\` (it re-fires the run when the evidence is satisfied; when it reports evidence-not-satisfied-fail-closed, run merge-pr with --check and fix the other failures it lists), then call merge-pr again`;
}

// ADR 3892 as amended by ADR 4122, merge-preconditions.md item 17: a same-repository closing issue that holds a trusted deferral comment from this PR, while the PR body has a Non-goals reopen line naming it (a non-last slice that must not close it).
// A last slice (no reopen line) keeps its closing reference; the post-merge deferralFollowUp step records the deferred findings on the release issue.
// Returns the refusal reason, or null.
async function resolveDeferralTargetClosingRefusal({ options, prView }, { env, ghCommand, runChild, ghJson }) {
  const issues = (keepSameRepoClosingRefs(prView, options.repo).closingIssuesReferences ?? []).map((ref) => ref?.number).filter(Number.isInteger);
  for (const issue of issues) {
    if (!prBodyReopensIssue(prView?.body, issue)) continue;
    const comments = flattenPaginatedSlurp(await ghJson(
      ["api", "--paginate", "--slurp", `repos/${options.repo}/issues/${issue}/comments?per_page=100`],
      { env, ghCommand, runChild },
    ));
    const isTrusted = await resolveTrustedEvidencePredicate(comments, { env, ghCommand, runChild });
    if (!comments.filter(isTrusted).some((comment) => isDeferralCommentFromPr(comment?.body, { repo: options.repo, pr: options.pr }))) continue;
    const bodyCloses = closingRefs(prView?.body, options.repo).some((ref) => ref.repo === "" && ref.number === issue);
    return `issue ${issue} still closes with this PR and holds a deferral comment from it (source: ${bodyCloses ? "the PR body" : "a manual issue link"}); recovery: ${bodyCloses ? `replace the closing reference with "Refs #${issue} [slice: <id>]" through edit-pr.mjs` : "remove the manual issue link"}, then run merge-pr again`;
  }
  return null;
}

const HAND_BACK = "a subagent stops and hands back the merge-ready evidence, and the orchestrator merges";
const MERGE_OWNER_RECOVERY = `${HAND_BACK}. The main session reruns the merge as its own Bash command that names scripts/github/merge-pr.mjs (one command that runs the script twice, --check and then the merge, leaves the second run without a grant). That command is one plain command with literal arguments (no variable, substitution, glob, subshell or wrapper with options), and the run starts within 30 seconds of the hook run. When a main-session rerun refuses again, the Bash gate hook that writes grants is missing or older than this script: update or enable the dev-loops plugin, or run the merge in a terminal. Outside Claude Code and Pi, the operator runs the merge in a terminal`;
const MERGE_OWNER_DIR_RECOVERY = "remove <approval directory>/merge-owner or set it to mode 0700 (the default approval directory is ~/.config/dev-loops/merge-approvals), then rerun the merge from the main session";

// Returns the merge_owner_required refusal ({ reason, recovery }) or null. A spelling check in a hook cannot see every way a shell names
// this file, so the run itself requires the main session's grant. --check never refuses; it only spends the grant its command produced.
function resolveMergeOwnerRefusal(options, { env, now, consumeGrant, resolveCodexContext }) {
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

export async function mergePr(options, runtime = {}) {
  const {
    env = process.env,
    ghCommand = "gh",
    cwd = process.cwd(),
    ghJson = defaultGhJson,
    runChild = defaultRunChild,
    detectEvidence = defaultDetectEvidence,
    fetchHeadDeclaredKeys = defaultFetchHeadDeclaredKeys,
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

  assertGithubWriteStubbedInTestMode(runChild, "pr merge", { env });

  // ADR 4242: the focus file is read first, also under --check, so a bad file refuses before any read or merge write.
  let focus = null;
  let rejected = new Set();
  if (options.operatorFocusFile) {
    try {
      focus = await readOperatorFocusFile(options.operatorFocusFile);
      rejected = rejectedFingerprints(focus);
    } catch (cause) {
      const error = new Error(`merge refused: ${cause instanceof Error ? cause.message : String(cause)}`);
      error.mergePrFailure = {
        ok: false, merged: false, repo: options.repo, pr: options.pr, approvedBy: options.humanApprovedBy,
        recovery: `run dev-loops-run --repo-root <checkout> cli/index.mjs gate check-operator-focus --operator-focus-file ${shellQuote(options.operatorFocusFile)}, fix the file, then run merge-pr again`,
      };
      throw error;
    }
  }

  const ownerRefusal = resolveMergeOwnerRefusal(options, { env, now, consumeGrant, resolveCodexContext });
  if (ownerRefusal !== null) {
    const { reason, recovery } = ownerRefusal;
    const error = new Error(`Merge preconditions not satisfied: merge_owner_required (${reason})`);
    error.mergePrFailure = {
      ok: false, merged: false, repo: options.repo, pr: options.pr, approvedBy: options.humanApprovedBy,
      failures: [{ precondition: "merge_owner_required", reason }], recovery,
    };
    throw error;
  }

  const readPrView = () => ghJson(
    ["pr", "view", String(options.pr), "--repo", options.repo, "--json", "mergeable,mergeStateStatus,title,headRefOid,headRefName,baseRefOid,baseRefName,isDraft,state,body,url,statusCheckRollup,closingIssuesReferences"],
    { env, ghCommand, runChild },
  );
  const headOf = (view) => {
    const sha = typeof view?.headRefOid === "string" && view.headRefOid.trim().length > 0 ? view.headRefOid.trim() : null;
    if (!sha) throw new Error("Invalid gh pr view payload: missing headRefOid");
    return sha;
  };
  let prView = await readPrView();
  let currentHeadSha = headOf(prView);

  // A spike PR refuses first and alone (merge-preconditions.md item 15), so it runs before the config checks and again after a wait (the body can change during a wait).
  const spikeResult = () => {
    if (!hasSpikePrMarker(prView?.body)) return null;
    const reason = spikePrRefusal(options.pr);
    const failure = {
      ok: false, merged: false, repo: options.repo, pr: options.pr, headSha: currentHeadSha, approvedBy: options.humanApprovedBy,
      failures: [{ precondition: "spike_pr", reason }],
    };
    // --check exits 0 with the check-shaped result whenever the preconditions could be evaluated.
    if (options.check) return { ...failure, check: true };
    const error = new Error(`Merge preconditions not satisfied: spike_pr (${reason})`);
    error.mergePrFailure = failure;
    throw error;
  };
  const spikeFirst = spikeResult();
  if (spikeFirst !== null) return spikeFirst;

  // The local config checks need no GitHub read, so they run before the wait and again once after the run-list resolution ends (the policy can change during a read or a wait).
  let configLoad;
  let humanMergeOnly;
  const loadAndCheckConfig = async () => {
    // The repo config layers (`.devloops`, `.pi/dev-loop/defaults`) come from the base branch, never from the PR head checkout.
    const baseName = typeof prView?.baseRefName === "string" ? prView.baseRefName.trim() : "";
    if (baseName.length === 0) {
      const error = new Error("merge refused: the PR base branch is unreadable");
      error.mergePrFailure = { ok: false, merged: false, repo: options.repo, pr: options.pr, headSha: currentHeadSha, approvedBy: options.humanApprovedBy, configError: true, recovery: `confirm that PR ${options.pr} of ${options.repo} reports a base branch, then call merge-pr again` };
      throw error;
    }
    const repoRootForConfig = resolveRepoRoot(cwd);
    const baseSource = readDevloopsSource(repoRootForConfig, `origin/${baseName}`);
    const defaultsSource = readDevloopsSource(repoRootForConfig, `origin/${baseName}`, ".pi/dev-loop/defaults");
    if (!baseSource?.ok || !defaultsSource?.ok) {
      const error = new Error(`merge refused: the base .devloops or .pi/dev-loop/defaults could not be read from origin/${baseName} — run \`git fetch origin ${baseName}\` or fix the base .devloops or .pi/dev-loop/defaults, then call merge-pr again`);
      error.mergePrFailure = { ok: false, merged: false, repo: options.repo, pr: options.pr, headSha: currentHeadSha, approvedBy: options.humanApprovedBy, configError: true, recovery: `git fetch origin ${baseName}` };
      throw error;
    }
    configLoad = await loadConfig({ repoRoot: repoRootForConfig, devloopsOverride: { raw: baseSource.raw, path: baseSource.path }, defaultsOverride: { raw: defaultsSource.raw, path: defaultsSource.path } });

    // Fail closed on a config load/validation error: an unreadable `.devloops` is
    // the very file that would declare humanMergeOnly and drive fan-out-evidence
    // enforcement, so a fresh approval must not be able to merge past a config we
    // could not verify.
    if (Array.isArray(configLoad?.errors) && configLoad.errors.length > 0) {
      const error = new Error(`merge refused: dev-loop config could not be loaded/validated (${configLoad.errors.length} error(s)) — cannot verify humanMergeOnly or standing authorization`);
      error.mergePrFailure = { ok: false, merged: false, repo: options.repo, pr: options.pr, headSha: currentHeadSha, approvedBy: options.humanApprovedBy, configError: true };
      throw error;
    }

    // Under autonomy.humanMergeOnly, merge is a fixed human-only action: the agent
    // must hand off and NOT run even this wrapper (merge-preconditions.md, the
    // humanMergeOnly section). Fail closed before any precondition/merge work.
    // --check is read-only, so it reports this as a failure instead of refusing.
    humanMergeOnly = resolveHumanMergeOnly(configLoad?.config);
    if (humanMergeOnly && !options.check) {
      const error = new Error("merge refused: autonomy.humanMergeOnly is set — merge is a human-only action and the agent must hand off, not run the merge wrapper");
      error.mergePrFailure = { ok: false, merged: false, repo: options.repo, pr: options.pr, headSha: currentHeadSha, approvedBy: options.humanApprovedBy, humanMergeOnly: true };
      throw error;
    }
  };
  await loadAndCheckConfig();

  // The wait comes right after the first head read and the local checks, so every GitHub read below is taken after it (a wait can last minutes).
  // --check records the run state as a failure instead of refusing; a real run refuses before any other read.
  const gateRun = await resolveGateEvidenceRunRefusal(
    { repo: options.repo, pr: options.pr, headSha: currentHeadSha, check: options.check === true },
    { env, ghCommand, runChild, ghJson, sleep, now, stderr, intervalMs: gateEvidenceWait.intervalMs ?? GATE_EVIDENCE_POLL_MS, timeoutMs: gateEvidenceWait.timeoutMs ?? GATE_EVIDENCE_TIMEOUT_MS },
  );
  let gateRefusal = gateRun.refusal;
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
  const gateRunReason = gateRefusal === null ? null : `${gateRefusal.detail}; ${gateRunRecovery}`;
  if (gateRunReason !== null && !options.check) {
    const error = new Error(`Merge preconditions not satisfied: gate_evidence_run (${gateRunReason})`);
    error.mergePrFailure = {
      ok: false, merged: false, repo: options.repo, pr: options.pr, headSha: currentHeadSha, approvedBy: options.humanApprovedBy,
      failures: [{ precondition: "gate_evidence_run", reason: gateRunReason }],
      recovery: gateRunRecovery,
    };
    throw error;
  }

  const baseRefName = typeof prView?.baseRefName === "string" ? prView.baseRefName.trim() : "";
  const repoRoot = resolveRepoRoot(cwd);
  const refuseBaseNotIntegrated = (reason, classFields) => {
    const error = new Error(`Merge preconditions not satisfied: base_not_integrated (${reason})`);
    error.mergePrFailure = {
      ok: false, merged: false, repo: options.repo, pr: options.pr, headSha: currentHeadSha, approvedBy: options.humanApprovedBy,
      ...classFields, failures: [{ precondition: "base_not_integrated", reason }],
    };
    throw error;
  };
  const apiReviews = flattenPaginatedSlurp(await ghJson(
    ["api", "--paginate", "--slurp", `repos/${options.repo}/pulls/${options.pr}/reviews?per_page=100`],
    { env, ghCommand, runChild },
  ));
  const rawReviews = apiReviews.map(toReviewFact);
  // The approval gate sees only submitted reviews, as gate evidence does: a PENDING draft never shadows an earlier APPROVED review.
  const submittedReviews = projectSubmittedReviewFacts(apiReviews);
  const comments = flattenPaginatedSlurp(await ghJson(
    ["api", "--paginate", "--slurp", `repos/${options.repo}/issues/${options.pr}/comments?per_page=100`],
    { env, ghCommand, runChild },
  )).map((c) => ({ login: c?.user?.login ?? null, body: c?.body ?? "", type: c?.user?.type ?? null }));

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
    evidence.failures = evidence.failures.map((f) => (String(f).includes("config_load_failed") ? `${f}; ${recovery}` : f));
  }

  // The decision is null when the focus file changed between this run's read and the detector's read.
  const droppedActItems = (Array.isArray(evidence.droppedActFps) ? evidence.droppedActFps : [])
    .map((fingerprint) => ({ fingerprint, decision: focus?.items?.find((item) => item.fingerprint === fingerprint)?.decision ?? null }));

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
  const copilotAbsentReviewDisposition = rawConvergenceState === COPILOT_CONVERGENCE_STATE.NO_CURRENT_HEAD_REVIEW
    ? await resolveCopilotAbsentReviewDisposition(
      { repo: options.repo, pr: options.pr, currentHeadSha, rawReviews, config: configLoad?.config, draftGate: evidence.draftGate, lightweight, baseRefName, repoRoot },
      { env, ghCommand, runChild, ghJson, detectInternalOnlyPr, checkpointDir },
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
    }, { env, ghCommand, runChild, cwd })).bodyDisposition
    : null;
  // The latest review decides: when a current-head review exists but the
  // latest submitted Copilot review sits on an earlier commit (Copilot reviewed
  // an older commit after the current head), judge that later review by the
  // shared predicate, as the loop does. The converged-once form applies:
  // the current head has its own review, so no delta is carried.
  const copilotLaterReviewRefusal = await resolveLaterCopilotReviewRefusal(
    { repo: options.repo, pr: options.pr, currentHeadSha, rawReviews, rawConvergenceState, draftGate: evidence.draftGate, effectiveCap: resolveEffectiveCopilotRoundCap(configLoad?.config ?? { version: 1 }, { lightweight }) },
    { env, ghCommand, runChild, ghJson },
  );

  // A hook-marked approval comment counts only with a matching harness record (MERGE-ASK-APPROVAL, ADR 0315). An unmarked operator line passes through only when this machine holds no hook key (Pi path); once the key exists every approve-merge line needs its record (H1).
  const askApproval = filterAskApprovalComments({ comments, repo: options.repo, pr: Number(options.pr), currentHeadSha, currentPatchId, env });
  const approverAssumed = options.check === true && options.humanApprovedBy === undefined;
  const unresolvedChangesRequestedCount = countUnresolvedHumanChangesRequested(rawReviews);
  const ci = await resolveCiFact({ firstRollup: prView?.statusCheckRollup, config: configLoad?.config, repo: options.repo, pr: options.pr, headSha: currentHeadSha, baseRefName, cwd, env, ghCommand, runChild });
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
      ? resolvePendingRetrospectives({ config: configLoad.config, cwd, env })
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
  const { approval, failures: preconditionFailures } = projectMergeApproval({
    verdict, askApproval, currentHeadSha, currentPatchId, evidence, evidenceHeadMismatch,
    stableRelease, unresolvedChangesRequestedCount, humanMergeOnly,
  });
  if (approval.codexRecovery && approval.sizeClass && prView?.state === "OPEN" && prView.isDraft === false && fetchReason === null) {
    approval.approvalHandoff = buildDecisionHandoff({
      repo: options.repo, pr: options.pr, operation: "merge", headSha: currentHeadSha, baseSha: prView.baseRefOid,
      patchId: currentPatchId, owner: options.humanApprovedBy, title: prView.title, sizeClass: approval.sizeClass,
      mergeClass: approval.mergeClass, recovery: approval.codexRecovery,
    });
  }
  const failures = lightweightNote
    ? preconditionFailures.map((f) => (f.precondition === "copilot_convergence"
      ? { ...f, reason: `${f.reason}. ${lightweightNote}` }
      : f))
    : preconditionFailures;
  // Escalated with no head-pinned approval: name the class, the exact approval line and the size class.
  const refusalClassFields = verdict.mergeClass === MERGE_CLASS.ESCALATED
    ? approval
    : { mergeClass: approval.mergeClass, ...(approval.codexRecovery ? { codexRecovery: approval.codexRecovery } : {}),
      ...(approval.approvalHandoff ? { approvalHandoff: approval.approvalHandoff } : {}) };
  // --check collects this failure with the rest; a real run raises it after the verdict so an escalated refusal names the approval.
  if (fetchReason !== null && !options.check) refuseBaseNotIntegrated(fetchReason, refusalClassFields);
  const deferralClosingReason = await resolveDeferralTargetClosingRefusal({ options, prView }, { env, ghCommand, runChild, ghJson });

  // The check writes the hook diff file, also under --check; the approval facts serve only a host without the hook key.
  const operatorPathArgs = {
    base: `origin/${baseRefName}`, head: currentHeadSha, repoRoot, repo: options.repo, pr: Number(options.pr), env,
    approval: { approvedBy: options.humanApprovedBy, currentPatchId, reviews: submittedReviews, comments: askApproval.comments },
  };

  if (options.check) {
    // Read-only: the same remaining steps run, and every failure is collected instead of stopping at the first.
    // The sentinel approver is not a failure: the report names the approval path instead.
    const checkFailures = failures.filter((f) => !(f.precondition === "human_approver" && approverAssumed));
    if (gateRunReason !== null) checkFailures.push({ precondition: "gate_evidence_run", reason: gateRunReason });
    // GitHub blocks the merge (required check or ruleset) even when the CI projection is green; --check cannot know which rule, so it must not report ok.
    if (prView?.mergeStateStatus === "BLOCKED") checkFailures.push({ precondition: "merge_state_blocked", reason: "GitHub reports mergeStateStatus BLOCKED (a required check or ruleset is unmet)" });
    if (deferralClosingReason !== null) checkFailures.push({ precondition: "deferral_target_closing", reason: deferralClosingReason });
    if (humanMergeOnly) checkFailures.push({ precondition: "human_merge_only", reason: "autonomy.humanMergeOnly is set — merge is a human-only action; the agent hands off and does not run the merge" });
    if (fetchReason !== null) {
      checkFailures.push({ precondition: "base_not_integrated", reason: fetchReason });
    } else {
      const adrCheckReason = await resolveAdrTripwireRefusal({
        baseRefName, body: typeof prView?.body === "string" ? prView.body : "", headSha: currentHeadSha, repoRoot, env, evaluateAdrTripwire,
      });
      if (adrCheckReason !== null) checkFailures.push({ precondition: "adr_tripwire", reason: adrCheckReason });
      const secretCheckReason = await resolveSecretScanRefusal({ baseRefName, headSha: currentHeadSha, repoRoot, readMergeDiff });
      if (secretCheckReason !== null) checkFailures.push({ precondition: "secret_scan", reason: secretCheckReason });
      const operatorPathCheck = checkOperatorPathCommits(operatorPathArgs);
      if (operatorPathCheck !== null) checkFailures.push({ precondition: "operator_path_commit", reason: `${operatorPathCheck.reason}; ${operatorPathCheck.recovery}` });
      const ancestryCheckReason = resolveBaseNotIntegratedRefusal({ baseRefName, headSha: currentHeadSha, repoRoot, isAncestor });
      if (ancestryCheckReason !== null) checkFailures.push({ precondition: "base_not_integrated", reason: ancestryCheckReason });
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
    const error = new Error(`Merge preconditions not satisfied: ${failures.map((f) => `${f.precondition} (${f.reason})`).join("; ")}`);
    error.mergePrFailure = {
      ok: false,
      merged: false,
      repo: options.repo,
      pr: options.pr,
      headSha: currentHeadSha,
      approvedBy: options.humanApprovedBy,
      ...refusalClassFields,
      failures,
      copilotConvergenceState: verdict.copilotConvergenceState,
      copilotDisposition: verdict.copilotDisposition,
      copilotCarriedConvergence: copilotAbsentReviewDisposition?.carriedConvergence ?? null,
      copilotBodyDisposition: verdict.copilotBodyDisposition,
    };
    throw error;
  }

  if (deferralClosingReason !== null) {
    const error = new Error(`Merge preconditions not satisfied: deferral_target_closing (${deferralClosingReason})`);
    error.mergePrFailure = {
      ok: false, merged: false, repo: options.repo, pr: options.pr, headSha: currentHeadSha, approvedBy: options.humanApprovedBy,
      mergeClass: verdict.mergeClass, failures: [{ precondition: "deferral_target_closing", reason: deferralClosingReason }],
      recovery: "replace the PR body closing reference with \"Refs #<issue> [slice: <id>]\" through edit-pr.mjs, or remove the manual issue link, then run merge-pr again",
    };
    throw error;
  }

  const adrReason = await resolveAdrTripwireRefusal({
    baseRefName,
    body: typeof prView?.body === "string" ? prView.body : "",
    headSha: currentHeadSha,
    repoRoot,
    env, evaluateAdrTripwire,
  });
  if (adrReason !== null) {
    const error = new Error(`Merge preconditions not satisfied: adr_tripwire (${adrReason})`);
    error.mergePrFailure = {
      ok: false, merged: false, repo: options.repo, pr: options.pr, headSha: currentHeadSha, approvedBy: options.humanApprovedBy,
      mergeClass: verdict.mergeClass, failures: [{ precondition: "adr_tripwire", reason: adrReason }],
    };
    throw error;
  }

  const secretReason = await resolveSecretScanRefusal({ baseRefName, headSha: currentHeadSha, repoRoot, readMergeDiff });
  if (secretReason !== null) {
    const error = new Error(`Merge preconditions not satisfied: secret_scan (${secretReason})`);
    error.mergePrFailure = {
      ok: false, merged: false, repo: options.repo, pr: options.pr, headSha: currentHeadSha, approvedBy: options.humanApprovedBy,
      mergeClass: verdict.mergeClass, failures: [{ precondition: "secret_scan", reason: secretReason }],
    };
    throw error;
  }

  const operatorPathRefusal = checkOperatorPathCommits(operatorPathArgs);
  if (operatorPathRefusal !== null) {
    const { reason, recovery } = operatorPathRefusal;
    const error = new Error(`Merge preconditions not satisfied: operator_path_commit (${reason}; ${recovery})`);
    error.mergePrFailure = {
      ok: false, merged: false, repo: options.repo, pr: options.pr, headSha: currentHeadSha, approvedBy: options.humanApprovedBy,
      mergeClass: verdict.mergeClass, failures: [{ precondition: "operator_path_commit", reason }], recovery,
    };
    throw error;
  }

  // The one ancestry check runs after the ADR step, with no refetch.
  const ancestryReason = resolveBaseNotIntegratedRefusal({ baseRefName, headSha: currentHeadSha, repoRoot, isAncestor });
  if (ancestryReason !== null) refuseBaseNotIntegrated(ancestryReason, { mergeClass: verdict.mergeClass });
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

  // All preconditions satisfied — perform the merge. NEVER a tag or publish.
  // runChild resolves for ANY exit code (it only rejects on a spawn error), so a
  // `gh pr merge` that exits non-zero (a branch-protection block, a precondition
  // that shifted between check and merge, a transient conflict) must be caught
  // explicitly — otherwise the wrapper would report ok/exit-0 for a merge that
  // never happened.
  // `--match-head-commit <sha>` pins the mutation to the exact head every
  // precondition was checked against: a push between the reads and this command
  // makes `gh pr merge` fail closed instead of merging an unchecked newer head.
  // `env` is runChild's THIRD POSITIONAL arg (not an options object) — passing
  // `{ env }` would replace the child env with `{ env: ... }`, stripping
  // GH_TOKEN/PATH so `gh` could not run.
  const mergeRun = await runChild(
    ghCommand,
    ["pr", "merge", String(options.pr), "--repo", options.repo, `--${options.method}`, "--match-head-commit", currentHeadSha],
    env,
  );
  // Anything but an explicit code 0 fails closed: a non-zero exit AND a
  // signal-kill (runChild resolves `{ code: null }`) both mean the merge did
  // not cleanly succeed, so neither may report ok/exit-0.
  if (!mergeRun || mergeRun.code !== 0) {
    const rawStderr = (mergeRun?.stderr || "").trim() || "no stderr";
    // The observed real-world path (docs/decisions/0076): every real
    // precondition (including
    // `ciGreen`, which already EXCLUDES `gate-evidence` — see
    // resolveCiGreenFromRollup) passed, so `gh pr merge` is the first place a
    // stale/non-success `gate-evidence` REQUIRED context surfaces, and GitHub's
    // own stderr for that block is the generic "base branch policy prohibits
    // the merge" — it never names the actual required check. Name it here.
    //
    // Only attach the note when `rawStderr` actually LOOKS LIKE a
    // branch-protection/base-branch-policy block (AC3 real-cause
    // requirement): a signal-kill
    // (`code: null`), a `--match-head-commit` head-race, or a transient
    // gh/API error would otherwise get this misleading "needs a COMPLETED
    // Gate-evidence run" note even though the real failure is unrelated.
    const looksLikeBranchPolicyBlock = /base branch policy|protected branch|required status check/i.test(rawStderr);
    const gateEvidenceState = resolveNamedContextState(prView?.statusCheckRollup, LOOP_DERIVED_CI_CHECK_NAME);
    const gateEvidenceNote = looksLikeBranchPolicyBlock && gateEvidenceState !== "success"
      ? ` The required \`${LOOP_DERIVED_CI_CHECK_NAME}\` context is ${gateEvidenceState} at head ${currentHeadSha}; this required check needs a COMPLETED Gate-evidence run. Recovery: run \`dev-loops-run --repo-root <checkout> scripts/github/reconcile-gate-evidence-status.mjs --repo ${options.repo} --pr ${options.pr}\` (it re-runs the Gate-evidence run when the evidence is satisfied; when it reports no-run-to-refire, start a new run with a gate-verdict event for the head, the lost-run recovery in skills/docs/merge-preconditions.md; when it reports evidence-not-satisfied-fail-closed, run merge-pr with --check and fix the other failures it lists), then call merge-pr again (see ADR 0043 / the reporter split in ADR 0076).`
      : "";
    throw new Error(`gh pr merge did not succeed (code ${mergeRun?.code ?? "null"}): ${rawStderr}${gateEvidenceNote}`);
  }
  const merged = await ghJson(
    ["pr", "view", String(options.pr), "--repo", options.repo, "--json", "mergeCommit,state"],
    { env, ghCommand, runChild },
  );
  // Postcondition: a `gh pr merge` that exits 0 but whose state is not MERGED
  // (e.g. auto-merge queued, or a race) is NOT a completed merge — never report
  // it as a success.
  if (String(merged?.state ?? "").toUpperCase() !== "MERGED") {
    throw new Error(`gh pr merge exited 0 but PR #${options.pr} is not MERGED (state=${merged?.state ?? "unknown"}); refusing to report a false success`);
  }

  // Only a confirmed MERGED postcondition reaches the post-merge steps. Record
  // the merge on stderr first: the actions step can outlast a caller's tool
  // timeout, and a killed process must still leave the merge visible.
  const mergeCommit = typeof merged?.mergeCommit?.oid === "string" ? merged.mergeCommit.oid : null;
  stderr.write(`merge-pr: merged ${options.repo}#${options.pr} (merge commit ${mergeCommit ?? "unknown"}); running post-merge steps\n`);
  // Merge record on the PR: fail-soft, never changes ok, merged or the exit code.
  try {
    await postMergeComment({
      repo: options.repo, pr: options.pr, env, ghCommand, runChild,
      body: buildMergeRecordComment({ approvalVia: verdict.approvalVia, approvedBy: options.humanApprovedBy, headSha: currentHeadSha, mergeClass: verdict.mergeClass }),
    });
  } catch (error) {
    stderr.write(`merge-pr: merge record comment failed: ${error instanceof Error ? error.message : String(error)}\n`);
  }
  const headRefName = typeof prView?.headRefName === "string" && prView.headRefName.trim().length > 0 ? prView.headRefName.trim() : null;
  const closingIssues = (keepSameRepoClosingRefs(prView, options.repo)?.closingIssuesReferences ?? []).map((ref) => ref?.number).filter(Number.isInteger);
  const postMerge = await runPostMergeSteps(
    { mainCheckout: resolveMainWorktreeRoot(cwd), cwd, repo: options.repo, pr: options.pr, branch: headRefName, headSha: currentHeadSha, closingIssues, env, ghCommand, ghJson, runChild, rejected },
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

export async function main(argv = process.argv.slice(2), runtime = {}) {
  const stdout = runtime.stdout ?? process.stdout;
  const stderr = runtime.stderr ?? process.stderr;
  let options;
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
    if (error && typeof error === "object" && error.mergePrFailure) {
      stderr.write(`${JSON.stringify({ ...error.mergePrFailure, error: error.message })}\n`);
      return 1;
    }
    stderr.write(`${JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) })}\n`);
    return 1;
  }
}

if (isDirectCliRun(import.meta.url)) {
  loadCommentTrustConfigOrExit(undefined, () => parseMergePrCliArgs(process.argv.slice(2)).help);
  process.exitCode = await main();
}
