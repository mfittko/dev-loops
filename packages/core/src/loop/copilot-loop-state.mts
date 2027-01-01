/**
 * Deterministic state machine for the async Copilot review/fix loop.
 *
 * The state machine owns workflow control. Agent judgment (accept/defer a
 * comment, confirm a fix, decide on another Copilot pass) enters as an explicit
 * bounded input (agentFixStatus), never as hidden orchestration behavior.
 */

import { deriveLoopCiStatusFromRollup } from "./copilot-ci-status.mts";
import { summarizeCopilotReviews } from "../github/copilot-helpers.mts";

/** Stable state name constants for the async Copilot review/fix loop. */
export const STATE = Object.freeze({
  /** No open PR exists for the current work. */
  NO_PR: "no_pr",
  /** PR exists but is in draft state. */
  PR_DRAFT: "pr_draft",
  /** PR is ready-for-review; no Copilot review has been requested or received yet. */
  PR_READY_NO_FEEDBACK: "pr_ready_no_feedback",
  /** Copilot review was requested and is in requested_reviewers; waiting for review activity. */
  WAITING_FOR_COPILOT_REVIEW: "waiting_for_copilot_review",
  /** Unresolved review threads exist that require a fix and/or reply/resolve action. */
  UNRESOLVED_FEEDBACK_PRESENT: "unresolved_feedback_present",
  /**
   * Agent has applied a fix; unresolved threads still exist on GitHub and need
   * reply/resolve before another Copilot pass or re-request is appropriate.
   */
  ALREADY_FIXED_NEEDS_REPLY_RESOLVE: "already_fixed_needs_reply_resolve",
  /**
   * All threads are resolved; Copilot has reviewed at least once and is not
   * currently requested. Ready to re-request a new Copilot pass or confirm done.
   */
  READY_TO_REREQUEST_REVIEW: "ready_to_rerequest_review",
  /**
   * Low-signal heuristic stopped the re-request loop. Round count exceeded
   * threshold with only minimal actionable feedback per round.
   */
  LOW_SIGNAL_CONVERGED: "low_signal_converged",
  /**
   * Copilot review request returned `unavailable`. Must stop/report.
   * Do not sleep or watch as if review were requested.
   */
  REVIEW_REQUEST_UNAVAILABLE: "review_request_unavailable",
  /** CI checks are in progress or no usable CI readiness signal exists yet; wait before proceeding. */
  WAITING_FOR_CI: "waiting_for_ci",
  /**
   * An unexpected failure occurred (bad review-request result, CI failure, etc.)
   * that requires user decision before the loop can continue.
   */
  BLOCKED_NEEDS_USER_DECISION: "blocked_needs_user_decision",
  /** PR has been merged or closed. Loop is complete. */
  DONE: "done",
  /** Round cap reached with unresolved threads or failing CI; explicit stop. */
  ROUND_CAP_REACHED: "round_cap_reached",
  /** Round cap reached with clean threads and green CI; eligible for pre_approval_gate fallback. */
  ROUND_CAP_CLEAN_FALLBACK: "round_cap_clean_fallback",
  /** Internal tooling only PR; Copilot external review skipped, proceed directly to pre_approval_gate. */
  INTERNAL_TOOLING_DIRECT_GATE: "internal_tooling_direct_gate",
  /** Copilot accepted review requests that never became observable; proceed to pre_approval_gate without Copilot. */
  COPILOT_UNAVAILABLE: "copilot_unavailable",
});

/** Stable high-level loop dispositions for completion vs follow-up decisions. */
export const DISPOSITION = Object.freeze({
  PENDING: "pending",
  UNRESOLVED_FEEDBACK: "unresolved_feedback",
  CLEAN_CONVERGED: "clean_converged",
  BLOCKED: "blocked",
  ACTION_REQUIRED: "action_required",
  DONE: "done",
  /** Internal tooling only: Copilot skipped, ready for pre_approval_gate. */
  DIRECT_GATE: "direct_gate",
});

/**
 * Legal transitions for each state. The agent layer selects among allowed
 * transitions; the state machine enforces the graph.
 */
