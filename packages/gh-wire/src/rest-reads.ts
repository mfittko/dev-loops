/**
 * Repository reads on Octokit. A REST read returns the answer of GitHub unchanged. A read whose callers
 * use the field names of `gh --json` maps the answer to those names.
 */

import type { GitHubClient } from "./client.ts";
import { mapPr, need, prSelection } from "./pr-fields.ts";

export interface RepoTarget { owner: string; repo: string }
export interface PageTarget extends RepoTarget { page: number; perPage: number }

const get = async (client: GitHubClient, route: string, params: object): Promise<any> => (await client.request(route, params as any)).data;

const paged = ({ owner, repo, page, perPage, ...rest }: PageTarget & Record<string, unknown>) => ({ owner, repo, per_page: perPage, page, ...rest });

export const listPullRequestCommits = (client: GitHubClient, target: PageTarget & { pr: number }) =>
  get(client, "GET /repos/{owner}/{repo}/pulls/{pull_number}/commits", paged({ ...target, pr: undefined, pull_number: target.pr }));
export const listPullRequestFiles = (client: GitHubClient, target: PageTarget & { pr: number }) =>
  get(client, "GET /repos/{owner}/{repo}/pulls/{pull_number}/files", paged({ ...target, pr: undefined, pull_number: target.pr }));
export const listIssueCommentsPage = (client: GitHubClient, target: PageTarget & { issue: number }) =>
  get(client, "GET /repos/{owner}/{repo}/issues/{issue_number}/comments", paged({ ...target, issue: undefined, issue_number: target.issue }));
export const listTimelinePage = (client: GitHubClient, target: PageTarget & { issue: number }) =>
  get(client, "GET /repos/{owner}/{repo}/issues/{issue_number}/timeline", paged({ ...target, issue: undefined, issue_number: target.issue }));
export const getIssueComment = (client: GitHubClient, { owner, repo, commentId }: RepoTarget & { commentId: number }) =>
  get(client, "GET /repos/{owner}/{repo}/issues/comments/{comment_id}", { owner, repo, comment_id: commentId });
export const listRunJobsPage = (client: GitHubClient, target: PageTarget & { runId: number }) =>
  get(client, "GET /repos/{owner}/{repo}/actions/runs/{run_id}/jobs", paged({ ...target, runId: undefined, run_id: target.runId }));
export const listMilestonesPage = (client: GitHubClient, target: PageTarget & { state?: string }) =>
  get(client, "GET /repos/{owner}/{repo}/milestones", paged({ ...target }));
export const listLabelsPage = (client: GitHubClient, target: PageTarget) => get(client, "GET /repos/{owner}/{repo}/labels", paged({ ...target }));
export const listCollaboratorsPage = (client: GitHubClient, target: PageTarget & { affiliation?: string }) =>
  get(client, "GET /repos/{owner}/{repo}/collaborators", paged({ ...target }));
export const listRulesetsPage = (client: GitHubClient, target: PageTarget) => get(client, "GET /repos/{owner}/{repo}/rulesets", paged({ ...target }));
export const getRuleset = (client: GitHubClient, { owner, repo, rulesetId }: RepoTarget & { rulesetId: number }) =>
  get(client, "GET /repos/{owner}/{repo}/rulesets/{ruleset_id}", { owner, repo, ruleset_id: rulesetId });
export const getRelease = (client: GitHubClient, { owner, repo, tag }: RepoTarget & { tag: string }) =>
  get(client, "GET /repos/{owner}/{repo}/releases/tags/{tag}", { owner, repo, tag });
export const getRepository = (client: GitHubClient, { owner, repo }: RepoTarget) => get(client, "GET /repos/{owner}/{repo}", { owner, repo });
export const getViewer = (client: GitHubClient) => get(client, "GET /user", {});
export const getRateLimit = (client: GitHubClient) => get(client, "GET /rate_limit", {});

/** null on 404: unprotected, missing, or not visible to the token. */
export async function getBranchProtection(client: GitHubClient, { owner, repo, branch }: RepoTarget & { branch: string }): Promise<any> {
  try {
    return await get(client, "GET /repos/{owner}/{repo}/branches/{branch}/protection", { owner, repo, branch });
  } catch (error: any) {
    if (error.status === 404) return null;
    throw error;
  }
}

