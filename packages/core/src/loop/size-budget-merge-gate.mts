/**
 * Size-budget-driven human-approval-required merge gate (phase 3 of the
 * fail-closed PR size budget). Pure, no I/O: consumes an
 * already-resolved size-budget outcome (see computeSizeBudget in size-budget.mts and
 * check-size-budget.mjs's evaluatePrSizeBudget — this module never recomputes it)
 * plus a resolved human-approval signal, and decides whether merge must wait
 * for that approval with zero unresolved CHANGES_REQUESTED.
 *
 * The production approval signal is `humanApprovalSatisfied`, fed from the
 * shared resolver `verifyFreshHumanApproval` (merge-approval.mts): it accepts
 * either a head-pinned `APPROVED` review OR a head-pinned
 * `approve merge <headSha>` comment by the named approver, both excluding
 * bot/agent authors and stale (non-head) commits. `reviewDecision ===
 * "APPROVED"` is kept only as a compatibility-only fallback that has no
 * production caller.
 *
 * This gate is consulted IN ADDITION TO resolveEffectiveMergeAuthorized /
 * humanMergeOnly (@dev-loops/core/config) — never instead of, and never as a
 * relaxation. A `pass` outcome that never touches the T1 tier carries no
 * size-imposed requirement at all; normal merge authorization applies
 * unchanged.
 */

import { SUBMITTED_REVIEW_STATES, isCopilotLogin } from "../github/copilot-helpers.mts";

const VALID_SIZE_OUTCOMES = new Set(["pass", "escalate", "block"]);

/**
 * Resolve whether an escalated/T1 PR's merge must wait for a human APPROVED
 * review with zero unresolved CHANGES_REQUESTED.
 *
 * FAILS CLOSED: an unreadable `sizeOutcome` or a non-boolean `touchesT1` is
 * treated the SAME as an escalated/T1 outcome — it still routes through the
 * approval check below rather than returning early, so a fresh approval can
 * clear the gate even when size evidence is absent. An absent approval
 * (`humanApprovalSatisfied` not `true` AND `reviewDecision` not exactly
 * `"APPROVED"`), or a non-zero/unreadable `unresolvedChangesRequestedCount`,
 * both still require human approval (return `true`) on every path, including
 * the absent-evidence one. A `pass` outcome that never touches the T1 tier
 * returns `false` (no size-imposed requirement).
 *
 * `humanApprovalSatisfied` is the PRODUCTION approval signal (the shared
 * resolver's boolean output — see the paragraph below); `reviewDecision ===
 * "APPROVED"` is kept only as a fallback that has no production caller. A
 * caller wiring this gate MUST feed `humanApprovalSatisfied` when it has one;
 * do not reimplement approval from `reviewDecision` alone.
 *
 * `sizeOutcome === "block"` is treated at least as strictly as `"escalate"`:
 * the issue's own wording names only "escalated or T1", but a block outcome
 * reaching this gate (e.g. new commits landed T1-heavy code after an earlier
 * `pass`/`escalate` draft-gate check) must never require LESS than escalate
 * does.
 *
 * `reviewDecision` MUST already be scoped to human reviewers only — see
 * {@link resolveHumanReviewDecision}, which derives it from raw PR reviews
 * and treats a Copilot review as never satisfying it.
 *
 * `humanApprovalSatisfied` is the shared-resolver signal (see
 * `verifyFreshHumanApproval` in merge-approval.mts): a head-pinned APPROVED
 * review OR a head-pinned `approve merge <headSha>` operator comment, either
 * one already excluding bot/agent authors and stale (non-head) commits. When
 * `true`, it satisfies this gate the same as `reviewDecision === "APPROVED"`
 * — the comment fallback is a solo-owner path (GitHub forbids self-approval,
 * so a solo-owner PR can never carry an `APPROVED` review object).
 *
 * `touchesT1` is unprefixed here, but the persisted verdict field a caller
 * would source it from is size-namespaced (`sizeTouchesT1` in
 * gate-verdict-comment.mts's parsed verdict fields) — a caller wiring
 * that evidence in MUST remap the field name, not spread it as-is.
 *
 * @param {{
 *   sizeOutcome?: "pass"|"escalate"|"block"|null,
 *   touchesT1?: boolean,
 *   reviewDecision?: "APPROVED"|"CHANGES_REQUESTED"|null,
 *   humanApprovalSatisfied?: boolean,
 *   unresolvedChangesRequestedCount?: number,
 * }} [input]
 * @returns {boolean}
 */
