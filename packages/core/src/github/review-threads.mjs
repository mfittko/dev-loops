import { readFile } from "node:fs/promises";

import { parseCliTokens } from "../cli/primitives.mjs";
import { isTrustedGraphqlComment, UNTRUSTED_COMMENT_REMEDY } from "./comment-trust.mjs";

function normalizeId(value, fallback) {
  if (typeof value === "string" && value.trim().length > 0) {
    return value.trim();
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }

  return fallback;
}

function normalizeBody(value) {
  if (typeof value !== "string") {
    return "";
  }

  return value.trim();
}

function normalizeAuthor(author) {
  if (!author || typeof author !== "object") {
    return {
      login: "",
      type: "System",
      isBot: false,
    };
  }

  const login = typeof author.login === "string" ? author.login.trim() : "";
  const type = typeof author.__typename === "string"
    ? author.__typename.trim()
    : typeof author.type === "string"
      ? author.type.trim()
      : "User";

  return {
    login,
    type,
    isBot: Boolean(author.isBot) || type === "Bot" || login.endsWith("[bot]"),
  };
}

function extractRawComments(thread) {
  if (Array.isArray(thread?.comments)) {
    return thread.comments;
  }

  if (Array.isArray(thread?.comments?.nodes)) {
    return thread.comments.nodes;
  }

  return [];
}

function extractRawThreads(payload) {
  if (Array.isArray(payload)) {
    return payload;
  }

  const candidates = [
    payload?.threads,
    payload?.reviewThreads,
    payload?.reviewThreads?.nodes,
    payload?.data?.repository?.pullRequest?.reviewThreads?.nodes,
    payload?.data?.node?.reviewThreads?.nodes,
  ];

  for (const candidate of candidates) {
    if (Array.isArray(candidate)) {
      return candidate;
    }
  }

  throw new Error("Could not find review threads in payload");
}

function compareIds(left, right) {
  return left.localeCompare(right, undefined, { numeric: true });
}

function normalizeComment(comment, threadId, index, { isResolved = false } = {}) {
  const author = normalizeAuthor(comment?.author);
  const body = normalizeBody(comment?.body ?? comment?.bodyText ?? comment?.bodyHTML ?? "");
  const databaseId = comment?.databaseId === null || comment?.databaseId === undefined
    ? null
    : normalizeId(comment.databaseId, null);

  // ADR 0238: trust is decided once, here. An untrusted comment keeps its author
  // and id but its text never leaves this function.
  const trusted = isTrustedGraphqlComment(comment, { allowCopilot: true });
  return {
    id: normalizeId(comment?.id ?? comment?.databaseId, `${threadId}:comment-${index + 1}`),
    databaseId,
    threadId,
    author,
    trusted,
    body: trusted ? body : "",
    isActionable: trusted && !isResolved && body.length > 0 && author.login.length > 0 && author.type !== "System" && !author.isBot,
  };
}

