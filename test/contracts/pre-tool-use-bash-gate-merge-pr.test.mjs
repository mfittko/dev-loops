import assert from "node:assert/strict";
import { afterAll, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Acceptance test: the real PreToolUse Bash hook denies a subagent merge-pr run, --check included
// (issue 2500). All cases run unconditionally.
const repoRoot = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const hook = path.join(repoRoot, ".claude", "hooks", "pre-tool-use-bash-gate.mjs");

const MERGE = "dev-loops-run scripts/github/merge-pr.mjs --repo mfittko/dev-loops --pr 5 --human-approved-by u";

// Every hook run writes its merge-owner grant under a temporary account home, never the real one. The hook ignores the
// directory override in its real environment, so the preload redirects the account home.
const preload = path.join(repoRoot, "test", "github", "ask-approval-userinfo-preload.mjs");
const homes = fs.mkdtempSync(path.join(os.tmpdir(), "bash-gate-approvals-"));
afterAll(() => fs.rmSync(homes, { recursive: true, force: true }));
const grants = (home) => {
  const owner = path.join(home, ".config", "dev-loops", "merge-approvals", "merge-owner");
  return fs.existsSync(owner) ? fs.readdirSync(owner).map((n) => fs.readFileSync(path.join(owner, n), "utf8")) : [];
};

function decide(command, agent_type, { fields = {}, home = homes } = {}) {
  const payload = { tool_name: "Bash", tool_input: { command }, cwd: repoRoot, ...fields };
  if (agent_type) payload.agent_type = agent_type;
  const env = { ...process.env, DEVLOOPS_TEST_HOME: home };
  const res = spawnSync("node", ["--import", preload, hook], { input: JSON.stringify(payload), encoding: "utf8", env });
  assert.equal(res.status, 0, `hook exited ${res.status}: ${res.stderr}`);
  const json = res.stdout.trim() ? JSON.parse(res.stdout) : null;
  return json?.hookSpecificOutput?.permissionDecision ?? "allow";
}

test("a dev-loop subagent running merge-pr.mjs without --check is denied (issue 2500)", () => {
  assert.equal(decide(MERGE, "dev-loop"), "deny");
});

test("a dev-loop subagent running merge-pr.mjs --check is denied too (issue 2500)", () => {
  assert.equal(decide(`${MERGE} --check`, "dev-loop"), "deny");
});

const TEST_FILES = [
  "test/github/merge-pr.test.mjs",
  "test/github/merge-pr-act-list.test.mjs",
  "test/contracts/pre-tool-use-bash-gate-merge-pr.test.mjs",
  "test/github/merge-pr-other.test.mjs",
];

for (const file of TEST_FILES) {
  test(`a developer subagent running ${file} through the test runner is allowed (issue 3345)`, () => {
    assert.equal(decide(`dev-loops-run scripts/run-bun-test.mjs ${file}`, "developer"), "allow");
    assert.equal(decide(`bun test ${file}`, "developer"), "allow");
  });
}

test("a test path does not shield a merge script run in the same command (issue 3345)", () => {
  assert.equal(decide(`bun test ${TEST_FILES[0]}; ${MERGE}`, "developer"), "deny");
});

test("a developer subagent running the merge script with a bare node command is denied (issue 3345)", () => {
  assert.equal(decide("node scripts/github/merge-pr.mjs", "developer"), "deny");
  assert.equal(decide("node scripts/github/merge-pr.mjs --check", "developer"), "deny");
  assert.equal(decide('node scripts/github/merge-""pr.mjs', "developer"), "deny");
});

test("the top-level session (no agent_type) running merge-pr.mjs is allowed (issue 2500)", () => {
  assert.equal(decide(MERGE), "allow");
});

const STANDING = "dev-loops-run --repo-root /tmp/x scripts/github/merge-pr.mjs --repo mfittko/dev-loops --pr 5 --human-approved-by u --standing-authorization";

test("a main-session standing-authorization merge command writes one grant holding the command", () => {
  const home = fs.mkdtempSync(path.join(homes, "main-"));
  assert.equal(decide(STANDING, undefined, { home }), "allow");
  assert.deepEqual(grants(home), [STANDING]);
});

test("a subagent payload, a command without the script and a denied command write no grant", () => {
  const home = fs.mkdtempSync(path.join(homes, "none-"));
  decide(MERGE, "developer", { home });
  decide(MERGE, undefined, { home, fields: { agent_id: "a1" } });
  decide("ls", "developer", { home });
  decide("ls", undefined, { home });
  assert.equal(decide(`git stash; ${MERGE}`, undefined, { home }), "deny");
  assert.deepEqual(grants(home), []);
});

test("a grant write error leaves the hook decision unchanged", () => {
  const blocked = path.join(homes, "a-file");
  fs.writeFileSync(blocked, "");
  assert.equal(decide(MERGE, undefined, { home: blocked }), "allow");
});
