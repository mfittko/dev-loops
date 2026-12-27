import assert from "node:assert/strict";
import { test } from "bun:test";
import { createGitHubClient } from "@dev-loops/gh-wire";

import { FAKE_GITHUB_ENV, fakeGitHubFetch, githubAnswer } from "../../../test/_github-fake.mjs";
import { listIssues } from "../src/github/issue-ops.mjs";
import { readIssueList, viewIssue } from "../src/github/issue-reads.mjs";

const runtime = async (graphql) => {
  const github = fakeGitHubFetch({ "POST /graphql": graphql });
  return { env: FAKE_GITHUB_ENV, client: await createGitHubClient({ env: FAKE_GITHUB_ENV, fetch: github.fetch, retryBaseMs: 1 }) };
};
const page = (nodes, endCursor = null) => ({ pageInfo: { hasNextPage: endCursor !== null, endCursor }, nodes });
const listed = (nodes, endCursor) => ({ data: { repository: { issues: page(nodes, endCursor) } } });
const node = (number, extra = {}) => ({ number, title: "t", state: "OPEN", labels: { nodes: [] }, ...extra });
const viewed = (issue) => ({ data: { repository: { issue } } });

test("readIssueList reads a second page, and listIssues drops an entry without a title text", async () => {
  const graphql = (_url, { variables }) => (variables.after === null
    ? listed([node(1, { title: null, labels: { nodes: [{ id: "L", name: "a", description: null, color: "c" }] } })], "next")
    : listed([node(2)]));
  const entries = await readIssueList({ repo: "o/r" }, await runtime(graphql));
  assert.deepEqual(entries[0].labels, [{ id: "L", name: "a", description: "", color: "c" }]);
  assert.deepEqual((await listIssues({ repo: "o/r" }, await runtime(graphql))).issues.map((issue) => issue.number), [2]);
});

test("readIssueList searches when a label or a search term is given", async () => {
  let sent;
  let text;
  const graphql = (_url, { query, variables }) => { sent = variables; text = query; return { data: { search: page([node(1)]) } }; };
  await readIssueList({ repo: "o/r", state: "closed", search: "slug", labels: ['a "b"'], limit: 5 }, await runtime(graphql));
  assert.deepEqual(sent, { q: '( slug ) label:"a \\"b\\"" repo:o/r state:closed type:issue', first: 5, after: null });
  assert.equal(text, "query($q:String!,$first:Int!,$after:String){search(type:ISSUE_ADVANCED,query:$q,first:$first,after:$after){pageInfo{hasNextPage endCursor} nodes{... on Issue{number title state labels(first:100){nodes{id name description color}}}}}}");
});

test("readIssueList lists the open issues of the repository, newest first", async () => {
  let text;
  await readIssueList({ repo: "o/r" }, await runtime((_url, { query }) => { text = query; return listed([]); }));
  assert.equal(text, "query($owner:String!,$name:String!,$first:Int!,$after:String,$states:[IssueState!]){repository(owner:$owner,name:$name){issues(first:$first,after:$after,states:$states,orderBy:{field:CREATED_AT,direction:DESC}){pageInfo{hasNextPage endCursor} nodes{number title state labels(first:100){nodes{id name description color}}}}}}");
});

test("viewIssue reads all comment pages in the shape of gh", async () => {
  const comment = (id) => ({ id, author: null, authorAssociation: "NONE", body: "b", createdAt: "c", includesCreatedEdit: false, isMinimized: false, minimizedReason: null, reactionGroups: [{ content: "EYES", users: { totalCount: 0 } }], url: "u", viewerDidAuthor: false });
  const graphql = (_url, { variables }) => viewed({ state: "OPEN", comments: variables.after === null ? page([comment("1")], "next") : page([comment("2")]) });
  const { issue } = await viewIssue({ repo: "o/r", issue: 1, fields: "state,comments" }, await runtime(graphql));
  assert.deepEqual(issue.comments.map((entry) => entry.id), ["1", "2"]);
  assert.deepEqual({ author: issue.comments[0].author, reason: issue.comments[0].minimizedReason, reactions: issue.comments[0].reactionGroups }, { author: { login: "" }, reason: "", reactions: [] });
});

test("viewIssue maps the aliased state of a pull request number", async () => {
  const { issue } = await viewIssue({ repo: "o/r", issue: 1, fields: "number,state" }, await runtime(viewed({ number: 1, prState: "MERGED" })));
  assert.deepEqual(issue, { number: 1, state: "MERGED" });
});

test("viewIssue refuses an unknown field, a missing field and a refused permission", async () => {
  await assert.rejects(viewIssue({ repo: "o/r", issue: 1, fields: "reviews" }, await runtime(viewed({}))), /Unknown issue field: reviews\. Available fields: assignees, /u);
  await assert.rejects(viewIssue({ repo: "o/r", issue: 1, fields: "body" }, await runtime(viewed({}))), /no field body/u);
  await assert.rejects(viewIssue({ repo: "o/r", issue: 1, fields: "body" }, await runtime(githubAnswer({ message: "Resource not accessible" }, 403))), /Resource not accessible/u);
});
