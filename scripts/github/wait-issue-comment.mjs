#!/usr/bin/env node
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mjs";
import { parseIssueNumber, parsePositiveInteger, requireTokenValue } from "../_cli-primitives.mjs";
import { ghJson } from "@dev-loops/core/github/gh";
import { isTrustedRestComment } from "@dev-loops/core/github/comment-trust";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { DEFAULT_POLL_INTERVAL_MS } from "@dev-loops/core/loop/policy-constants";
import { WAIT_CAP_MS, capWait, pendingFields, resolveTimeoutMs, scriptCommand } from "../lib/timeout-flag.mjs";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken } from "../lib/jq-output.mjs";
import { loadCommentTrustConfigOrExit } from "./_comment-trust-config.mjs";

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
const parseError = buildParseError(USAGE);

export function parseWaitIssueCommentArgs(argv) {
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      repo: { type: "string" },
      issue: { type: "string" },
      timeout: { type: "string" },
      "last-read-id": { type: "string" },
      "own-ids": { type: "string" },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  const options = { help: false, repo: undefined, issue: undefined, timeoutMs: undefined, lastReadId: 0, ownIds: new Set(), jq: undefined, silent: false };
  const value = (token) => requireTokenValue(token, parseError).trim();
  for (const token of tokens) {
    if (token.kind === "positional") throw parseError(`Unknown argument: ${token.value}`);
    if (token.kind !== "option") continue;
    if (token.name === "help") return { ...options, help: true };
    if (token.name === "repo") options.repo = value(token);
    else if (token.name === "issue") options.issue = parseIssueNumber(value(token), parseError);
    else if (token.name === "last-read-id") options.lastReadId = parsePositiveInteger(value(token), "--last-read-id", parseError);
    else if (token.name === "own-ids") options.ownIds = new Set(value(token).split(",").map((id) => parsePositiveInteger(id.trim(), "--own-ids", parseError)));
    else if (token.name === "timeout") {
      try {
        options.timeoutMs = resolveTimeoutMs({ timeout: value(token) });
      } catch (error) {
        throw parseError(error.message);
      }
    } else if (!matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) {
      throw parseError(`Unknown argument: ${token.rawName}`);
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

export async function runCli(argv = process.argv.slice(2), { stdout = process.stdout, env = process.env, runChildImpl, delayImpl = delay, now = Date.now } = {}) {
  const options = parseWaitIssueCommentArgs(argv);
  if (options.help) {
    stdout.write(`${USAGE}\n`);
    return 0;
  }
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
  const pending = status === "timeout" && remainingMs > 0 ? pendingFields({ remainingMs, command: scriptCommand(import.meta.url), argv }) : {};
  const result = { ok: true, status, repo: options.repo, issue: options.issue, ...read, ...pending };
  return emitResult(result, { jq: options.jq, silent: options.silent, fields: options.fields, stdout });
}

if (isDirectCliRun(import.meta.url)) {
  loadCommentTrustConfigOrExit(undefined, () => parseWaitIssueCommentArgs(process.argv.slice(2)).help);
  runCli().then((code) => {
    process.exitCode = code;
  }).catch((error) => {
    process.stderr.write(`${formatCliError(error)}\n`);
    process.exitCode = 1;
  });
}