export async function getPullRequestDiff(client: GitHubClient, { owner, repo, pr }: RepoTarget & { pr: number }): Promise<string> {
  return get(client, "GET /repos/{owner}/{repo}/pulls/{pull_number}", { owner, repo, pull_number: pr, mediaType: { format: "diff" } });
}

export interface PullRequestFilter {
  state?: "open" | "closed" | "merged" | "all";
  search?: string;
  head?: string;
  base?: string;
}

const PR_STATES = { open: ["OPEN"], closed: ["CLOSED", "MERGED"], merged: ["MERGED"], all: ["OPEN", "CLOSED", "MERGED"] };
const SEARCH_STATES = { open: "state:open", closed: "state:closed", merged: "is:merged", all: "" };

/** At most `limit` pull requests with the named fields. A `search` uses the search of GitHub, as `gh pr list` does. */
export async function listPullRequests(
  client: GitHubClient,
  { owner, repo, state = "open", search, head, base, fields, limit }: RepoTarget & PullRequestFilter & { fields: string[]; limit: number },
): Promise<Record<string, unknown>[]> {
  const selection = `pageInfo{hasNextPage endCursor} nodes{${prSelection(fields)}}`;
  const query = search === undefined
    ? `query($owner:String!,$name:String!,$first:Int!,$after:String,$states:[PullRequestState!],$head:String,$base:String){repository(owner:$owner,name:$name){pullRequests(first:$first,after:$after,states:$states,headRefName:$head,baseRefName:$base,orderBy:{field:CREATED_AT,direction:DESC}){${selection}}}}`
    : `query($q:String!,$first:Int!,$after:String){search(type:ISSUE,query:$q,first:$first,after:$after){${selection.replace("nodes{", "nodes{... on PullRequest{")}}}}`;
  const variables = search === undefined
    ? { owner, name: repo, states: PR_STATES[state], head: head ?? null, base: base ?? null }
    : { q: [`repo:${owner}/${repo}`, "is:pr", SEARCH_STATES[state], head && `head:${head}`, base && `base:${base}`, search].filter(Boolean).join(" ") };
  const nodes: any[] = [];
  for (let after: string | null = null; nodes.length < limit;) {
    const data: any = await client.graphql(query, { ...variables, first: Math.min(100, limit - nodes.length), after });
    const connection = search === undefined ? data?.repository?.pullRequests : data?.search;
    nodes.push(...need(connection, "nodes"));
    if (!connection.pageInfo?.hasNextPage) break;
    after = connection.pageInfo.endCursor;
  }
  return nodes.slice(0, limit).map((node) => mapPr(node, fields));
}

const NO_TIME = "0001-01-01T00:00:00Z";

/** The issues that match the terms, in the shape of `gh search issues --json`. */
export async function searchIssues(client: GitHubClient, { owner, repo, terms, limit }: RepoTarget & { terms: string[]; limit: number }): Promise<object[]> {
  // As `gh` does: a term with a space is quoted, after the colon of a qualifier.
  const quoted = terms.map((term) => (/\s/u.test(term) ? term.replace(/^([\w.-]+:)?(.*)$/u, (_, key = "", value) => `${key}"${value}"`) : term));
  const q = [...quoted, `repo:${owner}/${repo}`, "type:issue"].join(" ");
  const rows: any[] = [];
  for (let page = 1; rows.length < limit; page += 1) {
    const batch = need(await get(client, "GET /search/issues", { q, per_page: 100, page }), "items");
    rows.push(...batch);
    if (batch.length < 100) break;
  }
  return rows.slice(0, limit).map((row) => {
    const user = need(row, "user");
    const bot = user?.type === "Bot";
    return {
      author: { id: user?.node_id, is_bot: bot, login: bot ? `app/${user.login.replace(/\[bot\]$/u, "")}` : user?.login, type: user?.type, url: user?.html_url },
      closedAt: need(row, "closed_at") ?? NO_TIME,
      createdAt: need(row, "created_at"),
      labels: need(row, "labels").map((label: any) => ({ color: label.color, description: label.description ?? "", id: label.node_id, name: label.name })),
      number: need(row, "number"),
      state: need(row, "state"),
      title: need(row, "title"),
      updatedAt: need(row, "updated_at"),
      url: need(row, "html_url"),
    };
  });
}

