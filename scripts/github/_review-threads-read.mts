// The read of all review threads of one PR, parsed and filtered by comment trust.
import { LIST_REVIEW_THREADS_QUERY, readReviewThreads, REVIEW_THREADS_QUERY } from "@dev-loops/core/github/pr-reads";
import { isTrustedGraphqlComment, UNTRUSTED_COMMENT_REMEDY } from "@dev-loops/core/github/comment-trust";
import { parseReviewThreads } from "../_core-helpers.mts";
import { runChild as defaultRunChild } from "../_cli-primitives.mts";

// Bounded excerpt so a listing over many threads stays scannable; full body
// text is available from capture-review-threads.mjs when actually needed.
// Exported so callers that must distinguish a genuinely-truncated listing
// excerpt from a short, complete body that merely happens to end with the
// same ellipsis glyph (close-gate-findings.mjs's full-body join guard) can
// probe on length, not just on the trailing glyph.
export const BODY_EXCERPT_MAX_CHARS = 200;

export type ReviewThread = {
  threadId: string;
  trusted: boolean;
  trustIncomplete?: true;
  commentId: number | null;
  bodyCommentId: number | null;
  author: string | null;
  pendingDraft?: true;
  body: string;
  isResolved: boolean;
  isOutdated: boolean;
  path: string | null;
  line: number | null;
};
export type SkippedThread = { threadId: string; authors: string[]; isResolved: boolean; remedy: string };
export type ThreadReadOptions = { env?: NodeJS.ProcessEnv; ghCommand?: string; runChild?: typeof defaultRunChild; bodyMax?: number };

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
function normalizeThreadNode(node: any, bodyMax: number): { skipped: SkippedThread } | (ReviewThread & { skipped?: undefined }) {
  const comments: any[] = Array.isArray(node?.comments?.nodes) ? node.comments.nodes : [];
  const trustedComment = comments.find((comment) => isTrustedGraphqlComment(comment, { allowCopilot: true })) ?? null;
  const truncated = node?.comments?.pageInfo?.hasNextPage === true;
  if (trustedComment === null && comments.length > 0 && !truncated) {
    const authors: string[] = [...new Set(comments.map((comment): string => (typeof comment?.author?.login === "string" && comment.author.login.length > 0 ? comment.author.login : "unknown")))];
    return { skipped: { threadId: typeof node?.id === "string" ? node.id : "", authors, isResolved: Boolean(node?.isResolved), remedy: UNTRUSTED_COMMENT_REMEDY } };
  }
  const trustIncomplete = trustedComment === null && comments.length > 0 && truncated;
  const rootComment = comments[0];
  const commentId = Number.isFinite(rootComment?.databaseId) ? rootComment.databaseId : null;
  // bodyCommentId is the comment whose text `body` carries: the full-body join keys on it, since
  // the root may be untrusted (empty body in the snapshot) while a trusted reply supplies the text.
  const bodyCommentId = Number.isFinite(trustedComment?.databaseId) ? trustedComment.databaseId : null;
  const authorLogin = rootComment?.author?.login;
  const author = typeof authorLogin === "string" && authorLogin.length > 0 ? authorLogin : null;
  return {
    threadId: typeof node?.id === "string" ? node.id : "",
    trusted: !trustIncomplete, // ADR 0238 marker: consumers refuse a thread file without it
    ...(trustIncomplete ? { trustIncomplete: true as const } : {}), // first page all untrusted, more pages exist: a blocker, never a fixer target
    commentId,
    bodyCommentId,
    author,
    // The viewer's own unsubmitted draft: its finding markers must not suppress findings (gate-review-comment-contract, human-style review).
    ...(rootComment?.pullRequestReview?.state === "PENDING" ? { pendingDraft: true as const } : {}),
    body: excerptBody(trustedComment?.body, bodyMax),
    isResolved: Boolean(node?.isResolved),
    isOutdated: Boolean(node?.isOutdated),
    path: typeof node?.path === "string" ? node.path : null,
    line: typeof node?.line === "number" ? node.line : null,
  };
}

/** Trusted threads only (ADR 0238). Use fetchAllReviewThreadsWithSkips to also read the skipped untrusted threads. */
export async function fetchAllReviewThreads(target: { repo: string; pr: number | string }, options?: ThreadReadOptions) {
  return (await fetchAllReviewThreadsWithSkips(target, options)).threads;
}

export async function fetchAllReviewThreadsWithSkips(
  { repo, pr }: { repo: string; pr: number | string },
  { env = process.env, ghCommand = "gh", runChild = defaultRunChild, bodyMax = BODY_EXCERPT_MAX_CHARS }: ThreadReadOptions = {},
) {
  const nodes = await readReviewThreads({ repo, pr } as Parameters<typeof readReviewThreads>[0], {
    query: LIST_REVIEW_THREADS_QUERY,
    // 10k threads at 25/page, the same thread ceiling as capture-review-threads.mjs.
    maxPages: 400,
    env,
    ghCommand,
    runChild,
  });
  const threads: ReviewThread[] = [];
  const skipped: SkippedThread[] = [];
  for (const node of nodes) {
    const normalized = normalizeThreadNode(node, bodyMax);
    if (normalized.skipped) skipped.push(normalized.skipped);
    else threads.push(normalized);
  }
  return { threads, skipped };
}

// Bounds the pagination walk (10k threads at 100/page). A payload cycling
// cursors or inventing fresh ones forever must fail closed, not loop or grow
// the accumulator without ceiling.
const MAX_REVIEW_THREAD_PAGES = 100;

// A session without the `gh` program reads with GH_TOKEN or GITHUB_TOKEN. A failed,
// cut or refused read is an error.
//
// Paginates past 100 threads (resolved threads consume the same page budget, so
// the working-set view must walk every page to honor "exactly the unresolved
// threads"). Returns the merged raw thread-node array, which the parsers accept
// directly.
export async function fetchGithubReviewThreadsPayload(
  // The parsed CLI options of a caller type both fields as optional; the core read refuses a missing one.
  target: { repo?: string; pr?: number | string },
  { env = process.env, ghCommand = "gh", runChild = defaultRunChild } = {},
) {
  return readReviewThreads(target as Parameters<typeof readReviewThreads>[0], {
    query: REVIEW_THREADS_QUERY,
    maxPages: MAX_REVIEW_THREAD_PAGES,
    env,
    ghCommand,
    runChild,
  });
}

export async function readParsedReviewThreads(
  target: { repo: string; pr: number },
  options: { env?: NodeJS.ProcessEnv; ghCommand?: string } = {},
) {
  return parseReviewThreads(await fetchGithubReviewThreadsPayload(target, options));
}
