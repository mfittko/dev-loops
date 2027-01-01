/**
 * Repository reads on Octokit. A REST read returns the answer of GitHub unchanged. A read whose callers
 * use the field names of `gh --json` maps the answer to those names.
 */

import type { GitHubClient } from "./client.ts";
import { mapPr, need, needList, prSelection } from "./pr-fields.ts";

export interface RepoTarget { owner: string; repo: string }
export interface PageTarget extends RepoTarget { page: number; perPage: number }

const get = async (client: GitHubClient, route: string, params: object): Promise<any> => (await client.request(route, params as any)).data;

const paged = ({ owner, repo, page, perPage, ...rest }: PageTarget & Record<string, unknown>) => ({ owner, repo, per_page: perPage, page, ...rest });

export const listPullRequestCommits = (client: GitHubClient, target: PageTarget & { pr: number }) =>
  get(client, "GET /repos/{owner}/{repo}/pulls/{pull_number}/commits", paged({ ...target, pr: undefined, pull_number: target.pr }));
export const listPullRequestFiles = (client: GitHubClient, target: PageTarget & { pr: number }) =>
  get(client, "GET /repos/{owner}/{repo}/pulls/{pull_number}/files", paged({ ...target, pr: undefined, pull_number: target.pr }));
export const listPullRequestReviewsPage = (client: GitHubClient, target: PageTarget & { pr: number }) =>
  get(client, "GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews", paged({ ...target, pr: undefined, pull_number: target.pr }));
export const listReviewCommentsPage = (client: GitHubClient, target: PageTarget & { pr: number }) =>
  get(client, "GET /repos/{owner}/{repo}/pulls/{pull_number}/comments", paged({ ...target, pr: undefined, pull_number: target.pr }));
export const listIssueCommentsPage = (client: GitHubClient, target: PageTarget & { issue: number }) =>
  get(client, "GET /repos/{owner}/{repo}/issues/{issue_number}/comments", paged({ ...target, issue: undefined, issue_number: target.issue }));
export const listTimelinePage = (client: GitHubClient, target: PageTarget & { issue: number }) =>
  get(client, "GET /repos/{owner}/{repo}/issues/{issue_number}/timeline", paged({ ...target, issue: undefined, issue_number: target.issue }));
export const getCommitComparison = (client: GitHubClient, { owner, repo, base, head }: RepoTarget & { base: string; head: string }) =>
  get(client, "GET /repos/{owner}/{repo}/compare/{basehead}", { owner, repo, basehead: `${base}...${head}` });
export const getRequestedReviewers = (client: GitHubClient, { owner, repo, pr }: RepoTarget & { pr: number }) =>
  get(client, "GET /repos/{owner}/{repo}/pulls/{pull_number}/requested_reviewers", { owner, repo, pull_number: pr });
// GitHub allows 100 sub-issues for one parent, so one page holds them all.
export const listSubIssues = (client: GitHubClient, { owner, repo, issue }: RepoTarget & { issue: number }) =>
  get(client, "GET /repos/{owner}/{repo}/issues/{issue_number}/sub_issues", { owner, repo, issue_number: issue, per_page: 100 });
/** The REST answer for an issue, which holds the database `id` that `--json` does not give. */
export const getRestIssue = (client: GitHubClient, { owner, repo, issue }: RepoTarget & { issue: number }) =>
  get(client, "GET /repos/{owner}/{repo}/issues/{issue_number}", { owner, repo, issue_number: issue });
export const getIssueComment = (client: GitHubClient, { owner, repo, commentId }: RepoTarget & { commentId: number }) =>
  get(client, "GET /repos/{owner}/{repo}/issues/comments/{comment_id}", { owner, repo, comment_id: commentId });
export const getReviewComment = (client: GitHubClient, { owner, repo, commentId }: RepoTarget & { commentId: number }) =>
  get(client, "GET /repos/{owner}/{repo}/pulls/comments/{comment_id}", { owner, repo, comment_id: commentId });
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
/** The first 100 ruleset rules that apply to one branch. Classic branch protection is not in them. */
export const listBranchRules = (client: GitHubClient, { owner, repo, branch }: RepoTarget & { branch: string }) =>
  get(client, "GET /repos/{owner}/{repo}/rules/branches/{branch}", { owner, repo, branch, per_page: 100 });
