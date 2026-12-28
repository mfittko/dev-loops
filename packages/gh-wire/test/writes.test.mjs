// Each write against a stubbed `fetch` that answers by route. No request leaves this machine.
import assert from "node:assert/strict";
import { test } from "bun:test";

import * as wire from "../src/index.ts";

const env = { GH_TOKEN: "local-token" };
const at = { owner: "o", repo: "r" };
const one = { ...at, number: 7 };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** `routes` maps `"METHOD /path"` or a GraphQL operation word to an answer. `LOST` ends the connection. */
const LOST = Symbol("lost");
async function github(routes) {
  const sent = [];
  const fetch = async (address, { method, body }) => {
    const url = new URL(address);
    const request = body ? JSON.parse(body) : undefined;
    const graphql = url.pathname === "/graphql";
    const key = graphql ? Object.keys(routes).find((word) => !word.includes(" ") && request.query.includes(word)) : `${method} ${url.pathname}`;
    if (graphql ? /^\s*mutation/u.test(request.query) : method !== "GET") sent.push(graphql ? key : `${key} ${JSON.stringify(request ?? {})}`);
    if (!Object.hasOwn(routes, key)) return json({ message: `no route ${key}` }, 404);
    const answer = routes[key];
    if (answer === LOST) throw new TypeError("connection lost");
    return Object.defineProperty(answer instanceof Response ? answer.clone() : json(answer), "url", { value: url.href });
  };
  return { sent, client: await wire.createGitHubClient({ env, fetch, retryBaseMs: 1, sleep: async () => assert.fail("no wait") }) };
}

const state = (value, extra = {}) => ({ data: { repository: { issueOrPullRequest: { id: "N", ...value, ...extra } } } });
const thread = (isResolved) => ({ data: { node: { id: "T", isResolved } } });
const draft = (isDraft) => ({ data: { repository: { pullRequest: { id: "N", isDraft } } } });

// name, write, the route of the write, the routes of the reads, and the result after a lost answer.
const LOST_WRITES = [
  ["createIssue", (c) => wire.createIssue(c, { ...at, title: "t", body: "b" }), "POST /repos/o/r/issues", {}, "unknown"],
  ["createIssueComment", (c) => wire.createIssueComment(c, { ...one, body: "b" }), "POST /repos/o/r/issues/7/comments", {}, "unknown"],
  ["replyToReviewComment", (c) => wire.replyToReviewComment(c, { ...one, commentId: 3, body: "b" }), "POST /repos/o/r/pulls/7/comments/3/replies", {}, "unknown"],
  ["createPullRequest", (c) => wire.createPullRequest(c, { ...at, title: "t", body: "b", head: "h", base: "main", draft: true }), "POST /repos/o/r/pulls", {}, "unknown"],
  ["createMilestone", (c) => wire.createMilestone(c, { ...at, title: "v1" }), "POST /repos/o/r/milestones", {}, "unknown"],
  ["rerunWorkflowRun", (c) => wire.rerunWorkflowRun(c, { ...at, runId: 5, failedOnly: true }), "POST /repos/o/r/actions/runs/5/rerun-failed-jobs", {}, "unknown"],
  ["reorderSubIssue", (c) => wire.reorderSubIssue(c, { ...one, subIssueId: 9, afterId: 8 }), "PATCH /repos/o/r/issues/7/sub_issues/priority", {}, "unknown"],
  ["editIssue", (c) => wire.editIssue(c, { ...one, body: "b\n" }), "PATCH /repos/o/r/issues/7", { "GET /repos/o/r/issues/7": { body: "b\r\n" } }, "confirmed"],
  ["editPullRequest", (c) => wire.editPullRequest(c, { ...one, title: "t" }), "PATCH /repos/o/r/pulls/7", { PullRequestView: { data: { repository: { pullRequest: { title: "t" } } } } }, "confirmed"],
  ["updateIssueComment", (c) => wire.updateIssueComment(c, { ...at, commentId: 3, body: "b" }), "PATCH /repos/o/r/issues/comments/3", { "GET /repos/o/r/issues/comments/3": { body: "b", html_url: "https://x/c" } }, "confirmed"],
  ["updateMilestone", (c) => wire.updateMilestone(c, { ...one, dueOn: "2026-12-31T00:00:00Z" }), "PATCH /repos/o/r/milestones/7", { "GET /repos/o/r/milestones/7": { number: 7, title: "v1", html_url: "u", due_on: "2026-12-31T08:00:00Z" } }, "confirmed"],
  ["mergePullRequest", (c) => wire.mergePullRequest(c, { ...one, method: "squash", sha: "abc" }), "PUT /repos/o/r/pulls/7/merge", { "GET /repos/o/r/pulls/7": { merged: true, merge_commit_sha: "def", head: { sha: "abc" } } }, "confirmed"],
  ["addSubIssue", (c) => wire.addSubIssue(c, { ...one, subIssueId: 9 }), "POST /repos/o/r/issues/7/sub_issues", { "GET /repos/o/r/issues/7/sub_issues": [{ id: 9 }] }, "confirmed"],
  ["removeSubIssue", (c) => wire.removeSubIssue(c, { ...one, subIssueId: 9 }), "DELETE /repos/o/r/issues/7/sub_issue", { "GET /repos/o/r/issues/7/sub_issues": [] }, "confirmed"],
];

for (const [name, run, route, reads, result] of LOST_WRITES) {
  test(`${name}: a lost answer is ${result}, and the write is sent once`, async () => {
    const { client, sent } = await github({ ...reads, [route]: LOST });
    assert.equal((await run(client)).result, result);
    assert.equal(sent.length, 1);
  });
}

