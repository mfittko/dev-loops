/**
 * The re-exports that are left until slice gate-table. New code imports the owner.
 */
import { buildFindingMarker, fingerprintFinding, isDeferredAtRound, renderFindingLine } from "./_gate-finding-text.mts";
import { REVIEW_DETAILS_OPEN, buildNonLocatableFindingMarker, buildReviewHeaderMarker, renderVerdictDetailsBlock, unwrapReviewDetails } from "./_verdict-body.mts";
// Re-exported from the two pure modules for the importers of this surface.
export { buildFindingMarker, buildNonLocatableFindingMarker, buildReviewHeaderMarker, fingerprintFinding, isDeferredAtRound, renderFindingLine, renderVerdictDetailsBlock, unwrapReviewDetails, REVIEW_DETAILS_OPEN };
export { listRestPrReviews, prReviewsApiArgs, prReviewsApiPath } from "@dev-loops/core/github/pr-reads";
export {
  fetchThreadsWithFullBodies,
  isFindingsLogName,
  listLocalFindingsLogFiles,
  listPrReviews,
  normalizePriorItems,
  readGateFindingsLedger,
  resolveGateRound,
} from "./_round-ledger.mts";
export {
  assertHumanReviewVocabulary,
  buildCommentableLineSet,
  createGateReview,
  discardPendingReview,
  fetchPrFiles,
  findOwnPendingDraft,
  findOwnSubmittedReview,
  isBelowInlineFloor,
  isLocatableFinding,
  isVisibleFinding,
  submitPendingReview,
  updateGateReview,
} from "./_review-writes.mts";

// Filing follows the same single rule as deferral: the judge's `defer` carries
// its own follow-up draft, so a deferred finding is always fileable.
export const isFileableDeferral = isDeferredAtRound;
