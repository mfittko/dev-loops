// Each write against a stubbed `fetch` that answers by route. No request leaves this machine.
import assert from "node:assert/strict";
import { beforeEach, describe, test } from "bun:test";

import * as wire from "../src/index.ts";

// No pacing: the requests reach no network, and real slots would push the longer cases past the test timeout.
beforeEach(() => {
  wire.resetThrottleCache();
  wire.configureGhThrottle({ loadIntervalMs: () => 0 });
});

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
  ["createPullRequest", (c) => wire.createPullRequest(c, { ...at, title: "t", body: "b", head: "h", base: "main", draft: true }), "POST /repos/o/r/pulls", { "GET /repos/o/r/pulls": [{ number: 8, html_url: "u", title: "t", body: "b", draft: true }] }, "confirmed"],
  ["createPullRequest with another title open", (c) => wire.createPullRequest(c, { ...at, title: "t", body: "b", head: "h", base: "main", draft: true }), "POST /repos/o/r/pulls", { "GET /repos/o/r/pulls": [{ number: 8, html_url: "u", title: "other", body: "b", draft: true }] }, "unknown"],
  ["createPendingReview", (c) => wire.createPendingReview(c, { ...one, commit_id: "abc", body: "b", comments: [] }), "POST /repos/o/r/pulls/7/reviews", {}, "unknown"],
  ["createMilestone", (c) => wire.createMilestone(c, { ...at, title: "v1" }), "POST /repos/o/r/milestones", { "GET /repos/o/r/milestones": [{ number: 2, title: "v1", html_url: "u" }] }, "confirmed"],
  ["rerunWorkflowRun", (c) => wire.rerunWorkflowRun(c, { ...at, runId: 5, failedOnly: true }), "POST /repos/o/r/actions/runs/5/rerun-failed-jobs", {}, "unknown"],
  ["reorderSubIssue after", (c) => wire.reorderSubIssue(c, { ...one, subIssueId: 9, afterId: 8 }), "PATCH /repos/o/r/issues/7/sub_issues/priority", { "GET /repos/o/r/issues/7/sub_issues": [{ id: 8 }, { id: 9 }] }, "confirmed"],
  ["reorderSubIssue before", (c) => wire.reorderSubIssue(c, { ...one, subIssueId: 9, beforeId: 8 }), "PATCH /repos/o/r/issues/7/sub_issues/priority", { "GET /repos/o/r/issues/7/sub_issues": [{ id: 8 }, { id: 9 }] }, "unknown"],
  ["editIssue", (c) => wire.editIssue(c, { ...one, body: "b\n" }), "PATCH /repos/o/r/issues/7", { "GET /repos/o/r/issues/7": { body: "b\r\n" } }, "confirmed"],
  ["editPullRequest", (c) => wire.editPullRequest(c, { ...one, title: "t" }), "PATCH /repos/o/r/pulls/7", { PullRequestView: { data: { repository: { pullRequest: { title: "t" } } } } }, "confirmed"],
  ["updateIssueComment", (c) => wire.updateIssueComment(c, { ...at, commentId: 3, body: "b" }), "PATCH /repos/o/r/issues/comments/3", { "GET /repos/o/r/issues/comments/3": { body: "b", html_url: "https://x/c" } }, "confirmed"],
  ["updateMilestone", (c) => wire.updateMilestone(c, { ...one, dueOn: "2026-12-31T00:00:00Z" }), "PATCH /repos/o/r/milestones/7", { "GET /repos/o/r/milestones/7": { number: 7, title: "v1", html_url: "u", due_on: "2026-12-31T08:00:00Z" } }, "confirmed"],
  ["mergePullRequest", (c) => wire.mergePullRequest(c, { ...one, method: "squash", sha: "abc" }), "PUT /repos/o/r/pulls/7/merge", { "GET /repos/o/r/pulls/7": { merged: true, merge_commit_sha: "def", head: { sha: "abc" } } }, "confirmed"],
  ["addSubIssue", (c) => wire.addSubIssue(c, { ...one, subIssueId: 9 }), "POST /repos/o/r/issues/7/sub_issues", { "GET /repos/o/r/issues/7/sub_issues": [{ id: 9 }] }, "confirmed"],
  ["removeSubIssue", (c) => wire.removeSubIssue(c, { ...one, subIssueId: 9 }), "DELETE /repos/o/r/issues/7/sub_issue", { "GET /repos/o/r/issues/7/sub_issues": [] }, "confirmed"],
  ["editIssue add-assignee", (c) => wire.editIssue(c, { ...one, addAssignees: ["Me"] }), "POST /repos/o/r/issues/7/assignees", { "GET /repos/o/r/assignees/Me": {}, "GET /repos/o/r/issues/7": { assignees: [{ login: "me" }] } }, "confirmed"],
  ["editIssue remove-assignee", (c) => wire.editIssue(c, { ...one, removeAssignees: ["me"] }), "DELETE /repos/o/r/issues/7/assignees", { "GET /repos/o/r/issues/7": { assignees: [] } }, "confirmed"],
  ["editIssue add-label", (c) => wire.editIssue(c, { ...one, addLabels: ["Bug"] }), "POST /repos/o/r/issues/7/labels", { "GET /repos/o/r/labels/Bug": {}, "GET /repos/o/r/issues/7": { labels: [{ name: "bug" }] } }, "confirmed"],
  ["editIssue remove-label", (c) => wire.editIssue(c, { ...one, removeLabels: ["bug"] }), "DELETE /repos/o/r/issues/7/labels/bug", { "GET /repos/o/r/labels/bug": {}, "GET /repos/o/r/issues/7": { labels: [] } }, "confirmed"],
  ["editPullRequest milestone", (c) => wire.editPullRequest(c, { ...one, milestone: "v1" }), "PATCH /repos/o/r/issues/7", { "GET /repos/o/r/milestones": [{ title: "v1", number: 2 }], "GET /repos/o/r/issues/7": { milestone: { number: 2 } } }, "confirmed"],
  ["requestReviewers", (c) => wire.requestReviewers(c, { ...one, reviewers: ["me"] }), "POST /repos/o/r/pulls/7/requested_reviewers", {}, "unknown"],
  ["removeReviewers", (c) => wire.removeReviewers(c, { ...one, reviewers: ["me"] }), "DELETE /repos/o/r/pulls/7/requested_reviewers", {}, "unknown"],
  ["createLabel", (c) => wire.createLabel(c, { ...at, name: "bug", color: "D73A4A" }), "POST /repos/o/r/labels", { "GET /repos/o/r/labels/bug": { color: "d73a4a" } }, "confirmed"],
  ["deleteBranch", (c) => wire.deleteBranch(c, { ...at, branch: "b" }), "DELETE /repos/o/r/git/refs/heads/b", {}, "confirmed"],
  ["deleteBranch that stays", (c) => wire.deleteBranch(c, { ...at, branch: "b" }), "DELETE /repos/o/r/git/refs/heads/b", { "GET /repos/o/r/git/ref/heads/b": {} }, "unknown"],
  ["createGist", (c) => wire.createGist(c, { description: "d", filename: "f", content: "c" }), "POST /gists", {}, "unknown"],
  ["deleteGist", (c) => wire.deleteGist(c, { gistId: "g" }), "DELETE /gists/g", {}, "confirmed"],
  ["deleteGist that stays", (c) => wire.deleteGist(c, { gistId: "g" }), "DELETE /gists/g", { "GET /gists/g": {} }, "unknown"],
];