export const getRelease = (client: GitHubClient, { owner, repo, tag }: RepoTarget & { tag: string }) =>
  get(client, "GET /repos/{owner}/{repo}/releases/tags/{tag}", { owner, repo, tag });
/** Up to 100 runs of one workflow file for a commit, in the field names of `gh run list --json`. A 404 (no such workflow) is thrown. */
export async function listWorkflowFileRuns(client: GitHubClient, { owner, repo, workflow, ref }: RepoTarget & { workflow: string; ref: string }): Promise<{ databaseId: number; status: string; conclusion: string }[]> {
  const answer = await get(client, "GET /repos/{owner}/{repo}/actions/workflows/{workflow_id}/runs", { owner, repo, workflow_id: workflow, head_sha: ref, per_page: 100 });
  return needList(answer, "workflow_runs").map((run) => ({ databaseId: need(run, "id"), status: need(run, "status"), conclusion: need(run, "conclusion") ?? "" }));
}
/** Every open issue and pull request of one milestone number, as REST answers them. */
export async function listOpenMilestoneIssues(client: GitHubClient, { owner, repo, milestone }: RepoTarget & { milestone: number }): Promise<any[]> {
  return client.paginate("GET /repos/{owner}/{repo}/issues", { owner, repo, milestone: String(milestone), state: "open", per_page: 100 });
}
/** The answer of a caller's GraphQL query over one pull request (variables `owner`, `name`, `pr`): its `pullRequest` node. */
export async function queryPullRequest(client: GitHubClient, { owner, repo, pr, query }: RepoTarget & { pr: number; query: string }): Promise<any> {
  const data: any = await client.graphql(query, { owner, name: repo, pr });
  return data?.repository?.pullRequest;
}
export const getRepository = (client: GitHubClient, { owner, repo }: RepoTarget) => get(client, "GET /repos/{owner}/{repo}", { owner, repo });
// The recommended media type also tells this read apart from the `@me` lookup of a write in the test fake.
export const getViewer = (client: GitHubClient) => get(client, "GET /user", { headers: { accept: "application/vnd.github+json" } });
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
// A search with one of these terms chooses the state itself, so `gh` adds no `state:open`.
const STATE_TERM = /(?:^|\s)"?(?:is:(?:closed|open|merged)|state:)/u;

/**
 * The terms of a caller in one group, as `gh` sends them, so an `OR` stays inside the repository and the
 * type. A parenthesis or a quote without its partner would leave the group, so it is refused.
 */
function grouped(terms: string): string {
  const bare = terms.replace(/\\./gu, "").replace(/"[^"]*"/gu, "");
  let depth = 0;
  for (const char of bare) {
    depth += char === "(" ? 1 : char === ")" ? -1 : 0;
    if (depth < 0) break;
  }
  if (depth !== 0 || bare.includes('"')) throw new Error("A parenthesis or a double quote of the search has no partner. Add it, or remove the single one.");
  return `( ${terms} )`;
}

/** At most `limit` pull requests with the named fields. A `search` uses the search of GitHub, as `gh pr list` does. */
export async function listPullRequests(
  client: GitHubClient,
  { owner, repo, state = "open", search, head, base, fields, limit }: RepoTarget & PullRequestFilter & { fields: string[]; limit: number },
): Promise<Record<string, unknown>[]> {
  const selection = `pageInfo{hasNextPage endCursor} nodes{${prSelection(fields)}}`;
  const query = search === undefined
    ? `query($owner:String!,$name:String!,$first:Int!,$after:String,$states:[PullRequestState!],$head:String,$base:String){repository(owner:$owner,name:$name){pullRequests(first:$first,after:$after,states:$states,headRefName:$head,baseRefName:$base,orderBy:{field:CREATED_AT,direction:DESC}){${selection}}}}`
    : `query($q:String!,$first:Int!,$after:String){search(type:ISSUE_ADVANCED,query:$q,first:$first,after:$after){${selection.replace("nodes{", "nodes{... on PullRequest{")}}}}`;
  const variables = search === undefined
    ? { owner, name: repo, states: PR_STATES[state], head: head ?? null, base: base ?? null }
    : {
      q: [
        grouped(search), `repo:${owner}/${repo}`, base && `base:${base}`, head && `head:${head}`,
        state === "open" && STATE_TERM.test(search) ? "" : SEARCH_STATES[state], "type:pr",
      ].filter(Boolean).join(" "),
    };
  const nodes = await allNodes(async (after, remaining) => {
    const data: any = await client.graphql(query, { ...variables, first: Math.min(100, remaining), after });
    return search === undefined ? data?.repository?.pullRequests : data?.search;
  }, "pull requests", limit);
  return nodes.map((node) => mapPr(node, fields));
}

