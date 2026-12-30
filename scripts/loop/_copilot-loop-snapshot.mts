// The live read of the Copilot loop snapshot of one PR.
import { runChild as defaultRunChild } from "../_cli-primitives.mts";
import {
  isCopilotLogin,
  classifyReviewThreadsSignal,
  parseReviewThreads,
  summarizeCopilotReviews,
} from "../_core-helpers.mts";
import { fetchGithubReviewThreadsPayload } from "../github/_review-threads-read.mts";
import { buildSnapshotFromPrFacts, normalizeSnapshot } from "@dev-loops/core/loop/copilot-loop-state";
import {
  normalizeHeadScopedCiContract,
  deriveLoopCiStatusFromRollup,
} from "@dev-loops/core/loop/copilot-ci-status";
import { observeHeadCiSignals } from "../github/observe-head-ci.mts";
import { resolveRepoRoot } from "./_repo-root-resolver.mts";
import { resolveCopilotReviewRequestStatus } from "./_copilot-review-request-status.mts";
import { readRequestNotObservable } from "./_unobservable-review-request-record.mts";
import { resolveCurrentHeadBodyFeedback } from "../github/_copilot-body-disposition.mts";

interface Target {
  repo: string;
  pr: number;
}

interface Seams {
  env: NodeJS.ProcessEnv;
  ghCommand: string;
  runChild?: typeof defaultRunChild;
}

/** One check of the status check rollup: a check run has a name, a commit status a context. */
interface RollupEntry {
  name?: string;
  context?: string;
}

/** The reviews that summarizeCopilotReviews returns. */
type ReviewSummary = ReturnType<typeof summarizeCopilotReviews>;

async function fetchPrView({ repo, pr }: Target, { env, ghCommand, runChild = defaultRunChild }: Seams) {
  const result = await runChild(
    ghCommand,
    ["pr", "view", String(pr), "--repo", repo, "--json", "headRefOid,isDraft,state,number,reviews,statusCheckRollup,mergeable,mergeStateStatus,baseRefName"],
    env,
  );
  if (result.code !== 0) {
    const detail = result.stderr.trim() || `exit code ${result.code}`;
    if (/no pull requests found/i.test(detail) || /could not find pull request/i.test(detail)) {
      return null;
    }
    throw new Error(`gh command failed: ${detail}`);
  }
  let payload;
  try {
    payload = JSON.parse(result.stdout);
  } catch {
    throw new Error(`Invalid JSON from gh: ${result.stdout.trim() || "<empty>"}`);
  }
  return payload;
}
function extractPrVisibleCheckNames(statusCheckRollup: unknown) {
  if (!Array.isArray(statusCheckRollup)) return [];
  return (statusCheckRollup as RollupEntry[])
    .map((entry) => entry?.name || entry?.context)
    .filter((name): name is string => typeof name === "string" && name.length > 0);
}