// The state writes read first, so their second read sees the state after the lost write.
for (const [name, run, mutation, read, before, after] of [
  ["setIssueState", (c) => wire.setIssueState(c, { ...one, state: "closed" }), "PATCH /repos/o/r/issues/7", "WriteState", state({ state: "OPEN" }), state({ state: "CLOSED" })],
  ["setPullRequestState", (c) => wire.setPullRequestState(c, { ...one, state: "open" }), "PATCH /repos/o/r/pulls/7", "WriteState", state({ prState: "CLOSED" }), state({ prState: "OPEN" })],
  ["markPullRequestReady", (c) => wire.markPullRequestReady(c, one), "markPullRequestReadyForReview", "WriteState", state({ prState: "OPEN", isDraft: true }), state({ prState: "OPEN", isDraft: false })],
  ["convertPullRequestToDraft", (c) => wire.convertPullRequestToDraft(c, one), "convertPullRequestToDraft", "isDraft", draft(false), draft(true)],
  ["resolveReviewThread", (c) => wire.resolveReviewThread(c, { threadId: "T" }), "resolveReviewThread", "node(", null, thread(true)],
  ["unresolveReviewThread", (c) => wire.unresolveReviewThread(c, { threadId: "T" }), "unresolveReviewThread", "node(", null, thread(false)],
]) {
  test(`${name}: a lost answer is confirmed by the second read, else unknown`, async () => {
    for (const [seen, result] of [[after, "confirmed"], [before ?? thread(name !== "resolveReviewThread"), "unknown"]]) {
      let reads = 0;
      const routes = { [mutation]: LOST };
      Object.defineProperty(routes, read, { enumerable: true, get: () => (reads++ === 0 && before ? json(before) : json(seen)) });
      const { client, sent } = await github(routes);
      const outcome = await run(client);
      assert.equal(outcome.result, result, outcome.error?.message);
      assert.equal(sent.length, 1);
    }
  });
}

test("a state that already holds sends no write", async () => {
  for (const [run, current] of [
    [(c) => wire.setIssueState(c, { ...one, state: "closed" }), state({ state: "CLOSED" })],
    [(c) => wire.markPullRequestReady(c, one), state({ prState: "OPEN", isDraft: false })],
  ]) {
    const { client, sent } = await github({ WriteState: current });
    assert.equal((await run(client)).result, "already satisfied");
    assert.deepEqual(sent, []);
  }
});

test("each rejected write has a typed reason", async () => {
  for (const [status, body, reason] of [
    [404, { message: "Not Found" }, "not found"],
    [422, { message: "Validation Failed", errors: [{ code: "already_exists" }] }, "already exists"],
    [403, { message: "Resource not accessible" }, "blocked by policy"],
    [405, { message: "Merge is blocked" }, "blocked by policy"],
    [409, { message: "Head branch was modified" }, "conflict"],
    [422, { message: "Validation Failed" }, "invalid"],
  ]) {
    const { client } = await github({ "POST /repos/o/r/milestones": json(body, status) });
    const outcome = await wire.createMilestone(client, { ...at, title: "v1" });
    assert.deepEqual([outcome.result, outcome.reason], ["rejected", reason], JSON.stringify(body));
  }
});

test("an unknown label, assignee or milestone is refused before any write", async () => {
  const known = { "GET /repos/o/r/labels/bug": {}, "GET /repos/o/r/milestones": [] };
  for (const fields of [{ addLabels: ["rogue"] }, { addLabels: ["bug"], addAssignees: ["nobody"] }, { milestone: "v9" }]) {
    const { client, sent } = await github(known);
    for (const outcome of [await wire.editIssue(client, { ...one, title: "t", ...fields }), await wire.editPullRequest(client, { ...one, title: "t", ...fields })]) {
      assert.deepEqual([outcome.result, outcome.reason], ["rejected", "not found"]);
    }
    assert.deepEqual(sent, []);
  }
});

test("an edit sends its parts in order, and a failure after the first one is partial", async () => {
  const { client, sent } = await github({
    "GET /repos/o/r/labels/bug": {},
    "GET /user": { login: "me" },
    "GET /repos/o/r/assignees/me": {},
    "PATCH /repos/o/r/issues/7": {},
    "POST /repos/o/r/issues/7/assignees": {},
    "POST /repos/o/r/issues/7/labels": json({ message: "Forbidden" }, 403),
  });
  const outcome = await wire.editIssue(client, { ...one, title: "t", addAssignees: ["@me"], addLabels: ["bug"] });
  assert.deepEqual([outcome.result, outcome.reason, outcome.applied], ["partial", "blocked by policy", ["title", "add-assignee"]]);
  assert.deepEqual(sent, [
    'PATCH /repos/o/r/issues/7 {"title":"t"}',
    'POST /repos/o/r/issues/7/assignees {"assignees":["me"]}',
    'POST /repos/o/r/issues/7/labels {"labels":["bug"]}',
  ]);
  assert.throws(() => wire.unwrapWrite(outcome, "edit failed", "Read it."), (error) => error.reason === "blocked by policy" && /after edits were applied: title, add-assignee: Forbidden/.test(error.message));
});

test("an unknown write names the read as its recovery", async () => {
  const { client } = await github({ "POST /repos/o/r/issues/7/comments": LOST });
  const outcome = await wire.createIssueComment(client, { ...one, body: "b" });
  assert.throws(() => wire.unwrapWrite(outcome, "comment failed", "Read the comments."), { reason: "unknown", unconfirmed: true, recovery: "Read the comments." });
});
