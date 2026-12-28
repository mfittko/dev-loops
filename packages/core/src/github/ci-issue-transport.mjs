// The CI and issue reads of the package. `getIssue` with `comments` returns the text of every author.
// The raw pull request, comment and review reads are in `./rest-reads.mjs`.
export {
  createGitHubClient, getIssue, getPullRequestCheckRollup, getPullRequestHeadSha,
  listCommitCheckRuns, listCommitCheckSuites, listCommitStatuses, listCommitWorkflowRuns, listIssues,
} from "@dev-loops/gh-wire";
