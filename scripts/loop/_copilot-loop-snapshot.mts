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
import { resolveDraftGateAdjustedRoundCount } from "../github/_round-ledger.mts";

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
    readFailed: !checkRuns.ok || !statuses.ok,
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

/** The value of a fact that the caller did not read. The snapshot reads it as no signal. */
export const NOT_READ = "not_read";

interface FactsTarget extends Target {
  /** The pull request payload of the caller: head, state, reviews and check rollup. */
  prData: any;
  /** Round reset that the caller resolved (null: none); absent, it is resolved here. */
  draftGateResetAtMs?: number | null;
  /** Threads that the caller already read; absent, they are read here. */
  parsedThreads?: ReturnType<typeof parseReviewThreads>;
  /** A requested-reviewers answer that the caller already read. */
  copilotRequested?: boolean;
}

interface OptionalReads {
  signal?: boolean;
  /** "keep_rollup": a second CI read that fails or throws counts as not read. */
  currentHeadCi?: boolean | "keep_rollup";
  requestNotObservable?: { repoRoot: string; checkpointDir?: string; baseOnlyMerge?: unknown };
}

/** The Copilot facts of one PR head, as the input of buildSnapshotFromPrFacts. */
export async function readCopilotFacts(
  { repo, pr, prData, draftGateResetAtMs, parsedThreads, copilotRequested }: FactsTarget,
  reads: OptionalReads,
  runtime: Partial<Seams> & { cwd?: string },
) {
  const headSha = typeof prData?.headRefOid === "string" && prData.headRefOid.trim().length > 0
    ? prData.headRefOid.trim()
    : null;
  const reviewSummary = summarizeCopilotReviews(prData?.reviews, { headSha, draftGateResetAtMs });
  const copilotReviewRequestStatus = await resolveCopilotReviewRequestStatus(
    { repo, pr, reviewSummary, copilotRequested },
    runtime,
  );
  let threads = parsedThreads;
  if (!threads) {
    try {
      threads = parseReviewThreads(await fetchGithubReviewThreadsPayload({ repo, pr }, runtime));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Could not determine review-thread state: ${detail}`);
    }
  }
  // Without a second read, buildSnapshotFromPrFacts derives CI from the rollup of the payload.
  let currentHeadCi: { ciStatus?: string; failureDetails?: string[]; excludedFailureDetails?: string[] } = {};
  if (reads.currentHeadCi && headSha !== null
    // The loop's own gate-evidence check is excluded from the rollup status.
    && deriveLoopCiStatusFromRollup(prData.statusCheckRollup).status === "success"
    && hasSubmittedCopilotReviewOffCurrentHead(reviewSummary, headSha)) {
    const keepRollup = reads.currentHeadCi === "keep_rollup";
    let refreshed: Awaited<ReturnType<typeof fetchCurrentHeadCiEvidence>> = null;
    try {
      refreshed = await fetchCurrentHeadCiEvidence(
        { repo, headSha, prVisibleCheckNames: extractPrVisibleCheckNames(prData.statusCheckRollup) },
        // cast: the CI reader uses env and runChild only.
        runtime as Seams,
      );
    } catch (error) {
      if (!keepRollup) throw error;
    }
    // A failed provider with no status from the other one is no read; a status that the other one reports stands.
    if (!keepRollup || (refreshed && !(refreshed.readFailed && refreshed.status === "none"))) {
      currentHeadCi = {
        ciStatus: refreshed?.status ?? "none",
        failureDetails: refreshed?.failureDetails ?? [],
        excludedFailureDetails: refreshed?.excludedFailureDetails ?? [],
      };
    }
  }
  // A trusted copilot-body-disposition record clears the body finding.
  const bodyFeedback = await resolveCurrentHeadBodyFeedback(
    // cast: a payload without a head gives null, which the resolver refuses or ignores.
    { repo, pr, headSha: headSha as string, reviewSummary, reviewThreads: threads.threads },
    runtime,
  );
  const unobservable = reads.requestNotObservable;
  const baseRefName = typeof prData?.baseRefName === "string" ? prData.baseRefName.trim() : "";
  const facts = {
    prData,
    prNumber: pr,
    copilotReviewRequestStatus,
    copilotReviewPresent: reviewSummary.copilotReviewPresent,
    copilotReviewOnCurrentHead: reviewSummary.hasSubmittedReviewOnCurrentHead,
    unresolvedThreadCount: threads.summary.unresolvedThreads,
    actionableThreadCount: threads.summary.actionableThreads,
    // A draft_gate that passed again on another head resets the count. A failed gate read keeps the raw count.
    copilotReviewRoundCount: draftGateResetAtMs === undefined && reviewSummary.completedCopilotReviewRounds > 0
      ? await resolveDraftGateAdjustedRoundCount(
        { repo, pr, currentHeadSha: headSha, reviews: prData.reviews, rawCount: reviewSummary.completedCopilotReviewRounds },
        // cast: the gate-comment reader uses env, ghCommand and runChild only.
        runtime as Parameters<typeof resolveDraftGateAdjustedRoundCount>[1],
      )
      : reviewSummary.completedCopilotReviewRounds,
    copilotErrorReviewCountOnCurrentHead: reviewSummary.errorReviewCountOnCurrentHead,
    lastCopilotRoundMaxSignal: reads.signal ? classifyReviewThreadsSignal(threads, isCopilotLogin) : NOT_READ,
    ...currentHeadCi,
    copilotBodyFeedbackUnresolved: bodyFeedback.copilotBodyFeedbackUnresolved,
    copilotPriorHeadBodyFeedbackUnresolved: bodyFeedback.copilotPriorHeadBodyFeedbackUnresolved,
    copilotRequestNotObservable: unobservable
      ? await readRequestNotObservable(
        { repo, pr, headSha, baseRef: baseRefName ? `origin/${baseRefName}` : null, repoRoot: unobservable.repoRoot },
        // cast: the record reader is untyped; its defaults alone do not name these keys.
        { checkpointDir: unobservable.checkpointDir, ...(unobservable.baseOnlyMerge ? { baseOnlyMerge: unobservable.baseOnlyMerge } : {}) } as Parameters<typeof readRequestNotObservable>[1],
      )
      : false,
  };
  return { facts, reviewSummary, skippedUntrusted: threads.skippedUntrusted, bodyFeedback };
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
  const { facts, skippedUntrusted } = await readCopilotFacts(
    { repo, pr, prData, draftGateResetAtMs },
    { signal: true, currentHeadCi: true, requestNotObservable: { repoRoot: cwd ?? resolveRepoRoot(process.cwd()), checkpointDir } },
    { env, ghCommand, runChild, cwd },
  );
  const snapshot = buildSnapshotFromPrFacts(facts);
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
