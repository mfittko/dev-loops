// Carried convergence: the ONE shared predicate deciding whether a
// post-convergence head bump carries forward the prior converged Copilot
// review instead of forcing a fresh blocking round (ADR 0012, amended by
// ADR 0090). request-copilot-review.mjs (marker site, cap site, below-cap
// site), copilot-pr-handoff.mjs (round-cap reopen),
// detect-pr-gate-coordination-state.mjs (postConvergenceReviewSuppressed) and
// merge-pr.mjs (converged_once) all call the
// resolvers here. The request tool never re-requests on a head the detector
// reports as carried, and the detector never reports carried on a head where
// the request tool would re-request.
//
// The converged-once rule carries a converged latest review across any delta.
// The operator marker carries it only across a docs-only or integrate-only
// delta.
//
// FAIL CLOSED in every uncertain case: an outstanding request on the current
// head, any unresolved review thread (or an unreadable thread list), no prior
// submitted Copilot review on an earlier head, or a body-only
// changes-recommended/unrecognized latest review with no thread of its own
// and no trusted disposition record all refuse to carry.
import { runChild as defaultRunChild } from "../_cli-primitives.mts";
import { compareCommits, readPrBaseRefName } from "@dev-loops/core/github/ci-reads";
import { resolveConvergenceCarryForward } from "@dev-loops/core/loop/gate-carry-forward";
import { parseReviewThreads } from "@dev-loops/core/github/review-threads";
import { extractReviewCommitSha, isCopilotErrorReview, summarizeGateReviewCommentMarkers } from "@dev-loops/core/github/copilot-helpers";
import { isSanctionedCopilotReviewerLogin } from "@dev-loops/core/github/comment-trust";
import { isRoundRefused } from "@dev-loops/core/loop/review-round-cap";
import { fetchGithubReviewThreadsPayload } from "../github/capture-review-threads.mts";
import {
  isBodyOnlyBlockingReview,
  resolveCopilotBodyDisposition,
  resolveLatestCopilotReview,
  reviewHasOwnThread,
} from "../github/_copilot-body-disposition.mts";
import { fetchGateEvidenceComments } from "../github/_gate-finding-surface.mts";
import { readSuppressionMarker } from "./_post-convergence-review-suppression.mts";

// The compare API caps `files` at 300 entries per page; a returned list AT
// that cap may be truncated, so a >=300-file delta is never "provably
// pure-doc" from one page.
export const COMPARE_FILES_PAGE_CAP = 300;

interface PrTarget { repo: string; pr: number | string }
interface DeltaTarget { repo: string; base: string; head: string }
type ClassifyRules = any;
export interface CarryRuntime {
  env?: NodeJS.ProcessEnv;
  ghCommand?: string;
  runChild?: typeof defaultRunChild;
  checkpointDir?: string;
  cwd?: string;
  repoRoot?: string;
}

// The compare read that merge-pr replays through its `runChild`, so it keeps the `gh` call. It serves
// fetchDeltaChangedFiles and the significant change. A failed call, a non-zero exit and output that is
// no JSON give `payload: null`; a thrown call is also returned in `thrown`.
export async function readCompare(
  { repo, base, head }: DeltaTarget,
  { env = process.env, ghCommand = "gh", runChild = defaultRunChild }: CarryRuntime = {},
): Promise<{ path: string; payload: ComparePayload | null; thrown?: unknown }> {
  const path = `repos/${repo}/compare/${base}...${head}`;
  let result;
  try {
    result = await runChild(ghCommand, ["api", path], env, undefined, { timeoutMs: 60_000 });
  } catch (thrown) {
    return { path, payload: null, thrown };
  }
  if (result?.code !== 0) return { path, payload: null };
  try {
    return { path, payload: JSON.parse(result.stdout) };
  } catch {
    return { path, payload: null };
  }
}

export interface ComparePayload {
  status?: string;
  files?: Array<{ filename?: string; status?: string; changes?: number; additions?: number; deletions?: number; patch?: string }>;
}

