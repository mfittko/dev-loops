#!/usr/bin/env node
import { parseArgs } from "node:util";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parsePrNumber, requireTokenValue } from "../_cli-primitives.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { authorMatchesFilter } from "./_review-thread-mutations.mts";
import { fetchAllReviewThreadsWithSkips } from "./_review-threads-read.mts";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken } from "../lib/jq-output.mts";
import { loadCommentTrustConfigOrExit } from "./_comment-trust-config.mts";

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

const parseError = buildParseError(USAGE);

export function parseListReviewThreadsCliArgs(argv) {
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      repo: { type: "string" },
      pr: { type: "string" },
      "unresolved-only": { type: "boolean" },
      author: { type: "string" },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  const options = {
    help: false,
    repo: undefined,
    pr: undefined,
    unresolvedOnly: false,
    author: undefined,
  };
  for (const token of tokens) {
    if (token.kind === "positional") {
      throw parseError(`Unknown argument: ${token.value}`);
    }
    if (token.kind !== "option") {
      continue;
    }
    if (token.name === "help") {
      options.help = true;
      return options;
    }
    if (token.name === "repo") {
      options.repo = requireTokenValue(token, parseError).trim();
      continue;
    }
    if (token.name === "pr") {
      options.pr = parsePrNumber(requireTokenValue(token, parseError), parseError);
      continue;
    }
    if (token.name === "unresolved-only") {
      options.unresolvedOnly = true;
      continue;
    }
    if (token.name === "author") {
      options.author = requireTokenValue(token, parseError).trim();
      continue;
    }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    throw parseError(`Unknown argument: ${token.rawName}`);
  }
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

export function filterThreads(threads, { unresolvedOnly = false, author = undefined } = {}) {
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

export async function runCli(
  argv = process.argv.slice(2),
  {
    stdout = process.stdout,
    stderr = process.stderr,
    env = process.env,
    ghCommand = "gh",
  } = {},
) {
  const options = parseListReviewThreadsCliArgs(argv);
  if (options.help) {
    stdout.write(`${USAGE}\n`);
    return 0;
  }
  const { threads: allThreads, skipped } = await fetchAllReviewThreadsWithSkips({ repo: options.repo, pr: options.pr }, { env, ghCommand });
  const threads = filterThreads(allThreads, { unresolvedOnly: options.unresolvedOnly, author: options.author });
  const skippedUntrusted = options.unresolvedOnly ? skipped.filter((thread) => !thread.isResolved) : skipped;
  const result = { ok: true, repo: options.repo, pr: options.pr, threads, ...(skippedUntrusted.length > 0 ? { skippedUntrusted } : {}) };
  return emitResult(result, { jq: options.jq, silent: options.silent, fields: options.fields, stdout, stderr });
}

if (isDirectCliRun(import.meta.url)) {
  loadCommentTrustConfigOrExit(undefined, () => parseListReviewThreadsCliArgs(process.argv.slice(2)).help);
  runCli().then((code) => {
    if (typeof code === "number") {
      process.exitCode = code;
    }
  }).catch((error) => {
    process.stderr.write(`${formatCliError(error)}\n`);
    process.exitCode = 1;
  });
}
