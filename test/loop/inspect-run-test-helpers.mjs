import path from "node:path";

import {
  runNode as runNodeHelper,
  withTempDir as withTempDirHelper,
  writeGhStub as writeGhStubHelper,
  writeJson as writeJsonHelper,
} from "../_helpers.mjs";

const scriptPath = path.resolve("scripts/loop/inspect-run.mts");

export const runNode = (args = [], options = {}) => runNodeHelper(scriptPath, args, options);
export const writeJson = writeJsonHelper;

const COPILOT = "copilot-pull-request-reviewer[bot]";

// Each override replaces one payload. `threads` is a list of reviewThreads pages.
export async function writeGhStub(tempDir, {
  prView = {
    headRefOid: "abc123",
    isDraft: false,
    state: "OPEN",
    number: 55,
    reviews: [],
    statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }],
  },
  requestedReviewers = { users: [{ login: COPILOT }, { login: "reviewer-user" }, { login: "second-reviewer-user" }] },
  reviews = [
    { id: 40, state: "COMMENTED", user: { login: COPILOT }, submitted_at: "2026-05-20T09:00:00Z", commit_id: "oldsha", html_url: "https://example.test/review/40" },
    { id: 41, state: "COMMENTED", user: { login: "reviewer-user" }, submitted_at: "2026-05-20T10:00:00Z", commit_id: "abc123", html_url: "https://example.test/review/41" },
  ],
  timeline = [
    { event: "review_requested", created_at: "2026-05-20T08:55:00Z", requested_reviewer: { login: COPILOT } },
    { event: "review_requested", created_at: "2026-05-20T11:00:00Z", requested_reviewer: { login: COPILOT } },
  ],
  comments = [
    { id: 101, created_at: "2026-05-20T09:01:00Z", user: { login: COPILOT } },
    { id: 102, created_at: "2026-05-20T09:02:00Z", user: { login: COPILOT } },
  ],
  commits = [
    { sha: "oldsha", commit: { committer: { date: "2026-05-20T08:00:00Z" } }, author: { login: "copilot-swe-agent" } },
    { sha: "abc123", commit: { committer: { date: "2026-05-20T10:30:00Z" } }, author: { login: "author-user" } },
  ],
  threads = [{ nodes: [], pageInfo: { hasNextPage: false, endCursor: null } }],
  checkRuns,
  statuses,
} = {}) {
  const entries = (count, assertArgs, payload) =>
    Array.from({ length: count }, () => ({ assertArgs, stdout: JSON.stringify(payload) + "\n" }));
  // The stub takes the first match, so a later page stands before the page that precedes it.
  const threadPages = threads.map((page, index) => entries(
    6,
    ["api", "graphql", ...(index > 0 ? [`after=${threads[index - 1].pageInfo.endCursor}`] : [])],
    { data: { repository: { pullRequest: { reviewThreads: page } } } },
  )).reverse();

  return await writeGhStubHelper(
    tempDir,
    [
      ...entries(6, ["pr", "view", "55", "--repo", "owner/repo", "--json"], prView),
      ...entries(4, ["api", "repos/owner/repo/pulls/55/requested_reviewers"], requestedReviewers),
      // The head read of the round metrics.
      ...entries(4, ["api", "repos/owner/repo/pulls/55"], { head: { sha: prView.headRefOid } }),
      ...entries(6, ["api", "repos/owner/repo/pulls/55/reviews"], reviews),
      ...entries(6, ["api", "repos/owner/repo/pulls/55/reviews?per_page=100"], reviews),
      ...entries(4, ["api", "repos/owner/repo/issues/55/timeline"], timeline),
      ...entries(4, ["api", "repos/owner/repo/issues/55/timeline?per_page=100"], timeline),
      ...entries(4, ["api", "repos/owner/repo/pulls/55/comments?per_page=100"], comments),
      ...entries(4, ["api", "repos/owner/repo/pulls/55/commits?per_page=100"], commits),
      ...threadPages.flat(),
      // Read only when the rollup is green and a Copilot review is on another commit.
      ...(checkRuns ? entries(4, ["api", `repos/owner/repo/commits/${prView.headRefOid}/check-runs?per_page=100`], checkRuns) : []),
      ...(statuses ? entries(4, ["api", `repos/owner/repo/commits/${prView.headRefOid}/status?per_page=100`], statuses) : []),
    ],
    { matchMode: "claims" },
  );
}

export const withTempDir = (fn) => withTempDirHelper(fn, { prefix: "pi-inspect-run-test-" });

export function makeCopilotEvidence(state = "waiting_for_copilot_review", { sameHeadCleanConverged = false } = {}) {
  return {
    snapshot: {
      prExists: true,
      prNumber: 55,
      prDraft: false,
      prMerged: false,
      prClosed: false,
      copilotReviewRequestStatus: "requested",
      copilotReviewPresent: false,
      copilotReviewOnCurrentHead: false,
      unresolvedThreadCount: 0,
      actionableThreadCount: 0,
      ciStatus: "success",
      agentFixStatus: null,
    },
    interpretation: {
      state,
      allowedTransitions: ["unresolved_feedback_present", "ready_to_rerequest_review", "waiting_for_ci"],
      nextAction: "Wait for Copilot review",
      sameHeadCleanConverged,
    },
  };
}

export function makeReviewerEvidence(state = "waiting_for_author_followup", { submittedReviewState = "COMMENTED", submittedReviewPresent = true } = {}) {
  return {
    snapshot: {
      prExists: true,
      prNumber: 55,
      prDraft: false,
      prMerged: false,
      prClosed: false,
      prHeadSha: "abc123",
      reviewRequested: false,
      localPlanningStatus: "none",
      localReviewRunsStatus: "none",
      localMergeStatus: "none",
      draftReviewPrepared: false,
      draftReviewPosted: false,
      draftReviewId: null,
      draftReviewUrl: null,
      draftReviewCommitSha: null,
      draftReviewNotificationStatus: "none",
      submittedReviewPresent,
      submittedReviewCommitSha: "abc123",
      submittedReviewState,
      reviewSubmissionStatus: "submitted",
    },
    interpretation: {
      state,
      allowedTransitions: ["waiting_for_re_request", "waiting_for_review_request"],
      nextAction: "Wait for author fixes or PR close/merge",
    },
  };
}
