/**
 * Raw reads of pull requests, review threads, comments and reviews.
 *
 * Every result carries the text of every author. This module decides no trust
 * (ADR 0238): a caller MUST filter at ingestion before the text reaches an agent.
 */

import { parseJsonText } from "./gh.mts";
import { counted } from "./issue-reads.mts";
import type { Runtime as ReadRuntime } from "./issue-reads.mts";
import { getPullRequest, getPullRequestGateFacts, getReviewComment, isPrViewField, listAllIssueComments, listIssueCommentRows, listPullRequestReviews, listReviewThreads, listOpenMilestoneIssues } from "./rest-reads.mts";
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
 *
 * gh-wire has no reader for the fields outside its tables (files, commits and others): `gh` answers a list
 * that names one, through `run`. `run` and `ghCommand` serve that read only, and it takes no `signal`.
 */
export async function viewPr(
  options: PrTarget & { fields?: string; ghFields?: string },
  runtime: ReadRuntime & { ghCommand?: string; run?: typeof defaultRunChild } = {}
): Promise<{ ok: true; pr: any }> {
  // `!`: each caller passes `fields` or `ghFields`; a call with neither throws here.
  const fields = (options.ghFields ?? options.fields)!.split(",");
  if (fields.every(isPrViewField)) {
    const read = async () => {
      const { client, target } = await counted(options.repo, runtime);
      return { ok: (true) as const, pr: await getPullRequest(client, { ...target, pr: Number(options.pr), fields }) };
    };
    return untilAborted(read(), runtime.signal);
  }
  const { env = process.env, ghCommand = "gh", run = defaultRunChild } = runtime;
  const result = await run(
    ghCommand,
    ["pr", "view", String(options.pr), "--repo", options.repo, "--json", fields.join(",")],
    env,
  );
  if (result.code !== 0) {
    const detail = result.stderr.trim() || `exit code ${result.code}`;
    throw new Error(`gh pr view failed: ${detail}`);
  }
  const pr = parseJsonText(result.stdout, { label: "gh pr view" });
  if (pr === null || typeof pr !== "object" || Array.isArray(pr)) {
    throw new Error("gh pr view did not return a JSON object");
  }
  return { ok: true, pr };
}

type Target = { repo: string; pr: number | string };

/** The facts of the gate detector under the field names of `gh pr view --json`, all of one head. */
export async function readPrGateFacts({ repo, pr }: Target, runtime: ReadRuntime = {}): Promise<any> {
  const { client, target } = await counted(repo, runtime);
  return getPullRequestGateFacts(client, { ...target, pr: Number(pr) });
}

/** One review comment by its database id, as REST answers it. */
export async function readReviewComment({ repo, commentId }: { repo: string; commentId: number | string }, runtime: ReadRuntime = {}): Promise<any> {
  const { client, target } = await counted(repo, runtime);
  return getReviewComment(client, { ...target, commentId: Number(commentId) });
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

/** Every open issue and pull request of one milestone. */
export async function readOpenMilestoneIssues({ repo, milestone }: { repo: string; milestone: number }, runtime: ReadRuntime = {}): Promise<any[]> {
  const { client, target } = await counted(repo, runtime);
  return listOpenMilestoneIssues(client, { ...target, milestone });
}
