/**
 * Repository writes on Octokit, without caller policy. A write takes text and reads no file. Each one is
 * sent once. Refusals that a read can show come before the first write. When the answer of a write is lost
 * and a second read can decide it, the operation reads it.
 */

import { listProjects } from "./board.ts";
import type { GitHubClient } from "./client.ts";
import { getPullRequest } from "./pr-reads.ts";
import type { RepoTarget } from "./rest-reads.ts";
import { rejected, sendRead, sendWrite, type Rejected, type WriteOutcome } from "./write-result.ts";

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

/** A requested part, and whether an issue shows that it landed. */
type Part = [name: string, landed: boolean];
type Dropped = Error & { landed?: string[]; missing?: string[] };

// GitHub drops what the token may not set, without an error, so the answer of a write is compared with it.
function refuseDropped(parts: Part[]): void {
  const missing = parts.filter(([, landed]) => !landed).map(([name]) => name);
  if (missing.length === 0) return;
  throw Object.assign(new Error(`GitHub did not apply: ${missing.join(", ")}`), { status: 403, landed: parts.filter(([, landed]) => landed).map(([name]) => name), missing });
}

async function runSteps(steps: Step[]): Promise<WriteOutcome<{ applied: string[] }>> {
  const applied: string[] = [];
  let readBack = false;
  for (const [index, { names, send, check }] of steps.entries()) {
    let outcome: WriteOutcome<unknown>;
    try {
      outcome = await write(send, check);
    } catch (error: any) {
      // A rate limit or an unsent write after a first part: the caller still learns what landed.
      if (applied.length > 0) {
        error.applied = [...applied];
        error.message += ` (edits applied before: ${applied.join(", ")})`;
      }
      throw error;
    }
    if (outcome.result !== "confirmed") {
      if (outcome.result === "unknown" || outcome.result === "rejected") applied.push(...((outcome.error as Dropped).landed ?? []));
      if (outcome.result === "rejected") {
        const dropped = outcome.error as Dropped;
        const missing = [...(dropped.missing ?? names), ...steps.slice(index + 1).flatMap((step) => step.names)];
        return applied.length > 0 ? { result: "partial", applied, missing, reason: outcome.reason, error: outcome.error } : outcome;
      }
      return outcome.result === "unknown" && applied.length > 0 ? { ...outcome, applied } : (outcome as WriteOutcome<{ applied: string[] }>);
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

const COPILOT = "copilot-swe-agent[bot]";
// A write names Copilot by its bot login, and an answer names it `Copilot`.
const sameLogin = (name: string) => (/^(@?copilot|copilot-swe-agent(\[bot\])?)$/iu.test(name) ? COPILOT : name.toLowerCase());
// Validate the full list before using membership or absence as proof of a change.
function namesIn(rows: unknown, key: "login" | "name"): string[] {
  if (!Array.isArray(rows) || rows.some((row) => typeof row?.[key] !== "string" || !row[key].trim())) {
    throw unusable(`The answer holds no usable ${key === "login" ? "assignee" : "label"} list.`);
  }
  return rows.map((row) => row[key]);
}
const assigned = (rows: unknown, name: string) => namesIn(rows, "login").some((login) => sameLogin(login) === sameLogin(name));
const labelled = (rows: unknown, name: string) => namesIn(rows, "name").some((label) => label.toLowerCase() === name.toLowerCase());
function milestoneIs(issue: any, wanted: number | null, landed: string[] = []): boolean {
  if (issue?.milestone === null) return wanted === null;
  const number = issue?.milestone?.number;
  if (!Number.isSafeInteger(number) || number < 1) throw Object.assign(unusable("The answer holds no usable milestone."), { landed });
  return number === wanted;
}

// The assignable check of REST does not list Copilot; only this GraphQL read does.
async function copilotAssignable(client: GitHubClient, { owner, repo }: RepoTarget): Promise<boolean> {
  let after: string | null = null;
  do {
    const data: any = await client.graphql("query AssignableActors($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){suggestedActors(capabilities:[CAN_BE_ASSIGNED],first:100,after:$after){nodes{login} pageInfo{hasNextPage endCursor}}}}", { owner, name: repo, after });
    const { nodes, pageInfo } = data.repository.suggestedActors;
    if (nodes.some((node: any) => node.login && sameLogin(node.login) === COPILOT)) return true;
    after = pageInfo.hasNextPage ? pageInfo.endCursor : null;
  } while (after);
  return false;
}

/** `gh` accepts `@me` and `@copilot`; the REST API takes logins. */
async function logins(client: GitHubClient, names: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const name of names) out.push(name === "@me" ? (await rest(client, "GET /user", {})).login : sameLogin(name) === COPILOT ? COPILOT : name);
  return out;
}

/**
 * Resolve the names of an edit. GitHub creates an unknown label and drops an unknown assignee without an
 * error, so both are refused before the first write.
 */
async function resolveFields(client: GitHubClient, target: RepoTarget, fields: IssueFields): Promise<Rejected | Resolved> {
  const read = await sendRead(() => lookUpFields(client, target, fields));
  return read.result === "rejected" ? read : read.data;
}

interface Resolved { milestone?: number | null; add: string[]; remove: string[] }

// An empty or dot name changes the request path: removing label "" would remove every label.
const changesPath = (name: string) => name === "" || name === "." || name === "..";

async function lookUpFields(client: GitHubClient, { owner, repo }: RepoTarget, fields: IssueFields): Promise<Rejected | Resolved> {
  // A missing repository also answers 404, so a miss reads the repository before it names the field.
  const missing = async (message: string) =>
    rejected("not found", await exists(client, "GET /repos/{owner}/{repo}", { owner, repo }) ? message : `repository ${owner}/${repo} not found`);
  const unsafe = [...(fields.addLabels ?? []), ...(fields.removeLabels ?? []), ...(fields.addAssignees ?? [])].find(changesPath);
  if (unsafe !== undefined) return rejected("invalid", `'${unsafe}' is not a label or user name`);
  for (const name of [...(fields.addLabels ?? []), ...(fields.removeLabels ?? [])]) {
    if (!await exists(client, "GET /repos/{owner}/{repo}/labels/{name}", { owner, repo, name })) return missing(`label '${name}' not found`);
  }
  const add = await logins(client, fields.addAssignees ?? []);
  for (const assignee of add) {
    if (assignee === COPILOT) {
      if (!await copilotAssignable(client, { owner, repo })) return rejected("blocked by policy", `user '${assignee}' cannot be assigned`);
    } else if (!await exists(client, "GET /repos/{owner}/{repo}/assignees/{assignee}", { owner, repo, assignee })) return missing(`user '${assignee}' cannot be assigned`);
  }
  // As with `gh`, an empty name removes the milestone.
  let milestone: number | null | undefined = fields.milestone === "" ? null : undefined;
  if (fields.milestone) {
    const wanted = fields.milestone.toLowerCase();
    const rows: any[] = await client.paginate("GET /repos/{owner}/{repo}/milestones", { owner, repo, state: "open", per_page: 100 } as any);
    milestone = rows.find((row: any) => row.title.toLowerCase() === wanted)?.number;
    if (milestone === undefined) return rejected("not found", `milestone '${fields.milestone}' not found`);
  }
  return { milestone, add, remove: await logins(client, fields.removeAssignees ?? []) };
}

function listSteps(client: GitHubClient, { owner, repo, number }: RepoTarget & { number: number }, fields: IssueFields, { add, remove }: { add: string[]; remove: string[] }): Step[] {
  const target = { owner, repo, issue_number: number };
  const landed = (parts: (issue: any) => Part[]): Check<unknown> => async () =>
    (parts(await rest(client, "GET /repos/{owner}/{repo}/issues/{issue_number}", target)).every(([, ok]) => ok) ? done : undefined);
  // `asIssue` reads the answer of the write as an issue: the label routes answer with the label list.
  const step = (name: string, route: string, params: object, parts: (issue: any) => Part[], asIssue: (answer: any) => any = (answer) => answer): Step => ({
    names: [name],
    send: async (request) => refuseDropped(parts(asIssue(await rest(client, route, { ...target, ...params }, request)))),
    check: landed(parts),
  });
  const labelList = (answer: any) => ({ labels: answer });
  const assignees = "/repos/{owner}/{repo}/issues/{issue_number}/assignees";
  const labels = "/repos/{owner}/{repo}/issues/{issue_number}/labels";
  return [
    ...(add.length ? [step("add-assignee", `POST ${assignees}`, { assignees: add }, (issue) =>
      add.map((login, index) => [`add-assignee ${fields.addAssignees![index]}`, assigned(issue?.assignees, login)]))] : []),
    ...(remove.length ? [step("remove-assignee", `DELETE ${assignees}`, { assignees: remove }, (issue) =>
      remove.map((login, index) => [`remove-assignee ${fields.removeAssignees![index]}`, !assigned(issue?.assignees, login)]))] : []),
    ...(fields.addLabels?.length ? [step("add-label", `POST ${labels}`, { labels: fields.addLabels }, (issue) => fields.addLabels!.map((name) => [`add-label ${name}`, labelled(issue?.labels, name)]), labelList)] : []),
    ...(fields.removeLabels ?? []).map((name): Step => ({
      names: [`remove-label ${name}`],
      check: landed((issue) => [[`remove-label ${name}`, !labelled(issue?.labels, name)]]),
      send: async (request) => {
        try {
          const rows: any = await rest(client, `DELETE ${labels}/{name}`, { ...target, name }, request);
          refuseDropped([[`remove-label ${name}`, !labelled(rows, name)]]);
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
  const applied: string[] = [];
  let missing: string[] = [];
  const outcome = await post(client, "POST /repos/{owner}/{repo}/issues", {
    owner, repo, title, body,
    ...(typeof fields.milestone === "number" && { milestone: fields.milestone }),
    ...(labels.length && { labels }),
    ...(fields.add.length && { assignees: fields.add }),
  }, (data) => {
    if (!Number.isInteger(data?.number) || !data.html_url) throw unusable("The answer holds no parseable issue URL.");
    applied.push(`issue ${data.html_url}`);
    missing = [
      ...labels.filter((name) => !labelled(data.labels, name)).map((name) => `label ${name}`),
      ...assignees.filter((_, index) => !assigned(data.assignees, fields.add[index]!)).map((name) => `assignee ${name}`),
      ...(typeof fields.milestone === "number" && !milestoneIs(data, fields.milestone) ? ["milestone"] : []),
    ];
    return { number: data.number as number, url: data.html_url as string };
  });
  if (outcome.result === "unknown" && applied.length) return { ...outcome, applied };
  return outcome.result === "confirmed" && missing.length > 0
    ? { result: "partial", applied, missing, reason: "blocked by policy", error: new Error(`GitHub did not apply: ${missing.join(", ")}`) }
    : outcome;
}

export async function editIssue(client: GitHubClient, { owner, repo, number, title, body, ...fields }: RepoTarget & IssueFields & { number: number; title?: string; body?: string }): Promise<WriteOutcome<{ applied: string[] }>> {
  const resolved = await resolveFields(client, { owner, repo }, fields);
  if ("result" in resolved) return resolved;
  const { milestone } = resolved;
  const names = [title !== undefined && "title", body !== undefined && "body", milestone !== undefined && "milestone"].filter(Boolean) as string[];
  const target = { owner, repo, issue_number: number };
  const main: Step = {
    names,
    send: async (request) => {
      const answer = await rest(client, "PATCH /repos/{owner}/{repo}/issues/{issue_number}", { ...target, ...(title !== undefined && { title }), ...(body !== undefined && { body }), ...(milestone !== undefined && { milestone }) }, request);
      // Only the milestone needs push access; title and body are never dropped.
      if (milestone !== undefined) {
        const matches = milestoneIs(answer, milestone, names.filter((name) => name !== "milestone"));
        refuseDropped(names.map((name) => [name, name !== "milestone" || matches]));
      }
    },
    check: async () => {
      const issue = await rest(client, "GET /repos/{owner}/{repo}/issues/{issue_number}", target);
      return (title === undefined || sameText(issue.title, title)) && (body === undefined || sameText(issue.body, body))
        && (milestone === undefined || milestoneIs(issue, milestone)) ? done : undefined;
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
    send: async (request) => {
      const answer = await rest(client, "PATCH /repos/{owner}/{repo}/issues/{issue_number}", { owner, repo, issue_number: number, milestone: resolved.milestone }, request);
      refuseDropped([["milestone", milestoneIs(answer, resolved.milestone!)]]);
    },
    check: async () => {
      const issue = await rest(client, "GET /repos/{owner}/{repo}/issues/{issue_number}", { owner, repo, issue_number: number });
      return milestoneIs(issue, resolved.milestone!) ? done : undefined;
    },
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
  const current = await sendRead(() => writeState(client, { owner, repo, number }));
  if (current.result === "rejected") return current;
  if (current.data.state === "MERGED") return rejected("invalid", `Pull request #${number} was already merged; its state cannot change.`);
  if (current.data.state === state.toUpperCase()) return { result: "already satisfied", data: done };
  // Only the number that the route names: any other parameter goes into the body.
  const key = route.includes("{pull_number}") ? "pull_number" : "issue_number";
  return post(client, route, { owner, repo, [key]: number, state, ...extra }, () => done,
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
    if (!pr?.id) throw Object.assign(new Error(`Could not resolve PR node ID for #${number}`), { status: 404 });
    return pr as { id: string; isDraft: boolean };
  };
  const before = await sendRead(read);
  if (before.result === "rejected") return before;
  if (before.data.isDraft === true) return { result: "already satisfied", data: before.data };
  return write(async (request) => {
    const data: any = await client.graphql(CONVERT_TO_DRAFT_MUTATION, { pullRequestId: before.data.id, request });
    const pr = data.convertPullRequestToDraft?.pullRequest;
    if (pr?.isDraft !== true) throw unusable(`PR #${number} was not set to draft state after mutation`);
    return pr;
  }, async () => {
    const after = await read();
    return after.isDraft ? after : undefined;
  });
}

export async function markPullRequestReady(client: GitHubClient, { owner, repo, number }: RepoTarget & { number: number }): Promise<WriteOutcome<object>> {
  const current = await sendRead(() => writeState(client, { owner, repo, number }));
  if (current.result === "rejected") return current;
  const { id, state, isDraft } = current.data;
  if (state === "CLOSED" || state === "MERGED") return rejected("invalid", `Pull request #${number} is ${state.toLowerCase()}; only an open one becomes ready.`);
  if (isDraft === false) return { result: "already satisfied", data: done };
  return write<object>(async (request) => {
    await client.graphql("mutation($pullRequestId:ID!){markPullRequestReadyForReview(input:{pullRequestId:$pullRequestId}){pullRequest{id}}}", { pullRequestId: id, request });
    return done;
  }, async () => ((await writeState(client, { owner, repo, number })).isDraft === false ? done : undefined));
}

// ── pull requests ──────────────────────────────────────────────────────

export interface NewPullRequestNames extends IssueFields { reviewers?: string[]; projects?: string[] }

/**
 * Resolve every name of a new pull request, so a wrong one is refused before the create. `reviewers` takes
 * logins, `@copilot` and `org/team` entries, and `projects` takes titles of projects of the repository owner.
 */
export async function resolvePullRequestNames(client: GitHubClient, target: RepoTarget, { reviewers = [], projects = [], ...fields }: NewPullRequestNames): Promise<Rejected | { reviewers: string[]; projectIds: string[] }> {
  const resolved = await resolveFields(client, target, fields);
  if ("result" in resolved) return resolved;
  const { owner, repo } = target;
  const read = await sendRead(async () => {
    const names: string[] = [];
    for (const name of reviewers) {
      if (/^@?copilot$/iu.test(name)) { names.push("copilot-pull-request-reviewer[bot]"); continue; }
      const [org, slug, ...rest] = name.split("/");
      const unsafe = rest.length > 0 || [org!, slug].some((part) => part !== undefined && changesPath(part));
      const found = !unsafe && (slug === undefined
        ? await exists(client, "GET /repos/{owner}/{repo}/collaborators/{username}", { owner, repo, username: name })
        : org!.toLowerCase() === owner.toLowerCase() && await exists(client, "GET /orgs/{org}/teams/{team_slug}", { org, team_slug: slug }));
      if (!found) return rejected("not requestable", `reviewer '${name}' cannot be requested`);
      names.push(name);
    }
    const projectIds: string[] = [];
    if (projects.length > 0) {
      const kind = (await rest(client, "GET /repos/{owner}/{repo}", { owner, repo })).owner?.type === "Organization" ? "org" : "user";
      const rows = await listProjects(client, { login: owner, kind });
      for (const title of projects) {
        const found = rows.find((row) => !row?.closed && row?.title?.toLowerCase() === title.toLowerCase());
        if (!found) return rejected("not found", `project '${title}' not found`);
        projectIds.push(found.id);
      }
    }
    return { reviewers: names, projectIds };
  });
  return read.result === "rejected" ? read : read.data;
}

export function createPullRequest(client: GitHubClient, { owner, repo, title, body, head, base, draft, maintainerCanModify }: RepoTarget & { title: string; body: string; head: string; base: string; draft: boolean; maintainerCanModify?: boolean }) {
  const map = (data: any) => {
    if (!Number.isInteger(data?.number) || !data.html_url) throw unusable("The answer holds no pull request number and URL.");
    return { number: data.number as number, url: data.html_url as string, ...(data.node_id && { nodeId: data.node_id as string }) };
  };
  return post(client, "POST /repos/{owner}/{repo}/pulls", { owner, repo, title, body, head, base, draft, ...(maintainerCanModify !== undefined && { maintainer_can_modify: maintainerCanModify }) }, map, async () => {
    // GitHub keeps one open pull request for a head and base; the head filter needs the owner.
    const open = await rest(client, "GET /repos/{owner}/{repo}/pulls", { owner, repo, state: "open", head: head.includes(":") ? head : `${owner}:${head}`, base });
    const found = open.find((pr: any) => sameText(pr.title, title) && sameText(pr.body ?? "", body) && pr.draft === draft);
    return found && map(found);
  });
}

/** Merges only the head `sha`; a moved head is a `conflict`. */
export const mergePullRequest = (client: GitHubClient, { owner, repo, number, method, sha }: RepoTarget & { number: number; method: "merge" | "squash" | "rebase"; sha: string }) =>
  post(client, "PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge", { owner, repo, pull_number: number, merge_method: method, sha }, (data) => {
    if (!data?.sha) throw unusable("The answer holds no merge commit.");
    return { sha: data.sha as string };
  }, async () => {
    const pr = await rest(client, "GET /repos/{owner}/{repo}/pulls/{pull_number}", { owner, repo, pull_number: number });
    return pr.merged && pr.head.sha === sha ? { sha: pr.merge_commit_sha as string } : undefined;
  });

export const rerunWorkflowRun = (client: GitHubClient, { owner, repo, runId, failedOnly }: RepoTarget & { runId: number; failedOnly: boolean }) =>
  post(client, `POST /repos/{owner}/{repo}/actions/runs/{run_id}/${failedOnly ? "rerun-failed-jobs" : "rerun"}`, { owner, repo, run_id: runId }, () => done);

// ── comments, replies and threads ──────────────────────────────────────

/** A review without an `event` stays pending until its author submits it. The answer is returned unchanged. */
export const createPendingReview = (client: GitHubClient, { owner, repo, number, commit_id, body, comments }: RepoTarget & { number: number; commit_id: string; body: string; comments: object[] }) =>
  post(client, "POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews", { owner, repo, pull_number: number, commit_id, body, comments }, (data) => data);

export const createIssueComment = (client: GitHubClient, { owner, repo, number, body }: RepoTarget & { number: number; body: string }) =>
  post(client, "POST /repos/{owner}/{repo}/issues/{issue_number}/comments", { owner, repo, issue_number: number, body }, (data) => {
    if (!/^https?:\/\//u.test(data?.html_url)) throw unusable("GitHub did not return a comment URL.");
    // `comment` is the stored row, so a caller can read its author without a second read.
    return { url: data.html_url as string, comment: data as any };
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

// ── requested reviewers ────────────────────────────────────────────────

type Reviewers = RepoTarget & { number: number; reviewers: string[] };

const REVIEWERS_ROUTE = "/repos/{owner}/{repo}/pulls/{pull_number}/requested_reviewers";
// GitHub names no error code for a reviewer who cannot be requested, only these texts.
const NOT_REQUESTABLE = /not a collaborator|not requestable|copilot review|reviews may only be requested/iu;

/**
 * The refusal of a reviewer who cannot be requested has the reason `not requestable`.
 * An `org/team` entry requests a team of the repository owner.
 */
export async function requestReviewers(client: GitHubClient, { owner, repo, number, reviewers }: Reviewers): Promise<WriteOutcome<object>> {
  const teams = reviewers.filter((name) => name.includes("/")).map((name) => name.split("/"));
  // The route takes a bare slug, so a team of another organization would name one of the owner.
  const foreign = teams.find((parts) => parts.length > 2 || parts[0]!.toLowerCase() !== owner.toLowerCase());
  if (foreign) return rejected("not requestable", `'${foreign.join("/")}' is not a team of ${owner}`);
  const outcome = await post(client, `POST ${REVIEWERS_ROUTE}`, {
    owner, repo, pull_number: number, reviewers: reviewers.filter((name) => !name.includes("/")),
    ...(teams.length > 0 && { team_reviewers: teams.map(([, slug]) => slug) }),
  }, () => done);
  return outcome.result === "rejected" && NOT_REQUESTABLE.test(outcome.error.message) ? { ...outcome, reason: "not requestable" } : outcome;
}

/** A lost answer stays `unknown`: the caller reads the request back. */
export const removeReviewers = (client: GitHubClient, { owner, repo, number, reviewers }: Reviewers) =>
  post(client, `DELETE ${REVIEWERS_ROUTE}`, { owner, repo, pull_number: number, reviewers }, () => done);

// ── branches ───────────────────────────────────────────────────────────

/** A `#` or `?` is legal in a branch name, so each segment is encoded here. */
export const deleteBranch = (client: GitHubClient, { owner, repo, branch }: RepoTarget & { branch: string }) => {
  const target = { owner, repo, ref: `heads/${branch.split("/").map(encodeURIComponent).join("/")}` };
  return post(client, "DELETE /repos/{owner}/{repo}/git/refs/{+ref}", target, () => done,
    async () => (await exists(client, "GET /repos/{owner}/{repo}/git/ref/{+ref}", target) ? undefined : done));
};

// ── labels ─────────────────────────────────────────────────────────────

export interface LabelFields { name: string; color: string; description?: string }

/** Without `force`, a label that exists is rejected with `already exists`. With it, the label gets these fields. */
export async function createLabel(client: GitHubClient, { owner, repo, name, color, description, force }: RepoTarget & LabelFields & { force?: boolean }): Promise<WriteOutcome<object>> {
  if (changesPath(name)) return rejected("invalid", `'${name}' is not a label name`);
  const fields = { color, ...(description !== undefined && { description }) };
  const holds: Check<object> = async () => {
    const label = await rest(client, "GET /repos/{owner}/{repo}/labels/{name}", { owner, repo, name });
    return label.color?.toLowerCase() === color.toLowerCase() && (description === undefined || label.description === description) ? done : undefined;
  };
  const created = await post(client, "POST /repos/{owner}/{repo}/labels", { owner, repo, name, ...fields }, () => done, holds);
  if (!force || created.result !== "rejected" || created.reason !== "already exists") return created;
  return post(client, "PATCH /repos/{owner}/{repo}/labels/{name}", { owner, repo, name, ...fields }, () => done, holds);
}

// ── milestones ─────────────────────────────────────────────────────────

export interface MilestoneFields { title?: string; description?: string; dueOn?: string; state?: "open" | "closed" }

const milestoneParams = ({ title, description, dueOn, state }: MilestoneFields) =>
  Object.fromEntries(Object.entries({ title, due_on: dueOn, description, state }).filter(([, value]) => value !== undefined));
const milestoneData = (data: any) => {
  if (!Number.isInteger(data?.number)) throw unusable("The answer holds no milestone number.");
  return {
    number: data.number as number, title: data.title as string, url: data.html_url as string,
    state: data.state as string, dueOn: (data.due_on ?? null) as string | null, description: (data.description ?? null) as string | null,
  };
};

// GitHub moves the time of a due date, so only its day counts.
const holdsMilestone = (current: any, params: object) =>
  Object.entries(params).every(([key, value]: [string, any]) => (key === "due_on" ? current.due_on?.slice(0, 10) === value.slice(0, 10) : sameText(current[key], value)));

export function createMilestone(client: GitHubClient, { owner, repo, ...fields }: RepoTarget & MilestoneFields & { title: string }) {
  const params = milestoneParams(fields);
  return post(client, "POST /repos/{owner}/{repo}/milestones", { owner, repo, ...params }, milestoneData, async () => {
    // A title is unique in a repository.
    const rows: any[] = await client.paginate("GET /repos/{owner}/{repo}/milestones", { owner, repo, state: "all", per_page: 100 } as any);
    const found = rows.find((row: any) => row.title === fields.title);
    return found && holdsMilestone(found, params) ? milestoneData(found) : undefined;
  });
}

export function updateMilestone(client: GitHubClient, { owner, repo, number, ...fields }: RepoTarget & MilestoneFields & { number: number }) {
  const target = { owner, repo, milestone_number: number };
  const route = "/repos/{owner}/{repo}/milestones/{milestone_number}";
  const params = milestoneParams(fields);
  return post(client, `PATCH ${route}`, { ...target, ...params }, milestoneData, async () => {
    const current = await rest(client, `GET ${route}`, target);
    return holdsMilestone(current, params) ? milestoneData(current) : undefined;
  });
}

// ── sub-issues ─────────────────────────────────────────────────────────

/** `subIssueId` is the database id of the child, not its number. */
type SubIssue = RepoTarget & { number: number; subIssueId: number };

// GitHub allows 100 sub-issues for one parent, so one page holds them all.
const subIssueIds = async (client: GitHubClient, { owner, repo, number }: SubIssue): Promise<number[]> =>
  (await rest(client, "GET /repos/{owner}/{repo}/issues/{issue_number}/sub_issues", { owner, repo, issue_number: number, per_page: 100 }))
    .map((row: any) => row.id);
const linked = async (client: GitHubClient, target: SubIssue) => (await subIssueIds(client, target)).includes(target.subIssueId);

export const addSubIssue = (client: GitHubClient, target: SubIssue) =>
  post(client, "POST /repos/{owner}/{repo}/issues/{issue_number}/sub_issues", { owner: target.owner, repo: target.repo, issue_number: target.number, sub_issue_id: target.subIssueId }, () => done,
    async () => (await linked(client, target) ? done : undefined));

export const removeSubIssue = (client: GitHubClient, target: SubIssue) =>
  post(client, "DELETE /repos/{owner}/{repo}/issues/{issue_number}/sub_issue", { owner: target.owner, repo: target.repo, issue_number: target.number, sub_issue_id: target.subIssueId }, () => done,
    async () => (await linked(client, target) ? undefined : done));

/** Moves a sub-issue after `afterId` or before `beforeId`. */
export const reorderSubIssue = (client: GitHubClient, target: SubIssue & ({ afterId: number } | { beforeId: number })) =>
  post(client, "PATCH /repos/{owner}/{repo}/issues/{issue_number}/sub_issues/priority",
    { owner: target.owner, repo: target.repo, issue_number: target.number, sub_issue_id: target.subIssueId, ...("afterId" in target ? { after_id: target.afterId } : { before_id: target.beforeId }) }, () => done,
    async () => {
      const ids = await subIssueIds(client, target);
      const at = ids.indexOf(target.subIssueId);
      const placed = "afterId" in target ? ids[at - 1] === target.afterId : ids[at + 1] === target.beforeId;
      return at >= 0 && placed ? done : undefined;
    });

// ── gists ──────────────────────────────────────────────────────────────

/** A secret gist with one file. */
export const createGist = (client: GitHubClient, { description, filename, content }: { description: string; filename: string; content: string }) =>
  post(client, "POST /gists", { description, public: false, files: { [filename]: { content } } }, (data) => {
    if (!data?.id || !/^https?:\/\//u.test(data.html_url)) throw unusable("GitHub did not return a gist URL.");
    return { id: data.id as string, url: data.html_url as string };
  });

export const deleteGist = (client: GitHubClient, { gistId }: { gistId: string }) =>
  post(client, "DELETE /gists/{gist_id}", { gist_id: gistId }, () => done,
    async () => (await exists(client, "GET /gists/{gist_id}", { gist_id: gistId }) ? undefined : done));