export const TRANSITIONS = Object.freeze({
  [STATE.NO_PR]: [],
  [STATE.PR_DRAFT]: [STATE.PR_READY_NO_FEEDBACK],
  [STATE.PR_READY_NO_FEEDBACK]: [STATE.WAITING_FOR_COPILOT_REVIEW],
  [STATE.WAITING_FOR_COPILOT_REVIEW]: [
    STATE.UNRESOLVED_FEEDBACK_PRESENT,
    STATE.READY_TO_REREQUEST_REVIEW,
    STATE.WAITING_FOR_CI,
  ],
  [STATE.UNRESOLVED_FEEDBACK_PRESENT]: [
    STATE.ALREADY_FIXED_NEEDS_REPLY_RESOLVE,
    STATE.UNRESOLVED_FEEDBACK_PRESENT,
  ],
  [STATE.ALREADY_FIXED_NEEDS_REPLY_RESOLVE]: [
    STATE.READY_TO_REREQUEST_REVIEW,
  ],
  [STATE.READY_TO_REREQUEST_REVIEW]: [
    STATE.WAITING_FOR_COPILOT_REVIEW,
    STATE.REVIEW_REQUEST_UNAVAILABLE,
    STATE.DONE,
  ],
  [STATE.REVIEW_REQUEST_UNAVAILABLE]: [],
  [STATE.WAITING_FOR_CI]: [
    STATE.PR_READY_NO_FEEDBACK,
    STATE.READY_TO_REREQUEST_REVIEW,
    STATE.BLOCKED_NEEDS_USER_DECISION,
  ],
  [STATE.BLOCKED_NEEDS_USER_DECISION]: [],
  [STATE.DONE]: [],
  [STATE.LOW_SIGNAL_CONVERGED]: [],
  [STATE.ROUND_CAP_REACHED]: [],
  [STATE.ROUND_CAP_CLEAN_FALLBACK]: [],
  [STATE.INTERNAL_TOOLING_DIRECT_GATE]: [STATE.DONE],
  [STATE.COPILOT_UNAVAILABLE]: [],
});

const row = (routerClass: string, safePoint: string, lifecyclePhase: string, nextAction: string) =>
  Object.freeze({ nextAction, routerClass, safePoint, lifecyclePhase });

/**
 * One row per state. Readers take one column:
 * - nextAction: NEXT_ACTIONS below
 * - routerClass: conductor-routing.mts guards
 * - safePoint: steering.mts classifySafePoint
 * - lifecyclePhase: lifecycle-state.mts
 */
export const STATE_TABLE = Object.freeze({
  [STATE.NO_PR]: row("no_pr", "terminal", "implementation", "Open a draft PR from your own branch"),
  [STATE.PR_DRAFT]: row("draft", "next_point", "implementation", "Move the PR from draft to ready-for-review"),
  [STATE.PR_READY_NO_FEEDBACK]: row("weak_active", "immediate", "draft_gate", "Request Copilot review via scripts/github/request-copilot-review.mjs"),
  [STATE.WAITING_FOR_COPILOT_REVIEW]: row("review_wait", "immediate", "feedback_resolution", "Wait for Copilot review via scripts/github/probe-copilot-review.mjs"),
  [STATE.UNRESOLVED_FEEDBACK_PRESENT]: row("strong_active", "next_point", "feedback_resolution", "Address unresolved review feedback, then reply to and resolve each thread on GitHub"),
  [STATE.ALREADY_FIXED_NEEDS_REPLY_RESOLVE]: row("strong_active", "next_point", "feedback_resolution", "Reply to and resolve addressed threads on GitHub via scripts/github/reply-resolve-review-thread.mjs before re-requesting review"),
  [STATE.READY_TO_REREQUEST_REVIEW]: row("weak_active", "immediate", "feedback_resolution", "Re-request Copilot review via scripts/github/request-copilot-review.mjs only after smallest honest local validation is green and no known fixable CI-red state remains, or confirm the PR is done"),
  [STATE.LOW_SIGNAL_CONVERGED]: row("weak_active", "immediate", "pre_approval_gate", "Low-signal heuristic stopped re-request loop: round count exceeded threshold with only minimal actionable feedback; treat as converged"),
  [STATE.REVIEW_REQUEST_UNAVAILABLE]: row("review_unavailable", "terminal", "feedback_resolution", "Report that Copilot review is unavailable and stop; do not sleep or watch as if review were requested"),
  [STATE.WAITING_FOR_CI]: row("wait", "immediate", "feedback_resolution", "Wait for CI checks to complete or become available"),
  [STATE.BLOCKED_NEEDS_USER_DECISION]: row("blocked", "terminal", "feedback_resolution", "Report the blocked state to the user and stop; do not proceed without explicit authorization"),
  [STATE.DONE]: row("done", "terminal", "merge", "Loop is complete; confirm merge-readiness or close"),
  [STATE.ROUND_CAP_REACHED]: row("weak_active", "immediate", "feedback_resolution", "Copilot review round limit reached with unresolved threads or failing CI; request no further Copilot review and follow the next action of `loop gate-coordination`"),
  [STATE.ROUND_CAP_CLEAN_FALLBACK]: row("weak_active", "immediate", "pre_approval_gate", "Round cap reached with clean PR; continue to pre_approval_gate instead of re-requesting Copilot review"),
  [STATE.INTERNAL_TOOLING_DIRECT_GATE]: row("weak_active", "immediate", "pre_approval_gate", "Internal tooling PR — Copilot external review suppressed; run pre_approval_gate directly"),
  [STATE.COPILOT_UNAVAILABLE]: row("weak_active", "immediate", "pre_approval_gate", "Copilot review requests were never observable (request_not_observable); continue to pre_approval_gate without Copilot review"),
});

