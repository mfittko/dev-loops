// Copilot body-only feedback disposition record.
//
// A body-only Copilot finding (changes recommended, needs closer look, or an
// unrecognized disposition header, with no inline thread) has nothing to reply
// to or resolve, so no GitHub action clears copilotBodyFeedbackUnresolved. The
// sanctioned exit is a trusted PR issue comment naming the exact review and the
// current head (format owned by skills/docs/copilot-loop-state-graph.md):
//   <!-- dev-loops:copilot-body-disposition review=<review id> head=<40-hex> fix=<40-hex> -->
//   <!-- dev-loops:copilot-body-disposition review=<review id> head=<40-hex> operator -->
//   <!-- dev-loops:copilot-body-disposition review=<review id> head=<40-hex> reject=<gate> -->
//   <!-- dev-loops:copilot-body-disposition review=<review id> head=<40-hex> defer=<gate> -->
// `fix` names a commit strictly after the dispositioned review's commit that
// the head contains, so a `fix` record never clears a review of the current
// head. `operator` is a human operator decision with no fixing commit.
// `reject` and `defer` clear a current-head review only, when the named gate's findings ledger at the current head
// holds the review's `copilot-body` findings (stamped with its reviewId) with a judge `reject` (or `defer` for `defer`) and none high or critical.
//
// FAIL CLOSED: no record, a record for another head, a foreign review id, an
// untrusted author, a fix commit not after the review commit or not in the
// head, an unreadable comment stream, or a marker inside code or a quote all
// leave the finding blocking. Nothing here writes a record.
import "@dev-loops/core/config/gh-settings";
import { readIssueCommentRows } from "@dev-loops/core/github/pr-reads";
import {
  classifyCopilotReviewBodyDisposition,
  COPILOT_DISPOSITION,
  isCopilotErrorReview,
  reviewSubmittedAt,
  selectLatestReviews,
} from "@dev-loops/core/github/copilot-helpers";
import { buildCopilotDispositionQuestion } from "@dev-loops/core/github/ask-merge-approval";
import { bareMarkdown, parseCopilotBodyDispositionMarker } from "@dev-loops/core/github/copilot-body-disposition-marker";
import { isSanctionedCopilotReviewerLogin, isTrustedRestComment } from "@dev-loops/core/github/comment-trust";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { LIFECYCLE_GATES } from "./_gate-names.mts";
import { readSealed } from "./_gate-artifact-seal.mts";
import path from "node:path";
import { isCommitContainedByHead } from "./_commit-containment.mts";
import { VALID_SEVERITIES, normalizeSeverity } from "@dev-loops/core/loop/gate-fanin";
import { buildLogPath, repoSlugFor } from "./_gate-artifact-paths.mts";
import { SECOND_MODEL_ANGLE } from "./_second-model-review.mts";
import { resolveLedgerCheckouts } from "../loop/_repo-root-resolver.mts";

// A review as GraphQL or REST answers it; the two shapes name some fields differently.
type Review = any;
interface PrTarget { repo: string; pr: number | string }
export interface DispositionRuntime { env?: NodeJS.ProcessEnv; cwd?: string; repoRoot?: string; ledgerCheckouts?: string[]; runChild?: any; onUnread?: () => void }

const readComments = (target: PrTarget, { env = process.env, runChild }: DispositionRuntime) => readIssueCommentRows(target, { env, runChild });

// Synthetic angle name of the judge finding built from a Copilot review body (not a gate angle).
export const COPILOT_BODY_ANGLE = "copilot-body";

// File the gate detector writes the body finding to and the judge emit pins.
export const copilotBodyJudgePath = ({ tmpRoot, repo, pr, headSha }: PrTarget & { tmpRoot: string; headSha: string }) => {
  if (!/^[1-9][0-9]*$/.test(String(pr))) throw new Error(`copilotBodyJudgePath: pr must be a positive integer, got ${pr}`);
  if (typeof headSha !== "string" || !/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(headSha)) throw new Error(`copilotBodyJudgePath: headSha must be 40 or 64 lowercase hex chars, got ${headSha}`);
  return path.join(tmpRoot, "gate-judge", repoSlugFor(repo), `pr-${Number(pr)}`, `copilot-body-${headSha}.json`);
};