// The carry decision on a compare answer: the changed-file paths, or null on ANY uncertainty so the
// caller re-opens the round: no payload, a non-linear advance (status !== "ahead"), any rename/copy
// entry (a destination-path classification could misread a code file moved to a doc path as pure-doc),
// a possibly-truncated 300-file page, a missing files array, or any entry without a filename (an
// unnamed entry cannot be classified).
export function decideDeltaFiles(payload: ComparePayload | null): string[] | null {
  if (payload?.status !== "ahead") {
    return null;
  }
  const files = payload.files;
  if (!Array.isArray(files) || files.length >= COMPARE_FILES_PAGE_CAP) {
    return null;
  }
  const changed: string[] = [];
  for (const file of files) {
    if (file?.status === "renamed" || file?.status === "copied") {
      return null;
    }
    if (typeof file?.filename !== "string" || file.filename.trim().length === 0) {
      return null;
    }
    changed.push(file.filename);
  }
  return changed;
}

// The delta between two heads from one compare read; null when the read fails
// or its answer is uncertain.
export async function readDeltaChangedFiles({ repo, base, head }: DeltaTarget, { env = process.env, runChild }: CarryRuntime = {}) {
  // A caller that counts its GitHub reads hangs `countCalls` on its `runChild`.
  (runChild as any)?.countCalls?.(1);
  try {
    return decideDeltaFiles(await compareCommits({ repo, base, head }, { env }));
  } catch {
    return null;
  }
}

// The same rules over the answer of readCompare. merge-pr replays a captured answer through it.
export async function fetchDeltaChangedFiles(target: DeltaTarget, runtime: CarryRuntime = {}) {
  return decideDeltaFiles((await readCompare(target, runtime)).payload);
}

// The PR's base branch name, for the base-relative convergence reduction.
// Returns "" on any failure: the caller then skips the reduction and keeps
// the raw delta, so a non-doc delta still re-opens the round.
export async function fetchPrBaseRefName({ repo, pr }: PrTarget, { env = process.env, runChild }: CarryRuntime = {}): Promise<string> {
  (runChild as any)?.countCalls?.(1);
  try {
    return await readPrBaseRefName({ repo, pr }, { env });
  } catch {
    return "";
  }
}

// The most recent SUBMITTED Copilot review (resolveLatestCopilotReview owns
// the selection and its fail-closed tie rule).
export function getLastCopilotReview(prData: any) {
  return resolveLatestCopilotReview(prData).review;
}

export function getLastCopilotReviewHeadSha(prData: any): string | null {
  const review = getLastCopilotReview(prData);
  const sha = review?.commit?.oid ?? review?.commit_id;
  return typeof sha === "string" && sha.trim().length > 0 ? sha.trim() : null;
}

// The shared delta basis: compare last-reviewed-head..current-head, then
// reduce it to the PR-own (base-relative) delta before classifying, so an
// integrate-only base move carries like a pure doc/prose bump. Returns the
// carry decision when it carries, else null. Read order: compare
// last..head, baseRefName, compare base..head.
export async function resolveConvergenceCarry(
  { repo, pr, rules = null }: PrTarget & { rules?: ClassifyRules },
  runtime: CarryRuntime | undefined,
  { lastReviewSha, currentHeadSha }: { lastReviewSha?: string | null; currentHeadSha?: string | null },
) {
  if (!lastReviewSha || !currentHeadSha || lastReviewSha === currentHeadSha) {
    return null;
  }
  const deltaChangedFiles = await readDeltaChangedFiles({ repo, base: lastReviewSha, head: currentHeadSha }, runtime);
  if (deltaChangedFiles === null) {
    return null;
  }
  const baseRef = await fetchPrBaseRefName({ repo, pr }, runtime);
  let convergenceDelta = deltaChangedFiles;
  let deltaComplete = false;
  if (baseRef.length > 0) {
    const prOwn = await readDeltaChangedFiles({ repo, base: baseRef, head: currentHeadSha }, runtime);
    if (prOwn !== null) {
      const prOwnSet = new Set(prOwn);
      convergenceDelta = deltaChangedFiles.filter((file) => prOwnSet.has(file));
      deltaComplete = true;
    }
  }
  const convergence = resolveConvergenceCarryForward({ changedFiles: convergenceDelta, deltaComplete, rules });
  return convergence.carryForward ? convergence : null;
}

