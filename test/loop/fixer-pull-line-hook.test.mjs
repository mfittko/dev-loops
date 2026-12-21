// Fixer pull-line binding at the Bash gate hook (issue 2551, ADR 0115): only an exact pull
// line records the binding; a modified line is denied with the exact line and records nothing.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, realpath, rm, symlink } from "node:fs/promises";
import path from "node:path";
import { test } from "bun:test";
import { isFixerExecution, parseFixerPullCommand } from "../../.claude/hooks/_fixer-grants.mjs";
import { writeExecutionIndex } from "../../scripts/github/_work-order-protocol.mjs";
import { runIdFreeEnv, withTempDir } from "../_helpers.mjs";

const BASH_HOOK = path.resolve(".claude/hooks/pre-tool-use-bash-gate.mjs");
const env = () => ({ ...runIdFreeEnv(), GIT_DIR: undefined, GIT_WORK_TREE: undefined });
const ID = "f1790630175394-a189d082";
const ENTRY = { executionIdentity: ID, workOrderRef: `fixer:o/r#7:${"a".repeat(40)}:${ID}`, workOrderDigest: `sha256:${"b".repeat(64)}` };
const LINE = `dev-loops-run scripts/github/pull-work-order.mjs ${ID}`;
const markersDir = (root) => path.join(root, "tmp", "work-order-receipts", "fixer-agents");
const markerPath = (root, { workOrderRef, workOrderDigest, executionIdentity }) =>
  path.join(markersDir(root), `${createHash("sha256").update(`${workOrderRef}\n${workOrderDigest}\n${executionIdentity}`).digest("hex")}.json`);

const bash = (cwd, command, agentType = "fixer") => {
  const result = spawnSync("node", [BASH_HOOK], { input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd, agent_type: agentType, agent_id: "agent-a" }), encoding: "utf8", env: env() });
  assert.equal(result.status, 0, result.stderr);
  const out = result.stdout.trim() ? JSON.parse(result.stdout).hookSpecificOutput : null;
  return { decision: out?.permissionDecision ?? "allow", reason: out?.permissionDecisionReason ?? "" };
};

async function withRepo(fn) {
  await withTempDir(async (dir) => {
    const root = path.join(await realpath(dir), "repo");
    await mkdir(root);
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root, env: env() });
    await writeExecutionIndex(path.join(root, "tmp"), ENTRY);
    await fn(root);
  }, { prefix: "dev-loops-fixer-pull-hook-" });
}

test("the exact short pull line from a fixer is allowed and records the binding keyed by the index entry", async () => {
  await withRepo(async (root) => {
    for (const agentType of ["fixer", "dev-loops:fixer"]) {
      await rm(markersDir(root), { recursive: true, force: true });
      assert.equal(bash(root, LINE, agentType).decision, "allow");
      const marker = JSON.parse(readFileSync(markerPath(root, ENTRY), "utf8"));
      assert.deepEqual({ ...marker, recordedAt: undefined }, { agentId: "agent-a", ...ENTRY, recordedAt: undefined });
    }
  });
});

test("the real Bash hook allows unresolve-review-thread for every actor but the judge (ADR 4121)", async () => {
  await withRepo(async (root) => {
    const command = "dev-loops-run scripts/github/unresolve-review-thread.mjs --repo o/r --pr 5 --thread-id T1";
    for (const agentType of ["fixer", "review", "developer", "gate-coordinator", "dev-loop"]) {
      assert.equal(bash(root, command, agentType).decision, "allow", agentType);
    }
    assert.equal(bash(root, command, "judge").decision, "deny");
  });
});

test("a suffixed, prefixed or redirected fixer pull line is denied with the exact line and records no binding", async () => {
  await withRepo(async (root) => {
    for (const command of [`${LINE}; echo "EXIT $?"`, `cd ${root} && ${LINE}`, `${LINE} >/dev/null`]) {
      const { decision, reason } = bash(root, command);
      assert.equal(decision, "deny", command);
      assert.ok(reason.includes(`\`${LINE}\``), reason);
      assert.match(reason, /alone, exactly as dispatched, with no suffix, redirect/);
      assert.equal(existsSync(markersDir(root)) && readdirSync(markersDir(root)).length > 0, false, command);
    }
  });
});

test("a root form of the pull line with a fixer identity is allowed and records the binding when the root holds the index entry", async () => {
  await withRepo(async (root) => {
    assert.equal(bash(root, `dev-loops-run --repo-root ${root} scripts/github/pull-work-order.mjs ${ID}`).decision, "allow");
    assert.equal(JSON.parse(readFileSync(markerPath(root, ENTRY), "utf8")).agentId, "agent-a");
  });
});

test("a root form naming a symlink to the main checkout binds through realpath equality", async () => {
  await withRepo(async (root) => {
    const link = `${root}-link`;
    await symlink(root, link);
    assert.equal(bash(root, `dev-loops-run --repo-root ${link} scripts/github/pull-work-order.mjs ${ID}`).decision, "allow");
    assert.equal(JSON.parse(readFileSync(markerPath(root, ENTRY), "utf8")).agentId, "agent-a");
  });
});

