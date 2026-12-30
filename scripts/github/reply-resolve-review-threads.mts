#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parseCliTokens, parsePrNumber } from "@dev-loops/core/cli/primitives";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import {
  authorMatchesFilter,
  captureParsedReviewThreads,
  assertFixedReplyShas,
  assertReplyDisposition,
  REPLY_DISPOSITIONS,
  replyAndMaybeResolve,
  validateResolutionMessage,
} from "./_review-thread-mutations.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli } from "../lib/jq-output.mts";
import { loadCommentTrustConfigOrExit } from "./_comment-trust-config.mts";
const USAGE = `Usage: reply-resolve-review-threads.mjs --repo <owner/name> --pr <number> [--author <login>] (((--message <text> | stdin) --disposition <fixed|deferred|rejected>) | --message-map <path>) [--resolve]
Reply to all matching unresolved review threads on one PR and optionally resolve them.
A message source is always required, in one of two mutually exclusive modes:
  - single shared body for every matched thread: --message <text>, or the same text piped
    via stdin (exactly one of the two, never both)
  - per-thread bodies: --message-map <path> — stdin is never read in this mode
Required:
  --repo <owner/name>   Repository slug (e.g. owner/repo)
  --pr <number>         Pull request number
Optional:
  --author <login>      Match threads containing a comment from this author (default: all)
  --message <text>      Shared reply body text for every matched thread; provide exactly one
                        message source via --message or stdin (not both). Mutually exclusive
                        with --message-map.
  --disposition <d>     fixed, deferred or rejected. Required with --message or stdin (one disposition
                        for every matched thread); refused with --message-map.
  --message-map <path>  JSON file mapping threadId -> { "message": <reply body>, "disposition": fixed|deferred|rejected }. Every
                        matched thread must have an entry here, or the run fails closed (listing
                        the unmapped thread ids) before any reply or resolve mutation is sent.
                        Stdin is never read in this mode: the map is the complete message source.
                        A fixed reply must contain the full 40-character SHA of the fixing commit,
                        contained in the PR head, or the whole call is refused before any post.
                        Mutually exclusive with --message.
  --resolve             Resolve each matched thread after the reply succeeds
Output (stdout, JSON):
  { "ok": true, "repo": "owner/name", "pr": 17, "author": "all", "resolve": true,
    "matchedThreadCount": 2, "repliedThreadCount": 2, "resolvedThreadCount": 2,
    "skippedThreadCount": 1, "results": [{ ... }] }
Error output (stderr, JSON):
  Argument/usage errors:
    { "ok": false, "error": "...", "usage": "..." }
  Runtime/gh failures:
    { "ok": false, "error": "...", "partialProgress"?: { ... } }
${JQ_OUTPUT_USAGE}
Exit codes:
  0  Success
  1  Argument error or gh/runtime failure
  2  Invalid --jq filter
  3  Comment trust config refused (stderr JSON with a state field)`.trim();