export function parseReviewThreads(payload) {
  const rawThreads = extractRawThreads(payload);
  const comments = [];
  const threads = rawThreads.map((thread, threadIndex) => {
    const threadId = normalizeId(thread?.id ?? thread?.databaseId, `thread-${threadIndex + 1}`);
    const isResolved = Boolean(thread?.isResolved);
    // The review that opened the thread: the root (first) comment's
    // pullRequestReview id. null when the payload does not carry it, so a
    // consumer that needs attribution treats the thread as unattributed.
    const rootReviewId = extractRawComments(thread)[0]?.pullRequestReview?.id;
    const reviewId = typeof rootReviewId === "string" && rootReviewId.length > 0 ? rootReviewId : null;
    // The authenticated user opened the thread when the root comment is theirs (set by GitHub, never by the commenter).
    const viewerOpened = extractRawComments(thread)[0]?.viewerDidAuthor === true;
    // A thread of an unsubmitted (PENDING) review is a private draft, not a posted finding.
    const pendingDraft = extractRawComments(thread)[0]?.pullRequestReview?.state === "PENDING";
    // The comments sort by id below, which does not follow creation order, so the root comment id is read from the unsorted first comment.
    const rawRoot = extractRawComments(thread)[0];
    const rootCommentId = rawRoot ? normalizeId(rawRoot.id ?? rawRoot.databaseId, `${threadId}:comment-1`) : null;
    const normalizedComments = extractRawComments(thread)
      .map((comment, commentIndex) => normalizeComment(comment, threadId, commentIndex, { isResolved }))
      .sort((left, right) => compareIds(left.id, right.id));

    comments.push(...normalizedComments);
    const commentIds = normalizedComments.map((comment) => comment.id);
    const commentDatabaseIds = normalizedComments
      .map((comment) => comment.databaseId)
      .filter((value) => value !== null);
    const actionableComments = isResolved
      ? []
      : normalizedComments.filter((comment) => comment.isActionable);
    const actionableCommentIds = actionableComments.map((comment) => comment.id);
    const actionableCommentDatabaseIds = actionableComments
      .map((comment) => comment.databaseId)
      .filter((value) => value !== null);

    // A thread with comments and no trusted one is skipped (ADR 0238): it is no unresolved blocker and no act item.
    // A truncated comments connection (more than one page) is not provably all-untrusted: it stays a blocker.
    const truncated = thread?.comments?.pageInfo?.hasNextPage === true;
    const anyTrusted = normalizedComments.some((comment) => comment.trusted);
    const untrusted = normalizedComments.length > 0 && !truncated && !anyTrusted;
    // Incomplete trust: the first page is all untrusted and more comments exist. The thread stays an
    // unresolved blocker but is never a fixer or reply target, since a later page may hold the maintainer.
    const trustIncomplete = normalizedComments.length > 0 && truncated && !anyTrusted;

    return {
      id: threadId,
      isResolved,
      reviewId,
      viewerOpened,
      ...(pendingDraft ? { pendingDraft } : {}),
      rootCommentId,
      path: typeof thread?.path === "string" && thread.path.length > 0 ? thread.path : null,
      line: Number.isInteger(thread?.line) ? thread.line : null,
      untrusted,
      ...(trustIncomplete ? { trustIncomplete } : {}),
      untrustedAuthors: untrusted ? [...new Set(normalizedComments.map((comment) => comment.author.login || "unknown"))] : [],
      isActionable: actionableCommentIds.length > 0,
      commentIds,
      commentDatabaseIds,
      actionableCommentIds,
      actionableCommentDatabaseIds,
    };
  }).sort((left, right) => compareIds(left.id, right.id));

  const sortedComments = comments.sort((left, right) => {
    const threadOrder = compareIds(left.threadId, right.threadId);
    return threadOrder === 0 ? compareIds(left.id, right.id) : threadOrder;
  });

  const skippedUntrusted = threads
    .filter((thread) => thread.untrusted && !thread.isResolved)
    .map((thread) => ({ threadId: thread.id, authors: thread.untrustedAuthors, remedy: UNTRUSTED_COMMENT_REMEDY }));

  return {
    summary: {
      totalThreads: threads.length,
      unresolvedThreads: threads.filter((thread) => !thread.isResolved && !thread.untrusted).length,
      skippedUntrustedThreads: skippedUntrusted.length,
      actionableThreads: threads.filter((thread) => thread.isActionable).length,
      actionableComments: threads.reduce((count, thread) => count + thread.actionableCommentIds.length, 0),
    },
    skippedUntrusted,
    threads,
    comments: sortedComments,
  };
}

/**
 * The fix-loop's re-entry working set: only unresolved threads, each with its
 * comment bodies joined in thread order. Location fields come from the thread
 * node when the payload carries them (`path`/`line`/`isOutdated`); snapshots
 * without them yield `path: null`, `line: null`, `isOutdated: false`.
 *
 * Trust is decided here (ADR 0238): `bodies` holds trusted comment text only, `summary.unresolvedThreads`
 * counts trusted threads only, and `summary.skippedUntrustedThreads` counts the unresolved threads with
 * no trusted comment, which `skippedUntrusted` lists with logins and the remedy, never text.
 * (`parseReviewThreads` additionally returns per-thread `untrusted`/`untrustedAuthors` and per-comment `trusted`.)
 *
 * @returns {{ summary: object, skippedUntrusted: Array<{ threadId: string, authors: string[], remedy: string }>, threads: Array<{ threadId: string, path: string|null, line: number|null, isOutdated: boolean, bodies: string[] }> }}
 */
