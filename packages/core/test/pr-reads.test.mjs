import assert from "node:assert/strict";
import { test } from "bun:test";
import { createGitHubClient } from "@dev-loops/gh-wire";

import { FAKE_GITHUB_ENV, fakeGitHubFetch, githubAnswer } from "../../../test/_github-fake.mjs";
import { viewPr } from "../src/github/pr-reads.mjs";
import { fetchGithubReviewThreadsPayload } from "../../../scripts/github/capture-review-threads.mjs";
import { fetchAllReviewThreadsWithSkips } from "../../../scripts/github/list-review-threads.mjs";
import { readReviewThreads } from "../src/github/pr-reads.mjs";
import { parseReviewThreads } from "../src/github/review-threads.mjs";

const TARGET = { repo: "o/r", pr: 1 };
const payload = (nodes, pageInfo = { hasNextPage: false }) => ({ data: { repository: { pullRequest: { reviewThreads: { nodes, pageInfo } } } } });
const answer = (body) => async () => ({ code: 0, stdout: JSON.stringify(body), stderr: "" });

const view = async (fields, graphql) => {
  const github = fakeGitHubFetch({ "POST /graphql": graphql });
  const client = await createGitHubClient({ env: FAKE_GITHUB_ENV, fetch: github.fetch, retryBaseMs: 1 });
  return (await viewPr({ ...TARGET, fields }, { env: FAKE_GITHUB_ENV, client })).pr;
};
const pullAnswer = (pullRequest) => ({ data: { repository: { pullRequest } } });
const rollupPage = (nodes, endCursor = null, headRefOid = "abc") => pullAnswer({
  headRefOid,
  commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { pageInfo: { hasNextPage: endCursor !== null, endCursor }, nodes } } } }] },
});
const run1 = { __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: null, startedAt: "s", completedAt: null, detailsUrl: "u", checkSuite: { workflowRun: null } };
const status2 = { __typename: "StatusContext", context: "gate", state: "SUCCESS", targetUrl: null, createdAt: "c" };
const twoPages = (secondHead) => (_url, { variables }) => (variables.after === null ? rollupPage([run1], "next") : rollupPage([status2], null, secondHead));

test("viewPr reads a second page of the checks in the shape of gh, and refuses a head that moved between pages", async () => {
  assert.deepEqual(await view("headRefOid,statusCheckRollup", twoPages("abc")), {
    headRefOid: "abc",
    statusCheckRollup: [
      { __typename: "CheckRun", completedAt: "0001-01-01T00:00:00Z", conclusion: "", detailsUrl: "u", name: "ci", startedAt: "s", status: "COMPLETED", workflowName: "" },
      { __typename: "StatusContext", context: "gate", startedAt: "c", state: "SUCCESS", targetUrl: "" },
    ],
  });
  await assert.rejects(view("statusCheckRollup", twoPages("def")), /head of pull request #1 moved/u);
});

test("viewPr refuses a head that moved between the checks and the other fields", async () => {
  const graphql = (head) => (_url, { query }) => (query.startsWith("query PullRequestView(") ? pullAnswer({ headRefOid: head, body: "b" }) : rollupPage([]));
  assert.deepEqual(await view("body,statusCheckRollup", graphql("abc")), { body: "b", statusCheckRollup: [] });
  await assert.rejects(view("body,statusCheckRollup", graphql("def")), /head of pull request #1 moved/u);
});

test("viewPr rejects when its signal aborts during a read that never answers, and refuses a signal for a gh field", async () => {
  const client = { graphql: () => new Promise(() => {}) };
  await assert.rejects(viewPr({ ...TARGET, fields: "body" }, { client, signal: AbortSignal.timeout(50) }), { name: "TimeoutError" });
  await assert.rejects(viewPr({ ...TARGET, fields: "comments" }, { signal: AbortSignal.timeout(50) }), /no signal for a field that gh reads \(comments\)/u);
});

test("viewPr refuses a missing field, a refused permission and a cut list of closing issues", async () => {
  await assert.rejects(view("body", () => pullAnswer({})), /no field body/u);
  await assert.rejects(view("statusCheckRollup", () => rollupPage([{ __typename: "CheckRun", name: "ci" }])), /no field completedAt/u);
  await assert.rejects(view("body", () => githubAnswer({ message: "Resource not accessible" }, 403)), /Resource not accessible/u);
  await assert.rejects(view("body", () => ({ data: { repository: { pullRequest: { body: "b" } } }, errors: [{ message: "Resource not accessible" }] })), /Resource not accessible/u);
  const cut = () => pullAnswer({ closingIssuesReferences: { pageInfo: { hasNextPage: true }, nodes: [] } });
  await assert.rejects(view("closingIssuesReferences", cut), /more than 100 issues/u);
});

test("readReviewThreads returns an untrusted author's text, and both thread readers' filters drop it", async () => {
  const thread = {
    id: "T1",
    comments: {
      pageInfo: { hasNextPage: true },
      nodes: [{ databaseId: 1, body: "stranger text", authorAssociation: "NONE", viewerDidAuthor: false, author: { login: "stranger", __typename: "User" } }],
    },
  };
  const runChild = answer(payload([thread]));
  const nodes = await readReviewThreads(TARGET, { query: "q", maxPages: 1, env: {}, runChild });
  assert.deepEqual(nodes, [thread]);

  const listed = await fetchAllReviewThreadsWithSkips(TARGET, { env: {}, runChild });
  const parsed = parseReviewThreads(await fetchGithubReviewThreadsPayload(TARGET, { env: {}, runChild }));
  for (const result of [listed, parsed]) assert.equal(JSON.stringify(result).includes("stranger text"), false);
});

test("without gh the capture reads all pages through the fallback and the listing fails", async () => {
  let calls = 0;
  const runChild = async () => { calls += 1; throw Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" }); };
  const pages = [payload([{ id: "T1" }], { hasNextPage: true, endCursor: "c1" }), payload([{ id: "T2" }])];
  const variables = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    variables.push(JSON.parse(init.body).variables);
    return { ok: true, json: async () => pages[variables.length - 1] };
  };
  try {
    const nodes = await fetchGithubReviewThreadsPayload(TARGET, { env: { GH_TOKEN: "t" }, runChild });
    assert.deepEqual(nodes.map((n) => n.id), ["T1", "T2"]);
    assert.deepEqual(variables.map((v) => v.after), [null, "c1"]);
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
  await assert.rejects(fetchAllReviewThreadsWithSkips(TARGET, { env: {}, runChild }), /ENOENT/);
});