for (const [name, run, route, reads, result] of LOST_WRITES) {
  test(`${name}: a lost answer is ${result}, and the write is sent once`, async () => {
    const { client, sent } = await github({ ...reads, [route]: LOST });
    assert.equal((await run(client)).result, result);
    assert.equal(sent.length, 1);
  });
}

test("the read back of a lost create filters by the owner-qualified head and the base", async () => {
  for (const [head, filter] of [["feature", "o:feature"], ["bob:feature", "bob:feature"]]) {
    const queries = [];
    const fetch = async (address, { method }) => {
      const url = new URL(address);
      if (method !== "GET") throw new TypeError("connection lost");
      queries.push([url.searchParams.get("head"), url.searchParams.get("base")]);
      return Object.defineProperty(json([]), "url", { value: url.href });
    };
    const client = await wire.createGitHubClient({ env, fetch, retryBaseMs: 1, sleep: async () => assert.fail("no wait") });
    await wire.createPullRequest(client, { ...at, title: "t", body: "b", head, base: "main", draft: true });
    assert.deepEqual(queries, [[filter, "main"]]);
  }
});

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

// `gh pr merge --<method> --match-head-commit` sent no title or message and deleted no branch.
test("a merge sends only the method and the head, so GitHub keeps its default commit text and the branch", async () => {
  for (const method of ["merge", "squash", "rebase"]) {
    const { client, sent } = await github({ "PUT /repos/o/r/pulls/7/merge": { sha: "def" } });
    assert.equal((await wire.mergePullRequest(client, { ...one, method, sha: "abc" })).result, "confirmed");
    assert.deepEqual(sent, [`PUT /repos/o/r/pulls/7/merge ${JSON.stringify({ merge_method: method, sha: "abc" })}`]);
  }
});

