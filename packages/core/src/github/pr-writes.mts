/**
 * The pull request, review thread and CI writes. They hold no dev-loops rule: a caller applies its
 * guards first and then calls the write. This module imports only the GitHub transport.
 *
 * A failed write throws an error with `result` and `writeReason`;`unconfirmed` marks a write that may have
 * landed. It and a partial write have `recovery`, the step before a retry, except a partial `createPullRequest`,
 * whose caller composes it from the parts. `runtime.client` replaces the client.
 */

import { createGitHubClient } from "./ci-issue-transport.mts";
import { open } from "./issue-reads.mts";
import type { WriteRuntime } from "./issue-writes.mts";
import { runChild as defaultRunChild } from "./run-child.mts";
import { assertGithubWriteStubbedInTestMode } from "./test-mode-write-guard.mts";
import {
  convertPullRequestToDraft as sendDraft, createPendingReview, editPullRequest as sendEdit, markPullRequestReady as sendReady, mergePullRequest as sendMerge, replyToReviewComment,
  rerunWorkflowRun as sendRerun, removeReviewers as sendRemoval, requestReviewers as sendRequest, resolveReviewThread, setPullRequestState, unresolveReviewThread, unwrapWrite,
  createGist as sendGist, deleteGist as sendGistRemoval, deleteBranch as sendBranchRemoval,
  createPullRequest as sendPullRequest, resolvePullRequestNames as sendNames, sendBoardMutation, addItemMutation, listPullRequests,
} from "./write-transport.mts";

export async function deleteBranch({ repo, branch }: { repo: string; branch: string }, { env = process.env, runChild = defaultRunChild, client, signal }: WriteRuntime = {}) {
  assertGithubWriteStubbedInTestMode(runChild, "branch delete", { env });
  const github = await open(repo, { env, client, signal });
  unwrapWrite(await sendBranchRemoval(github.client, { ...github.target, branch }),
    "Branch delete failed", `Read branch ${branch} of ${repo} before a retry: the delete may have landed.`);
}

/** A secret gist with one file. */
export async function createGist(gist: { description: string; filename: string; content: string }, { env = process.env, runChild = defaultRunChild, client, signal }: WriteRuntime = {}) {
  assertGithubWriteStubbedInTestMode(runChild, "gist create", { env });
  return unwrapWrite(await sendGist(client ?? await createGitHubClient({ env, signal }), gist),
    "Gist create failed", "Read your gists before a retry: the gist may exist.");
}

export async function deleteGist({ gistId }: { gistId: string }, { env = process.env, runChild = defaultRunChild, client, signal }: WriteRuntime = {}) {
  assertGithubWriteStubbedInTestMode(runChild, "gist delete", { env });
  unwrapWrite(await sendGistRemoval(client ?? await createGitHubClient({ env, signal }), { gistId }),
    "Gist delete failed", `Read gist ${gistId} before a retry: the delete may have landed.`);
}

type ReviewerWrite = { repo: string; pr: number | string; reviewers: string[] };

/** Refuses a reviewer or team that cannot be requested, so a caller can check before its first write. */
export async function checkReviewers({ repo, reviewers }: { repo: string; reviewers: string[] }, { env = process.env, client, signal }: WriteRuntime = {}) {
  const github = await open(repo, { env, client, signal });
  const names = await sendNames(github.client, github.target, { reviewers });
  if ("result" in names) throw Object.assign(new Error(names.error.message), { result: "rejected", writeReason: names.reason });
}

/** A refused reviewer who cannot be requested has `writeReason: "not requestable"`, and `cause` holds GitHub's error. */
export async function requestReviewers({ repo, pr, reviewers }: ReviewerWrite, { env = process.env, runChild = defaultRunChild, client, signal }: WriteRuntime = {}) {
  assertGithubWriteStubbedInTestMode(runChild, "review request", { env });
  const github = await open(repo, { env, client, signal });
  unwrapWrite(await sendRequest(github.client, { ...github.target, number: Number(pr), reviewers }),
    "Review request failed", `Read the requested reviewers of ${repo}#${pr} before a retry: the request may have landed.`);
}

