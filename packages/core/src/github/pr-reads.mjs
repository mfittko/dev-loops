/**
 * Raw reads of pull requests, review threads, comments and reviews.
 *
 * Every result carries the text of every author. This module decides no trust
 * (ADR 0238): a caller MUST filter at ingestion before the text reaches an agent.
 */

import { flattenPaginatedSlurp, ghJson, parseJsonText } from "./gh.mjs";
import { parseRepoSlug } from "./repo-slug.mjs";
import { runChild as defaultRunChild } from "./run-child.mjs";

/** @typedef {{ repo: string, pr: number | string }} PrTarget */
/** @typedef {Record<string, string | undefined>} Env */
/** @typedef {{ env?: Env, ghCommand?: string, runChild?: typeof defaultRunChild }} Runtime */

/**
 * @param {{ repo: string, pr: number | string, fields?: string, ghFields?: string }} options
 * @param {{ env?: Env, ghCommand?: string, run?: typeof defaultRunChild }} [runtime]
 */
export async function viewPr(options, { env = process.env, ghCommand = "gh", run = defaultRunChild } = {}) {
  const result = await run(
    ghCommand,
    ["pr", "view", String(options.pr), "--repo", options.repo, "--json", /** @type {string} */ (options.ghFields ?? options.fields)],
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
 * Throws on a failed page, on a missing or repeated cursor and past `maxPages`,
 * so a payload that cycles or invents cursors fails closed.
 *
 * `fallback` covers a machine without `gh`: when `when(error)` matches a failed
 * spawn, `read` serves this page and all later ones.
 *
 * @param {PrTarget} target
 * @param {Runtime & {
 *   query: string,
 *   maxPages: number,
 *   readPage: (payload: any) => { nodes: any[], hasNextPage: boolean, endCursor: string | null },
 *   fallback?: { when: (error: unknown) => boolean, read: (query: string, variables: object, env: Env) => Promise<unknown> },
 * }} options
 */
export async function readReviewThreads(
  { repo, pr },
  { query, maxPages, readPage, fallback, env = process.env, ghCommand = "gh", runChild = defaultRunChild },
) {
  const { owner, name } = parseRepoSlug(repo);
  /** @type {any[]} */
  const nodes = [];
  /** @type {string | null} */
  let after = null;
  let useFallback = false;
  let pages = 0;
  while (true) {
    if (pages >= maxPages) {
      throw new Error(`Invalid review-threads GraphQL payload: pagination exceeded ${maxPages} pages without completing`);
    }
    /** @type {unknown} */
    let payload;
    if (fallback && useFallback) {
      payload = await fallback.read(query, { owner, name, pr, after }, env);
    } else {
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
      if (typeof after === "string" && after.length > 0) {
        args.push("--field", `after=${after}`);
      }
      let result;
      try {
        result = await runChild(ghCommand, args, env); // spawn-timeout:allow both thread readers run unbounded, and a limit would change their behavior
      } catch (error) {
        if (fallback?.when(error)) {
          useFallback = true;
          continue;
        }
        throw error;
      }
      if (result.code !== 0) {
        const detail = result.stderr.trim() || `exit code ${result.code}`;
        throw new Error(`gh command failed: ${detail}`);
      }
      payload = parseJsonText(result.stdout);
    }
    const page = readPage(payload);
    pages += 1;
    nodes.push(...page.nodes);
    if (!page.hasNextPage) {
      break;
    }
    if (!page.endCursor) {
      throw new Error("Invalid review-threads GraphQL payload: pageInfo.hasNextPage is true but endCursor is missing");
    }
    if (page.endCursor === after) {
      throw new Error("Invalid review-threads GraphQL payload: pagination did not advance (endCursor repeated)");
    }
    after = page.endCursor;
  }
  return nodes;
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