const parseError = (message) => Object.assign(new Error(message), { usage: USAGE });
export function parseReplyResolveThreadsCliArgs(argv) {
  const { values } = parseCliTokens(argv, {
    ...COMMAND_OPTIONS,
    repo: { type: "string" },
    pr: { type: "string" },
    author: { type: "string" },
    message: { type: "string" },
    "message-map": { type: "string" },
    disposition: { type: "string" },
    resolve: { type: "boolean", inline: "ignore" },
  }, parseError, { help: true });
  const options = {
    help: values.get("help") === true,
    repo: values.get("repo")?.trim(),
    pr: undefined,
    author: values.get("author")?.trim() ?? "all",
    message: values.get("message"),
    messageMap: values.get("message-map")?.trim(),
    disposition: values.get("disposition")?.trim(),
    resolve: values.has("resolve"),
    jq: values.get("jq"),
    silent: values.get("silent") === true,
    fields: values.get("fields"),
  };
  if (options.help) return options;
  if (values.has("pr")) options.pr = parsePrNumber(values.get("pr"), parseError);
  if (options.messageMap === "") {
    throw parseError("--message-map requires a non-empty path");
  }
  if (options.disposition !== undefined && !REPLY_DISPOSITIONS.includes(options.disposition)) {
    throw parseError(`--disposition must be one of ${REPLY_DISPOSITIONS.join("|")}`);
  }
  if (options.repo === undefined || options.pr === undefined) {
    throw parseError("Replying and resolving review threads requires both --repo <owner/name> and --pr <number>");
  }
  if (options.author.length === 0) {
    throw parseError("--author must contain non-empty text");
  }
  if (options.message !== undefined && options.messageMap !== undefined) {
    throw parseError("--message and --message-map are mutually exclusive; pass only one");
  }
  if (options.messageMap !== undefined && options.disposition !== undefined) {
    throw parseError("--disposition applies to --message or stdin only; each --message-map entry carries its own disposition");
  }
  if (options.messageMap === undefined && options.disposition === undefined) {
    throw parseError(`--disposition is required with --message or stdin and must be one of ${REPLY_DISPOSITIONS.join("|")}`);
  }
  try {
    parseRepoSlug(options.repo);
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  return options;
}
async function readStdinText(stdin) {
  let text = "";
  stdin.setEncoding?.("utf8");
  for await (const chunk of stdin) {
    text += chunk;
  }
  return text;
}
// When --message is set, stdin is read only to detect a conflicting second
// message source. A detached/idle pipe never sends EOF, so an unbounded read
// hangs forever and the process never exits (issue #1012). Resolve as soon as
// any NON-WHITESPACE byte arrives (a conflicting body is detected the instant
// real content appears — no need to wait for EOF); keep buffering while only
// whitespace has arrived (a leading newline is not yet a conflict and more may
// follow); resolve on natural EOF; and time out on a silent/idle pipe. Either
// way the stdin handle is released so the event loop can drain and the tool
// always terminates.
const CONFLICT_STDIN_TIMEOUT_MS = 500;
function readStdinConflictProbe(stdin, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    let timer;
    const cleanup = () => {
      clearTimeout(timer);
      stdin.off?.("data", onData);
      stdin.off?.("end", onEnd);
      stdin.off?.("error", onEnd);
      // Release the handle: an abandoned reader on a still-open pipe would
      // otherwise keep the event loop alive and re-introduce the hang.
      stdin.pause?.();
      if (typeof stdin.unref === "function") {
        stdin.unref();
      } else {
        stdin.destroy?.();
      }
    };
    const finish = (value) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(value);
    };
    // Resolve early only once non-whitespace content is seen (a real conflict);
    // '' or whitespace-only on clean EOF is not a conflict; undefined only on
    // timeout (idle pipe) so the caller proceeds with --message.
    let text = "";
    const onData = (chunk) => {
      text += String(chunk);
      if (text.trim().length > 0) {
        finish(text);
      }
    };
    const onEnd = () => finish(text);
    timer = setTimeout(() => finish(undefined), timeoutMs);
    timer.unref?.();
    stdin.setEncoding?.("utf8");
    stdin.on?.("data", onData);
    stdin.on?.("end", onEnd);
    stdin.on?.("error", onEnd);
  });
}

