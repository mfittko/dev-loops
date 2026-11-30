import assert from "node:assert/strict";
import { describe, test } from "bun:test";

import {
  remediationToIssuePayload,
  createRemediationIssue,
} from "../src/debt/remediation-to-issue.mjs";

const uuid = (n) => `00000000-0000-4000-a000-${String(n).padStart(12, "0")}`;

function buildValidItem(overrides = {}) {
  return {
    kind: "remediation_item",
    findingId: "550e8400-e29b-41d4-a716-446655440000",
    title: "Fix spaghetti in auth",
    description: "Refactor login handler to use strategy pattern.",
    acceptanceCriteria: [
      "Extract auth strategies into separate functions",
      "No regression in login test suite",
      "Maintain >= 90% coverage",
    ],
    score: 85,
    primaryFilePath: "src/auth/login.mjs",
    filePaths: ["src/auth/login.mjs"],
    signalIds: [uuid(1), uuid(2)],
    sourceType: "debt_pipeline",
    createdAt: "2024-06-03T12:00:00Z",
    updatedAt: "2024-06-03T12:00:00Z",
    ...overrides,
  };
}

describe("remediationToIssuePayload", () => {
  test("produces title, body, and labels", () => {
    const item = buildValidItem();
    const payload = remediationToIssuePayload(item);

    assert.ok(payload.title.includes("spaghetti"));
    assert.ok(payload.body.includes("## Remediation Item"));
    assert.ok(payload.body.includes("**Finding ID:** 550e8400"));
    assert.ok(payload.body.includes("**Score:** 85"));
    assert.ok(payload.body.includes("### Acceptance Criteria"));
    assert.ok(payload.body.includes("1. Extract auth strategies"));
    assert.ok(payload.body.includes("2. No regression"));
    assert.ok(payload.body.includes("3. Maintain >= 90% coverage"));
    assert.deepEqual(payload.labels, ["workflow"]);
  });

  test("N/A shown when no primaryFilePath", () => {
    const item = buildValidItem({ primaryFilePath: undefined });
    const payload = remediationToIssuePayload(item);
    assert.ok(payload.body.includes("**Primary file:** N/A"));
  });

  test("signal count shown in source section", () => {
    const item = buildValidItem({ signalIds: [uuid(1), uuid(2), uuid(3)] });
    const payload = remediationToIssuePayload(item);
    assert.ok(payload.body.includes("3 signal(s)"));
  });

  test("throws on invalid input (schema rejection)", () => {
    assert.throws(() => {
      remediationToIssuePayload({ kind: "wrong", findingId: "bad" });
    });
  });
});

describe("createRemediationIssue URL parsing", () => {
  const repo = { owner: "test", name: "test" };

  test("returns the gh stderr when the gh call fails", async () => {
    const run = async () => ({ code: 1, stdout: "", stderr: "gh: not authenticated\n" });
    const result = await createRemediationIssue(buildValidItem(), repo, run);
    assert.deepEqual(result, { ok: false, error: "gh issue create failed: gh: not authenticated" });
  });

  test("rejects gh output that lacks an issue number", async () => {
    const result = await createRemediationIssue(buildValidItem(), repo, async () => ({ code: 0, stdout: "created\n", stderr: "" }));
    assert.equal(result.ok, false);
    assert.match(result.error, /no parseable issue URL/);
  });

  test("parses the issue number and passes the issue create args to gh with --assignee @me", async () => {
    const calls = [];
    const run = async (_cmd, args) => {
      calls.push(args);
      return { code: 0, stdout: "https://github.com/test/test/issues/42\n", stderr: "" };
    };
    const result = await createRemediationIssue(buildValidItem(), repo, run);
    assert.deepEqual(result, { ok: true, issueNumber: 42, issueUrl: "https://github.com/test/test/issues/42" });
    assert.deepEqual(calls[0].slice(0, 2), ["issue", "create"]);
    const assignee = calls[0].indexOf("--assignee");
    assert.equal(calls[0][assignee + 1], "@me");
  });
});
