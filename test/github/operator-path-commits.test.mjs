import { test, afterAll } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { HOOK_COMMIT_SUBJECT } from "@dev-loops/core/github/ask-hook-commit";
import { OPERATOR_PATH_BASE_RECOVERY, OPERATOR_PATH_EVALUATION_RECOVERY, OPERATOR_PATH_RECOVERY, resolveOperatorPathRefusal } from "../../scripts/github/_operator-path-commits.mjs";

const HOOK = ".claude/hooks/a.mjs";
const WRAPPER = "scripts/github/merge-pr.mjs";
const dirs = [];
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const env = { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_SYSTEM: os.devNull };
const gitIn = (cwd) => (...args) => execFileSync("git", args, { cwd, env, encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"] }).trim();
const tempDir = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "operator-paths-"));
  dirs.push(dir);
  return dir;
};

// A repository with a bare `origin` whose default branch `main` holds both protected paths, checked out on branch `pr`.
function makeRepo() {
  const root = tempDir();
  const origin = tempDir();
  const git = gitIn(root);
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
  gitIn(origin)("init", "-q", "--bare", "-b", "main");
  git("remote", "add", "origin", origin);
  git("push", "-q", "origin", "main");
  git("checkout", "-q", "-b", "pr");
  const check = (opts = {}) => resolveOperatorPathRefusal({ base: "origin/main", head: git("rev-parse", "HEAD"), repoRoot: root, ...opts });
  return { root, origin, git, write, commit, check };
}

// The same repository with a second base `integration` on `origin`; `pr` starts from it.
function makeSyncRepo() {
  const repo = makeRepo();
  repo.git("push", "-q", "origin", "main:integration");
  repo.check = (opts = {}) => resolveOperatorPathRefusal({ base: "origin/integration", head: repo.git("rev-parse", "HEAD"), repoRoot: repo.root, ...opts });
  return repo;
}

// A commit on `main`, pushed to `origin`; returns to `pr`.
function commitOnMain(repo, files, subject = "fix(x): squash (#12)") {
  repo.git("checkout", "-q", "main");
  for (const [file, text] of Object.entries(files)) repo.write(file, text);
  const sha = repo.commit(subject);
  repo.git("push", "-q", "origin", "main");
  repo.git("checkout", "-q", "pr");
  return sha;
}

// An operator commit on the second base, which `pr` then contains.
function commitOnIntegration(repo, files) {
  for (const [file, text] of Object.entries(files)) repo.write(file, text);
  repo.commit(HOOK_COMMIT_SUBJECT);
  repo.git("push", "-q", "origin", "pr:integration");
}

const mergeMain = (repo) => repo.git("merge", "-q", "--no-ff", "-m", "merge main", "main");

// Merges `ref` and sets each file before the merge commit, so the merge commit itself carries the content.
function mergeWith(repo, ref, files) {
  try {
    repo.git("merge", "-q", "--no-ff", "--no-commit", ref);
  } catch (error) {
    if (!repo.git("diff", "--name-only", "--diff-filter=U")) throw error;
  }
  for (const [file, text] of Object.entries(files)) repo.write(file, text);
  repo.commit(`merge ${ref}`);
}

function assertBaseRefusal(refusal, file) {
  assert.ok(refusal, "expected a refusal");
  assert.ok(refusal.reason.includes(`changed by no operator commit: ${JSON.stringify(file)}`), refusal.reason);
  assert.equal(refusal.recovery, OPERATOR_PATH_BASE_RECOVERY);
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
  commitOnMain(repo, { [HOOK]: "one\ntwo\nthree\nfour\nbase\n" }, "chore: base hook change");
  mergeMain(repo);
  assert.equal(repo.check(), null);
});

