// The CI and issue reads of the package. `./rest-reads.mjs` stays the raw comment and review reads of gh-read.
export {
  createGitHubClient, getIssue, getPullRequestCheckRollup, getPullRequestHeadSha, listCommitCheckRuns,
  listCommitCheckSuites, listCommitStatuses, listCommitWorkflowRuns, listIssues,
} from "@dev-loops/gh-wire";