test("each rejected write has a typed reason", async () => {
  for (const [status, body, reason] of [
    [404, { message: "Not Found" }, "not found"],
    [422, { message: "Validation Failed", errors: [{ code: "already_exists" }] }, "already exists"],
    [403, { message: "Resource not accessible" }, "blocked by policy"],
    [405, { message: "Merge is blocked" }, "blocked by policy"],
    [405, { message: "Base branch was modified. Review and try the merge again." }, "conflict"],
    [409, { message: "Head branch was modified" }, "conflict"],
    [422, { message: "Validation Failed" }, "invalid"],
  ]) {
    const { client } = await github({ "POST /repos/o/r/milestones": json(body, status) });
    const outcome = await wire.createMilestone(client, { ...at, title: "v1" });
    assert.deepEqual([outcome.result, outcome.reason], ["rejected", reason], JSON.stringify(body));
  }
});

test("a reviewer who cannot be requested is rejected as not requestable", async () => {
  const { client } = await github({ "POST /repos/o/r/pulls/7/requested_reviewers": json({ message: "Reviews may only be requested from collaborators." }, 422) });
  const outcome = await wire.requestReviewers(client, { ...one, reviewers: ["x"] });
  assert.deepEqual([outcome.result, outcome.reason], ["rejected", "not requestable"]);
});

test("an unknown label, assignee or milestone is refused before any write", async () => {
  const known = { "GET /repos/o/r/labels/bug": {}, "GET /repos/o/r/milestones": [] };
  // A name that would change the request path is refused too.
  const paths = ["", ".", ".."].flatMap((name) => [[{ removeLabels: [name] }, "invalid"], [{ addLabels: [name] }, "invalid"], [{ addAssignees: [name] }, "invalid"]]);
  for (const [fields, reason] of [[{ addLabels: ["rogue"] }, "not found"], [{ addLabels: ["bug"], addAssignees: ["nobody"] }, "not found"], [{ milestone: "v9" }, "not found"], ...paths]) {
    const { client, sent } = await github(known);
    for (const outcome of [await wire.editIssue(client, { ...one, title: "t", ...fields }), await wire.editPullRequest(client, { ...one, title: "t", ...fields })]) {
      assert.deepEqual([outcome.result, outcome.reason], ["rejected", reason], JSON.stringify(fields));
    }
    assert.deepEqual(sent, []);
  }
  for (const name of ["", ".", ".."]) {
    const { client, sent } = await github(known);
    const outcome = await wire.createLabel(client, { ...at, name, color: "d73a4a", force: true });
    assert.deepEqual([outcome.result, outcome.reason, sent], ["rejected", "invalid", []], JSON.stringify(name));
  }
});

