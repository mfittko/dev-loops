import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "bun:test";

import { runCli } from "../../scripts/security/scan-staged-diff.mts";
import { gitEnvNoDirOverrides } from "../../scripts/loop/_repo-root-resolver.mjs";
import { runNode } from "../_helpers.mjs";

const scriptPath = path.resolve("scripts/security/scan-staged-diff.mts");

// Fixture literal below is assembled from split fragments at RUNTIME, not
// written whole in this file's SOURCE — see packages/core/test/secret-scan.test.mjs
// for why (this repo's own pre-commit hook scans the diff that commits this
// very file).
function join(...parts) {
  return parts.join("");
}

const BASE_GIT_ENV = { ...gitEnvNoDirOverrides(), GIT_INDEX_FILE: undefined, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: BASE_GIT_ENV });
}

async function initRepo() {
  const dir = await mkdtemp(path.join(tmpdir(), "scan-staged-diff-"));
  git(dir, ["init", "--quiet", "--initial-branch=main"]);
  git(dir, ["config", "user.email", "t@example.test"]);
  git(dir, ["config", "user.name", "Scan Test"]);
  await writeFile(path.join(dir, "seed.txt"), "seed\n");
  git(dir, ["add", "seed.txt"]);
  git(dir, ["commit", "--quiet", "-m", "seed"]);
  return dir;
}

// runCli sets process.exitCode, so each call restores the value of the test process.
async function runInProcess(io, args = []) {
  const output = { stdout: "", stderr: "" };
  const sink = (stream) => ({ write: (text) => { output[stream] += text; } });
  const previous = process.exitCode;
  try {
    await runCli(args, { stdout: sink("stdout"), stderr: sink("stderr"), env: BASE_GIT_ENV, ...io });
    return { code: process.exitCode, ...output };
  } finally {
    process.exitCode = previous ?? 0;
  }
}

test("runCli: a clean staged diff exits 0 with no hits", async () => {
  const dir = await initRepo();
  try {
    await writeFile(path.join(dir, "clean.txt"), "nothing interesting here\n");
    git(dir, ["add", "clean.txt"]);
    assert.deepEqual(await runInProcess({ cwd: dir }), { code: 0, stdout: '{"ok":true,"hits":[]}\n', stderr: "" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Spawned (not an in-process runCli() import) so the CLI's own
// `process.exitCode = ...` on a hit lands on the CHILD process, not on this
// test file's process — an in-process call here would leak a non-zero
// exitCode into the test runner itself regardless of which assertions pass.
test("runCli (spawned): a staged literal credential exits 1 with file/line/rule on stderr and NEVER echoes the value in the payload", async () => {
  const dir = await initRepo();
  const credentialValue = join("ghp_", "B".repeat(34), "c2");
  try {
    await writeFile(path.join(dir, "config.sh"), `export TOKEN="${credentialValue}"\n`);
    git(dir, ["add", "config.sh"]);
    const result = await runNode(scriptPath, [], { cwd: dir, env: BASE_GIT_ENV });
    assert.equal(result.code, 1, `expected exit 1, got stdout: ${result.stdout} stderr: ${result.stderr}`);
    const parsed = JSON.parse(result.stderr.trim());
    assert.equal(parsed.ok, false);
    assert.equal(parsed.error, "secret_scan_hit");
    assert.equal(parsed.hits.length, 1);
    assert.equal(parsed.hits[0].file, "config.sh");
    assert.equal(parsed.hits[0].line, 1);
    assert.equal(parsed.hits[0].ruleId, "@secretlint/secretlint-rule-github");
    assert.ok(!result.stdout.includes(credentialValue), "stdout must never contain the matched value");
    assert.ok(!result.stderr.includes(credentialValue), "stderr must never contain the matched value");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runCli: a hit exits non-zero with --silent and a --jq filter that is truthy", async () => {
  const dir = await initRepo();
  try {
    const scanDiff = () => ({ ok: false, findings: [{ file: "a", line: 1, ruleId: "r" }] });
    const { code } = await runInProcess({ cwd: dir, scanDiff }, ["--silent", "--jq", ".hits"]);
    assert.equal(code, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runCli: an internal scanner error (not a git repo) exits 1", async () => {
  const nonRepoDir = await mkdtemp(path.join(tmpdir(), "scan-staged-diff-not-a-repo-"));
  try {
    const { code, stderr } = await runInProcess({ cwd: nonRepoDir, env: { ...BASE_GIT_ENV, LC_ALL: "C" } });
    assert.equal(code, 1);
    assert.match(stderr, /usage: git diff --no-index|not a git repository/);
  } finally {
    await rm(nonRepoDir, { recursive: true, force: true });
  }
});

test("runCli: a non-bare or unmatched ERR_MODULE_NOT_FOUND keeps the original error", async () => {
  const dir = await initRepo();
  try {
    for (const message of ["Cannot find module '/x/secret-scan.mjs'", "Cannot find module './secret-scan.mjs'", "Cannot find module 'file:///x/secret-scan.mjs'"]) {
      const original = Object.assign(new Error(message), { code: "ERR_MODULE_NOT_FOUND" });
      const { code, stderr } = await runInProcess({ cwd: dir, scanDiff: () => { throw original; } });
      assert.equal(code, 1);
      assert.equal(JSON.parse(stderr).error, message);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runCli: a scanner ERR_MODULE_NOT_FOUND names the missing package and the install command for the worktree", async () => {
  const dir = await initRepo();
  try {
    const missing = Object.assign(new Error("Cannot find package '@secretlint/core' imported from /x/secret-scan.mjs"), { code: "ERR_MODULE_NOT_FOUND" });
    const { code, stderr } = await runInProcess({ cwd: dir, scanDiff: () => { throw missing; } });
    assert.equal(code, 1);
    const { error } = JSON.parse(stderr);
    assert.ok(error.includes("@secretlint/core") && error.includes("bun install --frozen-lockfile") && error.includes(dir), error);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
