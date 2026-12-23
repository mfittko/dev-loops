// Drives the real Bash gate hook against a temp repository with lane worktrees (ADR 4299):
// a subagent cannot commit in a directory where the merge wrapper differs from HEAD.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { test } from "bun:test";
import { runIdFreeEnv, withTempDir } from "../_helpers.mjs";

const HOOK = path.resolve(".claude/hooks/pre-tool-use-bash-gate.mjs");
const WRAPPER = "scripts/github/merge-pr.mjs";
const MARKER = "stop: escalate; MERGE_PR_OPERATOR_COMMIT; authority: the operator commits a merge wrapper edit.";
const env = () => {
  const base = runIdFreeEnv({ GIT_DIR: undefined, GIT_WORK_TREE: undefined, LC_ALL: "C" });
  delete base.DEVLOOPS_COORDINATOR_READONLY;
  return base;
};
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { env: env(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

const bash = (cwd, command, agentType = "developer", extraEnv = {}) => {
  const input = { tool_name: "Bash", tool_input: { command }, cwd };
  if (agentType !== null) input.agent_type = agentType;
  const result = spawnSync("node", [HOOK], { input: JSON.stringify(input), encoding: "utf8", env: { ...env(), ...extraEnv } });
  assert.equal(result.status, 0, result.stderr);
  const out = result.stdout.trim() ? JSON.parse(result.stdout).hookSpecificOutput : null;
  return { decision: out?.permissionDecision ?? "allow", reason: out?.permissionDecisionReason ?? "" };
};

const edit = (root, file = WRAPPER) => fs.appendFileSync(path.join(root, file), "edit\n");

async function withLanes(fn) {
  await withTempDir(async (dir) => {
    const root = path.join(await realpath(dir), "repo");
    await mkdir(path.join(root, "scripts", "github"), { recursive: true });
    git(path.dirname(root), "init", "-q", "-b", "main", root);
    git(root, "config", "user.email", "t@example.com");
    git(root, "config", "user.name", "t");
    fs.writeFileSync(path.join(root, ".gitignore"), "tmp/\n");
    fs.writeFileSync(path.join(root, WRAPPER), "a\n");
    fs.writeFileSync(path.join(root, "other.txt"), "a\n");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "init");
    const lanes = ["one", "two"].map((name) => path.join(root, "tmp", "worktrees", name));
    for (const lane of lanes) git(root, "worktree", "add", "-q", "-b", path.basename(lane), lane);
    await fn(root, ...lanes);
  });
}

const assertDenied = (result, label, detail) => {
  assert.equal(result.decision, "deny", label);
  assert.equal(result.reason.split("\n").at(-1), MARKER, label);
  if (detail) assert.ok(result.reason.includes(detail), `${label}: ${result.reason}`);
};

test("a staging form followed by a commit is denied while the lane's merge wrapper is edited", async () => {
  await withLanes((root, wt) => {
    edit(wt);
    assertDenied(bash(root, `git -C ${wt} add scripts/github && git -C ${wt} commit -m x`), "directory add", wt);
    assertDenied(bash(root, `git -C ${wt} commit -am x`), "commit -a", wt);
    assert.equal(bash(root, `git -C ${wt} add scripts/github`).decision, "allow", "a stage without a commit passes");
    git(wt, "add", "scripts/github");
    fs.writeFileSync(path.join(wt, WRAPPER), "a\n");
    assertDenied(bash(root, `git -C ${wt} commit -m x`), "index only, staged in an earlier call", wt);
  });
});

test("the check reads the directory that the commit targets", async () => {
  await withLanes((root, one, two) => {
    edit(one);
    assertDenied(bash(root, `git -C ${one} commit -m x`), "-C lane", one);
    assertDenied(bash(root, "git -C tmp/worktrees/one commit -m x"), "relative -C", "tmp/worktrees/one");
    assertDenied(bash(one, "git commit -m x"), "cwd lane", one);
    assertDenied(bash(one, "git commit -am x"), "cwd lane, commit -a", one);
    assertDenied(bash(path.join(one, "scripts"), "git commit -m x"), "lane subdirectory", one);
    assert.equal(bash(one, `git -C ${two} commit -m x`).decision, "allow", "-C clean lane");
    assert.equal(bash(root, "git commit -m x").decision, "allow", "clean main checkout");
  });
});

test("an inherited GIT_DIR does not redirect the check", async () => {
  await withLanes((root, one, two) => {
    edit(one);
    const gitDir = git(two, "rev-parse", "--absolute-git-dir").trim();
    assertDenied(bash(root, `git -C ${one} commit -am x`, "developer", { GIT_DIR: gitDir, GIT_WORK_TREE: two }), "GIT_DIR", one);
  });
});

test("a clean merge wrapper allows a lane commit of another file", async () => {
  await withLanes((root, wt) => {
    edit(wt, "other.txt");
    assert.equal(bash(root, `git -C ${wt} add -A && git -C ${wt} commit -m x`).decision, "allow");
  });
});

test("the main session is allowed while the merge wrapper is edited", async () => {
  await withLanes((root, wt) => {
    edit(wt);
    assert.equal(bash(root, `git -C ${wt} add -A && git -C ${wt} commit -m x`, null).decision, "allow");
  });
});

test("the operator's commit of the merge wrapper clears the deny", async () => {
  await withLanes((root, wt) => {
    edit(wt);
    const command = `git -C ${wt} commit -am x`;
    assertDenied(bash(root, command), "dirty", wt);
    git(wt, "commit", "-qm", "operator", "--", WRAPPER);
    assert.equal(bash(root, command).decision, "allow");
  });
});

test("a directory where git status fails is denied with the git error", async () => {
  await withLanes((root) => {
    const outside = path.dirname(root);
    assertDenied(bash(root, `git -C ${outside} commit -m x`), "not a repository", "not a git repository");
  });
});
