import assert from "node:assert/strict";
import { test } from "bun:test";
import { createGitHubClient } from "../../packages/core/src/github/ci-issue-transport.mts";
import { parseCliArgs, unresolveReviewThread } from "../../scripts/github/unresolve-review-thread.mts";
import { FAKE_GITHUB_ENV, fakeGitHubFetch } from "../_github-fake.mjs";

const target = { repo: "owner/repo", pr: 7, threadId: "T1" };

/** The thread read goes through `run`; the mutation goes to a fake GitHub, which records it. */
async function fakeRun({ isResolved = true, state = "OPEN", number = 7, nameWithOwner = "owner/repo", login = "copilot-pull-request-reviewer", reviewBody = "", answer = { id: "T1", isResolved: false } } = {}) {
  const run = async () => JSON.stringify({ data: { node: {
    id: "T1", isResolved,
    pullRequest: { number, state, repository: { nameWithOwner } },
    comments: { nodes: [{ author: { login }, pullRequestReview: { body: reviewBody } }] },
  } } });
  const { fetch, requests } = fakeGitHubFetch({
    "POST /graphql": (_url, { query }) => ({ data: query.includes("unresolveReviewThread") ? { unresolveReviewThread: { thread: answer } } : { node: { id: "T1", isResolved: true } } }),
  });
  const runtime = { env: FAKE_GITHUB_ENV, client: await createGitHubClient({ env: FAKE_GITHUB_ENV, fetch }) };
  return { run, runtime, requests };
}

test("unresolves a resolved Copilot thread and reports the new state", async () => {
  const { run, runtime, requests } = await fakeRun();
  assert.deepEqual(await unresolveReviewThread(target, { run, runtime }), { ok: true, threadId: "T1", isResolved: false });
  assert.equal(requests.length, 1);
});

test("a mutation response that leaves the thread resolved or null is refused", async () => {
  for (const answer of [{ id: "T1", isResolved: true }, null]) {
    const { run, runtime } = await fakeRun({ answer });
    await assert.rejects(unresolveReviewThread(target, { run, runtime }), /did not unresolve/);
  }
});

test("a null node maps to thread_not_on_pr", async () => {
  const run = async () => JSON.stringify({ data: { node: null } });
  await assert.rejects(unresolveReviewThread(target, { run }), (e) => e.reason === "thread_not_on_pr");
});

test("a gh 'Could not resolve to a node' failure maps to thread_not_on_pr", async () => {
  const run = async () => { throw Object.assign(new Error("exit 1"), { stderr: "Could not resolve to a node with the global id of 'T1'" }); };
  await assert.rejects(unresolveReviewThread(target, { run }), (e) => e.reason === "thread_not_on_pr");
});

test("a CLOSED PR is refused with pr_closed_or_merged", async () => {
  const { run } = await fakeRun({ state: "CLOSED" });
  await assert.rejects(unresolveReviewThread(target, { run }), (e) => e.reason === "pr_closed_or_merged");
});

test("malformed gh JSON names the thread id", async () => {
  await assert.rejects(unresolveReviewThread(target, { run: async () => "not json" }), /Malformed gh JSON for thread T1/);
});

test("unresolves a gate-review thread", async () => {
  const { run, runtime } = await fakeRun({ login: "mfittko", reviewBody: "<!-- dev-loops:gate-findings-review -->\nfindings" });
  assert.equal((await unresolveReviewThread(target, { run, runtime })).isResolved, false);
});

for (const [name, opts, reason, remedy] of [
  ["an unresolved thread", { isResolved: false }, "thread_not_resolved", /fixer/],
  ["a thread on another PR", { number: 8 }, "thread_not_on_pr", /capture-threads/],
  ["a thread on another repository with the same PR number", { nameWithOwner: "other/repo" }, "thread_not_on_pr", /capture-threads/],
  ["a closed PR", { state: "MERGED" }, "pr_closed_or_merged", /follow-up issue/],
  ["a human-authored thread", { login: "someone" }, "thread_author_not_reviewer", /operator/],
]) {
  test(`refuses ${name} with ${reason} and never mutates`, async () => {
    const { run, runtime, requests } = await fakeRun(opts);
    await assert.rejects(unresolveReviewThread(target, { run, runtime }), (e) => e.reason === reason && remedy.test(e.message));
    assert.deepEqual(requests, []);
  });
}

test("a nameWithOwner that differs only in case is accepted", async () => {
  const { run, runtime } = await fakeRun({ nameWithOwner: "Owner/Repo" });
  assert.equal((await unresolveReviewThread(target, { run, runtime })).ok, true);
});

test("parseCliArgs trims a padded --repo and --thread-id", () => {
  const parsed = parseCliArgs(["--repo", " owner/repo ", "--pr", "7", "--thread-id", " T1 "]);
  assert.equal(parsed.repo, "owner/repo");
  assert.equal(parsed.threadId, "T1");
});