async function fetchCurrentHeadCiEvidence({ repo, headSha, prVisibleCheckNames }: { repo: string; headSha: string; prVisibleCheckNames: string[] }, { env, runChild = defaultRunChild }: Seams) {
  const { checkRuns, statuses } = await observeHeadCiSignals(
    { repo, headSha, prVisibleCheckNames },
    { env, runChild },
  );
  // Project the raw check-runs signals into the detector's shape. Unlike the CI
  // watcher, a failed read (checkRuns.ok === false) reads as a MISSING signal
  // (null), not a hard pending: the detector may still classify from the one
  // surviving provider. It surfaces both hidden and loop-derived (gate-evidence)
  // failures via excludedFailureDetails, and uses the RAW check-run count so a
  // head whose only checks are hidden/loop-derived is not seen as check-less.
  const checkRunsSignal = checkRuns.ok
    ? {
        ...checkRuns.visibleSignal,
        unsupportedCompleted: checkRuns.fullSignal?.unsupportedCompleted,
        excludedFailureDetails: [...(checkRuns.excludedSignal?.failureDetails ?? []), ...checkRuns.loopDerivedFailureDetails],
      }
    : null;
  const checkRunsCount = checkRuns.ok ? checkRuns.rawCount : null;
  const commitStatus = statuses.ok ? statuses.commitStatus : null;
  const statusesCount = statuses.ok ? statuses.rawCount : null;
  const commitStatusExcludedFailureDetails = statuses.ok ? statuses.excludedFailureDetails : [];
  if (checkRunsSignal === null && commitStatus === null) {
    return null;
  }
  const mergedStatus = normalizeHeadScopedCiContract({
    checkRunsStatus: checkRunsSignal?.status ?? "none",
    commitStatus: commitStatus ?? "none",
    checkRunsUnsupportedCompleted: checkRunsSignal?.unsupportedCompleted ?? false,
  }).overallStatus;
  return {
    status: mergedStatus,
    observedZeroSuitesAndStatuses: checkRunsCount === 0 && statusesCount === 0,
    failureDetails: checkRunsSignal?.failureDetails ?? [],
    excludedFailureDetails: [
      ...new Set([...(checkRunsSignal?.excludedFailureDetails ?? []), ...commitStatusExcludedFailureDetails]),
    ],
  };
}
function hasSubmittedCopilotReviewOffCurrentHead(reviewSummary: ReviewSummary, currentHeadSha: string | null) {
  if (currentHeadSha == null) {
    return false;
  }
  const reviews = Array.isArray(reviewSummary?.copilotReviews) ? reviewSummary.copilotReviews : [];
  for (const review of reviews) {
    const state = typeof review?.state === "string" ? review.state.toUpperCase() : "";
    if (state === "PENDING") {
      continue;
    }
    const commitSha = typeof review?.commit?.oid === "string"
      ? review.commit.oid
      : (typeof review?.commit_id === "string" ? review.commit_id : null);
    if (commitSha && commitSha !== currentHeadSha) {
      return true;
    }
  }
  return false;
}


// GitHub returns mergeable/mergeStateStatus as canonical uppercase GraphQL
// enums, but normalize defensively (trim + uppercase, empty → null) so the
// pickup preflight's exact string guards can never miss a conflicted state.
function normalizeMergeEnum(value: unknown) {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toUpperCase();
  return normalized.length > 0 ? normalized : null;
}