export async function removeReviewers({ repo, pr, reviewers }: ReviewerWrite, { env = process.env, runChild = defaultRunChild, client, signal }: WriteRuntime = {}) {
  assertGithubWriteStubbedInTestMode(runChild, "review request removal", { env });
  const github = await open(repo, { env, client, signal });
  unwrapWrite(await sendRemoval(github.client, { ...github.target, number: Number(pr), reviewers }),
    "Review request removal failed", `Read the requested reviewers of ${repo}#${pr} before a retry: the removal may have landed.`);
}

export interface NewPullRequest {
  repo: string; title: string; body: string; head: string; base: string; draft: boolean; maintainerCanModify?: boolean;
  assignees?: string[]; labels?: string[]; milestone?: string; reviewers?: string[]; projects?: string[];
}

/** One thing that `pr create` sets after the create; `id` is the id of a project. */
export interface CreatePart { kind: "assignee" | "label" | "milestone" | "reviewer" | "project"; value: string; id?: string }

/**
 * Create a pull request. Every name is resolved before the create, so a wrong one writes nothing. Labels,
 * assignees, milestone, reviewers and projects are separate writes after it. A failed one names the pull
 * request that exists and holds its parts as `landed`, `unconfirmed` (may have landed) and `missing`.
 * `dryRun` resolves the names and writes nothing.
 */
export async function createPullRequest(
  { repo, title, body, head, base, draft, maintainerCanModify, assignees = [], labels = [], milestone, reviewers = [], projects = [] }: NewPullRequest,
  { env = process.env, runChild = defaultRunChild, client, signal, dryRun = false }: WriteRuntime & { dryRun?: boolean } = {},
) {
  assertGithubWriteStubbedInTestMode(runChild, "pr create", { env });
  const github = await open(repo, { env, client, signal });
  const fields = { addLabels: labels, addAssignees: assignees, milestone };
  const names = await sendNames(github.client, github.target, { ...fields, reviewers, projects });
  if ("result" in names) throw Object.assign(new Error(names.error.message), { result: "rejected" });
  if (dryRun) return { dryRun: true as const };
  const outcome = await sendPullRequest(github.client, { ...github.target, title, body, head, base, draft, maintainerCanModify });
  if (outcome.result === "rejected" && outcome.reason === "already exists") {
    // `gh` named the open pull request of the head branch, which the answer of GitHub does not.
    const [owner, branch] = head.includes(":") ? head.split(":") : [github.target.owner, head];
    const open = await listPullRequests(github.client, { ...github.target, state: "open", head: branch!, base, fields: ["url", "headRepositoryOwner"], limit: 100 }).catch(() => []);
    const found = open.find((pr: any) => pr.headRepositoryOwner?.login?.toLowerCase() === owner!.toLowerCase());
    if (found) throw Object.assign(new Error(`a pull request for branch "${branch}" into branch "${base}" already exists: ${found.url}`), { result: "rejected" });
  }
  const created = unwrapWrite(outcome, "pull request create failed", `Read the open pull requests of branch ${head} of ${repo} before a retry: the pull request may exist.`);
  const number = created.number;
  const steps: { what: string; parts: CreatePart[]; write: () => Promise<unknown> }[] = [];
  const edits: CreatePart[] = [
    ...assignees.map((value): CreatePart => ({ kind: "assignee", value })),
    ...labels.map((value): CreatePart => ({ kind: "label", value })),
    ...(milestone ? [{ kind: "milestone", value: milestone } as CreatePart] : []),
  ];
  if (edits.length) steps.push({ what: "labels, assignees and milestone", parts: edits, write: async () => unwrapWrite(await sendEdit(github.client, { ...github.target, number, ...fields }), "edit failed", "Read it before a retry.") });
  if (reviewers.length) steps.push({ what: "reviewers", parts: reviewers.map((value): CreatePart => ({ kind: "reviewer", value })), write: async () => unwrapWrite(await sendRequest(github.client, { ...github.target, number, reviewers: names.reviewers }), "review request failed", "Read it before a retry.") });
  for (const [index, projectId] of names.projectIds.entries()) steps.push({ what: "project", parts: [{ kind: "project", value: projects[index]!, id: projectId }], write: async () => unwrapWrite(await sendBoardMutation(github.client, addItemMutation(projectId, created.nodeId!)), "project add failed", "Read it before a retry.") });
  const landed: CreatePart[] = [];
  for (const [index, { what, parts, write }] of steps.entries()) {
    try {
      await write();
    } catch (error) {
      // The edit names what it applied as `add-assignee` or `add-label`, and a partly dropped one also by value.
      const { applied = [], unconfirmed, writeReason } = error as { applied?: string[]; unconfirmed?: boolean; writeReason?: string };
      const isApplied = ({ kind, value }: CreatePart) => {
        const step = kind === "milestone" ? kind : `add-${kind}`;
        return applied.includes(step) || applied.includes(`${step} ${value}`);
      };
      const open = parts.filter((part) => !isApplied(part));
      // gh-wire sends one request per kind in the order of `edits` and stops at the first unresolved answer.
      const unknownKind = unconfirmed ? open[0]?.kind : undefined;
      const unsent = steps.slice(index + 1).flatMap((step) => step.parts);
      throw Object.assign(new Error(`PR #${number} was created (${created.url}), but the write of its ${what} failed: ${(error as Error).message}`, { cause: error }), {
        result: "partial",
        writeReason,
        number,
        landed: [...landed, ...parts.filter(isApplied)],
        unconfirmed: open.filter((part) => part.kind === unknownKind),
        missing: [...open.filter((part) => part.kind !== unknownKind), ...unsent],
      });
    }
    landed.push(...parts);
  }
  return { dryRun: false as const, ...created, readBack: outcome.result === "confirmed" && outcome.readBack === true };
}