test("passes a merge that brings the base version of a protected path", () => {
  const repo = makeRepo();
  repo.write("src/x.mjs", "lane\n");
  repo.commit("fix(x): lane");
  commitOnMain(repo, { [HOOK]: "base change\n" }, "chore: base hook change");
  mergeMain(repo);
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

test("on a second base, passes a merge of default-branch commits that change protected paths", () => {
  const repo = makeSyncRepo();
  commitOnMain(repo, { [HOOK]: "approved\n", [WRAPPER]: "approved\n" });
  mergeMain(repo);
  assert.equal(repo.check(), null);
});

test("on a second base, refuses a lane commit and does not name the merged default-branch commit", () => {
  const repo = makeSyncRepo();
  const upstream = commitOnMain(repo, { [HOOK]: "approved\n" });
  repo.write(WRAPPER, "lane\n");
  const lane = repo.commit("fix(x): lane");
  mergeMain(repo);
  const refusal = repo.check();
  assert.ok(refusal.reason.includes(`commit ${lane} "fix(x): lane" changes ${JSON.stringify(WRAPPER)}`), refusal.reason);
  assert.ok(!refusal.reason.includes(upstream), refusal.reason);
  assert.ok(!refusal.reason.includes(JSON.stringify(HOOK)), refusal.reason);
  assert.equal(refusal.recovery, OPERATOR_PATH_BASE_RECOVERY);
});

// Both `integration` (by an operator commit) and `main` change the same hook line.
function makeConflict() {
  const repo = makeSyncRepo();
  commitOnIntegration(repo, { [HOOK]: "integration\ntwo\nthree\nfour\nfive\n" });
  commitOnMain(repo, { [HOOK]: "approved\ntwo\nthree\nfour\nfive\n" });
  return repo;
}

test("on a second base, refuses a conflict resolution in a protected path", () => {
  const repo = makeConflict();
  mergeWith(repo, "main", { [HOOK]: "resolved by the lane\n" });
  assertBaseRefusal(repo.check(), HOOK);
});

test("on a second base, refuses an edit that a merge without a conflict adds to a protected path", () => {
  const repo = makeSyncRepo();
  commitOnMain(repo, { [HOOK]: "approved\n" });
  mergeWith(repo, "main", { [HOOK]: "approved\nextra\n" });
  assertBaseRefusal(repo.check(), HOOK);
});

test("on a second base, refuses a mode change that a merge adds to the default-branch content", () => {
  const repo = makeSyncRepo();
  commitOnMain(repo, { [HOOK]: "approved\n" });
  repo.git("merge", "-q", "--no-ff", "--no-commit", "main");
  chmodSync(path.join(repo.root, HOOK), 0o755);
  repo.commit("merge main");
  assertBaseRefusal(repo.check(), HOOK);
});

test("on a second base, refuses a merge that restores the default-branch version of an unchanged path", () => {
  const repo = makeSyncRepo();
  commitOnIntegration(repo, { [HOOK]: "integration only\n" });
  commitOnMain(repo, { "src/y.mjs": "main\n" });
  mergeMain(repo);
  repo.git("checkout", "-q", "-b", "side");
  repo.write("src/x.mjs", "side\n");
  repo.commit("fix(x): side");
  repo.git("checkout", "-q", "pr");
  mergeWith(repo, "side", { [HOOK]: "one\ntwo\nthree\nfour\nfive\n" });
  assertBaseRefusal(repo.check(), HOOK);
});

test("on a second base, the recovery passes: the default-branch version, then an operator commit", () => {
  const repo = makeConflict();
  mergeWith(repo, "main", { [HOOK]: "approved\ntwo\nthree\nfour\nfive\n" });
  assert.equal(repo.check(), null);
  repo.write(HOOK, "approved\ntwo\nthree\nfour\nfurther\n");
  repo.commit(HOOK_COMMIT_SUBJECT);
  assert.equal(repo.check(), null);
});

// `pr` holds one lane commit on a hook, on top of `integration`.
function makeLaneHook() {
  const repo = makeSyncRepo();
  repo.write(HOOK, "lane\n");
  repo.lane = repo.commit("fix(x): lane");
  return repo;
}

function assertLaneRefused(repo, recovery = OPERATOR_PATH_BASE_RECOVERY) {
  const refusal = repo.check();
  assert.ok(refusal, "expected a refusal");
  assert.ok(refusal.reason.includes(`commit ${repo.lane} "fix(x): lane"`), refusal.reason);
  assert.equal(refusal.recovery, recovery);
}

test("reads no local ref as the default branch", () => {
  const repo = makeLaneHook();
  repo.git("branch", "-f", "main", repo.lane);
  repo.git("update-ref", "refs/remotes/origin/main", repo.lane);
  repo.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  assertLaneRefused(repo);
});

test("ignores a replace ref that gives a lane commit the operator subject, on a PR into the default branch", () => {
  const repo = makeRepo();
  repo.write(HOOK, "lane\n");
  repo.lane = repo.commit("fix(x): lane");
  const fake = repo.git("commit-tree", `${repo.lane}^{tree}`, "-p", `${repo.lane}^`, "-m", HOOK_COMMIT_SUBJECT);
  repo.git("replace", repo.lane, fake);
  assertLaneRefused(repo, OPERATOR_PATH_RECOVERY);
});

// Each entry gives the default-branch tip the lane commit as a second parent, in local data only.
for (const [name, forge] of Object.entries({
  "a replace ref": (repo, tip, parent) => repo.git("replace", "--graft", tip, parent, repo.lane),
  "a graft": (repo, tip, parent) => repo.write(".git/info/grafts", `${tip} ${parent} ${repo.lane}\n`),
})) {
  test(`ignores ${name} that makes a lane commit an ancestor of the default branch`, () => {
    const repo = makeLaneHook();
    const tip = commitOnMain(repo, { "src/y.mjs": "main\n" });
    forge(repo, tip, repo.git("rev-parse", `${tip}^`));
    assertLaneRefused(repo);
  });
}

test("counts only the exact HEAD lines when a pushed branch x/HEAD points at a lane commit", () => {
  const repo = makeLaneHook();
  repo.git("push", "-q", "origin", "pr:refs/heads/x/HEAD");
  // Git lists the exact HEAD lines first, so the answer is reordered to put the branch line ahead of them.
  const lsRemote = () => `${repo.lane}\trefs/heads/x/HEAD\n${repo.git("ls-remote", "--symref", "origin", "HEAD")}\n`;
  const check = repo.check;
  repo.check = () => check({ runGit: runner({ "ls-remote": lsRemote }) });
  assertLaneRefused(repo);
});

test("fetches the current default-branch commit that the clone does not have", () => {
  const repo = makeSyncRepo();
  commitOnMain(repo, { [HOOK]: "approved\n" });
  mergeMain(repo);
  const other = tempDir();
  gitIn(other)("clone", "-q", repo.origin, ".");
  // A newer hook commit on the tip: only the merged commit, never the tip, matches the head.
  writeFileSync(path.join(other, HOOK), "newer\n");
  gitIn(other)("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-a", "-m", "fix(x): newer");
  gitIn(other)("push", "-q", "origin", "main");
  const newer = gitIn(other)("rev-parse", "HEAD");
  assert.throws(() => repo.git("cat-file", "-e", newer));
  const refs = repo.git("for-each-ref");
  assert.equal(repo.check(), null);
  assert.equal(repo.git("for-each-ref"), refs);
});

test("an evaluation refusal of the default runner carries no git advice", () => {
  const repo = makeRepo();
  repo.git("checkout", "-q", "--orphan", "orphan");
  repo.commit("chore: orphan");
  const refusal = repo.check();
  assert.match(refusal.reason, /could not be evaluated/);
  assert.doesNotMatch(refusal.reason, /hint:/);
});

// Runs real git, except for the subcommands in `answers`.
function runner(answers = {}, calls = []) {
  return (args, { repoRoot }) => {
    calls.push(args[0]);
    return answers[args[0]] ? answers[args[0]]() : execFileSync("git", args, { cwd: repoRoot, env, encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"] });
  };
}

for (const [name, { answers, reason }] of Object.entries({
  "read": { answers: () => ({ "ls-remote": () => { throw new Error("no route to origin"); } }), reason: /no route to origin/ },
  "fetched": { answers: () => ({ fetch: () => { throw new Error("fetch failed"); } }), reason: /fetch failed/ },
  "resolved from exact HEAD lines": {
    answers: (lane) => ({ "ls-remote": () => `ref: refs/heads/main\trefs/heads/x/HEAD\n${lane}\trefs/heads/x/HEAD\n` }),
    reason: /named no default branch/,
  },
})) {
  test(`fails closed when the default branch cannot be ${name}`, () => {
    const repo = makeLaneHook();
    const refusal = repo.check({ runGit: runner(answers(repo.lane)) });
    assert.match(refusal.reason, /could not be evaluated/);
    assert.match(refusal.reason, reason);
    assert.equal(refusal.recovery, OPERATOR_PATH_EVALUATION_RECOVERY);
  });
}

test("a passing check makes no ls-remote or fetch call", () => {
  const repo = makeRepo();
  repo.write(HOOK, "operator\n");
  repo.commit(HOOK_COMMIT_SUBJECT);
  const calls = [];
  assert.equal(repo.check({ runGit: runner({}, calls) }), null);
  assert.deepEqual([...new Set(calls)].sort(), ["diff", "diff-tree", "log", "rev-list"]);
});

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
