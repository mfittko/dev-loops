import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { open } from "./issue-reads.mts";
import { runChild as defaultRunChild } from "./run-child.mts";
import { assertGithubWriteStubbedInTestMode } from "./test-mode-write-guard.mts";
import { addSubIssue as sendSubIssue, createIssue as sendIssue, createIssueComment, createLabel as sendLabel, createMilestone, editIssue as sendEdit, reorderSubIssue as sendSubIssueMove, setIssueState, unwrapWrite, updateIssueComment as sendCommentEdit, updateMilestone } from "./write-transport.mts";

/**
 * The writes for issues and issue comments, without dev-loops policy: each
 * caller applies its own guards before it calls a write. Part of the transport
 * group, so it imports only the transport and Node modules.
 *
 * A failed write throws an error with `result` and `writeReason`;`unconfirmed` marks a write that may have
 * landed. It, a partial write and a state change that fails after landed edits have `recovery`, the step before a
 * retry. `runtime.client` replaces the client.
 */

/** The `null`-refusal recovery of a writer that has no `--allow-empty-body` flag. */
export const NO_OVERRIDE_BODY_REMEDY = " Fix the body source and retry.";

/** `run` and `runChild` only attest a stub to the test-mode write guard, `ghCommand` is ignored, and `client` replaces the client. */
export interface WriteRuntime {
  env?: NodeJS.ProcessEnv;
  run?: unknown;
  runChild?: unknown;
  ghCommand?: string;
  client?: any;
  signal?: AbortSignal;
}

export interface BodyInput {
  /** Inline body value, returned as is when there is no `bodyFile`. */
  body?: string;
  /** Path to read the body from (`-` is stdin, when `allowStdin`). */
  bodyFile?: string;
  /** Skip the empty and `null` refusal (`--allow-empty-body`). */
  allowEmptyBody?: boolean;
  /** Recovery text appended to the `null` refusal; the default names `--allow-empty-body`. */
  emptyBodyRemedy?: string;
  /** Honor `bodyFile === "-"` as stdin (fd 0). */
  allowStdin?: boolean;
}

const readFirst = (what: string) => `Read ${what} before a retry: the write may have landed.`;

// A body that is empty or only `null` is the signature of a failed read written
// back (an unextracted `--jq` result). Refuse it unless the caller opts in.
export function assertWritableBody(body: string, source: string, allowEmptyBody = false, remedy = " Pass --allow-empty-body to write it anyway.") {
  if (allowEmptyBody) return;
  if (body.trim().length === 0) throw new Error(`${source} is empty`);
  if (body.trim() === "null") {
    throw new Error(`${source} is only \`null\`; a failed read written back would wipe the body.${remedy}`);
  }
}

/**
 * Resolve a `--body <text>` / `--body-file <path>` pair to the actual body
 * string, the one file-reading step every `--body-file` CLI flag in this repo
 * needs: read the file (or stdin, when `allowStdin` and `bodyFile === "-"`)
 * and FAIL CLOSED (throw) on an empty/whitespace-only result, so a blank or
 * unreadable `--body-file` can never silently clear a PR/comment body. When
 * `bodyFile` is absent, `body` is returned unchanged; a defined inline `body`
 * gets the same empty and `null` refusal unless `allowEmptyBody` is set.
 */
export async function resolveBodyOrFile({ body, bodyFile, allowStdin = false, allowEmptyBody = false, emptyBodyRemedy }: BodyInput = {}): Promise<string | undefined> {
  if (bodyFile === undefined || bodyFile === null) {
    if (body !== undefined) assertWritableBody(body, "--body", allowEmptyBody, emptyBodyRemedy);
    return body;
  }
  // fs/promises readFile does not accept an integer fd, so stdin (fd 0) is
  // read synchronously via readFileSync, which does accept one.
  const content = allowStdin && bodyFile === "-" ? readFileSync(0, "utf8") : await readFile(bodyFile, "utf8");
  assertWritableBody(content, `--body-file ${bodyFile}`, allowEmptyBody, emptyBodyRemedy);
  return content;
}

// ── create-issue ────────────────────────────────────────────────────────

