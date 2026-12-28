/**
 * Repository writes on Octokit, without caller policy. A write takes text and reads no file. Each one is
 * sent once. Refusals that a read can show come before the first write. When the answer of a write is lost
 * and a second read can decide it, the operation reads it.
 */

import type { GitHubClient } from "./client.ts";
import { getPullRequest } from "./pr-reads.ts";
import type { RepoTarget } from "./rest-reads.ts";
import { rejected, sendWrite, type Rejected, type WriteOutcome } from "./write-result.ts";

type Send<T> = (request: { retries: 0 }) => Promise<T>;
/** The data of the wanted state, or undefined when the state does not show that the write landed. */
type Check<T> = () => Promise<T | undefined>;

async function write<T>(send: Send<T>, check?: Check<T>): Promise<WriteOutcome<T>> {
  const outcome = await sendWrite(send);
  if (outcome.result !== "unknown" || !check) return outcome;
  // A failed read leaves the write open.
  const data = await check().catch(() => undefined);
  return data === undefined ? outcome : { result: "confirmed", data, readBack: true };
}

const rest = async (client: GitHubClient, route: string, params: object, request?: { retries: 0 }): Promise<any> =>
  (await client.request(route, { ...params, ...(request && { request }) } as any)).data;

/** A REST write: `map` picks the data from the answer. */
const post = <T>(client: GitHubClient, route: string, params: object, map: (data: any) => T, check?: Check<T>) =>
  write<T>(async (request) => map(await rest(client, route, params, request)), check);

const sameText = (a: unknown, b: string) => typeof a === "string" && a.replace(/\r\n/gu, "\n").trimEnd() === b.replace(/\r\n/gu, "\n").trimEnd();
const done = {};
// An answer without the data of the write leaves it open, as a server error does.
const unusable = (message: string) => Object.assign(new Error(message), { status: 500 });

// ── issue and pull request fields ──────────────────────────────────────

export interface IssueFields {
  milestone?: string;
  addAssignees?: string[];
  removeAssignees?: string[];
  addLabels?: string[];
  removeLabels?: string[];
}

/** One part of an edit, under the names its caller reports. */
interface Step { names: string[]; send: Send<unknown>; check?: Check<unknown> }

async function runSteps(steps: Step[]): Promise<WriteOutcome<{ applied: string[] }>> {
  const applied: string[] = [];
  let readBack = false;
  for (const { names, send, check } of steps) {
    const outcome = await write(send, check);
    if (outcome.result !== "confirmed") {
      return applied.length > 0 && outcome.result !== "already satisfied" && outcome.result !== "partial"
        ? { result: "partial", applied, reason: outcome.reason, error: outcome.error }
        : (outcome as WriteOutcome<{ applied: string[] }>);
    }
    readBack ||= outcome.readBack === true;
    applied.push(...names);
  }
  return { result: "confirmed", data: { applied: [...new Set(applied)] }, ...(readBack && { readBack }) };
}

async function exists(client: GitHubClient, route: string, params: object): Promise<boolean> {
  try {
    await rest(client, route, params);
    return true;
  } catch (error: any) {
    if (error.status === 404) return false;
    throw error;
  }
}

const ASSIGNEE_ALIASES: Record<string, () => string> = { "@copilot": () => "copilot-swe-agent[bot]" };

/** `gh` accepts `@me` and `@copilot`; the REST API takes logins. */
async function logins(client: GitHubClient, names: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const name of names) out.push(name === "@me" ? (await rest(client, "GET /user", {})).login : (ASSIGNEE_ALIASES[name]?.() ?? name));
  return out;
}

/**
 * Resolve the names of an edit. GitHub creates an unknown label and drops an unknown assignee without an
 * error, so both are refused before the first write.
 */
async function resolveFields(client: GitHubClient, { owner, repo }: RepoTarget, fields: IssueFields): Promise<Rejected | { milestone?: number | null; add: string[]; remove: string[] }> {
  for (const name of [...(fields.addLabels ?? []), ...(fields.removeLabels ?? [])]) {
    if (!await exists(client, "GET /repos/{owner}/{repo}/labels/{name}", { owner, repo, name })) return rejected("not found", `label '${name}' not found`);
  }
  const add = await logins(client, fields.addAssignees ?? []);
  for (const assignee of add) {
    if (!await exists(client, "GET /repos/{owner}/{repo}/assignees/{assignee}", { owner, repo, assignee })) return rejected("not found", `user '${assignee}' cannot be assigned`);
  }
  // As with `gh`, an empty name removes the milestone.
  let milestone: number | null | undefined = fields.milestone === "" ? null : undefined;
  if (fields.milestone) {
    const wanted = fields.milestone.toLowerCase();
    const rows: any[] = await client.paginate("GET /repos/{owner}/{repo}/milestones", { owner, repo, state: "all", per_page: 100 } as any);
    milestone = rows.find((row: any) => row.title.toLowerCase() === wanted)?.number;
    if (milestone === undefined) return rejected("not found", `milestone '${fields.milestone}' not found`);
  }
  return { milestone, add, remove: await logins(client, fields.removeAssignees ?? []) };
}