interface PrTarget { repo: string; pr: number | string }

async function openPr(op: string, { repo, pr }: PrTarget, { env = process.env, runChild = defaultRunChild, client, signal }: WriteRuntime) {
  assertGithubWriteStubbedInTestMode(runChild, op, { env });
  const github = await open(repo, { env, client, signal });
  return { client: github.client, target: { ...github.target, number: Number(pr) } };
}

// A read of the operation that fails before the write keeps the sentence of the write. The error keeps its
// `code` and `recovery`.
export const named = (label: string) => (error: Error): never => {
  error.message = `${label}: ${error.message}`;
  throw error;
};

const readFirst = (repo: string, pr: number | string) => `Read PR #${pr} of ${repo} before a retry: the write may have landed.`;

/** An error with `unconfirmed: true` means the edit may have landed: read the PR before a retry. */
export async function editPullRequest(edit: any, runtime: WriteRuntime = {}) {
  const { repo, pr, title, body, addAssignees = [], removeAssignees = [], milestone, base } = edit;
  const { client, target } = await openPr("pr edit", { repo, pr }, runtime);
  const edited = [
    title !== undefined && "title",
    body !== undefined && "body",
    addAssignees.length > 0 && "add-assignee",
    removeAssignees.length > 0 && "remove-assignee",
    milestone !== undefined && "milestone",
    base !== undefined && "base",
  ].filter(Boolean);
  const outcome = await sendEdit(client, { ...target, title, body, base, milestone, addAssignees, removeAssignees });
  unwrapWrite(outcome, "gh pr edit failed", readFirst(repo, pr));
  return { ok: true, repo, pr, edited, ...(outcome.result === "confirmed" && outcome.readBack && { readBack: true }) };
}

async function runPrStateWrite(verb: "close" | "reopen", state: "open" | "closed", { repo, pr }: PrTarget, runtime: WriteRuntime = {}) {
  const { client, target } = await openPr(`pr ${verb}`, { repo, pr }, runtime);
  const label = `Pull request ${verb} failed`;
  const outcome = await setPullRequestState(client, { ...target, state }).catch(named(label));
  unwrapWrite(outcome, label, readFirst(repo, pr));
}

export const closePullRequest = (target: PrTarget, runtime?: WriteRuntime) => runPrStateWrite("close", "closed", target, runtime);
export const reopenPullRequest = (target: PrTarget, runtime?: WriteRuntime) => runPrStateWrite("reopen", "open", target, runtime);

