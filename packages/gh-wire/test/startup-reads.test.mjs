// The reads of startup, run inspection and the viewer: a missing field, a second page and a refused permission.
import assert from "node:assert/strict";
import { test } from "bun:test";

import * as wire from "../src/index.ts";
import { FAKE_GITHUB_ENV, fakeGitHubFetch, githubAnswer } from "../../../test/_github-fake.mjs";

async function open(routes) {
  const github = fakeGitHubFetch(routes);
  return { github, client: await wire.createGitHubClient({ env: FAKE_GITHUB_ENV, fetch: github.fetch, retryBaseMs: 1 }) };
}

const row = (number, extra = {}) => ({
  number, title: `PR ${number}`, repository_url: "https://api.github.com/repos/o/r", updated_at: "2026-01-01T00:00:00Z", state: "open", ...extra,
});

test("the pull request search reads a second page and maps the fields of gh search prs", async () => {
  const { github, client } = await open({
    "GET /search/issues": (url) => ({ items: url.searchParams.get("page") === "1" ? Array.from({ length: 100 }, (_, i) => row(i + 1)) : [row(101, { state: "closed", draft: true, pull_request: { merged_at: "2026-01-01T00:00:00Z" } })] }),
  });
  const rows = await wire.searchPullRequests(client, { qualifiers: ["assignee:@me", "state:open"], limit: 101 });
  assert.equal(rows.length, 101);
  assert.deepEqual(rows[100], { number: 101, title: "PR 101", repository: { nameWithOwner: "o/r" }, updatedAt: "2026-01-01T00:00:00Z", state: "merged", isDraft: true });
  const sent = new URL(`http://x${github.requests[0].split(" ")[1]}`).searchParams;
  assert.equal(sent.get("q"), "assignee:@me state:open type:pr");
  assert.equal(sent.get("sort"), "updated");
});

test("a search row without a title and a refused search are errors", async () => {
  const missing = await open({ "GET /search/issues": { items: [{ number: 1 }] } });
  await assert.rejects(wire.searchPullRequests(missing.client, { qualifiers: [], limit: 5 }), /title/);
  const refused = await open({ "GET /search/issues": githubAnswer({ message: "Resource not accessible" }, 403) });
  await assert.rejects(wire.searchPullRequests(refused.client, { qualifiers: [], limit: 5 }), /Resource not accessible/);
});

test("the linked pull requests of several issues keep the answered issues beside an errored one", async () => {
  const { client } = await open({ "POST /graphql": { data: { repository: { i1: { timelineItems: { pageInfo: { hasNextPage: false }, nodes: [] } }, i2: null } }, errors: [{ message: "Could not resolve", path: ["repository", "i2"] }] } });
  const repository = await wire.listIssuePullLinksBatch(client, { owner: "o", repo: "r", issues: [1, 2] });
  assert.equal("i2" in repository, false);
  assert.deepEqual(repository.i1.timelineItems.nodes, []);
});

test("the linked pull request batch leaves out an issue with a nulled field", async () => {
  const items = (nodes) => ({ timelineItems: { pageInfo: { hasNextPage: false }, nodes } });
  const { client } = await open({ "POST /graphql": { data: { repository: { i1: items([null]), i2: items([]) } }, errors: [{ message: "Resource not accessible", path: ["repository", "i1", "timelineItems", "nodes", 0] }] } });
  assert.deepEqual(Object.keys(await wire.listIssuePullLinksBatch(client, { owner: "o", repo: "r", issues: [1, 2] })), ["i2"]);
});

test("a malformed GH_HOST and an unusable token are configuration refusals, a missing login is none", async () => {
  const refusalOf = (env) => wire.createGitHubClient({ env }).then(() => assert.fail("no refusal"), (error) => error);
  assert.equal(wire.isConfigRefusal(await refusalOf({ GH_HOST: "bad host" })), true);
  assert.equal(wire.isConfigRefusal(await refusalOf({ GH_TOKEN: "a b" })), true);
  const noLogin = await refusalOf({ PATH: "/nonexistent" });
  assert.match(noLogin.message, /gh program was not found/);
  assert.equal(wire.isConfigRefusal(noLogin), false);
});

test("a refused spec-change read and an answer without the node are errors", async () => {
  const refused = await open({ "POST /graphql": { data: null, errors: [{ message: "Resource not accessible" }] } });
  await assert.rejects(wire.getSpecChangeFacts(refused.client, { owner: "o", repo: "r", number: 1 }), /Resource not accessible/);
  const empty = await open({ "POST /graphql": { data: { repository: { issueOrPullRequest: null } } } });
  await assert.rejects(wire.getSpecChangeFacts(empty.client, { owner: "o", repo: "r", number: 1 }), /no issue or pull request #1/);
});

test("an incomplete pull request search keeps its rows", async () => {
  const { client } = await open({ "GET /search/issues": { incomplete_results: true, items: [row(1)] } });
  assert.equal((await wire.searchPullRequests(client, { qualifiers: [], limit: 5 })).length, 1);
});
