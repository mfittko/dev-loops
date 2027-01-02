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

/** A workflow run of a commit. `name`, `status` and `conclusion` read as in `gh run list --json`; the other fields as REST names them. */
export interface CommitWorkflowRun { name: string; status: string; conclusion: string; id?: number; workflow_id?: number; event?: string; run_number?: number }

/** At most `limit` workflow runs of one commit. `excludePullRequests` leaves the pull request lists out of the answer. With no limit, fewer rows than `total_count` are an error. */
export async function listCommitWorkflowRuns(client: GitHubClient, { owner, repo, ref, limit, excludePullRequests }: CommitTarget & { limit: number; excludePullRequests?: boolean }): Promise<CommitWorkflowRun[]> {
  const query = { owner, repo, head_sha: ref, ...(excludePullRequests && { exclude_pull_requests: true }) };
  const rows = await allRows(client, "GET /repos/{owner}/{repo}/actions/runs", query, "workflow_runs", limit, limit === Infinity);
  return rows.map((run) => ({
    name: need(run, "name") ?? "", status: need(run, "status"), conclusion: need(run, "conclusion") ?? "",
    id: run.id, workflow_id: run.workflow_id, event: run.event, run_number: run.run_number,
  }));
}

const rollupSelection = (checkRun: string, context: string) => `commits(last:1){nodes{commit{statusCheckRollup{contexts(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{__typename ... on CheckRun{${checkRun}} ... on StatusContext{${context}}}}}}}}`;
const headQuery = (checkRun: string, context: string) => `query($owner:String!,$name:String!,$pr:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$pr){headRefOid ${rollupSelection(checkRun, context)}}}}`;
const HEAD_QUERY = headQuery("name", "context");
const VIEW_FIELDS = ["name status conclusion startedAt completedAt detailsUrl checkSuite{workflowRun{workflow{name}}}", "context state targetUrl createdAt"] as const;
const VIEW_QUERY = headQuery(...VIEW_FIELDS);
/** The selection of the check rollup of a pull request node, with the fields of `rollupRow`. */
export const ROLLUP_SELECTION = rollupSelection(...VIEW_FIELDS);

/** The rollup connection of a pull request node. */
export function rollupContexts(pull: any): any {
  const commit = needList(need(pull, "commits"), "nodes")[0];
  // A commit without any check or status has no rollup.
  const rollup = commit ? need(need(commit, "commit"), "statusCheckRollup") : null;
  return rollup ? need(rollup, "contexts") : { nodes: [], pageInfo: { hasNextPage: false } };
}

async function readRollup(client: GitHubClient, query: string, { owner, repo, pr }: RepoTarget & { pr: number }) {
  const heads: string[] = [];
  const statusCheckRollup = await allNodes(async (after) => {
    const data: any = await client.graphql(query, { owner, name: repo, pr, after });
    const pull = need(need(data, "repository"), "pullRequest");
    heads.push(need(pull, "headRefOid"));
    return rollupContexts(pull);
  }, "checks");
  return { headRefOid: heads.at(-1) as string, heads, statusCheckRollup };
}

/** The head of a pull request and the names in its status check rollup. */
export async function getPullRequestCheckRollup(client: GitHubClient, target: RepoTarget & { pr: number }): Promise<{ headRefOid: string; statusCheckRollup: any[] }> {
  const { headRefOid, statusCheckRollup } = await readRollup(client, HEAD_QUERY, target);
  return { headRefOid, statusCheckRollup };
}

const NO_TIME = "0001-01-01T00:00:00Z";

// A row of `gh pr view --json statusCheckRollup`.
export const rollupRow = (node: any) => (need(node, "__typename") === "StatusContext"
  ? { __typename: "StatusContext", context: need(node, "context"), startedAt: need(node, "createdAt"), state: need(node, "state"), targetUrl: need(node, "targetUrl") ?? "" }
  : {
    __typename: node.__typename,
    completedAt: need(node, "completedAt") ?? NO_TIME,
    conclusion: need(node, "conclusion") ?? "",
    detailsUrl: need(node, "detailsUrl") ?? "",
    name: need(node, "name"),
    startedAt: need(node, "startedAt") ?? NO_TIME,
    status: need(node, "status"),
    workflowName: need(node, "checkSuite")?.workflowRun?.workflow?.name ?? "",
  });

/** The head and the whole status check rollup of a pull request, in the shape of `gh pr view --json`. */
export async function getPullRequestRollup(client: GitHubClient, target: RepoTarget & { pr: number }) {
  const { headRefOid, heads, statusCheckRollup } = await readRollup(client, VIEW_QUERY, target);
  // Pages of two heads would read as the checks of one.
  if (heads.some((head) => head !== headRefOid)) throw new Error(`The head of pull request #${target.pr} moved during the read. Run the command again.`);
  return { headRefOid, statusCheckRollup: statusCheckRollup.map(rollupRow) };
}

const CHECKS_QUERY = headQuery("name status conclusion startedAt checkSuite{workflowRun{event workflow{name}}}", "context state createdAt").replace("query(", "query PullRequestChecks(");

const BUCKETS: Record<string, string> = {
  SUCCESS: "pass", SKIPPED: "skipping", NEUTRAL: "skipping", CANCELLED: "cancel",
  ERROR: "fail", FAILURE: "fail", TIMED_OUT: "fail", ACTION_REQUIRED: "fail",
};

export interface PullRequestCheck { bucket: string; state: string; name: string; workflow: string }

/**
 * The checks of a pull request head, in the shape of `gh pr checks --json bucket,state,name,workflow`. As `gh`,
 * of the runs with one name, workflow and event only the last started one counts.
 */
export async function getPullRequestChecks(client: GitHubClient, target: RepoTarget & { pr: number }): Promise<PullRequestCheck[]> {
  const { headRefOid, heads, statusCheckRollup } = await readRollup(client, CHECKS_QUERY, target);
  if (heads.some((head) => head !== headRefOid)) throw new Error(`The head of pull request #${target.pr} moved during the read. Run the command again.`);
  const started = (node: any) => String(node.startedAt ?? node.createdAt ?? "");
  const rows = new Map<string, PullRequestCheck>();
  for (const node of [...statusCheckRollup].sort((a, b) => (started(a) < started(b) ? 1 : started(a) > started(b) ? -1 : 0))) {
    const status = need(node, "__typename") === "StatusContext";
    const run = status ? null : need(node, "checkSuite")?.workflowRun;
    const name: string = need(node, status ? "context" : "name");
    const workflow: string = run?.workflow?.name ?? "";
    const state: string = status ? need(node, "state") : need(node, "status") === "COMPLETED" ? need(node, "conclusion") ?? "" : node.status;
    const key = status ? JSON.stringify([name]) : JSON.stringify([name, workflow, run?.event ?? ""]);
    if (!rows.has(key)) rows.set(key, { bucket: BUCKETS[state] ?? "pending", state, name, workflow });
  }
  return [...rows.values()];
}

/** The head of a pull request over REST, which has its own rate limit and no rollup. */
export async function getPullRequestHeadSha(client: GitHubClient, { owner, repo, pr }: RepoTarget & { pr: number }): Promise<unknown> {
  const { data } = await client.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", { owner, repo, pull_number: pr });
  return data?.head?.sha;
}