// Raw-delta classification without the base-relative reduction. Used only by
// withdraw-copilot-review-request.mjs to decide whether an operator MAY
// withdraw a stranded request; the suppression decisions use
// resolveConvergenceCarry above. Returns `{ carryForward: false }` whenever the
// delta is unavailable or unproven.
export async function classifyDeltaSinceLastReview({ repo, base, head, rules = null }: DeltaTarget & { rules?: ClassifyRules }, runtime: CarryRuntime = {}) {
  const deltaChangedFiles = await readDeltaChangedFiles({ repo, base, head }, runtime);
  if (deltaChangedFiles === null) {
    return { carryForward: false, reason: "delta since the last reviewed head is unavailable or unproven (fail-closed)" };
  }
  return resolveConvergenceCarryForward({ changedFiles: deltaChangedFiles, rules });
}

// Live thread facts. Returns null when the thread list cannot be read, which
// every caller treats as "not carried".
async function fetchThreadFacts({ repo, pr }: PrTarget, runtime?: CarryRuntime) {
  try {
    const parsed = parseReviewThreads(await fetchGithubReviewThreadsPayload({ repo, pr }, runtime));
    return { unresolvedThreadCount: parsed.summary.unresolvedThreads, reviewThreads: parsed.threads };
  } catch {
    return null;
  }
}

// COPILOT-STATE-CONVERGED-BELOW-CAP: the shared round-cap predicate (ADR 0208)
// asks whether the next Copilot round is still allowed. Missing or invalid
// inputs mean "not below the cap" (legacy behavior).
export function isBelowCopilotRoundCap({ copilotReviewRoundCount, effectiveCap }: { copilotReviewRoundCount?: number; effectiveCap?: number } = {}) {
  return Number.isInteger(copilotReviewRoundCount) && Number.isInteger(effectiveCap) && effectiveCap! > 0
    && !isRoundRefused(copilotReviewRoundCount! + 1, effectiveCap!);
}

// A submitted Copilot review on the current head keeps the current-head rules,
// so the below-cap rule applies only when the current head has none.
export function hasCurrentHeadCopilotReview(prData: any, currentHeadSha: string) {
  const reviews: any[] = Array.isArray(prData?.reviews) ? prData.reviews : [];
  return reviews.some((r) => r?.state !== "PENDING" && isSanctionedCopilotReviewerLogin(r?.author?.login) && !isCopilotErrorReview(r)
    && extractReviewCommitSha(r) === currentHeadSha);
}

// The Copilot gate has passed when a pre_approval_gate marker exists on the PR
// for any head. The marker is read from both verdict surfaces (issue comments and
// PR reviews, as every checkpoint consumer does). An unreadable comment stream
// or PR-review stream returns null (fail closed; finishCarry refuses with
// copilot_reviews_unreadable).
async function isCopilotGatePassed({ repo, pr }: PrTarget, { env = process.env, ghCommand = "gh", runChild = defaultRunChild }: CarryRuntime = {}) {
  try {
    // _gate-finding-surface is untyped as yet; it takes `env` and `ghCommand` through this runtime.
    const { comments, surfaces } = await fetchGateEvidenceComments({ repo, pr }, { env, ghCommand, runChild, reportSurfaces: true } as { reportSurfaces: boolean }) as { comments: any[]; surfaces: string[] };
    if (!surfaces.includes("review")) return null;
    return (summarizeGateReviewCommentMarkers(comments) as any).pre_approval_gate?.visible === true;
  } catch {
    return null;
  }
}

// The shared tail of both carry paths, run after the delta carries: zero
// unresolved threads, then the body-only condition on the prior review.
// `prData` supplies the prior review through resolveLatestCopilotReview, so a
// timestamp tie with two body-blocking latest reviews refuses to carry.
interface CarryFacts extends PrTarget {
  currentHeadSha: string;
  prData: any;
  unresolvedThreadCount?: number;
  reviewThreads?: any[];
}

