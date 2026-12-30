/**
 * Sanctioned merge-wrapper decision logic. Pure, no I/O.
 *
 * The CLI wrapper `scripts/github/merge-pr.mjs` gathers live GitHub facts
 * (mergeable state, CI rollup, gate evidence, size-budget outcome, reviews,
 * comments) and feeds them here. This module owns the FAIL-CLOSED decisions:
 *   - is `--human-approved-by` a real GitHub login;
 *   - which merge class the PR is in (drain vs escalated);
 *   - whether a fresh, agent-unforgeable, head-pinned human approval exists;
 *   - and the aggregate precondition verdict that names each failing precondition.
 *
 * It reuses, never re-derives, the existing precondition set:
 * `resolveSizeBudgetHumanApprovalRequired` (size-budget-merge-gate),
 * `findBlockingTitleMarkers` (pr-title-markers), the detect-checkpoint-evidence
 * `preMergeGateCheck` bundle (draft/pre-approval verdicts, threads, runner lock,
 * fan-out provenance), and `classifyCopilotReviewBodyDisposition` (copilot-helpers,
 * the same current-head Copilot disposition detection the loop's
 * `copilotBodyFeedbackUnresolved` reads). This module adds ONLY the
 * human-approver identity, the merge-class split, the Copilot-convergence
 * precondition, and the aggregate naming.
 */

import { isSanctionedCopilotReviewerLogin } from "../github/comment-trust.mts";
import { isCopilotLogin, classifyCopilotReviewBodyDisposition, COPILOT_DISPOSITION, SUBMITTED_REVIEW_STATES, extractReviewCommitSha } from "../github/copilot-helpers.mts";
import { findBlockingTitleMarkers } from "./pr-title-markers.mts";
import { classifyMergeability } from "./copilot-loop-state.mts";
import { resolveSizeBudgetHumanApprovalRequired, signedSizeApprovalBlocker } from "./size-budget-merge-gate.mts";
import { deriveLoopCiStatusFromRollup } from "./copilot-ci-status.mts";
import { escapeRegExp } from "./normalize.mts";

interface FreshApproval {
  satisfied: boolean;
  via: string | null;
  matchKind: string | null;
  reason: string | null;
}

interface CopilotConvergence {
  ok: boolean;
  state: string | null;
  disposition: string | null;
  reason: string | null;
  reviewId?: string | null;
}

interface TiedReview {
  disposition: string | null;
  reviewId: string | null;
}

// A GitHub login: 1-39 chars, alphanumeric or single internal hyphens, never
// leading/trailing hyphen. This rejects a bare boolean, empty/whitespace, and
// free text, so `--human-approved-by` is a real login, not a boolean or free text.
const GITHUB_LOGIN_RE = /^[A-Za-z0-9](?:-?[A-Za-z0-9])*$/;

/** True when `login` is shaped like a real GitHub login (fails closed on non-string). */
export function isValidGithubLogin(login: unknown): boolean {
  return typeof login === "string" && login.length >= 1 && login.length <= 39 && GITHUB_LOGIN_RE.test(login);
}

/** One review fact from a GitHub REST review entry; the shape the merge gate and gate evidence share. */
export function toReviewFact(r: any) {
  return { id: r?.node_id ?? null, login: r?.user?.login ?? null, state: r?.state ?? null, commit_id: r?.commit_id ?? null, type: r?.user?.type ?? null, body: r?.body ?? "", submitted_at: r?.submitted_at ?? null };
}

/**
 * The approval-fact projection: only SUBMITTED_REVIEW_STATES survive, so a PENDING
 * draft never shadows an earlier submitted APPROVED review from the same login.
 */
export function projectSubmittedReviewFacts(apiReviews: unknown) {
  return (Array.isArray(apiReviews) ? apiReviews : []).filter((r) => SUBMITTED_REVIEW_STATES.has(r?.state)).map(toReviewFact);
}

export const MERGE_CLASS = Object.freeze({ DRAIN: "drain", ESCALATED: "escalated" });

/**
 * Classify the merge. An `escalate`/`block` size outcome, a T1-touching diff,
 * or a stable-release merge (detected or flagged) is ESCALATED — a standing authorization
 * never satisfies it; it needs a fresh per-merge operator approval. Everything
 * else is a normal DRAIN merge.
 */
export function resolveMergeClass({ sizeOutcome = null, touchesT1 = false, stableRelease = false }: { sizeOutcome?: string | null; touchesT1?: boolean | null; stableRelease?: boolean } = {}) {
  if (stableRelease === true) return MERGE_CLASS.ESCALATED;
  if (sizeOutcome === "escalate" || sizeOutcome === "block") return MERGE_CLASS.ESCALATED;
  if (touchesT1 === true) return MERGE_CLASS.ESCALATED;
  return MERGE_CLASS.DRAIN;
}

function reviewLogin(entry: any): string | null {
  if (typeof entry?.user?.login === "string" && entry.user.login.length > 0) return entry.user.login;
  if (typeof entry?.login === "string" && entry.login.length > 0) return entry.login;
  return null;
}

