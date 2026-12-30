#!/usr/bin/env node
import { setTimeout as delay } from "node:timers/promises";
import { formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parseCliTokens, parseIssueNumber, parsePositiveInteger } from "@dev-loops/core/cli/primitives";
import { ghJson } from "@dev-loops/core/github/gh";
import { isTrustedRestComment } from "@dev-loops/core/github/comment-trust";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { DEFAULT_POLL_INTERVAL_MS } from "@dev-loops/core/loop/policy-constants";
import { WAIT_CAP_MS, capWait, pendingFields, resolveTimeoutMs, scriptCommand } from "../lib/timeout-flag.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli } from "../lib/jq-output.mts";
import { loadCommentTrustConfigOrExit } from "./_comment-trust-config.mts";

const USAGE = `Usage: wait-issue-comment.mjs --repo <owner/name> --issue <number> --timeout <seconds> [--last-read-id <id>] [--own-ids <id,id>]
Wait for a new comment on a GitHub issue. A comment id is the number after "#issuecomment-" in its URL.
Required:
  --repo <owner/name>           Repository slug
  --issue <number>              Issue number
  --timeout <seconds>           Wait budget; 0 = one immediate read
Options:
  --last-read-id <id>           Return only comments with a larger id. Without it: the whole thread.
  --own-ids <id,id>             Comma-separated ids of the caller's own comments; never returned.
${JQ_OUTPUT_USAGE}
One call waits at most ${WAIT_CAP_MS / 1000} seconds (GATE-EXEC-BOUNDED-WAIT-CAP); a longer --timeout returns
"timeout" with outcome "pending" and a "reissue" command; run it.
Output (stdout, JSON):
  { "ok": true, "status": "changed"|"timeout", "repo": "...", "issue": N,
    "comments": [{ "id": N, "author": "...", "body": "..." }], "skippedLogins": ["..."] }
  comments are oldest first and from trusted authors only (GATE-REVIEW-COMMENT-TRUST);
  skippedLogins names the untrusted authors of newer comments.
Exit codes:
  0  Success
  1  Argument error or gh failure
  3  Comment trust config refused (stderr JSON with a state field)`;
const parseError = (message) => Object.assign(new Error(message), { usage: USAGE });

export function parseWaitIssueCommentArgs(argv) {
  const { values } = parseCliTokens(argv, {
    ...COMMAND_OPTIONS,
    repo: { type: "string" },
    issue: { type: "string" },
    timeout: { type: "string" },
    "last-read-id": { type: "string" },
    "own-ids": { type: "string" },
  }, parseError, { help: true });
  const value = (name) => values.get(name)?.trim();
  const options = { help: values.get("help") === true, argv, repo: value("repo"), issue: undefined, timeoutMs: undefined, lastReadId: 0, ownIds: new Set(), jq: values.get("jq"), silent: values.get("silent") === true, fields: values.get("fields") };
  if (options.help) return options;
  if (values.has("issue")) options.issue = parseIssueNumber(value("issue"), parseError);
  if (values.has("last-read-id")) options.lastReadId = parsePositiveInteger(value("last-read-id"), "--last-read-id", parseError);
  if (values.has("own-ids")) options.ownIds = new Set(value("own-ids").split(",").map((id) => parsePositiveInteger(id.trim(), "--own-ids", parseError)));
  if (values.has("timeout")) {
    try {
      options.timeoutMs = resolveTimeoutMs({ timeout: value("timeout") });
    } catch (error) {
      throw parseError(error.message);
    }
  }
  if (options.repo === undefined || options.issue === undefined || options.timeoutMs === undefined) {
    throw parseError("--repo, --issue and --timeout are required");
  }
  try {
    parseRepoSlug(options.repo);
  } catch (error) {
    throw parseError(error.message);
  }
  return options;
}

async function readNewComments({ repo, issue, lastReadId, ownIds }, { env, runChildImpl, remainingMs }) {
  const pages = await ghJson(["api", "--paginate", "--slurp", `repos/${repo}/issues/${issue}/comments?per_page=100`], { env, runChild: runChildImpl, timeoutMs: 60_000, remainingMs });
  const newer = pages.flat()
    .filter((comment) => comment.id > lastReadId && !ownIds.has(comment.id))
    .sort((a, b) => a.id - b.id);
  return {
    comments: newer.filter((comment) => isTrustedRestComment(comment)).map((comment) => ({ id: comment.id, author: comment.user.login, body: comment.body ?? "" })),
    skippedLogins: [...new Set(newer.filter((comment) => !isTrustedRestComment(comment)).map((comment) => comment.user?.login ?? "(unknown)"))],
  };
}

async function operate(options, { env, runChildImpl, delayImpl = delay, now = Date.now }) {
  const { timeoutMs, remainingMs: cappedMs } = capWait(options.timeoutMs);
  const start = now();
  const deadline = start + timeoutMs;
  // A later read ends before the harness's 180 s foreground limit (GATE-EXEC-BOUNDED-WAIT-CAP).
  const readTimeLeft = () => start + WAIT_CAP_MS + 5_000 - now();
  let read = await readNewComments(options, { env, runChildImpl });
  while (read.comments.length === 0 && now() < deadline) {
    await delayImpl(Math.min(deadline - now(), DEFAULT_POLL_INTERVAL_MS));
    try {
      read = await readNewComments(options, { env, runChildImpl, remainingMs: readTimeLeft });
    } catch (error) {
      // With the budget used up no reissue reads again, so "timeout" would be unchecked.
      if (error?.code !== "GH_TIMEOUT" || now() - start >= options.timeoutMs) throw error;
    }
  }
  const status = read.comments.length > 0 ? "changed" : "timeout";
  const remainingMs = cappedMs > 0 ? options.timeoutMs - (now() - start) : 0;
  const pending = status === "timeout" && remainingMs > 0 ? pendingFields({ remainingMs, command: scriptCommand(import.meta.url), argv: options.argv }) : {};
  return { ok: true, status, repo: options.repo, issue: options.issue, ...read, ...pending };
}

const SHELL = {
  usage: `${USAGE}\n`,
  parse: parseWaitIssueCommentArgs,
  operate,
  loadTrust: (_options, { loadTrustConfig = () => loadCommentTrustConfigOrExit(undefined) }) => loadTrustConfig(),
  formatError: formatCliError,
  strictPaths: false,
};

export async function runCli(argv, io) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
