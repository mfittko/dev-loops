/**
 * Raw reads of pull requests, review threads, comments and reviews.
 *
 * Every result carries the text of every author. This module decides no trust
 * (ADR 0238): a caller MUST filter at ingestion before the text reaches an agent.
 */

import { counted } from "./issue-reads.mts";
import type { Runtime as ReadRuntime } from "./issue-reads.mts";
import { getPullRequest, getPullRequestGateFacts, getReview, getReviewComment, listAllIssueComments, listIssueCommentRows, listPullRequestReviews, listReviewComments, listReviewThreads, listOpenMilestoneIssues } from "./rest-reads.mts";
import { countBranchPullRequests, getPullRequestCloseFacts, getPullRequestHeadSha, queryPullRequest } from "./ci-issue-transport.mts";
import { runChild as defaultRunChild } from "./run-child.mts";

interface PrTarget {
  repo: string;
  pr: number | string;
}
type Runtime = ReadRuntime & { ghCommand?: string; runChild?: typeof defaultRunChild };

/**
 * Settles as `promise` does, or rejects when `signal` aborts first. The work behind `promise` is not
 * cancelled: a shared login read or a retry delay ends on its own time limit.
 */
function untilAborted<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/**
 * The PR facts under the field names of `gh pr view --json`. The call rejects when `signal` aborts.
 * A field that gh-wire has no reader for is refused with the list of the available ones.
 */
export async function viewPr(
  options: PrTarget & { fields?: string; ghFields?: string },
  runtime: ReadRuntime = {}
): Promise<{ ok: true; pr: any }> {
  // `!`: each caller passes `fields` or `ghFields`; a call with neither throws here.
  const fields = (options.ghFields ?? options.fields)!.split(",");
  const read = async () => {
    const { client, target } = await counted(options.repo, runtime);
    return { ok: (true) as const, pr: await getPullRequest(client, { ...target, pr: Number(options.pr), fields }) };
  };
  return untilAborted(read(), runtime.signal);
}

type Target = { repo: string; pr: number | string };

/** The named facts (default: those of the gate detector) under the field names of `gh pr view --json`, all of one head. */
export async function readPrGateFacts({ repo, pr, fields }: Target & { fields?: string[] }, runtime: ReadRuntime = {}): Promise<any> {
  const { client, target } = await counted(repo, runtime);
  return getPullRequestGateFacts(client, { ...target, pr: Number(pr), fields });
}

/** The `pullRequest` node that a caller's query over `owner`, `name` and `pr` selects, review or comment text included. */
export async function queryPrTextNode({ repo, pr, query }: Target & { query: string }, runtime: ReadRuntime = {}): Promise<any> {
  const { client, target } = await counted(repo, runtime);
  return queryPullRequest(client, { ...target, pr: Number(pr), query });
}

/** One review comment by its database id, as REST answers it. */
export async function readReviewComment({ repo, commentId }: { repo: string; commentId: number | string }, runtime: ReadRuntime = {}): Promise<any> {
  const { client, target } = await counted(repo, runtime);
  return getReviewComment(client, { ...target, commentId: Number(commentId) });
}

type ReviewTarget = { repo: string; pr: number; reviewId: string | number };

/** One review by its database id, as REST answers it. */
export async function readPrReview({ repo, pr, reviewId }: ReviewTarget, runtime: ReadRuntime = {}): Promise<any> {
  const { client, target } = await counted(repo, runtime);
  return getReview(client, { ...target, pr, reviewId: Number(reviewId) });
}

/** Every comment of one review. */
export async function readPrReviewComments({ repo, pr, reviewId }: ReviewTarget, runtime: ReadRuntime = {}): Promise<any[]> {
  const { client, target } = await counted(repo, runtime);
  return listReviewComments(client, { ...target, pr, reviewId: Number(reviewId) });
}

/** The head commit that REST answers for a pull request, or undefined when the answer has none. */
export async function readPrLiveHead({ repo, pr }: { repo: string; pr: number }, runtime: ReadRuntime = {}): Promise<unknown> {
  const { client, target } = await counted(repo, runtime);
  return getPullRequestHeadSha(client, { ...target, pr });
}

/**
 * Every issue comment of a pull request, with the rows as GitHub sends them: a row without a trust field
 * is kept, so the trust filter of the caller reads it as untrusted.
 */
export async function readIssueCommentRows({ repo, pr }: { repo: string; pr: number | string }, runtime: ReadRuntime = {}): Promise<any[]> {
  const { client, target } = await counted(repo, runtime);
  return listIssueCommentRows(client, { ...target, issue: Number(pr) });
}

