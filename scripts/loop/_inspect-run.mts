// The read-only inspection of one run. `inspect-run`, `steer-loop` and the viewer call it.
import { readFile } from "node:fs/promises";
import { parseJsonText } from "../_core-helpers.mts";
import { readParsedReviewThreads } from "../github/_review-threads-read.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import "@dev-loops/core/config/gh-settings"; // request pacing for these reads
import { isConfigRefusal } from "@dev-loops/core/github/gh";
// The round metrics read the authors and times of these rows, never their text.
import { createGitHubClient, getPullRequestHeadSha, listPullRequestCommits, listPullRequestReviewsPage, listReviewCommentsPage, listTimelinePage } from "@dev-loops/core/github/rest-reads";
import { readExistingCheckpoint } from "./_checkpoint-io.mts";
import { loadCopilotEvidence, loadReviewerEvidence } from "./_loop-evidence.mts";
import { interpretOuterLoopState } from "@dev-loops/core/loop/conductor-routing";
import {
  composeRunInspectionSnapshot,
  deriveRunIdForInspectionTarget,
} from "@dev-loops/core/loop/run-inspection";
import { summarizeCopilotLoopIterations } from "@dev-loops/core/loop/copilot-loop-iterations";
import {
  classifySafePoint,
  getSteeringStatus,
  normalizeSteeringState,
  resolveEffectiveLoopState,
  STEERING_KIND,
} from "@dev-loops/core/loop/steering";
import { validateSteeringStateTarget } from "./_steering-state-file.mts";

export interface InspectRunOptions {
  repo: string;
  pr: number;
  steeringStateFile?: string;
  copilotInputPath?: string;
  reviewerInputPath?: string;
  includeLoopIterations?: boolean;
}

interface GhOptions {
  env?: NodeJS.ProcessEnv;
  ghCommand?: string;
}

type CopilotEvidence = Awaited<ReturnType<typeof loadCopilotEvidence>>;
type ReviewerEvidence = Awaited<ReturnType<typeof loadReviewerEvidence>>;

// The payloads are the parsed answers of GitHub.
function normalizeTimelineReviewRequestEvents(payload: unknown) {
  const events: any[] = Array.isArray(payload) ? payload : [];
  return events
    .filter((event) => event?.event === "review_requested")
    .map((event) => ({
      createdAt: event?.created_at,
      requestedReviewerLogin: event?.requested_reviewer?.login,
    }));
}
function normalizeReviewPayload(payload: unknown) {
  const reviews: any[] = Array.isArray(payload) ? payload : [];
  return reviews.map((review) => ({
    state: review?.state,
    submittedAt: review?.submitted_at ?? review?.created_at,
    authorLogin: review?.user?.login ?? review?.author?.login,
    commitSha: review?.commit_id ?? review?.commit?.oid,
  }));
}
function normalizeReviewCommentsPayload(payload: unknown) {
  const comments: any[] = Array.isArray(payload) ? payload : [];
  return comments.map((comment) => ({
    createdAt: comment?.created_at ?? comment?.createdAt,
    authorLogin: comment?.user?.login ?? comment?.author?.login,
  }));
}
function normalizeCommitsPayload(payload: unknown) {
  const commits: any[] = Array.isArray(payload) ? payload : [];
  return commits.map((item) => ({
    sha: item?.sha ?? item?.commit?.oid,
    committedAt: item?.commit?.committer?.date ?? item?.commit?.author?.date ?? item?.committed_at,
    authorLogin: item?.author?.login ?? item?.committer?.login ?? "",
  }));
}
async function fetchCopilotLoopIterations({ repo, pr, snapshot }: { repo: string; pr: number; snapshot: any }, { env, ghCommand }: GhOptions) {
  const client = await createGitHubClient({ env });
  const { owner, name } = parseRepoSlug(repo);
  // The first page only: a full page marks the metrics as degraded below.
  const first = { owner, repo: name, page: 1, perPage: 100 };
  const [headSha, timelinePayload, reviewsPayload, reviewCommentsPayload, commitsPayload, reviewThreads] = await Promise.all([
    getPullRequestHeadSha(client, { owner, repo: name, pr }),
    listTimelinePage(client, { ...first, issue: pr }),
    listPullRequestReviewsPage(client, { ...first, pr }),
    listReviewCommentsPage(client, { ...first, pr }),
    listPullRequestCommits(client, { ...first, pr }),
    readParsedReviewThreads({ repo, pr }, { env, ghCommand }),
  ]);
  const degradedReasons: string[] = [];
  if (Array.isArray(timelinePayload) && timelinePayload.length >= 100) degradedReasons.push("timeline_page_cap");
  if (Array.isArray(reviewsPayload) && reviewsPayload.length >= 100) degradedReasons.push("reviews_page_cap");
  if (Array.isArray(reviewCommentsPayload) && reviewCommentsPayload.length >= 100) degradedReasons.push("review_comments_page_cap");
  if (Array.isArray(commitsPayload) && commitsPayload.length >= 100) degradedReasons.push("commits_page_cap");
  // Review threads carry no page-cap reason: readParsedReviewThreads
  // paginates the full connection, so the source is always complete.
  return summarizeCopilotLoopIterations({
    reviewRequestEvents: normalizeTimelineReviewRequestEvents(timelinePayload),
    reviews: normalizeReviewPayload(reviewsPayload),
    reviewComments: normalizeReviewCommentsPayload(reviewCommentsPayload),
    commits: normalizeCommitsPayload(commitsPayload),
    reviewThreadSummary: reviewThreads.summary,
    currentHeadSha: typeof headSha === "string" ? headSha : null,
    currentReviewRequestStatus: snapshot?.copilotReviewRequestStatus ?? "none",
    degraded: degradedReasons.length > 0,
    degradedReasons,
  });
}
const CONFIG_LOAD_FAILED_LOOP_ITERATIONS = { available: false, source: "github_pr_timeline", reason: "config_load_failed" };
// Round metrics from already-loaded copilot evidence, and nothing else. The one
// place that decides what `loopIterations` is, so the viewer's round-metrics
// fragment and a full `inspectRun` cannot answer differently.
export async function resolveLoopIterationMetrics(
  { repo, pr, copilotInputPath, copilotEvidence }: { repo: string; pr: number; copilotInputPath?: string; copilotEvidence: CopilotEvidence | null },
  { env = process.env, ghCommand = "gh" }: GhOptions = {},
) {
  if ((copilotEvidence?.snapshot as any)?.prExists === false) {
    return { available: false, source: "github_pr_timeline", reason: "no_pr" };
  }
  if (copilotInputPath !== undefined || copilotEvidence === null) {
    return { available: false, source: "github_pr_timeline", reason: "requires_live_github_facts" };
  }
  try {
    return await fetchCopilotLoopIterations({ repo, pr, snapshot: copilotEvidence.snapshot }, { env, ghCommand });
  } catch {
    return { available: false, source: "github_pr_timeline", reason: "github_fact_capture_failed" };
  }
}