/** The nodes of all pages of a GraphQL connection, at most `limit`. `noun` names them in the cursor refusal. */
export async function allNodes(read: (after: string | null, remaining: number) => Promise<any>, noun: string, limit = Infinity): Promise<any[]> {
  const nodes: any[] = [];
  const seen = new Set<string>();
  for (let after: string | null = null; ;) {
    const connection: any = await read(after, limit - nodes.length);
    nodes.push(...needList(connection, "nodes"));
    // Without this, a cut list reads as the whole list.
    if (typeof connection.pageInfo?.hasNextPage !== "boolean") throw new Error(`The answer of GitHub has no pageInfo for ${noun}.`);
    if (nodes.length >= limit || !connection.pageInfo.hasNextPage) break;
    const next: unknown = connection.pageInfo.endCursor;
    if (typeof next !== "string" || !next || seen.has(next)) throw new Error(`GitHub announced another page of ${noun} without a new cursor. Run the command again.`);
    seen.add(next);
    after = next;
  }
  return nodes.slice(0, limit);
}

/**
 * The rows under `key` of all pages of a REST list, until a short page or `limit` rows. With `whole`,
 * fewer rows than the `total_count` of the answer is an error. With `partial`, the rows of an incomplete
 * search are returned.
 */
export async function allRows(client: GitHubClient, route: string, params: object, key: string, limit = Infinity, whole = false, partial = false): Promise<any[]> {
  const rows: any[] = [];
  let total: number | undefined;
  for (let page = 1; rows.length < limit; page += 1) {
    const answer = await get(client, route, { ...params, per_page: 100, page });
    // Only the search answers this: GitHub stopped early, so the list is not the whole result.
    if (!partial && answer?.incomplete_results === true) throw new Error("GitHub returned an incomplete search result. Run the command again, or narrow the search.");
    const batch = needList(answer, key);
    rows.push(...batch);
    total = answer.total_count;
    if (batch.length < 100) break;
  }
  if (whole && total !== undefined && rows.length < total) throw new Error(`GitHub returned ${rows.length} of ${total} ${key}. Run the command again.`);
  return rows.slice(0, limit);
}

const NO_TIME = "0001-01-01T00:00:00Z";

/** The issues that match the terms, in the shape of `gh search issues --json`. */
export async function searchIssues(client: GitHubClient, { owner, repo, terms, limit }: RepoTarget & { terms: string[]; limit: number }): Promise<object[]> {
  const q = [grouped(terms.join(" ")), `repo:${owner}/${repo}`, "type:issue"].join(" ");
  // Octokit keeps a `+` of a `q` parameter as it is, and GitHub reads it as a space, so `q` goes in the route.
  const rows = await allRows(client, `GET /search/issues?q=${encodeURIComponent(q)}`, { advanced_search: true }, "items", limit);
  return rows.map((row) => {
    // `gh` calls an author a bot only when it has no id.
    const user = need(row, "user");
    const id = user?.node_id ?? "";
    const login = user?.login ?? "";
    return {
      author: { id, is_bot: !id, login: id ? login : `app/${login}`, type: user?.type ?? "", url: user?.html_url ?? "" },
      closedAt: need(row, "closed_at") ?? NO_TIME,
      createdAt: need(row, "created_at"),
      labels: needList(row, "labels").map((label: any) => ({ color: label.color, description: label.description ?? "", id: label.node_id, name: label.name })),
      number: need(row, "number"),
      state: need(row, "state"),
      title: need(row, "title"),
      updatedAt: need(row, "updated_at"),
      url: need(row, "html_url"),
    };
  });
}

