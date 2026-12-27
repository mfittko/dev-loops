/**
 * Raw reads of pull requests, review threads, comments and reviews.
 *
 * Every result carries the text of every author. This module decides no trust
 * (ADR 0238): a caller MUST filter at ingestion before the text reaches an agent.
 */

import { getPullRequest, isPrViewField } from "./ci-issue-transport.mjs";
import { flattenPaginatedSlurp, ghJson, parseJsonText, readThreadPages } from "./gh.mjs";
import { open } from "./issue-reads.mjs";
import { parseRepoSlug } from "./repo-slug.mjs";
import { runChild as defaultRunChild } from "./run-child.mjs";

/** @typedef {{ repo: string, pr: number | string }} PrTarget */
/** @typedef {Record<string, string | undefined>} Env */
/** @typedef {{ env?: Env, ghCommand?: string, runChild?: typeof defaultRunChild }} Runtime */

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
 * gh-wire has no reader for comments, reviews and the other fields outside its table: `gh` answers a list
 * that names one, through `run`. `run` and `ghCommand` serve that read only, and it takes no `signal`.
 *
 * @param {{ repo: string, pr: number | string, fields?: string, ghFields?: string }} options
 * @param {import("./issue-reads.mjs").Runtime & { ghCommand?: string, run?: typeof defaultRunChild }} [runtime]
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
  if (runtime.signal) {
    throw new Error(`viewPr takes no signal for a field that gh reads (${fields.filter((name) => !isPrViewField(name)).join(",")}). Call it without a signal.`);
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
 * Throws on a failed page, on a page without `nodes`, on a missing or repeated
 * cursor and past `maxPages` (`readThreadPages`).
 *
 * `fallback` covers a machine without `gh`: when `when(error)` matches a failed
 * spawn, `read` serves this page and all later ones.
 *
 * @param {PrTarget} target
 * @param {Runtime & {
 *   query: string,
 *   maxPages: number,
 *   fallback?: { when: (error: unknown) => boolean, read: (query: string, variables: object, env: Env) => Promise<unknown> },
 * }} options
 */
export async function readReviewThreads(
  { repo, pr },
  { query, maxPages, fallback, env = process.env, ghCommand = "gh", runChild = defaultRunChild },
) {
  const { owner, name } = parseRepoSlug(repo);
  let useFallback = false;
  /** @param {string | null} after */
  const readPayload = async (after) => {
    if (fallback && useFallback) return fallback.read(query, { owner, name, pr, after }, env);
    const args = [
      "api",
      "graphql",
      "--field",
      `owner=${owner}`,
      "--field",
      `name=${name}`,
      "--field",
      `pr=${pr}`,
      "--field",
      `query=${query}`,
    ];
    if (after) {
      args.push("--field", `after=${after}`);
    }
    let result;
    try {
      result = await runChild(ghCommand, args, env); // spawn-timeout:allow both thread readers run unbounded, and a limit would change their behavior
    } catch (error) {
      if (fallback?.when(error)) {
        useFallback = true;
        return fallback.read(query, { owner, name, pr, after }, env);
      }
      throw error;
    }
    if (result.code !== 0) {
      const detail = result.stderr.trim() || `exit code ${result.code}`;
      throw new Error(`gh command failed: ${detail}`);
    }
    return parseJsonText(result.stdout);
  };
  return readThreadPages(async (after) => /** @type {any} */ (await readPayload(after))?.data?.repository?.pullRequest?.reviewThreads, maxPages);
}

/**
 * The PR's raw REST issue comments.
 *
 * @param {PrTarget} target
 * @param {Runtime} runtime
 */
export async function listIssueComments({ repo, pr }, { env, ghCommand, runChild: run }) {
  const payload = await ghJson(
    ["api", "--paginate", "--slurp", `repos/${repo}/issues/${pr}/comments?per_page=100`],
    { env, ghCommand, runChild: run },
  );
  return flattenPaginatedSlurp(payload);
}

// The one spelling of the reviews endpoint every reader shares (the path is
// exported separately for callers that also need a REST fallback URL).
export const prReviewsApiPath = (/** @type {string} */ repo, /** @type {number | string} */ pr) => `repos/${repo}/pulls/${pr}/reviews?per_page=100`;
export const prReviewsApiArgs = (/** @type {string} */ repo, /** @type {number | string} */ pr) => ["api", "--paginate", "--slurp", prReviewsApiPath(repo, pr)];

/**
 * The PR's raw REST reviews (node_id, user, author_association, commit_id, body kept), for readers that pin one review.
 *
 * @param {PrTarget} target
 * @param {Runtime} runtime
 */
export async function listRestPrReviews({ repo, pr }, runtime) {
  return flattenPaginatedSlurp(await ghJson(prReviewsApiArgs(repo, pr), runtime));
}
