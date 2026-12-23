import { test, afterAll } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { HOOK_COMMIT_SUBJECT } from "@dev-loops/core/github/ask-hook-commit";
import { OPERATOR_PATH_EVALUATION_RECOVERY, OPERATOR_PATH_RECOVERY, resolveOperatorPathRefusal } from "../../scripts/github/_operator-path-commits.mjs";

const HOOK = ".claude/hooks/a.mjs";
const WRAPPER = "scripts/github/merge-pr.mjs";
const dirs = [];
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

// A repository with a `main` base that holds both protected paths, checked out on branch `pr`.
function makeRepo() {
  const root = mkdtempSync(path.join(os.tmpdir(), "operator-paths-"));
  dirs.push(root);
  const env = { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_SYSTEM: os.devNull };
  const git = (...args) => execFileSync("git", args, { cwd: root, env, encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"] }).trim();
  const write = (file, text) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  };
  const commit = (subject) => {
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", subject);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main");
  git("config", "user.name", "t");
  git("config", "user.email", "t@example.com");
  git("config", "core.ignorecase", "false");
  write(HOOK, "one\ntwo\nthree\nfour\nfive\n");
  write(WRAPPER, "base\n");
  write("src/x.mjs", "base\n");
  commit("chore: base");
  git("checkout", "-q", "-b", "pr");
  const check = (opts = {}) => resolveOperatorPathRefusal({ base: "main", head: git("rev-parse", "HEAD"), repoRoot: root, ...opts });
  return { root, git, write, commit, check };
}

function assertNamed(refusal, sha, subject, file) {
  assert.ok(refusal, "expected a refusal");
  assert.ok(refusal.reason.includes(`${sha} ${JSON.stringify(subject)}`), refusal.reason);
  assert.ok(refusal.reason.includes(JSON.stringify(file)), refusal.reason);
  assert.equal(refusal.recovery, OPERATOR_PATH_RECOVERY);
}

const refusedChanges = {
  "a merge wrapper edit": { file: WRAPPER, change: (repo) => repo.write(WRAPPER, "lane\n") },
  "a hook edit": { file: HOOK, change: (repo) => repo.write(HOOK, "lane\n") },
  "a deletion": { file: HOOK, change: (repo) => repo.git("rm", "-q", HOOK) },
  "a mode-only change": { file: HOOK, change: (repo) => chmodSync(path.join(repo.root, HOOK), 0o755) },
  "a rename out of .claude/hooks/": { file: HOOK, change: (repo) => repo.git("mv", HOOK, "src/a.mjs") },
  // Added through the index, so a case-insensitive file system does not fold the path into .claude/hooks.
  "a case-variant path": {
    file: ".Claude/Hooks/a.mjs",
    change: (repo) => {
      const blob = repo.git("rev-parse", "HEAD:src/x.mjs");
      repo.git("update-index", "--add", "--cacheinfo", `100644,${blob},.Claude/Hooks/a.mjs`);
      repo.git("commit", "-q", "-m", "fix(x): y");
    },
    committed: true,
  },
};

for (const [name, { file, change, committed }] of Object.entries(refusedChanges)) {
  test(`refuses ${name} in a commit without the operator subject`, () => {
    const repo = makeRepo();
    change(repo);
    const sha = committed ? repo.git("rev-parse", "HEAD") : repo.commit("fix(x): y");
    assertNamed(repo.check(), sha, "fix(x): y", file);
  });
}

test("refuses a side-branch commit that a later commit reverts before the merge back", () => {
  const repo = makeRepo();
  repo.git("checkout", "-q", "-b", "side");
  repo.write(HOOK, "side\n");
  const sha = repo.commit("fix(x): y");
  repo.git("revert", "--no-edit", sha);
  repo.git("checkout", "-q", "pr");
  repo.write("src/x.mjs", "lane\n");
  repo.commit("fix(x): lane");
  repo.git("merge", "-q", "--no-ff", "-m", "merge side", "side");
  assertNamed(repo.check(), sha, "fix(x): y", HOOK);
});

test("refuses a protected path that only a merge commit changes", () => {
  const repo = makeRepo();
  repo.git("checkout", "-q", "-b", "side");
  repo.write("src/x.mjs", "side\n");
  repo.commit("fix(x): side");
  repo.git("checkout", "-q", "pr");
  repo.git("merge", "-q", "--no-ff", "--no-commit", "side");
  repo.write(HOOK, "evil merge\n");
  repo.commit("merge side");
  const refusal = repo.check();
  assert.ok(refusal.reason.includes(`changed by no operator commit: ${JSON.stringify(HOOK)}`), refusal.reason);
  assert.equal(refusal.recovery, OPERATOR_PATH_RECOVERY);
});

test("passes an operator commit that a clean base merge touches again", () => {
  const repo = makeRepo();
  repo.write(HOOK, "operator\ntwo\nthree\nfour\nfive\n");
  repo.commit(HOOK_COMMIT_SUBJECT);
  repo.git("checkout", "-q", "main");
  repo.write(HOOK, "one\ntwo\nthree\nfour\nbase\n");
  repo.commit("chore: base hook change");
  repo.git("checkout", "-q", "pr");
  repo.git("merge", "-q", "--no-ff", "-m", "merge main", "main");
  assert.equal(repo.check(), null);
});

test("passes a merge that brings the base version of a protected path", () => {
  const repo = makeRepo();
  repo.write("src/x.mjs", "lane\n");
  repo.commit("fix(x): lane");
  repo.git("checkout", "-q", "main");
  repo.write(HOOK, "base change\n");
  repo.commit("chore: base hook change");
  repo.git("checkout", "-q", "pr");
  repo.git("merge", "-q", "--no-ff", "-m", "merge main", "main");
  assert.equal(repo.check(), null);
});

test("passes operator commits on protected paths next to lane commits on other paths", () => {
  const repo = makeRepo();
  repo.write(HOOK, "operator\n");
  repo.commit(HOOK_COMMIT_SUBJECT);
  repo.write("src/x.mjs", "lane\n");
  repo.commit("fix(x): lane");
  assert.equal(repo.check(), null);
});

test("passes a plain git commit of the merge wrapper with the operator subject", () => {
  const repo = makeRepo();
  repo.write(WRAPPER, "operator\n");
  repo.commit(HOOK_COMMIT_SUBJECT);
  assert.equal(repo.check(), null);
});

test("passes a PR with no protected path", () => {
  const repo = makeRepo();
  repo.write("src/x.mjs", "lane\n");
  repo.commit("fix(x): lane");
  assert.equal(repo.check(), null);
});

const throwing = (error) => () => { throw error; };
for (const [name, opts] of Object.entries({
  "the git runner throws": { runGit: throwing(new Error("git exploded")) },
  "git times out": { runGit: throwing(Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" })) },
  "the head SHA is unknown": { head: "0123456789012345678901234567890123456789" },
})) {
  test(`fails closed when ${name}`, () => {
    const refusal = makeRepo().check(opts);
    assert.match(refusal.reason, /could not be evaluated/);
    assert.equal(refusal.recovery, OPERATOR_PATH_EVALUATION_RECOVERY);
  });
}

test("ignores an inherited GIT_DIR", () => {
  const repo = makeRepo();
  repo.write(HOOK, "lane\n");
  repo.commit("fix(x): y");
  const previous = process.env.GIT_DIR;
  process.env.GIT_DIR = path.join(repo.root, "nowhere");
  try {
    assert.equal(repo.check().recovery, OPERATOR_PATH_RECOVERY);
  } finally {
    if (previous === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = previous;
  }
});
