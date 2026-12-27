/** CI reads on Octokit: the head of a pull request, and the checks, statuses, suites and runs of one commit. */

import type { GitHubClient } from "./client.ts";
import { need, needList } from "./pr-fields.ts";
import { allNodes, allRows, type RepoTarget } from "./rest-reads.ts";

export type CommitTarget = RepoTarget & { ref: string };

const commitRows = (client: GitHubClient, { owner, repo, ref }: CommitTarget, path: string, key: string) =>
  allRows(client, `GET /repos/{owner}/{repo}/commits/{ref}/${path}`, { owner, repo, ref }, key, Infinity, true);

/** Every check run of one commit. A page without the list is an error, and so are fewer rows than `total_count`. */
export const listCommitCheckRuns = (client: GitHubClient, target: CommitTarget) => commitRows(client, target, "check-runs", "check_runs");
/** Every commit status of one commit. */
export const listCommitStatuses = (client: GitHubClient, target: CommitTarget) => commitRows(client, target, "status", "statuses");
/** Every check suite of one commit. */
export const listCommitCheckSuites = (client: GitHubClient, target: CommitTarget) => commitRows(client, target, "check-suites", "check_suites");

/** At most `limit` workflow runs of one commit with the fields `name`, `status` and `conclusion` of `gh run list --json`. */
export async function listCommitWorkflowRuns(client: GitHubClient, { owner, repo, ref, limit }: CommitTarget & { limit: number }): Promise<{ name: string; status: string; conclusion: string }[]> {
  const rows = await allRows(client, "GET /repos/{owner}/{repo}/actions/runs", { owner, repo, head_sha: ref }, "workflow_runs", limit);
  return rows.map((run) => ({ name: need(run, "name") ?? "", status: need(run, "status"), conclusion: need(run, "conclusion") ?? "" }));
}

const HEAD_QUERY = "query($owner:String!,$name:String!,$pr:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$pr){headRefOid commits(last:1){nodes{commit{statusCheckRollup{contexts(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{__typename ... on CheckRun{name} ... on StatusContext{context}}}}}}}}}}";

/** The head of a pull request and the names in its status check rollup, as `gh pr view --json headRefOid,statusCheckRollup` lists them. */
export async function getPullRequestCheckRollup(client: GitHubClient, { owner, repo, pr }: RepoTarget & { pr: number }): Promise<{ headRefOid: string; statusCheckRollup: any[] }> {
  let headRefOid = "";
  const statusCheckRollup = await allNodes(async (after) => {
    const data: any = await client.graphql(HEAD_QUERY, { owner, name: repo, pr, after });
    const pull = need(need(data, "repository"), "pullRequest");
    headRefOid = need(pull, "headRefOid");
    const commit = needList(need(pull, "commits"), "nodes")[0];
    // A commit without any check or status has no rollup.
    const rollup = commit ? need(need(commit, "commit"), "statusCheckRollup") : null;
    return rollup ? need(rollup, "contexts") : { nodes: [], pageInfo: { hasNextPage: false } };
  }, "checks");
  return { headRefOid, statusCheckRollup };
}

/** The head of a pull request over REST, which has its own rate limit and no rollup. */
export async function getPullRequestHeadSha(client: GitHubClient, { owner, repo, pr }: RepoTarget & { pr: number }): Promise<unknown> {
  const { data } = await client.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", { owner, repo, pull_number: pr });
  return data?.head?.sha;
}