/** Snapshot read: the first 100 comments per thread; `comments.pageInfo.hasNextPage` marks a cut. */
export const REVIEW_THREADS_QUERY = [
  "query($owner: String!, $name: String!, $pr: Int!, $after: String) {",
  "  repository(owner: $owner, name: $name) {",
  "    pullRequest(number: $pr) {",
  "      reviewThreads(first: 100, after: $after) {",
  "        pageInfo {",
  "          hasNextPage",
  "          endCursor",
  "        }",
  "        nodes {",
  "          id",
  "          isResolved",
  "          isOutdated",
  "          path",
  "          line",
  "          comments(first: 100) {",
  "            pageInfo {",
  "              hasNextPage",
  "            }",
  "            nodes {",
  "              id",
  "              databaseId",
  "              body",
  "              createdAt",
  "              authorAssociation",
  "              viewerDidAuthor",
  "              pullRequestReview {",
  "                id",
  "                body",
  "                state",
  "              }",
  "              author {",
  "                login",
  "                __typename",
  "              }",
  "            }",
  "          }",
  "        }",
  "      }",
  "    }",
  "  }",
  "}",
].join("\n");

// The listing needs less per thread than the snapshot, so the smaller page keeps it cheap.
export const LIST_REVIEW_THREADS_QUERY = [
  "query($owner: String!, $name: String!, $pr: Int!, $after: String) {",
  "  repository(owner: $owner, name: $name) {",
  "    pullRequest(number: $pr) {",
  "      reviewThreads(first: 25, after: $after) {",
  "        pageInfo {",
  "          hasNextPage",
  "          endCursor",
  "        }",
  "        nodes {",
  "          id",
  "          isResolved",
  "          isOutdated",
  "          path",
  "          line",
  "          comments(first: 100) {",
  "            pageInfo {",
  "              hasNextPage",
  "            }",
  "            nodes {",
  "              databaseId",
  "              body",
  "              authorAssociation",
  "              viewerDidAuthor",
  "              pullRequestReview {",
  "                state",
  "              }",
  "              author {",
  "                login",
  "                __typename",
  "              }",
  "            }",
  "          }",
  "        }",
  "      }",
  "    }",
  "  }",
  "}",
].join("\n");

/**
 * The raw thread nodes of all pages. Each node keeps `comments.pageInfo`.
 * Throws on a failed page, on a page without `nodes`, on a missing field, on a
 * missing or repeated cursor and past `maxPages` (`readThreadPages`).
 */
export async function readReviewThreads({ repo, pr }: PrTarget, { query, maxPages, ...runtime }: Runtime & { query: string; maxPages: number }) {
  const { client, target } = await counted(repo, runtime);
  return listReviewThreads(client, { ...target, pr: Number(pr), query, maxPages });
}

/** The PR's raw REST issue comments. The call rejects when `signal` aborts. */
export async function listIssueComments({ repo, pr }: PrTarget, runtime: Runtime = {}) {
  const read = async () => {
    const { client, target } = await counted(repo, runtime);
    return listAllIssueComments(client, { ...target, issue: Number(pr) });
  };
  return untilAborted(read(), runtime.signal);
}

// The reviews path and `gh` arguments for the scripts that still read reviews with a direct `gh` call
// (the path is exported separately for a REST fallback URL). `listRestPrReviews` uses the route of gh-wire.
export const prReviewsApiPath = (repo: string, pr: number | string) => `repos/${repo}/pulls/${pr}/reviews?per_page=100`;
export const prReviewsApiArgs = (repo: string, pr: number | string) => ["api", "--paginate", "--slurp", prReviewsApiPath(repo, pr)];

/** The PR's raw REST reviews (node_id, user, author_association, commit_id, body kept), for readers that pin one review. */
export async function listRestPrReviews({ repo, pr }: PrTarget, runtime: Runtime = {}) {
  const { client, target } = await counted(repo, runtime);
  return listPullRequestReviews(client, { ...target, pr: Number(pr) });
}

/** The facts that a close or reopen needs. The answer holds logins and states, no text. */
export async function readPrCloseFacts({ repo, pr }: PrTarget, runtime: ReadRuntime = {}): Promise<any> {
  const { client, target } = await counted(repo, runtime);
  return getPullRequestCloseFacts(client, { ...target, number: Number(pr) });
}

/** The open pull requests that use this branch. */
export async function readBranchPullRequestCount({ repo, branch }: { repo: string; branch: string }, runtime: ReadRuntime = {}): Promise<number> {
  const { client, target } = await counted(repo, runtime);
  return countBranchPullRequests(client, { ...target, branch });
}

/** Every open issue and pull request of one milestone. */
export async function readOpenMilestoneIssues({ repo, milestone }: { repo: string; milestone: number }, runtime: ReadRuntime = {}): Promise<any[]> {
  const { client, target } = await counted(repo, runtime);
  return listOpenMilestoneIssues(client, { ...target, milestone });
}