test("an edit sends its parts in order, and a failure after the first one is partial", async () => {
  const { client, sent } = await github({
    "GET /repos/o/r/labels/bug": {},
    "GET /user": { login: "me" },
    "GET /repos/o/r/assignees/me": {},
    "PATCH /repos/o/r/issues/7": {},
    "POST /repos/o/r/issues/7/assignees": { assignees: [{ login: "me" }] },
    "POST /repos/o/r/issues/7/labels": json({ message: "Forbidden" }, 403),
  });
  const outcome = await wire.editIssue(client, { ...one, title: "t", addAssignees: ["@me"], addLabels: ["bug"] });
  assert.deepEqual([outcome.result, outcome.reason, outcome.applied, outcome.missing], ["partial", "blocked by policy", ["title", "add-assignee"], ["add-label"]]);
  assert.deepEqual(sent, [
    'PATCH /repos/o/r/issues/7 {"title":"t"}',
    'POST /repos/o/r/issues/7/assignees {"assignees":["me"]}',
    'POST /repos/o/r/issues/7/labels {"labels":["bug"]}',
  ]);
  assert.throws(() => wire.unwrapWrite(outcome, "edit failed", "Read it."), (error) => error.writeReason === "blocked by policy" && !("reason" in error) && !("unconfirmed" in error)
    && error.recovery === "Read it." && error.applied.join() === "title,add-assignee" && error.missing.join() === "add-label" && /after edits were applied: title, add-assignee: Forbidden.*\. Not applied: add-label\. Read it\.$/su.test(error.message));

  // A lost answer after a landed part stays unknown and names that part.
  const lost = await github({ "GET /repos/o/r/labels/bug": {}, "PATCH /repos/o/r/issues/7": {}, "POST /repos/o/r/issues/7/labels": LOST });
  const open = await wire.editIssue(lost.client, { ...one, title: "t", addLabels: ["bug"] });
  assert.deepEqual([open.result, open.reason, open.applied], ["unknown", "unknown", ["title"]]);
  assert.throws(() => wire.unwrapWrite(open, "edit failed", "Read it."), (error) => error.result === "unknown" && error.unconfirmed && error.recovery === "Read it." && error.applied.join() === "title");

  // The unsent steps are not applied either.
  const early = await github({ "GET /repos/o/r/labels/bug": {}, "GET /repos/o/r/labels/v1.0": {}, "PATCH /repos/o/r/issues/7": {}, "DELETE /repos/o/r/issues/7/labels/bug": json({ message: "Forbidden" }, 403) });
  assert.deepEqual((await wire.editIssue(early.client, { ...one, title: "t", removeLabels: ["bug", "v1.0"] })).missing, ["remove-label bug", "remove-label v1.0"]);

  const removal = await github({
    "GET /repos/o/r/labels/bug": {},
    "GET /repos/o/r/labels/v1.0": {},
    "DELETE /repos/o/r/issues/7/labels/bug": [{ name: "v1.0" }],
    "DELETE /repos/o/r/issues/7/labels/v1.0": json({ message: "Forbidden" }, 403),
  });
  const removed = await wire.editIssue(removal.client, { ...one, removeLabels: ["bug", "v1.0"] });
  assert.deepEqual([removed.result, removed.applied], ["partial", ["remove-label bug"]]);
});

