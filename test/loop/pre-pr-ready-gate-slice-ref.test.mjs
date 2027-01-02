import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { onTestFinished, test } from "bun:test";
import { initSizeBudgetFixtureRepo, makeGhMock, trustGhEntries, runIdFreeEnv, useGhBridge } from "../_helpers.mjs";
import { prePrReadyGate } from "../../scripts/loop/pre-pr-ready-gate.mts";

const CONFORMANT = [
  "Refs #900 [slice: m1]", "", "## Objective", "Ship.", "", "## In scope", "- x", "",
  "## Acceptance criteria", "- [ ] works", "", "## Definition of done", "- [ ] tests pass", "", "## Non-goals", "- y", "",
].join("\n");

async function runGate(body) {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pre-pr-refs-slice-"));
  onTestFinished(() => rm(tmpDir, { recursive: true, force: true }));
  const { headSha, baseBranch } = await initSizeBudgetFixtureRepo(tmpDir);
  const { runChild: mock } = makeGhMock(trustGhEntries([
    { stdout: JSON.stringify({ data: { repository: { pullRequest: {
      id: "PR_123", isDraft: true, headRefOid: headSha, baseRefName: baseBranch, state: "OPEN",
      body, closingIssuesReferences: { nodes: [] },
    } } } }) },
    { stdout: JSON.stringify([{
      id: 100, body: `Gate review: draft_gate\nReviewed head SHA: ${headSha.slice(0, 7)}\nVerdict: clean\nFindings summary: no issues found\nNext action: mark ready for review`,
      user: { login: "pi-local-run", type: "User" }, author_association: "MEMBER", createdAt: "2026-06-07T00:00:00Z", updated_at: "2026-06-07T00:00:00Z",
    }]) },
    { stdout: "[]" },
    { assertArgs: ["api", "user"], stdout: `${JSON.stringify({ login: "pi-local-run" })}\n` },
    { assertArgs: ["api", "graphql"], assertArgContains: ["reviewThreads"], stdout: `${JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } } })}\n` },
  ]), { repeatLastOnOverflow: true });
  const runChild = async (command, args, ...rest) => (args[0] === "pr" && args[1] === "checks"
    ? { code: 0, stdout: "[{\"bucket\":\"pass\",\"name\":\"ci\"}]", stderr: "" }
    : mock(command, args, ...rest));
  useGhBridge(runChild);
  return prePrReadyGate({ repo: "owner/repo", pr: 42 }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot: tmpDir, runChild });
}

test("pre-pr-ready gate checks the body of a Refs slice PR with no GitHub closing reference", async () => {
  const result = await runGate("Refs #900 [slice: m1]\n\nShips the feature.");
  assert.equal(result.ok, false);
  assert.match(result.error, /links #900 but.*PR-description contract/);
  assert.match(result.error, /missing_explicit_non_goals/);
  assert.match(result.error, /or a Refs #N \[slice: <id>\] line/);
});

test("pre-pr-ready gate does not refuse a conformant Refs slice body on the PR-description contract", async () => {
  const result = await runGate(CONFORMANT);
  assert.doesNotMatch(String(result.error ?? ""), /PR-description contract/);
});
