import assert from "node:assert/strict";
import { test } from "bun:test";
import { createGitHubClient } from "@dev-loops/gh-wire";

import { FAKE_GITHUB_ENV, fakeGitHubFetch, githubAnswer } from "../../../test/_github-fake.mjs";
import { listCommitRuns, readHeadCheckSuites, readHeadCi, readHeadWorkflowRuns, readJobLog, readPrChecks, readPrHead } from "../src/github/ci-reads.mts";

const COMMIT = "GET /repos/o/r/commits/abc";
const EMPTY = { [`${COMMIT}/check-runs`]: { check_runs: [] }, [`${COMMIT}/status`]: { statuses: [] } };
const runtime = async (routes) => {
  const github = fakeGitHubFetch(routes);
  return { requests: github.requests, env: FAKE_GITHUB_ENV, client: await createGitHubClient({ env: FAKE_GITHUB_ENV, fetch: github.fetch, retryBaseMs: 1, sleep: async () => {} }) };
};
const head = async (routes) => readHeadCi({ repo: "o/r", headSha: "abc" }, await runtime({ ...EMPTY, ...routes }));
const LIMITED = githubAnswer({ message: "API rate limit exceeded" }, 403);

test("readJobLog gives the download of the log a deadline", async () => {
  const realFetch = globalThis.fetch;
  let signal;
  globalThis.fetch = async (_address, options) => { signal = options.signal; return new Response("log"); };
  try {
    const client = { request: async () => ({ headers: { location: "https://logs.example/1" } }) };
    assert.equal(await readJobLog({ repo: "o/r", jobId: 1 }, { client }), "log");
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.ok(signal instanceof AbortSignal);
});

test("readHeadCi returns every check run and status of all pages", async () => {
  const first = Array.from({ length: 100 }, (_, id) => ({ id }));
  const statuses = [{ context: "gate-evidence", state: "failure" }];
  const read = await head({
    [`${COMMIT}/check-runs`]: (url) => ({ check_runs: url.searchParams.get("page") === "1" ? first : [{ id: 100 }] }),
    [`${COMMIT}/status`]: { statuses },
  });
  assert.equal(read.checkRuns.length, 101);
  assert.deepEqual(read.statuses, statuses);
});

test("readHeadCi and readHeadCheckSuites return null for a refused read, a page without a list and an unusable answer", async () => {
  const bad = [githubAnswer({ message: "Resource not accessible by personal access token" }, 403), githubAnswer({}), githubAnswer("<html></html>", 200, "text/html")];
  for (const answer of bad) {
    assert.deepEqual(await head({ [`${COMMIT}/check-runs`]: answer }), { checkRuns: null, statuses: [] });
    assert.deepEqual(await head({ [`${COMMIT}/status`]: answer }), { checkRuns: [], statuses: null });
    assert.equal(await readHeadCheckSuites({ repo: "o/r", headSha: "abc" }, await runtime({ [`${COMMIT}/check-suites`]: answer })), null);
  }
});

test("readHeadCi returns null for a list with fewer rows than its total_count", async () => {
  assert.deepEqual(await head({ [`${COMMIT}/check-runs`]: { total_count: 2, check_runs: [{ id: 1 }] } }), { checkRuns: null, statuses: [] });
  assert.deepEqual(await head({ [`${COMMIT}/status`]: { total_count: 1, statuses: [] } }), { checkRuns: [], statuses: null });
  assert.equal(await readHeadWorkflowRuns({ repo: "o/r", headSha: "abc" }, await runtime({ "GET /repos/o/r/actions/runs": { total_count: 2, workflow_runs: [{ name: "ci", status: "completed", conclusion: "success" }] } })), null);
});

test("readPrHead refuses a rollup page without pageInfo", async () => {
  await assert.rejects(prHead(pull({ nodes: [] })), /no pageInfo for checks/u);
});

test("readHeadCi throws a used-up rate limit", async () => {
  await assert.rejects(head({ [`${COMMIT}/check-runs`]: LIMITED }), { code: "RATE_LIMITED" });
});

const contexts = (nodes, endCursor = null) => ({ pageInfo: { hasNextPage: endCursor !== null, endCursor }, nodes });
const pull = (rollup, extra = {}) => ({ data: { repository: { pullRequest: { headRefOid: " abc ", commits: { nodes: [{ commit: { statusCheckRollup: rollup && { contexts: rollup } } }] }, ...extra } } } });
const prHead = async (graphql, rest) => readPrHead({ repo: "o/r", pr: 1 }, await runtime({ "POST /graphql": graphql, ...(rest && { "GET /repos/o/r/pulls/1": rest }) }));

test("readPrHead returns the rollup of all pages, and an empty list for a commit without checks", async () => {
  let sent;
  const paged = (_url, { query, variables }) => { sent = query; return pull(variables.after === null ? contexts([{ name: "a" }], "next") : contexts([{ context: "b" }])); };
  assert.deepEqual(await prHead(paged), { headSha: "abc", statusCheckRollup: [{ name: "a" }, { context: "b" }] });
  assert.equal(sent, "query($owner:String!,$name:String!,$pr:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$pr){headRefOid commits(last:1){nodes{commit{statusCheckRollup{contexts(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{__typename ... on CheckRun{name} ... on StatusContext{context}}}}}}}}}}");
  assert.deepEqual(await prHead(pull(null)), { headSha: "abc", statusCheckRollup: [] });
});

test("readPrHead returns a null rollup only after the REST fallback", async () => {
  const limited = githubAnswer({ errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] });
  assert.deepEqual(await prHead(limited, { head: { sha: "abc" } }), { headSha: "abc", statusCheckRollup: null });
  await assert.rejects(prHead(limited, LIMITED), { code: "RATE_LIMITED" });
});