// Returns undefined in --message-map mode: the map is the complete message
// source for every matched thread (the coverage check, run after capture,
// fails closed on any matched thread the map does not cover), and stdin is
// never read or probed in that mode. --message and --message-map are already
// mutually exclusive by the time this runs (parseReplyResolveThreadsCliArgs),
// so the --message branch below never sees a map alongside it.
async function resolveMessageInput(options, { stdin = process.stdin } = {}) {
  if (typeof options.message === "string") {
    if (stdin.isTTY) {
      if (options.message.trim().length === 0) {
        throw parseError("Reply message must contain non-empty text");
      }
      return options.message;
    }
    const stdinText = await readStdinConflictProbe(stdin, CONFLICT_STDIN_TIMEOUT_MS);
    if (typeof stdinText === "string" && stdinText.trim().length > 0) {
      throw parseError("Choose exactly one message source: --message <text> or stdin");
    }
    if (options.message.trim().length === 0) {
      throw parseError("Reply message must contain non-empty text");
    }
    return options.message;
  }
  if (options.messageMap !== undefined) {
    return undefined;
  }
  if (stdin.isTTY) {
    throw parseError("Choose exactly one message source: --message <text> or stdin");
  }
  const stdinText = await readStdinText(stdin);
  if (stdinText.trim().length === 0) {
    throw parseError("Reply message must contain non-empty text");
  }
  return stdinText;
}
async function loadMessageMap(mapPath) {
  let raw;
  try {
    raw = await readFile(mapPath, "utf8");
  } catch (error) {
    throw new Error(`Cannot read --message-map "${mapPath}": ${error instanceof Error ? error.message : String(error)}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`--message-map "${mapPath}" must contain valid JSON`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`--message-map "${mapPath}" must contain a JSON object mapping threadId to { message, disposition }`);
  }
  const entries = {};
  for (const [threadId, entry] of Object.entries(parsed)) {
    if (entry === null || typeof entry !== "object" || typeof entry.message !== "string") {
      throw new Error(`--message-map "${mapPath}" entry "${threadId}" must be an object with a string "message" reply body`);
    }
    assertReplyDisposition(entry.disposition, `--message-map "${mapPath}" entry "${threadId}" disposition`);
    validateResolutionMessage(entry.message);
    entries[threadId] = { body: entry.message, disposition: entry.disposition };
  }
  return entries;
}
function commentRecencyValue(comment) {
  if (typeof comment?.databaseId === "string" && /^\d+$/.test(comment.databaseId)) {
    return Number(comment.databaseId);
  }
  return Number.NaN;
}
function selectNewestMatchingComment(parsed, threadId, author) {
  const candidates = parsed.comments.filter((comment) => (
    comment.threadId === threadId
    && authorMatchesFilter(comment.author?.login, author)
  ));
  if (candidates.length === 0) {
    return null;
  }
  return candidates.reduce((latest, comment) => {
    if (latest === null) {
      return comment;
    }
    const latestRecency = commentRecencyValue(latest);
    const commentRecency = commentRecencyValue(comment);
    if (Number.isFinite(latestRecency) && Number.isFinite(commentRecency) && commentRecency !== latestRecency) {
      return commentRecency > latestRecency ? comment : latest;
    }
    if (!Number.isFinite(latestRecency) && Number.isFinite(commentRecency)) {
      return comment;
    }
    if (comment.id.localeCompare(latest.id, undefined, { numeric: true }) > 0) {
      return comment;
    }
    return latest;
  }, null);
}
// Single predicate for "does this messageMap carry an entry for this thread",
// shared by the coverage check and the body-selection lookup in runCli below
// (both need the exact same hasOwnProperty test against a possibly-null map).
function hasMessageMapEntry(messageMap, threadId) {
  return messageMap !== null && Object.prototype.hasOwnProperty.call(messageMap, threadId);
}
export function planBatchReplyTargets(parsed, author, { includeResolved = false } = {}) {
  // An all-untrusted or trust-incomplete thread is no target (ADR 0238): skip it even when its message map carries an entry.
  const eligibleThreads = parsed.threads.filter((thread) => (includeResolved || !thread.isResolved) && !thread.untrusted && !thread.trustIncomplete);
  const matchedTargets = [];
  let skippedThreadCount = 0;
  for (const thread of eligibleThreads) {
    const comment = selectNewestMatchingComment(parsed, thread.id, author);
    if (comment === null) {
      skippedThreadCount += 1;
      continue;
    }
    if (typeof comment.databaseId !== "string" || !/^\d+$/.test(comment.databaseId)) {
      throw new Error(`Matched review thread ${thread.id} did not include a REST-safe numeric comment id for the newest ${author} comment`);
    }
    matchedTargets.push({
      threadId: thread.id,
      commentId: Number(comment.databaseId),
    });
  }
  return {
    matchedTargets,
    skippedThreadCount,
  };
}
function buildPartialProgress({ repo, pr, author, resolve, matchedThreadCount, skippedThreadCount, results }) {
  const resolvedThreadCount = results.filter((entry) => entry.resolved).length;
  return {
    repo,
    pr,
    author,
    resolve,
    matchedThreadCount,
    repliedThreadCount: results.length,
    resolvedThreadCount,
    skippedThreadCount,
    results,
  };
}
function toCliFailurePayload(error) {
  const payload = JSON.parse(formatCliError(error));
  if (error instanceof Error && error.partialProgress) {
    payload.partialProgress = error.partialProgress;
  }
  return payload;
}
function attachPartialProgress(error, partialProgress) {
  if (error instanceof Error) {
    error.partialProgress = partialProgress;
    return error;
  }
  const wrapped = new Error(String(error));
  wrapped.partialProgress = partialProgress;
  return wrapped;
}
async function operate(options, { env, ghCommand, stdin = process.stdin }) {
  const messageMap = options.messageMap === undefined ? null : await loadMessageMap(options.messageMap);
  const message = await resolveMessageInput(options, { stdin });
  if (typeof message === "string") {
    validateResolutionMessage(message);
  }
  const parsed = await captureParsedReviewThreads(
    { repo: options.repo, pr: options.pr },
    { env, ghCommand },
  );
  const { matchedTargets, skippedThreadCount } = planBatchReplyTargets(parsed, options.author);
  if (messageMap !== null) {
    // Pure --message-map mode: every matched thread MUST have an entry, or the
    // run fails closed before any reply/resolve mutation is sent — there is no
    // --message fallback for an unmapped thread.
    const unmappedThreadIds = matchedTargets
      .map((target) => target.threadId)
      .filter((threadId) => !hasMessageMapEntry(messageMap, threadId));
    if (unmappedThreadIds.length > 0) {
      throw new Error(
        `--message-map is missing an entry for ${unmappedThreadIds.length} matched thread(s): ${unmappedThreadIds.join(", ")}`,
      );
    }
  }
  const resolveEntryForThread = (threadId) => (
    hasMessageMapEntry(messageMap, threadId)
      ? messageMap[threadId]
      : { body: message, disposition: options.disposition }
  );
  const resolveBodyForThread = (threadId) => resolveEntryForThread(threadId).body;
  await assertFixedReplyShas(
    matchedTargets
      .map((target) => resolveEntryForThread(target.threadId))
      .filter((entry) => entry.disposition === "fixed")
      .map((entry) => entry.body),
    { repo: options.repo, pr: options.pr },
    { env },
  );
  const results = [];
  const partialBase = {
    repo: options.repo,
    pr: options.pr,
    author: options.author,
    resolve: options.resolve,
    matchedThreadCount: matchedTargets.length,
    skippedThreadCount,
  };
  try {
    for (const target of matchedTargets) {
      const result = await replyAndMaybeResolve(
        {
          repo: options.repo,
          pr: options.pr,
          commentId: target.commentId,
          threadId: target.threadId,
          body: resolveBodyForThread(target.threadId),
          resolve: options.resolve,
          validatedSnapshot: parsed,
        },
        { env, ghCommand },
      );
      results.push({
        threadId: target.threadId,
        commentId: target.commentId,
        replyId: result.replyId,
        replyUrl: result.replyUrl,
        resolved: result.resolved,
      });
    }
    if (options.resolve && matchedTargets.length > 0) {
      const refreshed = await captureParsedReviewThreads(
        { repo: options.repo, pr: options.pr },
        { env, ghCommand },
      );
      const stillUnresolvedThreadIds = matchedTargets
        .map((target) => target.threadId)
        .filter((threadId) => refreshed.threads.some((thread) => thread.id === threadId && !thread.isResolved));
      if (stillUnresolvedThreadIds.length > 0) {
        throw attachPartialProgress(
          new Error(`Post-resolve verification failed; targeted thread(s) remain unresolved: ${stillUnresolvedThreadIds.join(", ")}`),
          {
            ...buildPartialProgress({ ...partialBase, results }),
            stillUnresolvedThreadIds,
          },
        );
      }
    }
  } catch (error) {
    if (error instanceof Error && error.partialProgress) {
      throw error;
    }
    throw attachPartialProgress(error, buildPartialProgress({ ...partialBase, results }));
  }
  return { ok: true, ...buildPartialProgress({ ...partialBase, results }) };
}
const SHELL = {
  usage: `${USAGE}\n`,
  parse: parseReplyResolveThreadsCliArgs,
  operate,
  loadTrust: () => loadCommentTrustConfigOrExit(undefined),
  formatArgumentError: (error) => JSON.stringify(toCliFailurePayload(error)),
  formatError: (error) => JSON.stringify(toCliFailurePayload(error)),
  strictPaths: false,
};
export async function runCli(argv, io) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}
if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