/** The table row of a state, or null for a string that is no state. */
export function copilotStateRow(state: unknown) {
  // `hasOwn` is the check for the cast.
  return typeof state === "string" && Object.hasOwn(STATE_TABLE, state) ? STATE_TABLE[state as keyof typeof STATE_TABLE] : null;
}

/** Recommended next action for each state. */
export const NEXT_ACTIONS = Object.freeze(
  Object.fromEntries(Object.entries(STATE_TABLE).map(([state, { nextAction }]) => [state, nextAction])),
);

/**
 * Classify GitHub's mergeability facts. The values are matched as given, so each
 * caller keeps its own normalization and its own policy on the result. "clean"
 * needs mergeable MERGEABLE; a null or unrecognized status keeps it "clean".
 * Without MERGEABLE and with no other match the result is "unknown".
 *
 * @param {{ mergeable?: string|null, mergeStateStatus?: string|null }} [facts]
 * @returns {"conflict"|"behind"|"blocked"|"unknown"|"clean"}
 */
export function classifyMergeability({ mergeable = null, mergeStateStatus = null }: { mergeable?: string | null; mergeStateStatus?: string | null } = {}): "conflict" | "behind" | "blocked" | "unknown" | "clean" {
  if (mergeable === "CONFLICTING" || mergeStateStatus === "DIRTY") return "conflict";
  if (mergeStateStatus === "BEHIND") return "behind";
  if (mergeStateStatus === "BLOCKED") return "blocked";
  if (mergeable === "UNKNOWN" || mergeStateStatus === "UNKNOWN") return "unknown";
  return mergeable === "MERGEABLE" ? "clean" : "unknown";
}

const SAME_HEAD_CLEAN_CONVERGED_NEXT_ACTION = "Current head already has a clean submitted Copilot review; suppress automatic same-head re-request unless a meaningful remediation event occurs, or explicitly request another Copilot pass";

/**
 * Canonical snapshot request-status enum (single source of truth). Any request
 * outcome plumbed into the shared loop contract MUST normalize to one of these;
 * richer request-tool outcomes (round_cap_reached, suppressed_*, etc.) collapse
 * to "none" here because they mean "no active Copilot request is in flight".
 */
export const VALID_REVIEW_REQUEST_STATUSES = new Set(["requested", "already-requested", "unavailable", "none", "failed"]);

/**
 * Collapse an arbitrary request-tool outcome to the canonical snapshot
 * request-status enum. Unrecognized statuses (round cap / suppression
 * diagnostics) map to "none" so they never leak into the shared contract.
 *
 * @param {string|undefined} status
 * @returns {string} a member of VALID_REVIEW_REQUEST_STATUSES
 */
export function toSharedRequestStatus(status: string | undefined): string {
  // `has` is the check for the casts.
  return VALID_REVIEW_REQUEST_STATUSES.has(status as string) ? status as string : "none";
}
const VALID_CI_STATUSES = new Set(["success", "failure", "pending", "none", "crediblyGreen"]);
const ACTIVE_REQUEST_STATUSES = new Set(["requested", "already-requested"]);

function isWaitingCiStatus(status: string) {
  return status === "pending" || status === "none";
}

function isBlockedCiStatus(status: string) {
  return status === "failure";
}

/**
 * Single source of truth for whether the Copilot review round cap has been
 * reached. Every caller that needs the "cap reached" boolean MUST call this
 * rather than re-derive `copilotReviewRoundCount >= maxCopilotRounds`, so no two
 * callers disagree at the cap boundary.
 *
 * `copilotReviewRoundCount` counts COMPLETED rounds, so `>=` means every
 * permitted round has already happened. `maxCopilotRounds` of `null`/`0`/
 * non-number means the cap does not apply (unlimited or disabled).
 *
 * @param {object} params
 * @param {number} params.copilotReviewRoundCount
 * @param {number|null} [params.maxCopilotRounds]
 * @returns {boolean}
 */
export function isCopilotRoundCapReached({ copilotReviewRoundCount, maxCopilotRounds }: { copilotReviewRoundCount?: number | null; maxCopilotRounds?: number | null }): boolean {
  return typeof maxCopilotRounds === "number" && maxCopilotRounds > 0
    && typeof copilotReviewRoundCount === "number"
    && copilotReviewRoundCount >= maxCopilotRounds;
}

export function normalizeCiStatus(rollup: unknown) {
  return deriveLoopCiStatusFromRollup(rollup).status;
}