function listSteps(client: GitHubClient, { owner, repo, number }: RepoTarget & { number: number }, fields: IssueFields, { add, remove }: { add: string[]; remove: string[] }): Step[] {
  const target = { owner, repo, issue_number: number };
  const step = (name: string, route: string, params: object): Step => ({ names: [name], send: (request) => rest(client, route, { ...target, ...params }, request) });
  const assignees = "/repos/{owner}/{repo}/issues/{issue_number}/assignees";
  const labels = "/repos/{owner}/{repo}/issues/{issue_number}/labels";
  return [
    ...(add.length ? [step("add-assignee", `POST ${assignees}`, { assignees: add })] : []),
    ...(remove.length ? [step("remove-assignee", `DELETE ${assignees}`, { assignees: remove })] : []),
    ...(fields.addLabels?.length ? [step("add-label", `POST ${labels}`, { labels: fields.addLabels })] : []),
    ...(fields.removeLabels ?? []).map((name): Step => ({
      names: ["remove-label"],
      send: async (request) => {
        try {
          await rest(client, `DELETE ${labels}/{name}`, { ...target, name }, request);
        } catch (error: any) {
          // The label exists in the repository, so this 404 says that the issue does not carry it.
          if (error.status !== 404 || !await exists(client, "GET /repos/{owner}/{repo}/issues/{issue_number}", target)) throw error;
        }
      },
    })),
  ];
}

export interface NewIssue extends RepoTarget { title: string; body: string; milestone?: string; labels?: string[]; assignees?: string[] }

export async function createIssue(client: GitHubClient, { owner, repo, title, body, milestone, labels = [], assignees = [] }: NewIssue): Promise<WriteOutcome<{ number: number; url: string }>> {
  const fields = await resolveFields(client, { owner, repo }, { milestone, addLabels: labels, addAssignees: assignees });
  if ("result" in fields) return fields;
  return post(client, "POST /repos/{owner}/{repo}/issues", {
    owner, repo, title, body,
    ...(typeof fields.milestone === "number" && { milestone: fields.milestone }),
    ...(labels.length && { labels }),
    ...(fields.add.length && { assignees: fields.add }),
  }, (data) => {
    if (!Number.isInteger(data?.number) || !data.html_url) throw unusable("The answer holds no parseable issue URL.");
    return { number: data.number as number, url: data.html_url as string };
  });
}

export async function editIssue(client: GitHubClient, { owner, repo, number, title, body, ...fields }: RepoTarget & IssueFields & { number: number; title?: string; body?: string }): Promise<WriteOutcome<{ applied: string[] }>> {
  const resolved = await resolveFields(client, { owner, repo }, fields);
  if ("result" in resolved) return resolved;
  const { milestone } = resolved;
  const names = [title !== undefined && "title", body !== undefined && "body", milestone !== undefined && "milestone"].filter(Boolean) as string[];
  const target = { owner, repo, issue_number: number };
  const main: Step = {
    names,
    send: (request) => rest(client, "PATCH /repos/{owner}/{repo}/issues/{issue_number}", { ...target, ...(title !== undefined && { title }), ...(body !== undefined && { body }), ...(milestone !== undefined && { milestone }) }, request),
    check: async () => {
      const issue = await rest(client, "GET /repos/{owner}/{repo}/issues/{issue_number}", target);
      return (title === undefined || sameText(issue.title, title)) && (body === undefined || sameText(issue.body, body))
        && (milestone === undefined || (issue.milestone?.number ?? null) === milestone) ? done : undefined;
    },
  };
  return runSteps([...(names.length ? [main] : []), ...listSteps(client, { owner, repo, number }, fields, resolved)]);
}

export interface PullRequestEdit extends RepoTarget, IssueFields { number: number; title?: string; body?: string; base?: string }