export async function autoDetectSnapshot(
  { repo, pr, draftGateResetAtMs, checkpointDir }: Target & { draftGateResetAtMs?: number | null; checkpointDir?: string },
  { env = process.env, ghCommand = "gh", runChild = defaultRunChild, cwd }: Partial<Seams> & { cwd?: string } = {},
) {
  const prData = await fetchPrView({ repo, pr }, { env, ghCommand, runChild });
  if (prData === null) {
    return normalizeSnapshot({ prExists: false });
  }
  const prState = typeof prData.state === "string" ? prData.state.toUpperCase() : "OPEN";
  const prMerged = prState === "MERGED";
  const prClosed = prState === "CLOSED";
  if (prMerged || prClosed) {
    return normalizeSnapshot({
      prExists: true,
      prNumber: typeof prData.number === "number" ? prData.number : pr,
      prMerged,
      prClosed,
    });
  }
  const prHeadSha = typeof prData.headRefOid === "string" && prData.headRefOid.trim().length > 0
    ? prData.headRefOid.trim()
    : null;
  const reviewSummary = summarizeCopilotReviews(prData.reviews, { headSha: prHeadSha, draftGateResetAtMs });
  // Exclude the loop's own gate-evidence check: its conclusion is derived
  // from the loop's own progress, so it must never block the pre_approval step
  // that would turn it green.
  const fallbackDerivation = deriveLoopCiStatusFromRollup(prData.statusCheckRollup);
  const fallbackCiStatus = fallbackDerivation.status;
  const copilotReviewRequestStatus = await resolveCopilotReviewRequestStatus(
    { repo, pr, reviewSummary },
    { env, runChild },
  );
  let unresolvedThreadCount = 0;
  let actionableThreadCount = 0;
  let lastCopilotRoundMaxSignal = null;
  let reviewThreads = [];
  let skippedUntrusted = [];
  try {
    const threadsPayload = await fetchGithubReviewThreadsPayload({ repo, pr }, { env, ghCommand, runChild });
    const parsed = parseReviewThreads(threadsPayload);
    unresolvedThreadCount = parsed.summary.unresolvedThreads;
    actionableThreadCount = parsed.summary.actionableThreads;
    reviewThreads = parsed.threads;
    skippedUntrusted = parsed.skippedUntrusted;
    lastCopilotRoundMaxSignal = classifyReviewThreadsSignal(parsed, isCopilotLogin);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not determine review-thread state: ${detail}`);
  }
  const shouldRefreshCurrentHeadCi =
    prHeadSha !== null
    && fallbackCiStatus === "success"
    && hasSubmittedCopilotReviewOffCurrentHead(reviewSummary, prHeadSha);
  const prVisibleCheckNames = extractPrVisibleCheckNames(prData.statusCheckRollup);
  let currentHeadCiStatus = fallbackCiStatus;
  let failureDetails: NonNullable<Awaited<ReturnType<typeof fetchCurrentHeadCiEvidence>>>["failureDetails"] = [];
  let excludedFailureDetails = fallbackDerivation.excludedFailureDetails;
  if (shouldRefreshCurrentHeadCi) {
    const refreshed = await fetchCurrentHeadCiEvidence({ repo, headSha: prHeadSha, prVisibleCheckNames }, { env, ghCommand, runChild });
    currentHeadCiStatus = refreshed?.status ?? "none";
    failureDetails = refreshed?.failureDetails ?? [];
    excludedFailureDetails = refreshed?.excludedFailureDetails ?? [];
  }
  // Shared with detect-pr-gate-coordination-state.mjs and the request tool: a
  // trusted copilot-body-disposition record clears the body finding.
  const bodyRuntime = { env, ghCommand, runChild, cwd };
  const bodyFeedback = await resolveCurrentHeadBodyFeedback(
    // cast: a payload without a head gives null, which the resolver refuses or ignores as before.
    { repo, pr, headSha: prHeadSha as string, reviewSummary, reviewThreads },
    bodyRuntime,
  );
  const snapshot = buildSnapshotFromPrFacts({
    prData,
    prNumber: pr,
    copilotReviewRequestStatus,
    copilotReviewPresent: reviewSummary.copilotReviewPresent,
    copilotReviewOnCurrentHead: reviewSummary.hasSubmittedReviewOnCurrentHead,
    unresolvedThreadCount,
    actionableThreadCount,
    copilotReviewRoundCount: reviewSummary.completedCopilotReviewRounds,
    copilotErrorReviewCountOnCurrentHead: reviewSummary.errorReviewCountOnCurrentHead,
    lastCopilotRoundMaxSignal,
    ciStatus: currentHeadCiStatus,
    failureDetails,
    excludedFailureDetails,
    copilotBodyFeedbackUnresolved: bodyFeedback.copilotBodyFeedbackUnresolved,
    copilotPriorHeadBodyFeedbackUnresolved: bodyFeedback.copilotPriorHeadBodyFeedbackUnresolved,
    copilotRequestNotObservable: await readRequestNotObservable(
      { repo, pr, headSha: prHeadSha, baseRef: typeof prData.baseRefName === "string" && prData.baseRefName.trim() ? `origin/${prData.baseRefName.trim()}` : null, repoRoot: cwd ?? resolveRepoRoot(process.cwd()) },
      // cast: the record reader is untyped; its defaults alone do not name checkpointDir.
      { checkpointDir } as Parameters<typeof readRequestNotObservable>[1],
    ),
  });
  // Merge-state facts drive the base-integration preflight (never CI-wait on a
  // CONFLICTING/DIRTY branch — GitHub cannot dispatch CI there). Carried as
  // passthrough fields the loop interpreter ignores; only the pickup preflight
  // reads them. Normalize the two enum fields to trimmed-uppercase (empty → null)
  // so the preflight's exact DIRTY/CONFLICTING/BEHIND matches can never miss a
  // conflicted state on a casing/whitespace variance and re-open the deadlock.
  return {
    ...snapshot,
    ...(skippedUntrusted.length > 0 ? { skippedUntrusted } : {}),
    mergeable: normalizeMergeEnum(prData.mergeable),
    mergeStateStatus: normalizeMergeEnum(prData.mergeStateStatus),
    baseRefName: typeof prData.baseRefName === "string" && prData.baseRefName.trim().length > 0
      ? prData.baseRefName.trim()
      : null,
  };
}