export function buildSnapshotFromPrFacts({
  prData,
  prNumber,
  copilotReviewRequestStatus = "none",
  copilotReviewPresent = false,
  copilotReviewOnCurrentHead = false,
  unresolvedThreadCount = 0,
  actionableThreadCount = 0,
  copilotReviewRoundCount = 0,
  ciStatus,
  lastCopilotRoundMaxSignal = null,
  failureDetails = [],
  excludedFailureDetails,
  copilotBodyFeedbackUnresolved = false,
  copilotPriorHeadBodyFeedbackUnresolved = false,
  // summarizeCopilotReviews(...).errorReviewCountOnCurrentHead, so the count
  // reads the same draft-gate-reset-filtered set as the other Copilot facts.
  // Omitted, it is counted over the unfiltered reviews.
  copilotErrorReviewCountOnCurrentHead,
  copilotRequestNotObservable = false,
}: {
  prData?: any;
  prNumber?: number | null;
  copilotReviewRequestStatus?: string;
  copilotReviewPresent?: boolean;
  copilotReviewOnCurrentHead?: boolean;
  unresolvedThreadCount?: number;
  actionableThreadCount?: number;
  copilotReviewRoundCount?: number;
  ciStatus?: string | null;
  lastCopilotRoundMaxSignal?: string | null;
  failureDetails?: string[];
  excludedFailureDetails?: string[];
  copilotBodyFeedbackUnresolved?: boolean;
  copilotPriorHeadBodyFeedbackUnresolved?: boolean;
  copilotErrorReviewCountOnCurrentHead?: number;
  copilotRequestNotObservable?: boolean | "not read";
}) {
  const prState = typeof prData?.state === "string" ? prData.state.toUpperCase() : "OPEN";
  const prMerged = prState === "MERGED";
  const prClosed = prState === "CLOSED";
  // Default derivation excludes the loop's own gate-evidence check so a caller
  // that never threads an explicit ciStatus (e.g. gate-coordination detection)
  // still never treats it as a blocking CI failure.
  const rollupDerivation = deriveLoopCiStatusFromRollup(prData?.statusCheckRollup);
  const currentHeadSha = typeof prData?.headRefOid === "string" && prData.headRefOid.trim().length > 0
    ? prData.headRefOid.trim()
    : null;

  return normalizeSnapshot({
    prExists: true,
    copilotErrorReviewCountOnCurrentHead: copilotErrorReviewCountOnCurrentHead
      ?? summarizeCopilotReviews(prData?.reviews, { headSha: currentHeadSha }).errorReviewCountOnCurrentHead,
    prNumber: typeof prData?.number === "number" ? prData.number : prNumber,
    prDraft: Boolean(prData?.isDraft),
    prMerged,
    prClosed,
    currentHeadSha,
    copilotReviewRequestStatus,
    copilotReviewPresent,
    copilotReviewOnCurrentHead,
    unresolvedThreadCount,
    actionableThreadCount,
    copilotReviewRoundCount,
    lastCopilotRoundMaxSignal,
    ciStatus: ciStatus ?? rollupDerivation.status,
    failureDetails,
    excludedFailureDetails: excludedFailureDetails ?? rollupDerivation.excludedFailureDetails,
    copilotBodyFeedbackUnresolved,
    copilotPriorHeadBodyFeedbackUnresolved,
    copilotRequestNotObservable,
  });
}

function isAutoRerequestEligible(snapshot: ReturnType<typeof normalizeSnapshot>, state: string) {
  if (state !== STATE.READY_TO_REREQUEST_REVIEW) return false;
  // A fresh submitted Copilot review on the current head with no unresolved feedback
  // is converged for that head on the automatic path. Auto re-request eligibility
  // re-opens only when the head advances (i.e. review is no longer on current head).
  return !snapshot.copilotReviewOnCurrentHead;
}

const VALID_SIGNAL_LEVELS = new Set(["high", "mid", "low"]);

/**
 * Normalize a raw snapshot object into a validated, canonical snapshot.
 * Unknown or invalid field values are replaced with safe defaults. Throws if
 * `raw` is not a non-null object.
 *
 * Non-obvious field semantics:
 * - copilotReviewOnCurrentHead: a submitted (non-PENDING) Copilot review exists
 *     for the current head. This alone does NOT prove the current-head
 *     review-request lifecycle is settled; callers must still check request-state.
 * - copilotReviewRoundCount: COMPLETED Copilot review rounds observed on the PR.
 * - agentFixStatus: agent-provided input; "applied" when code has been fixed.
 * - failureDetails vs excludedFailureDetails: visible failing check-runs vs
 *     check-runs filtered out by the PR-visibility intersection.
 *
 * @param {object} raw - raw snapshot input
 * @returns {object} normalized snapshot
 */