// A non-human login: the Copilot reviewer/bot (bracket-free `Copilot`
// variants, caught by isCopilotLogin) or any GitHub App bot login, which
// GitHub renders with a `[bot]` suffix (e.g. `github-actions[bot]`). Such a
// login can never satisfy the human-approval requirement. (A `[bot]` login can
// never be the named `--human-approved-by <login>` either — isValidGithubLogin
// rejects the brackets — so this only ever fires on a review/comment AUTHOR.)
function isNonHumanLogin(login: string) {
  return isCopilotLogin(login) || /\[bot\]$/i.test(login);
}

// A non-human review/comment author. Beyond the login-shape check, a GitHub Bot
// account carries `user.type === "Bot"` even when its login has no `[bot]`
// suffix — reject it by that authoritative type so a bracket-free bot login can
// never satisfy the named fresh approver.
function isNonHumanAuthor(entry: any, login: string) {
  return isNonHumanLogin(login) || (typeof entry?.type === "string" && entry.type.toLowerCase() === "bot");
}

function reviewCommit(entry: any): string | null {
  if (typeof entry?.commit_id === "string" && entry.commit_id.length > 0) return entry.commit_id;
  if (typeof entry?.commitId === "string" && entry.commitId.length > 0) return entry.commitId;
  return null;
}

// Copilot-only login extraction for evaluateCopilotConvergence: accepts the
// `gh pr view` GraphQL shape (author.login) in addition to the REST shape
// (user.login | login) reviewLogin reads. Scoped to the Copilot-convergence
// eval so verifyFreshHumanApproval's human-approval matching is unchanged.
function copilotConvergenceReviewLogin(entry: any) {
  if (typeof entry?.author?.login === "string" && entry.author.login.length > 0) return entry.author.login;
  return reviewLogin(entry);
}

/**
 * Verify a fresh, agent-unforgeable, head-pinned human approval by `approvedBy`.
 *
 * Three accepted records, in preference order:
 *  1. a genuine `APPROVED` review by `approvedBy` whose `commit_id` equals the
 *     current head SHA — GitHub forbids approving your own PR, so an `APPROVED`
 *     review can only have come from a real human distinct from the author;
 *  2. else a head-pinned operator comment marker `approve merge <headSha>`
 *     authored by `approvedBy` — the solo-operator path, since an author cannot
 *     leave an `APPROVED` review on their own agent-authored PR;
 *  3. else a marker `approve merge <sha> patch-id <patchId>` authored by
 *     `approvedBy` whose `<patchId>` equals `currentPatchId` (ADR 0279), so a
 *     base-only head change keeps the approval.
 *
 * FAILS CLOSED (returns `{ satisfied: false }`) when the approval is stale (on
 * an earlier commit with a different patch-id), agent/bot-authored (a
 * Copilot-login review/comment never satisfies), from a login other than
 * `approvedBy`, or absent. A review or head-pinned marker re-gates on every head
 * bump; a patch-id marker survives a head change that keeps the patch-id.
 *
 * @param {{ currentPatchId?: string|null }} [input] `currentPatchId` is null when no patch-id was computed, so only a head match counts.
 * @returns {{ satisfied: boolean, via: "approved_review"|"comment_marker"|null, matchKind: "head"|"patch_id"|null, reason: string|null }}
 */
export function verifyFreshHumanApproval({ approvedBy, currentHeadSha, currentPatchId = null, reviews = [], comments = [] }: {
  approvedBy?: string;
  currentHeadSha?: string | null;
  currentPatchId?: string | null;
  reviews?: any[];
  comments?: any[];
} = {}): FreshApproval {
  if (!isValidGithubLogin(approvedBy)) {
    return { satisfied: false, via: null, matchKind: null, reason: "approvedBy is not a valid GitHub login" };
  }
  if (typeof currentHeadSha !== "string" || currentHeadSha.trim().length === 0) {
    return { satisfied: false, via: null, matchKind: null, reason: "current head SHA is unknown" };
  }
  const head = currentHeadSha.trim();

  // Reduce to each login's LATEST submitted review (reviews arrive oldest-first,
  // so the last occurrence wins — matching resolveHumanReviewDecision). A login
  // whose APPROVED review was later superseded by a COMMENTED / CHANGES_REQUESTED
  // / DISMISSED review no longer satisfies: only their latest state counts.
  const latestReviewByLogin = new Map();
  for (const entry of Array.isArray(reviews) ? reviews : []) {
    const login = reviewLogin(entry);
    if (login === null) continue;
    latestReviewByLogin.set(login, entry);
  }
  const approverReview = latestReviewByLogin.get(approvedBy);
  if (
    approverReview
    // The login check at the top of this function makes approvedBy a string.
    && !isNonHumanAuthor(approverReview, approvedBy!) // agent/bot review never satisfies
    && (typeof approverReview.state === "string" ? approverReview.state : null) === "APPROVED"
    && reviewCommit(approverReview) === head // head-pinned — a stale/earlier-commit approval never satisfies
  ) {
    return { satisfied: true, via: "approved_review", matchKind: "head", reason: null };
  }

  // The marker must OPEN its line (after only leading whitespace / list / quote
  // markers) so a negating operator comment never reads as approval: an
  // unanchored `approve merge <head>` would also match `disapprove merge <head>`
  // and `not approve merge <head>` — a fail-open on the merge-authorization
  // path. The trailing `(?:\b|$)` keeps `<head>abc` from matching `<head>`.
  const markerRe = new RegExp(`^[ \\t>*-]*approve[ \\t]+merge[ \\t]+${escapeRegExp(head)}(?:\\b|$)`, "im");
  // Patch-id form (ADR 0279): `approve merge <any 40-hex sha> patch-id <currentPatchId>`
  // survives a base-only head change; the caller supplies currentPatchId only when
  // the head contains the base tip.
  const patchId = typeof currentPatchId === "string" && /^[0-9a-f]{40}$/i.test(currentPatchId.trim()) ? currentPatchId.trim() : null;
  const patchMarkerRe = patchId === null
    ? null
    : new RegExp(`^[ \\t>*-]*approve[ \\t]+merge[ \\t]+[0-9a-f]{40}[ \\t]+patch-id[ \\t]+${escapeRegExp(patchId)}(?:\\b|$)`, "im");
  let patchMatch = false;
  for (const entry of Array.isArray(comments) ? comments : []) {
    const login = reviewLogin(entry);
    const body = typeof entry?.body === "string" ? entry.body : "";
    if (login === null || isNonHumanAuthor(entry, login)) continue; // agent/bot comment never satisfies
    if (login !== approvedBy) continue; // wrong login
    if (markerRe.test(body)) return { satisfied: true, via: "comment_marker", matchKind: "head", reason: null };
    if (patchMarkerRe?.test(body)) patchMatch = true;
  }
  if (patchMatch) return { satisfied: true, via: "comment_marker", matchKind: "patch_id", reason: null };

  return {
    satisfied: false,
    via: null,
    matchKind: null,
    reason: `no fresh ${approvedBy} approval on head ${head} (need an APPROVED review, an "approve merge ${head}" operator comment, or an "approve merge <sha> patch-id <patch-id>" comment matching the current diff; under Claude Code the operator answers the approval question, MERGE-ASK-APPROVAL)`,
  };
}

