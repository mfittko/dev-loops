/**
 * GraphQL reads that have no REST or `gh --json` form. Each returns the node or connection that its caller
 * reads; a failed or refused read is thrown. A result can hold comment text of every author.
 */

import type { GitHubClient } from "./client.ts";
import type { RepoTarget } from "./rest-reads.ts";

export const ISSUE_PARENT_QUERY = "query IssueParent($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){parent{number repository{nameWithOwner}}}}}";

/** The answer of the parent read of one issue, under `data`. */
export async function getIssueParent(client: GitHubClient, { owner, repo, number }: RepoTarget & { number: number }): Promise<{ data: any }> {
  return { data: await client.graphql(ISSUE_PARENT_QUERY, { owner, name: repo, number }) };
}

// shortcut: reads the last 100 comments only; a window with no results comment but older comments fails closed (changed), page the connection if that false positive becomes common.
const SPEC_CHANGE_FIELDS = "body lastEditedAt comments(last:100) { pageInfo { hasPreviousPage } nodes { body createdAt } }";
const SPEC_CHANGE_QUERY = `query SpecChangeFacts($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issueOrPullRequest(number:$number){
... on Issue { ${SPEC_CHANGE_FIELDS} }
... on PullRequest { ${SPEC_CHANGE_FIELDS} }
}}}`;

/** The body, its `lastEditedAt` and the last 100 comments of an issue or pull request. */
export async function getSpecChangeFacts(client: GitHubClient, { owner, repo, number }: RepoTarget & { number: number }): Promise<any> {
  const data: any = await client.graphql(SPEC_CHANGE_QUERY, { owner, name: repo, number });
  const node = data?.repository?.issueOrPullRequest;
  // An absent node would read as an issue with an empty body and no comments.
  if (!node) throw new Error(`GitHub answered no issue or pull request #${number}.`);
  return node;
}

const COMMIT_PULLS_QUERY = `query CommitPullRequests($owner:String!,$name:String!,$oid:String!,$after:String) {
  repository(owner:$owner,name:$name) {
    object(expression:$oid) {
      ... on Commit {
        associatedPullRequests(first:100,after:$after) {
          nodes { number state mergedAt baseRefName mergeCommit { oid } }
          pageInfo { hasNextPage endCursor }
        }
      }
    }
  }
}`;

/** One page of the pull requests of a commit, against any base branch. */
export async function listCommitPullRequests(client: GitHubClient, { owner, repo, oid, after }: RepoTarget & { oid: string; after: string | null }): Promise<any> {
  const data: any = await client.graphql(COMMIT_PULLS_QUERY, { owner, name: repo, oid, after });
  return data?.repository?.object?.associatedPullRequests;
}

const LINKED_PULL = "__typename ... on PullRequest { number state url repository { nameWithOwner } }";
const LINKED_NODES = `nodes { __typename
  ... on ConnectedEvent { createdAt subject { ${LINKED_PULL} } }
  ... on CrossReferencedEvent { createdAt willCloseTarget source { ${LINKED_PULL} } } }`;
const LINKED_ITEMS = "itemTypes:[CONNECTED_EVENT, CROSS_REFERENCED_EVENT]";

/** One page of the timeline events that link pull requests to one issue. */
export async function listIssuePullLinks(client: GitHubClient, { owner, repo, issue, after }: RepoTarget & { issue: number; after: string | null }): Promise<any> {
  const query = `query IssuePullLinks($owner:String!,$name:String!,$issue:Int!,$after:String){repository(owner:$owner,name:$name){issue(number:$issue){timelineItems(first:100,after:$after,${LINKED_ITEMS}){pageInfo{hasNextPage endCursor} ${LINKED_NODES}}}}}`;
  const data: any = await client.graphql(query, { owner, name: repo, issue, after });
  return data?.repository?.issue?.timelineItems;
}

/**
 * The first page of the same events for several issues, as `i<number>` keys. An issue that GitHub answers
 * with an error is missing; the other issues are still returned.
 */
export async function listIssuePullLinksBatch(client: GitHubClient, { owner, repo, issues }: RepoTarget & { issues: number[] }): Promise<Record<string, any> | undefined> {
  const aliases = issues.map((n) => `i${Number(n)}: issue(number:${Number(n)}) { timelineItems(first:100, ${LINKED_ITEMS}) { pageInfo { hasNextPage } ${LINKED_NODES} } }`);
  const query = `query IssuePullLinksBatch($owner:String!,$name:String!){repository(owner:$owner,name:$name){${aliases.join("\n")}}}`;
  try {
    const data: any = await client.graphql(query, { owner, name: repo });
    return data?.repository;
  } catch (error: any) {
    // GraphQL answers the good aliases beside the errors.
    const repository = error?.data?.repository;
    if (!repository || !error.errors?.every((entry: any) => entry.path?.[1])) throw error;
    // An error can null any field under an alias, so an errored issue is unanswered, never one without links.
    const unanswered = new Set(error.errors.map((entry: any) => entry.path[1]));
    return Object.fromEntries(Object.entries(repository).filter(([alias]) => !unanswered.has(alias)));
  }
}

const REVIEW_THREAD_QUERY = `query ReviewThread($id: ID!) { node(id: $id) { ... on PullRequestReviewThread {
  id isResolved
  pullRequest { number state repository { nameWithOwner } }
  comments(first: 1) { nodes { author { login } pullRequestReview { body } } }
} } }`;

const CLOSE_FACTS_QUERY = "query CloseFacts($owner:String!,$name:String!,$number:Int!){viewer{login} repository(owner:$owner,name:$name){defaultBranchRef{name} pullRequest(number:$number){state isCrossRepository headRef{name} timelineItems(last:1,itemTypes:[CLOSED_EVENT]){nodes{... on ClosedEvent{actor{login}}}}}}}";

/** The viewer, the default branch and the facts of one pull request that a close or reopen needs. */
export const getPullRequestCloseFacts = (client: GitHubClient, { owner, repo, number }: RepoTarget & { number: number }): Promise<any> =>
  client.graphql(CLOSE_FACTS_QUERY, { owner, name: repo, number });

const BRANCH_PULLS_QUERY = "query BranchPulls($owner:String!,$name:String!,$branch:String!){repository(owner:$owner,name:$name){asHead:pullRequests(states:OPEN,headRefName:$branch,first:1){totalCount} asBase:pullRequests(states:OPEN,baseRefName:$branch,first:1){totalCount} parent{upstream:pullRequests(states:OPEN,headRefName:$branch,first:1){totalCount}}}}";

/** The open pull requests that use a branch as head or base here, or as head in the parent repository. */
export async function countBranchPullRequests(client: GitHubClient, { owner, repo, branch }: RepoTarget & { branch: string }): Promise<number> {
  const { repository }: any = await client.graphql(BRANCH_PULLS_QUERY, { owner, name: repo, branch });
  return repository.asHead.totalCount + repository.asBase.totalCount + (repository.parent?.upstream?.totalCount ?? 0);
}

/** One review thread by its node id, with its first comment, or null when no such node exists. */
export async function getReviewThread(client: GitHubClient, { threadId }: { threadId: string }): Promise<any> {
  try {
    const data: any = await client.graphql(REVIEW_THREAD_QUERY, { id: threadId });
    // An answer without the field is not "no such thread".
    if (data?.node === undefined) throw new Error(`GitHub answered no node field for thread ${threadId}.`);
    return data.node;
  } catch (error: any) {
    if (error.name === "GraphqlResponseError" && error.errors.every((entry: any) => entry.type === "NOT_FOUND")) return null;
    throw error;
  }
}