export function parseUnresolvedThreadBodies(payload) {
  const rawThreads = extractRawThreads(payload);
  const { summary, skippedUntrusted, threads: parsedThreads } = parseReviewThreads(payload);
  const incompleteIds = new Set(parsedThreads.filter((thread) => thread.trustIncomplete).map((thread) => thread.id));
  const skippedIds = new Set(skippedUntrusted.map((entry) => entry.threadId));
  const threads = rawThreads
    .map((thread, threadIndex) => ({ thread, threadIndex }))
    .filter(({ thread }) => !thread?.isResolved)
    .map(({ thread, threadIndex }) => ({
      threadId: normalizeId(thread?.id ?? thread?.databaseId, `thread-${threadIndex + 1}`),
      path: typeof thread?.path === "string" && thread.path.length > 0 ? thread.path : null,
      line: Number.isInteger(thread?.line) ? thread.line : null,
      isOutdated: Boolean(thread?.isOutdated),
      // ADR 0238: an untrusted comment's text is dropped, so a trusted reply to an untrusted root keeps only the reply.
      bodies: extractRawComments(thread)
        .filter((comment) => isTrustedGraphqlComment(comment, { allowCopilot: true }))
        .map((comment) => normalizeBody(comment?.body ?? comment?.bodyText ?? comment?.bodyHTML ?? "")),
    }))
    .filter(({ threadId }) => !skippedIds.has(threadId) && !incompleteIds.has(threadId))
    .sort((left, right) => compareIds(left.threadId, right.threadId));

  return { summary, skippedUntrusted, threads };
}

// ── Signal classification heuristics ──────────────────────────────────────

const HIGH_SIGNAL_PATTERNS = [
  /\bbug\b/i, /\bcrash\b/i, /\bsecurity\b/i, /\bvulnerab/i,
  /\bcontract\b/i, /\bbroken\b/i, /\bincorrect\b/i, /\bwrong\b/i,
  /\bsilent(?:ly)?\b/i, /\bdata.?loss\b/i, /\brace.?condition\b/i,
  /\bmemory.?leak\b/i, /\binfinite.?loop\b/i, /\bdeadlock\b/i,
  /\bexception\b/i, /\bfatal\b/i, /\bcorrupt/i, /\bdiverg/i,
  /\binconsisten/i, /\bregression\b/i, /\blost\b/i, /\bmissing\b/i,
];

const MID_SIGNAL_PATTERNS = [
  /\brefactor\b/i, /\brestructur/i, /\breorganiz/i,
  /\bperform(?:ance)?\b/i, /\barchitect/i, /\bdesign\b/i,
  /\b(?:should\s+)?consider\b/i, /\b(?:\w+\s+)?maybe\b/i,
  /\balternative\b/i, /\bimprove(?:ment)?\b/i, /\bextract\b/i,
  /\babstract(?:ion)?\b/i, /\bdry\b/i, /\bsimplif/i,
  /\bduplicat/i, /\bunnecessary/i, /\bover.engineer/i,
  /\bcould\b/i, /\bwould\b/i, /\bsuggest/i, /\brecommend/i,
  /\bprefer\b/i, /\bbetter\b/i, /\bclean(?:er)?\b/i,
  /\breus(?:e|able)\b/i, /\btestable/i, /\bconsistent/i,
];

/**
 * Classify a single comment by signal level using heuristic keyword matching.
 * No AI or API confidence data is used.
 *
 * @param {{ body?: string|null }} comment
 * @returns {"high"|"mid"|"low"}
 */
export function classifyCommentSignal(comment) {
  const body = (typeof comment?.body === "string" ? comment.body : "").trim();
  if (body.length === 0) return "low";

  for (const pattern of HIGH_SIGNAL_PATTERNS) {
    if (pattern.test(body)) return "high";
  }
  for (const pattern of MID_SIGNAL_PATTERNS) {
    if (pattern.test(body)) return "mid";
  }
  return "low";
}

/**
 * Classify a review thread by its highest comment signal level.
 *
 * @param {{ comments: Array<{ body?: string|null }> }} thread
 * @returns {"high"|"mid"|"low"}
 */
export function classifyThreadSignal(thread) {
  const comments = Array.isArray(thread?.comments) ? thread.comments : [];
  let maxSignal = "low";
  for (const comment of comments) {
    const signal = classifyCommentSignal(comment);
    if (signal === "high") return "high";
    if (signal === "mid") maxSignal = "mid";
  }
  return maxSignal;
}