/** `body` is the text; a caller that takes a file reads it first. */
export async function createIssue(options: any, { env = process.env, run = defaultRunChild, client, signal }: WriteRuntime = {}) {
  assertGithubWriteStubbedInTestMode(run, "issue create", { env });
  const { body } = options;
  if (typeof body !== "string" || body.trim().length === 0) {
    throw new Error("issue body resolved empty from --body — refusing to create a bodyless issue");
  }
  assertWritableBody(body, "--body", false, NO_OVERRIDE_BODY_REMEDY);
  const github = await open(options.repo, { env, client, signal });
  const { title, milestone, labels, assignees } = options;
  const outcome = await sendIssue(github.client, { ...github.target, title, body, milestone, labels, assignees });
  const recovery = outcome.result === "partial"
    ? "The issue exists: change it with edit-issue, and do not run the create command again. When the repository uses a queue board, add the issue to it with scripts/projects/add-queue-item.mts."
    : readFirst(`the issues of ${options.repo}`);
  const { number, url } = unwrapWrite(outcome, "gh issue create failed", recovery);
  return { ok: true, issueNumber: number, url };
}

// ── edit-issue ──────────────────────────────────────────────────────────

export async function editIssue(options: any, { env = process.env, run = defaultRunChild, client, signal }: WriteRuntime = {}) {
  assertGithubWriteStubbedInTestMode(run, "issue edit/close", { env });
  if (options.state !== undefined && options.state !== "closed" && options.state !== "open") {
    // Fail closed: editIssue is public, so an unexpected state must never
    // silently degrade into a reopen.
    throw new Error(`invalid state ${JSON.stringify(options.state)} — expected "open" or "closed"`);
  }
  if (options.bodyFile !== undefined) throw new Error("editIssue does not read bodyFile: read the file first and pass its text as body");
  const { title, body, milestone, addAssignees = [], removeAssignees = [], addLabels = [], removeLabels = [] } = options;
  if (body !== undefined) assertWritableBody(body, "--body", options.allowEmptyBody);
  const edited = [
    title !== undefined && "title",
    body !== undefined && "body",
    addAssignees.length > 0 && "add-assignee",
    removeAssignees.length > 0 && "remove-assignee",
    addLabels.length > 0 && "add-label",
    removeLabels.length > 0 && "remove-label",
    milestone !== undefined && "milestone",
  ].filter(Boolean);
  const github = await open(options.repo, { env, client, signal });
  const target = { ...github.target, number: Number(options.issue) };
  const recovery = readFirst(`issue #${options.issue} of ${options.repo}`);
  if (edited.length > 0) {
    const outcome = await sendEdit(github.client, { ...target, title, body, milestone, addAssignees, removeAssignees, addLabels, removeLabels });
    // A state change that the failed edit keeps from being sent is not applied either.
    if (outcome.result === "partial" && options.state !== undefined) outcome.missing.push("state");
    unwrapWrite(outcome, "gh issue edit failed", recovery);
  }
  if (options.state !== undefined) {
    try {
      const outcome = await setIssueState(github.client, { ...target, state: options.state, reason: options.reason });
      unwrapWrite(outcome, `gh issue ${options.state === "closed" ? "close" : "reopen"} failed`, recovery);
    } catch (error: any) {
      // Surface the edits that DID land before the state change failed, so a
      // caller (or a human reading the error) knows the field edits are not
      // rolled back — only the state change itself failed.
      const landed = edited.length > 0 ? ` after edits were applied: ${edited.join(", ")}` : "";
      error.message = `state change failed${landed} — ${error.message}`;
      if (edited.length > 0) {
        error.applied = [...edited];
        // Landed edits make a refused state change a partial write; a lost one stays unknown.
        if (error.result === "rejected") Object.assign(error, { result: "partial", missing: ["state"] });
        error.recovery ??= recovery;
        if (!error.message.endsWith(recovery)) error.message += `${/[.!?]$/u.test(error.message) ? "" : "."} ${recovery}`;
      }
      throw error;
    }
    edited.push("state");
  }
  return { ok: true, repo: options.repo, issue: options.issue, edited };
}

// ── sub-issues ──────────────────────────────────────────────────────────

/** `subIssueId` is the database id of the child, not its number. */
type SubIssueTarget = { repo: string; issue: number; subIssueId: number };

// GitHub can answer a sub-issue write with an empty error body, which leaves the error without a message.
function nameStatus(outcome: { result: string; error?: Error }) {
  const { error } = outcome;
  if (error && !error.message && "status" in error) error.message = `HTTP ${error.status}`;
}