/**
 * At most `limit` pull requests of any repository that match the search qualifiers, latest update first.
 * `repository.nameWithOwner`, `state` (`open`, `closed`, `merged`) and `isDraft` as `gh search prs --json`.
 */
export async function searchPullRequests(client: GitHubClient, { qualifiers, limit }: { qualifiers: string[]; limit: number }): Promise<object[]> {
  const q = [...qualifiers, "type:pr"].join(" ");
  const rows = await allRows(client, `GET /search/issues?q=${encodeURIComponent(q)}`, { advanced_search: true, sort: "updated", order: "desc" }, "items", limit, false, true);
  return rows.map((row) => ({
    number: need(row, "number"),
    title: need(row, "title"),
    repository: { nameWithOwner: String(need(row, "repository_url")).split("/").slice(-2).join("/") },
    updatedAt: need(row, "updated_at"),
    state: row.pull_request?.merged_at ? "merged" : need(row, "state"),
    isDraft: row.draft === true,
  }));
}

/** The workflows of the repository. A run answer holds no workflow name. */
const listWorkflows = (client: GitHubClient, { owner, repo }: RepoTarget) =>
  allRows(client, "GET /repos/{owner}/{repo}/actions/workflows", { owner, repo }, "workflows");

// A file name or an id names one workflow. A name matches the active workflows, as `gh run list` does.
function workflowRef(workflows: any[], workflow: string): number | string {
  if (/^\d+$|\.ya?ml$/iu.test(workflow)) return workflow;
  const matches = workflows.filter((entry) => entry.state === "active" && entry.name.toLowerCase() === workflow.toLowerCase());
  if (matches.length === 0) throw new Error(`Could not find any workflows named ${workflow}`);
  if (matches.length > 1) {
    const files = matches.map((entry) => entry.path.split("/").at(-1)).join(" ");
    throw new Error(`More than one workflow is named ${workflow}: ${files}. Name one of these files in place of the name.`);
  }
  return matches[0].id;
}

const runFields = (run: any, workflows: any[]) => ({
  attempt: need(run, "run_attempt"),
  conclusion: need(run, "conclusion") ?? "",
  createdAt: need(run, "created_at"),
  databaseId: need(run, "id"),
  displayTitle: need(run, "display_title"),
  event: need(run, "event"),
  headBranch: need(run, "head_branch") ?? "",
  headSha: need(run, "head_sha"),
  name: need(run, "name") ?? "",
  status: need(run, "status"),
  updatedAt: need(run, "updated_at"),
  url: need(run, "html_url"),
  workflowDatabaseId: need(run, "workflow_id"),
  workflowName: workflows.find((workflow) => workflow.id === need(run, "workflow_id"))?.name ?? "",
});

/** At most `limit` workflow runs, in the shape of `gh run list --json`. `workflow` is a name, a file name or an id. */
export async function listWorkflowRuns(
  client: GitHubClient,
  { owner, repo, branch, commit, workflow, limit }: RepoTarget & { branch?: string; commit?: string; workflow?: string; limit: number },
): Promise<object[]> {
  // The runs are read first, unless a workflow name must be resolved to its id.
  const early = workflow === undefined ? undefined : await listWorkflows(client, { owner, repo });
  let route = "GET /repos/{owner}/{repo}/actions/runs";
  let workflowId: number | string | undefined;
  if (early) {
    workflowId = workflowRef(early, workflow!);
    route = "GET /repos/{owner}/{repo}/actions/workflows/{workflow_id}/runs";
  }
  const rows = await allRows(client, route, { owner, repo, workflow_id: workflowId, branch, head_sha: commit }, "workflow_runs", limit);
  const workflows = early ?? await listWorkflows(client, { owner, repo });
  return rows.map((run) => runFields(run, workflows));
}

