// The CI and issue reads of the package. `getIssue` with `comments` returns the text of every author.
// The raw pull request, comment and review reads are in `./rest-reads.mts`.
export {
  createGitHubClient, getIssue, getPullRequestCheckRollup, getPullRequestHeadSha,
  listCommitCheckRuns, listCommitCheckSuites, listCommitStatuses, listCommitWorkflowRuns, listIssues, listSubIssues,
  getCommitComparison, getPullRequest, getRequestedReviewers, listTimelineEvents,
  downloadArtifactZip, getPullRequestChecks, listRepositoryArtifacts, listPullRequestFiles, listWorkflowFileRuns, getViewer, queryPullRequest,
  getRateLimit, getWorkflowRun, listRunJobsPage, listWorkflowRuns,
  getIssueParent, getSpecChangeFacts, listIssuePullLinks, listIssuePullLinksBatch,
  downloadJobLog, listCheckRunAnnotations, getReviewThread,
  countBranchPullRequests, getPullRequestCloseFacts, getRestIssue,
} from "@dev-loops/gh-wire";