// The fixer-verifier reply on a review body: separate from the Copilot record above and never a record for it.
const REVIEW_BODY_MARKER_RE = /<!--\s*dev-loops:review-body-disposition\s+review=(\S+)\s+fix=([0-9a-fA-F]{40})\s*-->/g;
// Every bare marker in the comment: one comment may name several reviews.
export function parseReviewBodyDispositionMarkers(body: unknown) {
  if (typeof body !== "string") return [];
  return [...bareMarkdown(body, { dropIndented: true }).matchAll(REVIEW_BODY_MARKER_RE)].map((match) => ({ reviewId: match[1], fixSha: match[2].toLowerCase() }));
}

// Every review-body marker on the PR's issue comments for `reviewIds`, trusted or not, so a caller can
// tell "no marker" from "marker by an untrusted author". Throws on a failed read.
export async function readReviewBodyMarkers(reviewIds: string[], { repo, pr }: PrTarget, runtime: DispositionRuntime = {}) {
  if (!reviewIds.length) return [];
  return (await readComments({ repo, pr }, runtime)).flatMap((comment) => parseReviewBodyDispositionMarkers(comment.body)
    .filter((marker) => reviewIds.includes(marker.reviewId))
    .map((marker) => ({ ...marker, trusted: isTrustedDispositionAuthor(comment), author: comment?.user?.login ?? null })));
}

// The evaluateFixerDisposition `liveReviews` shape: the fixing commits trusted markers cite per review.
export async function readReviewMarkerCommits(reviewIds: string[], ctx: PrTarget, runtime?: DispositionRuntime) {
  const markers = await readReviewBodyMarkers(reviewIds, ctx, runtime);
  return reviewIds.map((reviewId) => ({ reviewId, markerCommits: markers.filter((m) => m.trusted && m.reviewId === reviewId).map((m) => m.fixSha) }));
}

export { parseCopilotBodyDispositionMarker };

// ADR 0238: the shared trust predicate lives in comment-trust.mts; this stays as the REST alias.
export function isTrustedDispositionAuthor(comment: unknown) {
  return isTrustedRestComment(comment);
}

// Every trusted, well-formed disposition record on the PR's issue comments.
// Throws on a failed read, so a partially unreadable list never clears;
// resolveCopilotBodyDisposition turns that into "not cleared".
export async function fetchCopilotBodyDispositionMarkers({ repo, pr }: PrTarget, runtime: DispositionRuntime = {}) {
  const markers: any[] = [];
  for (const comment of await readComments({ repo, pr }, runtime)) {
    const marker = parseCopilotBodyDispositionMarker(comment?.body);
    if (!marker || !isTrustedDispositionAuthor(comment)) continue;
    markers.push({ ...marker, commentId: comment?.id ?? null, author: comment?.user?.login ?? null });
  }
  return markers;
}

// A fix commit disposes a review only when it is strictly after the review's
// commit (the review commit is a proper ancestor of the fix) and the head
// contains it. An unknown review commit refuses.
async function isFixAfterReviewAndInHead({ repo, fixSha, reviewCommitSha, headSha }: { repo: string; fixSha: string; reviewCommitSha?: string | null; headSha: string }, runtime: DispositionRuntime) {
  if (typeof reviewCommitSha !== "string" || reviewCommitSha.trim().length === 0) return false;
  const reviewCommit = reviewCommitSha.trim().toLowerCase();
  if (reviewCommit === fixSha) return false;
  const after = await isCommitContainedByHead({ repo, commitSha: reviewCommit, headSha: fixSha }, runtime);
  if (!after.contained) return false;
  return (await isCommitContainedByHead({ repo, commitSha: fixSha, headSha }, runtime)).contained;
}

interface JudgeBinding { action: "reject" | "defer"; gate: string }
const JUDGE_ACTION_DISPOSITIONS = { reject: ["reject"], defer: ["defer", "reject"] };