const jobFields = (job: any) => ({
  completedAt: need(job, "completed_at") ?? NO_TIME,
  conclusion: need(job, "conclusion") ?? "",
  databaseId: need(job, "id"),
  name: need(job, "name"),
  startedAt: need(job, "started_at") ?? NO_TIME,
  status: need(job, "status"),
  // `gh` prints a job without steps (null) as an empty list.
  steps: (need(job, "steps") === null ? [] : needList(job, "steps")).map((step: any) => ({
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
    allRows(client, "GET /repos/{owner}/{repo}/actions/runs/{run_id}/jobs", { owner, repo, run_id: runId }, "jobs"),
  ]);
  return { ...runFields(run, workflows), jobs: jobs.map(jobFields), startedAt: need(run, "run_started_at") };
}

/** The workflow artifacts of the repository with exactly this name. */
export const listRepositoryArtifacts = (client: GitHubClient, { owner, repo, name }: RepoTarget & { name: string }) =>
  allRows(client, "GET /repos/{owner}/{repo}/actions/artifacts", { owner, repo, name }, "artifacts");

/**
 * The body of a download that GitHub answers with a signed URL on another host, at most `maxBytes`. The
 * client reads that URL with its own request: it carries no token and no other header.
 */
async function downloadSigned(
  client: GitHubClient,
  route: string,
  params: object,
  { what, maxBytes, signal }: { what: string; maxBytes: number; signal?: AbortSignal },
): Promise<Buffer> {
  const answer = await client.request(route, { ...params, request: { redirect: "manual" } } as any);
  const location = (answer.headers as { location?: string }).location;
  if (!location || new URL(location).protocol !== "https:") throw new Error(`GitHub gave no https download address for the ${what}.`);
  const response = await globalThis.fetch(location, { method: "GET", redirect: "error", signal });
  if (!response.ok || !response.body) throw new Error(`The ${what} download failed with status ${response.status}.`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new Error(`The ${what} is larger than ${maxBytes} bytes.`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** The zip of one artifact, at most `maxBytes`. */
export const downloadArtifactZip = (
  client: GitHubClient,
  { owner, repo, artifactId, maxBytes, signal }: RepoTarget & { artifactId: number; maxBytes: number; signal?: AbortSignal },
) => downloadSigned(client, "GET /repos/{owner}/{repo}/actions/artifacts/{artifact_id}/{archive_format}",
  { owner, repo, artifact_id: artifactId, archive_format: "zip" }, { what: "artifact", maxBytes, signal });

/** The plain text log of one job, unchanged. */
export async function downloadJobLog(client: GitHubClient, { owner, repo, jobId, signal }: RepoTarget & { jobId: number; signal?: AbortSignal }): Promise<string> {
  const log = await downloadSigned(client, "GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs",
    { owner, repo, job_id: jobId }, { what: "log", maxBytes: Infinity, signal });
  return log.toString("utf8");
}

/** The first 100 annotations of one check run. */
export const listCheckRunAnnotations = (client: GitHubClient, { owner, repo, checkRunId }: RepoTarget & { checkRunId: number }) =>
  get(client, "GET /repos/{owner}/{repo}/check-runs/{check_run_id}/annotations", { owner, repo, check_run_id: checkRunId, per_page: 100 });

export const getReview = (client: GitHubClient, { owner, repo, pr, reviewId }: RepoTarget & { pr: number; reviewId: number }) =>
  get(client, "GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews/{review_id}", { owner, repo, pull_number: pr, review_id: reviewId });

/** Every comment of one review. An answer that is no list is an error with the code `NOT_A_LIST`. */
export async function listReviewComments(client: GitHubClient, { owner, repo, pr, reviewId }: RepoTarget & { pr: number; reviewId: number }): Promise<any[]> {
  const comments: any[] = [];
  for (let page = 1; ; page += 1) {
    const batch = await get(client, "GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews/{review_id}/comments", { owner, repo, pull_number: pr, review_id: reviewId, per_page: 100, page });
    if (!Array.isArray(batch)) throw Object.assign(new Error(`GitHub answered no list of comments for review ${reviewId}.`), { code: "NOT_A_LIST" });
    comments.push(...batch);
    if (batch.length < 100) return comments;
  }
}