export const COPILOT_CONVERGENCE_STATE = Object.freeze({
  CURRENT_HEAD_CLEAN: "current_head_clean",
  CURRENT_HEAD_FINDINGS: "current_head_findings",
  NO_CURRENT_HEAD_REVIEW: "no_current_head_review",
});

/** ADR 0012 end states (amended by ADR 0090) that may satisfy convergence without a current-head review. */
export const COPILOT_ABSENT_REVIEW_DISPOSITION = Object.freeze({
  CONVERGED_ONCE: "converged_once",
  ROUND_CAP_CLEAN_FALLBACK: "round_cap_clean_fallback",
  COPILOT_GATE_DISABLED: "copilot_gate_disabled",
  COPILOT_UNAVAILABLE: "copilot_unavailable",
});
const SANCTIONED_ABSENT_REVIEW_DISPOSITIONS = new Set<string | undefined>(Object.values(COPILOT_ABSENT_REVIEW_DISPOSITION));

/**
 * Shared Copilot-convergence evaluation for pre-approval entry and merge.
 * Both treat a thread-clean 🔵 as conductor-overridable; unresolved threads
 * still block independently. Fail-closed.
 *
 * Only the LATEST Copilot review pinned to `currentHeadSha` is judged, so a
 * stale non-approval at an earlier head never blocks and a later same-head 🟢
 * clears an earlier same-head finding.
 *
 * Policy (operator-resolved during the v1.0.4 drain):
 *   🟡 "Changes recommended" on the current head -> BLOCK (actionable; the review
 *      body is unresolved feedback even with zero inline threads — the exact
 *      body-only fail-open the loop detects and this precondition enforces at merge).
 *   🔵 "Needs a closer look" -> conductor-OVERRIDABLE (soft), NOT blocked here.
 *      Unresolved threads still gate it (detect-checkpoint-evidence refuses any
 *      unresolved review thread), so a 🔵 merges only with zero unresolved
 *      threads — the conductor's override is choosing to run the merge on a
 *      thread-clean 🔵.
 *   unrecognized disposition -> BLOCK (fail closed on a Copilot format change).
 *   🟢 clean / headerless -> PASS, except a headerless review that states
 *      Copilot reviewed no files, which classifies as unrecognized and blocks
 *      (the zero-file exception, ADR 0237; COPILOT-STATE-CARRIED-CONVERGENCE).
 *
 * Three distinct states (`state` on the result):
 *   current_head_clean     a current-head review passes (🟢 / headerless other
 *                          than zero-file / 🔵);
 *   current_head_findings  a current-head review blocks (🟡 / unrecognized);
 *   no_current_head_review no current-head Copilot review exists (none yet, or
 *                          every review is on an earlier head). This state
 *                          passes ONLY through a sanctioned disposition recorded
 *                          for the current head (`absentReviewDisposition`
 *                          `{ kind, headSha }`, kind in
 *                          COPILOT_ABSENT_REVIEW_DISPOSITION). Absence alone never
 *                          converges, and a stale earlier-head review is never
 *                          inherited as the current-head verdict.
 *
 * @returns {{ ok: boolean, state: string|null, disposition: string|null, reason: string|null }}
 */