// The judge-bound forms clear only against the live gate ledger at the head. Every existing ledger copy must
// parse and every copilot-body finding stamped with this review's id must carry an allowed judge disposition and
// a valid severity below high; at least one copy must hold such a finding. A finding with no reviewId, a missing
// or unreadable copy that exists, another head's file, act or no disposition all refuse.
const findingClears = (finding: any, binding: JudgeBinding) => {
  const severity = normalizeSeverity(finding.severity);
  return JUDGE_ACTION_DISPOSITIONS[binding.action].includes(finding.judgeDisposition)
    && VALID_SEVERITIES.has(severity) && severity !== "high" && severity !== "critical";
};
async function judgeLedgerClears({ repo, pr, headSha, reviewId, binding }: PrTarget & { headSha: string; reviewId: string; binding: JudgeBinding }, runtime: DispositionRuntime) {
  let checkouts: string[];
  try {
    checkouts = runtime.ledgerCheckouts ?? resolveLedgerCheckouts(runtime.cwd ?? runtime.repoRoot ?? process.cwd());
  } catch {
    runtime.onUnread?.();
    return false;
  }
  let passing = 0;
  // The named gate must supply a passing finding; the other gate's ledger at the same head may only agree or be silent.
  for (const gate of [binding.gate, ...LIFECYCLE_GATES.filter((g) => g !== binding.gate)]) {
    let ledgerPath;
    try {
      ledgerPath = buildLogPath({ repo, pr, gate, headSha, tmpRoot: "tmp" });
    } catch {
      return false;
    }
    for (const root of checkouts) {
      let findings;
      try {
        findings = JSON.parse(await readSealed(path.resolve(root, ledgerPath)))?.findings;
      } catch (error: any) {
        if (error?.code === "ENOENT") continue;
        runtime.onUnread?.();
        return false;
      }
      if (!Array.isArray(findings)) return false;
      const mine = findings.filter((f) => f?.angle === COPILOT_BODY_ANGLE && typeof f.reviewId === "string" && f.reviewId === reviewId);
      if (mine.length === 0) continue;
      if (!mine.every((f) => findingClears(f, binding))) return false;
      if (gate === binding.gate) passing += 1;
    }
  }
  return passing > 0;
}

/**
 * Whether a trusted record clears the body finding of Copilot review
 * `reviewId` for `headSha` (always the PR's current head). `reviewCommitSha`
 * is the commit the review was submitted on; a `fix` record clears only when
 * its commit is strictly after that commit and contained in the head.
 *
 * @returns {Promise<{ cleared: boolean, disposition: object|null, reason: string, reasonCode?: string }>}
 */