describe("a write answer without a requested field needs evidence", () => {
  const reads = {
    "GET /repos/o/r/labels/bug": {}, "GET /repos/o/r/assignees/me": {}, "GET /repos/o/r/milestones": [{ title: "v1", number: 2 }],
    "GET /user": { login: "alice" }, "GET /repos/o/r/assignees/alice": {},
  };
  const issue = { number: 8, html_url: "https://x/8", labels: [{ name: "bug" }], assignees: [{ login: "alice" }], milestone: { number: 2 } };
  const fields = { milestone: "v1", labels: ["bug"], assignees: ["@me"] };
  for (const [dropped, named] of [[{ labels: [] }, "label bug"], [{ assignees: [] }, "assignee @me"], [{ milestone: null }, "milestone"]]) {
    test(`create reports a dropped ${named}`, async () => {
      const { client, sent } = await github({ ...reads, "POST /repos/o/r/issues": { ...issue, ...dropped } });
      const outcome = await wire.createIssue(client, { ...at, title: "t", body: "b", ...fields });
      assert.deepEqual([outcome.result, outcome.applied, outcome.missing, outcome.error.message], ["partial", ["issue https://x/8"], [named], `GitHub did not apply: ${named}`]);
      assert.equal(sent.length, 1);
    });
  }
  for (const answer of [{ number: 8, html_url: "https://x/8" }, { ...issue, assignees: [{}] }, { ...issue, milestone: {} }]) {
    test(`create keeps the issue URL when metadata is unknown: ${JSON.stringify(answer)}`, async () => {
      const { client, sent } = await github({ ...reads, "POST /repos/o/r/issues": answer });
      const outcome = await wire.createIssue(client, { ...at, title: "t", body: "b", ...fields });
      assert.deepEqual([outcome.result, outcome.reason, outcome.applied, outcome.missing], ["unknown", "unknown", ["issue https://x/8"], undefined]);
      assert.equal(sent.length, 1);
    });
  }
  for (const [edit, route, answer, result, applied, readBack] of [
    [{ addLabels: ["bug"] }, "POST /repos/o/r/issues/7/labels", [], "rejected"],
    [{ addAssignees: ["me"] }, "POST /repos/o/r/issues/7/assignees", { assignees: [] }, "rejected"],
    [{ removeAssignees: ["@me"] }, "DELETE /repos/o/r/issues/7/assignees", { assignees: [{ login: "alice" }] }, "rejected"],
    [{ removeLabels: ["bug"] }, "DELETE /repos/o/r/issues/7/labels/bug", [{ name: "bug" }], "rejected"],
    [{ milestone: "v1" }, "PATCH /repos/o/r/issues/7", { milestone: null }, "rejected"],
    [{ title: "t", milestone: "v1" }, "PATCH /repos/o/r/issues/7", { milestone: null }, "partial", ["title"]],
    [{ addAssignees: ["@me"] }, "POST /repos/o/r/issues/7/assignees", {}, "confirmed", undefined, { assignees: [{ login: "alice" }] }],
    [{ addAssignees: ["me"] }, "POST /repos/o/r/issues/7/assignees", { assignees: [{ login: "me" }, {}] }, "unknown", undefined, {}],
    [{ removeAssignees: ["me"] }, "DELETE /repos/o/r/issues/7/assignees", LOST, "unknown", undefined, {}],
    [{ removeAssignees: ["me"] }, "DELETE /repos/o/r/issues/7/assignees", { assignees: [{}] }, "confirmed", undefined, { assignees: [] }],
    [{ addLabels: ["bug"] }, "POST /repos/o/r/issues/7/labels", [{}], "unknown", undefined, { labels: null }],
    [{ removeLabels: ["bug"] }, "DELETE /repos/o/r/issues/7/labels/bug", null, "confirmed", undefined, { labels: [] }],
    [{ removeLabels: ["bug"] }, "DELETE /repos/o/r/issues/7/labels/bug", LOST, "unknown", undefined, { labels: null }],
    [{ milestone: "" }, "PATCH /repos/o/r/issues/7", { milestone: {} }, "confirmed", undefined, { milestone: null }],
    [{ milestone: "" }, "PATCH /repos/o/r/issues/7", LOST, "unknown", undefined, {}],
    [{ milestone: "v1" }, "PATCH /repos/o/r/issues/7", {}, "confirmed", undefined, { milestone: { number: 2 } }],
    [{ title: "t", milestone: "v1" }, "PATCH /repos/o/r/issues/7", { title: "t" }, "unknown", ["title"], { title: "t", milestone: {} }],
  ]) {
    // Only the issue edit sends title and milestone in the same PATCH.
    for (const run of edit.title ? [wire.editIssue] : [wire.editIssue, wire.editPullRequest]) {
      test(`${run.name} ${JSON.stringify(edit)}: ${JSON.stringify(answer) ?? "lost"} is ${result}`, async () => {
        let checks = 0;
        const { client, sent } = await github({ ...reads, [route]: answer, get "GET /repos/o/r/issues/7"() { checks++; return readBack; } });
        const outcome = await run(client, { ...one, ...edit });
        const reason = result === "confirmed" ? undefined : result === "unknown" ? "unknown" : "blocked by policy";
        assert.deepEqual([outcome.result, outcome.reason, outcome.applied], [result, reason, applied]);
        if (result === "rejected" && edit.removeAssignees) assert.equal(outcome.error.message, "GitHub did not apply: remove-assignee @me");
        assert.deepEqual(outcome.missing, result === "partial" ? ["milestone"] : undefined);
        assert.equal(outcome.readBack, result === "confirmed" ? true : undefined);
        assert.equal(checks, readBack ? 1 : 0);
        assert.equal(sent.length, 1);
      });
    }
  }
});