export function evaluateCopilotConvergence({ currentHeadSha = null, reviews = [], absentReviewDisposition = null }: {
  currentHeadSha?: string | null;
  reviews?: any[];
  absentReviewDisposition?: { kind?: string; headSha?: string } | null;
} = {}): CopilotConvergence {
  const head = typeof currentHeadSha === "string" ? currentHeadSha.trim() : "";
  // Head unknown: no current-head review can be pinned. Fail closed (matches
  // verifyFreshHumanApproval), so this precondition can never pass without a
  // known head to pin the Copilot disposition to.
  if (head.length === 0) return { ok: false, state: null, disposition: null, reason: "current head SHA is unknown; cannot pin a Copilot review to it" };

  // Mirror summarizeCopilotReviews' current-head finding selection BYTE-FOR-BYTE
  // so the merge gate and the loop can never diverge (they already share
  // classifyCopilotReviewBodyDisposition at the detection layer). Use the SAME
  // comparison the loop uses — the RAW submittedAt string (a non-string is null),
  // compared with `>`/`===`, NOT a parsed timestamp: parsing would diverge on a
  // malformed/mixed-offset submittedAt (an invalid-timestamp 🟡 that the loop
  // keeps as latest could otherwise be superseded here — a fail-open). Consider
  // only SUBMITTED current-head reviews, skip PENDING drafts (a PENDING never
  // sets the finding), pick the latest by submittedAt string, and on an
  // equal-string tie (or both-null) fold toward the most-blocking disposition so
  // array order never silently drops a finding.
  let latestDisposition: string | null = null;
  let latestAt: string | null = null;
  // The id of the review that owns latestDisposition: the review a
  // copilot-body-disposition record must name to clear a finding. Null when two
  // tied reviews both block, so no single record can clear the tie.
  let latestReviewId: string | null = null;
  for (const entry of Array.isArray(reviews) ? reviews : []) {
    // Shape-tolerant Copilot-login + commit extraction: the merge gate feeds
    // REST-shaped reviews (user.login/commit_id) while the gate-ENTRY detector
    // feeds `gh pr view` GraphQL-shaped reviews (author.login/commit.oid). Both
    // call sites route through this one evaluateCopilotConvergence, so it must
    // recognize BOTH shapes to produce ONE convergence verdict. Only Copilot
    // reviews matter here, so broadening the login read to author.login cannot
    // affect verifyFreshHumanApproval (which keeps its own REST-only
    // reviewLogin/reviewCommit).
    const login = copilotConvergenceReviewLogin(entry);
    // Exact sanctioned reviewer, the same predicate as summarizeCopilotReviews, so a lookalike cannot block.
    if (login === null || !isSanctionedCopilotReviewerLogin(login)) continue;
    if (extractReviewCommitSha(entry) !== head) continue; // only current-head reviews
    const state = typeof entry?.state === "string" ? entry.state.toUpperCase() : "";
    if (state === "PENDING" || !SUBMITTED_REVIEW_STATES.has(state)) continue; // PENDING/unknown never sets the finding
    const disposition = classifyCopilotReviewBodyDisposition(state, entry?.body);
    if (disposition === COPILOT_DISPOSITION.REVIEW_ERROR) continue; // an error review is no review (ADR 0114)
    const reviewId = entry?.id !== null && entry?.id !== undefined ? String(entry.id) : null;
    const submittedAt = typeof entry?.submittedAt === "string"
      ? entry.submittedAt
      : (typeof entry?.submitted_at === "string" ? entry.submitted_at : null);
    if (submittedAt !== null && (latestAt === null || submittedAt > latestAt)) {
      latestDisposition = disposition; // a lexicographically-later submittedAt supersedes (matches summarize)
      latestReviewId = reviewId;
      latestAt = submittedAt;
    } else if (submittedAt === latestAt) {
      // Equal-string tie, or both null.
      ({ disposition: latestDisposition, reviewId: latestReviewId } = foldTiedReview(
        { disposition: latestDisposition, reviewId: latestReviewId },
        { disposition, reviewId },
      ));
    }
    // a null submittedAt once a non-null latest exists is ignored (mirrors summarize)
  }
  if (latestDisposition === null) {
    const absent = COPILOT_CONVERGENCE_STATE.NO_CURRENT_HEAD_REVIEW;
    const kind = absentReviewDisposition?.kind;
    if (SANCTIONED_ABSENT_REVIEW_DISPOSITIONS.has(kind) && absentReviewDisposition?.headSha === head) {
      // The set holds strings only, so `kind` is one here.
      return { ok: true, state: absent, disposition: kind!, reason: null };
    }
    return {
      ok: false,
      state: absent,
      disposition: null,
      reason: `no current-head Copilot review exists on head ${head}; convergence requires a clean current-head review or a sanctioned disposition recorded for this head (${[...SANCTIONED_ABSENT_REVIEW_DISPOSITIONS].join(", ")})`,
    };
  }

  const findings = COPILOT_CONVERGENCE_STATE.CURRENT_HEAD_FINDINGS;
  if (latestDisposition === COPILOT_DISPOSITION.CHANGES_RECOMMENDED) {
    return { ok: false, state: findings, disposition: latestDisposition, reviewId: latestReviewId, reason: `current-head Copilot review is "Changes recommended" (🟡, actionable non-approval); converge to "Approval recommended" (🟢) or resolve the feedback before merge` };
  }
  if (latestDisposition === COPILOT_DISPOSITION.UNRECOGNIZED) {
    return { ok: false, state: findings, disposition: latestDisposition, reviewId: latestReviewId, reason: `current-head Copilot review carries an unrecognized disposition header, or a review that reports zero reviewed files (ADR 0237) (fail closed); a recognized "Approval recommended" (🟢) is required` };
  }
  // CLEAN, NONE, and NEEDS_CLOSER_LOOK (🔵, conductor-overridable) pass.
  return { ok: true, state: COPILOT_CONVERGENCE_STATE.CURRENT_HEAD_CLEAN, disposition: latestDisposition, reviewId: latestReviewId, reason: null };
}

