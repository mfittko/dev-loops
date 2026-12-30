#!/usr/bin/env node
import { formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { runChild as defaultRunChild } from "../_cli-primitives.mts";
import { parseCliTokens, parsePrNumber } from "@dev-loops/core/cli/primitives";
import { LIST_REVIEW_THREADS_QUERY, readReviewThreads } from "@dev-loops/core/github/pr-reads";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { isTrustedGraphqlComment, UNTRUSTED_COMMENT_REMEDY } from "@dev-loops/core/github/comment-trust";
import { authorMatchesFilter } from "./_review-thread-mutations.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import { loadCommentTrustConfigOrExit } from "./_comment-trust-config.mts";

export { LIST_REVIEW_THREADS_QUERY };

// Bounded excerpt so a listing over many threads stays scannable; full body
// text is available from capture-review-threads.mjs when actually needed.
// Exported so callers that must distinguish a genuinely-truncated listing
// excerpt from a short, complete body that merely happens to end with the
// same ellipsis glyph (close-gate-findings.mjs's full-body join guard) can
// probe on length, not just on the trailing glyph.
export const BODY_EXCERPT_MAX_CHARS = 200;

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

const parseError = (message: string) => Object.assign(new Error(message), { usage: USAGE });

interface ListOptions extends OutputOptions {
  help: boolean;
  repo: string;
  pr: number;
  unresolvedOnly: boolean;
  author?: string;
}

interface ThreadComment {
  databaseId?: number;
  body?: string | null;
  author?: { login?: string } | null;
  pullRequestReview?: { state?: string } | null;
}

interface ThreadNode {
  id?: string;
  isResolved?: boolean;
  isOutdated?: boolean;
  path?: string | null;
  line?: number | null;
  comments?: { nodes?: ThreadComment[]; pageInfo?: { hasNextPage?: boolean } };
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

function excerptBody(rawBody: unknown, max = BODY_EXCERPT_MAX_CHARS) {
  const text = typeof rawBody === "string" ? rawBody.trim() : "";
  if (text.length <= max) {
    return text;
  }
  return `${text.slice(0, max)}…`;
}

// ADR 0238: trust is decided here, at ingestion. The listing shows the text of the first
// TRUSTED comment of a thread; a thread with comments and none trusted is returned as
// `skipped` (author logins only, no text). commentId and author come from the root
// comment (ids and logins are not prompt text), so a reply targets a top-level comment.
// A thread whose comments connection has a next page is not provably all-untrusted:
// it stays listed (a blocker) with no text.
function normalizeThreadNode(node: ThreadNode, bodyMax: number) {
  const comments = Array.isArray(node?.comments?.nodes) ? node.comments.nodes : [];
  const trustedComment = comments.find((comment) => isTrustedGraphqlComment(comment, { allowCopilot: true })) ?? null;
  const truncated = node?.comments?.pageInfo?.hasNextPage === true;
  if (trustedComment === null && comments.length > 0 && !truncated) {
    const authors = [...new Set(comments.map((comment) => (typeof comment?.author?.login === "string" && comment.author.login.length > 0 ? comment.author.login : "unknown")))];
    return { skipped: { threadId: typeof node?.id === "string" ? node.id : "", authors, isResolved: Boolean(node?.isResolved), remedy: UNTRUSTED_COMMENT_REMEDY } };
  }
  const trustIncomplete = trustedComment === null && comments.length > 0 && truncated;
  const rootComment = comments[0];
  const commentId = Number.isFinite(rootComment?.databaseId) ? rootComment?.databaseId ?? null : null;
  // bodyCommentId is the comment whose text `body` carries: the full-body join keys on it, since
  // the root may be untrusted (empty body in the snapshot) while a trusted reply supplies the text.
  const bodyCommentId = Number.isFinite(trustedComment?.databaseId) ? trustedComment?.databaseId ?? null : null;
  const authorLogin = rootComment?.author?.login;
  const author = typeof authorLogin === "string" && authorLogin.length > 0 ? authorLogin : null;
  return {
    threadId: typeof node?.id === "string" ? node.id : "",
    trusted: !trustIncomplete, // ADR 0238 marker: consumers refuse a thread file without it
    ...(trustIncomplete ? { trustIncomplete: true } : {}), // first page all untrusted, more pages exist: a blocker, never a fixer target
    commentId,
    bodyCommentId,
    author,
    // The viewer's own unsubmitted draft: its finding markers must not suppress findings (gate-review-comment-contract, human-style review).
    ...(rootComment?.pullRequestReview?.state === "PENDING" ? { pendingDraft: true } : {}),
    body: excerptBody(trustedComment?.body, bodyMax),
    isResolved: Boolean(node?.isResolved),
    isOutdated: Boolean(node?.isOutdated),
    path: typeof node?.path === "string" ? node.path : null,
    line: typeof node?.line === "number" ? node.line : null,
  };
}

interface ReadTarget {
  repo: string;
  pr: number;
}

interface ReadOptions {
  env?: NodeJS.ProcessEnv;
  ghCommand?: string;
  runChild?: typeof defaultRunChild;
  bodyMax?: number;
}

/** Trusted threads only (ADR 0238). Use fetchAllReviewThreadsWithSkips to also read the skipped untrusted threads. */
export async function fetchAllReviewThreads(target: ReadTarget, options?: ReadOptions) {
  return (await fetchAllReviewThreadsWithSkips(target, options)).threads;
}

export async function fetchAllReviewThreadsWithSkips(
  { repo, pr }: ReadTarget,
  { env = process.env, ghCommand = "gh", runChild = defaultRunChild, bodyMax = BODY_EXCERPT_MAX_CHARS }: ReadOptions = {},
) {
  const nodes = await readReviewThreads({ repo, pr }, {
    query: LIST_REVIEW_THREADS_QUERY,
    // 10k threads at 25/page, the same thread ceiling as capture-review-threads.mjs.
    maxPages: 400,
    env,
    ghCommand,
    runChild,
  });
  const threads = [];
  const skipped = [];
  for (const node of nodes) {
    const normalized = normalizeThreadNode(node, bodyMax);
    if (normalized.skipped) skipped.push(normalized.skipped);
    else threads.push(normalized);
  }
  return { threads, skipped };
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
  usage: `${USAGE}\n`,
  parse: parseListReviewThreadsCliArgs,
  operate,
  loadTrust: (_options, { cwd }) => loadCommentTrustConfigOrExit({ repoRoot: cwd }),
  formatError: formatCliError,
  strictPaths: false,
};

export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
