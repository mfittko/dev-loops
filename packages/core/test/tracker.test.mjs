import assert from "node:assert/strict";
import { test } from "bun:test";
import { createGitHubClient } from "@dev-loops/gh-wire";

import { FAKE_GITHUB_ENV, fakeGitHubFetch } from "../../../test/_github-fake.mjs";
import { createTrackerAdapter } from "../src/tracker/adapter.mts";
import { createGithubTrackerAdapter } from "../src/tracker/github-adapter.mts";
import { resolveTrackerAdapter } from "../src/tracker/index.mts";

const STUB_IMPL = {
  getIssue: async () => ({ id: 1, title: "", body: "", url: "", state: "open", assignees: [] }),
};

test("createTrackerAdapter requires getIssue", () => {
  assert.throws(() => createTrackerAdapter({}), /missing required method "getIssue"/);
  assert.throws(() => createTrackerAdapter(null), /impl must be an object/);
  assert.throws(() => createTrackerAdapter("nope"), /impl must be an object/);
});

test("createTrackerAdapter freezes the result", () => {
  const adapter = createTrackerAdapter(STUB_IMPL);
  assert.throws(() => { adapter.getIssue = async () => ({}); }, TypeError);
});

// ── GitHub adapter (fake GitHub) ────────────────────────────────────────

test("github adapter getIssue maps the issue read", async () => {
  const found = { number: 42, title: "Fix the thing", body: "body text", url: "https://github.com/acme/widgets/issues/42", state: "OPEN", assignees: { nodes: [{ id: "U", login: "alice", name: "", databaseId: 1 }] } };
  const github = fakeGitHubFetch({ "POST /graphql": { data: { repository: { issue: found } } } });
  const client = await createGitHubClient({ env: FAKE_GITHUB_ENV, fetch: github.fetch });
  const adapter = createGithubTrackerAdapter({ env: FAKE_GITHUB_ENV, client });
  const issue = await adapter.getIssue({ repo: "acme/widgets", id: 42 });
  assert.deepEqual(issue, {
    id: 42,
    title: "Fix the thing",
    body: "body text",
    url: "https://github.com/acme/widgets/issues/42",
    state: "open",
    assignees: ["alice"],
  });
});

// ── Registry ─────────────────────────────────────────────────────────────

test("resolveTrackerAdapter defaults to the github provider", () => {
  const adapter = resolveTrackerAdapter({});
  assert.equal(typeof adapter.getIssue, "function");
});

test("resolveTrackerAdapter honors config.tracker.provider and fails closed on an unknown one", () => {
  const adapter = resolveTrackerAdapter({ tracker: { provider: "github" } });
  assert.equal(typeof adapter.getIssue, "function");
  assert.throws(
    () => resolveTrackerAdapter({ tracker: { provider: "jira" } }),
    /Unknown tracker\.provider "jira".*Registered: github/s,
  );
});

test("resolveTrackerAdapter's unknown-provider error lists whatever registry was actually passed (registered, not just built-in)", () => {
  const providers = { github: createGithubTrackerAdapter, jira: () => createTrackerAdapter(STUB_IMPL) };
  assert.throws(
    () => resolveTrackerAdapter({ tracker: { provider: "shortcut" } }, { providers }),
    /Unknown tracker\.provider "shortcut".*Registered: github, jira/s,
  );
});

test("resolveTrackerAdapter passes a provider only env, never ghCommand", () => {
  let received;
  const providers = {
    stub: (deps) => {
      received = deps;
      return createTrackerAdapter(STUB_IMPL);
    },
  };
  resolveTrackerAdapter({ tracker: { provider: "stub" } }, { env: { FOO: "bar" }, ghCommand: "gh", providers });
  assert.deepEqual(received, { env: { FOO: "bar" } });
});

test("resolveTrackerAdapter takes the effective config as a plain parameter (no global singleton)", () => {
  // Two independently-built configs resolve two independently-usable adapters;
  // nothing is cached/shared across the calls (the #1408 multi-tracker
  // design constraint).
  let calls = 0;
  const providers = {
    stub: () => {
      calls += 1;
      return createTrackerAdapter(STUB_IMPL);
    },
  };
  resolveTrackerAdapter({ tracker: { provider: "stub" } }, { providers });
  resolveTrackerAdapter({ tracker: { provider: "stub" } }, { providers });
  assert.equal(calls, 2);
});