/**
 * Determine the maximum signal level across all Copilot-authored threads.
 *
 * Filters threads to those containing at least one Copilot-authored comment,
 * then classifies the signal level using all comments in those threads
 * (including human replies in Copilot threads, which may clarify severity).
 * Returns null if no Copilot-authored threads exist.
 *
 * @param {{ threads: Array<object>, comments: Array<object> }} parsedResult — output of parseReviewThreads()
 * @param {(login: string) => boolean} isCopilotLoginFn — predicate for Copilot authors
 * @returns {"high"|"mid"|"low"|null}
 */
export function classifyReviewThreadsSignal(parsedResult, isCopilotLoginFn) {
  const threads = Array.isArray(parsedResult?.threads) ? parsedResult.threads : [];
  const flatComments = Array.isArray(parsedResult?.comments) ? parsedResult.comments : [];
  if (flatComments.length === 0) return null;

  // Group comments by threadId
  const commentsByThread = new Map();
  for (const comment of flatComments) {
    const tid = comment.threadId ?? "unknown";
    if (!commentsByThread.has(tid)) commentsByThread.set(tid, []);
    commentsByThread.get(tid).push(comment);
  }

  let maxSignal = null;
  for (const thread of threads) {
    const threadComments = commentsByThread.get(thread.id) ?? [];
    const hasCopilotComment = threadComments.some(
      (c) => typeof c?.author?.login === "string" && isCopilotLoginFn(c.author.login),
    );
    if (!hasCopilotComment) continue;
    const signal = classifyThreadSignal({ comments: threadComments });
    if (signal === "high") return "high";
    if (maxSignal === null || (signal === "mid" && maxSignal === "low")) {
      maxSignal = signal;
    }
  }
  return maxSignal;
}


export function parseCliArgs(argv) {
  const { values } = parseCliTokens(argv, {
    input: { type: "string" },
  });

  return {
    inputPath: values.get("input"),
  };
}

export async function readInput({ inputPath, stdin = process.stdin } = {}) {
  if (inputPath) {
    return readFile(inputPath, "utf8");
  }

  let input = "";
  stdin.setEncoding?.("utf8");
  for await (const chunk of stdin) {
    input += chunk;
  }

  if (input.trim().length === 0) {
    throw new Error("Expected review-thread JSON via --input <path> or stdin");
  }

  return input;
}

export function parseJsonText(text, { label } = {}) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(label ? `Invalid JSON from ${label}` : "Invalid JSON input");
  }
}

// Renders the one shared { ok: false, error, hint?, recovery? } envelope every
// JSON-emitting gate CLI's main() catch block prints to stderr. `usage` is
// accepted only as a PRESENCE check for a fallback usage string (a caller
// passing its own `USAGE` constant when the error itself might not already
// carry one) — the fallback's actual TEXT, like `error.usage`'s, is never
// embedded here. Argument errors (and any error a caller marks with a usage
// string) used to inline that string's full multi-KB text into this JSON
// payload, which every calling agent then paid to read back out of its own
// tool result on every mistyped flag. A one-line `hint` pointing at --help
// carries the same "usage exists, go look" signal at a fraction of the size;
// --help itself is unaffected (it prints the full USAGE text directly, never
// through this function).
export function formatCliError(error, { usage } = {}) {
  const payload = { ok: false, error: error instanceof Error ? error.message : String(error) };
  if (error instanceof Error && error.code === "config_load_failed") {
    payload.code = error.code;
    payload.configError = error.configError;
  } else if (error instanceof Error && error.code === "gate_artifact_out_of_band_write") {
    payload.code = error.code;
  }
  // RECOVERY-COMMAND-REQUIRED: a refusal's one next command reaches the CLI output.
  if (error instanceof Error && typeof error.recovery === "string") payload.recovery = error.recovery;
  const hasUsage = (error instanceof Error && typeof error.usage === "string") || typeof usage === "string";
  if (hasUsage) {
    payload.hint = "run with --help for usage";
  }
  return JSON.stringify(payload);
}

export async function runCli(
  argv = process.argv.slice(2),
  {
    stdin = process.stdin,
    stdout = process.stdout,
  } = {},
) {
  const options = parseCliArgs(argv);
  const text = await readInput({ inputPath: options.inputPath, stdin });
  const result = parseReviewThreads(parseJsonText(text));
  stdout.write(`${JSON.stringify({ ok: true, ...result })}\n`);
}