export function normalizeSnapshot(raw: any) {
  if (!raw || typeof raw !== "object") {
    throw new Error("Snapshot must be a non-null object");
  }

  const prExists = Boolean(raw.prExists);

  const copilotReviewOnCurrentHead = Boolean(raw.copilotReviewOnCurrentHead);

  return {
    prExists,
    prNumber: prExists && typeof raw.prNumber === "number" && raw.prNumber > 0
      ? Math.floor(raw.prNumber)
      : null,
    prDraft: Boolean(raw.prDraft),
    prMerged: Boolean(raw.prMerged),
    prClosed: Boolean(raw.prClosed),
    currentHeadSha: typeof raw.currentHeadSha === "string" && raw.currentHeadSha.trim().length > 0
      ? raw.currentHeadSha.trim()
      : null,
    copilotReviewRequestStatus: VALID_REVIEW_REQUEST_STATUSES.has(raw.copilotReviewRequestStatus)
      ? raw.copilotReviewRequestStatus
      : "none",
    copilotReviewPresent: Boolean(raw.copilotReviewPresent) || copilotReviewOnCurrentHead,
    copilotReviewOnCurrentHead,
    unresolvedThreadCount: typeof raw.unresolvedThreadCount === "number" && raw.unresolvedThreadCount >= 0
      ? Math.floor(raw.unresolvedThreadCount)
      : 0,
    actionableThreadCount: typeof raw.actionableThreadCount === "number" && raw.actionableThreadCount >= 0
      ? Math.floor(raw.actionableThreadCount)
      : 0,
    copilotReviewRoundCount: typeof raw.copilotReviewRoundCount === "number" && raw.copilotReviewRoundCount >= 0
      ? Math.floor(raw.copilotReviewRoundCount)
      : 0,
    ciStatus: VALID_CI_STATUSES.has(raw.ciStatus) ? raw.ciStatus : "none",
    lastCopilotRoundMaxSignal: VALID_SIGNAL_LEVELS.has(raw.lastCopilotRoundMaxSignal) ? raw.lastCopilotRoundMaxSignal : null,
    agentFixStatus: raw.agentFixStatus === "applied" ? "applied" : null,
    failureDetails: Array.isArray(raw.failureDetails) ? raw.failureDetails : [],
    excludedFailureDetails: Array.isArray(raw.excludedFailureDetails) ? raw.excludedFailureDetails : [],
    copilotBodyFeedbackUnresolved: Boolean(raw.copilotBodyFeedbackUnresolved),
    // A body-only changes-recommended/unrecognized latest Copilot review on an
    // earlier head with no trusted disposition record. Consumed only at the
    // round cap, where no fresh Copilot review can supersede it.
    copilotPriorHeadBodyFeedbackUnresolved: Boolean(raw.copilotPriorHeadBodyFeedbackUnresolved),
    // The durable request record reached its threshold: Copilot accepted
    // requests on this head that never became observable.
    // Only true: a fact that was not read arrives as a string.
    copilotRequestNotObservable: raw.copilotRequestNotObservable === true,
    // Copilot error reviews on the current head (ADR 0114). One allows a
    // same-head re-request; two or more block for an operator decision.
    copilotErrorReviewCountOnCurrentHead: Number.isInteger(raw.copilotErrorReviewCountOnCurrentHead) && raw.copilotErrorReviewCountOnCurrentHead > 0
      ? raw.copilotErrorReviewCountOnCurrentHead
      : 0,
  };
}

/**
 * Return the post-request snapshot that drives the next wait-cycle
 * interpretation once a Copilot review request is issued or confirmed.
 *
 * A confirmed active request starts a new wait cycle for the current head, so
 * prior current-head clean-review convergence is cleared while whether a
 * submitted Copilot review was ever observed on the PR is preserved.
 *
 * @param {object} snapshot
 * @param {string} reviewRequestStatus
 * @returns {object}
 */
export function applyConfirmedReviewRequest(snapshot: unknown, reviewRequestStatus: string) {
  const s = normalizeSnapshot(snapshot);

  // The wrapper reports a Copilot-unavailable record (2 unobservable requests on the head) as this status.
  if (reviewRequestStatus === "copilot_unavailable") {
    return normalizeSnapshot({ ...s, copilotReviewRequestStatus: "none", copilotRequestNotObservable: true });
  }

  if (!ACTIVE_REQUEST_STATUSES.has(reviewRequestStatus)) {
    return normalizeSnapshot({ ...s, copilotReviewRequestStatus: reviewRequestStatus });
  }

  return normalizeSnapshot({
    ...s,
    copilotReviewRequestStatus: reviewRequestStatus,
    copilotReviewOnCurrentHead: false,
    copilotReviewPresent: s.copilotReviewPresent,
  });
}

