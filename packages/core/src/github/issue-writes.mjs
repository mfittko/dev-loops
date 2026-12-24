import { readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { parseJsonText } from "./gh.mjs";
import { assertGhSuccess, runChild as defaultRunChild } from "./run-child.mjs";
import { assertGithubWriteStubbedInTestMode } from "./test-mode-write-guard.mjs";

/**
 * The `gh` writes for issues and issue comments, without dev-loops policy: each
 * caller applies its own guards before it calls a write. Part of the transport
 * group, so it imports only the transport and Node modules.
 */

const ISSUE_URL_NUMBER_PATTERN = /\/issues\/(\d+)(?:\D|$)/u;

/** The `null`-refusal recovery of a writer that has no `--allow-empty-body` flag. */
export const NO_OVERRIDE_BODY_REMEDY = " Fix the body source and retry.";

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
 * `bodyFile` is absent, `body` is returned unchanged (no emptiness check -
 * callers that must reject an empty inline `--body` do that themselves,
 * since not every caller enforces it).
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

// Build the `gh issue create` args. A --body-file path is forwarded straight
// to gh so large bodies avoid command-length limits.
function buildCreateArgs(options) {
  const args = ["issue", "create", "--repo", options.repo, "--title", options.title];
  if (options.body !== undefined) {
    args.push("--body", options.body);
  } else {
    args.push("--body-file", options.bodyFile);
  }
  if (options.milestone !== undefined) {
    args.push("--milestone", options.milestone);
  }
  for (const l of options.labels ?? []) {
    args.push("--label", l);
  }
  for (const u of options.assignees ?? []) {
    args.push("--assignee", u);
  }
  return args;
}

// Reject a --body-file path that does not RESOLVE (following symlinks) to a
// regular file. The CLI layer's literal-string rejections (`-`, `/dev/stdin`,
// `/dev/fd/N`, ...) only catch known stdin-device spellings; a symlink to one
// of those devices (or to /dev/null, a FIFO, etc.) dodges that regex yet still
// reads as empty/non-file when `gh` re-reads the same path with stdin ignored.
// `statSync` follows symlinks, so this closes that gap regardless of path shape.
function assertRegularFilePath(path) {
  if (!statSync(path).isFile()) {
    throw new Error(`--body-file must be a regular file: ${path}`);
  }
}

// Read (for validation only — the actual gh call still forwards the path, see
// buildCreateArgs) and reject a --body-file that isn't a regular file or whose
// content is empty/whitespace-only. This is the real guard behind the CLI's
// stdin-device rejection: `gh` is spawned with stdin ignored, so it re-reads
// the same path fresh — this validates what gh will actually see, not just the
// path's literal spelling.
async function resolveCreateBody(options) {
  if (options.bodyFile === undefined) return options.body;
  assertRegularFilePath(options.bodyFile);
  return await readFile(options.bodyFile, "utf8");
}

export async function createIssue(options, { env = process.env, ghCommand = "gh", run = defaultRunChild } = {}) {
  assertGithubWriteStubbedInTestMode(run, "issue create", { env });
  const body = await resolveCreateBody(options);
  if (typeof body !== "string" || body.trim().length === 0) {
    const source = options.bodyFile !== undefined ? `--body-file ${options.bodyFile}` : "--body";
    throw new Error(`issue body resolved empty from ${source} — refusing to create a bodyless issue`);
  }
  assertWritableBody(body, options.bodyFile !== undefined ? `--body-file ${options.bodyFile}` : "--body", false, NO_OVERRIDE_BODY_REMEDY);
  const args = buildCreateArgs(options);
  const result = await run(ghCommand, args, env);
  assertGhSuccess(result, "gh issue create");
  // gh prints the created issue URL to stdout.
  const url = (result.stdout ?? "").trim();
  const match = ISSUE_URL_NUMBER_PATTERN.exec(url);
  if (!match) {
    throw new Error(`gh issue create returned no parseable issue URL: ${url || "<empty>"}`);
  }
  return { ok: true, issueNumber: Number(match[1]), url };
}

// ── edit-issue ──────────────────────────────────────────────────────────

function resolveEditBody(options) {
  return resolveBodyOrFile({ body: options.body, bodyFile: options.bodyFile, allowStdin: true, allowEmptyBody: options.allowEmptyBody });
}

// Build the `gh issue edit` args and the parallel `edited` list (which fields
// were touched) so callers get a stable summary without re-reading the issue.
async function buildEditArgs(options) {
  const args = ["issue", "edit", String(options.issue), "--repo", options.repo];
  const edited = [];
  if (options.title !== undefined) {
    args.push("--title", options.title);
    edited.push("title");
  }
  const body = await resolveEditBody(options);
  if (body !== undefined) {
    if (options.bodyFile !== undefined && options.bodyFile !== "-") {
      args.push("--body-file", options.bodyFile);
    } else {
      args.push("--body", body);
    }
    edited.push("body");
  }
  for (const u of options.addAssignees ?? []) {
    args.push("--add-assignee", u);
  }
  if ((options.addAssignees ?? []).length > 0) edited.push("add-assignee");
  for (const u of options.removeAssignees ?? []) {
    args.push("--remove-assignee", u);
  }
  if ((options.removeAssignees ?? []).length > 0) edited.push("remove-assignee");
  for (const l of options.addLabels ?? []) {
    args.push("--add-label", l);
  }
  if ((options.addLabels ?? []).length > 0) edited.push("add-label");
  for (const l of options.removeLabels ?? []) {
    args.push("--remove-label", l);
  }
  if ((options.removeLabels ?? []).length > 0) edited.push("remove-label");
  if (options.milestone !== undefined) {
    args.push("--milestone", options.milestone);
    edited.push("milestone");
  }
  return { args, edited };
}

// gh's own --reason values are space-separated ("not planned"), but the
// CLI-facing flag value stays the underscore form (`not_planned`) since it's
// stable and shell-friendly without quoting; map it here at the gh-args
// boundary rather than changing the public flag value.
const REASON_ARG_BY_CLI_VALUE = { not_planned: "not planned" };

// Build the `gh issue close`/`gh issue reopen` args for a --state change. Kept
// as a separate `gh` call from `gh issue edit` — that command has no --state
// flag, so a state change is its own invocation, run after the edit call.
function buildStateChangeArgs(options) {
  if (options.state === "closed") {
    const args = ["issue", "close", String(options.issue), "--repo", options.repo];
    if (options.reason !== undefined) {
      args.push("--reason", REASON_ARG_BY_CLI_VALUE[options.reason] ?? options.reason);
    }
    return args;
  }
  if (options.state !== "open") {
    // Fail closed: editIssue is public, so an unexpected state must never
    // silently degrade into a reopen.
    throw new Error(`invalid state ${JSON.stringify(options.state)} — expected "open" or "closed"`);
  }
  return ["issue", "reopen", String(options.issue), "--repo", options.repo];
}

export async function editIssue(options, { env = process.env, ghCommand = "gh", run = defaultRunChild } = {}) {
  assertGithubWriteStubbedInTestMode(run, "issue edit/close", { env });
  const { args, edited } = await buildEditArgs(options);
  // Skip the edit call entirely when --state is the only change requested —
  // `gh issue edit` with no field flags errors ("no changed fields").
  if (edited.length > 0) {
    assertGhSuccess(await run(ghCommand, args, env), "gh issue edit");
  }
  if (options.state !== undefined) {
    const stateArgs = buildStateChangeArgs(options);
    const result = await run(ghCommand, stateArgs, env);
    try {
      assertGhSuccess(result, `gh issue ${options.state === "closed" ? "close" : "reopen"}`);
    } catch (error) {
      // Surface the edits that DID land before the state change failed, so a
      // caller (or a human reading the error) knows the field edits are not
      // rolled back — only the state change itself failed.
      const landed = edited.length > 0 ? ` after edits were applied: ${edited.join(", ")}` : "";
      throw new Error(`state change failed${landed} — ${error.message}`);
    }
    edited.push("state");
  }
  return { ok: true, repo: options.repo, issue: options.issue, edited };
}

// ── comments ────────────────────────────────────────────────────────────

/** Post an issue comment. The caller has checked `body`: no body, reference or ownership guard runs here. */
export async function postIssueComment({ repo, issue, body }, { env = process.env, ghCommand = "gh", run = defaultRunChild } = {}) {
  assertGithubWriteStubbedInTestMode(run, "issue comment", { env });
  const result = await run(
    ghCommand,
    ["issue", "comment", String(issue), "--repo", repo, "--body", body],
    env,
  );
  assertGhSuccess(result, "gh issue comment");
  const commentUrl = result.stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .pop() ?? null;
  if (commentUrl === null || !/^https?:\/\//u.test(commentUrl)) {
    throw new Error(`gh issue comment did not return a comment URL (got: ${result.stdout.trim() || "<empty>"})`);
  }
  return { ok: true, repo, issue, commentUrl };
}

/**
 * Replace the body of an issue or PR comment. The caller has checked `body`: no
 * body, reference or loop-marker guard runs here.
 */
export async function updateIssueComment({ repo, commentId, body }, { env = process.env, ghCommand = "gh", run = defaultRunChild } = {}) {
  assertGithubWriteStubbedInTestMode(run, "issue comment edit", { env });
  const result = await run(
    ghCommand,
    ["api", "-X", "PATCH", `repos/${repo}/issues/comments/${commentId}`, "-f", `body=${body}`],
    env,
  );
  if (result.code !== 0) {
    const detail = result.stderr.trim() || `exit code ${result.code}`;
    throw new Error(`gh api PATCH issues/comments failed: ${detail}`);
  }
  const payload = parseJsonText(result.stdout);
  const commentUrl = typeof payload?.html_url === "string" && payload.html_url.trim().length > 0
    ? payload.html_url.trim()
    : null;
  if (commentUrl === null) {
    throw new Error(`gh api PATCH did not return a comment html_url (got: ${result.stdout.trim() || "<empty>"})`);
  }
  return { ok: true, repo, commentId, commentUrl };
}