export async function editPullRequest(client: GitHubClient, { owner, repo, number, title, body, base, ...fields }: PullRequestEdit): Promise<WriteOutcome<{ applied: string[] }>> {
  const resolved = await resolveFields(client, { owner, repo }, fields);
  if ("result" in resolved) return resolved;
  const text = [title !== undefined && "title", body !== undefined && "body", base !== undefined && "base"].filter(Boolean) as string[];
  const wanted = { title, body, baseRefName: base };
  const main: Step = {
    names: text,
    send: (request) => rest(client, "PATCH /repos/{owner}/{repo}/pulls/{pull_number}", { owner, repo, pull_number: number, ...(title !== undefined && { title }), ...(body !== undefined && { body }), ...(base !== undefined && { base }) }, request),
    check: async () => {
      const read = Object.entries(wanted).filter((entry): entry is [string, string] => entry[1] !== undefined);
      const pr: any = await getPullRequest(client, { owner, repo, pr: number, fields: read.map(([name]) => name) });
      return read.every(([name, value]) => sameText(pr[name], value)) ? done : undefined;
    },
  };
  const milestone: Step[] = resolved.milestone === undefined ? [] : [{
    names: ["milestone"],
    send: (request) => rest(client, "PATCH /repos/{owner}/{repo}/issues/{issue_number}", { owner, repo, issue_number: number, milestone: resolved.milestone }, request),
  }];
  return runSteps([...(text.length ? [main] : []), ...listSteps(client, { owner, repo, number }, fields, resolved), ...milestone]);
}

// ── states ─────────────────────────────────────────────────────────────

const WRITE_STATE_QUERY = "query WriteState($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issueOrPullRequest(number:$number){... on Issue{id state} ... on PullRequest{id prState:state isDraft}}}}";

/** `state` is OPEN, CLOSED or MERGED. */
async function writeState(client: GitHubClient, { owner, repo, number }: RepoTarget & { number: number }) {
  const data: any = await client.graphql(WRITE_STATE_QUERY, { owner, name: repo, number });
  const node = data.repository.issueOrPullRequest;
  return { id: node.id as string, state: (node.prState ?? node.state) as string, isDraft: node.isDraft as boolean | undefined };
}

type StateTarget = RepoTarget & { number: number; state: "open" | "closed" };

async function setState(client: GitHubClient, { owner, repo, number, state }: StateTarget, route: string, extra: object = {}): Promise<WriteOutcome<object>> {
  const current = await writeState(client, { owner, repo, number });
  if (current.state === "MERGED") return rejected("invalid", `Pull request #${number} was already merged; its state cannot change.`);
  if (current.state === state.toUpperCase()) return { result: "already satisfied", data: done };
  return post(client, route, { owner, repo, issue_number: number, pull_number: number, state, ...extra }, () => done,
    async () => ((await writeState(client, { owner, repo, number })).state === state.toUpperCase() ? done : undefined));
}

export const setIssueState = (client: GitHubClient, { reason, ...target }: StateTarget & { reason?: "completed" | "not_planned" }) =>
  setState(client, target, "PATCH /repos/{owner}/{repo}/issues/{issue_number}", reason ? { state_reason: reason } : {});

export const setPullRequestState = (client: GitHubClient, target: StateTarget) => setState(client, target, "PATCH /repos/{owner}/{repo}/pulls/{pull_number}");

const DRAFT_STATE_QUERY = "query($owner:String!, $name:String!, $number:Int!) {\n  repository(owner: $owner, name: $name) {\n    pullRequest(number: $number) {\n      id\n      isDraft\n    }\n  }\n}";
const CONVERT_TO_DRAFT_MUTATION = "mutation($pullRequestId:ID!) {\n  convertPullRequestToDraft(input: {pullRequestId: $pullRequestId}) {\n    pullRequest {\n      id\n      isDraft\n    }\n  }\n}";

export async function convertPullRequestToDraft(client: GitHubClient, { owner, repo, number }: RepoTarget & { number: number }): Promise<WriteOutcome<{ id: string; isDraft: boolean }>> {
  const read = async () => {
    const data: any = await client.graphql(DRAFT_STATE_QUERY, { owner, name: repo, number }).catch((error: Error) => {
      error.message = `Failed to resolve PR node ID for #${number}: ${error.message}`;
      throw error;
    });
    const pr = data.repository?.pullRequest;
    if (!pr?.id) throw new Error(`Could not resolve PR node ID for #${number}`);
    return pr as { id: string; isDraft: boolean };
  };
  const before = await read();
  if (before.isDraft === true) return { result: "already satisfied", data: before };
  return write(async (request) => {
    const data: any = await client.graphql(CONVERT_TO_DRAFT_MUTATION, { pullRequestId: before.id, request });
    const pr = data.convertPullRequestToDraft?.pullRequest;
    if (pr?.isDraft !== true) throw unusable(`PR #${number} was not set to draft state after mutation`);
    return pr;
  }, async () => {
    const after = await read();
    return after.isDraft ? after : undefined;
  });
}