// Disposition blocking precedence, most-blocking first. Used to fold an
// equal-timestamp same-head tie toward the most-blocking disposition so a tied
// 🟡/unrecognized is never silently dropped by a co-timestamped 🟢/🔵.
const COPILOT_DISPOSITION_BLOCKING_ORDER: readonly (string | null)[] = [
  COPILOT_DISPOSITION.CHANGES_RECOMMENDED,
  COPILOT_DISPOSITION.UNRECOGNIZED,
  COPILOT_DISPOSITION.NEEDS_CLOSER_LOOK,
  COPILOT_DISPOSITION.CLEAN,
  COPILOT_DISPOSITION.NONE,
];
function moreBlockingDisposition(a: string | null, b: string | null) {
  const ia = COPILOT_DISPOSITION_BLOCKING_ORDER.indexOf(a);
  const ib = COPILOT_DISPOSITION_BLOCKING_ORDER.indexOf(b);
  // A value absent from the order (defensive) sorts last.
  const ra = ia === -1 ? COPILOT_DISPOSITION_BLOCKING_ORDER.length : ia;
  const rb = ib === -1 ? COPILOT_DISPOSITION_BLOCKING_ORDER.length : ib;
  return ra <= rb ? a : b;
}

// Fold one tied current-head review into the running latest. The disposition
// folds toward the most blocking. The owning review id follows the blocking
// review; two tied blocking reviews leave no single owner (null).
const BLOCKING_CONVERGENCE_DISPOSITIONS = new Set<string | null>([COPILOT_DISPOSITION.CHANGES_RECOMMENDED, COPILOT_DISPOSITION.UNRECOGNIZED]);
function foldTiedReview(latest: TiedReview, next: TiedReview): TiedReview {
  if (latest.disposition === null) return next;
  if (BLOCKING_CONVERGENCE_DISPOSITIONS.has(latest.disposition) && BLOCKING_CONVERGENCE_DISPOSITIONS.has(next.disposition)) {
    return { disposition: moreBlockingDisposition(latest.disposition, next.disposition), reviewId: null };
  }
  const disposition = moreBlockingDisposition(latest.disposition, next.disposition);
  return { disposition, reviewId: disposition === latest.disposition ? latest.reviewId : next.reviewId };
}

/**
 * Decide whether merge is authorized given the class, the standing
 * authorization signal, and any fresh per-merge approval.
 *
 * DRAIN: satisfied by a recorded standing authorization OR a fresh approval.
 * ESCALATED: a standing authorization does NOT satisfy it — a fresh per-merge
 * operator approval is required.
 *
 * @returns {{ authorized: boolean, via: string|null, matchKind: "head"|"patch_id"|null, reason: string|null }}
 */
export function resolveMergeApprovalDecision({ mergeClass, standingAuthorized = false, freshApproval = null }: {
  mergeClass?: string;
  standingAuthorized?: boolean;
  freshApproval?: { satisfied?: boolean; via?: string | null; matchKind?: string | null; reason?: string | null } | null;
} = {}) {
  const fresh = freshApproval != null && freshApproval.satisfied === true;
  if (mergeClass === MERGE_CLASS.ESCALATED) {
    if (fresh) return { authorized: true, via: freshApproval.via, matchKind: freshApproval.matchKind ?? null, reason: null };
    return {
      authorized: false,
      via: null,
      matchKind: null,
      reason: `escalated/stable-release merge requires a fresh per-merge operator approval; a standing authorization does not satisfy it${freshApproval?.reason ? ` (${freshApproval.reason})` : ""}`,
    };
  }
  if (standingAuthorized === true) return { authorized: true, via: "standing_authorization", matchKind: null, reason: null };
  if (fresh) return { authorized: true, via: freshApproval.via, matchKind: freshApproval.matchKind ?? null, reason: null };
  return {
    authorized: false,
    via: null,
    matchKind: null,
    reason: `drain merge requires a recorded standing authorization or a fresh operator approval${freshApproval?.reason ? ` (${freshApproval.reason})` : ""}`,
  };
}

/**
 * Resolve CI-green from a `gh pr view --json statusCheckRollup` payload.
 *
 * Delegates to the canonical loop-safe normalizer `deriveLoopCiStatusFromRollup`,
 * which EXCLUDES the loop-derived `gate-evidence` / `gate-evidence-runner` checks
 * (detect-checkpoint-evidence validates those separately, so a cancelled/failing
 * derived check must not block a merge whose real CI is green) and treats a
 * completed-but-no-conclusion or otherwise-unreadable entry as non-success.
 * Fails closed: only a real `success` is green; pending/failure/unavailable are
 * not. An empty or no-CI rollup normalizes to `none`, which is NOT green (a PR
 * with no visible CI does not auto-satisfy this precondition).
 */
