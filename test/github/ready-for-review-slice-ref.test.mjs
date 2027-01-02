import assert from "node:assert/strict";
import { test } from "bun:test";
import { makeGhMock, trustGhEntries, useGhBridge, withTempDir } from "../_helpers.mjs";
import { readyForReview } from "../../scripts/github/ready-for-review.mts";

const pass = (extra = {}) => ({ ok: true, outcome: "pass", reasons: [], findings: [], triggers: [], adrFiles: [], waiver: { requested: false, valid: false, reason: null }, ...extra });

const CONFORMANT = [
  "Refs #55 [slice: m1]", "", "## Objective", "Ship.", "", "## In scope", "- x", "",
  "## Acceptance criteria", "- [ ] works", "", "## Definition of done", "- [ ] tests pass", "", "## Non-goals", "- y", "",
].join("\n");

function run(body) {
  const { runChild } = makeGhMock(trustGhEntries([
    { stdout: JSON.stringify({ data: { repository: { pullRequest: {
      id: "PR_1", isDraft: true, headRefOid: "abc123def456", baseRefName: "main", state: "OPEN", mergeStateStatus: "CLEAN",
      title: "Add feature", body, closingIssuesReferences: { nodes: [] },
    } } } }) },
    { stdout: JSON.stringify([{ name: "test", state: "success", bucket: "pass" }]) },
    { stdout: JSON.stringify([{
      body: "Gate review: draft_gate\nReviewed head SHA: abc123def456\nVerdict: clean\nFindings summary: no issues found\nNext action: mark ready for review",
      id: 101, html_url: "https://github.com/owner/repo/pull/17#issuecomment-101", created_at: "2026-06-05T00:00:00Z", updated_at: "2026-06-05T00:00:00Z",
    }]) },
    { stdout: "[]" },
    { assertArgs: ["api", "user"], stdout: `${JSON.stringify({ login: "pi-local-run" })}\n` },
    { assertArgs: ["api", "graphql"], assertArgContains: ["reviewThreads"], stdout: `${JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } } })}\n` },
    { stdout: "" },
  ]));
  useGhBridge(runChild);
  return withTempDir((coordinationSnapshotRoot) => readyForReview({ repo: "owner/repo", pr: 17 }, {
    env: { DEVLOOPS_RUN_ID: "" }, repoRoot: process.cwd(), runChild, coordinationSnapshotRoot,
    evaluatePrSizeBudget: () => pass(), evaluateAdrTripwire: () => pass(), evaluateCommentDiscipline: () => pass(),
  }));
}

test("ready-for-review checks the body of a Refs slice PR with no GitHub closing reference", async () => {
  await assert.rejects(() => run("Refs #55 [slice: m1]\n\nShips it."), /links #55 but.*PR-description contract.*missing_acceptance_criteria.*or a Refs #N \[slice: <id>\] line/);
});

test("ready-for-review does not refuse a conformant Refs slice body on the PR-description contract", async () => {
  try {
    await run(CONFORMANT);
  } catch (err) {
    assert.doesNotMatch(String(err.message), /PR-description contract/);
  }
});
