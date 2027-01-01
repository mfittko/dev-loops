// A command acts on the checkout that the caller names, even with an inherited GIT_DIR of another repository.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";
import { spawnCreatePr } from "../../packages/core/src/github/pr-writes.mts";
import { resolveScriptPath } from "../../scripts/lib/command-routes.mts";

const scriptPath = (name) => resolveScriptPath(`scripts/loop/${name}.mjs`);
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env: cleanEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function initRepo(dir, message = "initial") {
  git(path.dirname(dir), "init", "-q", "-b", "main", dir);
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "commit.gpgsign", "false");
  git(dir, "commit", "-q", "--allow-empty", "-m", message);
  return dir;
}

// `target` is a clone one commit behind its origin; `other` is the repository the inherited GIT_DIR names.
function withRepos(body) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "dev-loops-git-env-"));
  try {
    const origin = initRepo(path.join(tmp, "origin"));
    const target = path.join(tmp, "target");
    git(tmp, "clone", "-q", origin, target);
    git(target, "config", "user.email", "test@example.com");
    git(target, "config", "commit.gpgsign", "false");
    git(origin, "commit", "-q", "--allow-empty", "-m", "ahead");
    // A different message: equal timestamps would otherwise give both repositories the same initial SHA.
    const other = initRepo(path.join(tmp, "other"), "other initial");
    const run = (name, args) => spawnSync("node", [scriptPath(name), ...args], {
      cwd: target, env: { ...cleanEnv, GIT_DIR: path.join(other, ".git") }, encoding: "utf8", timeout: 60_000,
    });
    body({ tmp, origin, target, other, run });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

test("resolve-pr-conflicts merges into the named checkout under an inherited GIT_DIR", () => {
  withRepos(({ origin, target, other, run }) => {
    const otherHead = git(other, "rev-parse", "HEAD");
    const result = run("resolve-pr-conflicts", ["--repo-root", target, "--base", "main", "--no-verify"]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(git(target, "rev-parse", "HEAD"), git(origin, "rev-parse", "HEAD"));
    assert.equal(git(other, "rev-parse", "HEAD"), otherHead);
  });
});

test("resolve-pr-conflicts leaves another worktree's index alone under an inherited GIT_INDEX_FILE", () => {
  withRepos(({ tmp, origin, target }) => {
    writeFileSync(path.join(origin, "added.txt"), "added\n");
    git(origin, "add", "added.txt");
    git(origin, "commit", "-q", "-m", "add a file");
    const side = path.join(tmp, "side");
    git(target, "worktree", "add", "-q", "-b", "side", side);
    const sideIndex = git(side, "rev-parse", "--path-format=absolute", "--git-path", "index");
    const before = readFileSync(sideIndex);
    const result = spawnSync("node", [scriptPath("resolve-pr-conflicts"), "--repo-root", target, "--base", "main", "--no-verify"], {
      cwd: target, env: { ...cleanEnv, GIT_INDEX_FILE: sideIndex }, encoding: "utf8", timeout: 60_000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(readFileSync(sideIndex), before);
    assert.equal(git(target, "status", "--porcelain", "--untracked-files=no"), "");
  });
});

test("run-post-merge-actions runs the actions of the named checkout under an inherited GIT_DIR", () => {
  withRepos(({ tmp, target, other, run }) => {
    assert.notEqual(git(target, "rev-parse", "HEAD"), git(other, "rev-parse", "HEAD"));
    const marker = path.join(tmp, "toplevel.txt");
    writeFileSync(path.join(target, ".devloops"), [
      "version: 1", "postMerge:", "  actions:", "    - name: toplevel", `      run: git rev-parse HEAD > '${marker}'`, "",
    ].join("\n"));
    const result = run("run-post-merge-actions", ["--repo-root", target]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(marker, "utf8").trim(), git(target, "rev-parse", "HEAD"));
  });
});

test("pre-commit-branch-guard reads the branch of the cwd checkout under an inherited GIT_DIR", () => {
  withRepos(({ other, run }) => {
    git(other, "checkout", "-q", "-b", "elsewhere");
    const result = run("pre-commit-branch-guard", ["--expected-branch", "main"]);
    assert.equal(result.status, 0, result.stderr);
  });
});

// The stub prints GIT_DIR only, never the rest of the environment.
function writeStub(dir, name) {
  const stub = path.join(dir, name);
  writeFileSync(stub, "#!/bin/sh\necho \"gitdir=${GIT_DIR-unset}\"\n");
  chmodSync(stub, 0o755);
  return stub;
}

test("spawnCreatePr starts gh without an inherited GIT_DIR", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "dev-loops-git-env-"));
  try {
    const env = { ...process.env, GIT_DIR: path.join(tmp, "elsewhere"), DEV_LOOPS_GH_STUB: "1" };
    const result = await spawnCreatePr([], { ghCommand: writeStub(tmp, "gh-stub"), env }, { captureStdout: true });
    assert.equal(result.stdout.trim(), "gitdir=unset");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("repo-wiki starts npx without an inherited GIT_DIR", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "dev-loops-git-env-"));
  try {
    writeStub(tmp, "npx");
    const script = fileURLToPath(new URL("../../scripts/repo-wiki.mts", import.meta.url));
    const result = spawnSync("node", [script, "--help"], {
      env: { ...cleanEnv, GIT_DIR: path.join(tmp, "elsewhere"), REPO_WIKI_SOURCE: "npm", PATH: `${tmp}${path.delimiter}${cleanEnv.PATH}` },
      encoding: "utf8", timeout: 60_000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "gitdir=unset");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
