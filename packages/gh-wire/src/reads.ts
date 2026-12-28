/**
 * Reads of review threads, comments and reviews. Every result carries the text of every author: the
 * package decides no trust. A failed, cut or refused read is an error, and so is a missing field.
 */

import type { GitHubClient } from "./client.ts";
import { need, needList } from "./pr-fields.ts";
import type { RepoTarget } from "./rest-reads.ts";

export interface ThreadConnection {
  nodes?: unknown;
  pageInfo?: { hasNextPage?: unknown; endCursor?: unknown };
}

/**
 * The thread nodes of all pages. A page without `nodes` is an error, never an empty page. A missing or
 * repeated cursor and more than `maxPages` pages throw, so a payload that cycles fails closed.
 */
export async function readThreadPages(readPage: (after: string | null) => Promise<ThreadConnection | null | undefined>, maxPages: number): Promise<any[]> {
  const nodes: any[] = [];
  let after: string | null = null;
  for (let pages = 0; ; pages += 1) {
    if (pages >= maxPages) {
      throw new Error(`Invalid review-threads GraphQL payload: pagination exceeded ${maxPages} pages without completing`);
    }
    const connection: ThreadConnection | null | undefined = await readPage(after);
    if (!Array.isArray(connection?.nodes)) {
      throw Object.assign(new Error("Could not find review threads in payload"), { recovery: "Run the command again." });
    }
    nodes.push(...connection.nodes);
    // Without this, a cut list reads as the whole list.
    if (typeof connection.pageInfo?.hasNextPage !== "boolean") {
      throw Object.assign(new Error("Invalid review-threads GraphQL payload: pageInfo.hasNextPage is missing"), { recovery: "Run the command again." });
    }
    if (!connection.pageInfo.hasNextPage) return nodes;
    const next: unknown = connection.pageInfo.endCursor;
    if (typeof next !== "string" || !next) {
      throw new Error("Invalid review-threads GraphQL payload: pageInfo.hasNextPage is true but endCursor is missing");
    }
    if (next === after) {
      throw new Error("Invalid review-threads GraphQL payload: pagination did not advance (endCursor repeated)");
    }
    after = next;
  }
}

// The fields that decide the trust and the state of a thread. A missing one is never read as trusted or resolved.
function checkThread(node: any): void {
  need(node, "id");
  if (typeof need(node, "isResolved") !== "boolean") throw new Error("The field isResolved of the answer of GitHub is not a boolean.");
  const comments = need(node, "comments");
  for (const comment of needList(comments, "nodes")) {
    need(comment, "author");
    need(comment, "authorAssociation");
    need(comment, "body");
  }
  // True means the thread holds more comments than the read; a trust filter keeps such a thread listed.
  if (typeof need(need(comments, "pageInfo"), "hasNextPage") !== "boolean") throw new Error("A thread of the answer of GitHub has no pageInfo for its comments.");
}

/** The thread nodes of all pages of `query`, which takes `$owner`, `$name`, `$pr` and `$after`. */
export async function listReviewThreads(
  client: GitHubClient,
  { owner, repo, pr, query, maxPages }: RepoTarget & { pr: number; query: string; maxPages: number },
): Promise<any[]> {
  return readThreadPages(async (after) => {
    const data: any = await client.graphql(query, { owner, name: repo, pr, after });
    const connection = data?.repository?.pullRequest?.reviewThreads;
    if (Array.isArray(connection?.nodes)) connection.nodes.forEach(checkThread);
    return connection;
  }, maxPages);
}

/** The rows of all pages of a REST list, by the `Link` header. Each row holds the `required` keys. */
const restList = (client: GitHubClient, route: string, params: object, required: string[]): Promise<any[]> =>
  (client.paginate as any)(route, { ...params, per_page: 100 }, (response: { data: unknown }) => {
    if (!Array.isArray(response.data)) throw new Error("The answer of GitHub is not a list. Run the command again.");
    for (const row of response.data) for (const key of required) need(row, key);
    return response.data;
  });

/** The issue comments of an issue or pull request, as REST answers them. */
export const listAllIssueComments = (client: GitHubClient, { owner, repo, issue }: RepoTarget & { issue: number }) =>
  restList(client, "GET /repos/{owner}/{repo}/issues/{issue_number}/comments", { owner, repo, issue_number: issue }, ["user", "author_association", "body"]);

/** The reviews of a pull request, as REST answers them. */
export const listPullRequestReviews = (client: GitHubClient, { owner, repo, pr }: RepoTarget & { pr: number }) =>
  restList(client, "GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews", { owner, repo, pull_number: pr }, ["user", "author_association", "state", "body"]);