export async function markPullRequestReady(client: GitHubClient, { owner, repo, number }: RepoTarget & { number: number }): Promise<WriteOutcome<object>> {
  const current = await writeState(client, { owner, repo, number });
  if (current.state === "CLOSED" || current.state === "MERGED") return rejected("invalid", `Pull request #${number} is ${current.state.toLowerCase()}; only an open one becomes ready.`);
  if (current.isDraft === false) return { result: "already satisfied", data: done };
  return write<object>(async (request) => {
    await client.graphql("mutation($pullRequestId:ID!){markPullRequestReadyForReview(input:{pullRequestId:$pullRequestId}){pullRequest{id}}}", { pullRequestId: current.id, request });
    return done;
  }, async () => ((await writeState(client, { owner, repo, number })).isDraft === false ? done : undefined));
}

// ── pull requests ──────────────────────────────────────────────────────

export const createPullRequest = (client: GitHubClient, { owner, repo, title, body, head, base, draft }: RepoTarget & { title: string; body: string; head: string; base: string; draft: boolean }) =>
  post(client, "POST /repos/{owner}/{repo}/pulls", { owner, repo, title, body, head, base, draft }, (data) => ({ number: data.number as number, url: data.html_url as string }));

/** Merges only the head `sha`; a moved head is a `conflict`. */
export const mergePullRequest = (client: GitHubClient, { owner, repo, number, method, sha }: RepoTarget & { number: number; method: "merge" | "squash" | "rebase"; sha: string }) =>
  post(client, "PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge", { owner, repo, pull_number: number, merge_method: method, sha }, (data) => ({ sha: data.sha as string }), async () => {
    const pr = await rest(client, "GET /repos/{owner}/{repo}/pulls/{pull_number}", { owner, repo, pull_number: number });
    return pr.merged && pr.head.sha === sha ? { sha: pr.merge_commit_sha as string } : undefined;
  });

export const rerunWorkflowRun = (client: GitHubClient, { owner, repo, runId, failedOnly }: RepoTarget & { runId: number; failedOnly: boolean }) =>
  post(client, `POST /repos/{owner}/{repo}/actions/runs/{run_id}/${failedOnly ? "rerun-failed-jobs" : "rerun"}`, { owner, repo, run_id: runId }, () => done);

// ── comments, replies and threads ──────────────────────────────────────

