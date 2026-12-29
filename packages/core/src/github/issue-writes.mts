import { readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { open } from "./issue-reads.mts";
import { runChild as defaultRunChild } from "./run-child.mts";
import { assertGithubWriteStubbedInTestMode } from "./test-mode-write-guard.mts";
import { createIssue as sendIssue, createIssueComment, editIssue as sendEdit, setIssueState, unwrapWrite, updateIssueComment as sendCommentEdit } from "./write-transport.mts";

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

const readFirst = (what: string) => `Read ${what} before a retry: the write may have landed.`;

// A body that is empty or only `null` is the signature of a failed read written
// back (an unextracted `--jq` result). Refuse it unless the caller opts in.
export function assertWritableBody(body, source, allowEmptyBody = false, remedy = " Pass --allow-empty-body to write it anyway.") {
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
 *
 * @param {object} input
 * @param {string} [input.body] - inline body value, returned as-is when no bodyFile
 * @param {string} [input.bodyFile] - path to read the body from ("-" = stdin, when allowStdin)
 * @param {boolean} [input.allowEmptyBody] - skip the empty/`null` refusal (`--allow-empty-body`); default false
 * @param {string} [input.emptyBodyRemedy] - recovery text appended to the `null` refusal; default names `--allow-empty-body`
 * @param {boolean} [input.allowStdin] - honor `bodyFile === "-"` as stdin (fd 0); default false
 * @returns {Promise<string | undefined>}
 */
export async function resolveBodyOrFile({ body, bodyFile, allowStdin = false, allowEmptyBody = false, emptyBodyRemedy } = {}) {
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

// Reject a --body-file path that does not RESOLVE (following symlinks) to a
// regular file. The CLI layer's literal-string rejections (`-`, `/dev/stdin`,
// `/dev/fd/N`, ...) only catch known stdin-device spellings; a symlink to one
// of those devices (or to /dev/null, a FIFO, etc.) dodges that regex.
// `statSync` follows symlinks, so this closes that gap regardless of path shape.
function assertRegularFilePath(path) {
  if (!statSync(path).isFile()) {
    throw new Error(`--body-file must be a regular file: ${path}`);
  }
}

async function resolveCreateBody(options) {
  if (options.bodyFile === undefined) return options.body;
  assertRegularFilePath(options.bodyFile);
  return await readFile(options.bodyFile, "utf8");
}

export async function createIssue(options: any, { env = process.env, run = defaultRunChild, client, signal }: WriteRuntime = {}) {
  assertGithubWriteStubbedInTestMode(run, "issue create", { env });
  const body = await resolveCreateBody(options);
  if (typeof body !== "string" || body.trim().length === 0) {
    const source = options.bodyFile !== undefined ? `--body-file ${options.bodyFile}` : "--body";
    throw new Error(`issue body resolved empty from ${source} — refusing to create a bodyless issue`);
  }
  assertWritableBody(body, options.bodyFile !== undefined ? `--body-file ${options.bodyFile}` : "--body", false, NO_OVERRIDE_BODY_REMEDY);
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

function resolveEditBody(options) {
  return resolveBodyOrFile({ body: options.body, bodyFile: options.bodyFile, allowStdin: true, allowEmptyBody: options.allowEmptyBody });
}

export async function editIssue(options: any, { env = process.env, run = defaultRunChild, client, signal }: WriteRuntime = {}) {
  assertGithubWriteStubbedInTestMode(run, "issue edit/close", { env });
  if (options.state !== undefined && options.state !== "closed" && options.state !== "open") {
    // Fail closed: editIssue is public, so an unexpected state must never
    // silently degrade into a reopen.
    throw new Error(`invalid state ${JSON.stringify(options.state)} — expected "open" or "closed"`);
  }
  const { title, milestone, addAssignees = [], removeAssignees = [], addLabels = [], removeLabels = [] } = options;
  const body = await resolveEditBody(options);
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

// ── comments ────────────────────────────────────────────────────────────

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
