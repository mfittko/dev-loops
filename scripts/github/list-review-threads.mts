#!/usr/bin/env node
import { buildParseError, isDirectCliRun } from "../_core-helpers.mts";
import { parseCliTokens, parsePrNumber } from "@dev-loops/core/cli/primitives";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { authorMatchesFilter } from "./_review-thread-mutations.mts";
import { fetchAllReviewThreadsWithSkips } from "./_review-threads-read.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import { loadCommentTrustConfig, TRUST_REFUSAL } from "./_comment-trust-config.mts";

const USAGE = `Usage: list-review-threads.mjs --repo <owner/name> --pr <number> [--unresolved-only] [--author <login>]
List review threads on a pull request with the thread id + first-comment
databaseId reply-resolve-review-thread.mjs needs, so a fixer pass can go
list -> reply-resolve without hand-written GraphQL.
Required:
  --repo <owner/name>   Repository slug (e.g. owner/repo)
  --pr <number>         Pull request number
Optional:
  --unresolved-only     Only include threads where isResolved is false
  --author <login>      Only include threads whose root (first) comment author matches
                        (case-insensitive; "copilot" matches any Copilot review
                        login variant; "all" matches every author)
Output (stdout, JSON):
  { "ok": true, "repo": "owner/name", "pr": N, "threads": [
    { "threadId": "...", "trusted": true, "commentId": N|null, "author": "..."|null,
      "bodyCommentId": N|null, "body": "...", "isResolved": bool, "isOutdated": bool,
      "path": "..."|null, "line": N|null,
      "pendingDraft": true (only on a thread of the viewer's own PENDING draft) }, ...
  ], "skippedUntrusted": [ { "threadId": "...", "authors": [...], "isResolved": bool, "remedy": "..." } ] }
  commentId and author belong to the root (first) comment, the reply target; body is the
  first trusted comment's text; bodyCommentId is the id of that trusted comment. "trusted": true is the ingestion marker consumers require.
  Comments from authors who are not an OWNER, MEMBER or COLLABORATOR (the Copilot
  reviewer and comments the reading identity authored itself excepted) are never listed
  (ADR 0238); a thread with only such comments appears in skippedUntrusted (omitted
  when empty), with author logins and no text. A thread with more than 100 comments
  and no trusted comment on the first page stays listed with an empty body. A reply past
  the first 100 comments is never read, so the remedy for such a thread is to resolve it
  or to restate the finding in a new thread.
Error output (stderr, JSON):
  Argument/usage errors:
    { "ok": false, "error": "...", "usage": "..." }
  gh/runtime failures:
    { "ok": false, "error": "..." }
${JQ_OUTPUT_USAGE}
Exit codes:
  0  Success
  1  Argument error or gh failure
  2  Invalid --jq filter
  3  Comment trust config refused (stderr JSON with a state field)`.trim();

const parseError = (message: string) => buildParseError(USAGE)(message);

interface ListOptions extends OutputOptions {
  help: boolean;
  repo: string;
  pr: number;
  unresolvedOnly: boolean;
  author?: string;
}

export function parseListReviewThreadsCliArgs(argv: string[]) {
  const { values } = parseCliTokens(argv, {
    ...COMMAND_OPTIONS,
    repo: { type: "string" },
    pr: { type: "string" },
    "unresolved-only": { type: "boolean", inline: "ignore" },
    author: { type: "string" },
  }, parseError, { help: true });
  const options: ListOptions = {
    help: values.get("help") === true,
    repo: values.get("repo")?.trim(),
    pr: values.get("pr"),
    unresolvedOnly: values.has("unresolved-only"),
    author: values.get("author")?.trim(),
    jq: values.get("jq"),
    silent: values.get("silent") === true,
    fields: values.get("fields"),
  };
  if (options.help) return options;
  if (values.has("pr")) options.pr = parsePrNumber(values.get("pr"), parseError);
  if (options.repo === undefined || options.pr === undefined) {
    throw parseError("Listing review threads requires both --repo <owner/name> and --pr <number>");
  }
  try {
    parseRepoSlug(options.repo);
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  return options;
}

export function filterThreads<T extends { isResolved: boolean; author: string | null }>(threads: T[], { unresolvedOnly = false, author }: { unresolvedOnly?: boolean; author?: string } = {}) {
  // "all" is a match-everything sentinel: bypass the author filter entirely so
  // threads with a missing/ghost first-comment author (author null) still list.
  // authorMatchesFilter deliberately rejects empty logins for its reply-resolve
  // callers, so routing "all" through it would drop those threads.
  const authorFilter = typeof author === "string" && author.trim().toLowerCase() === "all"
    ? undefined
    : author;
  return threads.filter((thread) => {
    if (unresolvedOnly && thread.isResolved) {
      return false;
    }
    if (authorFilter !== undefined && !authorMatchesFilter(thread.author, authorFilter)) {
      return false;
    }
    return true;
  });
}

async function operate(options: ListOptions, { env, ghCommand }: CommandContext) {
  const { threads: allThreads, skipped } = await fetchAllReviewThreadsWithSkips({ repo: options.repo, pr: options.pr }, { env, ghCommand });
  const threads = filterThreads(allThreads, { unresolvedOnly: options.unresolvedOnly, author: options.author });
  const skippedUntrusted = options.unresolvedOnly ? skipped.filter((thread) => !thread.isResolved) : skipped;
  return { ok: true, repo: options.repo, pr: options.pr, threads, ...(skippedUntrusted.length > 0 ? { skippedUntrusted } : {}) };
}

const SHELL: CommandShell<ListOptions, Awaited<ReturnType<typeof operate>>> = {
  ...TRUST_REFUSAL,
  usage: `${USAGE}\n`,
  parse: parseListReviewThreadsCliArgs,
  operate,
  loadTrust: (_options, { cwd }) => loadCommentTrustConfig({ repoRoot: cwd }),
  strictPaths: false,
};

export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