/**
 * Interpret a loop-state snapshot into one current state, allowed next transitions,
 * and a recommended next action.
 *
 * Interpretation is deterministic: the same snapshot always yields the same result.
 * The function normalizes the snapshot before interpreting, so raw inputs are accepted.
 *
 * Key routing guarantees:
 * - unresolvedThreadCount > 0 always routes into fix/reply-resolve flow, never into wait
 * - "unavailable" or "failed" review-request status routes into stop/report states
 * - agentFixStatus "applied" distinguishes fix-needed from already-fixed-needs-reply/resolve
 * - Copilot review request still active (via requested_reviewers or a PENDING current-head Copilot review)
 *   routes into waiting_for_copilot_review until that request is conclusively settled for this head
 *
 * @param {object} snapshot - raw or normalized snapshot
 * @param {object} [refinementConfig] - optional refinement config with low-signal heuristic fields
 * @param {boolean} [refinementConfig.stopOnLowSignal]
 * @param {number} [refinementConfig.lowSignalRoundThreshold]
 * @param {number} [refinementConfig.lowSignalMaxComments]
 * @param {number} [refinementConfig.maxCopilotRounds]
 * @param {boolean} [refinementConfig.preApprovalRequireCi] - default true. When false,
 *   the pre-approval CI precondition is opted out, so a non-draft PR with a pending/none/failure
 *   CI verdict is not routed to waiting_for_ci / blocked_needs_user_decision (it is past the draft gate).
 * @returns {{
 *   state: string,
 *   allowedTransitions: string[],
 *   nextAction: string,
 *   autoRerequestEligible: boolean,
 *   sameHeadCleanConverged: boolean,
 *   roundCapCleanEligible: boolean,
 *   roundCapReopenEligible: boolean
 * }}
 */