// The deferred round-metrics fragment renders `loopIterations` and nothing else,
// so it fetches copilot evidence plus the 6-call fan-out instead of rebuilding a
// whole snapshot it would throw away.
export async function inspectRunLoopIterations(options: InspectRunOptions, { env = process.env, ghCommand = "gh" }: GhOptions = {}) {
  const { repo, pr, copilotInputPath } = options;
  parseRepoSlug(repo);
  let copilotEvidence: CopilotEvidence | null = null;
  try {
    copilotEvidence = await loadCopilotEvidence({ repo, pr, copilotInputPath }, { env, ghCommand });
  } catch (error: any) {
    // Name a config error; never fall back to a default (matches inspectRun).
    if (error?.code === "config_load_failed") return CONFIG_LOAD_FAILED_LOOP_ITERATIONS;
    if (isConfigRefusal(error)) throw error;
  }
  return resolveLoopIterationMetrics({ repo, pr, copilotInputPath, copilotEvidence }, { env, ghCommand });
}

async function loadSteeringState(steeringStateFile: string) {
  try {
    const text = await readFile(steeringStateFile, "utf8");
    const raw = parseJsonText(text);
    return { state: normalizeSteeringState(raw), loadFailed: false };
  } catch (error: any) {
    if (error && error.code === "ENOENT") {
      return { state: null, loadFailed: false };
    }
    return { state: null, loadFailed: true };
  }
}
export async function inspectRun(options: InspectRunOptions, { env = process.env, ghCommand = "gh" }: GhOptions = {}) {
  // `includeLoopIterations: false` skips the 6-call timeline/reviews/comments/
  // commits/threads fan-out that only feeds the supplementary round metrics, so
  // a caller that renders first and fills them in later (the viewer) can.
  const { repo, pr, steeringStateFile, copilotInputPath, reviewerInputPath, includeLoopIterations = true } = options;
  parseRepoSlug(repo);
  const inspectedAt = new Date().toISOString();
  const evidenceSourceKinds = {
    copilot: copilotInputPath !== undefined ? "input" : "live",
    reviewer: reviewerInputPath !== undefined ? "input" : "live",
  };
  let copilotEvidence: CopilotEvidence | null = null;
  let copilotLiveStatus = "failed";
  let copilotFailureReason: string | null = null;
  try {
    copilotEvidence = await loadCopilotEvidence({ repo, pr, copilotInputPath }, { env, ghCommand });
    copilotLiveStatus = "ok";
  } catch (error: any) {
    // No request can be sent, so there is no inspection to report.
    if (isConfigRefusal(error)) throw error;
    // A config error is not a GitHub fetch failure: name it and keep the evidence dropped (no default refinement).
    // Report read: the inspection writes nothing and still answers; the strict commands name the file and the repair.
    if (error?.code === "config_load_failed") copilotFailureReason = "config_load_failed";
  }
  let reviewerEvidence: ReviewerEvidence | null = null;
  let reviewerLiveStatus = "failed";
  try {
    reviewerEvidence = await loadReviewerEvidence({ repo, pr, reviewerLogin: undefined, reviewerInputPath }, { env, ghCommand });
    reviewerLiveStatus = "ok";
  } catch (error) {
    if (isConfigRefusal(error)) throw error;
  }
  const loopIterations = copilotFailureReason === "config_load_failed" && includeLoopIterations !== false
    ? CONFIG_LOAD_FAILED_LOOP_ITERATIONS
    : includeLoopIterations === false && (copilotEvidence?.snapshot as any)?.prExists !== false
    ? { available: false, source: "github_pr_timeline", reason: "deferred_by_caller" }
    : await resolveLoopIterationMetrics({ repo, pr, copilotInputPath, copilotEvidence }, { env, ghCommand });
  const { checkpoint: existingCheckpoint, filePath: checkpointEvidencePath } = await readExistingCheckpoint(repo, pr, { failSilently: true });
  let outerState;
  let outerAllowedTransitions;
  let outerAction;
  let outerReason;
  const explicitTargetMissing =
    (copilotEvidence?.snapshot as any)?.prExists === false
    || (reviewerEvidence?.snapshot as any)?.prExists === false;
  if (
    !explicitTargetMissing
    && copilotLiveStatus === "ok"
    && reviewerLiveStatus === "ok"
    && copilotEvidence !== null
    && reviewerEvidence !== null
  ) {
    const outerInterpretation = interpretOuterLoopState({
      target: { repo, pr },
      copilotState: copilotEvidence.interpretation.state,
      reviewerState: reviewerEvidence.interpretation.state,
      sourceMode: evidenceSourceKinds.copilot === "live" && evidenceSourceKinds.reviewer === "live"
        ? "authoritative"
        : "snapshot",
      requiresLocalIsolation: false,
    });
    outerState = outerInterpretation.state;
    outerAllowedTransitions = outerInterpretation.allowedTransitions;
    outerAction = outerInterpretation.outerAction;
    outerReason = outerInterpretation.stopReason;
  }
  let steeringEvidence = null;
  let steeringLoadFailed = false;
  let steeringUnavailableReason: string | null = null;
  let steeringReadback: object | null = null;
  const steeringLocatorPath = steeringStateFile ?? null;
  if (steeringLocatorPath !== null) {
    const result = await loadSteeringState(steeringLocatorPath);
    steeringEvidence = result.state;
    steeringLoadFailed = result.loadFailed;
    if (steeringEvidence !== null) {
      const validation = validateSteeringStateTarget(steeringEvidence, {
        repo,
        pr,
        runId: deriveRunIdForInspectionTarget({ pr }),
      });
      if (!validation.ok) {
        steeringEvidence = null;
        steeringUnavailableReason = "mismatched_steering_target";
      } else {
        const steeringStatus = getSteeringStatus(steeringEvidence);
        const resolved = copilotEvidence !== null
          ? resolveEffectiveLoopState(copilotEvidence.snapshot, steeringEvidence, copilotEvidence.refinementConfig)
          : null;
        const queuedStopAtNextSafeGate = steeringEvidence.queuedEvents.some(
          (event: any) => event.kind === STEERING_KIND.STOP_AT_NEXT_SAFE_GATE,
        );
        const effectiveConstraints = resolved?.effectiveConstraints ?? steeringStatus.effectiveConstraints;
        const safePointCategory = copilotEvidence !== null
          ? classifySafePoint(copilotEvidence.interpretation.state)
          : null;
        steeringReadback = {
          latestAcknowledgement: steeringStatus.latestResult,
          effectiveConstraints,
          pendingSummary: {
            queuedCount: steeringStatus.queuedCount,
            queuedKinds: [...new Set(steeringEvidence.queuedEvents.map((event: any) => event.kind))],
            stopAtNextSafeGateQueued: queuedStopAtNextSafeGate,
          },
          stopAtNextSafeGate: {
            effective: effectiveConstraints.stopAtNextSafeGate,
            queued: queuedStopAtNextSafeGate,
            terminal: resolved?.terminalStopAtNextSafeGate ?? false,
            safePointCategory,
          },
        };
      }
    }
  }
  const snapshot = composeRunInspectionSnapshot({
    target: { repo, pr },
    inspectedAt,
    outerState,
    outerAllowedTransitions,
    outerAction,
    outerReason,
    copilotEvidence,
    reviewerEvidence,
    existingCheckpoint,
    checkpointEvidencePath,
    liveAvailability: { copilot: copilotLiveStatus, reviewer: reviewerLiveStatus },
    evidenceSourceKinds,
    explicitTargetMissing,
    steeringLocatorPath,
    steeringEvidence,
    steeringLoadFailed,
    steeringUnavailableReason,
    steeringReadback,
    loopIterations,
  });
  if (copilotFailureReason !== null) {
    snapshot.markers.missing = snapshot.markers.missing.map((marker) =>
      marker === "live Copilot loop state (detection failed)" ? `live Copilot loop state (${copilotFailureReason})` : marker);
  }
  return snapshot;
}
