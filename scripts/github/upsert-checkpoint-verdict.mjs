#!/usr/bin/env node
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { buildParseError, formatCliError, isDirectCliRun, parseJsonText, sanitizeCopilotSummonTokens } from "../_core-helpers.mjs";
import { guardCommentBodyNoIssuePrIds, neutralizeBareIssuePrIds } from "@dev-loops/core/github/comment-id-guard";
import { parseGateReviewCommentMarkerBody } from "@dev-loops/core/github/copilot-helpers";
import { wrapOperatorOwnedPhrases } from "@dev-loops/core/github/operator-owned-lines";
import { GATE_FULL_LABEL, loadDevLoopConfig, resolveEffectiveCopilotRoundCap, resolveGateAngleContract, resolveGateConfig, resolveLightMode, resolveRefinementConfig, resolveRejectForeignAngles, resolveRequireFanoutEvidence } from "@dev-loops/core/config";
import { BLOCKED_BY_OPERATOR_STEPS, GATE_CONFIG_KEY, SEVERITY_ORDER, VALID_SEVERITIES, baseAngleName, checkFanoutAngleCoverage, freshAngleNames, composeReviewVerdict, isFullyJudged, isOpenActItem, isPastRoundCap, JUDGE_DISPOSITIONS, listOpenActItems, normalizeSeverity, normalizeSeverityCounts, pastCapBlockers, provenanceConsistencyError, QUESTION_DEFER_REASON, resolveFindingFile, severityRank } from "@dev-loops/core/loop/gate-fanin";
import { composeBodyOnlyConvergedDraftGate, composeLowOnlyConvergedMarker, convergedActItemKey } from "@dev-loops/core/loop/fixer-disposition";
import { parseArgs } from "node:util";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken, preflightFieldsSpec, preflightJqFilter } from "../lib/jq-output.mjs";
import { parseAllowedRefsCsv, parsePrNumber, requireTokenValue, runChild as defaultRunChild } from "../_cli-primitives.mjs";
import { readPrViewOnce } from "./_pr-view-memo.mjs";
import { parseRepoSlug, repoSlugEquals } from "@dev-loops/core/github/repo-slug";
import { ghGraphql as runGhGraphql, ghJson as runGhJson } from "@dev-loops/core/github/gh";
import { minimizeSupersededGateReviews } from "./_minimize-superseded-verdicts.mjs";
import { declineClosedActFps, deletePrGateCoordinationSnapshot, fetchLiveThreadCounts, loadPrGateCoordinationContext, loadPrGateCoordinationContextReusingSnapshot, loadRefinementArtifact } from "../loop/detect-pr-gate-coordination-state.mjs";
import { fetchIssueBody } from "../loop/detect-issue-refinement-artifact.mjs";
import { closedFingerprints, readOperatorFocusFile } from "../loop/_operator-focus.mjs";
import { CHECKBOX_ROW_RE, checklistLineScopes, checklistSectionLineIndices, detectIssueRefinementArtifact } from "@dev-loops/core/loop/issue-refinement-artifact";
import { applyTick } from "./tick-verified-checkboxes.mjs";
import { editPr } from "./edit-pr.mjs";
import { editIssue } from "./edit-issue.mjs";
import { assertIssuePromotable } from "@dev-loops/core/github/issue-ops";
import { buildFanoutEnforcement, detectCheckpointEvidence, evaluateInlineFanoutMode } from "./detect-checkpoint-evidence.mjs";
import { readLightTrack } from "./_gate-light-track-grant.mjs";
import { evaluatePrGateCoordination, PR_CHECKPOINT_ACTION } from "@dev-loops/core/loop/pr-gate-coordination";
import { STATE } from "@dev-loops/core/loop/copilot-loop-state";
import { deriveLoopCiStatusFromRollup } from "@dev-loops/core/loop/copilot-ci-status";
import { resolveRunId } from "@dev-loops/core/loop/run-context";
import { assertRunnerOwnership, claimRunnerOwnership, pinObservedClaim } from "../loop/_pr-runner-coordination.mjs";
import { detectStaleRunner } from "../loop/_stale-runner-detection.mjs";
import { checkBaseFreshness as defaultCheckBaseFreshness, staleBaseReason } from "../loop/pre-write-remote-freshness-guard.mjs";
import { fixerEmitCarryAccepts } from "./_carried-verdict.mjs";
import { detectInternalOnly } from "../loop/detect-internal-only-pr.mjs";
import { FULL_HEAD_SHA_ERROR, normalizeFullHeadSha } from "../lib/head-sha.mjs";
import { convertPrToDraft, markPrReady } from "./_draft-transition.mjs";
import { escapeProse, flattenPaginatedSlurp, listIssueComments, renderEvidenceOnlyLabel, resolveAuthenticatedLogin, sanitizeCodeSpan, sanitizeInline } from "./post-gate-findings.mjs";
import { VALID_DISPOSITIONS, refuseOpenHumanDecision } from "./write-gate-findings-log.mjs";
import { resolveOperationAnglePool } from "@dev-loops/core/loop/review-operation";
import {
  assertHumanReviewVocabulary,
  buildCommentableLineSet,
  buildNonLocatableFindingMarker,
  buildReviewHeaderMarker,
  collectSuppressedFingerprints,
  createGateReview,
  discardPendingReview,
  fetchPrFiles,
  fetchThreadsWithFullBodies,
  findOwnPendingDraft,
  findOwnPendingReview,
  findOwnSubmittedReview,
  fingerprintFinding,
  filterTrustedRoundInputs,
  humanLeadLabel,
  humanSentence,
  HUMAN_REVIEW_BOUNDARY,
  isBelowInlineFloor,
  isDeferredGateThread,
  isVisibleFinding,
  isLocatableFinding,
  isFindingsLogName,
  listLocalFindingsLogFiles,
  listPrReviews,
  PRIOR_ITEM_STATUS_LABELS,
  readGateFindingsLedger,
  renderJudgeDetail,
  renderVerdictDetailsBlock,
  renderInlineCommentBody,
  resolveGateRound,
  REVIEW_DETAILS_CLOSE,
  REVIEW_DETAILS_OPEN,
  SEVERITY_EMOJI,
  stripHumanLead,
  submitPendingReview,
  unwrapReviewDetails,
  updateGateReview,
} from "./_gate-finding-surface.mjs";
import { fetchAllReviewThreadsWithSkips } from "./list-review-threads.mjs";
import { replyAndMaybeResolve } from "./_review-thread-mutations.mjs";
import { checkLowOnlyDraftExit } from "./verify-fixer-disposition.mjs";
import { checkboxNeutralSha256, closeGateFindings, readReleasedBodyDigest } from "./close-gate-findings.mjs";
import { postUntrustedSkipNote } from "./_untrusted-skip-note.mjs";
import { MAX_GATE_COMMENT_TEXT_LENGTH, PROBLEM_CAP, firstSentence, mergeSameDefectFindings, normalizeFindingSummary } from "./_gate-finding-text.mjs";
import { computeSpecDigest, extractSpecFromBody, normalizeCriterionText, stampSpecAuthorityIdentity } from "@dev-loops/core/loop/spec-authority";
import { readSpecAuthorityIdentity } from "../lib/spec-authority-stamp.mjs";
import { GATE_NAMES, normalizeGate as normalizeGateShared, normalizeVerdict as normalizeVerdictShared } from "./_gate-names.mjs";
import { evaluatePrSizeBudget as realEvaluatePrSizeBudget } from "../loop/check-size-budget.mjs";
import { gitEnvNoDirOverrides, resolveGateArtifactTmpRoot, resolveLedgerCheckouts, resolveMainWorktreeRoot, resolveRepoRoot } from "../loop/_repo-root-resolver.mjs";
import { SECOND_MODEL_LABEL, findSecondModelResult, renderSecondModelLine } from "./_second-model-review.mjs";
import { buildLogPath } from "./_gate-artifact-paths.mjs";
import { readReviewLedgerLine } from "./audit-review-marker-presence.mjs";
import { cliError, renderCliText } from "@dev-loops/core/loop/cli-command";
import { ROUND_CAP_ONCE_RULE, isFocusFileSpent } from "@dev-loops/core/loop/review-round-cap";
import { buildValidationResultsPath, countCapRounds, latestActFingerprints, ledgerTmpRoot, prBodySha256, readClosedPriorRoundLogs, readGateContext, readOperatorRoundGrant, readReviewedBodySha256, refusesPastScopedRound, roundCapRecovery } from "./write-gate-context.mjs";
import { loadCommentTrustConfigOrExit } from "./_comment-trust-config.mjs";
import { spawnSync } from "node:child_process";
import { shellQuote } from "@dev-loops/core/cli/primitives";
import { isBaseOnlyMergeSince } from "../lib/git-delta.mjs";
import { defaultFetchOrigin } from "../loop/standing-authorization.mjs";

function gitRevParse(worktree, rev) {
  const out = spawnSync("git", ["-C", worktree, "rev-parse", "--verify", `${rev}^{commit}`], {
    encoding: "utf8", env: gitEnvNoDirOverrides(),
  });
  if (out.status !== 0) throw new Error(`git rev-parse ${rev} failed in ${worktree}: ${out.stderr.trim()}`);
  return out.stdout.trim();
}

function gitIsAncestor(worktree, ancestor, descendant) {
  const out = spawnSync("git", ["-C", worktree, "merge-base", "--is-ancestor", ancestor, descendant], {
    encoding: "utf8", env: gitEnvNoDirOverrides(),
  });
  if (out.status === 0) return true;
  if (out.status === 1) return false;
  throw new Error(`git merge-base --is-ancestor failed in ${worktree}: ${out.stderr.trim()}`);
}

function gitRevList(worktree, from, to, extra = []) {
  const out = spawnSync("git", ["-C", worktree, "rev-list", ...extra, `${from}..${to}`], { encoding: "utf8", env: gitEnvNoDirOverrides(), maxBuffer: 64 * 1024 * 1024 });
  if (out.status !== 0) throw new Error(`git rev-list ${from}..${to} failed in ${worktree}: ${out.stderr.trim()}`);
  return out.stdout.split("\n").filter(Boolean);
}

// `git show --remerge-diff` of a two-parent merge: the merge against an automatic remerge of its parents, with the merge settings and output formats pinned.
const gitRemergeShow = (repoRoot, merge, outputFlags, encoding) => spawnSync("git", ["-C", repoRoot, "-c", "core.quotePath=false", "-c", "merge.renames=true", "-c", "merge.directoryRenames=false", "-c", "merge.conflictStyle=merge", "-c", "merge.renameLimit=7000", "show", "--remerge-diff", "--format=", ...outputFlags, "--no-renames", "--ignore-submodules=none", "--submodule=short", merge], { encoding, env: gitEnvNoDirOverrides(), maxBuffer: 64 * 1024 * 1024 });

const replacementRemedy = () => renderCliText("node <dev-loops-package-root>/cli/index.mjs pr create --head <new-branch> --allow-replacement-pr <this PR number> while this PR is still open");

// Refreshes origin/<base> and requires it to resolve: a stale or absent base ref fails here, before any measurement against it.
function fetchAndResolveBase(worktree, base, { revParse, fetchBase }) {
  const repoRoot = resolveRepoRoot(worktree);
  // RECOVERY-COMMAND-REQUIRED: the fetch acts on the repository this run read (the resolved worktree), never on the caller's cwd.
  const gitC = `git -C ${shellQuote(path.resolve(worktree))}`;
  try { fetchBase(base, { repoRoot }); } catch (error) { throw new Error(`body-only post: git fetch origin ${base} failed (${error?.message}); cannot trust the local origin/${base} ref. Run \`${gitC} fetch origin ${base}\` and rerun`); }
  try { revParse(worktree, `origin/${base}`); } catch { throw new Error(`body-only post: origin/${base} does not exist in ${worktree}; run \`${gitC} fetch origin ${base}\` and rerun`); }
}

// The PR-own commit count of baseline..head: non-merge commits origin/<base> lacks plus non-base-only merges whose remerge diff names a path.
// A clean merge whose parents overlap adds review paths and counts as one PR-own commit: the body-only post must not carry a verdict across it unreviewed.
export async function countPrOwnCommits(worktree, baseline, head, base, { revParse = gitRevParse, baseOnlyMerge = isBaseOnlyMergeSince, revList = gitRevList, fetchBase = defaultFetchOrigin, isAncestor = gitIsAncestor } = {}) {
  fetchAndResolveBase(worktree, base, { revParse, fetchBase });
  // A head that does not descend from the baseline (reset or force-pushed backward) has an empty baseline..head range, which must not read as "no PR-own commit".
  if (baseline !== head && !isAncestor(worktree, baseline, head)) throw new Error(`own_commit_in_range: ${head} does not descend from the reviewed head ${baseline}; the head moved backward or sideways, so the range holds code the cap round never reviewed`);
  const { ownCommits, resolvedMerges, overlapMerges } = await prOwnCommitRange(worktree, baseline, head, { revParse, baseOnlyMerge, revList, base });
  return ownCommits + resolvedMerges.length + overlapMerges;
}
const realCountPrOwnCommits = countPrOwnCommits;

async function prOwnCommitRange(worktree, baseline, head, { revParse, baseOnlyMerge, revList, base }) {
  const repoRoot = resolveRepoRoot(worktree);

  const ownCommits = revList(worktree, baseline, head, ["--no-merges", `^origin/${base}`]).length;
  // A merge that is not base-only is reviewed through its resolution diff (`git show --remerge-diff`: the merge against an automatic remerge of its parents), whose paths join the PR-own paths.
  const resolvedMerges = [];
  let overlapMerges = 0;
  for (const merge of revList(worktree, baseline, head, ["--merges", `^origin/${base}`])) {
    if (await baseOnlyMerge({ fromHead: revParse(worktree, `${merge}^1`), head: merge, mainRef: `origin/${base}`, repoRoot })) continue;
    const parents = spawnSync("git", ["-C", repoRoot, "rev-list", "--parents", "-n", "1", merge], { encoding: "utf8", env: gitEnvNoDirOverrides() });
    const shown = parents.status === 0 && parents.stdout.trim().split(" ").length === 3
      ? gitRemergeShow(repoRoot, merge, ["--name-only", "-z"], "utf8") : null;
    if (shown?.status !== 0) throw new Error(`non_base_only_merge: merge ${merge} in ${baseline}..${head} ${shown || parents.status !== 0 ? "has a resolution diff or parents that cannot be read" : `is an octopus merge (${parents.stdout.trim().split(" ").length - 1} parents)`} (${((shown ?? parents).stderr ?? "").trim() || (shown ?? parents).error?.message}); the body-only post fails closed. Only the replacement-PR restart remains: ${replacementRemedy()}`);
    const paths = shown.stdout.split("\0").filter(Boolean);
    if (paths.length === 0) {
      // A clean merge adds no change of its own, but the files both parents changed since their merge base are reviewed: the range covers where main and the PR meet.
      const [, p1, p2] = parents.stdout.trim().split(" ");
      // Criss-cross history has several best bases (the ort merge used a virtual base of all of them): union the overlap over every one.
      const mb = spawnSync("git", ["-C", repoRoot, "merge-base", "--all", p1, p2], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: gitEnvNoDirOverrides() });
      const fail = (why) => new Error(`non_base_only_merge: cannot read the paths merge ${merge} brought in (${why}); the body-only post fails closed. Only the replacement-PR restart remains: ${replacementRemedy()}`);
      // Each side is listed with rename detection, as the ort merge applies one side's edit of a renamed file to its destination.
      const sideNames = (mergeBase, tip) => {
        const r = spawnSync("git", ["-C", repoRoot, "diff", "-M", "--no-relative", "--no-ext-diff", "--ignore-submodules=none", "--name-status", "-z", mergeBase, tip], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: gitEnvNoDirOverrides() });
        if (r.status !== 0) throw fail((r.stderr ?? "").trim() || r.error?.message);
        const fields = r.stdout.split("\0").filter(Boolean), names = [], renames = [];
        for (let i = 0; i < fields.length;) {
          const copyOrRename = /^[RC]/.test(fields[i]);
          if (fields[i].startsWith("R")) renames.push([fields[i + 1], fields[i + 2]]);
          names.push(...fields.slice(i + 1, i + (copyOrRename ? 3 : 2)));
          i += copyOrRename ? 3 : 2;
        }
        return { names, renames };
      };
      if (mb.status !== 0 || !mb.stdout.trim()) throw new Error(`non_base_only_merge: cannot read the merge base of merge ${merge} (${(mb.stderr ?? "").trim() || mb.error?.message}); the body-only post fails closed. Only the replacement-PR restart remains: ${replacementRemedy()}`);
      const overlap = new Set();
      for (const mergeBase of mb.stdout.split("\n").map((l) => l.trim()).filter(Boolean)) {
        const pr = sideNames(mergeBase, p1), main = sideNames(mergeBase, p2);
        const mainSet = new Set(main.names), prSet = new Set(pr.names);
        for (const f of pr.names) if (mainSet.has(f)) overlap.add(f);
        for (const [from, to] of pr.renames) if (mainSet.has(from)) overlap.add(to);
        for (const [from, to] of main.renames) if (prSet.has(from)) overlap.add(to);
      }
      if (overlap.size > 0) overlapMerges += 1;
      continue;
    }
    resolvedMerges.push(merge);
  }
  return { ownCommits, resolvedMerges, overlapMerges };
}
const GATE_EXECUTION_MODES = new Set(["fanout_fanin", "inline_single_agent"]);
// The `review` gate's submit-mode vocabulary, scoped to --gate review only.
// Mapped to the GitHub create-review `event` value in
// resolveReviewSubmitEvent below: "pending" maps to a falsy value so
// createGateReview (_gate-finding-surface.mjs) omits `event` from the payload
// entirely, leaving the review PENDING (author-only draft). `discard` deletes
// the caller's own pending review; like approve/request-changes it is a
// deliberate destructive choice, so it stays OUT of HEADLESS_ALLOWED and
// requires --interactive-confirm.
const REVIEW_SUBMIT_MODES = new Set(["pending", "comment", "request-changes", "approve", "discard"]);
const DEFAULT_REVIEW_SUBMIT_MODE = "comment";
// Only these two modes may ever be reached without a deliberate interactive
// choice (--auto/headless review runs, and the default when --submit is
// omitted). approve/request-changes/discard are reachable only via the review
// skill's interactive multiple-choice, never automatically.
const HEADLESS_ALLOWED_REVIEW_SUBMIT_MODES = new Set(["pending", "comment"]);
function resolveReviewSubmitEvent(mode) {
  switch (mode) {
    case "pending": return null;
    // discard never submits a review event — it deletes the pending draft — so
    // it maps to a falsy event and is dispatched on its own path.
    case "discard": return null;
    case "comment": return "COMMENT";
    case "approve": return "APPROVE";
    case "request-changes": return "REQUEST_CHANGES";
    default: throw new Error(`Unreachable --submit mode: ${mode}`);
  }
}
// Mirrors check-size-budget.mjs's computeSizeBudget outcome enum exactly —
// this file never recomputes the outcome, only validates/renders it.
const SIZE_BUDGET_OUTCOMES = new Set(["pass", "escalate", "block"]);
// Validate+derive for computeSizeBudget's output shape (`{ outcome, t1SliceLoc }`)
// on the pre_approval_gate auto-derive path (evaluatePrSizeBudget).
// `sourceLabel` names the origin in every thrown message.
function applySizeBudgetFields(options, sizeBudget, sourceLabel) {
  if (!SIZE_BUDGET_OUTCOMES.has(sizeBudget?.outcome)) {
    throw parseError(`${sourceLabel} must carry a .outcome of "pass", "escalate", or "block"`);
  }
  // Fail closed on the T1-touch signal, mirroring the .outcome check above:
  // a missing/non-numeric/negative/non-finite .t1SliceLoc must abort BEFORE
  // any verdict posts, not silently derive `sizeTouchesT1: false` — that
  // false would persist as a definite, readable "not touched" and defeat
  // resolveSizeBudgetHumanApprovalRequired's (size-budget-merge-gate.mjs)
  // fail-closed-on-absent-evidence contract downstream.
  const t1SliceLoc = sizeBudget.t1SliceLoc;
  if (typeof t1SliceLoc !== "number" || !Number.isFinite(t1SliceLoc) || t1SliceLoc < 0) {
    throw parseError(`${sourceLabel} must carry a finite, non-negative numeric .t1SliceLoc`);
  }
  // The comment carries only the outcome; the reasons name the broken file and its recovery.
  // main() writes them after success only, so a later failure leaves stderr as the JSON error envelope.
  if (sizeBudget.outcome === "block") {
    options.sizeBlockReasons = (sizeBudget.reasons ?? []).join(" ");
  }
  options.sizeOutcome = sizeBudget.outcome;
  options.sizeTouchesT1 = t1SliceLoc > 0;
}
const DEFAULT_EXECUTION_MODE = "inline_single_agent";
const MAX_GATE_COMMENT_EXCERPT_LENGTH = 120;
const REMOVED_FLAGS = new Map([
  ["--force", "Force bypass requires separate operator authorization. Omit the flag."],
  ["--force-reason", "Force bypass requires separate operator authorization. Omit the flag."],
  ["--size-budget-json", "The poster derives the size evidence from the PR diff. Omit the flag."],
]);
// GATE-EXEC-BASE-REFRESH proof that only the base moved: every same-head pre_approval_gate round's write-gate-context refuses at a stale base, so a base_current context for this gate and head proves the head held the base when that context was written.
// Only the reviewed worktree (the first checkout) counts: a context in another checkout belongs to an earlier same-head round (as in readReviewedBodySha256).
// A missing or unreadable context, or one for another base, is no proof (fail closed).
async function roundStartedAtCurrentBase(options, headSha, repoRoot, base) {
  const id = { repo: options.repo, pr: options.pr, gate: options.gate, headSha };
  const [reviewedWorktree] = resolveLedgerCheckouts(repoRoot);
  // The ledger root (the main checkout's tmp/) is another checkout's context, so only --context-tmp-root and the default root count.
  for (const tmpRoot of [options.contextTmpRoot, undefined]) {
    const context = await readGateContext({ ...id, tmpRoot }, { repoRoot: reviewedWorktree }).catch(() => null);
    if (context?.baseFreshness?.status === "base_current" && context.baseFreshness.base === base) return true;
  }
  return false;
}

// The `loggedAt` of the round's gate context, read in the same checkout and root order as roundStartedAtCurrentBase; undefined when no context is readable.
async function readRoundStartedAt(options, headSha, repoRoot) {
  const id = { repo: options.repo, pr: options.pr, gate: options.gate, headSha };
  const [reviewedWorktree] = resolveLedgerCheckouts(repoRoot);
  for (const tmpRoot of [options.contextTmpRoot, undefined]) {
    const context = await readGateContext({ ...id, tmpRoot }, { repoRoot: reviewedWorktree }).catch(() => null);
    if (context) return context.loggedAt;
  }
  return undefined;
}

// The converged post's own preconditions (the `existing` comment and the already-clean-or-converged check), read from the loaded evidence.
const convergedPostRunnable = (evidence, headSha) => {
  if (!evidence) return false;
  const gateEvidence = selectGateEvidence(evidence, "draft_gate");
  const existing = summarizeExistingComment({ ...gateEvidence, headSha });
  return existing?.verdict === "findings_present" && !(gateEvidence.strict?.converged || gateEvidence.marker?.converged || gateEvidence.marker?.convergedFromHeadSha);
};

const roundCapReachedError = (round, cap, fingerprints, grant, gate, convergedRunnable = false) => Object.assign(new Error(`round_cap_reached: this would be ${gate} round ${round} and the ceiling is ${cap + 2} (cap ${cap} and its two scoped rounds) (GATE-EXEC-CAP-BRAKES). Report blocked with blockedOn operator_decision; ${ROUND_CAP_ONCE_RULE}. ${convergedRunnable ? "When every open act item is a PR-body item, edit the PR body and run `--converged-json` with `{ fixerCommit, actList, bodyOnly: true }` instead (ADR 0271, ADR 0332)." : "When every open act item is a PR-body item, edit the PR body and rerun the round; the body-only rerun is no cap round (GATE-EXEC-BODY-ONLY-RERUN)."}`), {
  recovery: roundCapRecovery(fingerprints, isFocusFileSpent(round, cap), grant),});

const USAGE = `Usage: upsert-checkpoint-verdict.mjs --repo <owner/name> --pr <number> --head-sha <sha> --verdict <clean|findings_present|blocked> (--findings-summary <text> | --findings-file <path> | --findings-json <path>; on every gate, --findings-ledger alone suffices; a draft_gate post requires --findings-ledger carrying overallVerdict while gates.draft.maxReviewRounds > 0) [--next-action <text> (required except on --gate review or with --findings-ledger)] [--gate <draft_gate|pre_approval_gate|review>] [--findings-ledger <path>]
The --findings-json structured per-angle path is preferred for --execution-mode fanout_fanin, except on --gate draft_gate while gates.draft.maxReviewRounds > 0 (GATE-EXEC-ROUND-CAP): there --findings-ledger carrying overallVerdict is the only accepted input, and --findings-json and --findings-file posts are refused (an inline clean with only --findings-summary stays accepted, as reconcile-draft-gate posts it, except at round N+1, where every post but --converged-json is refused with round_cap_reached, ADR 0208).
Post the gate round's SINGLE visible surface: one PR review of type COMMENT whose
body carries the checkpoint verdict fields and, with --findings-ledger, the
round's body-filed findings, while a locatable finding that may open a thread
(GATE-COMMENT-INLINE-SEVERITY-FLOOR) becomes one of that review's inline comments.
A finding's text appears exactly ONCE across the round.
Same-head reruns are idempotent: if a visible marker already exists for the same
\`gate + headSha\`, this helper updates its body in place when correction is needed
and suppresses duplicate reposts when the existing visible surface already matches.
A legacy verdict ISSUE comment for the same gate+head is still read and corrected
in place (back-compat); new rounds always post a review.
The gate (draft_gate or pre_approval_gate) is auto-resolved from the PR gate
coordination state when --gate is not provided. Explicit --gate is still accepted
but must match the coordination state's allowed next actions. --gate review is
NEVER auto-resolved (must be passed explicitly): it carries no gate obligation
and skips coordination-state/CI entirely. Its same-head reruns are idempotent
too: a matching own submitted review is left as-is (noop), a body-only
correction updates it in place, and a correction needing a NEW inline comment
fails closed (GitHub cannot add one to a submitted review) — pass --new-round to
force a fresh review round instead.
Required:
  --repo <owner/name>
  --pr <number>
  --head-sha <sha>                            FULL current head commit SHA (40 or 64 hex chars) — a short prefix is rejected
  --verdict <clean|findings_present|blocked>   Optional when --findings-ledger
                                            carries the consolidator's
                                            overallVerdict (the durable
                                            ledger written by
                                            write-gate-findings-log.mjs from
                                            consolidate-fanin.mjs's
                                            --ledger-out): derived from it by
                                            default, a matching explicit value
                                            is accepted, a contradicting one is
                                            REFUSED (#1616,
                                            GATE-COMMENT-VERDICT-VALUES).
                                            Required otherwise.
  --findings-summary <text>                 Findings summary as a single argument
                                            (use --findings-file for multi-line)
  --findings-file <path>                    Read findings summary from file;
                                            alternative to --findings-summary.
                                            Refused on draft_gate while
                                            gates.draft.maxReviewRounds > 0
                                            (use --findings-ledger)
                                            (preserves newlines; takes precedence
                                            when both are present)
  --findings-json <path>                    Read STRUCTURED fan-out review
                                            findings from a JSON file. Refused
                                            on draft_gate while
                                            gates.draft.maxReviewRounds > 0
                                            (use --findings-ledger). PRIMARY
                                            shape is the per-angle review-results
                                            array (array of { angle, verdict?,
                                            findings:[{severity, summary, file?,
                                            line?, disposition?}] } — the same
                                            per-angle objects that feed
                                            consolidateFanin). A FLAT per-finding
                                            array (array of { severity, summary,
                                            angle?, file?|files?, line?,
                                            disposition? } — consolidateFanin's
                                            OUTPUT / toFindingsLogShape) is also
                                            accepted and is GROUPED by each
                                            finding's .angle. A non-empty input
                                            matching NEITHER shape is rejected
                                            (no silent all-clean). Renders a
                                            readable per-angle breakdown (newlines
                                            preserved); the findings summary line
                                            carries a single-line digest. Takes
                                            precedence over
                                            --findings-summary/--findings-file for
                                            the rendered body. Intended for
                                            --execution-mode fanout_fanin.
                                            --verdict clean is REJECTED, for a round that
                                            is not fully judged only, when these
                                            per-angle findings carry a finding at a
                                            severity in the gate's
                                            blockCleanOnFindingSeverities — regardless
                                            of --findings-severity-counts — UNLESS that
                                            finding's disposition is "disputed" or
                                            "operator_acknowledged"; every other
                                            disposition (missing, "accepted-for-fix",
                                            "deferred", "needs-answer", or an unrecognized string)
                                            still trips this check. A finding the
                                            normalizer cannot interpret (no usable
                                            summary, or not an object) is never
                                            dropped: it is tallied as UNPARSEABLE
                                            and counts toward this clean-verdict
                                            check on its severity alone (no
                                            disposition to resolve against), so a
                                            blocking severity cannot pass silently
                                            by being unparseable (#1526). The
                                            resolved-disposition rule above and
                                            this tally operate on the same
                                            representation, where "could not
                                            interpret this finding" is
                                            distinguishable from "this finding is
                                            not blocking".
  --next-action <text>                      (Required unless --findings-ledger is given, which derives it
                                            from the ledger. On --gate review the next action comes from
                                            the judge act list and any value is ignored. A clean draft_gate
                                            without --findings-ledger still requires the flag, ignores its
                                            value and derives "mark ready for review".)
Optional:
  --operator-focus-file <path>              GATE-EXEC-OPERATOR-FOCUS JSON naming each act fingerprint of the cap round with a decision; it clears the round_cap_reached refusal of a draft_gate post (GATE-EXEC-CAP-BRAKES) and is accepted on a pre_approval_gate post. An item with decision defer, or a decision that starts with reject:, is closed for routing at any draft_gate or pre_approval_gate round and does not block a clean verdict; the clean post replies to and resolves the gate thread of each closed item. On a ready PR, entry is admitted while those gate threads are the only open review threads, and a closed item holds back no verified AC or DoD row.
  --converged-json <path>                   draft_gate converged post. Low-only
                                            shape { fixerCommit }: a round whose
                                            accepted findings are all low or nit
                                            and whose fix the fixer delivered
                                            (GATE-EXEC-NO-DEAD-END) clears; the
                                            poster reads the act items from the
                                            ledger and the fixer handoff itself,
                                            and refuses with a recovery.
                                            Body-only shape
                                            { fixerCommit, actList, bodyOnly: true }.
                                            actList is the inlined array of the
                                            round's act items; a path to an
                                            act-list file is refused.
                                            A round whose open act items are
                                            all PR-body items (remedyKind pr_body,
                                            excluding review-thread and
                                            operator-focus items)
                                            clears with no commit (ADR 0271); it
                                            refuses body_item_locatable,
                                            body_unchanged, own_commit_in_range,
                                            body_read_unrecorded (no recorded
                                            pr-body read, or no retained body
                                            file that matches it: fix with a
                                            commit and push it, the next
                                            draft_gate round runs at the new
                                            head),
                                            or blocked_item. body_unchanged
                                            ignores checkbox state and the
                                            deferral release. Any other shape
                                            is refused. Both need --gate draft_gate and
                                            --findings-ledger, with
                                            --head-sha the reviewed head A and
                                            the PR head equal to fixerCommit, or a
                                            base merge after it that the full
                                            base-merge carry classifier accepts
                                            (ADR 0294).
                                            Updates A's comment to clean and
                                            records the fixer commit. Also needs --verdict
                                            clean (or omitted when
                                            --findings-ledger carries an
                                            overallVerdict), and refuses when
                                            A has no draft_gate comment or that
                                            comment is already clean or
                                            converged.
  --findings-ledger <path>                  Path to this round's
                                            write-gate-findings-log.mjs ledger
                                            ({ repo, pr, gate, headSha, verdict,
                                            findings[], executionMode?,
                                            inlineReason?, overallVerdict?,
                                            verifiedItems?, priorItems?,
                                            followUpFromHead? (review only) }): the durable
                                            findings log under the main checkout's
                                            tmp/gate-findings/<owner-name>/pr-<N>/
                                            <gate>-<headSha>.json. The consolidate-
                                            fanin or judge-pass --ledger-out file
                                            is NOT accepted (it has no repo, pr,
                                            gate or headSha). The judge verdict
                                            reaches this poster only through that
                                            log. A clean
                                            draft_gate or pre_approval_gate post
                                            that stands then runs the
                                            close-gate-findings.mjs passes with
                                            this ledger and --allowed-refs and
                                            returns the result as gateClose (or
                                            closeError when the close failed).
                                            A fan-out
                                            draft/pre-approval post refuses
                                            ledger findings without
                                            judgeDisposition unless a judged
                                            --findings-json finding with the
                                            same summary covers each one. For
                                            pre_approval_gate (never draft_gate),
                                            the poster first ticks those exact
                                            verifiedItems labels, then composes.
                                            The tick runs only when the ledger
                                            provenance is consistent and records
                                            a fresh acceptance-criteria or
                                            pr-checklist angle (and, for
                                            fanout_fanin, passes angle
                                            coverage). It ticks only labels that
                                            are unchecked PR-body AC/DoD items
                                            or unchecked linked-issue AC items;
                                            a failed body fetch or edit posts no
                                            verdict. Turns the posted review
                                            into the round's single finding
                                            surface: an in-diff file:line finding that
                                            may open a thread becomes an inline review
                                            comment (GATE-COMMENT-INLINE-SEVERITY-FLOOR),
                                            every other finding is listed in the body,
                                            and the
                                            per-angle breakdown degrades to
                                            \`angle → verdict (+ count)\` one-liners
                                            so no finding's text is rendered twice.
                                            A candidate already covered by an
                                            OWN-AUTHORED review body or review
                                            thread (fingerprint match, resolved
                                            threads included) is dropped before
                                            posting; an act finding, and a rejected
                                            high in draft_gate and
                                            pre_approval_gate, is dropped only
                                            by a thread, and an update ignores the
                                            body it rewrites. Omit it and the body keeps the
                                            full per-angle breakdown, with no
                                            inline comments. For --execution-mode
                                            fanout_fanin WITHOUT --findings-json (a
                                            withheld/over-budget round), this
                                            ledger's recorded \`provenance.perAngle\`
                                            is the mandatory-angle-coverage proof:
                                            it is re-validated against the gate's
                                            mandatoryAngles and the post is refused
                                            (naming the missing angle(s)) when it
                                            does not cover them, or when the ledger
                                            records no valid provenance. A
                                            fanout_fanin verdict WITHOUT
                                            --findings-json on a gate that
                                            configures mandatory angles
                                            (gates.<gate>.angles entries with
                                            mandatory: true) REQUIRES this
                                            flag; omitting both is refused.
  --gate <draft_gate|pre_approval_gate|review>     Auto-resolved from coordination state (draft_gate/pre_approval_gate only; review is never auto-resolved)
                                            when omitted. Explicit gate is validated
                                            against allowed coordination actions.
  --submit <pending|comment|request-changes|approve|discard>
                                            SCOPED TO --gate review ONLY (#1840):
                                            how the review's own PR review is
                                            submitted. Passing --submit on
                                            draft_gate/pre_approval_gate is
                                            REJECTED (they always submit COMMENT
                                            — GATE-COMMENT-NON-SUBSTITUTION, a
                                            clean pre-approval must stay a
                                            submitted visible evidence surface).
                                            \`pending\` creates the review with
                                            GitHub's \`event\` OMITTED — an
                                            author-only draft, invisible to other
                                            reviewers until submitted.
                                            \`comment\` (the default when
                                            --submit is omitted) submits a
                                            COMMENT review, today's behavior.
                                            \`request-changes\`/\`approve\` submit
                                            with that GitHub review event — a
                                            native GitHub branch-protection
                                            signal independent of any dev-loops
                                            gate. When the caller already has an
                                            own PENDING review on the same head,
                                            \`comment\`/\`request-changes\`/
                                            \`approve\` SUBMIT that pending review
                                            via /reviews/<id>/events (preserving
                                            its inline comments) instead of
                                            creating a second one, which 422s
                                            (#1912). \`pending\` leaves that
                                            draft. Without --human-opener-file,
                                            it replaces a draft whose
                                            review-ledger line is absent or
                                            does not name the --findings-ledger
                                            loggedAt. \`discard\` DELETES the
                                            caller's own pending review. Every
                                            mode refuses with
                                            own_pending_review_blocks_post over
                                            an own pending review that does not
                                            carry the review gate header, and
                                            that review stays untouched. --auto
                                            (headless) allows only
                                            \`pending\`/\`comment\`; \`approve\`/
                                            \`request-changes\`/\`discard\` are
                                            REFUSED headless so automation can
                                            never auto-approve, auto-block, or
                                            auto-delete — they are reachable only
                                            through an interactive choice. #1888/
                                            #1912: they additionally REQUIRE
                                            --interactive-confirm even WITHOUT
                                            --auto (the flag's absence proves
                                            nothing — a headless caller can
                                            simply omit it), so they fail
                                            closed unless provably interactive.
  --interactive-confirm                    The explicit interactive-confirmation
                                            token for --submit
                                            approve|request-changes|discard
                                            (#1888/#1912). It is also required
                                            with --human-opener-file on comment|approve.
                                            Alone it only PREVIEWS (ADR 3905), with
                                            every --submit mode: the call writes
                                            nothing and returns action "preview"
                                            with previewBody,
                                            previewComments ([{ path, line,
                                            body }], the inline comments;
                                            absent on discard and over the
                                            caller's own submitted review) and
                                            previewSha256 (the sha256 of
                                            the submit mode, a newline and
                                            previewBody); rerun with
                                            --confirmed-preview <previewSha256>
                                            to submit that mode and body.
                                            Pass it ONLY from the review skill's
                                            interactive multiple-choice submit
                                            step after a human made the choice;
                                            it is not a headless bypass and is
                                            refused together with --auto.
  --confirmed-preview <sha256>             SCOPED TO --gate review ONLY. The
                                            previewSha256, the sha256 of the submit
                                            mode, a newline and previewBody.
                                            Needs --interactive-confirm, refused
                                            with --auto. The submit mode and body are
                                            recomputed and submitted only when
                                            that sha256 matches; a
                                            mismatch is refused before any write.
  --human-opener-file <path>               SCOPED TO --gate review ONLY. Human-style
                                            review: the file's content is the visible
                                            opener and the draft body sits in a
                                            collapsed details block. With --submit
                                            pending it rewrites the own same-head
                                            pending draft in place (no
                                            --interactive-confirm); with comment|approve
                                            it submits that draft (requires
                                            --interactive-confirm; approve rewrites the
                                            block's Next action line). Refused with --auto, an
                                            opener with an unclosed code fence, an
                                            HTML comment, declaration, processing
                                            instruction (<?) or block tag, or a
                                            gate, head SHA or verdict field line.
  --require-pending                        SCOPED TO --gate review ONLY. Refuse before
                                            any mutation unless an own same-head
                                            pending review draft exists. The printed
                                            submitCommand carries it.
  --new-round                              SCOPED TO --gate review ONLY. Bypass
                                            the same-head submitted-review dedup
                                            and force a FRESH review round even
                                            when the caller's own submitted
                                            review already exists at this head.
                                            The deliberate path for an intended
                                            additional round, and the escape
                                            hatch when a correction needs a new
                                            inline comment a submitted review
                                            cannot carry.
  --auto                                   Headless/non-interactive run (mirrors
                                            scripts/projects/add-queue-item.mjs's
                                            --auto). Only meaningful together with
                                            --gate review --submit: restricts
                                            --submit to pending/comment.
  --lightweight                             This PR is light-dispatched (#1210):
                                            resolve the Copilot round cap as
                                            min(lightMode.maxCopilotRounds ?? 1,
                                            refinement.maxCopilotRounds) instead of
                                            refinement.maxCopilotRounds alone.
  --findings-severity-counts <json>         JSON object mapping severity to count
                                             (e.g. '{"high":0,"medium":0}').
                                             Required for --verdict clean when
                                             blockCleanOnFindingSeverities is configured,
                                             unless a clean --findings-ledger supplies them.
                                             Also, when given alongside --findings-json, its
                                             known-severity (high/medium/low/question/nit)
                                             values are SUMMED and used as the posted
                                             "Findings summary:" total whenever that sum is
                                             HIGHER than --findings-json's own (possibly
                                             budget-marked) count — pass a fan-in's true,
                                             unbudgeted "severityCounts" here so the digest
                                             never undercounts a marker-collapsed round. A
                                             zero or partial counts object never lowers the
                                             digest below --findings-json's own real count.
  --execution-mode <fanout_fanin|inline_single_agent>
                                            How the gate review was executed.
                                            Defaults to inline_single_agent. The stderr
                                            warning that the fan-out/fan-in sub-loop
                                            was not run fires when the posted
                                            executionMode resolves to inline_single_agent
                                            (a defaulted mode that a fanout_fanin
                                            ledger promotes does not warn). Inline
                                            runs REQUIRE --inline-reason.
  --inline-reason <text>                    REQUIRED when executionMode resolves to
                                            inline_single_agent (the default mode):
                                            short reason recorded for why the gate
                                            ran inline. A bare call with neither
                                            --execution-mode nor --inline-reason
                                            errors, except that with --findings-ledger
                                            the ledger's executionMode decides. Optional and ignored (dropped)
                                            for --execution-mode fanout_fanin.
                                            With --findings-ledger and no flag, an inline
                                            ledger's non-blank inlineReason is used; an
                                            explicit flag wins. An inline ledger written
                                            by write-gate-findings-log carries both the
                                            reason and overallVerdict, so
                                            --findings-ledger alone suffices. A pre_approval_gate
                                            post ticks the ledger's verifiedItems when the
                                            ledger and the posted mode are both
                                            inline_single_agent (no provenance needed);
                                            a fan-out ledger needs a fresh
                                            acceptance-criteria or pr-checklist review.
  --allowed-refs <csv>                      Comma-separated numeric issue/PR ids to
                                            allow as deliberate cross-references in
                                            the posted verdict body and any inline/
                                            body-filed finding text (the
                                            no-ids-in-comments guard refuses any
                                            other bare #<digits>).
  (size evidence)                           For --gate pre_approval_gate the poster
                                            derives the PR's size budget in-process
                                            via evaluatePrSizeBudget against the
                                            PR's base ref and records the outcome
                                            and whether any T1 file is in the diff
                                            (t1SliceLoc > 0) as the
                                            **Size-budget outcome/T1 slice** lines.
                                            --size-budget-json is removed. When the
                                            diff cannot be read, the poster refuses
                                            before publishing; run
                                            \`git fetch origin <baseRefName>\` and
                                            post again. When the PR base ref cannot
                                            be read, post again. --gate draft_gate/review
                                            render no size evidence, which the
                                            size-budget merge gate
                                            (@dev-loops/core/loop/size-budget-merge-gate)
                                            fails closed on, never as a silent pass.
                                            When the outcome is block, the command
                                            writes the reasons to stderr after the
                                            post, unless --silent is set.
  --judge-spec-source <issue|pr_body|pr_scope|none|unavailable>
                                            SCOPED TO --gate review ONLY. Records which spec the
                                            judge used (or why it did not run) as one
                                            \`**Judge spec:**\`/\`**Judge:**\` line on the review body.
                                            REQUIRED when the --findings-ledger holds findings;
                                            issue|pr_body|pr_scope need every finding judged,
                                            none|unavailable need none judged (fail closed).
  --judge-unavailable-reason <spec_cannot_decide|judge_failed>
                                            Required with --judge-spec-source unavailable and
                                            refused with every other source.
  --spec-authority <path>                   The spec-context.mjs --identity-out file:
                                            JSON { specDigest, headSha, contentDigest,
                                            checkedCriteria } (ADR 0061). A clean
                                            draft_gate or pre_approval_gate post is
                                            refused while a human-decision record pins
                                            the round's specDigest. A clean post with no
                                            known specDigest is refused while the PR has
                                            any human-decision record, an answered one
                                            included. The judge's
                                            spec-authority-verdict.json is NOT accepted.
                                            When supplied, stamps the RETURNED result
                                            (the durable verdict record this call reports;
                                            this script posts no file) with the pinned
                                            revision identity via the ONE shared stamp
                                            helper. The flag also pins the spec for the
                                            ac:<n>/dod:<n> tick skips and for the
                                            "Spec change:" line. When absent, the
                                            poster uses the findings ledger's
                                            specAuthority.specDigest for both, and
                                            the result carries no specAuthority field.
                                            A draft_gate or pre_approval_gate digest
                                            that differs from the earliest draft_gate
                                            findings log adds that line to the body
                                            (SPEC-AUTHORITY-SPEC-CHANGE-RECORD).
  --context-tmp-root <path>                 Root tmp directory holding this round's
                                            gate-context bundle, including the
                                            <gate>-<head>.validation.json artifact a
                                            fanout_fanin verdict requires. Default:
                                            tmp. When resolve-validation.mjs used an
                                            explicit --tmp-root, pass that same path.
Output (stdout, JSON):
  {
    "ok": true,
    "action": "created"|"updated"|"noop",
    "repo": "owner/repo",
    "pr": 17,
    "gate": "draft_gate",
    "headSha": "abc1234",
    "currentHeadSha": "abc1234",
    "surface": "review",
    "commentId": 101,
    "commentUrl": "https://github.com/owner/repo/pull/17#pullrequestreview-101",
    "round": 1,
    "inlineComments": 2,
    "bodyFiled": 1,
    "suppressed": 0
  }
  \`commentId\`/\`commentUrl\` identify the posted PR review (a legacy verdict issue
  comment when \`surface\` is "issue_comment"). \`round\`/\`inlineComments\`/
  \`bodyFiled\`/\`suppressed\` are present only for a --findings-ledger round.
  \`specChange: { baselineHeadSha }\` is present only when the posted spec digest
  differs from the earliest draft_gate findings log.
  \`openEarlierItems\` (present only for \`gate: "review"\` when the ledger's
  \`priorItems\` hold an item that is not \`addressed\`) lists those items.
  \`submit\` (present only for \`gate: "review"\`) echoes the resolved --submit
  mode (\`pending\` when left as an author-only draft, otherwise the submitted
  event's mode) — \`pending\` means \`commentUrl\` is invisible to other
  reviewers until a human submits it.
  \`submitCommand\` and \`openerPath\` (present only for \`gate: "review"\` with
  \`submit: "pending"\` when the result leaves a pending draft: action \`created\`, or
  \`noop\` over an own same-head pending draft): \`submitCommand\` is the
  ready-to-run Phase 4 re-run (--submit comment; swap \`comment\` for \`approve\`
  to approve). For a human PR author it ends with --human-opener-file
  <openerPath> --interactive-confirm. For a mechanical mode, drop
  --human-opener-file <openerPath>; approve, request-changes and discard also
  need --interactive-confirm (add it to the bot command), and only comment
  drops it. \`openerPath\` is where the coordinator writes the opener, and it is
  absent for a bot author. \`commentUrl\` is the pending draft's URL.
A \`warning\` field is included when a gate comment for the same gate already
exists on a different head SHA (the old comment is stale for the current head).
Error output (stderr, JSON):
  { "ok": false, "error": "...", "usage": "..." }
  { "ok": false, "error": "..." }
${JQ_OUTPUT_USAGE}
Exit codes:
  0  Success
  1  Argument error, gh failure, or contradictory gate evidence
  2  Invalid --jq filter
  3  Comment trust config refused (stderr JSON with a state field)`.trim();
const parseError = buildParseError(USAGE);
function rejectRemovedFlag(token, recovery) {
  throw parseError(`${token} has been removed. ${recovery}`);
}
const normalizeGateName = normalizeGateShared;
const normalizeVerdict = normalizeVerdictShared;
function normalizeExecutionMode(value) {
  const normalized = typeof value === "string" ? value.trim().toLowerCase() : "";
  return GATE_EXECUTION_MODES.has(normalized) ? normalized : null;
}
// Entity-encode the two literal delimiters this repo's own machine-artifact
// markers open/close on (`<!--`/`-->`, see copilot-helpers.mjs's
// GATE_MACHINE_ARTIFACT_MARKER_RE) so a free-text field can never quote one
// at column 0 of a rendered verdict comment and be mistaken for a genuine
// machine artifact by the shared comment summarizers. This covers the
// free-text findings-summary/next-action/--findings-file paths below, which
// render with newlines preserved and no other escaping. The same free text also
// gets every bare operator-owned phrase wrapped in a code span (ADR 0258).
function encodeMachineArtifactMarkerDelimiters(value) {
  return wrapOperatorOwnedPhrases(value.replace(/<!--/gu, "&lt;!--").replace(/-->/gu, "--&gt;"));
}
// Blockquote-prefix every continuation line (2nd line onward) of a newline-preserving
// free-text field (currently only --findings-file content) before it is spliced into
// the rendered comment body. copilot-helpers.mjs's stripGateCommentMarkdown strips
// `#`/`**` but NOT a leading "> ", so a reviewer-controlled line inside the free
// text — e.g. "Next action: <spoof>" at column 0 — can never reach column 0 of its
// own logical line and match a field regex. Applied AFTER
// truncation/marker-delimiter-encoding so the blockquote markers themselves never
// count against the field's length budget or get re-encoded.
function blockquoteContinuationLines(value) {
  const lines = String(value).split(/\r?\n/u);
  if (lines.length <= 1) {
    return value;
  }
  return [lines[0], ...lines.slice(1).map((line) => `> ${line}`)].join("\n");
}
function normalizeRequiredText(value, flag) {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (normalized.length === 0) {
    throw parseError(`${flag} must be a non-empty string`);
  }
  if (flag === "--findings-summary") {
    return encodeMachineArtifactMarkerDelimiters(summarizeCheckpointVerdictText(normalized));
  }
  return encodeMachineArtifactMarkerDelimiters(enforcePostedCommentLimit(collapseWhitespace(normalized), MAX_GATE_COMMENT_TEXT_LENGTH, flag));
}
function collapseWhitespace(value) {
  return String(value).replace(/\s+/gu, " ").trim();
}
// Content rendered into an ACTUAL posted gate comment (operator --inline-reason,
// --next-action, findings summary, gate evidence note, structured findings render)
// is NEVER truncated — a silent/marker-bearing truncation reads as audit-trail
// corruption. Render in full up to a generous limit; beyond it, fail closed with
// an actionable error naming the over-long field and its limit, so the caller
// shortens the text before retrying.
// Stable machine-checkable tag on the length-bound throw below — consumers
// (e.g. consolidate-fanin.mjs's fitsRenderBudget/angleRenderCost) discriminate
// "over budget" from a shape/producer defect via this code, never by
// pattern-matching the human-readable message, which can be reworded freely.
const POSTED_COMMENT_LIMIT_EXCEEDED_CODE = "GATE_COMMENT_LIMIT_EXCEEDED";
export function isPostedCommentLimitError(err) {
  return err instanceof Error && err.code === POSTED_COMMENT_LIMIT_EXCEEDED_CODE;
}
function enforcePostedCommentLimit(value, limit, fieldLabel) {
  const text = String(value);
  if (text.length > limit) {
    // parseError (not a bare Error) so the JSON envelope carries `usage`, like
    // every other arg-validation failure in this CLI.
    throw Object.assign(
      parseError(
        `${fieldLabel} exceeds ${limit} chars (${text.length} chars); a posted gate comment is never truncated — shorten ${fieldLabel} and retry.`,
      ),
      { code: POSTED_COMMENT_LIMIT_EXCEEDED_CODE },
    );
  }
  return text;
}
// Bound a digest excerpt (a single captured CI/failure log line) to a length
// with a plain ellipsis — NEVER the `…[truncated N chars]` marker, which the
// posted-comment contract forbids from appearing in any posted comment. The
// excerpt is lossy-by-design condensation of captured output (not authored
// prose), so it bounds rather than fails closed.
function boundExcerpt(text, limit) {
  const value = String(text);
  return value.length > limit ? `${value.slice(0, limit - 1)}…` : value;
}
function pushUnique(values, value) {
  if (value.length > 0 && !values.includes(value)) {
    values.push(value);
  }
}
function formatValidationCounts(counts) {
  const orderedKeys = ["tests", "pass", "fail", "skipped", "todo", "cancelled", "suites"];
  const parts = orderedKeys
    .filter((key) => Number.isInteger(counts[key]))
    .map((key) => `${key}: ${counts[key]}`);
  return parts.length > 0 ? parts.join(", ") : null;
}
function buildVerboseValidationSummary(lines) {
  const commands = [];
  const counts = Object.create(null);
  let ciLine = null;
  let failureExcerpt = null;
  let sawPassedSignal = false;
  for (const rawLine of lines) {
    const line = collapseWhitespace(rawLine.replace(/^[*-]\s*/u, ""));
    if (line.length === 0) {
      continue;
    }
    const commandMatch = line.match(/^(?:>|\$)\s*(.+)$/u);
    if (commandMatch) {
      pushUnique(commands, collapseWhitespace(commandMatch[1]));
      continue;
    }
    const countMatch = line.match(/^(?:ℹ\s*)?(tests|suites|pass|fail|cancelled|skipped|todo)\s*:?\s*(\d+)$/iu);
    if (countMatch) {
      counts[countMatch[1].toLowerCase()] = Number.parseInt(countMatch[2], 10);
      continue;
    }
    if (
      ciLine === null
      && /\b(?:github\s+ci|ci|checks?|workflow)\b/i.test(line)
      && /\b(?:pass(?:ed)?|green|success(?:ful)?|fail(?:ed)?|red|pending|blocked)\b/i.test(line)
    ) {
      ciLine = boundExcerpt(line, MAX_GATE_COMMENT_EXCERPT_LENGTH);
      continue;
    }
    if (
      failureExcerpt === null
      && (/^✖\s*/u.test(line) || /^FAIL\b/u.test(line) || /\b(?:AssertionError|TypeError|ReferenceError|SyntaxError)\b/u.test(line) || /\bError:/u.test(line))
    ) {
      failureExcerpt = boundExcerpt(line.replace(/^✖\s*/u, ""), MAX_GATE_COMMENT_EXCERPT_LENGTH);
      continue;
    }
    if (/\bpass(?:ed)?\b/i.test(line)) {
      sawPassedSignal = true;
    }
  }
  const parts = [];
  if (commands.length > 0) {
    parts.push(`commands: ${commands.join(", ")}`);
  }
  const countLine = formatValidationCounts(counts);
  if (countLine) {
    parts.push(countLine);
  }
  if (ciLine) {
    parts.push(`ci: ${ciLine}`);
  }
  const sawStructuredSignal = commands.length > 0 || countLine !== null || ciLine !== null || failureExcerpt !== null;
  if (failureExcerpt) {
    parts.push(`failure excerpt: ${failureExcerpt}`);
  } else if (Number.isInteger(counts.fail) && counts.fail > 0) {
    parts.push("validation: failed");
  } else if (!countLine && sawPassedSignal && sawStructuredSignal) {
    parts.push("validation: passed");
  }
  return parts.length > 0 ? parts.join("; ") : null;
}
export function summarizeCheckpointVerdictText(value, limit = MAX_GATE_COMMENT_TEXT_LENGTH) {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (normalized.length === 0) {
    return "";
  }
  const flat = collapseWhitespace(normalized);
  if (!/[\r\n]/u.test(normalized)) {
    return enforcePostedCommentLimit(flat, limit, "findings summary");
  }
  const lines = normalized.split(/\r?\n/u);
  const verboseSummary = buildVerboseValidationSummary(lines);
  return enforcePostedCommentLimit(verboseSummary ?? flat, limit, "findings summary");
}
// One home for the --human-opener-file flag refusals; the parse path and postCheckpointVerdict both call it.
function assertHumanOpenerFlags(options, submit, makeError) {
  const interactiveRecovery = "run the interactive submit choice (--interactive-confirm with --submit comment or approve, never --auto)";
  const refuse = (reason, recovery) => Object.assign(makeError(`--human-opener-file refused: ${reason} Recovery: ${recovery}.`), { recovery });
  if (options.gate !== "review") throw refuse("it is scoped to --gate review.", "pass --gate review");
  if (options.auto) throw refuse("it is refused with --auto.", submit === "pending" ? "drop --auto (a pending opener post needs no --interactive-confirm)" : interactiveRecovery);
  // A pending draft is author-only and sends no review event, so the pending opener needs no confirm token (ADR 3905).
  if (submit !== "pending" && options.interactiveConfirm !== true) throw refuse("it requires --interactive-confirm.", interactiveRecovery);
  if (submit == null) throw refuse("it requires --submit pending, comment or approve.", interactiveRecovery);
  if (submit !== "pending" && submit !== "comment" && submit !== "approve") throw refuse(`--submit ${submit} is not supported (only pending, comment or approve).`, interactiveRecovery);
}
// Human-style body (ADR 0335, ADR 3905): the opener, then the mechanical body in a collapsed block.
// A body that already carries the wrapper is unwrapped first, so a pending re-run and the later submit never nest the block.
// On approve the block's Next action line says the PR is approved; the line stays because parseGateReviewCommentBody requires it.
// A human-mode body (ADR 3911) already holds its visible part and its one collapsed block, so it is kept from the boundary line on and only the opener is replaced.
function wrapHumanReviewBody(opener, body, { approve = false } = {}) {
  const boundary = body.indexOf(HUMAN_REVIEW_BOUNDARY);
  let inner = boundary >= 0 ? body.slice(boundary).trimEnd() : unwrapReviewDetails(body);
  const at = inner.lastIndexOf("**Next action:**");
  if (approve && at >= 0) {
    const eol = inner.indexOf("\n", at);
    inner = `${inner.slice(0, at)}**Next action:** none; the reviewer approved this PR.${eol < 0 ? "" : inner.slice(eol)}`;
  }
  return boundary >= 0 ? `${opener}\n\n${inner}\n` : `${opener}\n\n${REVIEW_DETAILS_OPEN}${inner}${REVIEW_DETAILS_CLOSE}\n`;
}
// The visible part of a human-mode review body (ADR 3911): the boundary line, then "A few more things" (every finding without an inline comment that the judge disposed act or left unjudged) and "Later, not for this PR" (judge defer).
// A judge-rejected finding renders nothing here; it stays in the collapsed block.
// Each section renders one item per judge cluster (integer clusterId, else the finding fingerprint): the highest-severity member, first on a tie, supplies the severity and location, and its judgeTitle (else its summary) is the text.
// The caller drops every member of a cluster that has an inline comment.
function renderHumanReviewPart(findings, { repo, headSha }) {
  const item = (finding) => {
    const severity = normalizeSeverity(finding?.severity);
    const text = stripHumanLead(finding?.judgeTitle ?? finding?.summary ?? "").replace(/\s+/g, " ").trim();
    // A question keeps its whole summary so the reader sees the question itself.
    const sentence = text && severity === "question" ? humanSentence(text, PROBLEM_CAP) : escapeProse(firstSentence(text));
    const location = renderBodyOnlyFindingLocation({ file: resolveFindingFile(finding), line: finding?.line }, { repo, headSha });
    return `- ${humanLeadLabel(severity) ?? "**note:**"} ${sentence || "no summary recorded"}${location}`;
  };
  const primaries = (members) => {
    const groups = new Map();
    for (const f of members) {
      const key = Number.isInteger(f?.clusterId) ? `cluster:${f.clusterId}` : `finding:${fingerprintFinding({ files: [resolveFindingFile(f) ?? ""], summary: f?.summary })}`;
      const best = groups.get(key);
      if (!best || severityRank(f?.severity) < severityRank(best.severity)) groups.set(key, f);
    }
    return [...groups.values()];
  };
  const list = (title, members) => (members.length === 0 ? [] : ["", `**${title}**`, "", ...primaries(members).map(item)]);
  // A question the judge moved from act to defer is about this PR, so it stays with the actionable items.
  const movedQuestion = (f) => f?.judgeDisposition === "defer" && f.judgeReason === QUESTION_DEFER_REASON && normalizeSeverity(f.severity) === "question";
  return [
    HUMAN_REVIEW_BOUNDARY,
    ...list("A few more things", findings.filter((f) => !f?.judgeDisposition || f.judgeDisposition === "act" || movedQuestion(f))),
    ...list("Later, not for this PR", findings.filter((f) => f?.judgeDisposition === "defer" && !movedQuestion(f))),
  ].join("\n");
}
// ADR 2149: the ledger's earlier items that the round did not confirm as addressed.
function openEarlierItemsOf(ledger) {
  return (ledger?.priorItems ?? []).filter((item) => item.status !== "addressed");
}
// ADR 3905: --interactive-confirm alone previews. The call writes nothing and returns the body it would submit with its sha256.
// The same call plus --confirmed-preview <sha256> submits only when the recomputed submit mode and body still hash to that value,
// so a discard or request-changes preview hash never confirms an approve over the same draft body.
function previewOrConfirm(options, submitMode, body, baseResult) {
  const previewSha256 = createHash("sha256").update(`${submitMode}\n${body ?? ""}`).digest("hex");
  if (options.confirmedPreview === undefined) return { ...baseResult, action: "preview", previewBody: body ?? "", previewSha256 };
  if (options.confirmedPreview !== previewSha256) {
    const recovery = "rerun without --confirmed-preview to print the current body and its previewSha256, then confirm that hash";
    throw Object.assign(new Error(`--confirmed-preview refused: the hash does not match the body that would be submitted now. Recovery: ${recovery}.`), { recovery });
  }
  return null;
}
// The inline comments of the caller's pending draft, for a preview that would submit or rewrite it. GitHub can omit `line`.
async function readDraftComments({ repo, pr }, reviewId, gh) {
  const pages = await runGhJson(["api", "--paginate", "--slurp", `repos/${repo}/pulls/${pr}/reviews/${reviewId}/comments?per_page=100`], gh);
  if (!Array.isArray(pages)) throw new Error(`Cannot preview: the inline comments of review ${reviewId} came back as ${typeof pages}, not a list of pages.`);
  return flattenPaginatedSlurp(pages).map(({ path, line, body }) => ({ path, ...(Number.isInteger(line) ? { line } : {}), body }));
}
// --confirmed-preview carries the hash of a previewed body, so it only means something next to --interactive-confirm.
function assertConfirmedPreviewFlags(options, makeError) {
  if (options.confirmedPreview === undefined) return;
  const recovery = "run the interactive submit choice without --confirmed-preview first (--interactive-confirm, never --auto), then rerun with the printed previewSha256";
  const refuse = (reason, fix = recovery) => Object.assign(makeError(`--confirmed-preview refused: ${reason} Recovery: ${fix}.`), { recovery: fix });
  if (options.gate !== "review") throw refuse("it is scoped to --gate review.", "drop --confirmed-preview, which only the review gate's --interactive-confirm preview prints");
  if (options.auto) throw refuse("it is refused with --auto.");
  if (options.interactiveConfirm !== true) throw refuse("it requires --interactive-confirm.");
  if (!/^[0-9a-f]{64}$/u.test(options.confirmedPreview)) throw refuse("the value must be the 64-character sha256 that the preview printed.");
}

export function parseUpsertCheckpointVerdictCliArgs(argv) {
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      repo: { type: "string" },
      pr: { type: "string" },
      gate: { type: "string" },
      "head-sha": { type: "string" },
      verdict: { type: "string" },
      "findings-summary": { type: "string" },
      "findings-file": { type: "string" },
      "findings-json": { type: "string" },
      "findings-ledger": { type: "string" },
      "operator-focus-file": { type: "string" },
      "converged-json": { type: "string" },
      "next-action": { type: "string" },
      "findings-severity-counts": { type: "string" },
      "execution-mode": { type: "string" },
      "inline-reason": { type: "string" },
      "allowed-refs": { type: "string" },
      lightweight: { type: "boolean" },
      submit: { type: "string" },
      "new-round": { type: "boolean" },
      auto: { type: "boolean" },
      "interactive-confirm": { type: "boolean" },
      "human-opener-file": { type: "string" },
      "confirmed-preview": { type: "string" },
      "require-pending": { type: "boolean" },
      "spec-authority": { type: "string" },
      "judge-spec-source": { type: "string" },
      "judge-unavailable-reason": { type: "string" },
      "context-tmp-root": { type: "string" },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  const options = {
    help: false,
    repo: undefined,
    pr: undefined,
    gate: undefined,
    headSha: undefined,
    verdict: undefined,
    findingsSummary: undefined,
    findingsFile: undefined,
    findingsJson: undefined,
    findingsLedger: undefined,
    operatorFocusFile: undefined,
    convergedJson: undefined,
    nextAction: undefined,
    findingsSeverityCounts: undefined,
    executionMode: undefined,
    inlineReason: undefined,
    allowedRefs: [],
    lightweight: false,
    submit: undefined,
    newRound: false,
    auto: false,
    interactiveConfirm: false,
    humanOpenerFile: undefined,
    requirePending: false,
    specAuthority: undefined,
    judgeSpecSource: undefined,
    judgeUnavailableReason: undefined,
    contextTmpRoot: undefined,
    jq: undefined,
    silent: false,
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
    if (REMOVED_FLAGS.has(token.rawName)) {
      rejectRemovedFlag(token.rawName, REMOVED_FLAGS.get(token.rawName));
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
    if (token.name === "gate") {
      const gate = normalizeGateName(requireTokenValue(token, parseError));
      if (!gate) {
        throw parseError(`--gate must be one of: ${GATE_NAMES.join(", ")}`);
      }
      options.gate = gate;
      continue;
    }
    if (token.name === "head-sha") {
      const headSha = normalizeFullHeadSha(requireTokenValue(token, parseError));
      if (!headSha) {
        throw parseError(FULL_HEAD_SHA_ERROR);
      }
      options.headSha = headSha;
      continue;
    }
    if (token.name === "verdict") {
      const verdict = normalizeVerdict(requireTokenValue(token, parseError));
      if (!verdict) {
        throw parseError("--verdict must be one of: clean, findings_present, blocked");
      }
      options.verdict = verdict;
      continue;
    }
    if (token.name === "findings-summary") {
      options.findingsSummary = normalizeRequiredText(requireTokenValue(token, parseError), "--findings-summary");
      continue;
    }
    if (token.name === "findings-file") {
      const rawPath = requireTokenValue(token, parseError).trim();
      if (rawPath.length === 0) {
        throw parseError("--findings-file must be a non-empty path");
      }
      options.findingsFile = rawPath;
      continue;
    }
    if (token.name === "findings-json") {
      const rawPath = requireTokenValue(token, parseError).trim();
      if (rawPath.length === 0) {
        throw parseError("--findings-json must be a non-empty path");
      }
      options.findingsJson = rawPath;
      continue;
    }
    if (token.name === "findings-ledger") {
      const rawPath = requireTokenValue(token, parseError).trim();
      if (rawPath.length === 0) {
        throw parseError("--findings-ledger must be a non-empty path");
      }
      options.findingsLedger = rawPath;
      continue;
    }
    if (token.name === "operator-focus-file") {
      const trimmed = requireTokenValue(token, parseError).trim();
      if (trimmed.length === 0) throw parseError("--operator-focus-file must not be empty/whitespace-only");
      options.operatorFocusFile = trimmed;
      continue;
    }
    if (token.name === "converged-json") {
      const rawPath = requireTokenValue(token, parseError).trim();
      if (rawPath.length === 0) {
        throw parseError("--converged-json must be a non-empty path");
      }
      options.convergedJson = rawPath;
      continue;
    }
    if (token.name === "next-action") {
      options.nextAction = normalizeRequiredText(requireTokenValue(token, parseError), "--next-action");
      continue;
    }
    if (token.name === "findings-severity-counts") {
      const raw = requireTokenValue(token, parseError);
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw parseError("--findings-severity-counts must be valid JSON");
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw parseError("--findings-severity-counts must be a JSON object mapping severity to count");
      }
      for (const [key, value] of Object.entries(parsed)) {
        if (!Number.isInteger(value) || value < 0) {
          throw parseError(`--findings-severity-counts.${key} must be a non-negative integer`);
        }
      }
      // Legacy severity spellings merge into their canonical key.
      options.findingsSeverityCounts = normalizeSeverityCounts(parsed);
      continue;
    }
    if (token.name === "execution-mode") {
      const mode = normalizeExecutionMode(requireTokenValue(token, parseError));
      if (!mode) {
        throw parseError("--execution-mode must be one of: fanout_fanin, inline_single_agent");
      }
      options.executionMode = mode;
      continue;
    }
    if (token.name === "inline-reason") {
      const reason = collapseWhitespace(requireTokenValue(token, parseError));
      if (reason.length === 0) {
        throw parseError("--inline-reason must be a non-empty string");
      }
      options.inlineReason = wrapOperatorOwnedPhrases(enforcePostedCommentLimit(reason, MAX_GATE_COMMENT_TEXT_LENGTH, "--inline-reason"));
      continue;
    }
    if (token.name === "allowed-refs") {
      options.allowedRefs = parseAllowedRefsCsv(requireTokenValue(token, parseError), "--allowed-refs", parseError);
      continue;
    }
    if (token.name === "submit") {
      const raw = requireTokenValue(token, parseError).trim().toLowerCase();
      if (!REVIEW_SUBMIT_MODES.has(raw)) {
        throw parseError("--submit must be one of: pending, comment, request-changes, approve, discard");
      }
      options.submit = raw;
      continue;
    }
    if (token.name === "new-round") {
      options.newRound = true;
      continue;
    }
    if (token.name === "auto") {
      options.auto = true;
      continue;
    }
    if (token.name === "interactive-confirm") {
      // Bare flag or `=true` confirms; an explicit `=false`/`=0`/`=no`, or an
      // EMPTY/whitespace-only value (`--interactive-confirm=`, the common
      // `--flag=$VAR` unset-expansion shape), must NOT confirm — an absent
      // value never confirms, same shape as ui-review-teardown.mjs's
      // --confirm: destructives stay gated unless truly asked.
      const confirmValue = token.value === undefined ? undefined : token.value.trim();
      options.interactiveConfirm = confirmValue === undefined || (confirmValue !== "" && !/^(false|0|no)$/iu.test(confirmValue));
      continue;
    }
    if (token.name === "human-opener-file") {
      options.humanOpenerFile = requireTokenValue(token, parseError).trim();
      continue;
    }
    if (token.name === "confirmed-preview") {
      options.confirmedPreview = requireTokenValue(token, parseError).trim().toLowerCase();
      continue;
    }
    if (token.name === "require-pending") {
      options.requirePending = true;
      continue;
    }
    if (token.name === "spec-authority") {
      options.specAuthority =requireTokenValue(token, parseError).trim();
      continue;
    }
    if (token.name === "judge-spec-source") {
      options.judgeSpecSource = requireTokenValue(token, parseError).trim();
      continue;
    }
    if (token.name === "judge-unavailable-reason") {
      options.judgeUnavailableReason = requireTokenValue(token, parseError).trim();
      continue;
    }
    if (token.name === "context-tmp-root") {
      options.contextTmpRoot = requireTokenValue(token, parseError).trim();
      if (options.contextTmpRoot.length === 0) throw parseError("--context-tmp-root requires a non-empty path");
      continue;
    }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    throw parseError(`Unknown argument: ${token.rawName}`);
  }
  // Default execution mode to inline_single_agent when omitted. inlineReason is
  // only meaningful for inline mode; drop it for fanout_fanin to avoid recording
  // a misleading reason.
  if (options.operatorFocusFile !== undefined && options.gate !== undefined && options.gate !== "draft_gate" && options.gate !== "pre_approval_gate") throw parseError("--operator-focus-file applies only to a draft_gate or pre_approval_gate post");
  options.executionMode = options.executionMode ?? DEFAULT_EXECUTION_MODE;
  if (options.executionMode !== "inline_single_agent") {
    options.inlineReason = undefined;
  }
  const missing = ["repo", "pr", "headSha", "verdict", "findingsSummary", ...(options.gate === "review" || options.findingsLedger ? [] : ["nextAction"])]
    .filter((key) => options[key] === undefined);
  // --findings-file, --findings-json and --findings-ledger (every gate)
  // each provide the findings body, so any of them satisfies the findingsSummary requirement.
  if (options.findingsFile || options.findingsJson || options.findingsLedger) {
    const fsIdx = missing.indexOf("findingsSummary");
    if (fsIdx !== -1) missing.splice(fsIdx, 1);
  }
  // --verdict is OPTIONAL when --findings-ledger is present: the consolidator's
  // computed `overallVerdict` (threaded into the durable ledger by
  // write-gate-findings-log.mjs from consolidate-fanin.mjs's --ledger-out) is
  // the source of truth, so the caller need not pass --verdict at all — it is
  // derived by default and a contradicting explicit value is refused at
  // enforcement time. The requirement is deferred to runtime
  // (upsertCheckpointVerdict) so a ledger whose `overallVerdict` is absent
  // (a legacy/inline ledger) still requires an explicit --verdict there.
  if (options.findingsLedger) {
    const vIdx = missing.indexOf("verdict");
    if (vIdx !== -1) missing.splice(vIdx, 1);
  }
  if (missing.length > 0) {
    throw parseError("upsert-checkpoint-verdict requires --repo, --pr, --head-sha, --verdict (or --findings-ledger carrying the consolidator's overallVerdict), --findings-summary (or --findings-file or --findings-json, or --findings-ledger on any gate), and --next-action (except on --gate review or with --findings-ledger)");
  }
  if (options.convergedJson && (options.gate !== "draft_gate" || !["clean", undefined].includes(options.verdict))) {
    const focusFlag = `--operator-focus-file ${options.operatorFocusFile === undefined ? "<path>" : shellQuote(options.operatorFocusFile)}`;
    throw Object.assign(parseError("--converged-json requires --gate draft_gate and --verdict clean (or omitted)"), options.gate === "pre_approval_gate"
      ? { recovery: `edit the PR body with scripts/github/edit-pr.mjs, then run \`loop gate-coordination --repo ${options.repo} --pr ${options.pr} ${focusFlag}\` and follow its \`nextAction\`` }
      : {});
  }
  // Contract (skills/copilot-pr-followup/SKILL.md): inline runs MUST pass
  // --inline-reason. Inline is the default mode, so a complete call that resolves
  // to inline without a reason errors here. fanout_fanin does not require a
  // reason. Checked after required-field validation so an incomplete call still
  // reports the missing-field error first.
  // With --findings-ledger the ledger's recorded mode decides, so the runtime repeats this check after the ledger read.
  if (!options.findingsLedger && options.executionMode === "inline_single_agent" && options.inlineReason === undefined) {
    throw parseError(INLINE_REASON_REQUIRED_MESSAGE);
  }
  // --submit is SCOPED TO --gate review ONLY. --gate review is never
  // auto-resolved (must be passed explicitly), so this covers both an
  // explicit non-review gate AND an omitted --gate (which would otherwise
  // auto-resolve to draft_gate/pre_approval_gate at runtime) — GATE-COMMENT-NON-SUBSTITUTION:
  // draft_gate/pre_approval_gate always submit a COMMENT review; a clean
  // pre-approval must stay a submitted, visible evidence surface, never
  // substitutable by a differently-submitted review.
  if (options.submit !== undefined && options.gate !== "review") {
    throw parseError(
      `--submit is scoped to --gate review only (draft_gate/pre_approval_gate always submit a COMMENT review and reject --submit — GATE-COMMENT-NON-SUBSTITUTION). Pass --gate review explicitly, or omit --submit.`,
    );
  }
  if (options.judgeSpecSource !== undefined || options.judgeUnavailableReason !== undefined) {
    if (options.gate !== "review") {
      throw parseError("--judge-spec-source and --judge-unavailable-reason are scoped to --gate review only; the lifecycle gates carry no judge-spec line.");
    }
    if (options.judgeSpecSource !== undefined && !JUDGE_SPEC_SOURCES.includes(options.judgeSpecSource)) {
      throw parseError(`--judge-spec-source must be one of: ${JUDGE_SPEC_SOURCES.join(", ")}`);
    }
    if (options.judgeSpecSource === "unavailable") {
      if (!JUDGE_UNAVAILABLE_REASONS.includes(options.judgeUnavailableReason)) {
        throw parseError(`--judge-spec-source unavailable requires --judge-unavailable-reason <${JUDGE_UNAVAILABLE_REASONS.join("|")}>`);
      }
    } else if (options.judgeUnavailableReason !== undefined) {
      throw parseError("--judge-unavailable-reason is accepted only with --judge-spec-source unavailable");
    }
  }
  // --new-round is the review-gate escape hatch that bypasses same-head
  // submitted-review dedup to force a fresh review; draft_gate/pre_approval_gate
  // dedup on their own visible-marker surface and have no such hatch.
  if (options.newRound && options.gate !== "review") {
    throw parseError(
      `--new-round is scoped to --gate review only (it forces a fresh review round past the same-head submitted-review dedup). Pass --gate review explicitly, or omit --new-round.`,
    );
  }
  if (options.requirePending && options.gate !== "review") {
    throw parseError(
      `--require-pending is scoped to --gate review only (it refuses a submit when no own same-head pending review draft exists). Pass --gate review explicitly, or omit --require-pending.`,
    );
  }
  // Headless/non-interactive safety: a review run under --auto may
  // only leave the review pending or submit it as a comment. approve/
  // request-changes carry GitHub-native branch-protection effects (satisfying
  // required approvals / blocking merge) independent of any dev-loops gate,
  // so automation must never reach them — they are reachable only via the
  // review skill's interactive multiple-choice.
  // Human-style refusals come first so they carry the human-style wording and a `recovery`.
  if (options.humanOpenerFile !== undefined) assertHumanOpenerFlags(options, options.submit, (message) => parseError(message));
  assertConfirmedPreviewFlags(options, (message) => parseError(message));
  if (options.gate === "review" && options.auto && options.submit !== undefined && !HEADLESS_ALLOWED_REVIEW_SUBMIT_MODES.has(options.submit)) {
    throw parseError(
      `--submit ${options.submit} is not allowed with --auto (headless review runs may only leave a review pending or submit it as a comment); approve/request-changes/discard are reachable only via the interactive submit choice.`,
    );
  }
  // Discard is destructive (deletes the caller's own pending review),
  // so it fails closed exactly like approve/request-changes: reachable only via
  // the interactive submit choice, never headless. Its own message so a
  // discard caller is told precisely what is required. Checked before the
  // approve/request-changes guard so discard never borrows their wording.
  if (options.gate === "review" && options.submit === "discard" && !options.interactiveConfirm) {
    throw parseError(
      `--submit discard requires --interactive-confirm (fail closed, #1912): discarding deletes the caller's own pending review, reachable only via the review skill's interactive submit choice. Headless/agent callers may use --submit pending or --submit comment.`,
    );
  }
  // Provable interactivity, not caller self-identification: --auto's absence
  // proves nothing (a headless caller could simply omit it and post an
  // APPROVE review, a branch-protection signal independent of any dev-loops
  // gate), so approve/request-changes fail closed unless the caller carries
  // the explicit --interactive-confirm token, reachable only via the review
  // skill's interactive submit choice. --auto still refuses
  // regardless of the token (checked above first, so the more specific
  // headless error wins).
  if (options.gate === "review" && options.submit !== undefined && !HEADLESS_ALLOWED_REVIEW_SUBMIT_MODES.has(options.submit) && !options.interactiveConfirm) {
    throw parseError(
      `--submit approve|request-changes requires --interactive-confirm (fail closed unless provably interactive, #1888): these are GitHub-native branch-protection signals, reachable only via the review skill's interactive submit choice. Headless/agent callers may use --submit pending or --submit comment.`,
    );
  }
  try {
    parseRepoSlug(options.repo);
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  return options;
}
// The closed set of disposition values that mark a blocking finding as already
// resolved without changing its severity. Declared as a literal (not derived
// from VALID_DISPOSITIONS by subtraction) so a disposition added there later
// defaults to still-blocking by construction, rather than silently landing in
// this set. The assertion below fails loudly if this set ever drifts to
// include a value VALID_DISPOSITIONS does not, rather than drifting fail-open.
// Anything outside this set — missing, "accepted-for-fix", "deferred",
// "needs-answer", or an unrecognized/typo'd string — must still count as blocking.
const RESOLVED_DISPOSITIONS = new Set(["disputed", "operator_acknowledged"]);
for (const disposition of RESOLVED_DISPOSITIONS) {
  if (!VALID_DISPOSITIONS.has(disposition)) {
    throw new Error(`RESOLVED_DISPOSITIONS contains "${disposition}", which is not in write-gate-findings-log.mjs's VALID_DISPOSITIONS`);
  }
}
// Thin aliases onto the canonical code-span/prose sanitizer pair
// (post-gate-findings.mjs's sanitizeCodeSpan/sanitizeInline) — one shared
// implementation so the two files can never drift out of parity. Behavior is
// documented at that owner; sanitizeStructuredCodeSpan renders enum
// labels/paths/refs, sanitizeStructuredInline renders bare labels (severity, angle).
// The finding summary goes through escapeProse, not these.
const sanitizeStructuredCodeSpan = sanitizeCodeSpan;
const sanitizeStructuredInline = sanitizeInline;
// Normalize a single finding object into a deterministic render entry, or null
// when it carries no usable summary.
function normalizeStructuredFinding(f) {
  if (!f || typeof f !== "object" || Array.isArray(f)) {
    return null;
  }
  // Validated before the empty-summary return so an unparseable entry cannot carry an unchecked remedyKind.
  if (f.remedyKind !== undefined && f.remedyKind !== "evidence_only" && f.remedyKind !== "pr_body") throw new Error(`finding remedyKind must be "evidence_only" or "pr_body"`);
  const summary = typeof f.summary === "string" ? f.summary.trim() : "";
  if (summary.length === 0) {
    return null;
  }
  const entry = {
    // Alias-normalized so a legacy-spelled input can never render the retired
    // word in a freshly posted comment (sort rank and label stay in sync).
    severity: typeof f.severity === "string" ? /** @type {string} */ (normalizeSeverity(f.severity.trim())) : "",
    summary,
  };
  if (typeof f.file === "string" && f.file.trim().length > 0) {
    entry.file = f.file.trim();
  } else if (Array.isArray(f.files)) {
    // Flat consolidated findings (toFindingsLogShape) carry a `files` array
    // rather than a single `file`; surface the first entry as the location ref.
    const file = f.files.find((x) => typeof x === "string" && x.trim().length > 0);
    if (file) {
      entry.file = file.trim();
    }
  }
  if (typeof f.line === "number" && Number.isFinite(f.line)) {
    entry.line = f.line;
  }
  if (typeof f.disposition === "string" && f.disposition.trim().length > 0) {
    entry.disposition = f.disposition.trim();
  }
  // Preserve the judge's relevance-based dispositions so the
  // structured findings render shows what was consciously not acted on.
  if (typeof f.judgeDisposition === "string" && f.judgeDisposition.trim().length > 0) {
    entry.judgeDisposition = f.judgeDisposition.trim();
  }
  if (typeof f.judgeReason === "string" && f.judgeReason.trim().length > 0) {
    entry.judgeReason = f.judgeReason.trim();
  }
  if (f.remedyKind !== undefined) entry.remedyKind = f.remedyKind;
  if (Number.isInteger(f.followUpIssueNumber) && f.followUpIssueNumber > 0) {
    entry.followUpIssueNumber = f.followUpIssueNumber;
  }
  return entry;
}
// Sort findings by severity (high first, unknown/missing last) for
// deterministic output, preserving input order within a severity.
// severityRank (@dev-loops/core/loop/gate-fanin) is the one rank rule this
// and consolidate-fanin.mjs's angleWorstSeverityRank both share, so the two
// can never drift on how an unknown severity ranks.
function sortStructuredFindings(findings) {
  findings.sort(
    (a, b) => severityRank(a.severity) - severityRank(b.severity),
  );
  return findings;
}
// Does this item look like a NESTED per-angle entry (consolidateFanin's INPUT
// shape: { angle, verdict?, findings: [...] })? It must carry a `findings`
// ARRAY — that, not the presence of an `angle` string, is what distinguishes a
// per-angle section from a single flat finding.
function looksLikePerAngleEntry(item) {
  return Boolean(item) && typeof item === "object" && !Array.isArray(item) && Array.isArray(item.findings);
}
// Does this item look like a FLAT per-finding entry (consolidateFanin's OUTPUT /
// toFindingsLogShape shape: { severity, summary, angle?, file?/files?, ... })? It
// carries a summary (and typically a severity) but NO nested `findings` array.
function looksLikeFlatFinding(item) {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    return false;
  }
  if (Array.isArray(item.findings)) {
    return false;
  }
  return typeof item.summary === "string" && item.summary.trim().length > 0;
}
// Build a render-ready per-angle section from a nested entry. A missing/blank
// angle is NOT dropped — its findings still matter for the verdict — so it
// renders under a `general` fallback label.
//
// A finding that normalization CANNOT interpret (no usable summary, or not an
// object) is NEVER silently dropped: it is tracked on the section's
// `unparseable` list so the clean-verdict cross-check can still see a
// blocking severity it carries, and the rendered comment can surface it
// explicitly as unparseable — distinguishable from "this finding is not
// blocking". The severity is read straight off the raw finding (when
// present) for that cross-check, without broadening what
// normalizeStructuredFinding accepts.
function buildAngleSectionFromNested(raw) {
  const trimmedAngle = typeof raw.angle === "string" ? raw.angle.trim() : "";
  const angle = trimmedAngle.length > 0 ? trimmedAngle : "general";
  const findings = [];
  const unparseable = [];
  for (const f of raw.findings) {
    const entry = normalizeStructuredFinding(f);
    if (entry) {
      findings.push(entry);
    } else if (f !== undefined) {
      // normalizeStructuredFinding rejected this entry (no usable summary, or
      // not an object). A bare `null` still counts: something occupied a
      // findings slot the guard cannot interpret, and dropping it silently is
      // exactly the fail-open this list exists to close. `undefined` (a sparse
      // array hole) is the one non-finding value skipped, since nothing was
      // emitted there at all.
      unparseable.push({ severity: readRawSeverity(f) });
    }
  }
  // renderGateReviewCommentBody re-normalizes an already-normalized section
  // (its structuredFindings argument); preserve any unparseable entries carried
  // on the input so re-normalization can never silently re-drop them.
  // The severity is re-read through readRawSeverity (not copied verbatim) so a
  // non-string severity on a hand-crafted/producer-drift section is coerced to
  // the same canonical vocabulary first-creation uses — never carried as a
  // non-string that normalizeSeverity would skip and the renderer would emit as
  // `[object Object]` (Copilot review feedback).
  if (Array.isArray(raw.unparseable)) {
    for (const u of raw.unparseable) {
      if (u && typeof u === "object") unparseable.push({ severity: readRawSeverity(u) });
    }
  }
  sortStructuredFindings(findings);
  const verdict = typeof raw.verdict === "string" && raw.verdict.trim().length > 0
    ? raw.verdict.trim()
    : (findings.length > 0 || unparseable.length > 0 ? "findings_present" : "clean");
  return { angle, verdict, findings, unparseable };
}
// Read the severity off a raw finding the normalizer rejected, so the
// clean-verdict cross-check can still decide whether an unparseable finding
// carries a blocking severity. Returns the normalized severity string
// (or "" when none is readable); an unknown/typo'd value normalizes to itself
// and then matches no blocking severity, same as a parseable unknown severity.
function readRawSeverity(f) {
  if (!f || typeof f !== "object") return "";
  if (typeof f.severity === "string" && f.severity.trim().length > 0) {
    return /** @type {string} */ (normalizeSeverity(f.severity.trim()));
  }
  return "";
}
// Group a FLAT per-finding array into per-angle sections, keyed by each
// finding's `.angle` field (findings without an angle are grouped under a
// shared "general" bucket so they are NOT dropped). The verdict for each
// section is derived from whether it carries findings.
function groupFlatFindingsByAngle(input) {
  const order = [];
  const byAngle = new Map();
  for (const f of input) {
    const entry = normalizeStructuredFinding(f);
    if (!entry) {
      continue;
    }
    const angle = typeof f.angle === "string" && f.angle.trim().length > 0
      ? f.angle.trim()
      : "general";
    if (!byAngle.has(angle)) {
      byAngle.set(angle, []);
      order.push(angle);
    }
    byAngle.get(angle).push(entry);
  }
  const angles = [];
  for (const angle of order) {
    const findings = sortStructuredFindings(byAngle.get(angle));
    angles.push({
      angle,
      verdict: findings.length > 0 ? "findings_present" : "clean",
      findings,
      // Flat per-finding input that lacks a usable summary is rejected by
      // normalizeStructuredFindings' unrecognized-item guard before this grouping
      // runs, so a flat section never carries an unparseable entry. Kept as an
      // empty array so the section shape matches the nested path and consumers
      // can read `angle.unparseable` uniformly.
      unparseable: [],
    });
  }
  return angles;
}
// Normalize the structured findings input into a deterministic, render-ready
// per-angle shape. Accepts BOTH recognizable shapes without silently zeroing
// findings:
//   1. NESTED per-angle (consolidateFanin INPUT):
//        [{ angle, verdict?, findings: [{ severity, summary, file?, line?, disposition? }] }]
//      → rendered one section per angle.
//   2. FLAT per-finding (consolidateFanin OUTPUT / toFindingsLogShape):
//        [{ severity, summary, angle?, file?|files?, line?, disposition? }]
//      → GROUPED by each finding's `.angle` into per-angle sections.
// Returns null when the input is empty/non-array (caller falls back to the
// free-text summary). THROWS when the input matches NEITHER shape, so a wrong
// input shape can never silently render an all-clean verdict. Exported so
// tests can drive this same parsing/validation without spawning a child
// process (see test/loop/consolidate-fanin.test.mjs).
export function normalizeStructuredFindings(input) {
  if (!Array.isArray(input) || input.length === 0) {
    return null;
  }
  // A gate verdict comment must NEVER silently hide/drop findings. If ANY item
  // in a non-empty payload is neither a recognizable per-angle entry nor a
  // recognizable flat finding, THROW rather than filter-and-proceed — an
  // unrecognized item (producer drift, malformed entry) could otherwise carry a
  // dropped finding the reviewer never sees.
  const unrecognized = input.filter(
    (item) => !looksLikePerAngleEntry(item) && !looksLikeFlatFinding(item),
  );
  if (unrecognized.length === input.length) {
    throw new Error(
      "--findings-json input is non-empty but matches neither recognized shape: "
      + "a per-angle array ([{ angle, verdict?, findings: [...] }]) or a flat "
      + "per-finding array ([{ severity, summary, angle?, ... }]). Refusing to "
      + "render an all-clean verdict from unrecognized findings.",
    );
  }
  if (unrecognized.length > 0) {
    throw new Error(
      "--findings-json input contains "
      + `${unrecognized.length} of ${input.length} item(s) that match neither a `
      + "per-angle entry (with a nested `findings` array) nor a flat per-finding "
      + "entry (with a non-empty `summary`). Refusing to silently drop them from a "
      + "gate verdict; fix the producer or remove the malformed entries.",
    );
  }
  const nestedCount = input.filter(looksLikePerAngleEntry).length;
  let angles;
  if (nestedCount > 0) {
    // Treat as per-angle. Any flat items mixed in are ambiguous; reject rather
    // than guess (mixing the two shapes is not a supported producer output).
    if (nestedCount !== input.length) {
      throw new Error(
        "--findings-json input mixes per-angle entries (with a nested `findings` "
        + "array) and flat per-finding entries; supply one shape or the other.",
      );
    }
    angles = [];
    for (const raw of input) {
      angles.push(buildAngleSectionFromNested(raw));
    }
  } else {
    angles = groupFlatFindingsByAngle(input);
  }
  return angles.length > 0 ? angles : null;
}
// Normalize a single flat (ledger/consolidator) finding into the same
// render-ready shape normalizeStructuredFinding produces, but also carrying
// its own `.angle` — flat findings (ledger-surfaced or flattened out of a
// per-angle section) are attributed to exactly one angle, unlike the nested
// per-angle shape where the angle lives on the section, not the finding.
function normalizeFlatFindingWithAngle(raw) {
  const entry = normalizeStructuredFinding(raw);
  if (!entry) return null;
  if (raw && typeof raw === "object" && typeof raw.angle === "string" && raw.angle.trim().length > 0) {
    entry.angle = raw.angle.trim();
  }
  return entry;
}
// A merged body-only row (see mergeSameDefectFindings): the primary's fields,
// every member angle in the angle suffix, and each distinct summary joined
// with "; ". A group of one normalizes exactly like any other finding.
function normalizeMergedBodyOnlyRow(finding) {
  const entry = normalizeFlatFindingWithAngle(finding);
  if (!entry || !Array.isArray(finding.mergedFindings)) return entry;
  const members = finding.mergedFindings.map((member) => normalizeFlatFindingWithAngle(member)).filter(Boolean);
  entry.angle = [...new Set(members.map((member) => member.angle).filter(Boolean))].join(", ");
  const summaries = new Map([[normalizeFindingSummary(entry.summary), entry.summary]]);
  for (const member of members) {
    const key = normalizeFindingSummary(member.summary);
    if (!summaries.has(key)) summaries.set(key, member.summary);
  }
  entry.summary = [...summaries.values()].join("; ");
  return entry;
}
// Flatten normalizeStructuredFindings' per-angle sections into the SAME flat
// finding shape normalizeFlatFindingWithAngle produces, so the no-ledger path
// (structuredFindings alone, no finding surface) and the ledger path can share
// one body-only list renderer. Each real finding is tagged with its own
// section's angle; an unparseable entry (never dropped) is tagged
// `unparseable: true` so renderBodyOnlyFindingsList renders its own
// "could not be interpreted" bullet instead of a normal finding line.
function flattenAnglesForBodyList(angles) {
  const flat = [];
  for (const section of angles) {
    for (const f of section.findings) {
      flat.push({ ...f, angle: section.angle });
    }
    for (const u of section.unparseable ?? []) {
      flat.push({ unparseable: true, severity: u.severity, angle: section.angle });
    }
  }
  return flat;
}
// The clean-angle roster: every angle carrying zero findings AND zero
// unparseable entries, in input order, collapsed into one trailing line.
// Returns null (never rendered) when no angle qualifies.
function selectCleanAngles(angles) {
  return angles.filter(
    (angle) => angle.findings.length === 0 && (!Array.isArray(angle.unparseable) || angle.unparseable.length === 0),
  );
}
function renderCleanRosterLine(angles) {
  const clean = selectCleanAngles(angles);
  if (clean.length === 0) return null;
  const names = clean.map((angle) => sanitizeStructuredInline(angle.angle)).join(", ");
  return `**Clean (${clean.length}):** ${names}`;
}
// A body-only finding's file:line location: linked to the blob at the head
// SHA when the caller knows `repo`/`headSha` (the ledger path), else the same
// non-linked italic code span the renderer has always used (the no-ledger
// path). The URL's `file` path segment is the RAW (trimmed) value —
// sanitizeStructuredCodeSpan is a display-text transform, not a URL-safe one
// — while the visible backticked text still goes through it.
// URL-encode a finding's `file` for a markdown link DESTINATION: `finding.file`
// is untrusted, so a raw `)` would close the `(...)` destination early and a
// following `[x](url)`/`![x](url)` could forge a live link/image, and a raw
// `#`/`?` would corrupt the URL into a false anchor/query. encodeURI leaves
// exactly `( ) # ?` unencoded on top of the safe set, so those four are
// entity-encoded here as well.
function encodeBlobPathSegment(file) {
  // toWellFormed() first: a lone surrogate in the untrusted path makes
  // encodeURI throw URIError, which would otherwise propagate up and crash the
  // whole verdict post (one malformed finding blocking the entire gate comment).
  // It replaces any lone surrogate with U+FFFD so encoding always succeeds.
  return encodeURI(String(file).toWellFormed()).replace(/[()#?]/gu, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}
function renderBodyOnlyFindingLocation(finding, { repo, headSha } = {}) {
  if (!finding.file) return "";
  const displayFile = sanitizeStructuredCodeSpan(finding.file);
  if (displayFile.length === 0) return "";
  const lineRef = Number.isFinite(finding.line) ? `:${finding.line}` : "";
  if (typeof repo === "string" && repo.trim().length > 0 && typeof headSha === "string" && headSha.trim().length > 0) {
    const anchor = Number.isFinite(finding.line) ? `#L${finding.line}` : "";
    return ` [\`${displayFile}${lineRef}\`](https://github.com/${repo}/blob/${headSha}/${encodeBlobPathSegment(finding.file)}${anchor})`;
  }
  return ` _\`${displayFile}${lineRef}\`_`;
}
// One body-only finding's full bullet line: emoji + severity word, the
// sanitized summary, the file:line location (blob-linked when known), the
// existing disposition/judge suffixes, and the contributing angle in trailing
// brackets. This is the ONE place a body-only finding's full text is rendered
// — degradation under budget pressure (consolidate-fanin.mjs) shortens the
// summary text, never replaces it with an omitted-count/ledger pointer.
function renderBodyOnlyFindingLine(finding, ctx) {
  // Emoji lookup runs on the RAW (normalized-only) severity string — an
  // arbitrary/crafted value simply matches no key and renders no emoji, never
  // a code-injection risk since a Map/object lookup cannot execute a value.
  const emoji = SEVERITY_EMOJI[finding.severity] ?? "";
  // The severity WORD is rendered bare (like angle/summary), so it goes
  // through the same bare-prose sanitizer (sanitizeStructuredInline) a
  // producer other than consolidateFanin could otherwise abuse to forge a
  // markdown link/image (renderer-security regression).
  const safeSeverity = finding.severity ? sanitizeStructuredInline(finding.severity) : "";
  // Build the leading severity marker from whichever of emoji/word is present
  // and join with a single space, so a finding with no emoji (unknown severity)
  // or no severity at all never renders a double space or a dangling " — ".
  const marker = [emoji, safeSeverity].filter(Boolean).join(" ");
  const markerPrefix = marker ? `${marker} — ` : "";
  const summary = escapeProse(finding.summary);
  const location = renderBodyOnlyFindingLocation(finding, ctx);
  const dispositionSuffix = finding.disposition
    ? ` — _\`${sanitizeStructuredCodeSpan(finding.disposition)}\`_`
    : "";
  // Judge relevance-based disposition.
  const judgeSuffix = finding.judgeDisposition
    ? ` — judge: _\`${sanitizeStructuredCodeSpan(finding.judgeDisposition)}\`_${renderJudgeDetail(finding)}${renderEvidenceOnlyLabel(finding)}`
    : "";
  const angleSuffix = finding.angle ? ` _(${sanitizeStructuredInline(finding.angle)})_` : "";
  return `- ${markerPrefix}${summary}${location}${dispositionSuffix}${judgeSuffix}${angleSuffix}`;
}
// An unparseable entry is never dropped: it renders its own
// "could not be interpreted" bullet, distinguishable from a normal finding.
function renderUnparseableBodyLine(finding) {
  const sev = sanitizeStructuredCodeSpan(finding.severity) || "none";
  const angleSuffix = finding.angle ? ` _(${sanitizeStructuredInline(finding.angle)})_` : "";
  return `- ⚪ finding could not be interpreted (severity: \`${sev}\`)${angleSuffix}`;
}
const BODY_ONLY_FINDINGS_HEADER = "Body-only findings — no review thread, so carried in full here (plain list, angle in brackets, `file:line` linked to the blob when known):";
// Render a flat list of body-only findings (each already normalized via
// normalizeFlatFindingWithAngle, or flattened via flattenAnglesForBodyList) as
// a plain bulleted list — NEVER a markdown table: this track is
// usually 0-2 findings, and a table's Angles column wraps letter-by-letter at
// GitHub's comment width. Sorted by severityRank ascending (high first);
// ties preserve input order via an explicit index tiebreak rather than
// relying on Array#sort's own stability. Returns [] (nothing rendered) for an
// empty list.
function renderBodyOnlyFindingsList(findings, ctx = {}) {
  if (!Array.isArray(findings) || findings.length === 0) return [];
  const decorated = findings.map((f, index) => ({
    f,
    index,
    rank: f.unparseable ? SEVERITY_ORDER.length : severityRank(f.severity),
  }));
  decorated.sort((a, b) => a.rank - b.rank || a.index - b.index);
  const lines = [BODY_ONLY_FINDINGS_HEADER, ""];
  for (const { f } of decorated) {
    lines.push(f.unparseable ? renderUnparseableBodyLine(f) : renderBodyOnlyFindingLine(f, ctx));
  }
  return lines;
}
// The no-ledger shape both renderStructuredFindings and renderAngleVerdictDigest
// render: flatten the per-angle sections into one body-only bulleted
// list (no repo/headSha here — neither exported function takes them, so a
// file:line renders in the same non-linked italic form it always has), then
// the trailing clean-angle roster line. The whole block is bounded by
// MAX_GATE_COMMENT_TEXT_LENGTH and THROWS above it (enforcePostedCommentLimit)
// — consolidate-fanin.mjs's fitsRenderBudget measures fit by actually
// rendering a candidate through this function and catching that throw, not by
// approximating its size.
function renderStructuredFindingsBlock(angles) {
  const lines = renderBodyOnlyFindingsList(flattenAnglesForBodyList(angles));
  const detailsBlock = renderVerdictDetailsBlock({ cleanRosterLine: renderCleanRosterLine(angles) });
  if (detailsBlock) {
    if (lines.length > 0) lines.push("");
    lines.push(detailsBlock);
  }
  return enforcePostedCommentLimit(lines.join("\n"), MAX_GATE_COMMENT_TEXT_LENGTH, "--findings-json structured findings render");
}
// Exported so consolidate-fanin.mjs can measure whether a candidate
// findingsJson shape actually renders (catching renderStructuredFindingsBlock's
// length-exceeded throw) instead of approximating its rendered size, and so
// existing callers/tests that render the full per-angle breakdown keep this
// name. Both this and renderAngleVerdictDigest render the identical body-only
// list + clean roster — there is no longer a distinct "full" vs
// "reduced" shape.
export function renderStructuredFindings(angles) {
  return renderStructuredFindingsBlock(angles);
}
// Kept as a separate exported name for existing callers (renderGateReviewCommentBody's
// no-ledger branch) and tests; renders the SAME body-only list + clean roster
// as renderStructuredFindings.
export function renderAngleVerdictDigest(angles) {
  return renderStructuredFindingsBlock(angles);
}
// The aggregate line for every LOCATABLE finding this round carried:
// a locatable finding's full text lives ENTIRELY on its own inline PR review
// comment (_gate-finding-surface.mjs's renderInlineCommentBody) — this line
// never restates or per-row references it, only the count/severity
// breakdown/touched-angle pointer. `locatableFindings` is the raw ledger
// finding shape (severity, angle, summary, ...), read only for its severity
// and angle — the summary text is deliberately never touched here.
function buildInlineFindingsAggregateLine(locatableFindings) {
  const counts = new Map();
  const angleOrder = [];
  const seenAngles = new Set();
  for (const f of locatableFindings) {
    const sev = /** @type {string} */ (normalizeSeverity(typeof f?.severity === "string" ? f.severity : ""));
    counts.set(sev, (counts.get(sev) ?? 0) + 1);
    const angle = typeof f?.angle === "string" ? f.angle.trim() : "";
    if (angle.length > 0 && !seenAngles.has(angle)) {
      seenAngles.add(angle);
      angleOrder.push(angle);
    }
  }
  const breakdown = SEVERITY_ORDER
    .filter((sev) => (counts.get(sev) ?? 0) > 0)
    .map((sev) => `${SEVERITY_EMOJI[sev]} ${counts.get(sev)} ${sev}`)
    .join(" · ");
  const angleSuffix = angleOrder.length > 0
    ? ` Angles: ${angleOrder.map((a) => sanitizeStructuredInline(a)).join(", ")}.`
    : "";
  return `**Inline findings:** ${locatableFindings.length} (${breakdown}) — on the diff, see Files changed.${angleSuffix}`;
}
// Build the single-line digest shown on the `**Findings summary:**` line when a
// structured per-angle block is rendered. The marker/parse contract requires this
// line to carry non-empty, single-line content (parseGateReviewCommentFields
// captures only the remainder of this one line), so the structured block below it
// is purely presentational.
//
// `angles[].findings.length` undercounts whenever a fan-in's over-budget
// degradation has collapsed an angle's real findings into one marker finding
// (consolidate-fanin.mjs). When the caller supplies `severityCounts`
// (--findings-severity-counts, the TRUE unbudgeted totals), sum that instead
// so the digest matches the ledger rather than the rendered marker count. A
// marker collapse can only ever UNDERcount, so the total is
// max(countedTotal, angleTotal) — severityCounts may only RAISE the total,
// never lower it below the per-angle breakdown's own count. Only known
// severity keys are summed — an unrecognized/typo'd key must not inflate it.
function buildStructuredFindingsDigest(angles, severityCounts) {
  // Unparseable findings occupy a finding slot too, so they count toward the
  // per-angle total — the digest must not undercount a round whose tally and
  // rendered breakdown both see the unparseable entries.
  const angleTotal = angles.reduce((sum, a) => sum + a.findings.length + (Array.isArray(a.unparseable) ? a.unparseable.length : 0), 0);
  const countedTotal = severityCounts && typeof severityCounts === "object" && !Array.isArray(severityCounts)
    ? Object.entries(severityCounts).reduce((sum, [key, n]) => {
        // Keys normalize through the legacy alias map so a "defer"-keyed count
        // still sums into the total; unknown/typo'd keys still never inflate it.
        const sev = /** @type {string} */ (normalizeSeverity(key));
        return sum + (SEVERITY_ORDER.includes(sev) && Number.isFinite(n) ? n : 0);
      }, 0)
    : null;
  const totalFindings = Math.max(countedTotal ?? 0, angleTotal);
  const angleWord = angles.length === 1 ? "angle" : "angles";
  if (totalFindings === 0) {
    return `${angles.length} ${angleWord} reviewed; no findings (see per-angle breakdown below).`;
  }
  const findingWord = totalFindings === 1 ? "finding" : "findings";
  return `${angles.length} ${angleWord} reviewed; ${totalFindings} ${findingWord} (see per-angle breakdown below).`;
}
// Neutralize every HTML comment delimiter (HTML5 also closes a comment on `--!>`).
function hideCommentDelimiters(text) {
  return text.replaceAll("-->", "--&gt;").replaceAll("--!>", "--!&gt;").replaceAll("<!--", "&lt;!--");
}
function renderExecutionModeLine(executionMode, inlineReason) {
  const mode = executionMode ?? DEFAULT_EXECUTION_MODE;
  if (mode === "inline_single_agent") {
    // The light-track source names its target as a type word and a number, with no hash, so the comment id guard stays quiet.
    const reason = typeof inlineReason === "string" ? collapseWhitespace(neutralizeBareIssuePrIds(inlineReason)) : "";
    return reason.length > 0
      ? `**Execution mode:** inline_single_agent — ${reason}`
      : "**Execution mode:** inline_single_agent";
  }
  return `**Execution mode:** ${mode}`;
}
// Size-budget fields: rendered ONLY when a caller supplies `sizeOutcome` (opt-in
// — a caller that never ran the size-budget check keeps the exact body shape
// it has always had). Each field is its own line, matching the existing
// one-field-per-line convention, so parseGateReviewCommentFields's per-line
// label matching (copilot-helpers.mjs) round-trips them. The parser still reads
// a `**Size-budget waiver:**` line on an old verdict; this renderer never writes one.
//
// All-or-nothing: `sizeOutcome` alone is not enough. A caller that leaves
// `sizeTouchesT1` missing or ill-typed gets NOTHING
// rendered — never a coerced "not touched" line, which would read back
// downstream as genuine benign evidence and defeat
// resolveSizeBudgetHumanApprovalRequired's (size-budget-merge-gate.mjs)
// fail-closed-on-absent-evidence contract. An omitted section round-trips as
// absent (null), which that resolver already treats as "human approval
// required".
function renderSizeBudgetLines({ sizeOutcome, sizeTouchesT1 }) {
  if (typeof sizeOutcome !== "string" || sizeOutcome.length === 0) {
    return [];
  }
  if (typeof sizeTouchesT1 !== "boolean") {
    return [];
  }
  return [
    `**Size-budget outcome:** ${sizeOutcome}`,
    `**Size-budget T1 slice:** ${sizeTouchesT1 === true ? "touched" : "not touched"}`,
  ];
}
const JUDGE_SPEC_SOURCES = ["issue", "pr_body", "pr_scope", "none", "unavailable"];
const JUDGE_UNAVAILABLE_REASONS = ["spec_cannot_decide", "judge_failed"];
const JUDGE_SPEC_LINES = {
  issue: "**Judge spec:** linked issue",
  pr_body: "**Judge spec:** PR description",
  pr_scope: "**Judge spec:** PR description scope (no formal acceptance criteria or definition of done; informational)",
  none: "**Judge spec:** none, no usable PR scope, judge not run, every finding shown",
};
const JUDGE_UNAVAILABLE_LINES = {
  spec_cannot_decide: "**Judge:** unavailable, the judge could not decide against the PR scope, every finding shown",
  judge_failed: "**Judge:** unavailable, judge failed, every finding shown",
};

// A review ledger with findings must say which spec the judge used, and the claim must match the
// ledger: a judged source needs every finding judged, an unjudged source needs none judged.
export function assertJudgeSpecSourceMatchesLedger(options, ledgerFindings) {
  if (options.gate !== "review" || ledgerFindings.length === 0) return;
  const source = options.judgeSpecSource;
  if (source === undefined) {
    throw new Error(`--judge-spec-source is required for --gate review with a findings ledger that holds findings (${JUDGE_SPEC_SOURCES.join("|")}); the review body records which spec the judge used or why it did not run.`);
  }
  const judged = ledgerFindings.filter((f) => typeof f?.judgeDisposition === "string" && f.judgeDisposition.trim().length > 0).length;
  const expectJudged = source === "issue" || source === "pr_body" || source === "pr_scope";
  if (expectJudged && judged !== ledgerFindings.length) {
    throw new Error(`--judge-spec-source ${source} requires every finding in --findings-ledger to carry a judgeDisposition, but ${ledgerFindings.length - judged} of ${ledgerFindings.length} do not (fail closed); post with --judge-spec-source unavailable|none or re-run the judge pass.`);
  }
  if (!expectJudged && judged > 0) {
    throw new Error(`--judge-spec-source ${source} requires no finding in --findings-ledger to carry a judgeDisposition, but ${judged} do (fail closed); post with the judged spec source that produced them.`);
  }
}

// `nonLocatableFindings` (present iff an array — the --findings-ledger/finding-
// surface path) drives the VISIBLE body-only findings list directly, in full:
// a non-locatable finding has no inline carrier, so the body is the only
// place its text lives. `locatableFindings` (the SAME round's inline-carried
// findings) drives only the aggregate `**Inline findings:**`
// count/breakdown/angle-pointer line — never a per-finding row, since that
// finding's full text already lives on its own inline PR review comment.
// `nonLocatableFindings` also drives an invisible fingerprint+disposition
// marker per finding, load-bearing for GATE-EXEC-FINDING-THREADS's
// cross-round suppression/deferral tracking.
// Above this count the review lists each earlier item without its evidence text, so the body stays under the GitHub limit of 65,536 characters.
const MAX_EARLIER_ITEMS_WITH_EVIDENCE = 25;
// The `loggedAt` values the review-ledger and round-started lines can carry.
const REVIEW_LEDGER_VALUE_RE = /^[0-9T:.+\-Z]+$/;
export function renderGateReviewCommentBody({ gate, headSha, repo, verdict, findingsSummary, nextAction, blockCleanOnFindingSeverities, executionMode, inlineReason, sizeOutcome, sizeTouchesT1, converged, structuredFindings, findingsSeverityCounts, gateEvidenceNote, round, nonLocatableFindings, locatableFindings, foldedFindings, reviewVerdict, gateBlockers, closureFromHead, pr, judgeSpecSource, judgeUnavailableReason, staleBaseNote, judgeSkippedNoFindings, blockedBy, foldRejected = false, priorItems = [], followUpFromHead, ledgerLoggedAt, roundStartedAt, secondModelLine, specChange }) {
  const lines = [
    `### Gate review: \`${gate}\``,
  ];
  // The gate-findings-review marker records WHICH round this single surface is,
  // scoped to this gate, so the round cross-check can be computed from review
  // bodies alone. Rendered only for a round that actually carries the finding
  // surface (a `--findings-ledger` round); a bare verdict post keeps the exact
  // body shape it has always had.
  if (Number.isInteger(round)) {
    lines.push(buildReviewHeaderMarker({ gate, headSha, round }));
    // The draft_gate round-reset boundary reads this line at exactly this position.
    if (gate === "draft_gate" && typeof roundStartedAt === "string" && REVIEW_LEDGER_VALUE_RE.test(roundStartedAt)) {
      lines.push(`<!-- dev-loops:round-started ${roundStartedAt} -->`);
    }
    // Names the ledger this review was rendered from; write-gate-context reads it to decide which round was posted.
    if (gate === "review" && typeof ledgerLoggedAt === "string" && REVIEW_LEDGER_VALUE_RE.test(ledgerLoggedAt)) {
      lines.push(`<!-- dev-loops:review-ledger ${ledgerLoggedAt} -->`);
    }
  }
  lines.push(
    "",
    `**Reviewed head SHA:** \`${headSha}\``,
    `**Verdict:** ${verdict}`,
    // GATE-COMMENT-VERDICT-VALUES: a checkpoint composed over a completed
    // ledger records the underlying review verdict and the proven blockers.
    // Neither label matches a parsed field, so the parse contract is unchanged.
    ...(reviewVerdict ? [`**Review verdict:** ${reviewVerdict}`] : []),
    ...(gate === "draft_gate" && normalizeFullHeadSha(closureFromHead ?? "") ? [`closure round: diff from ${normalizeFullHeadSha(closureFromHead)}`] : []),
    ...(staleBaseNote ? [`**Base freshness:** stale; ${staleBaseNote}`] : []),
    ...(specChange ? [renderSpecChangeLine(specChange)] : []),
    ...(Array.isArray(gateBlockers) && gateBlockers.length > 0 ? [`**Gate blockers:** ${formatGateBlockerCounts(gateBlockers)}`] : []),
    ...(verdict === "blocked" && Array.isArray(blockedBy) && blockedBy.length > 0 ? [`**Blocked by:** ${blockedBy.join(", ")}`] : []),
    ...(judgeSpecSource ? [judgeSpecSource === "unavailable" ? JUDGE_UNAVAILABLE_LINES[judgeUnavailableReason] : JUDGE_SPEC_LINES[judgeSpecSource]] : []),
    ...(judgeSkippedNoFindings && !judgeSpecSource ? ["**Judge:** skipped, the round has no findings to dispose"] : []),
    ...(secondModelLine ? [secondModelLine] : []),
    ...renderSizeBudgetLines({ sizeOutcome, sizeTouchesT1 }),
    // Rendered only for a validated body-only converged draft_gate post.
    ...(gate === "draft_gate" && verdict === "clean" && converged ? [`**Converged:** fixer \`${converged.fixerCommit}\` delta \`${converged.deltaDigest}\``] : []),
  );
  // Renderer-only lines: only the renderer reads them, so they sit in an HTML comment, one
  // field per line at column 0 so the line-based field parser still reads them.
  const hiddenLines = [renderExecutionModeLine(executionMode, inlineReason)];
  if ((verdict === "findings_present" || verdict === "blocked") && blockCleanOnFindingSeverities && blockCleanOnFindingSeverities.length > 0) {
    const sevs = blockCleanOnFindingSeverities.join(", ");
    hiddenLines.push(`**Blocking severities:** ${sevs} (clean requires no findings matching these severities)`);
  }
  lines.push("<!--", ...hiddenLines.map(hideCommentDelimiters), "-->");
  if (Array.isArray(gateBlockers) && gateBlockers.length > 0) {
    lines.push("", renderGateBlockerItemsList(gateBlockers));
  }
  // When structured per-angle fan-in data is supplied (--findings-json), the
  // `**Findings summary:**` digest is computed from it; otherwise the digest
  // is the caller's free-text findingsSummary, unchanged either way regardless
  // of whether this round also carries a finding surface (pivot — the
  // digest line's own computation never changes; only the block below it does).
  const angles = normalizeStructuredFindings(structuredFindings);
  lines.push(
    "",
    `**Findings summary:** ${angles ? buildStructuredFindingsDigest(angles, findingsSeverityCounts) : findingsSummary}`,
  );
  // ADR 2149: every earlier item of a `review` round with its status; a follow-up round names the head it follows.
  // Every item is listed with its status; items that are not addressed come first.
  const earlierItems = gate === "review" && Array.isArray(priorItems)
    ? [...priorItems].sort((a, b) => Number(a.status === "addressed") - Number(b.status === "addressed"))
    : [];
  if (earlierItems.length > 0 || (gate === "review" && followUpFromHead)) {
    lines.push("", `**Earlier items${followUpFromHead ? ` (follow-up of \`${sanitizeCodeSpan(followUpFromHead)}\`)` : ""}:**`);
    const withEvidence = earlierItems.length <= MAX_EARLIER_ITEMS_WITH_EVIDENCE;
    for (const item of earlierItems) {
      // Neutralize the raw text first, then escapeProse: it keeps balanced code spans, so inert text in a span stays inert.
      // A zero-width space after "@" keeps the republished comment text from mentioning a person again.
      const noMention = (s) => s.replace(/@(?=[A-Za-z0-9])/g, "@​");
      const text = escapeProse(noMention(neutralizeBareIssuePrIds(item.summary ?? item.id)));
      lines.push(`- \`${PRIOR_ITEM_STATUS_LABELS[item.status] ?? "not checked"}\` ${text}${withEvidence && item.evidence ? ` (${escapeProse(noMention(neutralizeBareIssuePrIds(String(item.evidence).slice(0, 300))))})` : ""}`);
    }
    if (earlierItems.length === 0) lines.push("- none");
  }
  // Two tracks by locatability, rendered at TOP LEVEL — never through the
  // blockquoted --findings-summary/--findings-file continuation-line path:
  //   - LEDGER path (`nonLocatableFindings` is an array — this round carries
  //     its own finding surface): a locatable finding is carried ENTIRELY by
  //     its own inline PR review comment (renderInlineCommentBody) — the body
  //     states only the aggregate `**Inline findings:**` line, never a
  //     per-finding row. A finding without a thread has no inline carrier, so it
  //     renders in full as a body-only bulleted list item.
  //   - NO-LEDGER path (`structuredFindings` alone): every finding is
  //     body-only, so the SAME body-only list renderer
  //     (renderStructuredFindings/renderAngleVerdictDigest) renders them all,
  //     followed by the clean-angle roster.
  // The clean-angle roster (`**Clean (N):**`) is sourced from `structuredFindings`
  // in BOTH paths — the ledger's own flat findings carry no angle-clean
  // concept of their own.
  // Human mode folds every rejected finding into the collapsed block, also one that is visible by severity.
  if (foldRejected && Array.isArray(nonLocatableFindings)) {
    foldedFindings = [...(foldedFindings ?? []), ...nonLocatableFindings.filter((f) => f?.judgeDisposition === "reject")];
    nonLocatableFindings = nonLocatableFindings.filter((f) => f?.judgeDisposition !== "reject");
  }
  const hasFindingSurface = Array.isArray(nonLocatableFindings);
  if (hasFindingSurface) {
    if (Array.isArray(locatableFindings) && locatableFindings.length > 0) {
      lines.push("", buildInlineFindingsAggregateLine(locatableFindings));
    }
    // Never drop a body-filed finding from the VISIBLE list: every entry gets a
    // suppression marker stamped below, so one that fails normalization (no
    // usable summary) must still render — as an unparseable row — or it
    // is invisible yet marked-suppressed, i.e. silently lost next round. Map
    // rather than filter-Boolean.
    // Same-defect findings (mergeSameDefectFindings) render as one bullet
    // naming every angle; the marker loop below stays per member.
    const bodyOnlyRows = mergeSameDefectFindings(nonLocatableFindings).map(
      (f) => normalizeMergedBodyOnlyRow(f)
        ?? { unparseable: true, severity: readRawSeverity(f), angle: typeof f?.angle === "string" ? f.angle.trim() : "" },
    );
    if (bodyOnlyRows.length > 0) {
      lines.push("", renderBodyOnlyFindingsList(bodyOnlyRows, { repo, headSha }).join("\n"));
    }
    // The folded findings (GATE-COMMENT-INLINE-SEVERITY-FLOOR) and the clean roster share the
    // body's one Details block, after the body-only list and before the gate-evidence note.
    // renderVerdictDetailsBlock stamps its own invisible marker per folded finding, so the
    // trailing nonLocatableFindings marker loop below (scoped to that array only, which
    // never includes a folded finding) never double-stamps one.
    const detailsBlock = renderVerdictDetailsBlock({
      foldedFindings: foldedFindings ?? [],
      cleanRosterLine: angles ? renderCleanRosterLine(angles) : null,
      round,
      pr,
    });
    if (detailsBlock) lines.push("", detailsBlock);
  } else if (angles) {
    lines.push("", renderStructuredFindings(angles));
  }
  // A round that carries its own finding surface (nonLocatableFindings is an
  // array) stamps one INVISIBLE marker per body-filed finding — never its
  // visible text, which the body-only bulleted list above already carries in
  // full. GATE-EXEC-FINDING-THREADS's cross-round fingerprint suppression
  // (collectSuppressedFingerprints) and disposition=deferred tracking
  // (isFileableDeferral/isDeferredAtRound, follow-up-issue filing) all read
  // this exact marker back off the posted review body; dropping it would
  // silently re-surface the same finding as "new" every round with no
  // durable disposition — a semantics change the display-only regrouping
  // above must not cause.
  if (Array.isArray(nonLocatableFindings)) {
    for (const finding of nonLocatableFindings) {
      lines.push(buildNonLocatableFindingMarker(finding, { round }));
    }
  }
  // The gate-evidence note (e.g. the round-cap / round-exhaustion fallback note)
  // renders as its own labeled line — never spliced with `;` into the findings
  // summary, which would read as double punctuation and make machine-added text
  // indistinguishable from operator prose. Parity: both the structured and
  // free-text findings-summary paths get this same treatment.
  const normalizedGateEvidenceNote = typeof gateEvidenceNote === "string" ? wrapOperatorOwnedPhrases(collapseWhitespace(gateEvidenceNote)) : "";
  if (normalizedGateEvidenceNote.length > 0) {
    lines.push(
      "",
      `**Gate evidence note:** ${enforcePostedCommentLimit(normalizedGateEvidenceNote, MAX_GATE_COMMENT_TEXT_LENGTH, "gate evidence note")}`,
    );
  }
  lines.push(
    "",
    `**Next action:** ${nextAction}`,
  );
  // Neutralize any bare @copilot/`/copilot`* tokens in the rendered body (gate
  // evidence legitimately quotes the anti-summon rule, e.g. from a findings
  // excerpt) so posting this comment can never arm request-copilot-review.mjs's
  // anti-summon guard on a later request.
  return sanitizeCopilotSummonTokens(lines.join("\n"));
}
function resolveRequestedHeadSha(requestedHeadSha, currentHeadSha) {
  if (requestedHeadSha === currentHeadSha) {
    return currentHeadSha;
  }
  if (currentHeadSha.startsWith(requestedHeadSha)) {
    return currentHeadSha;
  }
  throw new Error(`Requested head SHA ${requestedHeadSha} does not match the current PR head SHA ${currentHeadSha}; refuse to mutate stale gate evidence.`);
}
function resolveGateAction(gate) {
  return gate === "draft_gate"
    ? PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE
    : PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE;
}
function buildGateEntryRefusalError({ options, coordination, env }) {
  const error = new Error(`Cannot enter ${options.gate} on ${options.repo}#${options.pr}: ${renderCliText(coordination.reason, { env })}`);
  error.recovery = `Run \`loop gate-coordination --repo ${options.repo} --pr ${options.pr}\` to re-read the boundary; the refused coordination nextAction is ${coordination.nextAction}.`;
  return error;
}
function selectGateEvidence(evidence, gate) {
  if (gate === "draft_gate") {
    return {
      strict: evidence.draftGate,
      marker: evidence.draftGateMarker,
    };
  }
  return {
    strict: evidence.preApprovalGate,
    marker: evidence.preApprovalGateMarker,
  };
}
// `surface` arrives already coerced by core's normalizeVerdictSurface (via
// detectCheckpointEvidence's normalizeGateSummary/normalizeGateMarkerSummary);
// pass it through rather than restating the vocabulary a second time here.
export function summarizeExistingComment({ strict, marker, headSha }) {
  const strictSameHead = strict?.visible === true && strict.headSha === headSha ? strict : null;
  const markerSameHead = marker?.visible === true && marker.headSha === headSha && !marker.carriedFrom ? marker : null;
  if (markerSameHead && (!strictSameHead || markerSameHead.commentId !== strictSameHead.commentId)) {
    return {
      kind: "marker",
      surface: markerSameHead.surface,
      commentId: markerSameHead.commentId,
      commentUrl: markerSameHead.commentUrl,
      verdict: markerSameHead.verdict,
      findingsSummary: markerSameHead.findingsSummary ?? null,
      nextAction: markerSameHead.nextAction ?? null,
      executionMode: markerSameHead.executionMode ?? null,
      inlineReason: markerSameHead.inlineReason ?? null,
      sizeOutcome: markerSameHead.sizeOutcome ?? null,
      sizeTouchesT1: markerSameHead.sizeTouchesT1 ?? null,
      contractComplete: markerSameHead.contractComplete === true,
    };
  }
  if (strictSameHead) {
    return {
      kind: "strict",
      surface: strictSameHead.surface,
      commentId: strictSameHead.commentId,
      commentUrl: strictSameHead.commentUrl,
      verdict: strictSameHead.verdict,
      findingsSummary: strictSameHead.findingsSummary,
      nextAction: strictSameHead.nextAction,
      executionMode: strictSameHead.executionMode ?? markerSameHead?.executionMode ?? null,
      inlineReason: strictSameHead.inlineReason ?? markerSameHead?.inlineReason ?? null,
      sizeOutcome: strictSameHead.sizeOutcome ?? markerSameHead?.sizeOutcome ?? null,
      sizeTouchesT1: strictSameHead.sizeTouchesT1 ?? markerSameHead?.sizeTouchesT1 ?? null,
      contractComplete: true,
    };
  }
  if (markerSameHead) {
    return {
      kind: "marker",
      surface: markerSameHead.surface,
      commentId: markerSameHead.commentId,
      commentUrl: markerSameHead.commentUrl,
      verdict: markerSameHead.verdict,
      findingsSummary: markerSameHead.findingsSummary ?? null,
      nextAction: markerSameHead.nextAction ?? null,
      executionMode: markerSameHead.executionMode ?? null,
      inlineReason: markerSameHead.inlineReason ?? null,
      sizeOutcome: markerSameHead.sizeOutcome ?? null,
      sizeTouchesT1: markerSameHead.sizeTouchesT1 ?? null,
      contractComplete: markerSameHead.contractComplete === true,
    };
  }
  return null;
}
function detectStaleGateCommentWarning({ strict, headSha, gate }) {
  if (!(strict?.visible === true && strict.headSha !== null && strict.headSha !== headSha)) {
    return null;
  }
  return `A gate comment for \`${gate}\` already exists on a different head SHA \`${strict.headSha}\` (comment ${strict.commentId}). The old comment is stale for the current head.`;
}
function parseCommentMutationResponse(payload) {
  const commentId = Number.isInteger(payload?.id) ? payload.id : null;
  const commentUrl = typeof payload?.html_url === "string" && payload.html_url.trim().length > 0
    ? payload.html_url.trim()
    : null;
  if (commentId === null || commentUrl === null) {
    throw new Error("Checkpoint verdict comment mutation did not return a comment id and html_url");
  }
  return { commentId, commentUrl };
}
// Legacy in-place correction path: a verdict posted as an ISSUE comment by an
// older run (or by the fallback poster) is still corrected on its own surface
// rather than duplicated as a new review.
async function updateComment({ repo, commentId, body }, { env, ghCommand, runChild = defaultRunChild }) {
  const payload = await runGhJson(["api", "-X", "PATCH", `repos/${repo}/issues/comments/${commentId}`, "-f", `body=${body}`], { env, ghCommand, runChild });
  return parseCommentMutationResponse(payload);
}

// Read-back confirmation that the just-created/updated surface is retrievable.
// A PR review and an issue comment live on different endpoints, so the check
// follows the surface it wrote.
function postedSurfaceRoute({ repo, pr, surface, commentId }) {
  return surface === "review"
    ? `repos/${repo}/pulls/${pr}/reviews/${commentId}`
    : `repos/${repo}/issues/comments/${commentId}`;
}
async function readPostedBody(target, { env, ghCommand, runChild = defaultRunChild }) {
  const payload = await runGhJson(["api", postedSurfaceRoute(target)], { env, ghCommand, runChild });
  if (typeof payload?.body !== "string") throw new Error(`Cannot read the posted gate verdict body at ${postedSurfaceRoute(target)}; rerun the post.`);
  return payload.body;
}
async function verifyPostedSurface(target, { env, ghCommand, runChild = defaultRunChild }) {
  try {
    const payload = await runGhJson(["api", postedSurfaceRoute(target)], { env, ghCommand, runChild });
    return payload?.id != null;
  } catch {
    return false;
  }
}

// Post a draft_gate verdict on a PR that is currently READY (non-draft) by
// briefly transitioning it back to draft, posting the verdict (which is only
// legal while the PR is a draft), then restoring the ready state. The
// caller's options are preserved verbatim by re-entering
// upsertCheckpointVerdict once the PR is a draft. Unlike
// `reconcile-draft-gate` (which posts an inline verdict and so cannot satisfy
// requireFanoutEvidence on draft_gate), this preserves fanout evidence. On
// any failure mid-transition the PR is best-effort restored to ready before
// rethrowing.
//
// Durability note: this window splits into two distinct crash sub-windows,
// each with its own recovery path:
//   - A crash before the verdict post completes (inside the re-entrant
//     upsertCheckpointVerdict call above, before `result` is assigned) leaves
//     no evidence on the PR: the catch block above best-effort restores ready
//     and rethrows, but if the process dies before even that runs, the PR is
//     left in draft with nothing posted. `restore-ready` refuses here (it
//     requires clean current-head evidence, which does not exist yet); the
//     sanctioned recovery is a later dev-loop run (or a manual
//     `dev-loops pr reconcile-draft`), which re-enters as a draft and posts
//     normally.
//   - A crash after the verdict posts cleanly but before `markPrReady` runs
//     (inside the block below, between `result` being assigned and the
//     ready-restore call) leaves clean current-head evidence already on the
//     PR. Here `dev-loops pr restore-ready` is the sanctioned recovery (it
//     finds the clean verdict and only needs to flip the PR back to ready);
//     `dev-loops pr reconcile-draft` instead refuses, because it fails
//     closed on any draft_gate evidence already present.
// The convert/markPrReady mutations are individually idempotent, so
// concurrent cooperating runners cause at most a transient draft flicker,
// never a stuck draft (only a hard crash mid-transition can leave one).
async function postDraftGateViaDraftTransition(options, { env, ghCommand, repoRoot, runChild = defaultRunChild, checkBaseFreshness, coordinationSnapshotRoot }) {
  process.stderr.write(
    `[draft_gate] ${options.repo}#${options.pr} is ready but needs clean draft_gate evidence; ` +
    `temporarily converting to draft to post the verdict, then restoring ready.\n`,
  );
  const conversion = await convertPrToDraft({ repo: options.repo, pr: options.pr }, { env, ghCommand, runChild, repoRoot, coordinationSnapshotRoot });
  // The conversion changed the draft state the snapshot recorded; the re-entry must read it live.
  await deletePrGateCoordinationSnapshot({ repo: options.repo, pr: options.pr }, { repoRoot, runChild, coordinationSnapshotRoot });
  let result;
  try {
    // The PR is now a draft, so RUN_DRAFT_GATE is the legal action. Re-enter with
    // the caller's full options; prIsDraft is now true so this branch is skipped.
    // `_draftTransitionInProgress` guards against unbounded recursion: if GitHub's
    // draft-state read still lags the conversion mutation on re-entry (isDraft reads
    // false again), the reconcile branch must NOT fire a second time — it fails closed
    // with a clear error instead of recursing indefinitely (exit 13).
    result = await upsertCheckpointVerdict(
      { ...options, _draftTransitionInProgress: true },
      { env, ghCommand, repoRoot, runChild, checkBaseFreshness, coordinationSnapshotRoot },
    );
  } catch (error) {
    if (conversion.alreadyDraft !== true) {
      try {
        await markPrReady({ repo: options.repo, pr: options.pr }, { env, ghCommand, runChild, repoRoot, coordinationSnapshotRoot });
        process.stderr.write(`[draft_gate] restored ${options.repo}#${options.pr} to ready after a failed verdict post.\n`);
      } catch (restoreError) {
        // Best-effort restore; surface the original error but log the restore failure
        // so the transient draft state is not silent.
        process.stderr.write(
          `[draft_gate] WARNING: failed to restore ${options.repo}#${options.pr} to ready after a failed verdict post; ` +
          `it may be left in draft: ${restoreError instanceof Error ? restoreError.message : String(restoreError)}\n`,
        );
      }
    }
    throw error;
  }
  if (conversion.alreadyDraft !== true) {
    try {
      await markPrReady({ repo: options.repo, pr: options.pr }, { env, ghCommand, runChild, repoRoot, coordinationSnapshotRoot });
    } catch (restoreError) {
      // The verdict WAS posted successfully; only the ready-restore failed. Make that
      // explicit so the caller does not re-post the gate (the comment already exists)
      // and knows the PR may be left in draft until restored. (Copilot review)
      // The hint depends on what was actually posted: restore-ready requires a
      // clean current-head marker verdict and refuses on findings_present/blocked
      // or on unresolved gate-authored threads, so it is only an executable
      // remedy after a clean post.
      const restoreHint = renderCliText(options.verdict === "clean"
        ? `run \`dev-loops pr restore-ready --repo ${options.repo} --pr ${options.pr}\` to restore ready`
        : `resolve the posted findings and restore ready through \`dev-loops pr ready-for-review\` ` +
          `(or the dev-loop) — \`dev-loops pr restore-ready\` refuses on a non-clean verdict`, { env });
      throw new Error(
        `draft_gate verdict was posted to ${options.repo}#${options.pr} (comment ${result.commentId ?? "?"}), ` +
        `but restoring the PR to ready failed; it may be left in draft. Do not re-post the gate — ${restoreHint}. ` +
        `Cause: ${restoreError instanceof Error ? restoreError.message : String(restoreError)}`,
      );
    }
    process.stderr.write(`[draft_gate] restored ${options.repo}#${options.pr} to ready after posting draft_gate evidence.\n`);
  }
  return { ...result, draftTransition: true };
}

// Builds the exact input object passed to evaluatePrGateCoordination.
// Exported (and used by upsertCheckpointVerdict below, not duplicated) so a
// test can assert the real production wiring — e.g. that unresolvedThreadCount
// is threaded from coordinationContext.snapshot rather than a test
// re-implementing this object literal.
export function buildCoordinationEvaluatorInput({
  coordinationContext,
  maxCopilotRounds,
  draftGateConfig,
  preApprovalGateConfig,
  reviewMode,
  operatorClosedGateThreadsOnly = false,
}) {
  return {
    repo: coordinationContext.repo,
    pr: coordinationContext.pr,
    currentHeadSha: coordinationContext.currentHeadSha,
    prDraft: Boolean(coordinationContext.prData?.isDraft),
    prClosed: String(coordinationContext.prData?.state || "").toUpperCase() === "CLOSED",
    prMerged: String(coordinationContext.prData?.state || "").toUpperCase() === "MERGED",
    lifecycleState: coordinationContext.interpretation.state,
    loopDisposition: coordinationContext.disposition.loopDisposition,
    ciStatus: coordinationContext.snapshot?.ciStatus ?? null,
    copilotReviewRoundCount: coordinationContext.snapshot?.copilotReviewRoundCount ?? 0,
    maxCopilotRounds,
    // Lets the evaluator's ROUND_CAP_REACHED handling independently
    // confirm "zero unresolved threads" (the exhaustion note's own promise)
    // rather than trusting a stale/compound lifecycleState label alone.
    unresolvedThreadCount: coordinationContext.snapshot?.unresolvedThreadCount ?? null,
    sameHeadCleanConverged: coordinationContext.interpretation.sameHeadCleanConverged,
    copilotConvergenceOk: coordinationContext.copilotBodyConvergence?.ok === true,
    // Current-head Copilot review evidence, fed alongside sameHeadCleanConverged so
    // the absent/never-driven entry guard keys on a round driven for THIS head
    // (never a raw across-PR copilotReviewRoundCount, which counts prior-head rounds).
    copilotReviewOnCurrentHead: coordinationContext.snapshot?.copilotReviewOnCurrentHead === true,
    // Blocks the evaluator's absent-review round-cap grant.
    copilotPriorHeadBodyFeedbackUnresolved: coordinationContext.snapshot?.copilotPriorHeadBodyFeedbackUnresolved ?? null,
    // Operator-marker suppression or carried convergence: computed and
    // verified once in loadPrGateCoordinationContext (_copilot-convergence-carry.mjs)
    // — see detect-pr-gate-coordination-state.mjs.
    postConvergenceReviewSuppressed: coordinationContext.postConvergenceReviewSuppressed === true,
    // The detector's flag (GATE-EXEC-THREAD-DISPOSITION): only stale judge-act gate threads are open, so the routed round may post.
    staleGateRoundThreadsOnly: coordinationContext.staleGateRoundThreadsOnly === true,
    // GATE-EXEC-OPERATOR-FOCUS: computed by the poster from its own focus file; the detector never sets it.
    operatorClosedGateThreadsOnly: operatorClosedGateThreadsOnly === true,
    // Independent gate-ENTRY re-check: fed alongside (not derived from)
    // sameHeadCleanConverged, so an outstanding request on the current head refuses
    // RUN_PRE_APPROVAL_GATE even if sameHeadCleanConverged were somehow stale/wrong.
    copilotReviewRequestStatus: coordinationContext.snapshot?.copilotReviewRequestStatus ?? "none",
    // Without it the evaluator refuses gate entry for an unavailable Copilot that the lifecycle state already reports.
    copilotRequestNotObservable: coordinationContext.snapshot?.copilotRequestNotObservable === true,
    draftGateRequireCi: draftGateConfig.requireCi,
    preApprovalRequireCi: preApprovalGateConfig.requireCi,
    draftGate: coordinationContext.gateEvidence.draftGate,
    draftGateMarker: coordinationContext.gateEvidence.draftGateMarker,
    refinementArtifact: coordinationContext.refinementArtifact,
    preApprovalGate: coordinationContext.gateEvidence.preApprovalGate,
    preApprovalGateMarker: coordinationContext.gateEvidence.preApprovalGateMarker,
    ...(reviewMode ? { reviewMode } : {}),
  };
}

// Post-time fan-out evidence enforcement. `detect-checkpoint-evidence.mjs`
// already enforces gates.requireFanoutEvidence reactively at the pre-merge
// check; this refuses an inline verdict at the PRODUCE step instead, before it
// is ever posted as visible PR evidence, by reusing the exact merge-time
// acceptance predicate (buildFanoutEnforcement + evaluateInlineFanoutMode) so
// the two boundaries can never drift apart. Throws when the candidate does
// not qualify; resolves silently otherwise.
export async function enforcePostTimeFanoutMode({ repo, pr, gate, executionMode, inlineReason, headSha, convergedFixerCommit = null, config, baseRefName },{ env, ghCommand, repoRoot, runChild, prViewMemo }) {
  let hasFullLabel = false;
  let baseRef = null;
  // Light-mode facts only matter for an inline candidate under active
  // enforcement; fetched lazily so a fanout_fanin post (the common path) pays
  // no extra gh call, and so does an inline post once light mode itself is
  // off (no facts could ever change the outcome).
  if (executionMode === "inline_single_agent" && resolveRequireFanoutEvidence(config) && resolveLightMode(config) != null) {
    try {
      const prFacts = await readPrViewOnce({ repo, pr, fields: "baseRefOid,labels" }, prViewMemo, () => runGhJson(
        ["pr", "view", String(pr), "--repo", repo, "--json", "baseRefOid,labels"],
        { env, ghCommand, runChild },
      ));
      baseRef = typeof prFacts?.baseRefOid === "string" && prFacts.baseRefOid.trim().length > 0
        ? prFacts.baseRefOid.trim()
        : null;
      // The base branch, so a fetched fix of a broken base config applies; the recorded commit only without a name.
      if (baseRef && baseRefName) baseRef = `origin/${baseRefName}`;
      hasFullLabel = Array.isArray(prFacts?.labels)
        && prFacts.labels.some((label) => (typeof label === "string" ? label : label?.name) === GATE_FULL_LABEL);
    } catch {
      // Fail CLOSED: without the label/base facts an inline verdict cannot be
      // safely accepted — baseRef stays null, so scope re-derivation below is
      // skipped and the light-mode carve-out cannot apply.
    }
  }
  // A candidate marker describing the verdict ABOUT TO BE POSTED — no comment
  // exists yet, so this is shaped exactly like a posted marker
  // (buildFanoutEnforcement only reads .visible/.executionMode/.inlineReason/
  // .headSha off it). The other gate is marked invisible so only the gate
  // actually being posted is evaluated this call.
  // A converged post (the body-only exit) is shaped like the posted marker: headSha is the fixer commit B,
  // convergedFromHeadSha the reviewed head A whose ledger backs it, so scope and risk are judged at B.
  const markerHeadSha = convergedFixerCommit ?? headSha;
  const candidateMarker = {
    visible: true,
    executionMode,
    inlineReason: inlineReason ?? null,
    headSha: markerHeadSha,
    ...(convergedFixerCommit ? { convergedFromHeadSha: headSha } : {}),
  };
  const inactiveMarker = { visible: false };
  const fanoutEnforcement = await buildFanoutEnforcement({
    repo,
    pr,
    currentHeadSha: markerHeadSha,
    draftGateMarker: gate === "draft_gate" ? candidateMarker : inactiveMarker,
    preApprovalGateMarker: gate === "pre_approval_gate" ? candidateMarker : inactiveMarker,
    config,
    cwd: repoRoot,
    hasFullLabel,
    baseRef,
    // Post time reads the keyed grant only: a host without the key runs the full track.
    readLightTrack: () => readLightTrack({ repo, pr, boundary: "post", env, ghCommand, runChild }),
  });
  if (!fanoutEnforcement.required) return fanoutEnforcement;
  for (const gateResult of fanoutEnforcement.gates) {
    const modeFailure = evaluateInlineFanoutMode(gateResult, fanoutEnforcement);
    if (modeFailure) {
      throw new Error(`Cannot post a ${executionMode} verdict for ${repo}#${pr} ${gate}: ${modeFailure}`);
    }
  }
  // The durable-ledger existence refusal (a fanout_fanin verdict cannot be
  // posted until write-gate-findings-log.mjs's canonical ledger for the reviewed
  // head is on disk) is applied by the caller AFTER its mandatory-angle coverage
  // checks, so the more specific coverage message wins when both would fire.
  // Returning the descriptor lets the caller reuse this call's already-computed
  // per-gate `ledgerExists`/`ledgerPath` instead of re-running buildFanoutEnforcement,
  // so the post-time and merge-time boundaries stay on the one predicate.
  return fanoutEnforcement;
}

/**
 * Resolve this round's finding surface from `--findings-ledger`: the round
 * number, the fingerprint-suppressed candidate set, and its split into inline
 * (locatable, in-diff) and body-filed findings. Returns null when no ledger was
 * supplied — that round posts a plain verdict body with no finding surface.
 *
 * `isUpdate` collapses the split: an already-submitted review can only have its
 * BODY corrected (GitHub exposes no endpoint to add inline comments to it), so
 * a same-head correction body-files every still-unposted finding rather than
 * silently dropping the locatable ones.
 */
// Shared fanout foreign-angle policy for both the --findings-json and the
// --findings-ledger's-provenance coverage checks: refuse (fail-closed) unless
// gates.rejectForeignAngles is false, in which case warn instead of failing.
function enforceForeignAngles(foreignAngles, { sourceLabel, gate, gateKey, config, silent }) {
  if (foreignAngles.length === 0) {
    return;
  }
  const message = `${sourceLabel} for ${gate} names angle(s) outside the configured pool: ${foreignAngles.join(", ")}`;
  if (resolveRejectForeignAngles(config)) {
    throw new Error(
      `${message} (add them to gates.${gateKey}.angles, or set gates.rejectForeignAngles: false to warn instead of fail)`,
    );
  }
  // rejectForeignAngles: false is WARNING mode, not silence — one line per call.
  if (!silent) {
    process.stderr.write(`WARNING: ${message} (gates.rejectForeignAngles is false; recorded as a warning)\n`);
  }
}
const INLINE_REASON_REQUIRED_MESSAGE = "--inline-reason is required for executionMode inline_single_agent (the default). Pass --execution-mode fanout_fanin for fan-out/fan-in runs, or --inline-reason \"<why>\" to record why the gate ran inline. An inline --findings-ledger with no inlineReason (or a blank one) also needs it: rewrite the ledger with write-gate-findings-log --inline-reason, or pass --inline-reason here.";
function unjudgedLedgerMessage(options, headSha, count) {
  return `--findings-ledger "${options.findingsLedger}" for ${options.gate} @ ${headSha} has ${count} finding(s) with no judgeDisposition, so the judge act list is unknown (GATE-COMMENT-VERDICT-VALUES, ADR 0089). Re-write the log with write-gate-findings-log --judge-verdict after the judge pass (its input is the enriched judge-pass --ledger-out file; the durable output path of that write is the --findings-ledger value), or also pass a --findings-json with the full per-angle input (every finding with its judgeDisposition, covering every mandatory angle under fanout_fanin).`;
}
// Read `--findings-ledger` and confirm it is THIS round's ledger (same
// repo/pr/gate/head), not a stale or foreign one. Shared by the finding-surface
// resolver below and the withheld-tier mandatory-angle-coverage check, so
// both trust the ledger only after the identical cross-check.
// A ledger-declared fan-out becomes the execution mode; the inline reason is dropped as the parser does.
// An inline ledger supplies its recorded reason when --inline-reason is absent; a blank ledger value counts as absent.
function promoteLedgerFanout(options, ledger) {
  if (ledger.executionMode === "fanout_fanin") {
    options.executionMode = "fanout_fanin";
    options.inlineReason = undefined;
    return;
  }
  const reason = typeof ledger.inlineReason === "string" ? collapseWhitespace(ledger.inlineReason) : "";
  if (options.inlineReason === undefined && reason.length > 0 && (options.executionMode ?? DEFAULT_EXECUTION_MODE) === "inline_single_agent") {
    options.inlineReason = wrapOperatorOwnedPhrases(enforcePostedCommentLimit(reason, MAX_GATE_COMMENT_TEXT_LENGTH, "--inline-reason"));
  }
}

// Severity counts of the findings a clean floor reads: every unjudged finding plus every open act item.
function unresolvedSeverityCounts(findings) {
  const counts = { high: 0, medium: 0, low: 0, question: 0, nit: 0 };
  const open = new Set(listOpenActItems(findings));
  for (const f of findings) {
    if (f?.judgeDisposition && !open.has(f)) continue;
    const sev = normalizeSeverity(f?.severity);
    counts[sev] = (counts[sev] ?? 0) + 1;
  }
  return counts;
}

async function loadMatchingFindingsLedger(options, headSha) {
  if (!options.findingsLedger) {
    return null;
  }
  const ledger = await readGateFindingsLedger(options.findingsLedger);
  if (ledger.repo !== options.repo || ledger.pr !== options.pr || ledger.gate !== options.gate || ledger.headSha !== headSha) {
    throw new Error(
      `--findings-ledger "${options.findingsLedger}" is for ${ledger.repo}#${ledger.pr} ${ledger.gate} @ ${ledger.headSha}, `
      + `but this verdict is for ${options.repo}#${options.pr} ${options.gate} @ ${headSha}; refuse to post another round's findings.`,
    );
  }
  return ledger;
}
function renderSpecChangeLine({ baselineHeadSha }) {
  return `**Spec change:** the spec differs from the first \`draft_gate\` round at head \`${baselineHeadSha}\``;
}
// The posted body with only its Spec change line added, replaced or removed, so a same-head rerun keeps the posted findings. Returns `body` itself when the line already matches.
function withSpecChangeLine(body, specChange) {
  const lines = body.split("\n");
  let at = lines.findIndex((line) => line.startsWith("**Verdict:**")) + 1;
  while (/^(\*\*Review verdict:\*\*|closure round:|\*\*Base freshness:\*\*)/.test(lines[at] ?? "")) at += 1;
  const posted = lines[at]?.startsWith("**Spec change:**") ? lines[at].trimEnd() : undefined;
  const wanted = specChange ? renderSpecChangeLine(specChange) : undefined;
  if (posted === wanted) return body;
  lines.splice(at, posted ? 1 : 0, ...(wanted ? [wanted] : []));
  return lines.join("\n");
}
// The PR's findings logs of one gate that record a spec digest, retained rounds included. A log that cannot be read or fails its seal check is skipped.
async function readSpecDigestLogs({ repo, pr, findingsLedger }, gate, headSha, repoRoot) {
  const logs = [];
  for (const tmpRoot of new Set([resolveGateArtifactTmpRoot(repoRoot), ledgerTmpRoot(findingsLedger)].filter(Boolean))) {
    const listing = await listLocalFindingsLogFiles({ repo, pr, gate, headSha, tmpRoot, repoRoot }).catch(() => ({ filenames: [] }));
    for (const name of listing.filenames.filter((n) => isFindingsLogName(gate, n))) {
      try {
        const log = await readGateFindingsLedger(path.join(listing.dir, name));
        const digest = log.specAuthority?.specDigest;
        if (repoSlugEquals(log.repo, repo) && log.pr === pr && log.gate === gate && digest) logs.push({ headSha: log.headSha, digest, at: Date.parse(log.loggedAt) });
      } catch { /* the post never fails on an earlier log */ }
    }
  }
  return logs;
}
// SPEC-AUTHORITY-SPEC-CHANGE-RECORD: the baseline is the earliest draft_gate digest of the PR, so later rounds never move it.
async function resolveSpecChange(options, headSha, roundDigest, repoRoot) {
  if (options.gate === "review" || !roundDigest) return {};
  const drafts = await readSpecDigestLogs(options, "draft_gate", headSha, repoRoot);
  const dated = drafts.filter((log) => Number.isFinite(log.at));
  if (dated.length === 0) return {};
  const baseline = dated.reduce((first, log) => (log.at < first.at ? log : first));
  const specChange = roundDigest === baseline.digest ? undefined : { baselineHeadSha: baseline.headSha };
  return { specChange, comparable: true };
}
export const MERGED_THREAD_BODY_MAX = 4000;
// ADR 0247: once per verdict write, ledger or not. Returns the reads so the ledger path reuses them; a read or post failure only warns.
async function postSkipNoteForRound({ options, headSha, hasLedger, post = true }, gh) {
  let read = null;
  let skipped = [];
  try {
    const login = await resolveAuthenticatedLogin(gh);
    // Same read order as before the move (login, reviews, comments, threads) for the ledger path.
    const reviews = hasLedger ? await listPrReviews({ repo: options.repo, pr: options.pr }, gh) : null;
    const issueComments = await listIssueComments({ repo: options.repo, pr: options.pr }, gh);
    // A merged comment carries one marker per merged finding, and later markers
    // fall past the default 200-char listing excerpt, so widen the excerpt.
    const fetched = await fetchAllReviewThreadsWithSkips({ repo: options.repo, pr: options.pr }, { ...gh, bodyMax: MERGED_THREAD_BODY_MAX });
    skipped = fetched.skipped.filter((entry) => !entry.isResolved);
    read = { login, reviews, issueComments, threads: fetched.threads, skipped };
  } catch (error) {
    // Ledger rounds need these reads, so their failure stays fatal as before; otherwise the note is best-effort.
    if (hasLedger) throw error;
    return null;
  }
  if (post) await postSkipNoteFromRead({ options, headSha, read }, gh);
  return read;
}
async function postSkipNoteFromRead({ options, headSha, read }, gh) {
  try {
    await postUntrustedSkipNote({ repo: options.repo, pr: options.pr, headSha, skipped: read.skipped, issueComments: read.issueComments, login: read.login }, gh);
  } catch (error) {
    process.stderr.write(`warning: could not post the untrusted-comments note: ${error.message}\n`);
  }
}
// The entry bullets a rewritten body renders for these findings. A posted body that lacks one is stale, for example after a changed judge disposition.
function renderBodyEntryBullets({ nonLocatable, folded, round }, { repo, headSha, pr }) {
  const rows = mergeSameDefectFindings(nonLocatable).map(normalizeMergedBodyOnlyRow).filter(Boolean);
  const lines = [...renderBodyOnlyFindingsList(rows, { repo, headSha }), ...renderVerdictDetailsBlock({ foldedFindings: folded, round, pr }).split("\n")];
  return sanitizeCopilotSummonTokens(lines.join("\n")).split("\n").filter((line) => line.startsWith("- "));
}
async function resolveFindingSurface({ options, headSha, repoRoot, isUpdate, updatingReviewId = null, preloadedLedger, inlineSeverityFloor, blockingSeverities = [], roundRead }, gh) {
  // The withheld-tier coverage check above already loaded and validated this
  // same --findings-ledger file for this same round; reuse it instead of
  // reading it a second time (undefined means it was never preloaded, e.g. a
  // structured or inline round, so load it fresh here as before).
  const ledger = preloadedLedger !== undefined ? preloadedLedger : await loadMatchingFindingsLedger(options, headSha);
  if (!ledger) {
    return null;
  }
  const { login, reviews, issueComments, threads } = roundRead;
  // The review that an update rewrites must not suppress its own entries, or the new body drops them.
  const isUpdating = (r) => updatingReviewId !== null && r.id === updatingReviewId;
  const suppressed = collectSuppressedFingerprints({ reviews: reviews.filter((r) => !isUpdating(r)), threads, login });
  // An act finding, or a rejected high in a lifecycle gate, that only a body marker records still needs its thread: only a thread suppresses it.
  const threaded = collectSuppressedFingerprints({ reviews: [], threads, login });
  const alreadyInBody = collectSuppressedFingerprints({ reviews: reviews.filter(isUpdating), threads: [], login });
  const round = await resolveGateRound({
    repo: options.repo,
    pr: options.pr,
    gate: options.gate,
    headSha,
    reviews: filterTrustedRoundInputs(reviews, login),
    issueComments: filterTrustedRoundInputs(issueComments, login),
    repoRoot,
  });
  // A non-act repeat that the judge bound to a posted fingerprint through `resurfaces` opens no new thread.
  const isRecorded = (f, set) => set.has(fingerprintFinding(f)) || (f.judgeDisposition !== undefined && f.judgeDisposition !== "act" && set.has(f.resurfaces));
  // A rejected high keeps a thread in the two lifecycle gates, because only the operator may clear it.
  const rejectedHigh = (f) => options.gate !== "review" && f.judgeDisposition === "reject" && normalizeSeverity(f.severity) === "high";
  const isSuppressed = (f) => isRecorded(f, f.judgeDisposition === "act" || rejectedHigh(f) ? threaded : suppressed);
  const candidates = ledger.findings.filter((f) => !isSuppressed(f));
  // The judge's verdict decides body visibility and inline threads (GATE-COMMENT-INLINE-SEVERITY-FLOOR).
  // On a create, a locatable finding at or above the inline floor, or visible, takes the inline track when
  // inlineAllowed admits it. A finding that takes no thread and fails isVisibleFinding folds into the
  // verdict body's Details block (see renderVerdictDetailsBlock).
  const visibility = { floor: inlineSeverityFloor, blockingSeverities };
  const visible = (f) => isVisibleFinding(f, visibility);
  const inlineEligible = (f) => visible(f) || !isBelowInlineFloor(f.severity, inlineSeverityFloor);
  // An update cannot add inline comments (GitHub exposes no endpoint to add one to an
  // already-submitted review), so only visible candidates body-file on that path.
  const nonFolded = candidates.filter(isUpdate ? visible : inlineEligible);
  const folded = candidates.filter((f) => !nonFolded.includes(f));
  const rewritten = reviews.find(isUpdating);
  const listed = (findings) => findings.filter((f) => alreadyInBody.has(fingerprintFinding(f)));
  const postedLines = new Set(String(rewritten?.body ?? "").split(/\r?\n/));
  const staleEntries = rewritten
    ? renderBodyEntryBullets({ nonLocatable: listed(nonFolded), folded: listed(folded), round }, { repo: options.repo, headSha, pr: options.pr })
      .filter((line) => !postedLines.has(line)).length
    : 0;
  const surface = {
    round,
    suppressedCount: ledger.findings.length - candidates.length,
    // Entries the updated review does not list yet in their current form; zero keeps a same-head rerun a noop.
    unpostedCount: candidates.filter((f) => !isRecorded(f, alreadyInBody)).length + staleEntries,
    locatable: [],
    nonLocatable: nonFolded,
    folded,
  };
  // Skip the diff/locatability split when there is nothing to split: an update
  // (cannot add inline comments), no candidates at all, OR an all-folded round
  // (every candidate ranks below the inline floor, so none needs a locatability
  // decision). Guarding the all-folded case on nonFolded.length avoids an
  // unnecessary fetchPrFiles round-trip — and, more importantly, keeps a
  // transient PR-files listing failure from failing an all-folded verdict post
  // that never needed the diff.
  if (isUpdate || candidates.length === 0 || nonFolded.length === 0) {
    return surface;
  }
  const commentableSet = buildCommentableLineSet(await fetchPrFiles({ repo: options.repo, pr: options.pr }, gh));
  surface.locatable = [];
  surface.nonLocatable = [];
  // Only an act or unjudged finding, or a rejected high (above), takes a thread.
  const inlineAllowed = (f) => !f.judgeDisposition || f.judgeDisposition === "act" || rejectedHigh(f);
  for (const finding of nonFolded) {
    if (inlineAllowed(finding) && isLocatableFinding(finding, commentableSet)) surface.locatable.push(finding);
    else if (visible(finding)) surface.nonLocatable.push(finding);
    else surface.folded.push(finding);
  }
  return surface;
}

// ACCEPT-CRITERIA-VERIFY-AND-REFLECT deterministic pre-approval blockers: the
// unticked items from the same three sources the pre_approval_gate `clean`
// guards read (spec-of-record AC, PR-body AC, PR-body DoD). Pure; an artifact
// that resolved no AC data yields no blockers. Scoped to pre_approval_gate:
// any other gate yields no blockers whatever the artifact carries.
const PRE_APPROVAL_BLOCKER_SOURCES = [
  ["uncheckedAcItems", "unticked spec-of-record Acceptance criteria"],
  ["prBodyUncheckedAcItems", "unchecked PR-body Acceptance criteria"],
  ["prBodyUncheckedDodItems", "unchecked PR-body Definition of done"],
];
export function collectPreApprovalGateBlockers(gate, refinementArtifact) {
  const blockers = [];
  if (gate !== "pre_approval_gate") return blockers;
  for (const [field, kind] of PRE_APPROVAL_BLOCKER_SOURCES) {
    const items = refinementArtifact?.[field];
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      if (typeof item === "string" && item.trim() !== "") blockers.push({ kind, item });
    }
  }
  return blockers;
}

// A ledger's verifiedItems are trusted to tick only when its provenance is
// consistent and records a fresh (not carried) acceptance-criteria or
// pr-checklist review for this head. An inline ledger has no provenance and is
// trusted on its mode alone when the posted mode is inline too (an explicit
// fan-out mode keeps the provenance rule); the tick runs after
// enforcePostTimeFanoutMode, so only an admissible inline verdict ticks.
function ledgerVerifiesChecklist(ledger, postedMode) {
  if (ledger?.executionMode === "inline_single_agent" && postedMode === "inline_single_agent") return true;
  if (provenanceConsistencyError(ledger?.provenance ?? null)) return false;
  return freshAngleNames(ledger.provenance.perAngle)
    .some((angle) => ["acceptance-criteria", "pr-checklist"].includes(baseAngleName(angle)));
}

// Non-throwing form of the ledger-provenance angle-coverage checks. A
// fanout_fanin tick requires it: with --findings-json present the ledger's
// provenance refusals do not run, so a ledger that fails them must tick nothing.
function ledgerPassesAngleCoverage(ledger, config, gate) {
  if (provenanceConsistencyError(ledger?.provenance ?? null)) return false;
  return anglesPassCoverage(ledger.provenance.perAngle ?? [], config, gate);
}

// Non-throwing angle-less, mandatory-angle and foreign-angle checks over
// per-angle entries (ledger provenance or --findings-json).
function anglesPassCoverage(entries, config, gate) {
  if (entries.some((e) => !e || typeof e !== "object" || typeof e.angle !== "string" || e.angle.trim().length === 0)) return false;
  const { missingMandatory, foreignAngles } = checkFanoutAngleCoverage(entries, resolveGateAngleContract(config, GATE_CONFIG_KEY[gate]));
  return missingMandatory.length === 0 && (foreignAngles.length === 0 || !resolveRejectForeignAngles(config));
}

// ACCEPT-CRITERIA-VERIFY-AND-REFLECT automatic tick (pre_approval_gate with a
// trusted --findings-ledger only): tick the ledger's reviewer-verified labels
// in the PR body's AC/DoD boxes (dry run first; writes are deferred until after
// every refusal) and, for each linked issue whose unticked AC
// items the coordination load read, in that issue body. A label outside those
// unchecked lists is dropped; an issue whose body the coordination load could
// not fetch is skipped (it stays spec-of-record unavailable). Exact-label
// match, never unchecks, one edit per changed body. A failed fetch or edit of
// a ticked body, or a PR body that is not a string, throws, so no verdict is
// posted. Returns the refinement artifact reloaded from the ticked bodies;
// labels no reviewer verified stay unchecked in it and still block. Only lines
// inside the AC/DoD sections (the AC section for an issue body) are flipped, so
// the same label under another heading stays unchecked.
// The tick computes the ticked artifact without editing and queues each edit in
// pendingWrites; each queued write re-fetches the live body and re-applies the
// tick to it, so a concurrent body edit is kept and the edit guards compare
// against the live body. namedCriteria (open act item criterion texts) are never
// ticked: a verified label that a criterion contains is skipped, and an `ac:<n>` /
// `dod:<n>` id skips the PR-body row whose label equals that criterion in the pinned
// spec, resolved only when the PR body's spec digest equals the pinned specDigest.
// Only an id the pinned spec cannot resolve (no pin, a different pinned spec, no such
// row), or whose text matches no unchecked PR row, skips every PR-body row of its category.
async function tickReviewerVerifiedItems({ repo, pr, verifiedItems: allVerified, coordinationContext, pendingWrites, namedCriteria = [], pinnedSpecDigest }, { env, ghCommand, runChild }) {
  // A label is skipped when a normalized criterion equals it or contains it bounded by non-word characters or the string edge.
  const flat = (t) => normalizeCriterionText(String(t).replaceAll("`", "")).toLowerCase().replace(/\.+$/u, "");
  const normalizedCriteria = namedCriteria.map(flat);
  const verifiedItems = allVerified.filter((label) => {
    const text = flat(label);
    if (!text) return true;
    const bounded = new RegExp(`(?<![\\p{L}\\p{N}_])${text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?![\\p{L}\\p{N}_])`, "u");
    return !normalizedCriteria.some((c) => bounded.test(c));
  });
  const inSections = (body, options) => {
    if (!options?.byCategory) {
      const indices = checklistSectionLineIndices(body, options);
      return (index) => indices.has(index);
    }
    // Per-category labels: an AC row ticks only for an AC label, a DoD row only for a DoD label, so a duplicate label in the other category is unaffected.
    // The nearest-heading scope puts a DoD section nested under Acceptance criteria in the DoD category.
    // checklistLineScopes alone decides the PR-body scope: a null or undefined (fenced) scope matches no category.
    const scopes = checklistLineScopes(body);
    return (index, label) => options.byCategory[scopes[index]]?.has(label) === true;
  };
  const tick = async (body, labels, write, liveIssue, options) => {
    const result = await applyTick(body, labels, true, write, inSections(body, options));
    if (result.flipped.length > 0) {
      // preview=true re-reads the live body and refuses when its ticked checkbox rows differ from the dry-run's (a concurrent row change the clean guards never saw); it writes nothing.
      // Each row carries its checklist scope, so a concurrent heading edit that moves rows into or out of AC/DoD also refuses.
      const checkboxRows = (b) => {
        const scopes = checklistLineScopes(b);
        return b.split(/\r?\n/u).flatMap((l, i) => CHECKBOX_ROW_RE.test(l) ? [`${scopes[i]}\u0000${l.trim()}`] : []);
      };
      const dryRows = checkboxRows(result.body);
      pendingWrites.push(async (preview = false) => {
        const live = await fetchIssueBody({ repo, issue: liveIssue }, { env, ghCommand, runChild });
        if (preview) {
          // editIssue() refuses a foreign linked issue; check here too, so the refusal precedes the PR body write (ADR 0230 item 4).
          if (liveIssue !== pr) await assertIssuePromotable({ issueNumber: liveIssue, repo, env, runChild: (_gh, args) => runChild(ghCommand, args, env) });
          const liveRows = checkboxRows((await applyTick(live, labels, true, write, inSections(live, options))).body);
          if (liveRows.length !== dryRows.length || liveRows.some((row, i) => row !== dryRows[i])) {
            throw new Error(`The checklist of ${liveIssue === pr ? `PR ${pr}` : `issue ${liveIssue}`} changed after the gate read it; no verdict is posted and nothing was ticked. Re-run the gate against the current body.`);
          }
          return undefined;
        }
        return applyTick(live, labels, false, write, inSections(live, options));
      });
    }
    return result;
  };
  const prData = coordinationContext.prData;
  if (typeof prData?.body !== "string") {
    throw new Error(`Cannot tick reviewer-verified items on PR ${pr}: the PR body is not a string.`);
  }
  const artifact = coordinationContext.refinementArtifact;
  const inList = (list) => {
    const allowed = new Set(Array.isArray(list) ? list : []);
    return verifiedItems.filter((label) => allowed.has(String(label).trim()));
  };
  // The PR body's spec stands in for the pinned spec only when its digest equals the pinned specDigest; otherwise (no pin, or the pin is another body such as the linked issue) no id resolves and the category skip applies.
  const bodySpec = extractSpecFromBody(prData.body);
  // computeSpecDigest throws on a body with no acceptance criteria; that body cannot match the pin.
  const bodyDigest = pinnedSpecDigest === undefined ? undefined : (() => { try { return computeSpecDigest(bodySpec); } catch { return undefined; } })();
  const pinnedSpec = pinnedSpecDigest !== undefined && bodyDigest === pinnedSpecDigest
    ? bodySpec
    : { acceptanceCriteria: [], definitionOfDone: [] };
  const categories = {
    ac: { spec: pinnedSpec.acceptanceCriteria, unchecked: artifact?.prBodyUncheckedAcItems ?? [] },
    dod: { spec: pinnedSpec.definitionOfDone, unchecked: artifact?.prBodyUncheckedDodItems ?? [] },
  };
  // Skips are scoped to the criterion's category: an AC id never suppresses a same-text DoD row.
  const prSkipped = { ac: new Set(), dod: new Set() };
  for (const c of namedCriteria) {
    for (const [, kind, index] of c.matchAll(/\b(ac|dod):(\d+)\b/giu)) {
      const { spec, unchecked } = categories[kind.toLowerCase()];
      const text = spec[Number(index)] === undefined ? "" : normalizeCriterionText(spec[Number(index)]);
      const row = unchecked.find((label) => normalizeCriterionText(label) === text);
      for (const label of text && row !== undefined ? [row] : unchecked) prSkipped[kind.toLowerCase()].add(String(label).trim());
    }
  }
  const byCategory = {
    ac: new Set(inList(artifact?.prBodyUncheckedAcItems).map((l) => String(l).trim()).filter((l) => !prSkipped.ac.has(l))),
    dod: new Set(inList(artifact?.prBodyUncheckedDodItems).map((l) => String(l).trim()).filter((l) => !prSkipped.dod.has(l))),
  };
  const prTick = await tick(prData.body, [...byCategory.ac, ...byCategory.dod], (bodyFile, tickAuthority) =>
    editPr({ repo, pr, bodyFile, addAssignees: [], removeAssignees: [] }, { env, ghCommand, run: runChild, ...tickAuthority }),
  pr, { byCategory });
  const issueLabels = inList(artifact?.uncheckedAcItems);
  const tickedIssueBodies = [];
  const flippedIssueLabels = new Set();
  if (Array.isArray(artifact?.uncheckedAcItems) && artifact.uncheckedAcItems.length > 0) {
    for (const issue of artifact.uncheckedAcIssues ?? []) {
      const issueBody = await fetchIssueBody({ repo, issue }, { env, ghCommand, runChild });
      const issueTick = await tick(issueBody, issueLabels, (bodyFile) =>
        editIssue({ repo, issue, bodyFile, addAssignees: [], removeAssignees: [] }, { env, ghCommand, run: runChild }),
      issue, { acOnly: true });
      issueTick.flipped.forEach((label) => flippedIssueLabels.add(String(label).trim()));
      tickedIssueBodies.push(issueTick.body);
    }
  }
  const state = String(prData.state || "").toUpperCase();
  const reloaded = await loadRefinementArtifact(
    { repo, prData: { ...prData, body: prTick.body }, prDraft: Boolean(prData.isDraft), prClosed: state === "CLOSED", prMerged: state === "MERGED" },
    { env, ghCommand, runChild },
  );
  if (tickedIssueBodies.length === 0) return reloaded;
  // The spec-of-record unticked items come from the issue bodies this tick just
  // fetched and edited, never from the reload's re-fetch: a failed re-fetch would
  // drop them and let an unverified issue AC item pass the clean guard.
  // Union with the reload's list so the result is never smaller than either source.
  const local = tickedIssueBodies.flatMap((body) => detectIssueRefinementArtifact({ body }).uncheckedAcItems);
  // A dry run edited nothing, so the reload's issue rows still carry the labels this tick would flip: drop those, keep the rest.
  // A linked issue only the reload read keeps its own unticked rows, even when they share a label this tick flips elsewhere.
  const reloadOnlyLabels = new Set();
  const fetchedIssues = new Set(artifact.uncheckedAcIssues ?? []);
  for (const issue of (reloaded.uncheckedAcIssues ?? []).filter((n) => !fetchedIssues.has(n))) {
    const body = await fetchIssueBody({ repo, issue }, { env, ghCommand, runChild });
    detectIssueRefinementArtifact({ body }).uncheckedAcItems.forEach((label) => reloadOnlyLabels.add(String(label).trim()));
  }
  const reloadedItems = (reloaded.uncheckedAcItems ?? []).filter((label) => {
    const text = String(label).trim();
    return !(flippedIssueLabels.has(text) && !reloadOnlyLabels.has(text));
  });
  const uncheckedAcItems = [...new Set([...reloadedItems, ...local])];
  return { ...reloaded, uncheckedAcItems };
}

// GATE-COMMENT-VERDICT-VALUES layer composition: the fan-in ledger's
// overallVerdict is the REVIEW verdict; the checkpoint verdict composes it with
// deterministic gate blockers. A blocked review stays blocked, any proven
// blocker yields blocked, otherwise the review verdict stands unchanged.
export function composeCheckpointVerdict({ reviewVerdict, blockers = [] }) {
  if (reviewVerdict === "blocked" || blockers.length > 0) return "blocked";
  return reviewVerdict;
}

// GATE-COMMENT-BLOCKED-BY: the causes of a composed `blocked` verdict. The blockers prove unticked boxes, `sizeOutcome` and `ciStatus` prove the size-budget and
// CI causes, and a blocked round with any other blocker or an open act item names `findings`. A blocked round with no other cause names `findings` as well.
export function composeBlockedBy({ verdict, blockers = [], hasActItems = false, sizeOutcome = null, ciStatus = null }) {
  if (verdict !== "blocked") return [];
  const unticked = blockers.some((b) => PRE_APPROVAL_BLOCKER_SOURCES.some(([, kind]) => kind === b.kind));
  const size = ["escalate", "block"].includes(sizeOutcome);
  const ci = ["failure", "pending"].includes(ciStatus);
  const findings = hasActItems || blockers.some((b) => !PRE_APPROVAL_BLOCKER_SOURCES.some(([, kind]) => kind === b.kind)) || !(unticked || size || ci);
  return [...(findings ? ["findings"] : []), ...(unticked ? ["unticked_checkboxes"] : []), ...(size ? ["size_budget"] : []), ...(ci ? ["ci"] : [])];
}

// The `**Gate blockers:**` line and the verdict-contradiction error state only
// the count per kind; the item text lives in the visible list below.
function formatGateBlockerCounts(blockers) {
  const counts = new Map();
  for (const { kind } of blockers) counts.set(kind, (counts.get(kind) ?? 0) + 1);
  return [...counts].map(([kind, count]) => `${count} ${kind}`).join("; ");
}

// Every remaining blocker item, one per line, uncapped. Blockers block clean, so they stay visible.
function renderGateBlockerItemsList(blockers) {
  return [
    `**Remaining gate blocker items (${blockers.length})**`,
    "",
    ...blockers.map(({ kind, item }) => `- ${kind}: \`${sanitizeCodeSpan(neutralizeBareIssuePrIds(item))}\``),
  ].join("\n");
}

// GATE-COMMENT-DRAFT-REQUIREMENTS / GATE-COMMENT-PREAPPROVAL-REQUIREMENTS
// (skills/docs/gate-review-comment-contract.md): a non-clean verdict must not
// carry an advancing next action. The mandated next action is a closed set, so
// the tool DERIVES it rather than accepting caller prose into a machine-read
// evidence surface. The standalone review derives it from the judge act list
// (a judged round) and says that it neither approves nor blocks the PR. A
// lifecycle gate returns null for a `clean` verdict only on pre_approval_gate
// (the caller's value is accepted unchanged); a clean draft_gate derives
// `mark ready for review`.
export function deriveEffectiveNextAction(verdict, gate, actItems = [], unjudgedFindings = false, blockedBy = []) {
  if (gate === "review") {
    // Count distinct act items: the ledger and --findings-json can carry the same finding, and a cluster is one item.
    const stamped = actItems.length > 0 && actItems.every((f) => Number.isInteger(f?.clusterId));
    const n = new Set(actItems.map((f) => (stamped ? f.clusterId : fingerprintFinding(f ?? {})))).size;
    const tail = "this review does not approve or block the PR";
    if (n > 0) return `fix the ${n} item${n === 1 ? "" : "s"} this review lists; ${tail}`;
    if (verdict === "blocked") return `the review could not complete; rerun it; ${tail}`;
    return verdict === "clean" && !unjudgedFindings ? `no change requested; ${tail}` : `read the findings, none was judged; ${tail}`;
  }
  if (verdict !== "findings_present" && verdict !== "blocked") {
    // A clean draft_gate has one legal next step; "request Copilot review while draft" is refused by request-copilot-review.mjs (suppressed_draft).
    return gate === "draft_gate" && verdict === "clean" ? "mark ready for review" : null;
  }
  // GATE-COMMENT-BLOCKED-BY: a blocked verdict with no findings cause has no fix round; the next action names the next step of each cause from BLOCKED_BY_OPERATOR_STEPS.
  if (verdict === "blocked" && blockedBy.length > 0 && !blockedBy.includes("findings")) return blockedBy.map((cause) => BLOCKED_BY_OPERATOR_STEPS[cause]).join("; ");
  // draft_gate: the PR stays draft and fixes are required before retrying.
  // pre_approval_gate: follow-up fixes are required before final approval —
  // address the findings and re-run the gate.
  return gate === "draft_gate" ? "stay draft and fix" : "rerun gate";
}

// Shared per-angle blocking-severity scan over structuredFindings, used by both
// roundCarriesBlockingSeverity's escalation check and the clean-verdict
// refusal's structured-findings cross-check. The RESOLVED_DISPOSITIONS skip
// applies only to parseable findings; an angle.unparseable entry carries no
// disposition to resolve against and is judged on severity alone. Returns the
// subset of `blocking` actually observed (in `blocking`'s order, so a caller
// can render it directly into a message) plus whether any observed hit came
// from an unparseable finding.
function scanBlockingFindings(structuredFindings, blocking) {
  const observed = new Set();
  let unparseableBlocking = false;
  for (const angle of structuredFindings) {
    for (const f of angle.findings) {
      if (RESOLVED_DISPOSITIONS.has(f.disposition)) continue;
      const sev = /** @type {string} */ (normalizeSeverity(f.severity));
      if (blocking.includes(sev)) observed.add(sev);
    }
    for (const u of angle.unparseable ?? []) {
      const sev = /** @type {string} */ (normalizeSeverity(u.severity));
      if (blocking.includes(sev)) {
        observed.add(sev);
        unparseableBlocking = true;
      }
    }
  }
  return { blockingObserved: blocking.filter((sev) => observed.has(sev)), unparseableBlocking };
}

// GATE-EXEC-LIGHT-ESCALATION: does this round carry a finding at a
// blocking severity? Without structured findings or counts, the last fallback
// treats any `findings_present` verdict as carrying one. That is a conservative
// over-escalation for a fully judged round with only non-blocking act items
// (GATE-COMMENT-VERDICT-VALUES). Structured per-angle findings
// and explicit severity counts are inspected directly so a marker-collapsed or
// free-text round still escalates on its real blocking findings. A `blocked`
// verdict (gate could not complete) carries no finding evidence by itself.
function roundCarriesBlockingSeverity({ verdict, structuredFindings, findingsSeverityCounts, activeGateConfig }) {
  const blocking = Array.isArray(activeGateConfig?.blockCleanOnFindingSeverities) ? activeGateConfig.blockCleanOnFindingSeverities : [];
  if (blocking.length === 0) {
    return false;
  }
  if (structuredFindings) {
    return scanBlockingFindings(structuredFindings, blocking).blockingObserved.length > 0;
  }
  if (findingsSeverityCounts && typeof findingsSeverityCounts === "object") {
    return blocking.some((sev) => (findingsSeverityCounts[sev] ?? 0) > 0);
  }
  return verdict === "findings_present";
}

// Apply the gate:full PR label so the next round forces full fan-out. Mirrors
// create-label.mjs's idempotent "already exists" handling for the label
// resource, then adds it to the PR (adding an already-present label is a
// no-op success). Both existing consumers (detect-checkpoint-evidence.mjs,
// write-gate-context.mjs) already honor the label. Applied (not a post refusal)
// so it never collides with GATE-EXEC-POST-BEFORE-FIX.
async function applyGateFullLabel({ repo, pr }, { env, ghCommand, runChild = defaultRunChild }) {
  const createResult = await runChild(
    ghCommand,
    ["label", "create", GATE_FULL_LABEL, "--repo", repo, "--color", "d73a4a", "--description", "Inline gate round surfaced a blocking finding; force full fan-out review"],
    env,
  );
  if (createResult.code !== 0 && !/already exists/i.test(createResult.stderr)) {
    throw new Error(`Cannot apply ${GATE_FULL_LABEL} label for ${repo}#${pr}: gh label create failed: ${(createResult.stderr ?? "").trim() || `exit code ${createResult.code}`}`);
  }
  const addResult = await runChild(
    ghCommand,
    ["pr", "edit", String(pr), "--repo", repo, "--add-label", GATE_FULL_LABEL],
    env,
  );
  if (addResult.code !== 0) {
    throw new Error(`Cannot apply ${GATE_FULL_LABEL} label to ${repo}#${pr}: gh pr edit --add-label failed: ${(addResult.stderr ?? "").trim() || `exit code ${addResult.code}`}`);
  }
}

/**
 * Refuse a fanout_fanin verdict unless `run-gate-validation.mjs`'s artifact
 * (`<gate>-<headSha>.validation.json`) exists for the reviewed head in any
 * checkout of this repo, parses, and is stamped with that head. Throws a
 * message naming the artifact path and `run-gate-validation.mjs`. A typed
 * incomplete artifact (`status: "incomplete"`, `allPassed: false`) passes this
 * check: it proves the round resolved its validation, and reviewers already
 * report it as incomplete evidence.
 */
export async function assertGateValidationArtifact({ repo, pr, gate, headSha, repoRoot, contextTmpRoot, env = process.env }) {
  const relPath = buildValidationResultsPath({ repo, pr, gate, headSha, tmpRoot: contextTmpRoot || "tmp" });
  const expectedHead = String(headSha).toLowerCase();
  let problem = "is absent";
  for (const root of resolveLedgerCheckouts(repoRoot)) {
    let raw;
    try {
      raw = await readFile(path.resolve(root, relPath), "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      problem = `is unreadable (${error instanceof Error ? error.message : String(error)})`;
      continue;
    }
    let artifact;
    try {
      artifact = JSON.parse(raw);
    } catch {
      problem = "is unreadable (not valid JSON)";
      continue;
    }
    const stamped = typeof artifact?.headSha === "string" ? artifact.headSha.toLowerCase() : null;
    if (stamped === expectedHead) return;
    problem = `is stamped with head ${stamped ?? "(none)"}, not the reviewed head ${expectedHead}`;
  }
  throw cliError(
    `Cannot post a fanout_fanin verdict for ${repo}#${pr} ${gate}: the validation artifact ${relPath} ${problem}. `
    + `Resolve the round's validation once before dispatching reviewers with dev-loops gate resolve-validation --profile auto --repo ${repo} --pr ${pr} --gate ${gate} --head-sha ${headSha} --base <the PR's base branch>, which writes this artifact through run-gate-validation.mjs. If the round resolved validation under an explicit --tmp-root, pass that path as --context-tmp-root instead of re-running (GATE-EXEC-VALIDATION-RESOLUTION).`,
    { env },
  );
}

// GATE-EXEC-OPERATOR-FOCUS: once a clean draft_gate or pre_approval_gate verdict stands, the gate thread of each operator-deferred or operator-rejected fingerprint closes with a reply naming the decision, so it does not block the ready flip.
// A thread closes only when every fingerprint on it is deferred; every other gate thread stays open.
export async function resolveDeferredGateThreads(result, options, { env = process.env, ghCommand = "gh", runChild = defaultRunChild } = {}) {
  if (!result?.ok || (options.gate !== "draft_gate" && options.gate !== "pre_approval_gate") || options.operatorFocusFile === undefined) return result;
  if ((result.reviewVerdict ?? options.verdict) !== "clean" || result.gateBlockers?.length > 0) return result;
  const deferred = closedFingerprints(await readOperatorFocusFile(options.operatorFocusFile));
  if (deferred.size === 0) return result;
  const gh = { env, ghCommand, runChild };
  const login = await resolveAuthenticatedLogin(gh);
  const { threads, snapshot } = await fetchThreadsWithFullBodies({ repo: options.repo, pr: options.pr }, gh);
  const body = `Operator decision: the operator decided to defer or reject this finding, so the clean ${options.gate} verdict at head ${result.headSha} stands and this thread closes without a fix.`;
  let resolved = 0;
  for (const thread of threads) {
    if (thread.isResolved || thread.author !== login || !isDeferredGateThread(thread.body, deferred)) continue;
    await replyAndMaybeResolve({ repo: options.repo, pr: options.pr, commentId: thread.commentId, threadId: thread.threadId, body, resolve: true, validatedSnapshot: snapshot, allowedRefs: options.allowedRefs }, gh);
    resolved += 1;
  }
  return resolved > 0 ? { ...result, deferredThreadsResolved: resolved } : result;
}

// GATE-EXEC-THREAD-DISPOSITION: a clean draft_gate or pre_approval_gate post that stands closes the gate threads the round shows fixed, rejected or deferred (the close-gate-findings.mjs passes), so the ready flip finds none open.
// A findings_present post keeps its close after the fixer triage. A failed close keeps the posted verdict and reports closeError; the close is idempotent, so a rerun of close-gate-findings.mjs closes the rest.
export async function closeGateThreadsOfCleanPost(result, options, { env = process.env, ghCommand = "gh", runChild, repoRoot = process.cwd() } = {}) {
  if (!result?.ok || (options.gate !== "draft_gate" && options.gate !== "pre_approval_gate") || !options.findingsLedger) return result;
  if ((result.reviewVerdict ?? options.verdict) !== "clean" || result.gateBlockers?.length > 0) return result;
  // The draft-transition path re-enters upsertCheckpointVerdict, so the inner call may already have closed. The already-satisfied noop never read the ledger identity.
  if (result.gateClose !== undefined || result.closeError !== undefined || result.draftGateAlreadySatisfied) return result;
  try {
    return { ...result, gateClose: await closeGateFindings({ ledgerPath: options.findingsLedger, operatorFocusFile: options.operatorFocusFile,findings: options.enrichedLedgerFindings, allowedRefs: options.allowedRefs, tmpRoot: ledgerTmpRoot(options.findingsLedger) }, { env, ghCommand, runChild, repoRoot }) };
  } catch (error) {
    return { ...result, closeError: error instanceof Error ? error.message : String(error) };
  }
}

export async function upsertCheckpointVerdict(options, runtime = {}) {
  // One absolute path for every reader of the focus file (the deferral read, the cap clear and the thread close), as the detector resolves it.
  if (options.operatorFocusFile !== undefined) options.operatorFocusFile = path.resolve(options.operatorFocusFile);
  try {
    return await closeGateThreadsOfCleanPost(await resolveDeferredGateThreads(await postCheckpointVerdict(options, runtime), options, runtime), options, runtime);
  } finally {
    // A refused or failed post leaves no snapshot either, so a retry loads fresh instead of re-reading frozen values.
    await deletePrGateCoordinationSnapshot({ repo: options.repo, pr: options.pr }, { repoRoot: runtime.repoRoot ?? process.cwd(), runChild: runtime.runChild, coordinationSnapshotRoot: runtime.coordinationSnapshotRoot });
  }
}

async function postCheckpointVerdict(options, { env = process.env, ghCommand = "gh", repoRoot = process.cwd(), runChild = defaultRunChild, evaluatePrSizeBudget = realEvaluatePrSizeBudget, detectStale = detectStaleRunner, countPrOwnCommits = realCountPrOwnCommits, checkBaseFreshness, coordinationSnapshotRoot, checkpointDir } = {}) {
  // One memo per invocation: the three baseRefOid,labels reads share one gh read; the write-guard re-reads stay live.
  const prViewMemo = new Map();
  const gh = { env, ghCommand, repoRoot, runChild, coordinationSnapshotRoot, checkpointDir, prViewMemo };
  // Optional --spec-authority stamps the RETURNED result (this script's
  // durable verdict record — it posts no file of its own) with the pinned
  // revision identity, via the ONE shared stamp helper (ADR 0061). Read up
  // front so every return path below can spread it in; a pure no-op (no
  // `specAuthority` field) when the flag is absent. Resolved against
  // `repoRoot` (default process.cwd()) — the same root this function already
  // anchors its config load to, so path resolution matches every other writer.
  const specAuthorityIdentity = await readSpecAuthorityIdentity(
    options.specAuthority !== undefined ? path.resolve(repoRoot, options.specAuthority) : undefined,
    (message) => new Error(message),
  );
  const specAuthority = specAuthorityIdentity ? stampSpecAuthorityIdentity({}, specAuthorityIdentity).specAuthority : undefined;
  // loadDevLoopConfig never throws: on a validation failure it returns the raw
  // merged config alongside its errors. Every other severity consumer
  // (consolidate-fanin, close-gate-findings, detect-checkpoint-evidence) fails
  // closed on a non-empty errors array; the poster that WRITES the verdict
  // must not be the one place a schema-invalid config still resolves gate
  // config and posts. Checked before any GitHub read so the refusal is
  // immediate and side-effect free.
  const { config, errors: configErrors } = await loadDevLoopConfig({ repoRoot });
  if (Array.isArray(configErrors) && configErrors.length > 0) {
    throw new Error(`This worktree's config (repoRoot ${JSON.stringify(repoRoot)}) could not be fully loaded/validated; refusing to post a gate verdict: ${JSON.stringify(configErrors)}`);
  }
  // Root cause 1: allow resurrected sessions to claim ownership when the previous
  // run's coordination record is stale. Without this, a new run ID is rejected even
  // though the old run is dead, forcing manual file deletion.
  const envRunId = resolveRunId(env, { cwd: repoRoot }) ?? "";
  if (envRunId) {
    try {
      const staleCheck = await detectStale({ repo: options.repo, pr: options.pr, cwd: repoRoot });
      if (staleCheck.status === "stale_runner") {
        // Pin the generation the stale read observed so a heartbeat before the locked write is not displaced.
        const observed = staleCheck.activeRun;
        if (observed?.runId === envRunId) {
          // The owner refreshes its own aged claim with a heartbeat, never a takeover.
          await assertRunnerOwnership({ repo: options.repo, pr: options.pr, runId: envRunId, cwd: repoRoot, requireExisting: true });
        } else await claimRunnerOwnership({
          repo: options.repo,
          pr: options.pr,
          runId: envRunId,
          cwd: repoRoot,
          mode: "takeover",
          ...pinObservedClaim(observed),
        });
      }
    } catch {
      // Non-fatal: stale-runner takeover is best-effort. If it fails, the subsequent
      // loadPrGateCoordinationContext call will surface the real error.
    }
  }
  // `review` is reachable on ANY PR with NO gate obligations: it never
  // waits on CI, never auto-resolves, is never forbidden by draft/pre-approval
  // lifecycle state, and never satisfies/consults draft_gate or pre_approval_gate
  // evidence. It therefore skips the coordination-context load below entirely
  // (the one place this function would otherwise read CI status) and posts
  // straight from the caller-supplied --head-sha.
  const isReviewGate = options.gate === "review";
  // Resolved submit mode for the review gate only; parseUpsertCheckpointVerdictCliArgs
  // already validated --submit, but this function is also a PUBLIC runtime
  // entry (tests, direct callers) that bypasses the CLI parser, so the same
  // fail-closed guard is re-enforced here structurally — never trust
  // the caller's self-identification.
  const reviewSubmitMode = isReviewGate ? (options.submit ?? DEFAULT_REVIEW_SUBMIT_MODE) : undefined;
  // The PR author read of a pending review run: made at most once, on first use. The inline layout and the submit command both follow it; a failed read takes the human-style default.
  let humanAuthorRead;
  const readHumanAuthor = () => humanAuthorRead ??= runGhJson(["pr", "view", String(options.pr), "--repo", options.repo, "--json", "author"], { env, ghCommand, runChild })
    .then(({ author }) => author?.is_bot !== true, () => true);
  // The angle names of the review operation: the vocabulary guard refuses one that stands as a label in human-mode text.
  const reviewAngleNames = () => resolveOperationAnglePool(config, "review");
  // Human-style review: fail closed before any GitHub call, each refusal naming its recovery.
  assertConfirmedPreviewFlags(options, (message) => new Error(message));
  let humanOpener;
  if (options.humanOpenerFile !== undefined) {
    const refuse = (reason, recovery) => Object.assign(new Error(`--human-opener-file refused: ${reason} Recovery: ${recovery}.`), { recovery });
    assertHumanOpenerFlags(options, options.submit, (message) => new Error(message));
    const editRecovery = "edit the opener file";
    try {
      humanOpener = await readFile(options.humanOpenerFile, "utf8");
    } catch (error) {
      throw refuse(`the opener file cannot be read (${error?.code ?? "unknown error"}).`, editRecovery);
    }
    if (humanOpener.trim() === "") throw refuse("the opener file is empty.", "edit the opener file so it holds the opener text");
    // Leading indentation is kept; only trailing whitespace is dropped.
    humanOpener = humanOpener.trimEnd();
    if (/<!|<\?|<\/?(details|summary|pre|script|style|textarea)\b/i.test(humanOpener)) throw refuse("the opener holds an HTML comment, declaration or block tag that would break the wrapper.", editRecovery);
    // The parser keeps the first column-0 match per field, so an opener gate, head SHA or verdict line would win over the review header and make the review parse as gate evidence.
    // The marker parser needs both a gate and a head SHA, so probe each field with a synthetic partner line.
    if (parseGateReviewCommentMarkerBody(`Head SHA: aaaaaaa\n${humanOpener}`) || parseGateReviewCommentMarkerBody(`${humanOpener}\nGate: draft_gate`)) throw refuse("the opener holds a gate, head SHA or verdict field line that the gate parser would read as evidence.", editRecovery);
    // A fence left open at the end swallows the details wrapper. CommonMark: a close needs the same character, at least the opening length and no info string.
    let openFence = null;
    for (const line of humanOpener.split("\n")) {
      const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (!match) continue;
      const [, run, info] = match;
      if (openFence === null) {
        if (run[0] === "`" && info.includes("`")) continue; // inline code span, not a fence
        openFence = run;
      } else if (run[0] === openFence[0] && run.length >= openFence.length && info.trim() === "") openFence = null;
    }
    if (openFence !== null) throw refuse("the opener holds an unclosed code fence that would swallow the wrapper.", editRecovery);
    assertHumanReviewVocabulary(humanOpener, { angleNames: reviewAngleNames(), source: "opener" });
  }
  if (isReviewGate && reviewSubmitMode !== undefined && !HEADLESS_ALLOWED_REVIEW_SUBMIT_MODES.has(reviewSubmitMode)) {
    if (options.auto) {
      throw new Error(
        `--submit ${reviewSubmitMode} is not allowed with --auto (headless review runs may only leave a review pending or submit it as a comment); approve/request-changes/discard are reachable only via the interactive submit choice.`,
      );
    }
    if (options.interactiveConfirm !== true) {
      if (reviewSubmitMode === "discard") {
        throw new Error(
          `--submit discard requires --interactive-confirm (fail closed, #1912): discarding deletes the caller's own pending review, reachable only via the review skill's interactive submit choice. Headless/agent callers may use --submit pending or --submit comment.`,
        );
      }
      throw new Error(
        `--submit approve|request-changes requires --interactive-confirm (fail closed unless provably interactive, #1888): these are GitHub-native branch-protection signals, reachable only via the review skill's interactive submit choice. Headless/agent callers may use --submit pending or --submit comment.`,
      );
    }
  }
  let coordinationContext = null;
  let evidence = null;
  let coordination = null;
  let canonicalHeadSha = options.headSha;
  let draftGateConfig = null;
  let preApprovalCap = 0;
  let preApprovalGateConfig = null;
  // The post-time fan-out enforcement descriptor (buildFanoutEnforcement's
  // result) captured from enforcePostTimeFanoutMode, so the durable-ledger
  // refusal below reuses its already-computed per-gate ledgerExists/ledgerPath.
  let postTimeFanoutEnforcement = null;
  let preloadedFindingsLedger;
  // The body-only post { fixerCommit, actList, bodyOnly: true } or the low-only post { fixerCommit } from --converged-json; null otherwise.
  let convergedInput = null;
  if (options.convergedJson) {
    try {
      convergedInput = parseJsonText(await readFile(options.convergedJson, "utf8"));
    } catch (err) {
      throw new Error(`Cannot read --converged-json "${options.convergedJson}": ${err instanceof Error ? err.message : String(err)}`);
    }
    const lowOnlyShape = convergedInput !== null && typeof convergedInput === "object" && !Array.isArray(convergedInput) && Object.keys(convergedInput).join() === "fixerCommit";
    if (!lowOnlyShape && (convergedInput === null || typeof convergedInput !== "object" || Array.isArray(convergedInput) || convergedInput.bodyOnly !== true)) {
      throw new Error(`--converged-json "${options.convergedJson}" must be a JSON object { fixerCommit, actList, bodyOnly: true }, or exactly { fixerCommit } for a low-only round. A body-only post requires all open act items to have remedyKind pr_body, excluding review-thread and operator-focus items. Other open act items need a fix commit and the next draft_gate round.`);
    }
  }
  // A clean verdict stands over open act items only on the two GATE-EXEC-NO-DEAD-END converged posts: body-only (composeBodyOnlyConvergedDraftGate) and low-only (checkLowOnlyDraftExit). Items compare by severity and trimmed summary as a multiset: the ledger and
  // --findings-json can carry the same finding.
  let convergedMarker = null;
  // GATE-EXEC-OPERATOR-FOCUS: an act item the operator deferred or rejected is closed for routing, so it does not guard a clean verdict. The focus file is read once.
  const deferred = closedFingerprints(await readOperatorFocusFile(options.operatorFocusFile));
  // An act item the coordinator declined for this head's round is closed the same way (GATE-EXEC-THREAD-DISPOSITION), read through the detector's helper.
  const declinedActFps = async (findings) => (coordinationContext?.resolvedGateThreads?.length
    // A converged post runs while the PR head is the fixer commit: the declined round is the one of the posted head.
    ? declineClosedActFps({ ...coordinationContext, currentHeadSha: canonicalHeadSha }, await readClosedPriorRoundLogs({ repo: options.repo, pr: options.pr, gate: options.gate, headSha: canonicalHeadSha, tmpRoot: ledgerTmpRoot(options.findingsLedger) }, { repoRoot, includeLiveCurrentHead: true }), listOpenActItems([...(preloadedFindingsLedger?.findings ?? []), ...findings]))
    : new Set());
  // The low-only post: the accepted findings come from the ledger of A, and the delivered fix is read here, never taken from the input.
  const refuseLowOnlyExit = async (actItems, ledgerFindings) => {
    const refuse = (message, recovery) => Object.assign(new Error(`${message} (GATE-EXEC-NO-DEAD-END)`), { recovery });
    // gate-coordination reads operator closures only from this flag.
    const focusFlag = options.operatorFocusFile === undefined ? "" : ` --operator-focus-file ${shellQuote(options.operatorFocusFile)}`;
    const coordinate = `run \`loop gate-coordination --repo ${options.repo} --pr ${options.pr}${focusFlag}\``;
    const posted = evidence.draftGate?.verdict;
    if (posted !== "findings_present") throw refuse(`--converged-json: the low-only post needs a posted findings_present draft_gate verdict at ${canonicalHeadSha} (got ${JSON.stringify(posted ?? null)})`, `${coordinate} and follow its \`nextAction\``);
    const exit = await checkLowOnlyDraftExit(
      { repo: options.repo, pr: options.pr, reviewedHeadSha: canonicalHeadSha, fixedHeadSha: evidence.currentHeadSha, findings: ledgerFindings, actItems, specDigest: preloadedFindingsLedger.specAuthority?.specDigest ?? specAuthorityIdentity?.specDigest },
      { repoRoot, runtime: { env, ghCommand, runChild }, bodyRead: { contextTmpRoot: options.contextTmpRoot, findingsLedger: options.findingsLedger }, focusFlag },
    );
    if (!exit.ok) throw refuse(`${exit.refusal}: ${exit.reason}`, exit.recovery);
    if (!exit.unchangedBodyShas) return;
    const live = await runGhJson(["pr", "view", String(options.pr), "--repo", options.repo, "--json", "body"], { env, ghCommand, runChild });
    if (exit.unchangedBodyShas.includes(checkboxNeutralSha256(live.body))) {
      throw refuse("body_unchanged: an accepted PR-body finding is open and the live PR body equals the reviewed pr-body read", `edit the PR body with scripts/github/edit-pr.mjs, then rerun this post`);
    }
  };
  const guardedActItems = async (findings) => {
    const declined = await declinedActFps(findings);
    const notDeferred = (items) => items.filter((f) => !deferred.has(fingerprintFinding(f)) && !declined.has(fingerprintFinding(f)));
    // A converged round's act items are the union of A's ledger and the passed (judge-enriched) findings, so a caller cannot list a subset.
    // The ledger is required unconditionally; a missing or unreadable one already refused when it was loaded (naming the path and error).
    if (convergedInput && !preloadedFindingsLedger) {
      throw new Error(`--converged-json for ${options.gate} @ ${canonicalHeadSha} needs --findings-ledger: the ledger at A defines the round's act items.`);
    }
    const items = notDeferred(listOpenActItems(convergedInput ? [...(preloadedFindingsLedger.findings ?? []), ...findings] : findings));
    if (!convergedInput) return items;
    // Multiset per key: the larger of the ledger's and the passed findings' counts (callers may re-pass ledger objects, dropped by identity).
    const ledgerFindings = preloadedFindingsLedger.findings ?? [];
    const group = (list) => list.reduce((m, f) => m.set(convergedActItemKey(f), [...(m.get(convergedActItemKey(f)) ?? []), f]), new Map());
    const fromLedger = group(notDeferred(listOpenActItems(ledgerFindings)));
    const fromPassed = group(notDeferred(listOpenActItems(findings.filter((f) => !ledgerFindings.includes(f)))));
    const roundActItems = [...new Set([...fromLedger.keys(), ...fromPassed.keys()])]
      .flatMap((k) => ((fromLedger.get(k)?.length ?? 0) >= (fromPassed.get(k)?.length ?? 0) ? fromLedger.get(k) : fromPassed.get(k)));
    if (convergedInput.bodyOnly !== true) {
      await refuseLowOnlyExit(roundActItems, ledgerFindings);
      convergedMarker = composeLowOnlyConvergedMarker({ fixerCommit: convergedInput.fixerCommit, actItems: roundActItems });
      return [];
    }
    // GATE-EXEC-ROUND-CAP: the same cap-round count as every other draft consumer, so a base-merge-forced round never counts toward the cap.
    const round = await countCapRounds({ repo: options.repo, pr: options.pr, gate: options.gate, headSha: canonicalHeadSha, tmpRoot: ledgerTmpRoot(options.findingsLedger) }, { repoRoot, prBase: coordinationContext?.prData?.baseRefName });
    const capacity = { gate: options.gate, headSha: canonicalHeadSha, round, cap: draftGateConfig?.maxReviewRounds ?? 0, roundActItems, converged: convergedInput };
    // ADR 0271: the narrow facts the body-only exit checks; the pr-body digest is the one the round's context recorded at A.
    const live = await runGhJson(["pr", "view", String(options.pr), "--repo", options.repo, "--json", "body,baseRefName"], { env, ghCommand, runChild });
    const reviewedBodySha = await readReviewedBodySha256(options, canonicalHeadSha, repoRoot);
    const unchangedBodyShas = reviewedBodySha
      ? await readReleasedBodyDigest({ repo: options.repo, pr: options.pr, gate: options.gate, tmpRoot: options.contextTmpRoot }, canonicalHeadSha, reviewedBodySha, repoRoot)
        .catch((err) => { throw new Error(`${err.message.replace(/; left open$/, "")}; fix the items with a commit and push it; the next draft_gate round runs at the new head`); })
      : [];
    const composeInput = {
      ...capacity,
      // The ledger plus the passed findings, as for the act items: the blocking set reads the whole round.
      roundFindings: [...(preloadedFindingsLedger.findings ?? []), ...findings.filter((f) => !(preloadedFindingsLedger.findings ?? []).includes(f))],
      reviewedBodySha,
      liveBodySha: prBodySha256(live.body),
      unchangedBodyShas,
      liveNeutralBodySha: checkboxNeutralSha256(live.body),
    };
    // The pure checks run first so a typed refusal wins over a git failure in the count below.
    composeBodyOnlyConvergedDraftGate({ ...composeInput, ownCommits: 0 });
    const ownCommits = convergedInput.fixerCommit === canonicalHeadSha ? 0
      : await countPrOwnCommits(repoRoot, canonicalHeadSha, convergedInput.fixerCommit, live.baseRefName)
        .catch((err) => { if (err instanceof Error && err.message.startsWith("own_commit_in_range:")) throw err; throw new Error(`--converged-json bodyOnly: cannot count PR-own commits in ${canonicalHeadSha}..${convergedInput.fixerCommit}: ${err instanceof Error ? err.message : String(err)}`); });
    convergedMarker = composeBodyOnlyConvergedDraftGate({ ...composeInput, ownCommits });
    return [];
  };
  // GATE-EXEC-BASE-REFRESH: a clean pre_approval_gate never records at a head that lacks origin/<base>; a draft_gate verdict records at a stale head.
  // An injected runChild test double skips the fetch unless the test injects the checker too.
  let staleBaseNote = null;
  const refuseStaleBase = async () => {
    const checkFreshness = checkBaseFreshness ?? (runChild === defaultRunChild ? defaultCheckBaseFreshness : null);
    const prBase = coordinationContext?.prData?.baseRefName;
    if (options.verdict === "clean" && options.gate === "pre_approval_gate" && checkFreshness && typeof prBase === "string" && prBase.trim()) {
      let seen;
      const stale = await staleBaseReason({ base: prBase.trim(), head: canonicalHeadSha, cwd: repoRoot, env, check: async (input) => (seen = await checkFreshness(input)) });
      // Only the base moved during the round: post the verdict with a visible note; the base-merge carry decides whether it stands at the new head.
      if (stale && await roundStartedAtCurrentBase(options, canonicalHeadSha, repoRoot, prBase.trim())) {
        staleBaseNote = `origin/${prBase.trim()} moved during the round (${seen.newerCommits.length} newer commit(s)). Merge it via scripts/loop/resolve-pr-conflicts.mjs; the base-merge carry decides whether this verdict stands at the new head.`;
        return;
      }
      if (stale) throw new Error(`${stale} A clean ${options.gate} verdict is not recorded at a stale base.`);
    }
  };
  if (!isReviewGate) {
    // Thread the light-dispatch signal so the context interpreter and the
    // maxCopilotRounds resolution below use the same composed lightweight cap
    // — the two must never disagree at the cap boundary.
    const coordinationOptions = { repo: options.repo, pr: options.pr, lightweight: options.lightweight === true };
    const loaded = await loadPrGateCoordinationContextReusingSnapshot(coordinationOptions, gh, { expectedHeadSha: options.headSha });
    coordinationContext = loaded.context;
    if (loaded.reused) {
      // Read live: head, draft and PR state, mergeable and mergeStateStatus, PR body, closing issue references, the CI status (from the live check rollup), both thread counts, draft_gate evidence, verdict comments and the refinement artifact.
      // Taken from the snapshot: the Copilot request and convergence fields, the loop interpretation and disposition, the post-convergence suppression flag, and the base ref. A body-only Copilot review after the pre-flight is not seen until the 10-minute bound or a head change.
      // Any live difference from the snapshot loads the whole context fresh.
      const snapshotHead = String(coordinationContext.currentHeadSha ?? "").toLowerCase();
      const prev = coordinationContext.prData ?? {};
      const live = await runGhJson(["pr", "view", String(options.pr), "--repo", options.repo, "--json", "headRefOid,isDraft,state,mergeable,mergeStateStatus,body,closingIssuesReferences,statusCheckRollup"], { env, ghCommand, runChild });
      const upper = (value) => String(value ?? "").toUpperCase();
      const issueNumbers = (refs) => (Array.isArray(refs) ? refs : []).map((ref) => Number(ref?.number)).sort((a, b) => a - b).join(",");
      let freshEvidence = null;
      if (String(live?.headRefOid ?? "").toLowerCase() === snapshotHead && Boolean(live?.isDraft) === Boolean(prev.isDraft)
        && upper(live?.state) === upper(prev.state) && upper(live?.mergeable) === upper(prev.mergeable) && upper(live?.mergeStateStatus) === upper(prev.mergeStateStatus) && (live?.body ?? "") === (prev.body ?? "")
        && issueNumbers(live?.closingIssuesReferences) === issueNumbers(prev.closingIssuesReferences)
        && deriveLoopCiStatusFromRollup(live?.statusCheckRollup).status === deriveLoopCiStatusFromRollup(prev.statusCheckRollup).status) {
        const counts = await fetchLiveThreadCounts(coordinationOptions, gh);
        if (counts.unresolvedThreadCount === coordinationContext.snapshot?.unresolvedThreadCount && counts.unresolvedGateThreadCount === coordinationContext.unresolvedGateThreadCount) {
          freshEvidence = await detectCheckpointEvidence(coordinationOptions, { ...gh, cwd: gh.repoRoot, unresolvedGateThreadCount: counts.unresolvedGateThreadCount, recordCarry: true });
        }
      }
      // A push between the reads, or a changed draft_gate verdict, invalidates the snapshot's Copilot round reset, reviewSummary and interpretation.
      if (!freshEvidence || String(freshEvidence.currentHeadSha ?? "").toLowerCase() !== snapshotHead
        || JSON.stringify(freshEvidence.draftGate ?? null) !== JSON.stringify(coordinationContext.gateEvidence?.draftGate ?? null)) {
        coordinationContext = await loadPrGateCoordinationContext(coordinationOptions, gh);
      } else {
        const refinementArtifact = await loadRefinementArtifact(
          { repo: options.repo, prData: prev, prDraft: Boolean(prev.isDraft), prClosed: upper(prev.state) === "CLOSED", prMerged: upper(prev.state) === "MERGED" },
          gh,
        );
        coordinationContext = { ...coordinationContext, gateEvidence: freshEvidence, refinementArtifact };
      }
    }
    evidence = coordinationContext.gateEvidence;
    // A converged post updates the comment at the reviewed head A while the PR head is the fixer commit.
    if (convergedInput) {
      // A clean base merge after the fixer commit leaves the PR patch unchanged, so the fixer commit still stands for the PR head.
      const baseName = coordinationContext.prData?.baseRefName;
      // Refresh origin/<base> first so the classifier reads the current base tip; the result is ignored here.
      const refreshBase = checkBaseFreshness ?? (runChild === defaultRunChild ? defaultCheckBaseFreshness : null);
      if (convergedInput.fixerCommit !== evidence.currentHeadSha && refreshBase && typeof baseName === "string" && baseName.trim()) {
        await refreshBase({ base: baseName.trim(), head: evidence.currentHeadSha, cwd: repoRoot, env, trusted: true }).catch(() => null);
      }
      if (convergedInput.fixerCommit !== evidence.currentHeadSha && !(typeof baseName === "string" && baseName.trim() && normalizeFullHeadSha(convergedInput.fixerCommit ?? "") !== null
        && await fixerEmitCarryAccepts({ originHead: convergedInput.fixerCommit, headSha: evidence.currentHeadSha, baseRef: `origin/${baseName.trim()}`, repoRoot }))) {
        throw new Error(`--converged-json fixerCommit ${JSON.stringify(convergedInput.fixerCommit)} is not the current PR head ${evidence.currentHeadSha}; refuse to record convergence for a stale or foreign head.`);
      }
      canonicalHeadSha = options.headSha;
    }
    draftGateConfig = resolveGateConfig(config, "draft");
    preApprovalCap = resolveGateConfig(config, "preApproval").maxReviewRounds;
    if (!convergedInput) {
      canonicalHeadSha = resolveRequestedHeadSha(options.headSha, evidence.currentHeadSha);
    }
    preApprovalGateConfig = resolveGateConfig(config, "preApproval");
    const maxCopilotRounds = options.lightweight === true
      ? resolveEffectiveCopilotRoundCap(config, { lightweight: true })
      : resolveRefinementConfig(config, "maxCopilotRounds");
    // Root cause 2: detect internal-only PRs so the Copilot convergence requirement
    // is suppressed. Docs-only / tooling-only PRs should go straight to pre_approval_gate
    // without requiring an external Copilot review cycle.
    let reviewMode = null;
    try {
      const internalResult = await detectInternalOnly({ repo: options.repo, pr: options.pr }, gh);
      if (internalResult?.ok && internalResult.internalOnly) {
        reviewMode = "internal_only";
      }
    } catch {
      // Non-fatal: internal-only detection failure is best-effort.
      // Proceed with the default (external Copilot review) mode.
    }
    // GATE-EXEC-OPERATOR-FOCUS: on a ready PR whose open threads are all gate threads of operator-closed fingerprints, the round may post; the clean post resolves them. A failed read leaves the flag false.
    let operatorClosedGateThreadsOnly = false;
    if (deferred.size > 0 && !coordinationContext.prData?.isDraft && [STATE.UNRESOLVED_FEEDBACK_PRESENT, STATE.ALREADY_FIXED_NEEDS_REPLY_RESOLVE, STATE.ROUND_CAP_REACHED].includes(coordinationContext.interpretation?.state)) {
      try {
        const login = await resolveAuthenticatedLogin(gh);
        const open = (await fetchThreadsWithFullBodies({ repo: options.repo, pr: options.pr }, gh)).threads.filter((t) => !t.isResolved);
        operatorClosedGateThreadsOnly = open.length > 0 && open.every((t) => t.author === login && isDeferredGateThread(t.body, deferred));
      } catch {
        operatorClosedGateThreadsOnly = false;
      }
    }
    coordination = evaluatePrGateCoordination(buildCoordinationEvaluatorInput({
      coordinationContext,
      maxCopilotRounds,
      draftGateConfig,
      preApprovalGateConfig,
      reviewMode,
      operatorClosedGateThreadsOnly,
    }));
    if (!options.gate) {
      if (coordination.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RUN_DRAFT_GATE)) {
        options.gate = "draft_gate";
      } else if (coordination.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RUN_PRE_APPROVAL_GATE)) {
        options.gate = "pre_approval_gate";
      } else if (coordination.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RECONCILE_DRAFT_GATE)) {
        options.gate = "draft_gate";
      } else {
        throw new Error(`Cannot auto-resolve gate for ${options.repo}#${options.pr}: no gate action is currently allowed (${renderCliText(coordination.reason, { env })})`);
      }
    }
    if (options.operatorFocusFile !== undefined && options.gate !== "draft_gate" && options.gate !== "pre_approval_gate") throw new Error("--operator-focus-file applies only to a draft_gate or pre_approval_gate post");
    const requestedGateAction = resolveGateAction(options.gate);
    const prIsDraft = Boolean(coordinationContext.prData?.isDraft);
    if (options.gate === "draft_gate" && coordination.draftGateAlreadySatisfied) {
      // The draft gate is a one-time boundary: a non-draft PR with clean draft_gate
      // evidence (on any head) has already passed it, and the pre-merge gate check
      // accepts that evidence. Re-posting is therefore a no-op, not an error —
      // return idempotent success so scripted/automated callers are not dead-ended
      // by a hard throw.
      const satisfied = coordinationContext.gateEvidence?.draftGate ?? {};
      // executionMode lives on the gate MARKER summary, not the COMMENT (strict)
      // summary: the strict `draftGate` summary is parsed from the visible comment
      // body via normalizeGateSummary, which carries no executionMode field, so it
      // would always collapse to inline_single_agent — misleading when the satisfied
      // gate actually ran fanout_fanin. Prefer the marker's executionMode; if the
      // marker is unavailable, OMIT the field rather than report a misleading default.
      const satisfiedExecutionMode =
        coordinationContext.gateEvidence?.draftGateMarker?.executionMode
        ?? satisfied.executionMode
        ?? null;
      return {
        ok: true,
        action: "noop",
        reason: "draft_gate already satisfied (clean evidence exists; draft→ready boundary recorded)",
        repo: options.repo,
        pr: options.pr,
        gate: "draft_gate",
        // Report the head the existing clean evidence was recorded on (which may be a
        // stale head — the draft gate is a one-time boundary accepted on any head),
        // not the request's canonical head, so the field is not misleading.
        headSha: satisfied.headSha ?? canonicalHeadSha,
        currentHeadSha: evidence.currentHeadSha,
        draftGateAlreadySatisfied: true,
        // Mirror the field shape of the other success paths for consistent consumers.
        blockCleanOnFindingSeverities: draftGateConfig.blockCleanOnFindingSeverities,
        ...(satisfiedExecutionMode != null ? { executionMode: satisfiedExecutionMode } : {}),
        ...(satisfied.commentId != null ? { commentId: satisfied.commentId } : {}),
        ...(satisfied.commentUrl ? { commentUrl: satisfied.commentUrl } : {}),
      };
    }
    const gateActionForbidden = coordination.forbiddenActions.includes(requestedGateAction);
    // Trigger the draft→post→ready transition (postDraftGateViaDraftTransition,
    // above) ONLY when coordination explicitly allows RECONCILE_DRAFT_GATE — the
    // state machine determined this ready PR genuinely needs draft-gate
    // evidence reconciled. RUN_DRAFT_GATE is forbidden on a ready PR in many
    // OTHER states too (merge conflicts, blocked); converting those to draft
    // would be wrong, so this must NOT key off `gateActionForbidden` alone.
    // Waiting-for-CI and unresolved-feedback states stay protected from the
    // transition only while clean draft_gate evidence exists. Without clean
    // evidence, the core allows RECONCILE_DRAFT_GATE in those states too, so
    // the self-heal converts the PR to draft. On a PR whose CI is not green,
    // that draft re-entry then refuses (draft_review / wait_for_ci under the
    // draft requireCi default), and the PR is restored to ready.
    if (
      options.gate === "draft_gate"
      && !prIsDraft
      && !options._draftTransitionInProgress
      && !coordination.draftGateAlreadySatisfied
      && coordination.allowedNextActions.includes(PR_CHECKPOINT_ACTION.RECONCILE_DRAFT_GATE)
    ) {
      if (options.findingsLedger) {
        // The ledger decides the execution mode, so the inline-reason refusal runs before the transition.
        const earlyLedger = await loadMatchingFindingsLedger(options, canonicalHeadSha);
        promoteLedgerFanout(options, earlyLedger);
        if ((options.executionMode ?? DEFAULT_EXECUTION_MODE) === "inline_single_agent" && options.inlineReason === undefined) {
          throw new Error(INLINE_REASON_REQUIRED_MESSAGE);
        }
      }
      return await postDraftGateViaDraftTransition(options, { env, ghCommand, repoRoot, runChild, checkBaseFreshness, coordinationSnapshotRoot });
    }
    // Fail closed on a lagged draft-state read: we are re-entering FROM
    // postDraftGateViaDraftTransition (which just converted the PR to draft) yet the
    // coordination context still reports the PR as non-draft. Recursing would loop
    // indefinitely (the original hang → exit 13, error swallowed). Surface a
    // clear, actionable error instead so the operator knows the draft conversion did
    // not take (or GitHub's read lags the mutation) and can retry.
    if (
      options.gate === "draft_gate"
      && !prIsDraft
      && options._draftTransitionInProgress
    ) {
      throw cliError(
        `draft_gate self-heal for ${options.repo}#${options.pr} failed: the PR was converted to draft ` +
        `to post the verdict, but GitHub still reports it as non-draft on re-entry (draft-state read lagged ` +
        `the conversion mutation, or the conversion did not take). Not recursing. Re-run the draft_gate post ` +
        `once the PR reflects the draft state, or reconcile with ` +
        `\`dev-loops pr reconcile-draft --repo ${options.repo} --pr ${options.pr}\`.`,
        { env },
      );
    }
    if (gateActionForbidden) {
      // Close-only repost (issue 3868): a clean pre_approval_gate repost over this head's clean marker, with that head's ledger, posts nothing and lets closeGateThreadsOfCleanPost close the open gate threads.
      const closeOnlyCandidate = options.gate === "pre_approval_gate" && options.verdict === "clean" && coordination.preApprovalGate?.currentHeadClean === true;
      let closeOnlyRefusal = "";
      if (closeOnlyCandidate) {
        try {
          const closeOnlyLedger = await loadMatchingFindingsLedger(options, canonicalHeadSha);
          // gate:full invalidates an inline marker, so a fan-out ledger over it is an unposted verdict, not a repost.
          const fullVerdictUnposted = evidence.fanoutEnforcement?.hasFullLabel === true
            && evidence.preApprovalGateMarker?.executionMode === "inline_single_agent"
            && closeOnlyLedger?.executionMode === "fanout_fanin";
          if (closeOnlyLedger && !fullVerdictUnposted) {
            return { ok: true, action: "noop", executionMode: closeOnlyLedger.executionMode, reason: "same-head clean pre_approval_gate repost: no review posted, the gate-thread close runs", repo: options.repo, pr: options.pr, gate: options.gate, headSha: canonicalHeadSha, currentHeadSha: evidence.currentHeadSha };
          }
          closeOnlyRefusal = fullVerdictUnposted
            ? "the full-review verdict is not posted yet; post it after the block named above clears"
            : "no --findings-ledger was given";
        } catch (ledgerError) {
          closeOnlyRefusal = ledgerError.message;
        }
      }
      const refusal = buildGateEntryRefusalError({ options, coordination, env });
      if (closeOnlyRefusal) refusal.message += ` (close-only repost refused: ${closeOnlyRefusal})`;
      throw refusal;
    }
    // Post-time fan-out evidence enforcement: refuse an under-qualified inline
    // verdict here, before it is posted, for every verdict value. No override
    // flag — requireFanoutEvidence: false is the only opt-out, and that is
    // already handled inside buildFanoutEnforcement.
    // A ledger-declared fan-out counts as fan-out for this check too, so promote it first.
    if (options.findingsLedger) {
      preloadedFindingsLedger = await loadMatchingFindingsLedger(options, canonicalHeadSha);
      promoteLedgerFanout(options, preloadedFindingsLedger);
      // The parser skipped this check because the ledger's mode was unknown; refuse before any later gate check or gh call.
      if ((options.executionMode ?? DEFAULT_EXECUTION_MODE) === "inline_single_agent" && options.inlineReason === undefined) {
        throw new Error(INLINE_REASON_REQUIRED_MESSAGE);
      }
    }
    // GATE-EXEC-ROUND-CAP: with the cap on, the judged ledger is the only draft_gate input. One choke point
    // refuses every other shape before any cap logic runs. The one exception is an inline clean without findings content (--findings-summary text only, as reconcile-draft-gate posts):
    // it holds no finding, so the cap has nothing to count or block.
    if (options.gate === "draft_gate" && draftGateConfig.maxReviewRounds > 0) {
      // GATE-EXEC-CAP-BRAKES: a round past the two scoped rounds never runs, whatever the post shape (the inline exception below included), unless the operator cleared it; a converged post is the one carve-out.
      const roundOptions = { repo: options.repo, pr: options.pr, gate: options.gate, headSha: canonicalHeadSha, tmpRoot: options.findingsLedger ? ledgerTmpRoot(options.findingsLedger) : undefined, operatorFocusFile: options.operatorFocusFile };
      const roundBase = coordinationContext?.prData?.baseRefName;
      const roundNo = options.convergedJson ? 0 : await countCapRounds(roundOptions, { repoRoot, prBase: roundBase });
      const reviewedBodySha = await readReviewedBodySha256(options, canonicalHeadSha, repoRoot).catch(() => null);
      if (await refusesPastScopedRound(roundOptions, { repoRoot, cap: draftGateConfig.maxReviewRounds, round: roundNo, bodySha256: reviewedBodySha, env })) {
        throw roundCapReachedError(roundNo, draftGateConfig.maxReviewRounds, await latestActFingerprints(roundOptions, { repoRoot }), readOperatorRoundGrant(roundOptions, { round: roundNo, env }), options.gate, convergedPostRunnable(evidence, canonicalHeadSha));
      }
      const inlineVerdictOnlyClean = !options.findingsJson && !options.findingsLedger && !options.findingsFile && options.verdict === "clean"
        && (options.executionMode ?? DEFAULT_EXECUTION_MODE) === "inline_single_agent";
      const refused = inlineVerdictOnlyClean ? null : options.findingsJson ? "--findings-json"
        : !options.findingsLedger ? "a post without --findings-ledger (a --findings-file post is refused)"
          : !preloadedFindingsLedger.overallVerdict ? "a --findings-ledger without overallVerdict" : null;
      if (refused) {
        throw new Error(`Cannot post draft_gate @ ${canonicalHeadSha} (GATE-EXEC-ROUND-CAP): gates.draft.maxReviewRounds is ${draftGateConfig.maxReviewRounds}, so the judged findings ledger (--findings-ledger carrying overallVerdict) is the only accepted input; refusing ${refused}. Write the ledger with write-gate-findings-log after the judge pass, or set gates.draft.maxReviewRounds to 0.`);
      }
    }
    // GATE-EXEC-CAP-BRAKES: the same past-ceiling refusal binds a pre_approval_gate post, with the preApproval cap and the same one-clear exit.
    if (options.gate === "pre_approval_gate" && preApprovalGateConfig.maxReviewRounds > 0) {
      const roundOptions = { repo: options.repo, pr: options.pr, gate: options.gate, headSha: canonicalHeadSha, tmpRoot: options.findingsLedger ? ledgerTmpRoot(options.findingsLedger) : undefined, operatorFocusFile: options.operatorFocusFile };
      const roundNo = options.convergedJson ? 0 : await countCapRounds(roundOptions, { repoRoot, prBase: coordinationContext?.prData?.baseRefName });
      const reviewedBodySha = await readReviewedBodySha256(options, canonicalHeadSha, repoRoot).catch(() => null);      if (await refusesPastScopedRound(roundOptions, { repoRoot, cap: preApprovalGateConfig.maxReviewRounds, round: roundNo, bodySha256: reviewedBodySha, env })) {
        throw roundCapReachedError(roundNo, preApprovalGateConfig.maxReviewRounds, await latestActFingerprints(roundOptions, { repoRoot }), readOperatorRoundGrant(roundOptions, { round: roundNo, env }), options.gate);
      }
    }
    postTimeFanoutEnforcement = await enforcePostTimeFanoutMode(
      {
        repo: options.repo,
        pr: options.pr,
        gate: options.gate,
        executionMode: options.executionMode ?? DEFAULT_EXECUTION_MODE,
        inlineReason: options.inlineReason,
        headSha: canonicalHeadSha,
        convergedFixerCommit: convergedInput?.fixerCommit ?? null,
        config,
        baseRefName: coordinationContext?.prData?.baseRefName,
      },
      { env, ghCommand, repoRoot, runChild, prViewMemo },
    );
  }
  // review carries no gate obligations, so no configured blocking severities
  // apply to it (a "clean" review claim is advisory, never merge-blocking).
  const activeGateConfig = isReviewGate
    ? { blockCleanOnFindingSeverities: [], inlineSeverityFloor: "medium" }
    : (options.gate === "draft_gate" ? draftGateConfig : preApprovalGateConfig);
  // Normalized at the CONSUME site, not only in the CLI parser: a direct
  // programmatic caller may pass legacy-keyed counts, and the guard below
  // must compare canonical keys on both sides.
  if (options.findingsSeverityCounts && typeof options.findingsSeverityCounts === "object") {
    options.findingsSeverityCounts = normalizeSeverityCounts(options.findingsSeverityCounts);
  }
  // Verdict consistency enforcement: when --findings-ledger carries the
  // consolidator's computed `overallVerdict` (threaded from
  // consolidate-fanin.mjs's --ledger-out via write-gate-findings-log.mjs), the
  // posted --verdict MUST agree with it — hand-picking a different value is the
  // defect this guards against. Loaded here (before the clean-verdict guard)
  // so the resolved verdict drives every downstream guard; reused by the
  // withheld-tier coverage check and resolveFindingSurface so the file is
  // read once.
  let unjudgedLedgerFindings = [];
  // ADR 3905: on the review gate the gate's own tooling findings (angle gate-evidence) go to the operator only, so they reach no review surface, digest or act count.
  let operatorOnly = [];
  if (options.findingsLedger) {
    preloadedFindingsLedger ??= await loadMatchingFindingsLedger(options, canonicalHeadSha);
    assertJudgeSpecSourceMatchesLedger(options, preloadedFindingsLedger.findings ?? []);
    if (isReviewGate) {
      operatorOnly = (preloadedFindingsLedger.findings ?? []).filter((f) => f?.angle === "gate-evidence");
      if (operatorOnly.length > 0) {
        const kept = preloadedFindingsLedger.findings.filter((f) => !operatorOnly.includes(f));
        // A round whose only findings were tooling findings has nothing left to fix, so its verdict is clean, not findings_present over an empty list.
        preloadedFindingsLedger = { ...preloadedFindingsLedger, findings: kept, ...(kept.length === 0 && preloadedFindingsLedger.overallVerdict === "findings_present" ? { overallVerdict: "clean" } : {}) };
      }
    }
    // A fan-out draft or pre-approval round ran a judge, so the act list must come from judge-enriched data:
    // a ledger finding without a disposition is pre-judge, and only an enriched --findings-json can stand in.
    // The angle checks, tick and recorded marker all key on options.executionMode, so a ledger-declared
    // fan-out is promoted onto it rather than enforced only for this local check.
    promoteLedgerFanout(options, preloadedFindingsLedger);
    // The review gate skips the non-review block above, so repeat the inline-reason refusal here for every gate.
    if ((options.executionMode ?? DEFAULT_EXECUTION_MODE) === "inline_single_agent" && options.inlineReason === undefined) {
      throw new Error(INLINE_REASON_REQUIRED_MESSAGE);
    }
    // A ledger-only post has no --findings-summary: derive a counts digest from the ledger.
    if (!options.findingsSummary) {
      const n = (preloadedFindingsLedger.findings ?? []).length;
      options.findingsSummary = `${n} ${n === 1 ? "finding" : "findings"} from the findings ledger.`;
    }
    // A clean ledger without --findings-severity-counts: its unjudged findings and open act items give them (an empty list still needs counts for the clean floor).
    // Other verdicts keep the verdict-based blocking-severity fallback.
    if (!options.findingsSeverityCounts && preloadedFindingsLedger.overallVerdict === "clean") {
      options.findingsSeverityCounts = unresolvedSeverityCounts(preloadedFindingsLedger.findings ?? []);
    }
    const fanout = (options.executionMode ?? DEFAULT_EXECUTION_MODE) === "fanout_fanin";
    if (options.gate !== "review" && fanout) {
      unjudgedLedgerFindings = (preloadedFindingsLedger.findings ?? []).filter((f) => !f?.judgeDisposition);
    }
    if (unjudgedLedgerFindings.length > 0 && !options.findingsJson) {
      throw new Error(unjudgedLedgerMessage(options, canonicalHeadSha, unjudgedLedgerFindings.length));
    }
  }
  // Open act items from an enriched --findings-json posted alongside a ledger.
  let enrichedActItems = [];
  // The --findings-json findings that are not open act items; an unjudged one keeps the round from counting as fully judged.
  let jsonUnactedFindings = [];
  // Fan-out angle-coverage enforcement for a ledger-only round (no
  // --findings-json): runs BEFORE the tick below, so a ledger this post refuses
  // never leaves ticked boxes behind. The --findings-json coverage refusal runs
  // later; the tick below checks that coverage without throwing first.
  if ((options.executionMode ?? DEFAULT_EXECUTION_MODE) === "fanout_fanin" && !options.findingsJson) {
    const gateKey = GATE_CONFIG_KEY[options.gate];
    const { mandatoryAngles, pool } = resolveGateAngleContract(config, gateKey);
    // Prove coverage from the round's disposition ledger —
    // write-gate-findings-log.mjs's `provenance.perAngle`, written before
    // this comment and unbudgeted (skills/docs/gate-review-sub-loop-contract.md).
    // Reuses checkFanoutAngleCoverage, the SAME coverage function the
    // structured branch below and detect-checkpoint-evidence.mjs's
    // read-time re-validation both use, so write-time and read-time
    // enforcement can never silently define "covered" differently. The
    // neither-artifact refusal below stays keyed on mandatory angles only —
    // a pool with no mandatory angle carries no proof obligation for a
    // caller supplying neither artifact.
    if (mandatoryAngles.length > 0 || (Array.isArray(pool) && pool.length > 0)) {
      if (!options.findingsLedger) {
        if (mandatoryAngles.length > 0) {
          throw new Error(
            `Cannot post a fanout_fanin verdict for ${options.gate} without --findings-json: mandatory angle coverage (${mandatoryAngles.join(", ")}, derived from gates.${gateKey}.angles entries with mandatory: true) requires coverage proof via --findings-json or --findings-ledger.`,
          );
        }
      } else {
        const consistencyErr = provenanceConsistencyError(preloadedFindingsLedger?.provenance ?? null);
        if (consistencyErr && mandatoryAngles.length > 0) {
          throw new Error(
            `Cannot post a fanout_fanin verdict for ${options.gate} without --findings-json: mandatory angle coverage (${mandatoryAngles.join(", ")}) must be proven from --findings-ledger's recorded provenance instead, and it is invalid (${consistencyErr}). Rerun the consolidate-fanin command of the round with --emit-plan and --ledger-out, then its gate write-findings-log command, or supply --findings-json. If the emit plan is gone, run the gate round again.`,
          );
        }
        // A gate with no mandatory angle carries no coverage-proof
        // obligation: a ledger without valid provenance proves nothing but
        // blocks nothing either (vacuously covered). Only a ledger that DOES
        // record valid provenance gets the angle-less and foreign-angle
        // passes below.
        if (!consistencyErr) {
          // Same angle-less guard as the --findings-json branch: a
          // provenance.perAngle entry missing a non-empty .angle would otherwise
          // be silently dropped by checkFanoutAngleCoverage's own filtering — it
          // can then only ever fail to satisfy an angle, never satisfy one, but
          // this fails closed with the real problem instead of a confusing
          // missing-angle error.
          const angleless = (preloadedFindingsLedger.provenance.perAngle ?? []).filter(
            (e) => !e || typeof e !== "object" || typeof e.angle !== "string" || e.angle.trim().length === 0,
          ).length;
          if (angleless > 0) {
            throw new Error(
              `--findings-ledger's provenance for ${options.gate}: ${angleless} entr${angleless === 1 ? "y" : "ies"} lack a non-empty .angle — every provenance.perAngle entry must attribute its review to an angle.`,
            );
          }
          const { missingMandatory, foreignAngles } = checkFanoutAngleCoverage(preloadedFindingsLedger.provenance.perAngle, { mandatoryAngles, pool });
          if (missingMandatory.length > 0) {
            throw new Error(
              `Cannot post a fanout_fanin verdict for ${options.gate} without --findings-json: --findings-ledger's provenance is missing mandatory angle(s): ${missingMandatory.join(", ")} (derived from gates.${gateKey}.angles entries with mandatory: true; the ledger's provenance must record a per-angle entry for each; run the gate round again with each missing angle in it).`,
            );
          }
          enforceForeignAngles(foreignAngles, { sourceLabel: "--findings-ledger's provenance", gate: options.gate, gateKey, config, silent: options.silent });
        }
      }
    }
  }
  // Structured per-angle findings (consolidated fan-in shape) take precedence
  // over the free-text summary: when present, the verdict comment renders a
  // multi-line per-angle breakdown and the `**Findings summary:**` line carries a
  // single-line digest (so the marker/parse contract still round-trips).
  // Parsed and validated BEFORE the tick below, so an input this post refuses
  // never leaves ticked boxes behind.
  let structuredFindings = null;
  // A no-ledger rerun cannot tell whether the posted comment carries the evidence-only label (the digest and counts stay equal), so it re-posts instead of noop.
  let evidenceOnlyActNoLedger = false;
  let rawFindingsInput = null;
  if (options.findingsJson) {
    let raw;
    try {
      raw = await readFile(options.findingsJson, "utf8");
    } catch (err) {
      throw new Error(`Cannot read --findings-json "${options.findingsJson}": ${err instanceof Error ? err.message : String(err)}`);
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(`--findings-json "${options.findingsJson}" is not valid JSON`);
    }
    // Accept either a bare array of per-angle entries or an object wrapping it
    // under `angles` / `findings` (defensive against caller shape drift).
    let candidate = Array.isArray(parsed)
      ? parsed
      : (Array.isArray(parsed?.angles) ? parsed.angles : (Array.isArray(parsed?.findings) ? parsed.findings : null));
    // ADR 3905: the review gate leaves the gate's own tooling findings (angle gate-evidence) out of the posted digest, list and act count; the operator gets them.
    let toolingDropped = false;
    const droppedTooling = [];
    if (isReviewGate && Array.isArray(candidate)) {
      const isTooling = (e) => e?.angle === "gate-evidence";
      for (const e of candidate.filter(isTooling)) {
        for (const f of looksLikePerAngleEntry(e) ? e.findings.map((x) => ({ angle: e.angle, ...x })) : [e]) {
          droppedTooling.push(f);
          if (!operatorOnly.some((o) => fingerprintFinding(o) === fingerprintFinding(f))) operatorOnly.push(f);
        }
        toolingDropped = true;
      }
      candidate = candidate.filter((e) => !isTooling(e));
      // The supplied severity totals counted the dropped findings too; take them out so the digest matches what stays.
      if (options.findingsSeverityCounts) {
        const counts = { ...options.findingsSeverityCounts };
        for (const f of droppedTooling) {
          const sev = normalizeSeverity(f?.severity);
          if (counts[sev] > 0) counts[sev] -= 1;
        }
        options.findingsSeverityCounts = counts;
      }
    }
    rawFindingsInput = candidate;
    try {
      structuredFindings = normalizeStructuredFindings(candidate);
    } catch (err) {
      throw new Error(`--findings-json "${options.findingsJson}": ${err instanceof Error ? err.message : String(err)}`);
    }
    // Only tooling findings were given: nothing is left to render, so the free-text summary stands.
    if (!structuredFindings && toolingDropped && candidate.length === 0) {
      // A supplied summary or --findings-file may carry the dropped tooling text, so neither survives.
      options.findingsSummary = "0 findings.";
      options.findingsFile = undefined;
      // Same rule as the ledger path: a findings_present round with nothing left after the gate-evidence filter posts as clean, from a ledger or from --findings-json.
      if (!options.findingsLedger && options.verdict === "findings_present") options.verdict = "clean";
    }
    else if (structuredFindings && toolingDropped && !options.findingsLedger && options.verdict === "findings_present"
      && structuredFindings.every((a) => a.findings.length === 0 && !(Array.isArray(a.unparseable) && a.unparseable.length > 0))) {
      // Only clean angle sections remain (the roster stays): nothing is left to read, so a no-ledger findings_present posts as clean. A blocked verdict is untouched.
      options.verdict = "clean";
    }
    else if (!structuredFindings) {
      throw new Error(`--findings-json "${options.findingsJson}" did not contain any renderable findings (expected a non-empty per-angle array of { angle, findings } entries, or a flat per-finding array of { severity, summary, angle? } entries)`);
    }
    // ADR 0089: the structured findings carry the judge act list, with or without a ledger; over a ledger they also cover its unjudged findings.
    // Read the RAW entries: normalization turns an unparseable finding into a bare marker and drops its judgeDisposition.
    const flatFindings = candidate.flatMap((e) => (looksLikePerAngleEntry(e) ? e.findings : [e])).map((f) => ({
      severity: f?.severity,
      summary: (typeof f?.summary === "string" && f.summary.trim()) || "(unparseable)",
      judgeDisposition: typeof f?.judgeDisposition === "string" ? f.judgeDisposition.trim() : f?.judgeDisposition,
      ...(typeof f?.judgeRationale === "string" && f.judgeRationale.trim() ? { judgeRationale: f.judgeRationale } : {}),
      ...(f?.remedyKind ? { remedyKind: f.remedyKind } : {}),
      // Criterion references survive so the tick exclusion (namedCriteria) sees a reference supplied only in --findings-json.
      ...(typeof f?.defectKey === "string" ? { defectKey: f.defectKey } : {}),
      ...(typeof f?.judgeCriterion === "string" ? { judgeCriterion: f.judgeCriterion } : {}),
      ...(Array.isArray(f?.checkedCriteria) ? { checkedCriteria: f.checkedCriteria } : {}),
      // Cluster and location survive the projection so the next-action count and fingerprints match the ledger's.
      ...(Number.isInteger(f?.clusterId) ? { clusterId: f.clusterId } : {}),
      ...(resolveFindingFile(f) ? { files: [resolveFindingFile(f)] } : {}),
      ...(Number.isInteger(f?.followUpIssueNumber) && f.followUpIssueNumber > 0 ? { followUpIssueNumber: f.followUpIssueNumber } : {}),
    }));
    evidenceOnlyActNoLedger = !options.findingsLedger && flatFindings.some((f) => f.judgeDisposition === "act" && f.remedyKind === "evidence_only");
    const badDisposition = flatFindings.find((f) => f.judgeDisposition != null && !JUDGE_DISPOSITIONS.includes(f.judgeDisposition));
    if (badDisposition) throw new Error(`--findings-json "${options.findingsJson}" finding "[${badDisposition.severity}] ${badDisposition.summary}" carries judgeDisposition ${JSON.stringify(badDisposition.judgeDisposition)} outside ${JUDGE_DISPOSITIONS.join("/")} (fail closed; ADR 0089)`);
    // An unjudged ledger finding stays unknown unless a judged --findings-json finding covers it (same fingerprint: first file plus normalized summary).
    const judgedFingerprints = new Set(flatFindings.filter((f) => f.judgeDisposition).map((f) => fingerprintFinding(f)));
    const uncovered = unjudgedLedgerFindings.filter((f) => !judgedFingerprints.has(fingerprintFinding(f)));
    if (uncovered.length > 0) throw new Error(unjudgedLedgerMessage(options, canonicalHeadSha, uncovered.length));
    // Copy the judged disposition onto each unjudged ledger finding (same fingerprint), so body visibility reads it; an existing ledger disposition stays.
    for (const lf of preloadedFindingsLedger?.findings ?? []) {
      if (lf?.judgeDisposition) continue;
      // Prefer an act match so an ambiguous summary fails open to visible.
      const lfFingerprint = fingerprintFinding(lf);
      const same = (f) => f.judgeDisposition && fingerprintFinding(f) === lfFingerprint;
      const judged = flatFindings.find((f) => f.judgeDisposition === "act" && same(f)) ?? flatFindings.find(same);
      if (judged) {
        lf.judgeDisposition = judged.judgeDisposition;
        // The reject close quotes the judge rationale (ADR 0055), so it travels with the disposition.
        if (!lf.judgeRationale && judged.judgeRationale) lf.judgeRationale = judged.judgeRationale;
        if (lf.followUpIssueNumber == null && judged.followUpIssueNumber) lf.followUpIssueNumber = judged.followUpIssueNumber;
        // Label only when every same-fingerprint act match has the same remedyKind (evidence_only or pr_body), so array order cannot hide a file-change sibling.
        const sameMatches = flatFindings.filter((f) => f.judgeDisposition === judged.judgeDisposition && same(f));
        if (judged.remedyKind && sameMatches.every((f) => f.remedyKind === judged.remedyKind) && !lf.remedyKind) lf.remedyKind = judged.remedyKind;
      }
    }
    // Re-check after the merge: the early check saw only the ledger's own dispositions, not the ones just copied onto it.
    if (preloadedFindingsLedger) assertJudgeSpecSourceMatchesLedger(options, preloadedFindingsLedger.findings ?? []);
    // The thread close after a clean post reads these merged findings, not the unjudged ledger file.
    if (preloadedFindingsLedger) options.enrichedLedgerFindings = preloadedFindingsLedger.findings;
    const actItems = listOpenActItems(flatFindings);
    enrichedActItems = actItems;
    // An unjudged JSON finding that duplicates a judged ledger finding (same fingerprint: first file plus normalized summary) is dropped, so fan-in's unjudged --out cannot un-judge the round.
    const judgedLedgerFingerprints = new Set((preloadedFindingsLedger?.findings ?? []).filter((lf) => lf?.judgeDisposition).map((lf) => fingerprintFinding(lf)));
    const isJudgedLedgerDuplicate = (f) => !f.judgeDisposition && judgedLedgerFingerprints.has(fingerprintFinding(f));
    jsonUnactedFindings = flatFindings.filter((f) => !isOpenActItem(f) && !isJudgedLedgerDuplicate(f));
    if (options.verdict === "clean" && (await guardedActItems(actItems)).length > 0) {
      throw new Error(`--verdict "clean" for ${options.gate} @ ${canonicalHeadSha} contradicts ${actItems.length} open judge act item(s) in --findings-json "${options.findingsJson}" (GATE-COMMENT-VERDICT-VALUES, skills/docs/gate-review-comment-contract.md; ADR 0089): ${actItems.map((f) => `[${f.severity}] ${f.summary}`).join("; ")}. Post "findings_present" or fix the act items first.`);
    }
  }
  // Dry-run the reviewer-verified AC/DoD ticks before composing (writes are queued and applied after the last refusal), then read the
  // reloaded artifact everywhere below (blocker collection and the clean guards).
  // Only a ledger whose provenance records a fresh acceptance-criteria or
  // pr-checklist review is trusted to tick. In fanout_fanin mode the ledger
  // must also pass the angle-coverage checks, and so must --findings-json when
  // present: its throwing coverage check runs later, so an input it refuses
  // must tick nothing.
  const pendingTickWrites = [];
  // ADR 0183: judged-ness is computed once over the whole round (ledger, enriched act items, judged non-act JSON findings).
  const roundFindings = [...(preloadedFindingsLedger?.findings ?? []), ...enrichedActItems, ...jsonUnactedFindings];
  const tickCoverageOk = (options.executionMode ?? DEFAULT_EXECUTION_MODE) !== "fanout_fanin"
    || (ledgerPassesAngleCoverage(preloadedFindingsLedger, config, options.gate)
      && (!structuredFindings || (anglesPassCoverage(rawFindingsInput, config, options.gate) && anglesPassCoverage(structuredFindings, config, options.gate))));
  if (options.gate === "pre_approval_gate" && preloadedFindingsLedger?.verifiedItems?.length > 0 && ledgerVerifiesChecklist(preloadedFindingsLedger, options.executionMode ?? DEFAULT_EXECUTION_MODE) && tickCoverageOk) {
    // Dry run: the composition and clean guards read the would-be ticked artifact; the edits run after the last refusal (pendingTickWrites).
    // An open act item names a row by its label text or by a spec id (`ac:<n>` / `dod:<n>`); see tickReviewerVerifiedItems.
    // An evidence_only act item also holds its row: its remedy is evidence, but the judge still says the row is unproven.
    const declined = await declinedActFps(roundFindings);
    const namedCriteria = roundFindings
      // An act item the operator deferred or rejected, or the coordinator declined, holds back no verified row.
      .filter((f) => f?.judgeDisposition === "act" && !deferred.has(fingerprintFinding(f)) && !declined.has(fingerprintFinding(f)))
      .flatMap((f) => [f.defectKey, f.judgeCriterion, ...(Array.isArray(f.checkedCriteria) ? f.checkedCriteria : [])])
      .filter((c) => typeof c === "string").map((c) => c.trim()).filter(Boolean);
    coordinationContext.refinementArtifact = await tickReviewerVerifiedItems({
      repo: options.repo,
      pr: options.pr,
      verifiedItems: preloadedFindingsLedger.verifiedItems,
      coordinationContext,
      pendingWrites: pendingTickWrites,
      namedCriteria,
      pinnedSpecDigest: specAuthorityIdentity?.specDigest ?? preloadedFindingsLedger.specAuthority?.specDigest,
    }, gh);
  }
  // Set only when the posted checkpoint verdict differs from the ledger's review
  // verdict (a proven pre-approval blocker over a completed ledger), so the
  // render records both layers. The ledger object itself is never mutated.
  const judgedRound = isFullyJudged(roundFindings);
  let checkpointComposition = null;
  if (preloadedFindingsLedger && preloadedFindingsLedger.overallVerdict) {
    // ADR 0089: a non-empty judge act list keeps the review verdict from clean.
    // Judged non-act findings stay in the list so a judged round with an empty act list composes clean; the converged guard replaces only the act items.
    // ADR 0183: judged-ness is decided over the whole round, before the converged guard drops its act items.
    const guardedRoundActs = await guardedActItems(roundFindings);
    const ledgerVerdict = judgedRound && preloadedFindingsLedger.overallVerdict !== "blocked"
      ? (guardedRoundActs.length > 0 ? "findings_present" : "clean")
      : composeReviewVerdict(preloadedFindingsLedger.overallVerdict, [...roundFindings.filter((f) => !isOpenActItem(f)), ...guardedRoundActs]);
    // GATE-COMMENT-VERDICT-VALUES: the ledger carries the REVIEW verdict; for
    // pre_approval_gate it composes with the deterministic AC/DoD blockers.
    // GATE-EXEC-CAP-BRAKES: both gates share the cap. The two rounds after the cap round are scoped rounds whose act items go to the fixer, except a security high, which blocks (the choke point above refuses a draft_gate round past them).
    const cap = convergedInput ? 0 : options.gate === "pre_approval_gate" ? preApprovalCap : options.gate === "draft_gate" ? (draftGateConfig?.maxReviewRounds ?? 0) : 0;
    const capOptions = { repo: options.repo, pr: options.pr, gate: options.gate, headSha: canonicalHeadSha, tmpRoot: ledgerTmpRoot(options.findingsLedger) };
    const capBase = coordinationContext?.prData?.baseRefName;
    const capRound = cap > 0 ? await countCapRounds(capOptions, { repoRoot, prBase: capBase }) : 0;
    // An inline round runs no judge, so its unjudged minor finding is no missing disposition (GATE-EXEC-SOFT-CAP).
    const inlineMinor = new Set(preloadedFindingsLedger.executionMode !== "inline_single_agent" ? [] : (preloadedFindingsLedger.findings ?? []).filter((f) =>
      f.judgeDisposition === undefined && f.failOpen !== true && ["medium", "low", "nit", "question"].includes(normalizeSeverity(f.severity))));
    const gateBlockers = [
      ...collectPreApprovalGateBlockers(options.gate, coordinationContext?.refinementArtifact),
      ...(isPastRoundCap(capRound, cap) ? pastCapBlockers([...roundFindings.filter((f) => !isOpenActItem(f) && !inlineMinor.has(f)), ...guardedRoundActs], { round: capRound, cap }) : []),
    ];
    const composedVerdict = composeCheckpointVerdict({ reviewVerdict: ledgerVerdict, blockers: gateBlockers });
    if (options.verdict === undefined) {
      // Derive: the caller need not pass --verdict at all when the ledger
      // carries the consolidator's verdict (AC: "passing no --verdict
      // is valid and correct").
      options.verdict = composedVerdict;
    } else if (options.verdict !== composedVerdict) {
      // Refuse the contradiction, naming both layers and the head, citing the
      // rule whose meaning the consolidator's computation already implements.
      // No override flag (AC): a round whose verdict genuinely differs
      // from the computed one is a consolidator bug to fix, not an operator
      // decision to override. `blocked` over a completed ledger is accepted
      // only through a proven blocker, i.e. only when it IS the composed value.
      const compositionNote = composedVerdict !== ledgerVerdict
        ? ` Composed with ${gateBlockers.length} deterministic pre-approval blocker(s) (${formatGateBlockerCounts(gateBlockers)}), the checkpoint verdict is "${composedVerdict}".`
        : (options.verdict === "blocked"
          ? ` No deterministic pre-approval blocker is proven, so "blocked" cannot sit over this completed ledger; the composed checkpoint verdict is "${composedVerdict}".`
          : "");
      const actNote = ledgerVerdict !== preloadedFindingsLedger.overallVerdict
        ? ` The ledger's severity overallVerdict "${preloadedFindingsLedger.overallVerdict}" is composed with ${new Set(guardedRoundActs.map((f) => fingerprintFinding(f))).size} open judge act item(s) (ADR 0089).`
        : "";
      const refusal = cliError(
        `--verdict "${options.verdict}" for ${options.gate} @ ${canonicalHeadSha} contradicts the consolidated ledger's overallVerdict "${ledgerVerdict}" (from --findings-ledger "${options.findingsLedger}" for ${preloadedFindingsLedger.repo}#${preloadedFindingsLedger.pr} ${preloadedFindingsLedger.gate} @ ${preloadedFindingsLedger.headSha}).${actNote}${compositionNote} The verdict must match the fan-in consolidator's computed value composed with any deterministic gate blocker — GATE-COMMENT-VERDICT-VALUES (skills/docs/gate-review-comment-contract.md): "clean" = a fully judged round has an empty judge act list (a round with an unjudged finding also needs no blocking-severity finding); "findings_present" = a fully judged round has a non-empty judge act list, or a round with an unjudged finding has an issue at a blocking severity or a non-empty judge act list; "blocked" = the fan-in could not complete or a proven deterministic gate blocker (unchecked AC/DoD) prevents crossing. Re-run the gate fan-in (dev-loops gate consolidate-fanin) and let its overallVerdict flow through, or omit --verdict to post the composed verdict. A contradicting posted verdict is a contract breach this script refuses to record.`,
        { env },
      );
      // gate-coordination reads operator closures only from this flag.
      const focusFlag = options.operatorFocusFile === undefined ? "" : ` --operator-focus-file ${shellQuote(options.operatorFocusFile)}`;
      throw Object.assign(refusal, { recovery: `rerun the post without --verdict to post the composed verdict, or run \`loop gate-coordination --repo ${options.repo} --pr ${options.pr}${focusFlag}\` and follow its \`nextAction\`` });
    }
    // else: a matching explicit --verdict is accepted unchanged.
    if (composedVerdict !== ledgerVerdict) {
      // The size fields resolve later in this call, so `recomposeBlockedBy` runs the same composition again once they are set (AC8).
      const recomposeBlockedBy = () => composeBlockedBy({ verdict: composedVerdict, blockers: gateBlockers, hasActItems: guardedRoundActs.length > 0, sizeOutcome: options.sizeOutcome, ciStatus: coordinationContext?.snapshot?.ciStatus });
      checkpointComposition = { reviewVerdict: ledgerVerdict, blockers: gateBlockers, blockedBy: recomposeBlockedBy(), recomposeBlockedBy };
    }
  } else if (options.verdict === undefined) {
    // --findings-ledger absent OR present without overallVerdict (a legacy/
    // inline ledger): --verdict is still required. The parser allows omitting
    // it only when --findings-ledger is present, so reach this with a ledger
    // that carries no overallVerdict.
    throw new Error(
      `--verdict is required for ${options.gate} @ ${canonicalHeadSha}${options.findingsLedger ? `: --findings-ledger "${options.findingsLedger}" carries no overallVerdict to derive it from` : ""}. Pass --verdict, or supply a --findings-ledger written from a consolidate-fanin --ledger-out that carries overallVerdict.`,
    );
  } else if (options.verdict === "clean" && (await guardedActItems([...(preloadedFindingsLedger?.findings ?? []), ...enrichedActItems])).length > 0) {
    // ADR 0089: a ledger without overallVerdict still carries its judge act list.
    const actItems = listOpenActItems([...(preloadedFindingsLedger?.findings ?? []), ...enrichedActItems]);
    throw new Error(`--verdict "clean" for ${options.gate} @ ${canonicalHeadSha} contradicts ${actItems.length} open judge act item(s) in --findings-ledger "${options.findingsLedger}" (GATE-COMMENT-VERDICT-VALUES, skills/docs/gate-review-comment-contract.md; ADR 0089): ${actItems.map((f) => `[${f.severity}] ${f.summary}`).join("; ")}. Post "findings_present" or fix the act items first.`);
  }
  if (convergedInput && (convergedMarker === null || options.verdict !== "clean")) {
    throw new Error(`--converged-json for ${options.gate} @ ${canonicalHeadSha} needs a clean composed verdict over a validated body-only or low-only post (got verdict ${JSON.stringify(options.verdict)}); post a full round instead.`);
  }
  // SPEC-AUTHORITY-HUMAN-DECISION-LAST-RESORT: a later round may not raise the escalated finding again, so the record, not the ledger, keeps the post from clean.
  const roundSpecDigest = preloadedFindingsLedger?.specAuthority?.specDigest ?? specAuthorityIdentity?.specDigest;
  if (options.verdict === "clean" && options.gate !== "review") {
    // The record sits under the main checkout's tmp/ or beside an explicit ledger root.
    for (const tmpRoot of new Set([undefined, ledgerTmpRoot(options.findingsLedger)])) {
      await refuseOpenHumanDecision({ repo: options.repo, pr: options.pr, gate: options.gate, headSha: canonicalHeadSha, tmpRoot }, repoRoot, roundSpecDigest, "no clean verdict is posted");
    }
  }
  await refuseStaleBase();
  // A fully judged round takes its verdict from the judge's act list alone, so the severity floor never overrides it. A partly judged ledger keeps the floor.
  if (
    options.verdict === "clean"
    && !judgedRound
    && activeGateConfig.blockCleanOnFindingSeverities
    && activeGateConfig.blockCleanOnFindingSeverities.length > 0
  ) {
    if (!options.findingsSeverityCounts) {
      throw new Error(
        `Cannot set verdict "clean" for ${options.gate}: --findings-severity-counts is required to verify that no unresolved blocking severities remain (example: --findings-severity-counts '{"high":0,"medium":0,"low":0,"question":0,"nit":0}') (blocking: [${activeGateConfig.blockCleanOnFindingSeverities.join(", ")}]).`,
      );
    }
    const missingBlockingKeys = activeGateConfig.blockCleanOnFindingSeverities.filter(
      sev => !(sev in options.findingsSeverityCounts),
    );
    if (missingBlockingKeys.length > 0) {
      throw new Error(
        `Cannot set verdict "clean" for ${options.gate}: --findings-severity-counts must include explicit counts for all configured blocking severities. Missing: [${missingBlockingKeys.join(", ")}].`,
      );
    }
    const blocking = activeGateConfig.blockCleanOnFindingSeverities.filter(
      sev => (options.findingsSeverityCounts[sev] ?? 0) > 0,
    );
    if (blocking.length > 0) {
      throw new Error(
        `Cannot set verdict "clean" for ${options.gate}: unresolved findings remain at blocking severities [${blocking.join(", ")}]. Fix these findings and re-gate before declaring clean.`,
      );
    }
  }
  // ACCEPT-CRITERIA-VERIFY-AND-REFLECT: a `clean` pre_approval_gate
  // verdict must not be recorded while the spec-of-record still has unticked
  // Acceptance criteria. The spec-of-record's AC data is carried by
  // coordinationContext.refinementArtifact (loaded above) — for a tracker-backed
  // ready PR this fetches the linked issue body and surfaces `uncheckedAcItems`.
  // Only an actual unticked checkbox (`- [ ]`) counts; a ticked box and a plain
  // bullet (no checkbox) are excluded (see extractUncheckedChecklistItems). An
  // artifact that did not resolve AC data (no linked issue, or the fetch failed)
  // carries no uncheckedAcItems and does not block — the gate cannot verify what
  // it cannot read, and the absence of a spec-of-record is owned by the draft-gate
  // refinement check, not this precondition.
  if (
    options.verdict === "clean"
    && options.gate === "pre_approval_gate"
    && Array.isArray(coordinationContext.refinementArtifact?.uncheckedAcItems)
    && coordinationContext.refinementArtifact.uncheckedAcItems.length > 0
  ) {
    const acArtifact = coordinationContext.refinementArtifact;
    const items = acArtifact.uncheckedAcItems;
    throw new Error(
      `Cannot set verdict "clean" for ${options.gate} @ ${canonicalHeadSha}: the spec-of-record (linked issue(s) ${(acArtifact.linkedIssues ?? []).map((n) => `#${n}`).join(", ") || "?"}) still has ${items.length} unticked Acceptance criteria item(s): ${items.slice(0, 3).map((t) => `\`${t}\``).join(", ")}${items.length > 3 ? ", …" : ""}. The gate ticks an item only when it appears in the verifiedItems of the acceptance-criteria and pr-checklist review angles. When the ledger carries trusted verifiedItems from a fan-out round or an admissible inline round, have those reviewers verify the satisfied items, or finish the remaining work, then rerun the gate. Otherwise (no ledger, or a ledger without a fresh acceptance-criteria or pr-checklist review), get fresh evidence at the current head through the gate path; agents never tick; see step 5 of skills/docs/acceptance-criteria-verification.md. ACCEPT-CRITERIA-VERIFY-AND-REFLECT (skills/docs/acceptance-criteria-verification.md): a clean pre_approval_gate must not rely on a spec-of-record with unticked acceptance criteria.`,
    );
  }
  // Deterministic pre-approval block: ANY unchecked `- [ ]` in the PR
  // body's own Acceptance criteria or Definition of done sections fails the
  // round closed. This enforces COMPLETENESS (nothing left unchecked), not
  // truthfulness — a dishonestly-ticked `[x]` still passes and stays the
  // reviewer/judge's responsibility. Sections absent from the body
  // contribute no items; requiring the sections to exist is a separate
  // draft-exit check.
  if (options.verdict === "clean" && options.gate === "pre_approval_gate") {
    const prBodyUncheckedAc = coordinationContext.refinementArtifact?.prBodyUncheckedAcItems;
    const prBodyUncheckedDod = coordinationContext.refinementArtifact?.prBodyUncheckedDodItems;
    const uncheckedAc = Array.isArray(prBodyUncheckedAc) ? prBodyUncheckedAc : [];
    const uncheckedDod = Array.isArray(prBodyUncheckedDod) ? prBodyUncheckedDod : [];
    if (uncheckedAc.length > 0 || uncheckedDod.length > 0) {
      const parts = [];
      if (uncheckedAc.length > 0) {
        parts.push(`${uncheckedAc.length} unchecked Acceptance criteria box(es): ${uncheckedAc.slice(0, 3).map((t) => `\`${t}\``).join(", ")}${uncheckedAc.length > 3 ? ", …" : ""}`);
      }
      if (uncheckedDod.length > 0) {
        parts.push(`${uncheckedDod.length} unchecked Definition-of-done box(es): ${uncheckedDod.slice(0, 3).map((t) => `\`${t}\``).join(", ")}${uncheckedDod.length > 3 ? ", …" : ""}`);
      }
      throw new Error(
        `Cannot set verdict "clean" for ${options.gate} @ ${canonicalHeadSha}: the PR body's own AC/DoD checklist still has ${parts.join("; ")}. Every acceptance criterion must be complete before approval — the deterministic pre-approval block (#1877) fails closed on any unchecked box. The gate ticks a box only when it appears in the verifiedItems of the acceptance-criteria and pr-checklist review angles. When the ledger carries trusted verifiedItems from a fan-out round or an admissible inline round, have those reviewers verify the satisfied items, or finish the remaining work, then rerun the gate. Otherwise (no ledger, or a ledger without a fresh acceptance-criteria or pr-checklist review), get fresh evidence at the current head through the gate path; agents never tick; see step 5 of skills/docs/acceptance-criteria-verification.md. A box no reviewer verified stays unchecked and therefore blocks. This check enforces completeness, not truthfulness: verifying each [x] is real remains the reviewer's responsibility (skills/docs/acceptance-criteria-verification.md).`,
      );
    }
  }
  // GATE-COMMENT-DRAFT-REQUIREMENTS / GATE-COMMENT-PREAPPROVAL-REQUIREMENTS:
  // derive at the OPTION seam — mutating options.nextAction — so
  // BOTH the render and the same-head idempotency compare see the derived
  // value (a render-only fix would let the compare read the raw caller
  // string against the rendered derived one).
  // The same act set as the verdict: the ledger's act items plus the --findings-json act items whose fingerprint (file plus summary) the ledger does not already carry.
  const ledgerActItems = listOpenActItems(preloadedFindingsLedger?.findings ?? []);
  const ledgerActFingerprints = new Set(ledgerActItems.map((f) => fingerprintFinding(f ?? {})));
  const nextActionItems = [...ledgerActItems, ...enrichedActItems.filter((f) => !ledgerActFingerprints.has(fingerprintFinding(f ?? {})))];
  const applyDerivedNextAction = () => {
    const derivedNextAction = deriveEffectiveNextAction(options.verdict, options.gate, nextActionItems, (preloadedFindingsLedger?.findings?.length ?? 0) > 0 && !judgedRound, checkpointComposition?.blockedBy);
    if (derivedNextAction !== null) {
      options.nextAction = derivedNextAction;
    } else if (options.gate === "pre_approval_gate" && options.verdict === "clean" && options.nextAction === undefined) {
      options.nextAction = "await final human approval";
    }
  };
  applyDerivedNextAction();
  // The clean-verdict guard above trusts --findings-severity-counts alone, so a
  // caller could hand-type an all-zero counts object even when --findings-json's
  // own per-angle findings carry a blocking severity. Cross-check directly
  // against the parsed findings: a marker-collapsed round can only UNDERcount,
  // so failing when EITHER source shows a blocking severity is equivalent to
  // failing on max(supplied, observed). Only skip a finding whose disposition
  // is in the closed RESOLVED_DISPOSITIONS set (write-gate-findings-log.mjs's
  // sanctioned vocabulary for a blocking finding already closed out without
  // changing severity) — every other value, including missing/unrecognized,
  // counts as still unresolved.
  if (
    structuredFindings
    && options.verdict === "clean"
    && !judgedRound
    && activeGateConfig.blockCleanOnFindingSeverities
    && activeGateConfig.blockCleanOnFindingSeverities.length > 0
  ) {
    // An unparseable finding carries no disposition to resolve against, so it
    // is judged on its severity alone — a blocking severity fails, any other
    // value (including none at all) is reported explicitly as unparseable in
    // the rendered comment rather than blocking the clean verdict. The
    // `unparseableBlocking` flag lets the refusal message name the real cause
    // (a finding the normalizer dropped used to pass this cross-check
    // silently; now it fails the verdict exactly as a parseable blocking
    // finding would).
    const { blockingObserved, unparseableBlocking } = scanBlockingFindings(
      structuredFindings,
      activeGateConfig.blockCleanOnFindingSeverities,
    );
    if (blockingObserved.length > 0) {
      throw new Error(
        `Cannot set verdict "clean" for ${options.gate}: --findings-json's own per-angle findings show unresolved findings at blocking severities [${blockingObserved.join(", ")}], regardless of --findings-severity-counts.${unparseableBlocking ? " At least one of these is an UNPARSEABLE finding (no usable summary) the normalizer would otherwise have dropped silently (#1526)." : ""} Fix these findings and re-gate before declaring clean.`,
      );
    }
  }
  // Populated early (above) whenever --findings-ledger is present, so the
  // consolidator's `overallVerdict` can resolve/refuse the posted --verdict
  // BEFORE the clean-verdict guard runs, and reused by the withheld-tier
  // coverage check and resolveFindingSurface so the same ledger file is never
  // read from disk twice for one round.
  // Fan-out angle-coverage enforcement (fail closed): a fanout_fanin verdict's
  // structured per-angle results must cover every configured mandatory angle,
  // and (default) must not name an angle outside the gate's configured pool.
  // The ledger-provenance branch ran above, before the tick.
  if ((options.executionMode ?? DEFAULT_EXECUTION_MODE) === "fanout_fanin") {
    const gateKey = GATE_CONFIG_KEY[options.gate];
    const { mandatoryAngles, pool } = resolveGateAngleContract(config, gateKey);
    if (structuredFindings) {
      // Angle-less entries would be bucketed under the synthetic `general` label
      // by normalization and then surface as a CONFUSING foreign-angle error.
      // Fail first with a dedicated message naming the real problem instead.
      const angleless = (rawFindingsInput ?? []).filter(
        (e) => !e || typeof e !== "object" || typeof e.angle !== "string" || e.angle.trim().length === 0,
      ).length;
      if (angleless > 0) {
        throw new Error(
          `--findings-json for ${options.gate}: ${angleless} entr${angleless === 1 ? "y" : "ies"} lack a non-empty .angle — a fanout_fanin verdict must attribute every per-angle entry/finding to its review angle (use the nested [{ angle, verdict, findings }] shape, or add .angle to each flat finding)`,
        );
      }
      const { missingMandatory, foreignAngles } = checkFanoutAngleCoverage(structuredFindings, {
        mandatoryAngles,
        pool,
      });
      if (missingMandatory.length > 0) {
        throw new Error(
          `--findings-json for ${options.gate} is missing mandatory angle(s): ${missingMandatory.join(", ")} (derived from gates.${gateKey}.angles entries with mandatory: true; add a per-angle entry for each before posting a fanout_fanin verdict)`,
        );
      }
      enforceForeignAngles(foreignAngles, { sourceLabel: "--findings-json", gate: options.gate, gateKey, config, silent: options.silent });
    }
  }
  // --findings-json takes precedence; when structured findings are present, do not
  // read --findings-file at all (avoids a spurious hard failure if a caller passes
  // both and the file is missing/invalid even though it would be ignored anyway).
  if (!structuredFindings && options.findingsFile) {
    // Only genuine read failures are wrapped as "Cannot read ..."; the empty and
    // over-limit checks are argument-validation failures (parseError, carrying
    // usage) and must propagate as such — not be masked as a file-read error.
    let fileContent;
    try {
      fileContent = await readFile(options.findingsFile, "utf8");
    } catch (err) {
      throw new Error(`Cannot read --findings-file "${options.findingsFile}": ${err instanceof Error ? err.message : String(err)}`);
    }
    const trimmedEnd = fileContent.replace(/\n+$/, "");
    if (trimmedEnd.length === 0) {
      throw parseError(`--findings-file "${options.findingsFile}" is empty or contains only whitespace`);
    }
    // The gate evidence note is NOT spliced into the file content here — it
    // renders as its own `**Gate evidence note:**` line (see
    // renderGateReviewCommentBody), driven by coordination.gateEvidenceNote
    // passed straight through below.
    options.findingsSummary = blockquoteContinuationLines(
      encodeMachineArtifactMarkerDelimiters(
        enforcePostedCommentLimit(trimmedEnd, MAX_GATE_COMMENT_TEXT_LENGTH, "--findings-file content"),
      ),
    );
  }
  // Size-budget fields: a pre_approval_gate verdict derives them in-process
  // through the SAME evaluatePrSizeBudget (scripts/loop/check-size-budget.mjs,
  // the one shared reader detect-checkpoint-evidence/write-gate-context/
  // resolve-gate-dispatch also call), so it never posts null size evidence
  // that would hard-block the merge gate downstream. draft_gate and review
  // verdicts never derive: the size merge gate only reads pre_approval evidence.
  if (options.gate === "pre_approval_gate") {
    // The derive cannot read the diff when the base is missing locally: the recovery is a fetch of the base branch, then a re-post.
    const baseName = coordinationContext?.prData?.baseRefName || "<baseRefName>";
    const sizeDeriveError = (message, { fetch = false } = {}) => {
      const recovery = fetch ? `run \`git fetch origin ${baseName}\` and post the verdict again` : "post the verdict again";
      return Object.assign(parseError(`${message} Recovery: ${recovery}.`), { recovery });
    };
    let baseRef = null;
    try {
      const prFacts = await readPrViewOnce({ repo: options.repo, pr: options.pr, fields: "baseRefOid,labels" }, prViewMemo, () => runGhJson(
        ["pr", "view", String(options.pr), "--repo", options.repo, "--json", "baseRefOid,labels"],
        { env, ghCommand, runChild },
      ));
      baseRef = typeof prFacts?.baseRefOid === "string" && prFacts.baseRefOid.trim().length > 0
        ? prFacts.baseRefOid.trim()
        : null;
    } catch (err) {
      throw sizeDeriveError(
        `Cannot derive the size budget for pre_approval_gate @ ${canonicalHeadSha}: the PR's base ref is unresolved ` +
        `(gh pr view --json baseRefOid failed: ${err instanceof Error ? err.message : String(err)}).`,
      );
    }
    if (!baseRef) {
      throw sizeDeriveError(
        `Cannot derive the size budget for pre_approval_gate @ ${canonicalHeadSha}: the PR's base ref is unresolved ` +
        `(gh pr view returned no baseRefOid).`,
      );
    }
    // The base branch, so a fetched fix of a broken base config applies; the recorded commit only without a name.
    const knownBase = coordinationContext?.prData?.baseRefName;
    const sizeBase = knownBase ? `origin/${knownBase}` : baseRef;
    let sizeBudget;
    try {
      sizeBudget = await evaluatePrSizeBudget({ base: sizeBase, head: canonicalHeadSha, repoRoot });
    } catch (err) {
      throw sizeDeriveError(
        `Cannot derive the size budget for pre_approval_gate @ ${canonicalHeadSha}: computing the diff against base ` +
        `${sizeBase} failed (${err instanceof Error ? err.message : String(err)}).`,
        { fetch: true },
      );
    }
    applySizeBudgetFields(options, sizeBudget, `auto-derived size budget (evaluatePrSizeBudget, base ${sizeBase})`);
  }
  if (checkpointComposition) {
    checkpointComposition.blockedBy = checkpointComposition.recomposeBlockedBy();
    applyDerivedNextAction();
  }
  // The findings-summary the comment is compared/round-tripped against. With a
  // structured render this is the single-line digest (what the marker parser
  // recovers from the `**Findings summary:**` line); otherwise the free-text path.
  // Note: this never includes the gate evidence note (that renders on its own
  // line and is not part of the parsed/compared findings-summary field), so a
  // gate-evidence-note-only change across same-head calls does not by itself
  // force a re-post — a known, narrow ceiling of the current parser contract,
  // which this fix does not extend.
  const effectiveFindingsSummary = structuredFindings
    ? buildStructuredFindingsDigest(structuredFindings, options.findingsSeverityCounts)
    : options.findingsSummary;
  // review consults no draft_gate/pre_approval_gate evidence (it must never
  // match, dedupe against, or overwrite either gate's posted verdict), so its
  // `existing` stays null here — the shared marker-summary path is scoped to
  // the other two gates. review dedups instead on its OWN submitted review, via
  // findOwnSubmittedReview below (a body-only correction updates in place, a
  // new-inline correction fails closed, --new-round forces a fresh round).
  const gateEvidence = isReviewGate ? { strict: null, marker: null } : selectGateEvidence(evidence, options.gate);
  const existing = isReviewGate ? null : summarizeExistingComment({ ...gateEvidence, headSha: canonicalHeadSha });
  if (convergedInput && !existing) {
    throw new Error(`--converged-json updates the existing draft_gate comment at ${canonicalHeadSha}, but none is the latest draft_gate comment on ${options.repo}#${options.pr}; post a full round instead.`);
  }
  // One convergence per round at A: a comment already clean or already converged is never converged again.
  if (convergedInput && (existing.verdict === "clean" || gateEvidence.strict?.converged || gateEvidence.marker?.converged || gateEvidence.marker?.convergedFromHeadSha)) {
    throw new Error(`--converged-json: the draft_gate comment at ${canonicalHeadSha} is already clean or converged; one convergence per round, post a full round instead.`);
  }
  const warning = isReviewGate ? null : detectStaleGateCommentWarning({ strict: gateEvidence.strict, headSha: canonicalHeadSha, gate: options.gate });
  // DURABLE-LEDGER FAIL-CLOSED REFUSAL: a requireFanoutEvidence fanout_fanin
  // verdict cannot be recorded until write-gate-findings-log.mjs's canonical
  // durable ledger (tmp/gate-findings/<slug>/pr-<n>/<gate>-<head>.json) for the
  // reviewed head is actually on disk. This upgrades the former advisory
  // findingsLedgerWarning into a hard refusal at the PRODUCE step — earlier than
  // the local pre-merge hook (detect-checkpoint-evidence's buildPreMergeGateCheck),
  // which fails closed on the SAME `ledgerExists` predicate reactively at merge
  // time. CI genuinely cannot verify this ledger (it is a gitignored,
  // worktree-local tmp/ file only the reviewing machine holds — see
  // skills/docs/merge-preconditions.md), so this post-time layer is what closes
  // the local write-skip that the CI gate-evidence check's
  // --skip-fanout-ledger-check cannot cover. The enforcement descriptor is
  // reused from enforcePostTimeFanoutMode (its per-gate ledgerExists/ledgerPath)
  // so the post-time and merge-time boundaries can never drift on the path or
  // the predicate. The consolidator's --ledger-out scratch path is NOT this
  // ledger; only write-gate-findings-log.mjs writes the canonical path. Placed
  // AFTER the mandatory-angle coverage checks above so their more specific
  // "coverage proof" message wins when both would fire.
  if (postTimeFanoutEnforcement?.required && (options.executionMode ?? DEFAULT_EXECUTION_MODE) === "fanout_fanin") {
    const postingGate = postTimeFanoutEnforcement.gates.find((gateResult) => gateResult.name === options.gate);
    if (postingGate && !postingGate.ledgerExists) {
      throw new Error(
        `Cannot post a fanout_fanin verdict for ${options.repo}#${options.pr} ${options.gate}: `
        + `requireFanoutEvidence is enabled but no durable findings-log ledger exists for the reviewed head (${postingGate.ledgerPath}). `
        + `Write it with write-gate-findings-log.mjs (from consolidate-fanin.mjs's --ledger-out) before posting the verdict.`,
      );
    }
    // GATE-EXEC-VALIDATION-RESOLUTION enforcement: the round must have run
    // run-gate-validation.mjs once for the reviewed head. Same opt-out and
    // placement as the ledger refusal above, so its message wins when both fire.
    await assertGateValidationArtifact({ repo: options.repo, pr: options.pr, gate: options.gate, headSha: canonicalHeadSha, repoRoot, contextTmpRoot: options.contextTmpRoot, env });
  }
  // FINDINGS-SOURCE FOOTGUN WARNING: a fanout_fanin round posted with
  // --findings-json but no --findings-ledger silently files ZERO inline
  // comments — the --findings-ledger (consolidate-fanin --ledger-out →
  // write-gate-findings-log) is the ONLY inline-comment source. Name the
  // missing source so the caller knows why no inline comments appeared.
  // Advisory only: it never blocks the post and is surfaced on every path.
  // Retained for the requireFanoutEvidence:false path (where the refusal above
  // never fires) and for the inline-source diagnostic it uniquely gives.
  const findingsLedgerWarning = ((options.executionMode ?? DEFAULT_EXECUTION_MODE) === "fanout_fanin" && options.findingsJson && !options.findingsLedger)
    ? "WARNING: --findings-json without --findings-ledger files zero inline comments — the --findings-ledger (consolidate-fanin --ledger-out → write-gate-findings-log) is the only inline-comment source. Pass --findings-ledger to file inline findings."
    : null;
  // PENDING-REVIEW RESOLUTION: GitHub allows only ONE pending review
  // per user per PR (PR-scoped, NOT head-scoped), so a --gate review --submit
  // re-run must RESOLVE the caller's own pending review rather than POST a
  // second one, which 422s regardless of the pending review's head. The
  // pending review is author-only so the same-head marker scan
  // (summarizeExistingComment, keyed on marker.visible) never sees it; detect
  // it directly off the raw reviews list. Resolved BEFORE resolveFindingSurface
  // so the submit/discard paths skip the round/inline-comment reads a create
  // would need.
  // The create path below previews the final body and only then clears a stale pending draft (ADR 3905), so no GitHub write precedes the confirm.
  let stalePending = null;
  let needsPreview = false;
  let previewBase = null;
  if (isReviewGate) {
    const ownPending = await findOwnPendingReview({ repo: options.repo, pr: options.pr, headSha: canonicalHeadSha }, gh);
    const baseResult = {
      ok: true,
      repo: options.repo,
      pr: options.pr,
      gate: options.gate,
      headSha: canonicalHeadSha,
      currentHeadSha: evidence?.currentHeadSha ?? canonicalHeadSha,
      surface: "review",
      submit: reviewSubmitMode,
      executionMode: options.executionMode ?? DEFAULT_EXECUTION_MODE,
      blockCleanOnFindingSeverities: activeGateConfig.blockCleanOnFindingSeverities,
      // ADR 2149: every same-head pending return carries the open earlier items, so the submit question names them.
      ...(openEarlierItemsOf(preloadedFindingsLedger).length > 0 ? { openEarlierItems: openEarlierItemsOf(preloadedFindingsLedger) } : {}),
      ...(operatorOnly.length > 0 ? { operatorOnly } : {}),
      ...(findingsLedgerWarning ? { findingsLedgerWarning } : {}),
    };
    if ((humanOpener !== undefined || options.requirePending) && !ownPending?.sameHead) {
      throw Object.assign(
        new Error(`${humanOpener !== undefined ? "--human-opener-file" : "--require-pending"} refused: no own same-head pending review draft exists. Recovery: post --submit pending first, then run the interactive submit choice.`),
        { recovery: "post --submit pending first, then run the interactive submit choice" },
      );
    }
    // The confirm token previews first (ADR 3905): every review call that carries it writes only after the previewed mode-bound hash comes back.
    previewBase = baseResult;
    needsPreview = options.interactiveConfirm === true;
    if (reviewSubmitMode === "discard") {
      // Discard deletes the caller's own pending review (any head); with none
      // present it is a no-op (nothing to delete) and must NOT fall through to
      // create one.
      if (ownPending) {
        const preview = needsPreview ? previewOrConfirm(options, reviewSubmitMode, ownPending.body, { ...baseResult, commentId: ownPending.id }) : null;
        if (preview) return preview;
        await discardPendingReview({ repo: options.repo, pr: options.pr, reviewId: ownPending.id }, gh);
      }
      return { ...baseResult, action: ownPending ? "discarded" : "noop", commentId: ownPending ? ownPending.id : null };
    }
    // A draft of an older round at this head hides this round's findings, so a plain pending submit replaces it through the stale path below.
    const roundLoggedAt = preloadedFindingsLedger?.loggedAt;
    const replacesOlderRound = reviewSubmitMode === "pending" && humanOpener === undefined && REVIEW_LEDGER_VALUE_RE.test(roundLoggedAt ?? "")
      && readReviewLedgerLine(ownPending?.body ?? "").ledger !== roundLoggedAt;
    if (ownPending && ownPending.sameHead && !replacesOlderRound) {
      // comment | request-changes | approve (and the pending opener) act on the existing same-head pending review.
      let wrappedBody;
      if (humanOpener !== undefined) {
        wrappedBody = wrapHumanReviewBody(humanOpener, ownPending.body, { approve: reviewSubmitMode === "approve" });
        try {
          guardCommentBodyNoIssuePrIds(wrappedBody, { ref: "human-style review body", allowedRefs: options.allowedRefs });
        } catch (error) {
          const recovery = /OPERATOR-OWNED-LINE/.test(error.message)
            ? "edit the opener file to remove the operator-owned line"
            : "edit the opener file to remove the issue or PR reference, or repeat the original --allowed-refs";
          throw Object.assign(new Error(`--human-opener-file refused: ${error.message} Recovery: ${recovery}.`), { recovery });
        }
        // The opener is clean, so a hit here sits in the kept human part of the draft.
        assertHumanReviewVocabulary(wrappedBody, { angleNames: reviewAngleNames(), source: "draft" });
      }
      if (reviewSubmitMode === "pending") {
        // Pending with an opener rewrites the author-only draft body in place; without one the draft stays as it is (noop).
        const pendingPreview = needsPreview ? previewOrConfirm(options, reviewSubmitMode, wrappedBody ?? ownPending.body, { ...baseResult, commentId: ownPending.id }) : null;
        if (pendingPreview) return { ...pendingPreview, previewComments: await readDraftComments(options, ownPending.id, gh) };
        if (wrappedBody === undefined) {
          return markPendingDraftResult({ ...baseResult, action: "noop", commentId: ownPending.id, ...(ownPending.commentUrl ? { commentUrl: ownPending.commentUrl } : {}) }, await readHumanAuthor());
        }
        const updated = await updateGateReview({ repo: options.repo, pr: options.pr, reviewId: ownPending.id, body: wrappedBody, allowedRefs: options.allowedRefs }, gh);
        return markPendingDraftResult({ ...baseResult, action: "updated", commentId: updated.reviewId ?? ownPending.id, ...((updated.reviewUrl ?? ownPending.commentUrl) ? { commentUrl: updated.reviewUrl ?? ownPending.commentUrl } : {}) }, await readHumanAuthor());
      }
      const preview = needsPreview ? previewOrConfirm(options, reviewSubmitMode, wrappedBody ?? ownPending.body, { ...baseResult, commentId: ownPending.id }) : null;
      if (preview) return { ...preview, previewComments: await readDraftComments(options, ownPending.id, gh) };
      const submitted = await submitPendingReview(
        { repo: options.repo, pr: options.pr, reviewId: ownPending.id, event: resolveReviewSubmitEvent(reviewSubmitMode), body: wrappedBody },
        gh,
      );
      return { ...baseResult, action: "submitted", commentId: submitted.reviewId, commentUrl: submitted.reviewUrl };
    }
    if (ownPending) {
      // STALE pending on a DIFFERENT head (or a commit_id-less draft), or an older
      // round's draft at this head: it is not this round's surface, and GitHub's one-pending-per-PR-per-user limit
      // means it would 422 the create below. It is deleted just before that
      // create, after the preview check, so a preview writes nothing.
      stalePending = ownPending;
    }
    // No own pending review (or a stale one just cleared): fall through to the
    // create path below (a fresh review is posted for the round).
  }
  // The round's finding surface (this same review): resolved BEFORE the body is
  // rendered, since the body carries the round number, the body-filed findings,
  // and the reduced per-angle digest that depends on them.
  const roundLedger = preloadedFindingsLedger !== undefined ? preloadedFindingsLedger : await loadMatchingFindingsLedger(options, canonicalHeadSha);
  // The round is read here and its untrusted-comments note posts after the vocabulary guard and the preview, so a refusal writes nothing.
  const roundRead = await postSkipNoteForRound({ options, headSha: canonicalHeadSha, hasLedger: Boolean(roundLedger), post: false }, gh);
  // Read before the finding surface: the body of an own submitted review must not suppress its own entries.
  const ownSubmitted = isReviewGate && !options.newRound
    ? await findOwnSubmittedReview(
      { repo: options.repo, pr: options.pr, headSha: canonicalHeadSha },
      gh,
    )
    : null;
  const findingSurface = await resolveFindingSurface(
    {
      options,
      roundRead,
      headSha: canonicalHeadSha,
      repoRoot,
      isUpdate: existing !== null,
      updatingReviewId: existing?.surface === "review" ? existing.commentId : ownSubmitted?.id ?? null,
      preloadedLedger: roundLedger,
      inlineSeverityFloor: activeGateConfig.inlineSeverityFloor,
      blockingSeverities: activeGateConfig.blockCleanOnFindingSeverities ?? [],
    },
    gh,
  );
  // A non-clean round with nothing to fix and no gate blocker must not say "fix". Something to fix is a visible finding
  // that is act, unjudged or high, among all ledger findings, also those an earlier round posted.
  if (findingSurface && options.nextAction === "stay draft and fix"
    && !roundLedger.findings.some((f) => (!f.judgeDisposition || f.judgeDisposition === "act" || normalizeSeverity(f.severity) === "high")
      && isVisibleFinding(f, { floor: activeGateConfig.inlineSeverityFloor, blockingSeverities: activeGateConfig.blockCleanOnFindingSeverities ?? [] }))
    // A judge act item (ledger, or --findings-json over an unjudged ledger) keeps the verdict non-clean.
    && listOpenActItems([...(preloadedFindingsLedger?.findings ?? []), ...enrichedActItems]).length === 0
    && !(checkpointComposition?.blockers?.length > 0)) {
    options.nextAction = "rerun gate";
  }
  // Human mode (ADR 3911): a pending review of a human author's PR reads like one a person wrote. The one author read serves the body, the inline layout and the result.
  // A same-head own submitted review keeps its mechanical body, so a pending re-run over it renders no human body (the next run would not find it again and would duplicate the review).
  const humanMode = isReviewGate && reviewSubmitMode === "pending" && !ownSubmitted && await readHumanAuthor();
  // ADR 4177: only a head with a second-model result carries the line. The stored result outlives a label removal, so the live label decides.
  let secondModel = options.gate === "draft_gate" ? findSecondModelResult({ repo: options.repo, pr: options.pr, headSha: canonicalHeadSha }, repoRoot) : null;
  if (secondModel) {
    try {
      const prFacts = await readPrViewOnce({ repo: options.repo, pr: options.pr, fields: "baseRefOid,labels" }, prViewMemo, () => runGhJson(
        ["pr", "view", String(options.pr), "--repo", options.repo, "--json", "baseRefOid,labels"],
        { env, ghCommand, runChild },
      ));
      if (Array.isArray(prFacts?.labels) && !prFacts.labels.some((label) => (label?.name ?? label) === SECOND_MODEL_LABEL)) secondModel = null;
    } catch {
      // Unreadable labels keep the line; the post never fails on this read.
    }
  }
  const { specChange, comparable: specComparable } = await resolveSpecChange(options, canonicalHeadSha, specAuthorityIdentity?.specDigest ?? preloadedFindingsLedger?.specAuthority?.specDigest, repoRoot);
  const mechanicalBody = renderGateReviewCommentBody({
    ...options,
    specChange,
    headSha: canonicalHeadSha,
    converged: convergedMarker,
    staleBaseNote,
    judgeSkippedNoFindings: Array.isArray(preloadedFindingsLedger?.findings) && preloadedFindingsLedger.findings.length === 0,
    foldRejected: Boolean(humanMode),
    secondModelLine: renderSecondModelLine(secondModel),
    priorItems: preloadedFindingsLedger?.priorItems ?? [],
    followUpFromHead: preloadedFindingsLedger?.followUpFromHead,
    ledgerLoggedAt: roundLedger?.loggedAt,
    roundStartedAt: options.gate === "draft_gate" && findingSurface ? await readRoundStartedAt(options, canonicalHeadSha, repoRoot) : undefined,
    findingsSummary: effectiveFindingsSummary,
    structuredFindings,
    gateEvidenceNote: coordination?.gateEvidenceNote ?? null,
    blockCleanOnFindingSeverities: activeGateConfig.blockCleanOnFindingSeverities,
    ...(checkpointComposition ? { reviewVerdict: checkpointComposition.reviewVerdict, gateBlockers: checkpointComposition.blockers, blockedBy: checkpointComposition.blockedBy } : {}),
    ...(findingSurface ? { round: findingSurface.round, nonLocatableFindings: findingSurface.nonLocatable, locatableFindings: findingSurface.locatable, foldedFindings: findingSurface.folded } : {}),
  });
  const inlineClusters = new Set((findingSurface?.locatable ?? []).map((f) => f.clusterId).filter(Number.isInteger));
  // The visible human part lists a deferred medium after the collapsed findings, its place before it became body-visible.
  const deferredMedium = (f) => f.judgeDisposition === "defer" && normalizeSeverity(f.severity) === "medium";
  const desiredBody = humanMode
    ? `${renderHumanReviewPart(findingSurface ? [...findingSurface.nonLocatable.filter((f) => !deferredMedium(f)), ...findingSurface.folded, ...findingSurface.nonLocatable.filter(deferredMedium)].filter((f) => !inlineClusters.has(f.clusterId)) : flattenAnglesForBodyList(structuredFindings ?? []).filter((f) => !f.unparseable), { repo: options.repo, headSha: canonicalHeadSha })}\n\n${REVIEW_DETAILS_OPEN}${mechanicalBody}${REVIEW_DETAILS_CLOSE}\n`
    : mechanicalBody;
  // ISSUE/PR-ID GUARD: the rendered gate verdict body must never emit a
  // raw issue/PR id (fail-closed unless explicitly allowlisted). Guarded here at
  // the single desiredBody choke point so BOTH the review surface (create/update
  // gate review) and the legacy issue-comment surface (updateComment below) are
  // covered, in addition to the low-level guards in the write helpers.
  guardCommentBodyNoIssuePrIds(desiredBody, { ref: "gate verdict comment body", allowedRefs: options.allowedRefs });
  // The inline comments render here so every human-mode vocabulary refusal precedes the preview and every write.
  const inlineFindings = findingSurface ? mergeSameDefectFindings(findingSurface.locatable) : [];
  // The judge's wording shows only on a comment that is the sole inline comment of its judged cluster: one judge text would otherwise repeat at every line.
  const membersOf = (finding) => [finding, ...(finding.mergedFindings ?? [])];
  const inlineClusterComments = new Map();
  for (const finding of inlineFindings) {
    for (const id of new Set(membersOf(finding).map((m) => m.clusterId))) inlineClusterComments.set(id, (inlineClusterComments.get(id) ?? 0) + 1);
  }
  const hasJudgeWording = (finding) => Boolean(humanMode) && Number.isInteger(finding.clusterId)
    && membersOf(finding).every((m) => m.clusterId === finding.clusterId && m.judgeDisposition)
    && inlineClusterComments.get(finding.clusterId) === 1
    && [finding.judgeDetail, finding.judgeFix].every((text) => typeof text === "string" && text.trim().length > 0);
  const renderInline = (finding) => renderInlineCommentBody(finding, {
    round: findingSurface.round,
    humanLead: Boolean(humanMode),
    judgeWording: hasJudgeWording(finding),
  });
  if (humanMode) {
    const angleNames = reviewAngleNames();
    assertHumanReviewVocabulary(desiredBody, { angleNames });
    for (const finding of inlineFindings) {
      const where = `${finding.files?.[0] ?? finding.file ?? "finding"}${Number.isInteger(finding.line) ? `:${finding.line}` : ""}`;
      // The rendered comment is the only text scanned, so a word in judge text the comment never shows refuses nothing.
      const fingerprints = [...new Set(membersOf(finding).map(fingerprintFinding))].join(", ");
      assertHumanReviewVocabulary(renderInline(finding), { angleNames, where: `${where}, fingerprint ${fingerprints}` });
    }
  }
  // The inline comments of a created review; the preview lists the same ones.
  const reviewComments = inlineFindings.map((finding) => ({
    path: resolveFindingFile(finding),
    line: finding.line,
    side: "RIGHT",
    body: renderInline(finding),
  }));
  // createGateReview refuses an inline finding comment that carries a raw issue/PR id; run that guard here so the refusal precedes the preview and the ticks.
  for (const { body } of reviewComments) {
    guardCommentBodyNoIssuePrIds(body, { ref: "gate review inline finding comment", allowedRefs: options.allowedRefs });
  }
  // ADR 3905: a --interactive-confirm call previews the final body before every write below: the submitted-review update, the ticks and the stale-pending delete.
  if (needsPreview) {
    const preview = previewOrConfirm(options, reviewSubmitMode, desiredBody, { ...previewBase, ...(operatorOnly.length > 0 ? { operatorOnly } : {}) });
    // A call over an own submitted review creates none, so it lists no comments.
    if (preview) return ownSubmitted ? preview : { ...preview, previewComments: reviewComments.map(({ side, ...comment }) => comment) };
  }
  // The untrusted-comments note posts after every refusal and preview above, so a refused or previewed round writes nothing.
  if (roundRead) await postSkipNoteFromRead({ options, headSha: canonicalHeadSha, read: roundRead }, gh);
  // SUBMITTED-REVIEW RESOLUTION (review gate): a same-head own SUBMITTED review
  // is this round's existing surface. Without this, a same-head rerun POSTs a
  // duplicate submitted review (findOwnPendingReview above only sees the
  // author-only PENDING draft, never a submitted one). --new-round is the
  // deliberate escape hatch that bypasses this dedup to force a fresh review.
  // The lookup is read-only and runs before the render (see humanMode); its refusal below
  // runs before the queued ticks, once findingSurface.locatable tells whether a correction
  // needs a new inline comment GitHub cannot add to an already-submitted review.
  // A still-unposted locatable finding would need an inline comment, and
  // GitHub exposes no endpoint to add one to an already-submitted review.
  // Fail closed rather than silently drop it to body text; --new-round
  // posts a fresh review that CAN carry the inline comment.
  if (ownSubmitted && findingSurface && findingSurface.locatable.length > 0) {
    throw new Error(
      `Cannot correct the already-submitted review ${ownSubmitted.id} on ${options.repo}#${options.pr}: `
      + `this round adds ${findingSurface.locatable.length} inline finding(s), and GitHub has no endpoint to add inline `
      + `comments to a submitted review. Re-run with --new-round to post a fresh review round that carries the new inline comment(s).`,
    );
  }
  // The last refusal has passed: apply the queued reviewer-verified ticks now, before the first review or comment write, so a refused post leaves no ticked box.
  // A failed write throws before any post. A failed post (HTTP error) after the write keeps the ticks; a rerun is idempotent and re-ticks only the rows still unticked.
  // Validate every live checklist against its dry-run first, so a concurrent row change refuses before any body write.
  for (const write of pendingTickWrites) await write(true);
  for (const write of pendingTickWrites) await write();
  // The stale pending draft is deleted after the confirmed preview (ADR 3905), so no preview call writes, and before the submitted-review update, whose early returns must not leave it behind.
  if (stalePending) await discardPendingReview({ repo: options.repo, pr: options.pr, reviewId: stalePending.id }, gh);
  // ADR 2149: the hand-back names every earlier item the round did not confirm as addressed, so the operator sees it in the submit question.
  const openEarlierItems = openEarlierItemsOf(preloadedFindingsLedger);
  const findingSurfaceFields = {
    ...(isReviewGate && openEarlierItems.length > 0 ? { openEarlierItems } : {}),
    ...(findingSurface
    ? {
        round: findingSurface.round,
        inlineComments: mergeSameDefectFindings(findingSurface.locatable).length,
        bodyFiled: findingSurface.nonLocatable.length,
        folded: findingSurface.folded.length,
        suppressed: findingSurface.suppressedCount,
      }
    : {}),
  };
  if (ownSubmitted) {
      const reviewBaseResult = {
        ok: true,
        repo: options.repo,
        pr: options.pr,
        gate: options.gate,
        headSha: canonicalHeadSha,
        currentHeadSha: evidence?.currentHeadSha ?? canonicalHeadSha,
        surface: "review",
        submit: reviewSubmitMode,
        blockCleanOnFindingSeverities: activeGateConfig.blockCleanOnFindingSeverities,
        executionMode: options.executionMode ?? DEFAULT_EXECUTION_MODE,
        ...findingSurfaceFields,
        ...(operatorOnly.length > 0 ? { operatorOnly } : {}),
        ...(findingsLedgerWarning ? { findingsLedgerWarning } : {}),
        ...(specAuthority ? { specAuthority } : {}),
      };
      // Byte-identical body: nothing to correct, suppress the duplicate repost.
      if (desiredBody === ownSubmitted.body) {
        return {
          ...reviewBaseResult,
          action: "noop",
          commentId: ownSubmitted.id,
          ...(ownSubmitted.commentUrl ? { commentUrl: ownSubmitted.commentUrl } : {}),
        };
      }
      // Body-only correction (no new inline comment): update the submitted
      // review body in place instead of creating a duplicate.
      const updatedReview = await updateGateReview(
        { repo: options.repo, pr: options.pr, reviewId: ownSubmitted.id, body: desiredBody, allowedRefs: options.allowedRefs },
        gh,
      );
      // Post-update verification: mirrors the marker-based updated path below —
      // verify the updated review is retrievable via a direct API fetch by id
      // when a run id is set (production context) — DEVLOOPS_RUN_ID.
      let verificationWarning = null;
      if (envRunId) {
        const verifyTarget = { repo: options.repo, pr: options.pr, surface: "review", commentId: updatedReview.reviewId };
        let verified = await verifyPostedSurface(verifyTarget, gh);
        if (!verified) {
          await new Promise((resolve) => setTimeout(resolve, 2000));
          verified = await verifyPostedSurface(verifyTarget, gh);
        }
        verificationWarning = !verified
          ? `Post-update verification failed: review ${updatedReview.reviewId} not retrievable after retry.`
          : null;
      }
      return {
        ...reviewBaseResult,
        action: "updated",
        commentId: updatedReview.reviewId,
        ...((updatedReview.reviewUrl ?? ownSubmitted.commentUrl) ? { commentUrl: updatedReview.reviewUrl ?? ownSubmitted.commentUrl } : {}),
        ...(verificationWarning ? { verificationWarning } : {}),
      };
  }
  const desiredExecutionMode = options.executionMode ?? DEFAULT_EXECUTION_MODE;
  const compositionResultFields = checkpointComposition
    ? { reviewVerdict: checkpointComposition.reviewVerdict, gateBlockers: checkpointComposition.blockers }
    : {};
  // GATE-EXEC-LIGHT-ESCALATION: an inline round that surfaces a blocking
  // finding escalates the next round to full fan-out by applying the gate:full
  // PR label. Applied (not a post refusal) so it never collides with
  // GATE-EXEC-POST-BEFORE-FIX. Only when fan-out evidence is required — the
  // label's sole purpose is to force fan-out, so a repo with
  // requireFanoutEvidence:false has nothing to escalate. Computed here (after
  // structuredFindings is finalized) and applied on the created/updated/noop
  // paths — noop re-applies it too (idempotent) so a prior post whose label
  // application failed is retried at the same head, never left un-escalated.
  // review never escalates to gate:full — it has no fan-out obligation of its
  // own to escalate, and never re-gates.
  const escalateGateFullLabel = !isReviewGate
    && resolveRequireFanoutEvidence(config)
    && desiredExecutionMode === "inline_single_agent"
    && roundCarriesBlockingSeverity({
      // A composed checkpoint verdict (blocked over a findings_present review)
      // still carries the review's blocking findings, so judge the review layer.
      verdict: checkpointComposition?.reviewVerdict ?? options.verdict,
      structuredFindings,
      findingsSeverityCounts: options.findingsSeverityCounts,
      activeGateConfig,
    });
  // inlineReason is only meaningful for inline mode and is dropped for
  // fanout_fanin at parse time, so normalize both sides to null when the
  // resolved mode is not inline. This makes the noop short-circuit fire only
  // when verdict/summary/nextAction/executionMode AND the inline reason all
  // match, so a changed/added --inline-reason forces a comment update.
  const desiredInlineReason = desiredExecutionMode === "inline_single_agent"
    ? (options.inlineReason == null ? null : hideCommentDelimiters(options.inlineReason))
    : null;
  const existingInlineReason = (existing?.executionMode ?? DEFAULT_EXECUTION_MODE) === "inline_single_agent"
    ? (existing?.inlineReason ?? null)
    : null;
  // The finding surface is part of what a same-head rerun would post, and the
  // structured digest collapses findings to severity counts — so a ledger whose
  // findings changed at unchanged counts renders an identical digest. Compare
  // the surface itself: every candidate the fingerprint pass did NOT suppress is
  // still unposted, so a round carrying one is never a noop, whatever the fields
  // say. A rerun of the same ledger suppresses all of its findings against the
  // posted review/threads and reaches zero here.
  // Folded findings (GATE-COMMENT-INLINE-SEVERITY-FLOOR) count toward "unposted" too: a rerun that adds a
  // brand-new below-floor finding never before fingerprinted must still force
  // a re-post (the new Details entry), not fall through to noop.
  const unpostedFindings = findingSurface?.unpostedCount ?? 0;
  // Size-budget fields join the noop comparison so a size-budget evaluation run
  // for the first time at an otherwise-unchanged head still forces a re-post
  // rather than silently keeping stale evidence.
  const desiredSizeOutcome = options.sizeOutcome ?? null;
  const desiredSizeTouchesT1 = options.sizeOutcome ? (options.sizeTouchesT1 === true) : null;
  let isNoop = Boolean(
    existing
    && existing.contractComplete
    && existing.verdict === options.verdict
    && existing.findingsSummary === effectiveFindingsSummary
    && existing.nextAction === options.nextAction
    && (existing.executionMode ?? DEFAULT_EXECUTION_MODE) === desiredExecutionMode
    && existingInlineReason === desiredInlineReason
    && (existing.sizeOutcome ?? null) === desiredSizeOutcome
    && (existing.sizeTouchesT1 ?? null) === desiredSizeTouchesT1
    && unpostedFindings === 0
    && !evidenceOnlyActNoLedger
    // ponytail: the existing summary carries no body, so the review-verdict /
    // gate-blockers lines cannot be compared. A composed checkpoint always
    // re-renders in place. A prior composed body is always `blocked`, so a
    // non-composed `blocked` pre-approval rerun also re-renders to drop stale
    // lines. Carry the body into the summary if these extra updates matter.
    && checkpointComposition === null
    && !(options.gate === "pre_approval_gate" && options.verdict === "blocked"),
  );
  let correctedBody = desiredBody;
  // The Spec change line is in no parsed field, so only the posted body shows whether it is current.
  if (isNoop && specComparable) {
    const posted = await readPostedBody({ repo: options.repo, pr: options.pr, surface: existing.surface, commentId: existing.commentId }, gh);
    correctedBody = withSpecChangeLine(posted, specChange);
    isNoop = correctedBody === posted;
  }
  if (isNoop) {
    // GATE-EXEC-LIGHT-ESCALATION: a same-head noop rerun must still
    // ensure the gate:full label is on the PR — if the original post succeeded
    // but its label application failed (network/permissions), the noop would
    // otherwise never retry it. The add is idempotent (a present label is a
    // no-op success), so re-applying on noop is harmless and closes the gap.
    if (escalateGateFullLabel) {
      await applyGateFullLabel({ repo: options.repo, pr: options.pr }, gh);
    }
    return {
      ok: true,
      action: "noop",
      repo: options.repo,
      pr: options.pr,
      gate: options.gate,
      headSha: canonicalHeadSha,
      currentHeadSha: evidence.currentHeadSha,
      surface: existing.surface,
      commentId: existing.commentId,
      commentUrl: existing.commentUrl,
      blockCleanOnFindingSeverities: activeGateConfig.blockCleanOnFindingSeverities,
      executionMode: options.executionMode ?? DEFAULT_EXECUTION_MODE,
      ...findingSurfaceFields,
      // A noop posts nothing: every finding the existing body already lists counts as suppressed.
      ...(findingSurface ? { bodyFiled: 0, folded: 0, suppressed: findingSurface.suppressedCount + findingSurface.nonLocatable.length + findingSurface.folded.length } : {}),
      ...(existingInlineReason ? { inlineReason: existingInlineReason } : {}),
      ...(warning ? { warning } : {}),
      ...(findingsLedgerWarning ? { findingsLedgerWarning } : {}),
      ...(escalateGateFullLabel ? { gateFullLabelApplied: true } : {}),
      ...(specAuthority ? { specAuthority } : {}),
      ...(specChange ? { specChange } : {}),
      ...compositionResultFields,
    };
  }
  if (existing) {
    // In-place correction on the surface the existing verdict actually lives
    // on: a PR review body via the review endpoint, a legacy verdict issue
    // comment via the issue-comment endpoint. Inline comments are never
    // re-posted here — GitHub has no endpoint to add them to a submitted
    // review, which is why resolveFindingSurface body-files everything on this
    // path.
    const updated = existing.surface === "review"
      ? await updateGateReview({ repo: options.repo, pr: options.pr, reviewId: existing.commentId, body: correctedBody, allowedRefs: options.allowedRefs }, gh)
        .then((r) => ({ commentId: r.reviewId, commentUrl: r.reviewUrl ?? existing.commentUrl }))
      : await updateComment({ repo: options.repo, commentId: existing.commentId, body: correctedBody }, gh);
    // Post-update verification: verify the updated surface is retrievable via a
    // direct API fetch by id. A run id is set (production context) — DEVLOOPS_RUN_ID.
    let updateVerificationWarning = null;
    if (envRunId) {
      const verifyTarget = { repo: options.repo, pr: options.pr, surface: existing.surface, commentId: updated.commentId };
      let verified = await verifyPostedSurface(verifyTarget, gh);
      if (!verified) {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        verified = await verifyPostedSurface(verifyTarget, gh);
      }
      updateVerificationWarning = !verified
        ? `Post-update verification failed: ${existing.surface === "review" ? "review" : "comment"} ${updated.commentId} not retrievable after retry.`
        : null;
    }
    if (escalateGateFullLabel) {
      await applyGateFullLabel({ repo: options.repo, pr: options.pr }, gh);
    }
    return {
      ok: true,
      action: "updated",
      repo: options.repo,
      pr: options.pr,
      gate: options.gate,
      headSha: canonicalHeadSha,
      currentHeadSha: evidence.currentHeadSha,
      surface: existing.surface,
      commentId: updated.commentId,
      commentUrl: updated.commentUrl,
      blockCleanOnFindingSeverities: activeGateConfig.blockCleanOnFindingSeverities,
      executionMode: options.executionMode ?? DEFAULT_EXECUTION_MODE,
      ...findingSurfaceFields,
      ...(options.inlineReason ? { inlineReason: options.inlineReason } : {}),
      ...(warning ? { warning } : {}),
      ...(findingsLedgerWarning ? { findingsLedgerWarning } : {}),
      ...(updateVerificationWarning ? { verificationWarning: updateVerificationWarning } : {}),
      ...(escalateGateFullLabel ? { gateFullLabelApplied: true } : {}),
      ...(specAuthority ? { specAuthority } : {}),
      ...(specChange ? { specChange } : {}),
      ...compositionResultFields,
    };
  }
  const createReview = () => createGateReview({
    repo: options.repo,
    pr: options.pr,
    headSha: canonicalHeadSha,
    body: desiredBody,
    // Same-defect findings from different angles post as one merged comment.
    comments: reviewComments,
    allowedRefs: options.allowedRefs,
    ...(isReviewGate ? { event: resolveReviewSubmitEvent(reviewSubmitMode) } : {}),
  }, gh);
  let createdReview;
  try {
    createdReview = await createReview();
  } catch (error) {
    // GitHub allows one pending review per user per PR, so the caller's own pending review 422s this create.
    // Read the reviews list only then, so a post without one costs no extra call. The review gate resolves its own above.
    // gh keeps the 422 detail in the stdout body, so match it as well as the message.
    if (isReviewGate || !/one pending review/i.test(`${error?.message ?? ""}\n${error?.stdout ?? ""}`)) throw error;
    const ownDraft = await findOwnPendingDraft({ repo: options.repo, pr: options.pr }, gh);
    if (!ownDraft) throw error;
    // A tool draft (the UI review's) is submitted as a COMMENT review, which keeps its inline comments; a human draft is not ours to publish.
    if (!ownDraft.isToolDraft) {
      const recovery = `submit or discard your pending review ${ownDraft.id} on the pull request, then rerun the post`;
      throw Object.assign(
        new Error(`Cannot post the ${options.gate} verdict for ${options.repo}#${options.pr}: your own pending review ${ownDraft.id} blocks it (own_pending_review_blocks_post). Recovery: ${recovery}.`),
        { reason: "own_pending_review_blocks_post", reviewId: ownDraft.id, recovery },
      );
    }
    await submitPendingReview({ repo: options.repo, pr: options.pr, reviewId: ownDraft.id, event: "COMMENT" }, gh);
    createdReview = await createReview();
  }
  const created = { commentId: createdReview.reviewId, commentUrl: createdReview.reviewUrl };
  // Post-creation verification: verify the review is retrievable before returning.
  // GitHub API can have brief eventual-consistency windows where a just-posted
  // surface is not yet returned by paginated list endpoints. A direct fetch by
  // id confirms it is persisted, preventing the evidence checker from falsely
  // reporting "missing" and triggering a duplicate post.
  // Only active when a run id is set (production context) — DEVLOOPS_RUN_ID.
  let verified = true;
  let verificationWarning = null;
  if (envRunId) {
    const verifyTarget = { repo: options.repo, pr: options.pr, surface: "review", commentId: created.commentId };
    verified = await verifyPostedSurface(verifyTarget, gh);
    if (!verified) {
      // Brief wait then retry — eventual consistency should resolve within ~2s.
      await new Promise((resolve) => setTimeout(resolve, 2000));
      verified = await verifyPostedSurface(verifyTarget, gh);
    }
    verificationWarning = !verified
      ? `Post-creation verification failed: review ${created.commentId} not retrievable after retry. The review was created (API confirmed) but may not appear in list endpoints immediately.`
      : null;
  }
  if (escalateGateFullLabel) {
    await applyGateFullLabel({ repo: options.repo, pr: options.pr }, gh);
  }
  // A new same-gate verdict just landed at this head, so the prior rounds' verdict
  // reviews are superseded — fold them as OUTDATED per GATE-COMMENT-SUPERSEDE-OUTDATED
  // (skills/docs/gate-review-comment-contract.md). Best-effort and
  // fail-open: this never throws, and its warning never blocks the verdict result.
  // Only run the enumerating GraphQL sweep when the poster already has evidence of
  // a prior same-gate verdict at a different head (the created path guarantees any
  // visible prior verdict is at a different head, since a same-head one would have
  // taken the `existing` branch). This saves a call on a first-ever verdict.
  const hasSupersededPrior = !isReviewGate && (
    (gateEvidence?.strict?.visible === true && !!gateEvidence.strict.headSha && gateEvidence.strict.headSha !== canonicalHeadSha)
    || (gateEvidence?.marker?.visible === true && !!gateEvidence.marker.headSha && gateEvidence.marker.headSha !== canonicalHeadSha)
  );
  const minimizeWarning = !hasSupersededPrior
    ? null
    : (await minimizeSupersededGateReviews(
        { ...parseRepoSlug(options.repo), pr: options.pr, gate: options.gate, currentHeadSha: canonicalHeadSha },
        { env, runChild, ghGraphqlImpl: runGhGraphql },
      )).warning ?? null;
  const createdResult = {
    ok: true,
    action: "created",
    repo: options.repo,
    pr: options.pr,
    gate: options.gate,
    headSha: canonicalHeadSha,
    currentHeadSha: evidence?.currentHeadSha ?? canonicalHeadSha,
    surface: "review",
    commentId: created.commentId,
    commentUrl: created.commentUrl,
    blockCleanOnFindingSeverities: activeGateConfig.blockCleanOnFindingSeverities,
    executionMode: options.executionMode ?? DEFAULT_EXECUTION_MODE,
    ...findingSurfaceFields,
    ...(operatorOnly.length > 0 ? { operatorOnly } : {}),
    ...(isReviewGate ? { submit: reviewSubmitMode } : {}),
    ...(options.inlineReason ? { inlineReason: options.inlineReason } : {}),
    ...(warning ? { warning } : {}),
    ...(findingsLedgerWarning ? { findingsLedgerWarning } : {}),
    ...(verificationWarning ? { verificationWarning } : {}),
    ...(minimizeWarning ? { minimizeWarning } : {}),
    ...(escalateGateFullLabel ? { gateFullLabelApplied: true } : {}),
    ...(specAuthority ? { specAuthority } : {}),
    ...(specChange ? { specChange } : {}),
    ...compositionResultFields,
  };
  return isReviewGate && reviewSubmitMode === "pending" ? markPendingDraftResult(createdResult, await readHumanAuthor()) : createdResult;
}
// The post result carries the mode the posted review records (a ledger can promote it to
// fanout_fanin), so it wins over the parse-time default. On the draft_gate already-satisfied
// noop the result mode is the earlier posted marker's mode (nothing is posted); with no marker mode it
// falls back to the parsed option.
export function buildInlineExecutionWarning(result, options) {
  if ((result?.executionMode ?? options.executionMode ?? DEFAULT_EXECUTION_MODE) !== "inline_single_agent") {
    return null;
  }
  const reason = typeof options.inlineReason === "string" ? options.inlineReason.trim() : "";
  const base = "WARNING: gate ran inline_single_agent (not via the fan-out/fan-in review sub-loop).";
  return reason.length > 0 ? `${base} Reason: ${reason}` : base;
}
const SUBMIT_COMMAND_DROPPED_FLAGS = new Set(["--auto", "--silent", "-s"]);
const SUBMIT_COMMAND_DROPPED_VALUE_FLAGS = new Set(["--submit", "--jq", "--fields", "--human-opener-file", "--confirmed-preview"]);
const SUBMIT_COMMAND_PATH_FLAGS = new Set(["--findings-file", "--findings-json", "--findings-ledger", "--operator-focus-file", "--converged-json", "--spec-authority", "--context-tmp-root"]);

// The other string options. Their separate value token is kept verbatim, even when it looks like a flag.
const SUBMIT_COMMAND_KEPT_VALUE_FLAGS = new Set(["--repo", "--pr", "--gate", "--head-sha", "--verdict", "--findings-summary", "--next-action", "--findings-severity-counts", "--execution-mode", "--inline-reason", "--allowed-refs", "--judge-spec-source", "--judge-unavailable-reason"]);

// The Phase 4 re-run of a pending review: the poster's own argv without the output and mode flags, path values made absolute, and the human-style or plain comment submit as the tail. A relative --spec-authority resolves against specRoot, as the poster resolves it.
export function buildReviewSubmitCommand(argv, { cwd, specRoot = cwd, mainRoot, openerPath }) {
  const kept = [];
  // What the next token is when the previous flag took a separate value.
  let pending = null;
  for (const token of argv) {
    if (pending === "drop") { pending = null; continue; }
    if (pending === "keep") { kept.push(token); pending = null; continue; }
    if (pending !== null) { kept.push(path.resolve(pending.root, token.trim())); pending = null; continue; }
    const eq = token.startsWith("--") ? token.indexOf("=") : -1;
    const flag = eq > 0 ? token.slice(0, eq) : token;
    const inlineValue = eq > 0 ? token.slice(eq + 1) : undefined;
    if (SUBMIT_COMMAND_DROPPED_FLAGS.has(flag)) continue;
    if (SUBMIT_COMMAND_DROPPED_VALUE_FLAGS.has(flag)) {
      if (inlineValue === undefined) pending = "drop";
    } else if (SUBMIT_COMMAND_PATH_FLAGS.has(flag)) {
      kept.push(flag);
      const root = flag === "--spec-authority" ? specRoot : cwd;
      if (inlineValue === undefined) pending = { root };
      else kept.push(path.resolve(root, inlineValue.trim()));
    } else {
      kept.push(token);
      if (eq < 0 && SUBMIT_COMMAND_KEPT_VALUE_FLAGS.has(flag)) pending = "keep";
    }
  }
  const tail = openerPath === undefined ? ["--submit", "comment"] : ["--submit", "comment", "--human-opener-file", openerPath, "--interactive-confirm"];
  return ["dev-loops-run", "--repo-root", mainRoot, "scripts/github/upsert-checkpoint-verdict.mjs", ...kept, "--require-pending", ...tail].map(shellQuote).join(" ");
}

// Results that leave a pending draft in place, mapped to whether the PR author is human. An already-submitted review has no draft for the submit command to act on.
const PENDING_DRAFT_RESULTS = new WeakMap();
function markPendingDraftResult(result, human) {
  PENDING_DRAFT_RESULTS.set(result, human);
  return result;
}

// A pending draft result owes Phase 4: add the ready-to-run submit command, and for a human author the path of the opener the coordinator drafts.
async function withReviewSubmitCommand(result, argv, options, { repoRoot = process.cwd() } = {}) {
  if (!PENDING_DRAFT_RESULTS.has(result)) return result;
  const human = PENDING_DRAFT_RESULTS.get(result);
  // A supplied --human-opener-file path is the one the submit command reuses.
  const openerPath = human && options.humanOpenerFile
    ? path.resolve(options.humanOpenerFile)
    : human
    ? buildLogPath({ repo: options.repo, pr: options.pr, gate: "review", headSha: result.headSha, tmpRoot: resolveGateArtifactTmpRoot(repoRoot) }).replace(/\.json$/u, ".opener.md")
    : undefined;
  const submitCommand = buildReviewSubmitCommand(argv, { cwd: process.cwd(), specRoot: repoRoot, mainRoot: resolveMainWorktreeRoot(repoRoot), openerPath });
  return { ...result, submitCommand, ...(human ? { openerPath } : {}) };
}
export async function main(argv = process.argv.slice(2), runtime) {
  let options;
  try {
    options = parseUpsertCheckpointVerdictCliArgs(argv);
  } catch (error) {
    process.stderr.write(`${formatCliError(error, { usage: USAGE })}\n`);
    process.exitCode = 1;
    return;
  }
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  // Reject a bad --jq or --fields BEFORE the mutation below, so the verdict is never posted and then reported as failed.
  const preflightError = preflightJqFilter(options.jq) ?? preflightFieldsSpec(options.fields, { jq: options.jq, silent: options.silent });
  if (preflightError !== undefined) {
    process.exitCode = preflightError;
    return;
  }
  try {
    const result = await withReviewSubmitCommand(await upsertCheckpointVerdict(options, runtime), argv, options, runtime);
    const inlineWarning = buildInlineExecutionWarning(result, options);
    // Emit the inline-execution warning only on success so the JSON error
    // envelope on stderr stays clean and machine-parseable on failures.
    // Suppress it under --silent, which contracts to zero output (exit code only).
    if (inlineWarning && !options.silent) {
      process.stderr.write(`${inlineWarning}\n`);
    }
    if (options.sizeBlockReasons !== undefined && !options.silent) {
      process.stderr.write(`size budget block: ${options.sizeBlockReasons}\n`);
    }
    // Surface the findings-source footgun warning on stderr too, so a
    // CLI caller sees why a --findings-json-only fanout round filed no inline
    // comments. Same success-only, --silent-suppressed posture as above.
    if (result?.findingsLedgerWarning && !options.silent) {
      process.stderr.write(`${result.findingsLedgerWarning}\n`);
    }
    if (result?.closeError && !options.silent) {
      process.stderr.write(`${result.closeError}\n`);
    }
    process.exitCode = emitResult(result, { jq: options.jq, silent: options.silent, fields: options.fields });
  } catch (error) {
    // formatCliError surfaces `error.usage` when present, so an over-limit
    // posted-comment field thrown from execution context (findings-file, gate
    // evidence note, structured render) carries the same usage payload as an
    // arg-parse failure — the fail-closed error is actionable everywhere.
    process.stderr.write(`${formatCliError(error)}\n`);
    process.exitCode = 1;
  }
}
if (isDirectCliRun(import.meta.url)) {
  loadCommentTrustConfigOrExit(undefined, () => parseUpsertCheckpointVerdictCliArgs(process.argv.slice(2)).help);
  await main();
}