export async function resolveCopilotBodyDisposition(
  { repo, pr, headSha, reviewId, reviewCommitSha, preferOperator = false }: PrTarget & { headSha?: string | null; reviewId?: string | number | null; reviewCommitSha?: string | null; preferOperator?: boolean },
  runtime: DispositionRuntime = {},
): Promise<{ cleared: boolean; disposition: any; reason: string; reasonCode?: string }> {
  const notCleared = (reason: string) => ({ cleared: false, disposition: null, reason });
  if (typeof headSha !== "string" || headSha.trim().length === 0 || reviewId === null || reviewId === undefined) {
    return notCleared("no head or source review to disposition");
  }
  const normalizedHead = headSha.trim().toLowerCase();
  let markers;
  try {
    markers = await fetchCopilotBodyDispositionMarkers({ repo, pr }, runtime);
  } catch (error) {
    runtime.onUnread?.();
    return notCleared(`disposition records unreadable: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (preferOperator) {
    // An operator record for this review and head wins over an earlier fix record.
    const operatorMarker = markers.find((m) => m.operator && m.headSha === normalizedHead && m.reviewId === String(reviewId));
    if (operatorMarker) {
      return { cleared: true, disposition: operatorMarker, reason: `operator disposition recorded for review ${operatorMarker.reviewId} at head ${normalizedHead}` };
    }
  }
  let numericIdMarker = null;
  for (const marker of markers) {
    if (marker.headSha === normalizedHead && /^\d+$/.test(marker.reviewId) && String(reviewId).startsWith("PRR_")) {
      numericIdMarker ??= marker;
    }
    if (marker.headSha !== normalizedHead || marker.reviewId !== String(reviewId)) continue;
    if (marker.operator) {
      return { cleared: true, disposition: marker, reason: `operator disposition recorded for review ${marker.reviewId} at head ${normalizedHead}` };
    }
    if (marker.judgeBinding) {
      // The judge-bound forms clear a current-head review only.
      if (reviewCommitSha?.trim().toLowerCase() !== normalizedHead) continue;
      if (await judgeLedgerClears({ repo, pr, headSha: normalizedHead, reviewId: marker.reviewId, binding: marker.judgeBinding }, runtime)) {
        return { cleared: true, disposition: marker, reason: `judge-bound ${marker.judgeBinding.action} record for review ${marker.reviewId} at head ${normalizedHead} matches the ${marker.judgeBinding.gate} ledger` };
      }
      continue;
    }
    if (await isFixAfterReviewAndInHead({ repo, fixSha: marker.fixSha, reviewCommitSha, headSha: normalizedHead }, runtime)) {
      return { cleared: true, disposition: marker, reason: `fix commit ${marker.fixSha} disposes review ${marker.reviewId} at head ${normalizedHead}` };
    }
  }
  if (numericIdMarker) {
    return {
      ...notCleared(`the marker names numeric review id ${numericIdMarker.reviewId} but the review id is the node id ${reviewId}; re-post the marker with review=${reviewId}`),
      reasonCode: "review_id_mismatch",
    };
  }
  return notCleared("no trusted disposition record names this review for the current head; the body finding stays blocked (COPILOT-STATE-BODY-DISPOSITION-RECORD)");
}

// The exact operator marker line for a review, and the angle-result-shaped
// finding the judge adjudicates for a body-only Copilot review.
const markerLineFor = (reviewId: string, headSha: string) =>`<!-- dev-loops:copilot-body-disposition review=${reviewId} head=${headSha} operator -->`;
// The ask-dialog question that posts that marker line (ADR 3300).
const questionFor = (repo: string, pr: number | string, reviewId: string | null | undefined, headSha: string): string | null => (reviewId ? buildCopilotDispositionQuestion({ repo, pr, reviewId, headSha }) : null);
export function buildJudgeFinding(review: Review) {
  const text: string = typeof review?.body === "string" ? review.body.trim() : "";
  const firstLine = text.split("\n").map((line) => line.trim()).find((line) => line && !line.startsWith("#"));
  const severity = classifyCopilotReviewBodyDisposition(review?.state, review?.body) === COPILOT_DISPOSITION.NEEDS_CLOSER_LOOK ? "low" : "medium";
  // The full body is preserved; only the summary is bounded.
  return { angle: COPILOT_BODY_ANGLE, findings: [{ severity, summary: (firstLine ?? "Copilot review body feedback").slice(0, 300), recommendation: text, ...(review?.id != null ? { reviewId: String(review.id) } : {}) }] };
}

const BODY_ONLY_BLOCKING_DISPOSITIONS = new Set([
  COPILOT_DISPOSITION.CHANGES_RECOMMENDED,
  COPILOT_DISPOSITION.UNRECOGNIZED,
]);

export function isBodyOnlyBlockingReview(review: Review) {
  return (BODY_ONLY_BLOCKING_DISPOSITIONS as Set<string>).has(classifyCopilotReviewBodyDisposition(review?.state, review?.body));
}

/**
 * The most recent SUBMITTED (non-PENDING) Copilot review. A PENDING review on
 * a stale head is never selected. Tolerates GraphQL (commit.oid, submittedAt)
 * and REST (commit_id, submitted_at) shapes. The latest is the greatest raw
 * submittedAt string; a review without one loses to any review with one, and
 * when no review has one, all are tied.
 *
 * FAIL CLOSED on a tie (equal strings, or all missing): a tied
 * changes-recommended or unrecognized review wins over a tied clean one, so
 * array order never drops a body finding. `ambiguousBlockingTie` is true when
 * two or more tied latest reviews are body-blocking: no single review owns
 * the finding, so no disposition record can clear it.
 *
 * @returns {{ review: object|null, ambiguousBlockingTie: boolean, blockingReviews?: object[] }}
 */
export function resolveLatestCopilotReview(prData: { reviews?: unknown } | null | undefined): { review: Review; ambiguousBlockingTie: boolean; blockingReviews?: Review[] } {
  const reviews: Review[] = Array.isArray(prData?.reviews) ? prData.reviews : [];
  // An error review is no review (ADR 0114), so it is never carried.
  const candidates = reviews.filter((r) => r?.state !== "PENDING" && isSanctionedCopilotReviewerLogin(r?.author?.login) && !isCopilotErrorReview(r));
  if (candidates.length === 0) return { review: null, ambiguousBlockingTie: false };
  // Later array position wins among tied reviews of equal blocking weight.
  const tied = selectLatestReviews(candidates).reverse();
  const blocking = tied.filter(isBodyOnlyBlockingReview);
  return {
    review: blocking[0] ?? tied[0],
    ambiguousBlockingTie: blocking.length > 1,
    blockingReviews: blocking,
  };
}

// Whether `reviewId` opened at least one review thread. A thread with no
// review attribution (reviewId null) never counts, so unknown attribution
// fails closed.
export function reviewHasOwnThread(reviewThreads: unknown, reviewId: string | null) {
  return reviewId !== null && Array.isArray(reviewThreads) && reviewThreads.some((thread) => thread?.reviewId === reviewId);
}

/**
 * The shared body-feedback resolver used by both detectors and the request
 * tool. `reviewSummary` comes from summarizeCopilotReviews; `reviewThreads`
 * is the parsed thread list (parseReviewThreads().threads).
 *
 * Current head: a body finding on a current-head review stays unresolved
 * unless an `operator`, `reject=` or `defer=` record names it (its review commit is the head, so no
 * `fix` commit can be after it).
 *
 * Earlier head: when the latest Copilot review sits on an earlier head and is
 * body-only changes-recommended or unrecognized (no thread of its own), its
 * body feedback stays unresolved (`copilotPriorHeadBodyFeedbackUnresolved`)
 * until a trusted record names it: a `fix` record whose commit is after that
 * review's commit and in the head, or an `operator` record for the current
 * head. The loop interpreter consumes this at the round cap, where no fresh
 * Copilot review can supersede the earlier one, and below the cap when a
 * clean current-head review exists, where a re-request stops at the same-head
 * clean suppression.
 *
 * The comment stream is read only when one of those two findings exists.
 *
 * `dispositionRequired` names the exit when either flag is set: the review a
 * copilot-body-disposition record must name (`reviewId`, null for an
 * ambiguous tie that no record can clear), its commit, the reason, an optional
 * `reasonCode`, the nullable `markerLine` and the nullable ask-dialog `question`. It is null when neither flag is
 * set. Gate coordination reads it as a non-blocking advisory per
 * GATE-EXEC-COPILOT-BODY-TO-JUDGE; the loop detector, request tool and merge
 * path still block on the flags. `judgeFinding` is the finding routed to the
 * judge, or null.
 *
 * @returns {Promise<{ copilotBodyFeedbackUnresolved: boolean, copilotPriorHeadBodyFeedbackUnresolved: boolean, bodyDisposition: object|null, dispositionRequired: { reviewId: string|null, reviewCommitSha: string|null, reason: string, reasonCode?: string, markerLine: string|null, question: string|null }|null, judgeFinding: object|null }>}
 */
export async function resolveCurrentHeadBodyFeedback(
  { repo, pr, headSha, reviewSummary, reviewThreads }: PrTarget & { headSha: string; reviewSummary?: any; reviewThreads?: unknown },
  runtime: DispositionRuntime = {},
): Promise<{ copilotBodyFeedbackUnresolved: boolean; copilotPriorHeadBodyFeedbackUnresolved: boolean; bodyDisposition: any; dispositionRequired: any; judgeFinding: any }> {
  const settled = { copilotBodyFeedbackUnresolved: false, copilotPriorHeadBodyFeedbackUnresolved: false, bodyDisposition: null, dispositionRequired: null, judgeFinding: null };
  if (reviewSummary?.hasBodyFindingOnCurrentHead === true) {
    const currentReviewId = reviewSummary.bodyFindingReviewId;
    const record = await resolveCopilotBodyDisposition(
      { repo, pr, headSha, reviewId: currentReviewId, reviewCommitSha: headSha },
      runtime,
    );
    const effective = reviewSummary.effectiveCopilotReviews ?? [];
    let currentReviews: Review[] = effective.filter((r: Review) => currentReviewId != null && String(r?.id) === String(currentReviewId));
    if (currentReviews.length === 0) {
      // A null bodyFindingReviewId means tied current-head reviews: forward the signaling bodies tied at the latest submittedAt.
      const signaling: Review[] = effective.filter((r: Review) => r?.state !== "PENDING" && (r?.commit?.oid ?? r?.commit_id) === headSha
        && (isBodyOnlyBlockingReview(r) || classifyCopilotReviewBodyDisposition(r?.state, r?.body) === COPILOT_DISPOSITION.NEEDS_CLOSER_LOOK));
      currentReviews = selectLatestReviews(signaling);
    }
    if (currentReviews.length === 0) currentReviews = [resolveLatestCopilotReview({ reviews: effective }).review];
    const judgeFinding = { angle: COPILOT_BODY_ANGLE, findings: currentReviews.flatMap((r) => buildJudgeFinding(r).findings) };
    // A judge-bound record clears only while the ledger carries the finding, so the detector keeps the judge finding and a re-run ledger keeps it.
    return record.cleared
      ? { ...settled, bodyDisposition: record.disposition, judgeFinding: record.disposition?.judgeBinding ? judgeFinding : null }
      : {
        ...settled,
        copilotBodyFeedbackUnresolved: true,
        dispositionRequired: {
          reviewId: currentReviewId ?? null,
          reviewCommitSha: headSha,
          reason: currentReviewId
            ? "the current-head Copilot review carries body feedback with no trusted copilot-body-disposition record; after the gate judge disposes the finding as defer or reject, an agent-writable reject=<gate> or defer=<gate> record clears it"
            : "two or more tied current-head Copilot reviews carry body feedback, so no single copilot-body-disposition record can clear it",
          ...(record.reasonCode ? { reasonCode: record.reasonCode, reason: record.reason } : {}),
          markerLine: currentReviewId ? markerLineFor(currentReviewId, headSha) : null,
          question: questionFor(repo, pr, currentReviewId, headSha),
        },
        judgeFinding,
      };
  }
  const { review, ambiguousBlockingTie, blockingReviews } = resolveLatestCopilotReview({ reviews: reviewSummary?.effectiveCopilotReviews });
  const reviewCommitSha = review?.commit?.oid ?? review?.commit_id ?? null;
  if (!review || typeof headSha !== "string" || reviewCommitSha === headSha || !isBodyOnlyBlockingReview(review)) {
    return settled;
  }
  if (ambiguousBlockingTie) {
    return {
      ...settled,
      copilotPriorHeadBodyFeedbackUnresolved: true,
      dispositionRequired: {
        reviewId: null,
        reviewCommitSha,
        reason: "two or more tied latest Copilot reviews carry body-only feedback, so no single copilot-body-disposition record can clear it",
        markerLine: null,
        question: null,
      },
      // Every tied blocking body reaches the judge: no marker can clear a tie.
      judgeFinding: { angle: COPILOT_BODY_ANGLE, findings: blockingReviews!.flatMap((r) => buildJudgeFinding(r).findings) },
    };
  }
  const reviewId = review.id !== null && review.id !== undefined ? String(review.id) : null;
  if (reviewHasOwnThread(reviewThreads, reviewId)) {
    return settled;
  }
  const record = await resolveCopilotBodyDisposition({ repo, pr, headSha, reviewId, reviewCommitSha }, runtime);
  return record.cleared
    ? { ...settled, bodyDisposition: record.disposition }
    : {
      ...settled,
      copilotPriorHeadBodyFeedbackUnresolved: true,
      dispositionRequired: {
        reviewId,
        reviewCommitSha,
        reason: "the latest Copilot review, on an earlier head, carries body-only feedback with no trusted copilot-body-disposition record",
        ...(record.reasonCode ? { reasonCode: record.reasonCode, reason: record.reason } : {}),
        markerLine: reviewId ? markerLineFor(reviewId, headSha) : null,
        question: questionFor(repo, pr, reviewId, headSha),
      },
      judgeFinding: buildJudgeFinding(review),
    };
}

const pinsCopilotBody = (order: any): boolean => Boolean(order?.requiredReads?.some((read: any) => read?.kind === "copilot-body-feedback"));

/**
 * The sources a judge work order appends as clusters after the findings read, in cluster order. `pins`: the order pins
 * the source. `start`: its first cluster id. `clusterIds`: all of its cluster ids.
 */
const APPENDED_JUDGE_SOURCES = [
  {
    angle: COPILOT_BODY_ANGLE,
    pins: pinsCopilotBody,
    start: (order: any) => order?.copilotBodyClusterId,
    clusterIds: (order: any): number[] => (pinsCopilotBody(order) ? [order.copilotBodyClusterId] : []),
  },
  {
    angle: SECOND_MODEL_ANGLE,
    pins: (order: any) => Boolean(order?.secondModelClusterIds),
    start: (order: any) => order?.secondModelClusterIds?.[0],
    // The spread refuses a value that is not iterable.
    clusterIds: (order: any): number[] => [...(order?.secondModelClusterIds ?? [])],
  },
];

// Tested from the last source: the second-model test reads no `requiredReads`, so it answers for a plan whose reads are malformed.
export const pinsAppendedJudgeSource = (order: any) => [...APPENDED_JUDGE_SOURCES].reverse().some((source) => source.pins(order));

/**
 * The count of findings before the appended clusters. A judge-pass --ledger-out input already carries them as its tail,
 * and pinning from this prefix appends none twice. Any other input is all prefix.
 */
export function reviewerPrefixLength(findings: any[], order: any): number {
  const start = APPENDED_JUDGE_SOURCES.map((source) => source.start(order)).find((id) => id != null);
  const appended = Number.isInteger(start) && findings.length > start
    && findings.slice(start).every((f) => f?.clusterId >= start && APPENDED_JUDGE_SOURCES.some((source) => source.angle === f.angle));
  return appended ? start : findings.length;
}

/**
 * GATE-EXEC-COPILOT-BODY-TO-JUDGE: the findings the judge disposes, plus the pinned Copilot body finding as one cluster.
 * A work order that pins no `copilot-body-feedback` read leaves `findings` unchanged. Otherwise the order must carry `copilotBodyClusterId`
 * (a plan written before the cluster refuses with a re-emit message), and the pinned file must still hash to its pinned sha256.
 */
export async function withPinnedCopilotBodyCluster(findings: any[], order: any): Promise<any[]> {
  const pinned = order?.requiredReads?.find((read: any) => read?.kind === "copilot-body-feedback");
  if (!pinned) return findings;
  if (!Number.isInteger(order.copilotBodyClusterId)) throw new Error("GATE-EXEC-COPILOT-BODY-TO-JUDGE: the judge work order pins a copilot-body-feedback read but no copilotBodyClusterId; re-emit the judge work order with emit-judge-work-order.mjs");
  if (findings.length !== order.copilotBodyClusterId) throw new Error(`GATE-EXEC-COPILOT-BODY-TO-JUDGE: the findings input has ${findings.length} findings but the judge work order pinned the Copilot cluster at ${order.copilotBodyClusterId}; the findings changed since the judge work order was emitted, re-emit the judge work order`);
  const bytes = await readFile(pinned.path).catch((error) => {
    if (error?.code === "ENOENT") throw new Error(`GATE-EXEC-COPILOT-BODY-TO-JUDGE: ${pinned.path} is gone; re-emit the judge work order`);
    throw error;
  });
  if (createHash("sha256").update(bytes).digest("hex") !== pinned.sha256) throw new Error(`GATE-EXEC-COPILOT-BODY-TO-JUDGE: ${pinned.path} changed since the judge work order pinned it; re-emit the judge work order`);
  const body = JSON.parse(bytes.toString("utf8"));
  return [...findings, ...body.findings.map((finding: any) => ({ angle: body.angle, ...finding, clusterId: order.copilotBodyClusterId }))];
}

/**
 * The findings the judge disposes: the findings read, the pinned Copilot body cluster, then one cluster per pinned
 * second-model finding (ADR 4177). A work order that pins neither leaves `findings` unchanged.
 * A second-model finding carries its location in the summary and no `line`: it has no perAngle row, so no later round could close an inline thread of it.
 */
export async function withPinnedJudgeClusters(findings: any[], order: any): Promise<any[]> {
  const withBody = await withPinnedCopilotBodyCluster(findings, order);
  const ids = order?.secondModelClusterIds;
  if (!ids) return withBody;
  const pinned = order.requiredReads?.find((read: any) => read?.kind === "second-model");
  const refuse = (why: string) => new Error(`ADR 4177: ${why}; re-emit the judge work order with emit-judge-work-order.mjs`);
  if (!pinned) throw refuse("the judge work order names secondModelClusterIds but pins no second-model read");
  if (withBody.length !== ids[0]) throw refuse(`the findings input gives ${withBody.length} findings before the second-model clusters but the work order pinned them at ${ids[0]}`);
  const bytes = await readFile(pinned.path).catch((error) => {
    if (error?.code === "ENOENT") throw refuse(`${pinned.path} is gone`);
    throw error;
  });
  if (createHash("sha256").update(bytes).digest("hex") !== pinned.sha256) throw refuse(`${pinned.path} changed since the judge work order pinned it`);
  return [...withBody, ...JSON.parse(bytes.toString("utf8")).findings.map(({ trigger, line, summary, ...finding }: any, i: number) => ({
    angle: SECOND_MODEL_ANGLE, severity: finding.reportedSeverity, ...finding, summary: line === undefined ? summary : `${summary} (${finding.file}:${line})`, failingCase: trigger, clusterId: ids[i],
  }))];
}

/**
 * The severity of an act item before a failOpen promotion (ADR 0188), which the verdict raise reads. For a second-model
 * finding it is the severity the judge set; `fallback` covers a finding with no input severity.
 */
export function severityBeforePromotion(input: any, judgeVerdict: any, fallback: string) {
  if (input?.reportedSeverity === undefined) return input?.severity ?? fallback;
  return normalizeSeverity(judgeVerdict.dispositions.find((d: any) => d?.index === input.clusterId)?.severity);
}

/**
 * GATE-EXEC-COPILOT-BODY-TO-JUDGE: the verdict the ledger persists once the judge acted on the Copilot body cluster.
 * A `clean` fan-in verdict rises to `findings_present` when an acted Copilot finding has a blocking severity.
 * An act with `remedyKind: "evidence_only"` is no open act item and raises nothing; the callers leave it out.
 * Shared by judge-pass and the findings-log writer so the two ledgers of one round carry one verdict.
 */
export function raiseVerdictForActedCopilotBlock(verdict: string, actedCopilotSeverities: string[], blockingSeverities: readonly string[]) {
  return verdict === "clean" && actedCopilotSeverities.some((severity) => blockingSeverities.includes(severity)) ? "findings_present" : verdict;
}

/**
 * Spec-authority covers the findings read only: drop a decision the judge keyed at an appended cluster, the pinned Copilot
 * body or a second-model finding (both keep their relevance disposition). A work order with neither leaves the verdict unchanged.
 */
export function withoutCopilotBodyDecision(verdict: any, order: any) {
  const appended = APPENDED_JUDGE_SOURCES.flatMap((source) => source.clusterIds(order));
  if (appended.length === 0 || !Array.isArray(verdict?.decisions)) return verdict;
  return { ...verdict, decisions: verdict.decisions.filter((d: any) => !appended.includes(d?.index)) };
}
