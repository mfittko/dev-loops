// A command acts on the checkout that the caller names, even with an inherited GIT_DIR of another repository.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";

const scriptPath = (name) => fileURLToPath(new URL(`../../scripts/loop/${name}.mjs`, import.meta.url));
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env: cleanEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function initRepo(dir) {
  git(path.dirname(dir), "init", "-q", "-b", "main", dir);
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "commit.gpgsign", "false");
  git(dir, "commit", "-q", "--allow-empty", "-m", "initial");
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
    const other = initRepo(path.join(tmp, "other"));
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

test("run-post-merge-actions runs the actions of the named checkout under an inherited GIT_DIR", () => {
  withRepos(({ tmp, target, run }) => {
    const marker = path.join(tmp, "toplevel.txt");
    writeFileSync(path.join(target, ".devloops"), [
      "version: 1", "postMerge:", "  actions:", "    - name: toplevel", `      run: git rev-parse HEAD > '${marker}'`, "",
    ].join("\n"));
    const result = run("run-post-merge-actions", ["--repo-root", target]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(marker, "utf8").trim(), git(target, "rev-parse", "HEAD"));
  });
});
