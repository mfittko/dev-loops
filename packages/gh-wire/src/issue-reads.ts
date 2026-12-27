/** Issue reads on Octokit, with the fields of `gh issue view --json` and `gh issue list --json`. */

import type { GitHubClient } from "./client.ts";
import { fieldTable, need, needList, PR_FIELDS } from "./pr-fields.ts";
import { allNodes, grouped, type RepoTarget } from "./rest-reads.ts";

const ISSUE_FIELDS = fieldTable("issue", {
  ...Object.fromEntries(
    ["assignees", "author", "body", "closed", "closedAt", "createdAt", "id", "labels", "milestone", "number", "state", "title", "updatedAt", "url"]
      .map((name) => [name, PR_FIELDS[name]]),
  ),
  comments: {
    select: "comments(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{id author{login} authorAssociation body createdAt includesCreatedEdit isMinimized minimizedReason reactionGroups{content users{totalCount}} url viewerDidAuthor}}",
    // `gh` prints a deleted author as an empty login, no reason as an empty text and only the reactions that were given.
    map: (value) => needList(value, "nodes").map((comment) => ({
      ...comment,
      author: { login: comment.author?.login ?? "" },
      minimizedReason: comment.minimizedReason ?? "",
      reactionGroups: needList(comment, "reactionGroups").filter((group) => group.users.totalCount > 0),
    })),
  },
});

/** One issue with the named fields. As with `gh issue view`, the number of a pull request reads that pull request. */
export async function getIssue(client: GitHubClient, { owner, repo, number, fields }: RepoTarget & { number: number; fields: string[] }): Promise<Record<string, unknown>> {
  const selection = ISSUE_FIELDS.select(fields);
  // The two types give `state` two GraphQL types, so the pull request answers it under an alias.
  const onPullRequest = fields.map((name) => (name === "state" ? "prState:state" : ISSUE_FIELDS.select([name]))).join(" ");
  const paged = fields.includes("comments");
  const query = `query($owner:String!,$name:String!,$number:Int!${paged ? ",$after:String" : ""}){repository(owner:$owner,name:$name){issue:issueOrPullRequest(number:$number){... on Issue{${selection}} ... on PullRequest{${onPullRequest}}}}}`;
  let node: any;
  const read = async (after: string | null) => {
    const data: any = await client.graphql(query, { owner, name: repo, number, ...(paged && { after }) });
    node = need(need(data, "repository"), "issue");
    if (node && "prState" in node) node = { ...node, state: node.prState };
  };
  if (!paged) await read(null);
  else {
    const nodes = await allNodes(async (after) => {
      await read(after);
      return need(node, "comments");
    }, "comments");
    node = { ...node, comments: { nodes } };
  }
  return ISSUE_FIELDS.map(node, fields);
}

const LIST_STATES = { open: ["OPEN"], closed: ["CLOSED"], all: ["OPEN", "CLOSED"] };

export interface IssueFilter {
  state?: "open" | "closed" | "all";
  search?: string;
  labels?: string[];
}

/**
 * At most `limit` issues with the named fields, newest first. As `gh issue list` does, a `search` or a label
 * uses the search of GitHub.
 */
export async function listIssues(
  client: GitHubClient,
  { owner, repo, state = "open", search, labels = [], fields, limit }: RepoTarget & IssueFilter & { fields: string[]; limit: number },
): Promise<Record<string, unknown>[]> {
  const selection = `pageInfo{hasNextPage endCursor} nodes{${ISSUE_FIELDS.select(fields)}}`;
  const searched = Boolean(search) || labels.length > 0;
  const query = searched
    ? `query($q:String!,$first:Int!,$after:String){search(type:ISSUE_ADVANCED,query:$q,first:$first,after:$after){${selection.replace("nodes{", "nodes{... on Issue{")}}}}`
    : `query($owner:String!,$name:String!,$first:Int!,$after:String,$states:[IssueState!]){repository(owner:$owner,name:$name){issues(first:$first,after:$after,states:$states,orderBy:{field:CREATED_AT,direction:DESC}){${selection}}}}`;
  const variables = searched
    ? {
      q: [
        search && grouped(search), ...labels.map((label) => `label:"${label.replace(/[\\"]/gu, "\\$&")}"`),
        `repo:${owner}/${repo}`, state === "all" ? "" : `state:${state}`, "type:issue",
      ].filter(Boolean).join(" "),
    }
    : { owner, name: repo, states: LIST_STATES[state] };
  const nodes = await allNodes(async (after, remaining) => {
    const data: any = await client.graphql(query, { ...variables, first: Math.min(100, remaining), after });
    return searched ? data?.search : data?.repository?.issues;
  }, "issues", limit);
  return nodes.map((node) => ISSUE_FIELDS.map(node, fields));
}
