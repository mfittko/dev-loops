// Shared request-settled reconciliation for Copilot review request status.
//
// Two detectors previously derived `copilotReviewRequestStatus` from the same
// GitHub facts and disagreed: `detect-copilot-loop-state.mjs` reconciled a
// lingering `requested_reviewers` entry against the latest same-head submitted
// review (a request older than the latest review is stale → status `none`),
// while `detect-pr-gate-coordination-state.mjs` mapped `requested → "requested"`
// unconditionally. The unreconciled status caused the gate-coordination
// evaluator's `applyUnsettledCopilotReviewEntryGuard` to discard a
// `RUN_PRE_APPROVAL_GATE` grant and dead-end the loop into `stop` even though
// all pre-approval preconditions were met (clean review + 0 threads + green CI).
//
// This module is the single source of truth for that reconciliation. Every
// `copilotReviewRequestStatus` derivation routes through `resolveCopilotReviewRequestStatus`:
//   - `detect-copilot-loop-state.mjs`
//   - `detect-pr-gate-coordination-state.mjs`
//   - `request-copilot-review.mjs` (re-derivation in sameHeadCleanConvergence /
//     roundCapAutoRerequestEligibility)

import "@dev-loops/core/config/gh-settings";
import { isSanctionedCopilotReviewerLogin } from "@dev-loops/core/github/comment-trust";
import { readRequestedReviewers, readTimeline } from "@dev-loops/core/github/pr-reads";

interface PrTarget { repo: string; pr: number | string }
// A caller that counts its GitHub reads hangs `countCalls` on its `runChild`.
interface ReadRuntime { env?: NodeJS.ProcessEnv; runChild?: any }

// Whether Copilot is currently listed in the PR's `requested_reviewers`.
export async function fetchCopilotRequested({ repo, pr }: PrTarget, { env = process.env, runChild }: ReadRuntime = {}) {
  runChild?.countCalls?.(1);
  const payload = await readRequestedReviewers({ repo, pr }, { env });
  const users = payload?.users;
  if (!Array.isArray(users)) {
    throw Object.assign(new Error("gh requested reviewers payload has no users array"), {
      recovery: `re-run this command after \`gh api repos/${repo}/pulls/${pr}/requested_reviewers\` returns a \`users\` array`,
    });
  }
  return users.some((user: any) => isSanctionedCopilotReviewerLogin(user?.login));
}

// Latest `review_requested` timeline event timestamp for Copilot, or null when
// the timeline is unavailable / no Copilot request event exists. Used by the
// reconciliation to decide whether a lingering `requested_reviewers` entry is
// stale (predates the latest same-head submitted review) or genuinely active.
export async function fetchLatestCopilotReviewRequestAt({ repo, pr }: PrTarget, { env = process.env, runChild }: ReadRuntime = {}): Promise<string | null> {
  runChild?.countCalls?.(1);
  let events: any[];
  try {
    events = await readTimeline({ repo, pr }, { env });
  } catch {
    return null;
  }
  let latestAt: string | null = null;
  for (const event of events) {
    if (event?.event !== "review_requested" || !isSanctionedCopilotReviewerLogin(event.requested_reviewer?.login)) continue;
    if (latestAt === null || event.created_at > latestAt) latestAt = event.created_at;
  }
  return latestAt;
}

// Resolve the reconciled Copilot review request status.
//
// Reconciliation rule: a submitted clean review on the current head
// satisfies an outstanding formal request when the request is not newer than
// the latest submitted review timestamp. A request newer than the latest
// review is genuinely outstanding (re-requested after convergence). An
// unknown request timestamp fails closed to "requested" (never silently
// settle an unverifiable request).
//
// @param {object} params
// @param {string} params.repo - "owner/name"
// @param {number} params.pr
// @param {object} params.reviewSummary - from summarizeCopilotReviews()
// @param {boolean} [params.copilotRequested] - pre-fetched requested_reviewers result (avoids duplicate API call)
// @param {object} runtime - { env, runChild }
export async function resolveCopilotReviewRequestStatus(
  { repo, pr, reviewSummary, copilotRequested }: PrTarget & { reviewSummary?: any; copilotRequested?: boolean },
  runtime: ReadRuntime = {},
): Promise<"none" | "requested"> {
  // A PENDING review on the current head is genuinely unsettled (Copilot is
  // actively reviewing); do not reconcile it away.
  if (reviewSummary?.hasPendingReviewOnCurrentHead) {
    return "requested";
  }
  if (copilotRequested === undefined) {
    copilotRequested = await fetchCopilotRequested({ repo, pr }, runtime);
  }
  if (!copilotRequested) {
    return "none";
  }
  // Copilot is formally requested but has not submitted a review on the current
  // head — the request is genuinely outstanding.
  // An error review (ADR 0114) is no submitted review, but it still answers the
  // request, so latestCopilotReviewOnCurrentHeadAt (which includes it) settles it.
  const latestReviewAt = reviewSummary?.latestCopilotReviewOnCurrentHeadAt
    ?? reviewSummary?.latestSubmittedReviewOnCurrentHeadAt ?? null;
  if (!reviewSummary?.hasSubmittedReviewOnCurrentHead && latestReviewAt === null) {
    return "requested";
  }
  // Convergence reconciliation: a submitted clean review on the
  // current head satisfies an outstanding formal request when the request is
  // not newer than the latest submitted review. A request newer than the
  // latest review is genuinely outstanding (re-requested after convergence).
  // An unknown request OR review timestamp fails closed to "requested".
  const latestRequestAt = await fetchLatestCopilotReviewRequestAt({ repo, pr }, runtime);
  if (latestRequestAt === null || latestReviewAt === null) {
    return "requested";
  }
  if (latestRequestAt > latestReviewAt) {
    return "requested";
  }
  return "none";
}