async function finishCarry(
  { repo, pr, currentHeadSha, prData, sourceHeadSha, delta, source, unresolvedThreadCount, reviewThreads, belowCap = false }: CarryFacts & { sourceHeadSha: string; delta: { reason: string }; source: "converged_once" | "marker"; belowCap?: boolean },
  runtime?: CarryRuntime,
) {
  const { review: priorReview, ambiguousBlockingTie } = resolveLatestCopilotReview(prData);
  const sourceReviewId = priorReview?.id !== null && priorReview?.id !== undefined ? String(priorReview.id) : null;
  const bodyBlocking = isBodyOnlyBlockingReview(priorReview);
  let threadFacts: { unresolvedThreadCount?: number; reviewThreads?: any[] } | null = { unresolvedThreadCount, reviewThreads };
  if (typeof unresolvedThreadCount !== "number" || ((bodyBlocking || belowCap) && !Array.isArray(reviewThreads))) {
    threadFacts = await fetchThreadFacts({ repo, pr }, runtime);
    if (threadFacts === null) {
      return { carried: false, reason: "the review-thread list is unavailable" };
    }
  }
  if (threadFacts.unresolvedThreadCount !== 0) {
    return { carried: false, reason: `${threadFacts.unresolvedThreadCount} unresolved review thread(s) remain; carried convergence refused (COPILOT-STATE-CARRIED-CONVERGENCE)` };
  }
  if (ambiguousBlockingTie) {
    return { carried: false, reason: "two or more latest Copilot reviews share a timestamp and carry a body finding; no single review owns it" };
  }
  const carried = { carried: true as const, source, sourceReviewId, sourceHeadSha, reason: delta.reason, bodyDisposition: null };
  const ownThread = reviewHasOwnThread(threadFacts.reviewThreads, sourceReviewId);
  // COPILOT-STATE-CONVERGED-BELOW-CAP: below the cap an unclean review never converges
  // before the Copilot gate passes; only an operator record on a body-only review does.
  let belowCapUnclean = false;
  if (source === "converged_once" && belowCap && (bodyBlocking || ownThread)) {
    const gatePassed = await isCopilotGatePassed({ repo, pr }, runtime);
    if (gatePassed === null) {
      return { carried: false, reason: "copilot_reviews_unreadable: the gate-evidence comments could not be read; carried convergence refused (fail-closed)" };
    }
    belowCapUnclean = !gatePassed;
  }
  if (belowCapUnclean && ownThread) {
    return { carried: false, reason: "convergence refused: the latest Copilot review has findings and the round cap is not reached; re-request Copilot (COPILOT-STATE-CONVERGED-BELOW-CAP)" };
  }
  if (!bodyBlocking || ownThread) {
    return carried;
  }
  const record = await resolveCopilotBodyDisposition(
    { repo, pr, headSha: currentHeadSha, reviewId: sourceReviewId, reviewCommitSha: sourceHeadSha, preferOperator: belowCapUnclean },
    runtime,
  );
  if (!record.cleared) {
    return {
      carried: false,
      reason: `the prior Copilot review is body-only changes-recommended or unrecognized with no thread of its own and no trusted disposition record naming it`,
    };
  }
  if (belowCapUnclean && record.disposition?.operator !== true) {
    return { carried: false, reason: "a fix-form disposition does not converge a body-only review below the round cap (COPILOT-STATE-CONVERGED-BELOW-CAP)" };
  }
  return { ...carried, bodyDisposition: record.disposition };
}

const CONVERGED_ONCE_DELTA = Object.freeze({
  reason: "the latest Copilot review converged on an earlier head; converged-once mode does not check the delta, and pre_approval_gate covers the current head",
});

/**
 * The carried-convergence predicate. All of the following must hold:
 *  1. no Copilot review request is outstanding on the current head;
 *  2. the latest submitted Copilot review exists on a head other than the
 *     current head;
 *  3. zero unresolved review threads;
 *  4. the latest review's body is not changes-recommended/unrecognized, OR
 *     that review opened at least one (now resolved) thread of its own, OR a
 *     trusted disposition record names that review for the current head.
 *
 * A converged latest review stands for every later head, whatever the delta
 * (converged-once, ADR 0090). The result carries `source: "converged_once"`.
 *
 * `reviewThreads` is the parsed thread list (parseReviewThreads().threads).
 * Thread facts are fetched live only when the caller does not pass them.
 *
 * @returns {Promise<{ carried: true, source: "converged_once", sourceReviewId: string|null, sourceHeadSha: string, reason: string, bodyDisposition: object|null }
 *   | { carried: false, reason: string }>}
 */