test("a root form of the pull line whose root holds no index entry is denied with FIXER_PULL_LINE and records no binding", async () => {
  await withRepo(async (root) => {
    const { decision, reason } = bash(root, `dev-loops-run --repo-root ${root}/nowhere scripts/github/pull-work-order.mjs ${ID}`);
    assert.equal(decision, "deny");
    assert.match(reason, /FIXER_PULL_LINE/);
    assert.equal(existsSync(markersDir(root)) && readdirSync(markersDir(root)).length > 0, false);
  });
});

test("a root form naming a subdirectory or a linked worktree of the repository records no binding", async () => {
  await withRepo(async (root) => {
    const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: root, env: env() });
    git("commit", "-q", "--allow-empty", "-m", "init");
    const linked = `${root}-linked`;
    git("worktree", "add", "-q", "--detach", linked);
    const sub = path.join(root, "src");
    await mkdir(sub);
    for (const named of [sub, linked]) {
      const { decision, reason } = bash(root, `dev-loops-run --repo-root ${named} scripts/github/pull-work-order.mjs ${ID}`);
      assert.equal(decision, "deny", named);
      assert.match(reason, /FIXER_PULL_LINE/);
      assert.equal(existsSync(markersDir(root)) && readdirSync(markersDir(root)).length > 0, false, named);
    }
    // Even with an index entry under the named root, the binding is read only for the main checkout.
    await writeExecutionIndex(path.join(sub, "tmp"), ENTRY);
    assert.equal(parseFixerPullCommand(`dev-loops-run --repo-root ${sub} scripts/github/pull-work-order.mjs ${ID}`, root), null);
    assert.equal(parseFixerPullCommand(`dev-loops-run --repo-root ${sub} scripts/github/pull-work-order.mjs --role fixer ${ID}`, root), null);
    bash(root, `dev-loops-run --repo-root ${sub} scripts/github/pull-work-order.mjs ${ID}`);
    assert.equal(existsSync(markersDir(root)) && readdirSync(markersDir(root)).length > 0, false, "the passing hook check records nothing");
    assert.deepEqual(parseFixerPullCommand(`dev-loops-run --repo-root ${root} scripts/github/pull-work-order.mjs ${ID}`, root), ENTRY);
  });
});

test("parseFixerPullCommand resolves only an exact fixer line whose index entry names a fixer ref for that execution", async () => {
  await withRepo(async (root) => {
    assert.deepEqual(parseFixerPullCommand(LINE, root), ENTRY);
    assert.equal(parseFixerPullCommand(`${LINE}; echo`, root), null);
    // The 3-flag line is no longer sanctioned: it resolves to nothing, whatever its ref.
    const threeFlag = (ref) => `dev-loops-run scripts/github/pull-work-order.mjs --ref ${ref} --digest ${ENTRY.workOrderDigest} --execution ${ID}`;
    assert.equal(parseFixerPullCommand(threeFlag(ENTRY.workOrderRef), root), null);
    assert.equal(parseFixerPullCommand(threeFlag("review:o/r#7:x"), root), null);
    assert.equal(parseFixerPullCommand("dev-loops-run scripts/github/pull-work-order.mjs f1-deadbeef", root), null, "missing index entry");
    const reviewRef = { executionIdentity: "f2-deadbeef", workOrderRef: "review:o/r#7:x", workOrderDigest: "sha256:0" };
    await writeExecutionIndex(path.join(root, "tmp"), reviewRef);
    assert.equal(parseFixerPullCommand(`dev-loops-run scripts/github/pull-work-order.mjs ${reviewRef.executionIdentity}`, root), null, "non-fixer ref");
    for (const identity of ["j1-deadbeef", "r1-deadbeef-u0"]) {
      await writeExecutionIndex(path.join(root, "tmp"), { ...ENTRY, executionIdentity: identity });
      assert.equal(parseFixerPullCommand(`dev-loops-run scripts/github/pull-work-order.mjs ${identity}`, root), null, identity);
    }
    // A unit-suffixed identity is never a fixer execution, even with an index entry naming a fixer ref.
    const suffixed = `${ID}-u0`;
    await writeExecutionIndex(path.join(root, "tmp"), { ...ENTRY, executionIdentity: suffixed });
    assert.equal(parseFixerPullCommand(`dev-loops-run scripts/github/pull-work-order.mjs ${suffixed}`, root), null);
  });
});

test("isFixerExecution accepts only an f identity of the shared pattern without a unit suffix", () => {
  assert.equal(isFixerExecution(ID), true);
  for (const id of [`${ID}-u0`, `j${ID.slice(1)}`, `r${ID.slice(1)}`, `F${ID.slice(1)}`, ID.toUpperCase().replace(/^F/, "f"),
    ID.slice(0, -1), "f-a189d082", `${ID}\n`, undefined]) {
    assert.equal(isFixerExecution(id), false, JSON.stringify(id));
  }
});
