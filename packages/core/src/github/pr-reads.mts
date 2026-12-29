/**
 * Raw reads of pull requests, review threads, comments and reviews.
 *
 * Every result carries the text of every author. This module decides no trust
 * (ADR 0238): a caller MUST filter at ingestion before the text reaches an agent.
 */

import { parseJsonText } from "./gh.mts";
import { open } from "./issue-reads.mts";
import {
  getCommitComparison, getPullRequest, getRequestedReviewers, isPrViewField, listAllIssueComments, listIssueCommentsPage,
  listPullRequestReviews, listReviewThreads, listTimelinePage,
} from "./rest-reads.mts";
import { runChild as defaultRunChild } from "./run-child.mts";

/** @typedef {{ repo: string, pr: number | string }} PrTarget */
/** @typedef {import("./issue-reads.mts").Runtime & { ghCommand?: string, runChild?: typeof defaultRunChild }} Runtime */

/**
 * Settles as `promise` does, or rejects when `signal` aborts first. The work behind `promise` is not
 * cancelled: a shared login read or a retry delay ends on its own time limit.
 *
 * @template T
 * @param {Promise<T>} promise
 * @param {AbortSignal} [signal]
 * @returns {Promise<T>}
 */
function untilAborted(promise, signal) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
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
 *
 * @param {{ repo: string, pr: number | string, fields?: string, ghFields?: string }} options
 * @param {import("./issue-reads.mts").Runtime & { ghCommand?: string, run?: typeof defaultRunChild }} [runtime]
 */
export async function viewPr(options, runtime = {}) {
  const fields = /** @type {string} */ (options.ghFields ?? options.fields).split(",");
  if (fields.every(isPrViewField)) {
    const read = async () => {
      const { client, target } = await open(options.repo, runtime);
      return { ok: /** @type {const} */ (true), pr: await getPullRequest(client, { ...target, pr: Number(options.pr), fields }) };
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

/**
 * The lowercased head commit of a pull request. An answer without one is an error.
 *
 * @param {PrTarget} options
 * @param {import("./issue-reads.mts").Runtime} [runtime]
 */
export async function readPrHeadSha({ repo, pr }, runtime = {}) {
  const { pr: view } = await viewPr({ repo, pr, fields: "headRefOid" }, runtime);
  const head = typeof view.headRefOid === "string" ? view.headRefOid.trim().toLowerCase() : "";
  if (!head) throw new Error(`The read of pull request #${pr} returned no headRefOid`);
  return head;
}

/**
 * The answer of the compare API for `base...head`.
 *
 * @param {{ repo: string, base: string, head: string }} options
 * @param {import("./issue-reads.mts").Runtime} [runtime]
 * @returns {Promise<any>}
 */
export async function compareCommits({ repo, base, head }, runtime = {}) {
  const { client, target } = await open(repo, runtime);
  return getCommitComparison(client, { ...target, base, head });
}

/**
 * The requested reviewers of a pull request, as REST answers them.
 *
 * @param {PrTarget} options
 * @param {import("./issue-reads.mts").Runtime} [runtime]
 * @returns {Promise<any>}
 */
export async function readRequestedReviewers({ repo, pr }, runtime = {}) {
  const { client, target } = await open(repo, runtime);
  return getRequestedReviewers(client, { ...target, pr: Number(pr) });
}

/** @param {(page: number) => Promise<unknown>} read */
async function allPages(read) {
  const rows = [];
  for (let page = 1; ; page += 1) {
    const batch = await read(page);
    if (!Array.isArray(batch)) throw new Error("The answer of GitHub is not a list. Run the command again.");
    rows.push(...batch);
    if (batch.length < 100) return rows;
  }
}

/**
 * Every issue comment of a pull request, with the rows as GitHub sends them: a row without a trust field
 * is kept, so the trust filter of the caller reads it as untrusted.
 *
 * @param {PrTarget} options
 * @param {import("./issue-reads.mts").Runtime} [runtime]
 * @returns {Promise<any[]>}
 */
export async function readIssueCommentRows({ repo, pr }, runtime = {}) {
  const { client, target } = await open(repo, runtime);
  return allPages((page) => listIssueCommentsPage(client, { ...target, issue: Number(pr), page, perPage: 100 }));
}

/**
 * Every timeline event of a pull request.
 *
 * @param {PrTarget} options
 * @param {import("./issue-reads.mts").Runtime} [runtime]
 * @returns {Promise<any[]>}
 */
export async function readTimeline({ repo, pr }, runtime = {}) {
  const { client, target } = await open(repo, runtime);
  return allPages((page) => listTimelinePage(client, { ...target, issue: Number(pr), page, perPage: 100 }));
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
 * One read of this module. A caller that counts its GitHub calls hangs `countCalls` on its `runChild`;
 * the reads start no child. shortcut: a read with several pages counts once; count in the client's hook when
 * a budget needs each request.
 *
 * @param {string} repo
 * @param {Runtime} runtime
 */
const counted = (repo, runtime) => {
  /** @type {any} */ (runtime.runChild)?.countCalls?.(1);
  return open(repo, runtime);
};

/**
 * The raw thread nodes of all pages. Each node keeps `comments.pageInfo`.
 * Throws on a failed page, on a page without `nodes`, on a missing field, on a
 * missing or repeated cursor and past `maxPages` (`readThreadPages`).
 *
 * @param {PrTarget} target
 * @param {Runtime & { query: string, maxPages: number }} options
 */
export async function readReviewThreads({ repo, pr }, { query, maxPages, ...runtime }) {
  const { client, target } = await counted(repo, runtime);
  return listReviewThreads(client, { ...target, pr: Number(pr), query, maxPages });
}

/**
 * The PR's raw REST issue comments.
 *
 * @param {PrTarget} target
 * @param {Runtime} [runtime]
 */
export async function listIssueComments({ repo, pr }, runtime = {}) {
  const { client, target } = await counted(repo, runtime);
  return listAllIssueComments(client, { ...target, issue: Number(pr) });
}

// The reviews path and `gh` arguments for the scripts that still read reviews with a direct `gh` call
// (the path is exported separately for a REST fallback URL). `listRestPrReviews` uses the route of gh-wire.
export const prReviewsApiPath = (/** @type {string} */ repo, /** @type {number | string} */ pr) => `repos/${repo}/pulls/${pr}/reviews?per_page=100`;
export const prReviewsApiArgs = (/** @type {string} */ repo, /** @type {number | string} */ pr) => ["api", "--paginate", "--slurp", prReviewsApiPath(repo, pr)];

/**
 * The PR's raw REST reviews (node_id, user, author_association, commit_id, body kept), for readers that pin one review.
 *
 * @param {PrTarget} target
 * @param {Runtime} [runtime]
 */
export async function listRestPrReviews({ repo, pr }, runtime = {}) {
  const { client, target } = await counted(repo, runtime);
  return listPullRequestReviews(client, { ...target, pr: Number(pr) });
}