export async function addSubIssue({ repo, issue, subIssueId }: SubIssueTarget, { env = process.env, run = defaultRunChild, client, signal }: WriteRuntime = {}) {
  assertGithubWriteStubbedInTestMode(run, "sub-issue add", { env });
  const github = await open(repo, { env, client, signal });
  const outcome = await sendSubIssue(github.client, { ...github.target, number: issue, subIssueId });
  nameStatus(outcome);
  unwrapWrite(outcome, `gh api command failed for repos/${repo}/issues/${issue}/sub_issues`, readFirst(`the sub-issues of #${issue} of ${repo}`));
}

/** Moves a sub-issue after `afterId` or before `beforeId`. */
export async function reorderSubIssue({ repo, issue, ...move }: SubIssueTarget & ({ afterId: number } | { beforeId: number }), { env = process.env, run = defaultRunChild, client, signal }: WriteRuntime = {}) {
  assertGithubWriteStubbedInTestMode(run, "sub-issue reorder", { env });
  const github = await open(repo, { env, client, signal });
  const outcome = await sendSubIssueMove(github.client, { ...github.target, number: issue, ...move });
  nameStatus(outcome);
  unwrapWrite(outcome, `gh api command failed for repos/${repo}/issues/${issue}/sub_issues/priority`, readFirst(`the sub-issues of #${issue} of ${repo}`));
}

// ── comments ────────────────────────────────────────────────────────────

/** A label that exists, without `force`, throws with `writeReason: "already exists"`. */
export async function createLabel({ repo, name, color, description, force }: { repo: string; name: string; color: string; description?: string; force?: boolean }, { env = process.env, run = defaultRunChild, client, signal }: WriteRuntime = {}) {
  assertGithubWriteStubbedInTestMode(run, "label create", { env });
  const github = await open(repo, { env, client, signal });
  const outcome = await sendLabel(github.client, { ...github.target, name, color, description, force });
  unwrapWrite(outcome, "Label create failed", readFirst(`label ${name} of ${repo}`));
}

/** Creates a milestone, or edits the one with `number`. A title in use throws with `writeReason: "already exists"`. */
export async function saveMilestone({ repo, number, title, dueOn, description, state }: { repo: string; number?: number; title?: string; dueOn?: string; description?: string; state?: "open" | "closed" }, { env = process.env, run = defaultRunChild, client, signal }: WriteRuntime = {}) {
  assertGithubWriteStubbedInTestMode(run, "milestone write", { env });
  const github = await open(repo, { env, client, signal });
  const fields = { ...github.target, title, dueOn, description, state };
  const outcome = number === undefined
    ? await createMilestone(github.client, { ...fields, title: title as string })
    : await updateMilestone(github.client, { ...fields, number });
  return unwrapWrite(outcome, "Milestone write failed", readFirst(`the milestones of ${repo}`));
}

/** Post an issue comment. The caller has checked `body`: no body, reference or ownership guard runs here. */
export async function postIssueComment({ repo, issue, body }: { repo: string; issue: number | string; body: string }, { env = process.env, run = defaultRunChild, client, signal }: WriteRuntime = {}) {
  assertGithubWriteStubbedInTestMode(run, "issue comment", { env });
  const github = await open(repo, { env, client, signal });
  const outcome = await createIssueComment(github.client, { ...github.target, number: Number(issue), body });
  const { url, comment } = unwrapWrite(outcome, "gh issue comment failed", readFirst(`the comments of #${issue} of ${repo}`));
  return { ok: true, repo, issue, commentUrl: url, comment };
}

/**
 * Replace the body of an issue or PR comment. The caller has checked `body`: no
 * body, reference or loop-marker guard runs here.
 */
export async function updateIssueComment({ repo, commentId, body }: { repo: string; commentId: number | string; body: string }, { env = process.env, run = defaultRunChild, client, signal }: WriteRuntime = {}) {
  assertGithubWriteStubbedInTestMode(run, "issue comment edit", { env });
  const github = await open(repo, { env, client, signal });
  const outcome = await sendCommentEdit(github.client, { ...github.target, commentId, body });
  const { url } = unwrapWrite(outcome, "gh api PATCH issues/comments failed", readFirst(`comment ${commentId} of ${repo}`));
  return { ok: true, repo, commentId, commentUrl: url };
}