export function resolveCiGreenFromRollup(rollup: unknown) {
  if (!Array.isArray(rollup)) return { green: false, reason: "CI status rollup unavailable" };
  const { status, excludedFailureDetails } = deriveLoopCiStatusFromRollup(rollup);
  if (status === "success") return { green: true, reason: null };
  return {
    green: false,
    reason: `CI is not green on the current head (status=${status})`,
    ...(Array.isArray(excludedFailureDetails) && excludedFailureDetails.length > 0 ? { excludedFailureDetails } : {}),
  };
}

/**
 * Aggregate every merge precondition into one fail-closed verdict, naming the
 * specific failing precondition(s). The CLI resolves the live facts and passes
 * them in; this stays pure so each branch is unit-testable.
 *
 * @returns {{ ok: boolean, failures: Array<{ precondition: string, reason: string }>, mergeClass: string, approvalVia: string|null, approvalMatch: "head"|"patch_id"|null }}
 */
export function evaluateMergePreconditions({
  humanApprovedBy,
  mergeable = null,
  mergeStateStatus = null,
  ciGreen = null,
  title = null,
  gateEvidence = null,
  sizeOutcome = null,
  // Default null (not false): a missing/absent T1 signal must reach
  // resolveSizeBudgetHumanApprovalRequired as a non-boolean so it fails closed,
  // rather than being coerced to "T1 untouched".
  touchesT1 = null,
  unresolvedChangesRequestedCount = null,
  currentHeadSha = null,
  currentPatchId = null,
  reviews = [],
  comments = [],
  standingAuthorized = false,
  stableRelease = false,
  copilotAbsentReviewDisposition = null,
  copilotBodyDisposition = null,
  // Refusal reason when a Copilot review submitted after the current-head
  // verdict review sits on an earlier commit and is not converged (the latest
  // review decides); null otherwise.
  copilotLaterReviewRefusal = null,
  // Result of the shared retrospective-checkpoint evaluator, `{ checkpointState,
  // pendingRetrospectives }`. null means enforcement is off
  // (workflow.requireRetrospective unset/false): no precondition is evaluated.
  retrospective = null,
}: {
  humanApprovedBy?: string;
  mergeable?: string | null;
  mergeStateStatus?: string | null;
  ciGreen?: { green?: boolean; reason?: string | null } | null;
  title?: string | null;
  gateEvidence?: { ok?: boolean; failures?: string[] } | null;
  sizeOutcome?: string | null;
  touchesT1?: boolean | null;
  unresolvedChangesRequestedCount?: number | null;
  currentHeadSha?: string | null;
  currentPatchId?: string | null;
  reviews?: any[];
  comments?: any[];
  standingAuthorized?: boolean;
  stableRelease?: boolean;
  copilotAbsentReviewDisposition?: { kind?: string; headSha?: string } | null;
  copilotBodyDisposition?: { headSha?: string; reviewId?: unknown } | null;
  copilotLaterReviewRefusal?: string | null;
  retrospective?: { pendingRetrospectives?: { pr?: unknown; mergeCommit?: unknown; reason?: string }[]; recordedState?: string } | null;
} = {}) {
  const failures: { precondition: string; reason: string | null }[] = [];

  if (retrospective !== null) {
    const pending = retrospective?.pendingRetrospectives;
    if (!Array.isArray(pending)) {
      failures.push({ precondition: "retrospective_checkpoint", reason: "retrospective checkpoint evaluation returned no pendingRetrospectives list; cannot verify the earlier merge's retrospective" });
    } else if (pending.length > 0) {
      const named = pending.map((entry) => (
        Number.isInteger(entry?.pr) && typeof entry?.mergeCommit === "string" && entry.mergeCommit.length > 0
          ? `PR #${entry.pr} (merge commit ${entry.mergeCommit})`
          : `an unidentified earlier merge (reason ${entry?.reason ?? "unknown"}, recorded checkpoint state ${retrospective.recordedState ?? "unknown"})`
      ));
      // The lookup of newer merges failed: there may be nothing to discharge, so a second read decides.
      const again = pending.some((entry) => entry?.reason === "ancestry_or_association_unverifiable") ? "; the lookup of newer merges failed, so run merge-pr --check again" : "";
      failures.push({ precondition: "retrospective_checkpoint", reason: `earlier merge has no complete or skipped retrospective checkpoint: ${named.join("; ")}; run the retrospective or record its discharge before merging${again}` });
    }
  }

  if (!isValidGithubLogin(humanApprovedBy)) {
    failures.push({ precondition: "human_approver", reason: "--human-approved-by must be a real GitHub login (not empty, a boolean, or free text)" });
  }

  const mergeability = classifyMergeability({
    mergeable,
    mergeStateStatus: typeof mergeStateStatus === "string" ? mergeStateStatus.toUpperCase() : null,
  });
  if (mergeable !== "MERGEABLE" || mergeability === "conflict" || mergeability === "unknown") {
    failures.push({ precondition: "mergeable", reason: `PR is not conflict-free with base (mergeable=${mergeable ?? "unknown"}, mergeStateStatus=${mergeStateStatus ?? "unknown"}); expected mergeable=MERGEABLE` });
  }

  // Fail closed on anything but an explicit { green: true } — a `false`, null, or
  // malformed ciGreen must NOT slip past this fail-closed aggregate.
  if (!ciGreen || ciGreen.green !== true) {
    failures.push({ precondition: "ci_green", reason: (ciGreen && ciGreen.reason) ? ciGreen.reason : "CI status could not be resolved for the current head" });
  }

  // findBlockingTitleMarkers returns [] for a non-string title, so an absent or
  // malformed title payload would silently pass this fail-closed gate — refuse it.
  if (typeof title !== "string" || title.trim().length === 0) {
    failures.push({ precondition: "title_markers", reason: "PR title is missing or unreadable; cannot verify it is free of merge-blocking markers" });
  } else {
    const titleMarkers = findBlockingTitleMarkers(title);
    if (titleMarkers.length > 0) {
      failures.push({ precondition: "title_markers", reason: `PR title carries merge-blocking marker(s): ${titleMarkers.join(", ")}` });
    }
  }

  if (!gateEvidence || gateEvidence.ok !== true) {
    const reason = gateEvidence && Array.isArray(gateEvidence.failures) && gateEvidence.failures.length > 0
      ? gateEvidence.failures.join("; ")
      : "draft_gate / current-head pre_approval_gate evidence is missing or unverified";
    failures.push({ precondition: "gate_evidence", reason });
  }

  // Computed once, ahead of the size gate, so both preconditions draw "valid
  // human approval" from the one shared resolver instead of two divergent
  // checks (verifyFreshHumanApproval already owns the comment token, head
  // pinning, and bot exclusion; the size gate no longer re-derives it from
  // reviewDecision alone).
  const freshApproval = verifyFreshHumanApproval({ approvedBy: humanApprovedBy, currentHeadSha, currentPatchId, reviews, comments });

  if (resolveSizeBudgetHumanApprovalRequired({ sizeOutcome, touchesT1, humanApprovalSatisfied: freshApproval.satisfied, unresolvedChangesRequestedCount }) === true) {
    failures.push({ precondition: "size_budget_human_approval", reason: "size-budget requires a human APPROVED review OR a head-pinned \"approve merge <headSha>\" operator comment (or an \"approve merge <sha> patch-id <patch-id>\" comment matching the current diff), with zero unresolved CHANGES_REQUESTED, for this escalated/T1 PR; under Claude Code the operator answers the approval question (MERGE-ASK-APPROVAL)" });
  }

  // Copilot-convergence precondition: refuse a current-head Copilot non-approval
  // body disposition, mirroring the loop's copilotBodyFeedbackUnresolved.
  // A trusted copilot-body-disposition record resolved for the current head
  // (`{ headSha, reviewId, ... }`) clears a current-head finding, as it does
  // at gate entry, only when it names the review that raised the finding.
  const copilotConvergence = evaluateCopilotConvergence({ currentHeadSha, reviews, absentReviewDisposition: copilotAbsentReviewDisposition });
  const head = typeof currentHeadSha === "string" ? currentHeadSha.trim().toLowerCase() : "";
  const bodyCleared = copilotConvergence.state === COPILOT_CONVERGENCE_STATE.CURRENT_HEAD_FINDINGS
    && head.length > 0
    && typeof copilotBodyDisposition?.headSha === "string" && copilotBodyDisposition.headSha.toLowerCase() === head
    // The record clears only the review that raised the current-head finding.
    && copilotConvergence.reviewId !== null
    && String(copilotBodyDisposition.reviewId) === copilotConvergence.reviewId;
  if (!copilotConvergence.ok && !bodyCleared) {
    failures.push({ precondition: "copilot_convergence", reason: copilotConvergence.reason });
  } else if (typeof copilotLaterReviewRefusal === "string") {
    failures.push({ precondition: "copilot_convergence", reason: copilotLaterReviewRefusal });
  }

  const mergeClass = resolveMergeClass({ sizeOutcome, touchesT1, stableRelease });
  const decision = resolveMergeApprovalDecision({ mergeClass, standingAuthorized, freshApproval });
  if (!decision.authorized) {
    failures.push({ precondition: "merge_approval", reason: decision.reason });
  }

  return {
    ok: failures.length === 0,
    failures,
    mergeClass,
    approvalVia: decision.authorized ? decision.via : null,
    // "head" | "patch_id" for a fresh approval; null for standing authorization or none.
    approvalMatch: decision.authorized && (decision.via === "comment_marker" || decision.via === "approved_review") ? (decision.matchKind ?? null) : null,
    // Audit trace: which convergence state applied and what settled it (the
    // current-head review disposition, or the sanctioned disposition kind when
    // no current-head review exists), so a merge on a conductor-overridable 🔵
    // or without a current-head review is recorded, never invisible.
    copilotConvergenceState: copilotConvergence.state,
    copilotDisposition: copilotConvergence.disposition,
    copilotBodyDisposition: bodyCleared ? copilotBodyDisposition : null,
  };
}