/** The workflows of the repository. A run answer holds no workflow name. */
async function listWorkflows(client: GitHubClient, { owner, repo }: RepoTarget): Promise<any[]> {
  return client.paginate("GET /repos/{owner}/{repo}/actions/workflows", { owner, repo, per_page: 100 }) as Promise<any[]>;
}

const runFields = (run: any, workflows: any[]) => ({
  attempt: need(run, "run_attempt"),
  conclusion: need(run, "conclusion") ?? "",
  createdAt: need(run, "created_at"),
  databaseId: need(run, "id"),
  displayTitle: need(run, "display_title"),
  event: need(run, "event"),
  headBranch: need(run, "head_branch"),
  headSha: need(run, "head_sha"),
  name: need(run, "name"),
  status: need(run, "status"),
  updatedAt: need(run, "updated_at"),
  url: need(run, "html_url"),
  workflowName: workflows.find((workflow) => workflow.id === need(run, "workflow_id"))?.name ?? "",
});

/** At most `limit` workflow runs, in the shape of `gh run list --json`. `workflow` is a name, a file name or an id. */
export async function listWorkflowRuns(
  client: GitHubClient,
  { owner, repo, branch, commit, workflow, limit }: RepoTarget & { branch?: string; commit?: string; workflow?: string; limit: number },
): Promise<object[]> {
  const workflows = await listWorkflows(client, { owner, repo });
  let route = "GET /repos/{owner}/{repo}/actions/runs";
  let workflowId: number | string | undefined;
  if (workflow !== undefined) {
    workflowId = /^\d+$|\.ya?ml$/iu.test(workflow) ? workflow : workflows.find((entry) => entry.name.toLowerCase() === workflow.toLowerCase())?.id;
    if (workflowId === undefined) throw new Error(`Could not find any workflows named ${workflow}`);
    route = "GET /repos/{owner}/{repo}/actions/workflows/{workflow_id}/runs";
  }
  const rows: any[] = [];
  for (let page = 1; rows.length < limit; page += 1) {
    const params = { owner, repo, workflow_id: workflowId, branch, head_sha: commit, per_page: 100, page };
    const batch = need(await get(client, route, params), "workflow_runs");
    rows.push(...batch);
    if (batch.length < 100) break;
  }
  return rows.slice(0, limit).map((run) => runFields(run, workflows));
}

const jobFields = (job: any) => ({
  completedAt: need(job, "completed_at") ?? NO_TIME,
  conclusion: need(job, "conclusion") ?? "",
  databaseId: need(job, "id"),
  name: need(job, "name"),
  startedAt: need(job, "started_at") ?? NO_TIME,
  status: need(job, "status"),
  steps: need(job, "steps").map((step: any) => ({
    completedAt: step.completed_at ?? NO_TIME,
    conclusion: step.conclusion ?? "",
    name: step.name,
    number: step.number,
    startedAt: step.started_at ?? NO_TIME,
    status: step.status,
  })),
  url: need(job, "html_url"),
});

/** One run with the jobs of its latest attempt, in the shape of `gh run view --json`. */
export async function getWorkflowRun(client: GitHubClient, { owner, repo, runId }: RepoTarget & { runId: number }): Promise<object> {
  const run = await get(client, "GET /repos/{owner}/{repo}/actions/runs/{run_id}", { owner, repo, run_id: runId });
  const [workflows, jobs] = await Promise.all([
    listWorkflows(client, { owner, repo }),
    client.paginate("GET /repos/{owner}/{repo}/actions/runs/{run_id}/jobs", { owner, repo, run_id: runId, per_page: 100 }) as Promise<any[]>,
  ]);
  return { ...runFields(run, workflows), jobs: jobs.map(jobFields), startedAt: need(run, "run_started_at") };
}
