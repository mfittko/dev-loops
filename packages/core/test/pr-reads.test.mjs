import assert from "node:assert/strict";
import { test } from "bun:test";

import { fetchGithubReviewThreadsPayload } from "../../../scripts/github/capture-review-threads.mjs";
import { fetchAllReviewThreadsWithSkips } from "../../../scripts/github/list-review-threads.mjs";
import { readReviewThreads } from "../src/github/pr-reads.mjs";
import { parseReviewThreads } from "../src/github/review-threads.mjs";

const TARGET = { repo: "o/r", pr: 1 };
const payload = (nodes, pageInfo = { hasNextPage: false }) => ({ data: { repository: { pullRequest: { reviewThreads: { nodes, pageInfo } } } } });
const answer = (body) => async () => ({ code: 0, stdout: JSON.stringify(body), stderr: "" });

test("readReviewThreads returns an untrusted author's text, and both thread readers' filters drop it", async () => {
  const thread = {
    id: "T1",
    comments: {
      pageInfo: { hasNextPage: true },
      nodes: [{ databaseId: 1, body: "stranger text", authorAssociation: "NONE", viewerDidAuthor: false, author: { login: "stranger", __typename: "User" } }],
    },
  };
  const runChild = answer(payload([thread]));
  const nodes = await readReviewThreads(TARGET, { query: "q", maxPages: 1, readPage: (p) => ({ ...p.data.repository.pullRequest.reviewThreads, hasNextPage: false }), env: {}, runChild });
  assert.deepEqual(nodes, [thread]);

  const listed = await fetchAllReviewThreadsWithSkips(TARGET, { env: {}, runChild });
  const parsed = parseReviewThreads(await fetchGithubReviewThreadsPayload(TARGET, { env: {}, runChild }));
  for (const result of [listed, parsed]) assert.equal(JSON.stringify(result).includes("stranger text"), false);
});

test("a null node list gives an empty listing and an error in the capture", async () => {
  const runChild = answer(payload(null));
  assert.deepEqual(await fetchAllReviewThreadsWithSkips(TARGET, { env: {}, runChild }), { threads: [], skipped: [] });
  await assert.rejects(fetchGithubReviewThreadsPayload(TARGET, { env: {}, runChild }), /Could not find review threads in payload/);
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