test("a throw after a first part keeps the applied names", async () => {
  const { client } = await github({ "GET /repos/o/r/labels/bug": {}, "PATCH /repos/o/r/issues/7": {} });
  const request = client.request;
  const limited = Object.assign(new Error("limit"), { code: "RATE_LIMITED" });
  client.request = (route, params) => (route.startsWith("POST ") ? Promise.reject(limited) : request(route, params));
  await assert.rejects(wire.editIssue(client, { ...one, title: "t", addLabels: ["bug"] }), (error) => error === limited && error.message === "limit (edits applied before: title)" && error.applied.join() === "title");
});

for (const name of ["@copilot", "copilot-swe-agent"]) {
  test(`${name} assigns the Copilot bot, and only where GitHub lists it as assignable`, async () => {
    const route = "POST /repos/o/r/issues/7/assignees";
    const actors = (...logins) => ({ data: { repository: { suggestedActors: { nodes: logins.map((login) => ({ login })), pageInfo: { hasNextPage: false } } } } });
    const listed = { suggestedActors: actors("me", "copilot-swe-agent") };
    for (const [assignees, result] of [[[{ login: "Copilot" }], "confirmed"], [[], "rejected"]]) {
      const { client, sent } = await github({ ...listed, [route]: { assignees } });
      assert.equal((await wire.editIssue(client, { ...one, addAssignees: [name] })).result, result);
      assert.deepEqual(sent, [`${route} {"assignees":["copilot-swe-agent[bot]"]}`]);
    }
    for (const [login, applied, missing] of [["alice", "@me", name], ["Copilot", name, "@me"]]) {
      const both = await github({ ...listed, "GET /user": { login: "alice" }, "GET /repos/o/r/assignees/alice": {}, [route]: { assignees: [{ login }] } });
      const some = await wire.editPullRequest(both.client, { ...one, addAssignees: ["@me", name] });
      assert.deepEqual(both.sent, [`${route} {"assignees":["alice","copilot-swe-agent[bot]"]}`]);
      assert.deepEqual([some.result, some.reason, some.applied, some.missing], ["partial", "blocked by policy", [`add-assignee ${applied}`], [`add-assignee ${missing}`]]);
    }
    const absent = await github({ suggestedActors: actors("me") });
    for (const outcome of [await wire.createIssue(absent.client, { ...at, title: "t", body: "b", assignees: [name] }), await wire.editIssue(absent.client, { ...one, title: "t", addAssignees: [name] })]) {
      assert.deepEqual([outcome.result, outcome.reason], ["rejected", "blocked by policy"]);
    }
    assert.deepEqual(absent.sent, []);
    const { client } = await github({ ...listed, "POST /repos/o/r/issues": { number: 8, html_url: "https://x/8", assignees: [] } });
    const created = await wire.createIssue(client, { ...at, title: "t", body: "b", assignees: [name] });
    assert.deepEqual([created.result, created.applied], ["partial", ["issue https://x/8"]]);
  });
}

test("a refused read before a write is rejected, and a missing repository is named", async () => {
  const missing = { data: { repository: { issueOrPullRequest: null, pullRequest: null } }, errors: [{ type: "NOT_FOUND", path: ["repository", "pullRequest"], message: "Could not resolve to a PullRequest" }] };
  for (const [word, run] of [
    ["WriteState", (c) => wire.setPullRequestState(c, { ...one, state: "closed" })],
    ["WriteState", (c) => wire.markPullRequestReady(c, one)],
    ["isDraft", (c) => wire.convertPullRequestToDraft(c, one)],
  ]) {
    const { client, sent } = await github({ [word]: missing });
    const outcome = await run(client);
    assert.deepEqual([outcome.result, outcome.reason, sent], ["rejected", "not found", []]);
  }
  const { client } = await github({});
  const outcome = await wire.editIssue(client, { ...one, addLabels: ["bug"] });
  assert.equal(outcome.error.message, "repository o/r not found");
});

