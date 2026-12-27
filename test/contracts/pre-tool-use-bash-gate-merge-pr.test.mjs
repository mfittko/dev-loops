import assert from "node:assert/strict";
import { afterAll, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Acceptance test: the real PreToolUse Bash hook lets a subagent name the merge wrapper and writes a
// merge-owner grant for a main-session call only. All cases run unconditionally.
const repoRoot = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const hook = path.join(repoRoot, ".claude", "hooks", "pre-tool-use-bash-gate.mjs");

const MERGE = "dev-loops-run scripts/github/merge-pr.mjs --repo mfittko/dev-loops --pr 5 --human-approved-by u";

// Every hook run writes its merge-owner grant under a temporary approval directory, never the real one.
const approvals = fs.mkdtempSync(path.join(os.tmpdir(), "bash-gate-approvals-"));
afterAll(() => fs.rmSync(approvals, { recursive: true, force: true }));
const grants = (dir) => {
  const owner = path.join(dir, "merge-owner");
  return fs.existsSync(owner) ? fs.readdirSync(owner).map((n) => fs.readFileSync(path.join(owner, n), "utf8")) : [];
};

function decide(command, agent_type, { fields = {}, dir = approvals } = {}) {
  const payload = { tool_name: "Bash", tool_input: { command }, cwd: repoRoot, ...fields };
  if (agent_type) payload.agent_type = agent_type;
  const env = { ...process.env, DEVLOOPS_APPROVAL_TEST_MODE: "1", DEVLOOPS_APPROVAL_DIR: dir };
  const res = spawnSync("node", [hook], { input: JSON.stringify(payload), encoding: "utf8", env });
  assert.equal(res.status, 0, `hook exited ${res.status}: ${res.stderr}`);
  const json = res.stdout.trim() ? JSON.parse(res.stdout) : null;
  return json?.hookSpecificOutput?.permissionDecision ?? "allow";
}

test("a developer subagent may read, stage and test a file that names the merge wrapper", () => {
  for (const command of [
    "grep -n merge_owner_required scripts/github/merge-pr.mjs",
    "git add scripts/github/merge-pr.mjs",
    "dev-loops-run scripts/run-bun-test.mjs test/github/merge-pr.test.mjs",
  ]) assert.equal(decide(command, "developer"), "allow", command);
});

const STANDING = "dev-loops-run --repo-root /tmp/x scripts/github/merge-pr.mjs --repo mfittko/dev-loops --pr 5 --human-approved-by u --standing-authorization";

test("a main-session standing-authorization merge command writes one grant holding the command", () => {
  const dir = fs.mkdtempSync(path.join(approvals, "main-"));
  assert.equal(decide(STANDING, undefined, { dir }), "allow");
  assert.deepEqual(grants(dir), [STANDING]);
});

test("a payload with agent_type, and one with only agent_id, writes no grant for a merge or its --check form", () => {
  const dir = fs.mkdtempSync(path.join(approvals, "sub-"));
  for (const command of [MERGE, `${MERGE} --check`]) {
    assert.equal(decide(command, "developer", { dir }), "allow", command);
    assert.equal(decide(command, undefined, { dir, fields: { agent_id: "a1" } }), "allow", command);
  }
  assert.deepEqual(grants(dir), []);
});

test("a command without the script and a denied command write no grant", () => {
  const dir = fs.mkdtempSync(path.join(approvals, "none-"));
  decide("ls", "developer", { dir });
  decide("ls", undefined, { dir });
  assert.equal(decide(`git stash; ${MERGE}`, undefined, { dir }), "deny");
  assert.deepEqual(grants(dir), []);
});

test("a grant write error leaves the hook decision unchanged", () => {
  const blocked = path.join(approvals, "a-file");
  fs.writeFileSync(blocked, "");
  assert.equal(decide(MERGE, undefined, { dir: blocked }), "allow");
});

test("the .mts name of the merge wrapper gets the same decision and a grant holding the command as written", () => {
  const dir = fs.mkdtempSync(path.join(approvals, "mts-"));
  const command = STANDING.replace("merge-pr.mjs", "merge-pr.mts");
  assert.equal(decide(command, undefined, { dir }), "allow");
  assert.deepEqual(grants(dir), [command]);
});
