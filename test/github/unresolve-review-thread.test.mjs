import assert from "node:assert/strict";
import { test } from "bun:test";
import { createGitHubClient } from "../../packages/core/src/github/ci-issue-transport.mts";
import { parseCliArgs, unresolveReviewThread } from "../../scripts/github/unresolve-review-thread.mts";
import { FAKE_GITHUB_ENV, fakeGitHubFetch } from "../_github-fake.mjs";

const target = { repo: "owner/repo", pr: 7, threadId: "T1" };

/** The thread read and the mutation go to a fake GitHub; `writes` holds the mutations. */
async function fakeRun({ isResolved = true, state = "OPEN", number = 7, nameWithOwner = "owner/repo", login = "copilot-pull-request-reviewer", reviewBody = "", answer = { id: "T1", isResolved: false }, read } = {}) {
  const writes = [];
  const node = {
    id: "T1", isResolved,
    pullRequest: { number, state, repository: { nameWithOwner } },
    comments: { nodes: [{ author: { login }, pullRequestReview: { body: reviewBody } }] },
  };
  const { fetch } = fakeGitHubFetch({
    "POST /graphql": (_url, { query }) => {
      if (query.startsWith("query ReviewThread(")) return read ?? { data: { node } };
      if (!query.includes("unresolveReviewThread")) return { data: { node: { id: "T1", isResolved: true } } };
      writes.push(query);
      return { data: { unresolveReviewThread: { thread: answer } } };
    },
  });
  const runtime = { env: FAKE_GITHUB_ENV, client: await createGitHubClient({ env: FAKE_GITHUB_ENV, fetch }) };
  return { runtime, writes };
}

const refusedRead = (type, message) => ({ data: { node: null }, errors: [{ type, path: ["node"], message }] });

test("unresolves a resolved Copilot thread and reports the new state", async () => {
  const { runtime, writes } = await fakeRun();
  assert.deepEqual(await unresolveReviewThread(target, { runtime }), { ok: true, threadId: "T1", isResolved: false });
  assert.equal(writes.length, 1);
});

test("a mutation response that leaves the thread resolved or null is refused", async () => {
  for (const answer of [{ id: "T1", isResolved: true }, null]) {
    const { runtime } = await fakeRun({ answer });
    await assert.rejects(unresolveReviewThread(target, { runtime }), /did not unresolve/);
  }
});

test("a null node and an unknown node id map to thread_not_on_pr", async () => {
  for (const read of [{ data: { node: null } }, refusedRead("NOT_FOUND", "Could not resolve to a node with the global id of 'T1'")]) {
    const { runtime, writes } = await fakeRun({ read });
    await assert.rejects(unresolveReviewThread(target, { runtime }), (e) => e.reason === "thread_not_on_pr");
    assert.deepEqual(writes, []);
  }
});

test("a refused permission and an answer without the node field stay errors and never mutate", async () => {
  for (const [read, message] of [
    [refusedRead("FORBIDDEN", "Resource not accessible by integration"), /Resource not accessible/],
    [{ data: {} }, /no node field for thread T1/],
  ]) {
    const { runtime, writes } = await fakeRun({ read });
    await assert.rejects(unresolveReviewThread(target, { runtime }), (e) => e.reason === undefined && message.test(e.message));
    assert.deepEqual(writes, []);
  }
});

test("unresolves a gate-review thread", async () => {
  const { runtime } = await fakeRun({ login: "mfittko", reviewBody: "<!-- dev-loops:gate-findings-review -->\nfindings" });
  assert.equal((await unresolveReviewThread(target, { runtime })).isResolved, false);
});

for (const [name, opts, reason, remedy] of [
  ["an unresolved thread", { isResolved: false }, "thread_not_resolved", /fixer/],
  ["a thread on another PR", { number: 8 }, "thread_not_on_pr", /capture-threads/],
  ["a thread on another repository with the same PR number", { nameWithOwner: "other/repo" }, "thread_not_on_pr", /capture-threads/],
  ["a closed PR", { state: "CLOSED" }, "pr_closed_or_merged", /follow-up issue/],
  ["a merged PR", { state: "MERGED" }, "pr_closed_or_merged", /follow-up issue/],
  ["a human-authored thread", { login: "someone" }, "thread_author_not_reviewer", /operator/],
]) {
  test(`refuses ${name} with ${reason} and never mutates`, async () => {
    const { runtime, writes } = await fakeRun(opts);
    await assert.rejects(unresolveReviewThread(target, { runtime }), (e) => e.reason === reason && remedy.test(e.message));
    assert.deepEqual(writes, []);
  });
}

test("a nameWithOwner that differs only in case is accepted", async () => {
  const { runtime } = await fakeRun({ nameWithOwner: "Owner/Repo" });
  assert.equal((await unresolveReviewThread(target, { runtime })).ok, true);
});

test("parseCliArgs trims a padded --repo and --thread-id", () => {
  const parsed = parseCliArgs(["--repo", " owner/repo ", "--pr", "7", "--thread-id", " T1 "]);
  assert.equal(parsed.repo, "owner/repo");
  assert.equal(parsed.threadId, "T1");
});