test("a merged pull request keeps its state, and a closed or merged one does not become ready", async () => {
  for (const [run, current] of [
    [(c) => wire.setPullRequestState(c, { ...one, state: "closed" }), state({ prState: "MERGED" })],
    [(c) => wire.markPullRequestReady(c, one), state({ prState: "CLOSED", isDraft: true })],
    [(c) => wire.markPullRequestReady(c, one), state({ prState: "MERGED", isDraft: false })],
  ]) {
    const { client, sent } = await github({ WriteState: current });
    assert.deepEqual([(await run(client)).reason, sent], ["invalid", []]);
  }
});

test("removing a label that the issue does not carry is confirmed", async () => {
  const routes = { "GET /repos/o/r/labels/bug": {} };
  for (const [issue, result] of [[{ "GET /repos/o/r/issues/7": {} }, "confirmed"], [{}, "rejected"]]) {
    const { client } = await github({ ...routes, ...issue });
    assert.equal((await wire.editIssue(client, { ...one, removeLabels: ["bug"] })).result, result);
  }
});

test("an answer without the data of the write is unknown", async () => {
  for (const [route, run] of [
    ["POST /repos/o/r/pulls", (c) => wire.createPullRequest(c, { ...at, title: "t", body: "b", head: "h", base: "main", draft: true })],
    ["PUT /repos/o/r/pulls/7/merge", (c) => wire.mergePullRequest(c, { ...one, method: "squash", sha: "abc" })],
    ["POST /repos/o/r/milestones", (c) => wire.createMilestone(c, { ...at, title: "v1" })],
  ]) {
    const { client } = await github({ [route]: {} });
    assert.equal((await run(client)).result, "unknown", route);
  }
});

test("an unknown write names the read as its recovery", async () => {
  const { client } = await github({ "POST /repos/o/r/issues/7/comments": LOST });
  const outcome = await wire.createIssueComment(client, { ...one, body: "b" });
  assert.throws(() => wire.unwrapWrite(outcome, "comment failed", "Read the comments."), { writeReason: "unknown", unconfirmed: true, recovery: "Read the comments.", message: /connection lost\. Read the comments\.$/u });
});

test("a reviewer or team that cannot be requested is refused while the names are resolved", async () => {
  // The team `o/core` exists, so only the shape refuses its longer forms.
  for (const name of ["stranger", "other/core", "o/absent", "o/..", "o/core/typo", "o/core/"]) {
    const { client, sent } = await github({ "GET /orgs/o/teams/core": {} });
    const outcome = await wire.resolvePullRequestNames(client, at, { reviewers: [name] });
    assert.deepEqual([outcome.result, outcome.reason, sent], ["rejected", "not requestable", []], name);
  }
});

test("a project title resolves to the open project, and a closed one alone is not found", async () => {
  const rows = (...nodes) => ({ data: { user: { projectsV2: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } });
  const closed = { id: "P1", title: "Queue", closed: true };
  for (const [nodes, expected] of [[[closed, { id: "P2", title: "Queue", closed: false }], ["P2"]], [[closed], undefined]]) {
    const { client } = await github({ "GET /repos/o/r": { owner: { type: "User" } }, projectsV2: rows(...nodes) });
    assert.deepEqual((await wire.resolvePullRequestNames(client, at, { projects: ["queue"] })).projectIds, expected);
  }
});

test("a team of the owner is requested by its bare slug, and a team of another organization sends nothing", async () => {
  const route = "POST /repos/o/r/pulls/7/requested_reviewers";
  const { client, sent } = await github({ [route]: {} });
  assert.equal((await wire.requestReviewers(client, { ...one, reviewers: ["me", "o/core"] })).result, "confirmed");
  for (const name of ["other/core", "o/core/typo", "o/core/"]) {
    assert.equal((await wire.requestReviewers(client, { ...one, reviewers: [name] })).reason, "not requestable", name);
  }
  assert.deepEqual(sent, [`${route} {"reviewers":["me"],"team_reviewers":["core"]}`]);
});