export const createIssueComment = (client: GitHubClient, { owner, repo, number, body }: RepoTarget & { number: number; body: string }) =>
  post(client, "POST /repos/{owner}/{repo}/issues/{issue_number}/comments", { owner, repo, issue_number: number, body }, (data) => {
    if (!/^https?:\/\//u.test(data?.html_url)) throw unusable("GitHub did not return a comment URL.");
    return { url: data.html_url as string };
  });

export function updateIssueComment(client: GitHubClient, { owner, repo, commentId, body }: RepoTarget & { commentId: number | string; body: string }) {
  const target = { owner, repo, comment_id: commentId };
  const route = "/repos/{owner}/{repo}/issues/comments/{comment_id}";
  const map = (data: any) => {
    if (!data?.html_url) throw unusable("GitHub did not return a comment html_url.");
    return { url: data.html_url as string };
  };
  return post(client, `PATCH ${route}`, { ...target, body }, map, async () => {
    const comment = await rest(client, `GET ${route}`, target);
    return sameText(comment.body, body) ? map(comment) : undefined;
  });
}

export const replyToReviewComment = (client: GitHubClient, { owner, repo, number, commentId, body }: RepoTarget & { number: number; commentId: number; body: string }) =>
  post(client, "POST /repos/{owner}/{repo}/pulls/{pull_number}/comments/{comment_id}/replies", { owner, repo, pull_number: number, comment_id: commentId, body }, (data) => {
    if (!Number.isFinite(data?.id) || !data.html_url) throw unusable("Reply payload did not include both id and html_url");
    return { id: data.id as number, url: data.html_url as string };
  });

async function setThreadResolved(client: GitHubClient, threadId: string, resolved: boolean): Promise<WriteOutcome<{ id: string; isResolved: boolean }>> {
  const field = resolved ? "resolveReviewThread" : "unresolveReviewThread";
  return write(async (request) => {
    const data: any = await client.graphql(`mutation($threadId: ID!) {\n  ${field}(input: { threadId: $threadId }) {\n    thread {\n      id\n      isResolved\n    }\n  }\n}`, { threadId, request });
    const thread = data[field]?.thread;
    if (thread?.isResolved !== resolved) throw unusable(`Review thread did not ${resolved ? "resolve" : "unresolve"} successfully: ${threadId}`);
    return thread;
  }, async () => {
    const data: any = await client.graphql("query($threadId:ID!){node(id:$threadId){... on PullRequestReviewThread{id isResolved}}}", { threadId });
    return data.node?.isResolved === resolved ? data.node : undefined;
  });
}

export const resolveReviewThread = (client: GitHubClient, { threadId }: { threadId: string }) => setThreadResolved(client, threadId, true);
export const unresolveReviewThread = (client: GitHubClient, { threadId }: { threadId: string }) => setThreadResolved(client, threadId, false);

// ── milestones ─────────────────────────────────────────────────────────

export interface MilestoneFields { title?: string; description?: string; dueOn?: string; state?: "open" | "closed" }

const milestoneParams = ({ title, description, dueOn, state }: MilestoneFields) =>
  Object.fromEntries(Object.entries({ title, description, due_on: dueOn, state }).filter(([, value]) => value !== undefined));
const milestoneData = (data: any) => ({ number: data.number as number, title: data.title as string, url: data.html_url as string });

export const createMilestone = (client: GitHubClient, { owner, repo, ...fields }: RepoTarget & MilestoneFields & { title: string }) =>
  post(client, "POST /repos/{owner}/{repo}/milestones", { owner, repo, ...milestoneParams(fields) }, milestoneData);

export function updateMilestone(client: GitHubClient, { owner, repo, number, ...fields }: RepoTarget & MilestoneFields & { number: number }) {
  const target = { owner, repo, milestone_number: number };
  const route = "/repos/{owner}/{repo}/milestones/{milestone_number}";
  const params = milestoneParams(fields);
  return post(client, `PATCH ${route}`, { ...target, ...params }, milestoneData, async () => {
    const current = await rest(client, `GET ${route}`, target);
    // GitHub moves the time of a due date, so only its day counts.
    const same = ([key, value]: [string, any]) => (key === "due_on" ? current.due_on?.slice(0, 10) === value.slice(0, 10) : sameText(current[key], value));
    return Object.entries(params).every(same) ? milestoneData(current) : undefined;
  });
}

// ── sub-issues ─────────────────────────────────────────────────────────

/** `subIssueId` is the database id of the child, not its number. */
type SubIssue = RepoTarget & { number: number; subIssueId: number };

// GitHub allows 100 sub-issues for one parent, so one page holds them all.
const linked = async (client: GitHubClient, { owner, repo, number, subIssueId }: SubIssue): Promise<boolean> =>
  (await rest(client, "GET /repos/{owner}/{repo}/issues/{issue_number}/sub_issues", { owner, repo, issue_number: number, per_page: 100 }))
    .some((row: any) => row.id === subIssueId);

export const addSubIssue = (client: GitHubClient, target: SubIssue) =>
  post(client, "POST /repos/{owner}/{repo}/issues/{issue_number}/sub_issues", { owner: target.owner, repo: target.repo, issue_number: target.number, sub_issue_id: target.subIssueId }, () => done,
    async () => (await linked(client, target) ? done : undefined));

export const removeSubIssue = (client: GitHubClient, target: SubIssue) =>
  post(client, "DELETE /repos/{owner}/{repo}/issues/{issue_number}/sub_issue", { owner: target.owner, repo: target.repo, issue_number: target.number, sub_issue_id: target.subIssueId }, () => done,
    async () => (await linked(client, target) ? undefined : done));

/** Moves a sub-issue after `afterId` or before `beforeId`. */
export const reorderSubIssue = (client: GitHubClient, { owner, repo, number, subIssueId, ...place }: SubIssue & ({ afterId: number } | { beforeId: number })) =>
  post(client, "PATCH /repos/{owner}/{repo}/issues/{issue_number}/sub_issues/priority",
    { owner, repo, issue_number: number, sub_issue_id: subIssueId, ...("afterId" in place ? { after_id: place.afterId } : { before_id: place.beforeId }) }, () => done);
