// One table over the worker role classes: what the Write guard hook says about a grant that it dropped.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { test } from "bun:test";
import { runIdFreeEnv, withTempDir } from "../_helpers.mjs";

const WRITE_HOOK = path.resolve(".claude/hooks/pre-tool-use-write-guard.mjs");
const env = () => ({ ...runIdFreeEnv(), GIT_DIR: undefined, GIT_WORK_TREE: undefined });
const NOT_BOUND = "Dropped grants: (no execution identity): not_bound (no exact pull line was run by this agent, or a replacement pull of the same unit took the binding over).";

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

test("a deny for each worker role class says whether a grant was dropped", async () => {
  await withRepo(async (root) => {
    for (const [role, reports] of [["fixer", true], ["developer", false], ["docs", false], ["quality", false]]) {
      const reason = denyReason(root, role);
      assert.equal(reason.includes(NOT_BOUND), reports, `${role}: ${reason}`);
    }
  });
});