type MergeVerdict = ReturnType<typeof evaluateMergePreconditions>;

function describeApproval({ verdict, headSha, patchId = null, sizeClass }: { verdict: MergeVerdict; headSha: string; patchId?: string | null; sizeClass?: string | null }) {
  const viaPath: Record<string, string> = { standing_authorization: "standing_authorization", approved_review: "human_review", comment_marker: "comment_marker" };
  // A null `approvalVia` finds no key and takes the default.
  const approvalPath = viaPath[verdict.approvalVia as string] ?? "comment_marker";
  return {
    mergeClass: verdict.mergeClass,
    approvalPath,
    approveMergeLine: approvalPath === "comment_marker" ? `approve merge ${headSha}${patchId ? ` patch-id ${patchId}` : ""}` : null,
    sizeClass: sizeClass ?? null,
  };
}

export function projectMergeApproval({
  verdict, askApproval, currentHeadSha, currentPatchId, evidence, evidenceHeadMismatch,
  stableRelease, unresolvedChangesRequestedCount, humanMergeOnly,
}: {
  // The verdict comes from evaluateMergePreconditions; `evidence` is parsed gh output.
  verdict: MergeVerdict;
  askApproval: { codexRecovery?: string | null; refusals: string[] };
  currentHeadSha: string;
  currentPatchId?: string | null;
  evidence: any;
  evidenceHeadMismatch?: boolean;
  stableRelease?: boolean;
  unresolvedChangesRequestedCount?: number | null;
  humanMergeOnly?: boolean;
}) {
  // Unreadable evidence, or evidence for another head, has no size outcome for this head: sizeClass is unknown, and so is mergeClass unless a stable release forces escalated.
  const approval = {
    ...describeApproval({ verdict, headSha: currentHeadSha, patchId: currentPatchId, sizeClass: evidence.sizeOutcome }),
    ...(askApproval.codexRecovery
      ? { approveMergeLine: null, ...(verdict.approvalVia === null ? { approvalPath: null } : {}) }
      : {}),
    // A missing size outcome or a missing T1 fact also leaves the class unknown, and the approval path with it: nothing is confirmed as standing_authorization or drain.
    ...(evidenceHeadMismatch || !evidence.sizeOutcome || typeof evidence.touchesT1 !== "boolean"
      ? { sizeClass: null, ...(stableRelease === true ? {} : { mergeClass: null, approvalPath: null, approveMergeLine: null }) }
      : {}),
  };
  const reportCodexRecovery = askApproval.codexRecovery && verdict.failures.some(({ precondition, reason }) =>
    precondition === "merge_approval"
    || (precondition === "size_budget_human_approval" && unresolvedChangesRequestedCount === 0)
    // The `&&` above checked codexRecovery. A gate_evidence reason is always a string.
    || (precondition === "gate_evidence" && reason!.includes(askApproval.codexRecovery!)));
  const codexApproval = reportCodexRecovery
    // reportCodexRecovery is truthy only with a codexRecovery text.
    ? consolidateSignedApprovalRecovery(verdict.failures, askApproval.codexRecovery!, askApproval.refusals)
    : null;
  const eligibleDrain = approval.mergeClass === MERGE_CLASS.DRAIN && !humanMergeOnly;
  // The added key is part of the report shape.
  if (codexApproval) (approval as { codexRecovery?: string }).codexRecovery = eligibleDrain
    ? `If no recorded standing authorization applies, follow the fresh approval procedure. ${codexApproval.recovery}`
    : codexApproval.recovery;
  const preconditionFailures = codexApproval?.failures ?? verdict.failures;
  const failures = preconditionFailures.map((f) => ({
    ...f,
    ...(askApproval.codexRecovery && (f.precondition === "merge_approval" || f.precondition === "size_budget_human_approval")
      ? { reason: f.precondition === "merge_approval" ? (eligibleDrain ? "The drain needs recorded standing authorization or fresh approval." : "The merge requires fresh approval.") : signedSizeApprovalBlocker(unresolvedChangesRequestedCount as number) } // a missing count compares false, the approval text
      : askApproval.refusals.length > 0 && (f.precondition === "merge_approval" || f.precondition === "size_budget_human_approval")
      ? { reason: `${f.reason}. ${askApproval.refusals.join(" ")}` }
      : {}),
    // approval.mergeClass is null when the class is unknown, so an unreadable or mismatched evidence gets no hint.
    ...(f.precondition === "merge_approval" && eligibleDrain
      ? { recovery: "Only when a standing merge authorization is recorded for this repo in an accepted decision record (see Recorded standing authorization in skills/docs/merge-preconditions.md): re-run merge-pr with --standing-authorization. Otherwise the operator gives a fresh per-merge approval (MERGE-ASK-APPROVAL)." }
      : {}),
  }));
  return { approval, failures };
}

function consolidateSignedApprovalRecovery(failures: MergeVerdict["failures"], recovery: string, refusals: string[]) {
  const details = [...new Set([recovery, ...refusals])];
  return {
    recovery: details.join(" "),
    failures: failures.map((failure) => failure.precondition === "gate_evidence"
      // A gate_evidence reason is always a string.
      ? { ...failure, reason: details.reduce((reason, detail) => reason.replaceAll(` ${detail}`, ""), failure.reason!) }
      : failure),
  };
}