export function interpretLoopState(snapshot: unknown, refinementConfig?: RefinementConfig) {
  const s = normalizeSnapshot(snapshot);

  // Pre-approval CI opt-out: when `gates.preApproval.requireCi` is false, the CI
  // verdict must not gate progression at the pre-approval boundary. A non-draft
  // PR is past the draft gate, so treat pending/none/failure CI as non-blocking
  // here (a repo with no CI is not routed to WAITING_FOR_CI /
  // BLOCKED_NEEDS_USER_DECISION). Default true preserves prior behavior.
  const preApprovalRequireCi = refinementConfig?.preApprovalRequireCi !== false;
  const ciBlocks = preApprovalRequireCi && isBlockedCiStatus(s.ciStatus);
  const ciWaits = preApprovalRequireCi && isWaitingCiStatus(s.ciStatus);

  let state;

  if (!s.prExists) {
    state = STATE.NO_PR;
  } else if (s.prMerged || s.prClosed) {
    state = STATE.DONE;
  } else if (s.prDraft) {
    state = STATE.PR_DRAFT;
  } else if (s.copilotReviewRequestStatus === "unavailable") {
    state = STATE.REVIEW_REQUEST_UNAVAILABLE;
  } else if (s.copilotReviewRequestStatus === "failed") {
    state = STATE.BLOCKED_NEEDS_USER_DECISION;
  } else if (
    s.copilotRequestNotObservable
    && s.copilotReviewRequestStatus === "none"
    && !s.copilotReviewOnCurrentHead
    && s.unresolvedThreadCount === 0
    && !s.copilotBodyFeedbackUnresolved
    && !s.copilotPriorHeadBodyFeedbackUnresolved
  ) {
    // A request that became observable (status requested, or a review on this
    // head) and any unresolved feedback take the normal round routing instead.
    state = STATE.COPILOT_UNAVAILABLE;
  }

  // Round-cap enforcement, gated before the fix/reply-resolve routing below.
  // copilotReviewRoundCount counts COMPLETED rounds, so at `>= maxRounds` every
  // permitted round is done and any lingering in-flight request is for a
  // forbidden over-cap round. Precedence at the cap:
  //   - clean PR (clean threads + green CI): ROUND_CAP_CLEAN_FALLBACK, even with
  //     a lingering in-flight request or an advanced head — no further round is
  //     permitted, so never re-open for re-request or wait on Copilot. Re-opening
  //     would dead-end at WAITING_FOR_COPILOT_REVIEW on a review that can never
  //     come. The pre_approval_gate (enforced elsewhere) reviews post-cap head
  //     changes, so this skips no review of new code.
  //   - not clean, no in-flight request: the Copilot loop ends at ROUND_CAP_REACHED.
  //   - not clean WITH an in-flight request: fall through to the normal
  //     fix/reply-resolve/wait routing below (no forced clean fallback).
  const maxRounds = refinementConfig?.maxCopilotRounds;
  const reviewInFlight = ACTIVE_REQUEST_STATUSES.has(s.copilotReviewRequestStatus);
  // Clean at the cap except for an earlier-head body-only finding. That finding
  // blocks the clean fallback, but a significant post-convergence change still
  // opens a new Copilot cycle, whose review supersedes it.
  let roundCapBlockedOnlyByPriorHeadBody = false;
  if (isCopilotRoundCapReached({ copilotReviewRoundCount: s.copilotReviewRoundCount, maxCopilotRounds: maxRounds })
      && state !== STATE.NO_PR && state !== STATE.DONE
      && state !== STATE.PR_DRAFT && state !== STATE.REVIEW_REQUEST_UNAVAILABLE
      && state !== STATE.BLOCKED_NEEDS_USER_DECISION) {
    const ciClean = s.ciStatus === "success" || s.ciStatus === "crediblyGreen" || !preApprovalRequireCi;
    const cleanCurrentHead = s.unresolvedThreadCount === 0 && !s.copilotBodyFeedbackUnresolved;
    const cleanThreads = cleanCurrentHead && !s.copilotPriorHeadBodyFeedbackUnresolved;
    roundCapBlockedOnlyByPriorHeadBody = cleanCurrentHead && ciClean && !cleanThreads && !reviewInFlight;
    if (cleanThreads && ciClean) {
      state = STATE.ROUND_CAP_CLEAN_FALLBACK;
    } else if (!reviewInFlight) {
      state = STATE.ROUND_CAP_REACHED;
    }
    // Not clean WITH an in-flight request: leave state undecided for the routing below.
  }

  // Unresolved feedback includes both inline review threads and a Copilot
  // review-body finding on the current head (a body-only "Changes recommended"
  // review with zero inline threads must not read as clean).
  const unresolvedFeedback = s.unresolvedThreadCount > 0 || s.copilotBodyFeedbackUnresolved;

  if (state === undefined) {
    if (unresolvedFeedback && s.agentFixStatus === "applied") {
      // Agent has fixed the code; threads still need reply/resolve on GitHub
      state = STATE.ALREADY_FIXED_NEEDS_REPLY_RESOLVE;
    } else if (unresolvedFeedback) {
      // Unresolved feedback exists — do not wait; enter fix/reply-resolve handling
      state = STATE.UNRESOLVED_FEEDBACK_PRESENT;
    } else if (ACTIVE_REQUEST_STATUSES.has(s.copilotReviewRequestStatus)) {
      // A current-head Copilot request is still active/pending and must settle before gate progression.
      state = STATE.WAITING_FOR_COPILOT_REVIEW;
    } else if (!s.copilotReviewOnCurrentHead && s.copilotErrorReviewCountOnCurrentHead >= 2) {
      // Copilot errored twice on this head with no real review: the one
      // same-head re-request is spent. The operator pushes a new head or
      // runs the request wrapper again (ADR 0114).
      state = STATE.BLOCKED_NEEDS_USER_DECISION;
    } else if (s.copilotReviewPresent) {
      // Copilot has reviewed at least once; all threads resolved. A later
      // body-only finding on an earlier commit outranks a clean current-head
      // review, and merge refuses on it. A re-request would stop at the
      // same-head clean suppression, so only a copilot-body-disposition record
      // naming that review clears it.
      if (ciBlocks || (s.copilotReviewOnCurrentHead && s.copilotPriorHeadBodyFeedbackUnresolved)) {
        state = STATE.BLOCKED_NEEDS_USER_DECISION;
      } else if (ciWaits) {
        state = STATE.WAITING_FOR_CI;
      } else {
        state = STATE.READY_TO_REREQUEST_REVIEW;
      }
    } else {
      // No Copilot review yet; not currently requested
      if (ciBlocks) {
        state = STATE.BLOCKED_NEEDS_USER_DECISION;
      } else if (ciWaits) {
        state = STATE.WAITING_FOR_CI;
      } else {
        state = STATE.PR_READY_NO_FEEDBACK;
      }
    }
  }


  // Low-signal heuristic: when configured and the last Copilot round signal
  // is anything but high (including null, no signal data), suppress re-request.
  const lowSignalApplied =
    refinementConfig?.stopOnLowSignal === true
    && state === STATE.READY_TO_REREQUEST_REVIEW
    && s.copilotReviewRoundCount > (refinementConfig.lowSignalRoundThreshold ?? 3)
    && s.actionableThreadCount <= (refinementConfig.lowSignalMaxComments ?? 2)
    && s.lastCopilotRoundMaxSignal !== "high";

  if (lowSignalApplied) {
    state = STATE.LOW_SIGNAL_CONVERGED;
  }

  const autoRerequestEligible = isAutoRerequestEligible(s, state);
  const sameHeadCleanConverged = state === STATE.READY_TO_REREQUEST_REVIEW
    && s.copilotReviewOnCurrentHead
    && s.unresolvedThreadCount === 0
    && s.actionableThreadCount === 0
    && !s.copilotBodyFeedbackUnresolved;

  let nextAction = NEXT_ACTIONS[state];
  if (sameHeadCleanConverged) {
    nextAction = SAME_HEAD_CLEAN_CONVERGED_NEXT_ACTION;
  }

  const roundCapCleanEligible = state === STATE.ROUND_CAP_CLEAN_FALLBACK;
  // Cap states where a significant post-convergence change reopens a Copilot cycle.
  const roundCapReopenEligible = roundCapCleanEligible
    || (state === STATE.ROUND_CAP_REACHED && roundCapBlockedOnlyByPriorHeadBody);

  return {
    state,
    allowedTransitions: [...TRANSITIONS[state]],
    nextAction,
    autoRerequestEligible,
    sameHeadCleanConverged,
    roundCapCleanEligible,
    roundCapReopenEligible,
    copilotUnavailableReason: state === STATE.COPILOT_UNAVAILABLE ? "request_not_observable" : null,
  };
}

