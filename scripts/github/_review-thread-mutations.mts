import { runChild as defaultRunChild } from "../_cli-primitives.mts";
import { postReply, resolveThread } from "@dev-loops/core/github/pr-writes";
import { readPrHeadSha } from "@dev-loops/core/github/ci-reads";
import { isCopilotLogin, parseReviewThreads, sanitizeCopilotSummonTokens } from "../_core-helpers.mts";
import { fetchGithubReviewThreadsPayload } from "./_review-threads-read.mts";
import { gitEnvNoDirOverrides } from "../loop/_repo-root-resolver.mts";
import { DECLINE_MARKER } from "./_finding-markers.mts";
import { guardCommentBodyNoIssuePrIds } from "@dev-loops/core/github/comment-id-guard";
interface PrTarget {
  repo: string;
  pr: number;
}
interface ReplyTarget extends PrTarget {
  commentId: number | string;
  // A caller can hold no thread id; the snapshot check then refuses before any post.
  threadId: string | undefined;
}
interface GhRuntime {
  env?: NodeJS.ProcessEnv;
  ghCommand?: string;
  runChild?: typeof defaultRunChild;
}
export const MIN_DISMISSAL_REASON_LENGTH = 30;
export function hasCommitShaReference(text: string) {
  const trimmed = text.trim();
  const hexTokens = trimmed.match(/\b[0-9a-f]{7,40}\b/gi) ?? [];
  const hasHexLetterToken = hexTokens.some((token) => /[a-f]/i.test(token));
  const hasContextualNumericRef =
    /\b(?:fixed\s+in|commit|sha|rev(?:ision)?)\s+[0-9a-f]{7,40}\b/i.test(trimmed)
    || /\/commit\/[0-9a-f]{7,40}\b/i.test(trimmed);
  return hasHexLetterToken || hasContextualNumericRef;
}
export function validateResolutionMessage(body: string) {
  const trimmedBody = body.trim();
  const hasCommitSha = hasCommitShaReference(trimmedBody);
  const hasDismissalReason = trimmedBody.length >= MIN_DISMISSAL_REASON_LENGTH;
  if (!hasCommitSha && !hasDismissalReason) {
    throw new Error(
      `Reply body (${trimmedBody.length} characters after trimming) must contain either a commit SHA reference or a dismissal reason (at least ${MIN_DISMISSAL_REASON_LENGTH} characters after trimming). `
      + 'Bare acknowledgments like "Acknowledged." are not valid resolutions.',
    );
  }
  return {
    trimmedBody,
    hasCommitSha,
    hasDismissalReason,
  };
}
const FULL_SHA_PATTERN = /\b[0-9a-f]{40}\b/gi;
export const REPLY_DISPOSITIONS = ["fixed", "deferred", "rejected"];
export function assertReplyDisposition(value: unknown, label = "--disposition") {
  if (typeof value !== "string" || !REPLY_DISPOSITIONS.includes(value)) {
    throw new Error(`${label} is required and must be one of ${REPLY_DISPOSITIONS.join("|")}; got ${value === undefined ? "nothing" : JSON.stringify(value)}`);
  }
  return value;
}
// Call it after the message checks, so the marker does not count toward the minimum length.
export function markDeclinedReply(body: string, disposition: string | undefined) {
  return disposition === "rejected" ? `${DECLINE_MARKER}\n${body}` : body;
}
// The caller passes only the bodies of replies with disposition fixed. Each
// must carry a full 40-character SHA that the PR head contains, so the
// disposition verifier can match it later. The check runs before any post or
// resolve.
export async function assertFixedReplyShas(
  bodies: string[],
  { repo, pr }: PrTarget,
  { env = process.env, runChild = defaultRunChild }: GhRuntime = {},
) {
  if (bodies.length === 0) return;
  const gitEnv = { ...gitEnvNoDirOverrides(env), GIT_INDEX_FILE: undefined };
  const head = await readPrHeadSha({ repo, pr }, { env })
    .catch(() => { throw new Error(`Cannot read the head commit of ${repo}#${pr} to check the fixed reply SHA`); });
  for (const body of bodies) {
    const fullShas = body.match(FULL_SHA_PATTERN) ?? [];
    if (fullShas.length === 0) {
      throw new Error(
        `fixed_reply_missing_full_sha: a fixed reply must contain the full 40-character fixing commit SHA. Repeat the call with the full SHA of the exact commit you record as fixingCommitSha (git rev-parse <commit>). The current PR head is ${head}; cite it only when the head commit is the fix.`,
      );
    }
    let contained = false;
    let unverifiable = false;
    for (const sha of fullShas) {
      const result = await runChild("git", ["merge-base", "--is-ancestor", sha, head], gitEnv);
      if (result.code === 0) { contained = true; break; }
      if (result.code !== 1) unverifiable = true;
    }
    if (!contained && unverifiable) {
      throw new Error(
        `fixed_reply_sha_unverifiable: git could not check whether the cited SHA is in the PR head ${head} (git exit code other than 1; the local object store may lack the head or the SHA). Run git fetch, then repeat the call.`,
      );
    }
    if (!contained) {
      throw new Error(
        `fixed_reply_sha_not_in_head: no 40-character SHA in the fixed reply is contained in the PR head ${head}. Use the full SHA of the fixing commit.`,
      );
    }
  }
}
export async function captureParsedReviewThreads(
  { repo, pr }: PrTarget,
  { env = process.env, ghCommand = "gh", runChild }: GhRuntime = {},
) {
  const payload = await fetchGithubReviewThreadsPayload({ repo, pr }, { env, ghCommand, runChild });
  const rootReviews = new Map(payload.map((thread) => [thread.id, thread.comments?.nodes?.[0]?.pullRequestReview]));
  return Object.assign(parseReviewThreads(payload), { rootReviews });
}
export function assertReplyTargetFromSnapshot(parsed: ReturnType<typeof parseReviewThreads>, { repo, pr, commentId, threadId }: ReplyTarget) {
  const targetCommentId = String(commentId);
  const thread = parsed.threads.find((entry) => entry.id === threadId) ?? null;
  const comment = parsed.comments.find((entry) => entry.databaseId === targetCommentId) ?? null;
  if (thread === null) {
    throw new Error(`Review thread ${threadId} was not found on pull request ${repo}#${pr}`);
  }
  if (comment === null) {
    throw new Error(`Review comment ${commentId} was not found on pull request ${repo}#${pr}`);
  }
  if (comment.threadId !== threadId) {
    throw new Error(`Review comment ${commentId} does not belong to review thread ${threadId} on pull request ${repo}#${pr}`);
  }
  return {
    thread,
    comment,
  };
}
export async function validateReplyTarget(
  { repo, pr, commentId, threadId }: ReplyTarget,
  { env = process.env, ghCommand = "gh", runChild }: GhRuntime = {},
) {
  const parsed = await captureParsedReviewThreads({ repo, pr }, { env, ghCommand, runChild });
  return {
    parsed,
    ...assertReplyTargetFromSnapshot(parsed, { repo, pr, commentId, threadId }),
  };
}
export async function replyAndMaybeResolve(
  {
    repo,
    pr,
    commentId,
    threadId,
    body,
    resolve = true,
    validatedSnapshot = null,
    allowedRefs = [],
  }: PrTarget & {
    commentId: number;
    threadId: string | undefined;
    body: unknown;
    resolve?: boolean;
    validatedSnapshot?: ReturnType<typeof parseReviewThreads> | null;
    allowedRefs?: string[];
  },
  { env = process.env, ghCommand = "gh", runChild }: GhRuntime = {},
) {
  const { thread } = validatedSnapshot
    ? assertReplyTargetFromSnapshot(validatedSnapshot, { repo, pr, commentId, threadId })
    : await validateReplyTarget({ repo, pr, commentId, threadId }, { env, ghCommand, runChild });
  // Neutralize any bare @copilot/`/copilot`* tokens the reply text quotes (e.g.
  // a dismissal reason citing the anti-summon rule) so posting this reply can
  // never arm request-copilot-review.mjs's anti-summon guard.
  const reply = await postReply(
    {
      repo,
      pr,
      commentId,
      // ISSUE/PR-ID GUARD (#1731): a generated review-thread reply must never
      // emit a raw issue/PR id (fail-closed unless explicitly allowlisted).
      body: guardCommentBodyNoIssuePrIds(sanitizeCopilotSummonTokens(body), {
        ref: "review-thread reply body",
        allowedRefs,
      }),
    },
    { env, ghCommand, runChild },
  );
  if (!resolve) {
    return {
      replyId: reply.replyId,
      replyUrl: reply.replyUrl,
      resolved: false,
    };
  }
  await resolveThread(thread.id, { env, ghCommand, runChild });
  return {
    replyId: reply.replyId,
    replyUrl: reply.replyUrl,
    resolved: true,
  };
}
export function authorMatchesFilter(commentAuthorLogin: unknown, authorFilter: unknown) {
  const normalizedLogin = typeof commentAuthorLogin === "string" ? commentAuthorLogin.trim() : "";
  const normalizedFilter = typeof authorFilter === "string" ? authorFilter.trim() : "";
  if (normalizedLogin.length === 0 || normalizedFilter.length === 0) {
    return false;
  }
  if (normalizedFilter.toLowerCase() === "all") {
    return true;
  }
  if (normalizedFilter.toLowerCase() === "copilot") {
    return isCopilotLogin(normalizedLogin) || normalizedLogin.toLowerCase() === "copilot";
  }
  return normalizedLogin.toLowerCase() === normalizedFilter.toLowerCase();
}