export async function resolveCarriedConvergence({
  repo,
  pr,
  currentHeadSha,
  prData,
  copilotReviewRequestStatus,
  unresolvedThreadCount,
  reviewThreads,
  copilotReviewRoundCount,
  effectiveCap,
}: CarryFacts & { copilotReviewRequestStatus?: string; copilotReviewRoundCount?: number; effectiveCap?: number }, runtime: CarryRuntime = {}) {
  if (copilotReviewRequestStatus !== "none") {
    return { carried: false, reason: "a Copilot review request is outstanding on the current head" };
  }
  if (typeof unresolvedThreadCount === "number" && unresolvedThreadCount !== 0) {
    return { carried: false, reason: `${unresolvedThreadCount} unresolved review thread(s) remain` };
  }
  const priorReview = getLastCopilotReview(prData);
  const lastReviewSha = getLastCopilotReviewHeadSha(prData);
  if (!priorReview || !lastReviewSha || !currentHeadSha || lastReviewSha === currentHeadSha) {
    return { carried: false, reason: "no prior submitted Copilot review on an earlier head" };
  }
  return finishCarry(
    { repo, pr, currentHeadSha, prData, sourceHeadSha: lastReviewSha, delta: CONVERGED_ONCE_DELTA, source: "converged_once", unresolvedThreadCount, reviewThreads, belowCap: isBelowCopilotRoundCap({ copilotReviewRoundCount, effectiveCap }) && !hasCurrentHeadCopilotReview(prData, currentHeadSha) },
    runtime,
  );
}

/**
 * Operator-marker suppression: withdraw-copilot-review-request.mjs recorded a
 * marker for this exact head after an explicit operator withdrawal. The
 * marker never suppresses on its own: the request status must be "none", the
 * live last-reviewed head must equal the marker's claim, the live delta must
 * carry on the shared basis (resolveConvergenceCarry), and the shared tail
 * (zero unresolved threads, the body-only condition) must hold. Any further
 * push changes the head and the marker stops matching.
 *
 * `runtime.checkpointDir` overrides the marker location (tests). Returns the
 * same shape as resolveCarriedConvergence with `source: "marker"`.
 */
export async function resolvePostConvergenceReviewSuppressed({
  repo,
  pr,
  currentHeadSha,
  prData,
  copilotReviewRequestStatus,
  unresolvedThreadCount,
  reviewThreads,
  rules = null,
}: CarryFacts & { copilotReviewRequestStatus?: string; rules?: ClassifyRules }, runtime: CarryRuntime = {}) {
  const refused = (reason: string) => ({ carried: false as const, reason });
  if (copilotReviewRequestStatus !== "none") return refused("a Copilot review request is outstanding on the current head");
  if (typeof unresolvedThreadCount === "number" && unresolvedThreadCount !== 0) return refused(`${unresolvedThreadCount} unresolved review thread(s) remain`);
  const marker = await readSuppressionMarker({ repo, pr, headSha: currentHeadSha }, { checkpointDir: runtime.checkpointDir });
  if (!marker || marker.headSha !== currentHeadSha) return refused("no operator suppression marker for the current head");
  const liveLastReviewedHeadSha = getLastCopilotReviewHeadSha(prData);
  if (!liveLastReviewedHeadSha || liveLastReviewedHeadSha !== marker.lastReviewedHeadSha) {
    return refused("the marker's last-reviewed head disagrees with the live last Copilot review");
  }
  const delta = await resolveConvergenceCarry({ repo, pr, rules }, runtime, { lastReviewSha: marker.lastReviewedHeadSha, currentHeadSha });
  if (delta === null) return refused("the delta since the prior reviewed head is not provably docs-only or integrate-only");
  return finishCarry(
    {
      repo,
      pr,
      currentHeadSha,
      prData,
      sourceHeadSha: marker.lastReviewedHeadSha,
      delta,
      source: "marker",
      unresolvedThreadCount,
      reviewThreads,
    },
    runtime,
  );
}
