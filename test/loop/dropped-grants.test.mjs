// One table over the worker role classes: what the Write guard hook says about a grant that it dropped.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "bun:test";
import { recordFixerAgentBinding } from "../../.claude/hooks/_fixer-grants.mjs";
import { runIdFreeEnv, withTempDir } from "../_helpers.mjs";

const WRITE_HOOK = path.resolve(".claude/hooks/pre-tool-use-write-guard.mjs");
const env = () => ({ ...runIdFreeEnv(), GIT_DIR: undefined, GIT_WORK_TREE: undefined });
const NOT_BOUND = "Dropped grants: (no execution identity): not_bound (no exact pull line was run by this agent, or a replacement pull of the same unit took the binding over).";
const ROLES = [["fixer", "f"], ["developer", "d"], ["docs", "w"], ["quality", "q"]];
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

function denyReason(cwd, agentType) {
  const input = { tool_name: "Write", tool_input: { file_path: path.join(cwd, "a.txt") }, cwd, agent_type: agentType, agent_id: "agent-a" };
  const result = spawnSync("node", [WRITE_HOOK], { input: JSON.stringify(input), encoding: "utf8", env: env() });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout).hookSpecificOutput.permissionDecisionReason;
}

async function withRepo(fn) {
  await withTempDir(async (dir) => {
    const root = path.join(await realpath(dir), "repo");
    await mkdir(root);
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root, env: env() });
    await fn(root);
  }, { prefix: "dev-loops-dropped-grants-" });
}

const writeJson = async (file, value) => {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(value));
};

// A receipt bound to the agent whose emitted plan is gone or was replaced by a later execution.
async function bindSupersededReceipt(root, role, prefix) {
  const executionIdentity = `${prefix}1790630175394-a189d082`;
  const workOrderRef = role === "fixer" ? `fixer:o/r#7:${"a".repeat(40)}:${executionIdentity}` : `${role}:${"a".repeat(64)}`;
  const workOrderDigest = `sha256:${"b".repeat(64)}`;
  const later = { executionIdentity: `${prefix}1790630175395-a189d082`, workOrderRef, workOrderDigest };
  const planPath = role === "fixer"
    ? path.join(root, "tmp", "gate-fixer", "unit", "fixer-emit-plan.json")
    : path.join(root, "tmp", "worker-work-orders", `${role}-${"a".repeat(64)}`, "current.json");
  await writeJson(planPath, later);
  await writeJson(path.join(root, "tmp", "work-order-receipts", `sha256:${sha256(`${workOrderRef}\n${executionIdentity}`)}.json`),
    { role, workOrderRef, workOrderDigest, executionIdentity, subject: { planPath } });
  recordFixerAgentBinding(root, { agentId: "agent-a", workOrderRef, workOrderDigest, executionIdentity });
  return `Dropped grants: ${executionIdentity}: plan_superseded.`;
}

test("a deny names why nothing was granted, in one form for every worker role", async () => {
  for (const [role, prefix] of ROLES) {
    await withRepo(async (root) => {
      const unbound = denyReason(root, role);
      assert.ok(unbound.includes(NOT_BOUND), `${role}: ${unbound}`);
      const expected = await bindSupersededReceipt(root, role, prefix);
      const dropped = denyReason(root, role);
      assert.ok(dropped.includes(expected), `${role}: ${dropped}`);
    });
  }
});