export function resolveSizeBudgetHumanApprovalRequired({
  sizeOutcome,
  touchesT1,
  reviewDecision,
  humanApprovalSatisfied,
  unresolvedChangesRequestedCount,
}: {
  // A missing or unknown value fails closed below, so the types take any string and null.
  sizeOutcome?: string | null;
  touchesT1?: boolean | null;
  reviewDecision?: "APPROVED" | "CHANGES_REQUESTED" | null;
  humanApprovalSatisfied?: boolean;
  unresolvedChangesRequestedCount?: number | null;
} = {}): boolean {
  // Absent/unreadable size evidence folds into the escalated-review path
  // instead of returning early, so it STILL reaches the approval check below
  // — an early return here would make a fresh human approval unsatisfiable
  // whenever size evidence is missing (the deadlock class this gate must
  // never reintroduce).
  // `has` is the check; any other value is not in the set.
  const sizeEvidenceUsable = VALID_SIZE_OUTCOMES.has(sizeOutcome as string) && typeof touchesT1 === "boolean";
  const requiresEscalatedReview =
    !sizeEvidenceUsable || sizeOutcome === "escalate" || sizeOutcome === "block" || touchesT1 === true;
  if (!requiresEscalatedReview) return false; // pass, T1 untouched — no size-imposed requirement

  // ponytail: the bare reviewDecision === "APPROVED" fallback has no production
  // caller (only the pure-function unit tests); production feeds humanApprovalSatisfied.
  const approvalPresent = humanApprovalSatisfied === true || reviewDecision === "APPROVED";
  if (!approvalPresent) return true; // absent / CHANGES_REQUESTED / Copilot-only / unknown
  if (typeof unresolvedChangesRequestedCount !== "number" || unresolvedChangesRequestedCount !== 0) return true;
  return false;
}

/**
 * Reduce raw PR reviews to each human login's LATEST submitted state,
 * excluding the Copilot bot login entirely (a Copilot review can never
 * satisfy or block this gate) and any state outside
 * {@link SUBMITTED_REVIEW_STATES} (e.g. a review payload that already
 * dropped to a bare object). Reviews are assumed ordered oldest-first (the
 * order GitHub's REST/GraphQL review lists are returned in), so the last
 * occurrence of a login wins.
 *
 * @param {Array<{ login?: string, state?: string }>} reviews
 * @returns {Map<string, string>}
 */
function latestHumanReviewStatesByLogin(reviews: any) {
  const latestByLogin = new Map<string, string>();
  for (const review of Array.isArray(reviews) ? reviews : []) {
    const login = typeof review?.login === "string" ? review.login : null;
    const state = typeof review?.state === "string" ? review.state : null;
    if (!login || !state || isCopilotLogin(login) || !SUBMITTED_REVIEW_STATES.has(state)) continue;
    latestByLogin.set(login, state);
  }
  return latestByLogin;
}

/**
 * Derive a human-scoped review decision from raw PR reviews, so a Copilot
 * review can never satisfy {@link resolveSizeBudgetHumanApprovalRequired}'s
 * `reviewDecision === "APPROVED"` check. A CHANGES_REQUESTED from any human
 * login wins over an APPROVED from another (matching GitHub's own
 * reviewDecision semantics: any outstanding requested change blocks).
 *
 * @param {Array<{ login?: string, state?: string }>} reviews
 * @returns {"APPROVED"|"CHANGES_REQUESTED"|null}
 */
export function resolveHumanReviewDecision(reviews: any): "APPROVED" | "CHANGES_REQUESTED" | null {
  const states = [...latestHumanReviewStatesByLogin(reviews).values()];
  if (states.includes("CHANGES_REQUESTED")) return "CHANGES_REQUESTED";
  if (states.includes("APPROVED")) return "APPROVED";
  return null;
}

/**
 * Count human logins whose LATEST submitted review is CHANGES_REQUESTED (a
 * login who later re-reviewed with APPROVED/COMMENTED, superseding their own
 * earlier CHANGES_REQUESTED, does not count). Copilot is excluded.
 *
 * @param {Array<{ login?: string, state?: string }>} reviews
 * @returns {number}
 */
export function countUnresolvedHumanChangesRequested(reviews: any): number {
  const states = [...latestHumanReviewStatesByLogin(reviews).values()];
  return states.filter((state) => state === "CHANGES_REQUESTED").length;
}

export function signedSizeApprovalBlocker(unresolvedChangesRequestedCount: number) {
  return unresolvedChangesRequestedCount > 0
    ? "The size-budget merge gate requires resolution of the outstanding human change requests."
    : "The size-budget merge gate requires fresh human approval.";
}