/** `alreadyDraft: true` means no write happened. */
export async function convertPullRequestToDraft({ repo, pr }: PrTarget, runtime: WriteRuntime = {}) {
  const { client, target } = await openPr("pr draft", { repo, pr }, runtime);
  const label = `Failed to convert PR #${pr} to draft`;
  const outcome = await sendDraft(client, target).catch(named(label));
  return { ...unwrapWrite(outcome, label, readFirst(repo, pr)), alreadyDraft: outcome.result === "already satisfied" };
}

export async function markPullRequestReady({ repo, pr }: PrTarget, runtime: WriteRuntime = {}) {
  const { client, target } = await openPr("pr ready", { repo, pr }, runtime);
  const label = `Failed to mark PR #${pr} ready`;
  unwrapWrite(await sendReady(client, target).catch(named(label)), label, readFirst(repo, pr));
}

/**
 * Merge the head `sha` and no other. The outcome is returned and not thrown, so the caller keeps its own policy:
 * `confirmed` with the merge commit, `rejected` with a typed reason, or `unknown`.
 */
export async function mergePullRequest({ repo, pr, method, sha }: PrTarget & { method: "merge" | "squash" | "rebase"; sha: string }, runtime: WriteRuntime = {}) {
  const { client, target } = await openPr("pr merge", { repo, pr }, runtime);
  return sendMerge(client, { ...target, method, sha });
}

export async function postReply({ repo, pr, commentId, body }: PrTarget & { commentId: number | string; body: string }, runtime: WriteRuntime = {}) {
  const { client, target } = await openPr("review thread reply", { repo, pr }, runtime);
  const outcome = await replyToReviewComment(client, { ...target, commentId: Number(commentId), body });
  const { id, url } = unwrapWrite(outcome, "gh command failed", `Read the review threads of PR #${pr} of ${repo} before a retry: the reply may have landed.`);
  return { replyId: id, replyUrl: url };
}

/** A pending draft review. The caller has checked every text. The answer of GitHub is returned unchanged. */
export async function stagePendingReview({ repo, pr, review }: PrTarget & { review: { commit_id: string; body: string; comments: object[] } }, runtime: WriteRuntime = {}): Promise<any> {
  const { client, target } = await openPr("pending review", { repo, pr }, runtime);
  const outcome = await createPendingReview(client, { ...target, ...review });
  return unwrapWrite(outcome, "gh command failed", `Read the reviews of PR #${pr} of ${repo} before a retry: the pending review may have landed.`);
}

export async function resolveThread(threadId: string, { env = process.env, runChild = defaultRunChild, client, signal }: WriteRuntime = {}) {
  assertGithubWriteStubbedInTestMode(runChild, "review thread resolve", { env });
  // A thread id names its repository, so this write needs no repository target.
  const outcome = await resolveReviewThread(client ?? await createGitHubClient({ env, signal }), { threadId });
  return unwrapWrite(outcome, "gh command failed", `Read review thread ${threadId} before a retry: the write may have landed.`);
}

export async function unresolveThread(threadId: string, { env = process.env, runChild = defaultRunChild, client, signal }: WriteRuntime = {}) {
  assertGithubWriteStubbedInTestMode(runChild, "review thread unresolve", { env });
  const outcome = await unresolveReviewThread(client ?? await createGitHubClient({ env, signal }), { threadId });
  return unwrapWrite(outcome, "Review thread unresolve failed", `Read review thread ${threadId} before a retry: the write may have landed.`);
}

export async function rerunWorkflowRun({ repo, runId, failedOnly }: { repo: string; runId: number | string; failedOnly?: boolean }, { env = process.env, runChild = defaultRunChild, client, signal }: WriteRuntime = {}) {
  assertGithubWriteStubbedInTestMode(runChild, "run rerun", { env });
  const github = await open(repo, { env, client, signal });
  const outcome = await sendRerun(github.client, { ...github.target, runId: Number(runId), failedOnly: failedOnly === true });
  unwrapWrite(outcome, `Failed to re-run CI run ${runId}`, `Read CI run ${runId} of ${repo} before a retry: it may already run again.`);
}
