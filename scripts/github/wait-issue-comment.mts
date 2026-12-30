#!/usr/bin/env node
import { setTimeout as delay } from "node:timers/promises";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parseCliTokens, parseIssueNumber, parsePositiveInteger } from "@dev-loops/core/cli/primitives";
import { listIssueComments } from "@dev-loops/core/github/pr-reads";
import { isTrustedRestComment } from "@dev-loops/core/github/comment-trust";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { DEFAULT_POLL_INTERVAL_MS } from "@dev-loops/core/loop/policy-constants";
import { WAIT_CAP_MS, capWait, pendingFields, resolveTimeoutMs, scriptCommand } from "../lib/timeout-flag.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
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
const parseError = (message: string) => buildParseError(USAGE)(message);

interface WaitOptions extends OutputOptions {
  help: boolean;
  argv: string[];
  repo: string;
  issue: number;
  timeoutMs: number;
  lastReadId: number;
  ownIds: Set<number>;
}

const READ_TIMEOUT_MS = 60_000;

interface Seams {
  client?: NonNullable<Parameters<typeof listIssueComments>[1]>["client"];
  deadline?: (ms: number) => AbortSignal;
  delayImpl?: (ms: number) => Promise<unknown>;
  now?: () => number;
  loadTrustConfig?: () => unknown;
}

interface RestComment {
  id: number;
  body?: string | null;
  user?: { login?: string } | null;
}

export function parseWaitIssueCommentArgs(argv: string[]) {
  const { values } = parseCliTokens(argv, {
    ...COMMAND_OPTIONS,
    repo: { type: "string" },
    issue: { type: "string" },
    timeout: { type: "string" },
    "last-read-id": { type: "string" },
    "own-ids": { type: "string" },
  }, parseError, { help: true });
  const value = (name: string) => values.get(name)?.trim();
  const options: WaitOptions = { help: values.get("help") === true, argv, repo: value("repo"), issue: value("issue"), timeoutMs: values.get("timeout"), lastReadId: 0, ownIds: new Set(), jq: values.get("jq"), silent: values.get("silent") === true, fields: values.get("fields") };
  if (options.help) return options;
  if (values.has("issue")) options.issue = parseIssueNumber(value("issue"), parseError);
  if (values.has("last-read-id")) options.lastReadId = parsePositiveInteger(value("last-read-id"), "--last-read-id", parseError);
  if (values.has("own-ids")) options.ownIds = new Set(value("own-ids").split(",").map((id: string) => parsePositiveInteger(id.trim(), "--own-ids", parseError)));
  if (values.has("timeout")) {
    try {
      // A given --timeout always resolves to a number.
      options.timeoutMs = resolveTimeoutMs({ timeout: value("timeout") }) ?? 0;
    } catch (error) {
      throw parseError(error instanceof Error ? error.message : String(error));
    }
  }
  if (options.repo === undefined || options.issue === undefined || options.timeoutMs === undefined) {
    throw parseError("--repo, --issue and --timeout are required");
  }
  try {
    parseRepoSlug(options.repo);
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  return options;
}

/**
 * Every page of the issue's comments. The answer comes at `boundMs` at the latest; a passed deadline throws
 * `GH_TIMEOUT`. A pending retry delay is not cancelled and can keep the process open for some seconds.
 */
async function readComments({ repo, issue }: WaitOptions, env: NodeJS.ProcessEnv, boundMs: number, { client, deadline = AbortSignal.timeout }: Seams): Promise<RestComment[]> {
  const timedOut = () => Object.assign(new Error(`gh command failed: timed out after ${boundMs}ms`), { code: "GH_TIMEOUT" });
  if (boundMs <= 0) throw timedOut();
  const signal = deadline(boundMs);
  try {
    return await listIssueComments({ repo, pr: issue }, { env, client, signal });
  } catch (error) {
    throw signal.aborted ? timedOut() : error;
  }
}

async function readNewComments(options: WaitOptions, env: NodeJS.ProcessEnv, boundMs: number, seams: Seams) {
  const { lastReadId, ownIds } = options;
  const newer = (await readComments(options, env, boundMs, seams))
    .filter((comment: RestComment) => comment.id > lastReadId && !ownIds.has(comment.id))
    .sort((a: RestComment, b: RestComment) => a.id - b.id);
  return {
    comments: newer.filter((comment) => isTrustedRestComment(comment)).map((comment) => ({ id: comment.id, author: comment.user?.login, body: comment.body ?? "" })),
    skippedLogins: [...new Set(newer.filter((comment) => !isTrustedRestComment(comment)).map((comment) => comment.user?.login ?? "(unknown)"))],
  };
}

async function operate(options: WaitOptions, { env, client, deadline: deadlineSignal, delayImpl = delay, now = Date.now }: CommandContext & Seams) {
  const seams = { client, deadline: deadlineSignal };
  const { timeoutMs, remainingMs: cappedMs } = capWait(options.timeoutMs);
  const start = now();
  const deadline = start + timeoutMs;
  // A later read answers before the harness's 180 s foreground limit (GATE-EXEC-BOUNDED-WAIT-CAP);
  // a pending retry delay can keep the process open for some seconds after the answer.
  const readTimeLeft = () => start + WAIT_CAP_MS + 5_000 - now();
  let read = await readNewComments(options, env, READ_TIMEOUT_MS, seams);
  while (read.comments.length === 0 && now() < deadline) {
    await delayImpl(Math.min(deadline - now(), DEFAULT_POLL_INTERVAL_MS));
    try {
      read = await readNewComments(options, env, Math.min(READ_TIMEOUT_MS, readTimeLeft()), seams);
    } catch (error) {
      // With the budget used up no reissue reads again, so "timeout" would be unchecked.
      if (!(error instanceof Error && "code" in error && error.code === "GH_TIMEOUT") || now() - start >= options.timeoutMs) throw error;
    }
  }
  const status = read.comments.length > 0 ? "changed" : "timeout";
  const remainingMs = cappedMs > 0 ? options.timeoutMs - (now() - start) : 0;
  const pending = status === "timeout" && remainingMs > 0 ? pendingFields({ remainingMs, command: scriptCommand(import.meta.url), argv: options.argv }) : {};
  return { ok: true, status, repo: options.repo, issue: options.issue, ...read, ...pending };
}

const SHELL: CommandShell<WaitOptions, Awaited<ReturnType<typeof operate>>, Seams> = {
  usage: `${USAGE}\n`,
  parse: parseWaitIssueCommentArgs,
  operate,
  loadTrust: (_options, { cwd, loadTrustConfig = () => loadCommentTrustConfigOrExit({ repoRoot: cwd }) }) => loadTrustConfig(),
  formatError: formatCliError,
  strictPaths: false,
};

export async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