test("readPrHead throws on a refused read and on a missing field or head", async () => {
  await assert.rejects(prHead(githubAnswer({ errors: [{ message: "Resource not accessible" }] })), /Resource not accessible/u);
  await assert.rejects(prHead({ data: { repository: { pullRequest: {} } } }), /no field headRefOid/u);
  await assert.rejects(prHead(pull(null, { headRefOid: "" })), /Missing required PR facts: headRefOid/u);
});

test("readPrChecks buckets each check, and of one name, workflow and event only the last started run counts", async () => {
  const run = (conclusion, startedAt, event = "pull_request", status = "COMPLETED") => ({
    __typename: "CheckRun", name: "verify", status, conclusion, startedAt, checkSuite: { workflowRun: { event, workflow: { name: "CI" } } },
  });
  const read = async (nodes) => readPrChecks({ repo: "o/r", pr: 7 }, await runtime({ "POST /graphql": pull(contexts(nodes)) }));
  assert.deepEqual(await read([
    run("CANCELLED", "2026-01-01T00:00:00Z"),
    run("SUCCESS", "2026-01-02T00:00:00Z"),
    run("FAILURE", "2026-01-01T00:00:00Z", "push"),
    run(null, "2026-01-01T00:00:00Z", "workflow_dispatch", "IN_PROGRESS"),
    { __typename: "StatusContext", context: "gate-evidence", state: "ERROR", createdAt: "2026-01-01T00:00:00Z" },
  ]), [
    { bucket: "pass", state: "SUCCESS", name: "verify", workflow: "CI" },
    { bucket: "fail", state: "FAILURE", name: "verify", workflow: "CI" },
    { bucket: "pending", state: "IN_PROGRESS", name: "verify", workflow: "CI" },
    { bucket: "fail", state: "ERROR", name: "gate-evidence", workflow: "" },
  ]);
});

test("listCommitRuns returns name, status and conclusion and refuses a run without one of them", async () => {
  const read = async (run) => listCommitRuns({ repo: "o/r", commit: "abc" }, await runtime({ "GET /repos/o/r/actions/runs": { workflow_runs: [run] } }));
  assert.deepEqual(await read({ name: "ci", status: "queued", conclusion: null, id: 1 }), [{ name: "ci", status: "queued", conclusion: "" }]);
  await assert.rejects(read({ name: "ci", conclusion: null }), /no field status/u);
});