/** The refinement settings that the interpretation reads. */
interface RefinementConfig {
  preApprovalRequireCi?: boolean;
  maxCopilotRounds?: number;
  stopOnLowSignal?: boolean;
  lowSignalRoundThreshold?: number;
  lowSignalMaxComments?: number;
}

/**
 * Reopen a Copilot cycle at the round cap after a significant post-convergence
 * change landed on a newer head (see `roundCapReopenEligible`).
 *
 * @param {object} interpretation - interpretLoopState() output
 * @returns {object} the interpretation routed to READY_TO_REREQUEST_REVIEW
 */
export function reopenRoundCapCycle(interpretation: ReturnType<typeof interpretLoopState>) {
  return {
    ...interpretation,
    state: STATE.READY_TO_REREQUEST_REVIEW,
    nextAction: NEXT_ACTIONS[STATE.READY_TO_REREQUEST_REVIEW],
    allowedTransitions: [...TRANSITIONS[STATE.READY_TO_REREQUEST_REVIEW]],
    autoRerequestEligible: true,
    roundCapCleanEligible: false,
    roundCapReopenEligible: false,
  };
}

/**
 * Classify a loop interpretation into a higher-level disposition and whether the
 * loop is terminal/stoppable for this head.
 *
 * @param {object} snapshotOrInterpretation - raw snapshot, normalized snapshot, or interpretLoopState() output
 * @returns {{ loopDisposition: string, terminal: boolean }}
 */
export function summarizeLoopInterpretation(snapshotOrInterpretation: any, refinementConfig?: RefinementConfig) {
  const interpretation = Array.isArray(snapshotOrInterpretation?.allowedTransitions)
    && typeof snapshotOrInterpretation?.state === "string"
    && typeof snapshotOrInterpretation?.nextAction === "string"
    ? snapshotOrInterpretation
    : interpretLoopState(snapshotOrInterpretation, refinementConfig);

  let loopDisposition;

  switch (interpretation.state) {
    case STATE.WAITING_FOR_COPILOT_REVIEW:
    case STATE.WAITING_FOR_CI:
      loopDisposition = DISPOSITION.PENDING;
      break;
    case STATE.UNRESOLVED_FEEDBACK_PRESENT:
    case STATE.ALREADY_FIXED_NEEDS_REPLY_RESOLVE:
      loopDisposition = DISPOSITION.UNRESOLVED_FEEDBACK;
      break;
    case STATE.REVIEW_REQUEST_UNAVAILABLE:
    case STATE.BLOCKED_NEEDS_USER_DECISION:
    case STATE.ROUND_CAP_REACHED:
      loopDisposition = DISPOSITION.BLOCKED;
      break;
    case STATE.INTERNAL_TOOLING_DIRECT_GATE:
      loopDisposition = DISPOSITION.DIRECT_GATE;
      break;
    case STATE.LOW_SIGNAL_CONVERGED:
    case STATE.ROUND_CAP_CLEAN_FALLBACK:
    case STATE.COPILOT_UNAVAILABLE:
    case STATE.DONE:
      loopDisposition = DISPOSITION.DONE;
      break;
    case STATE.READY_TO_REREQUEST_REVIEW:
      loopDisposition = interpretation.sameHeadCleanConverged
        ? DISPOSITION.CLEAN_CONVERGED
        : DISPOSITION.ACTION_REQUIRED;
      break;
    default:
      loopDisposition = DISPOSITION.ACTION_REQUIRED;
      break;
  }

  return {
    loopDisposition,
    terminal: loopDisposition === DISPOSITION.CLEAN_CONVERGED
      || loopDisposition === DISPOSITION.BLOCKED
      || loopDisposition === DISPOSITION.DONE,
  };
}
