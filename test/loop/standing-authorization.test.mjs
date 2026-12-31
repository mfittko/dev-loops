import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";

import { defaultFetchOrigin } from "../../scripts/loop/_fetch-origin.mts";
import { readDefaultBranchConfig } from "../../scripts/loop/standing-authorization.mts";

const noFetch = () => {};
const CONFIG_YAML = "version: 1\nautonomy:\n  humanMergeOnly: true\n";

function repoWithDefaultBranch(devloops) {
  const dir = mkdtempSync(join(tmpdir(), "default-branch-config-"));
  const git = (...args) => execFileSync("git", args, { cwd: dir, stdio: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).toString();
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, ".devloops"), devloops);
  git("add", ".devloops");
  git("commit", "-q", "-m", "init");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  return { dir, git };
}

test("the config is read from origin/<defaultBranch> and a worktree-only change is ignored", () => {
  const { dir } = repoWithDefaultBranch("version: 1\n");
  try {
    writeFileSync(join(dir, ".devloops"), CONFIG_YAML);
    const r = readDefaultBranchConfig({ repoRoot: dir, defaultBranch: "main", fetchOrigin: noFetch });
    assert.equal(r.ok, true);
    assert.equal(r.parsed.autonomy, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an ambient GIT_DIR pointing at a foreign repo does not redirect the read", () => {
  const { dir: foreign } = repoWithDefaultBranch(CONFIG_YAML);
  const { dir } = repoWithDefaultBranch("version: 1\n");
  const prior = process.env.GIT_DIR;
  process.env.GIT_DIR = join(foreign, ".git");
  try {
    assert.equal(readDefaultBranchConfig({ repoRoot: dir, defaultBranch: "main", fetchOrigin: noFetch }).parsed.autonomy, undefined);
  } finally {
    if (prior === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = prior;
    rmSync(dir, { recursive: true, force: true });
    rmSync(foreign, { recursive: true, force: true });
  }
});

test("a PR-head-only change is ignored; the default-branch config is honored", () => {
  const { dir, git } = repoWithDefaultBranch(CONFIG_YAML);
  try {
    git("checkout", "-q", "-b", "pr-head");
    writeFileSync(join(dir, ".devloops"), "version: 1\n");
    git("commit", "-q", "-am", "drop the key on the PR head");
    assert.equal(readDefaultBranchConfig({ repoRoot: dir, defaultBranch: "main", fetchOrigin: noFetch }).parsed.autonomy.humanMergeOnly, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an unparsable default-branch .devloops is malformed, an absent one is missing", () => {
  const { dir } = repoWithDefaultBranch("version: [unclosed\n");
  try {
    assert.equal(readDefaultBranchConfig({ repoRoot: dir, defaultBranch: "main", fetchOrigin: noFetch }).state, "malformed");
    assert.equal(readDefaultBranchConfig({ repoRoot: dir, defaultBranch: "nope", fetchOrigin: noFetch }).state, "missing");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  for (const source of ["", "# only a comment\n", "text\n", "- item\n"]) {
    const refused = readDefaultBranchConfig({ repoRoot: ".", defaultBranch: "main", git: fakeGit({ files: { ".devloops": source } }), fetchOrigin: noFetch });
    assert.equal(refused.state, "malformed", JSON.stringify(source));
    assert.match(refused.detail, /^\.devloops on origin\/main is not a mapping/);
  }
  // The forms the loader accepts, the JSON retry of a bare file included.
  for (const source of ["version: 1\n", "{\"version\":1,\"queue\":{},\"queue\":{}}"]) {
    const read = readDefaultBranchConfig({ repoRoot: ".", defaultBranch: "main", git: fakeGit({ files: { ".devloops": source } }), fetchOrigin: noFetch });
    assert.deepEqual([read.ok, read.parsed?.version], [true, 1], JSON.stringify(source));
  }
});

test("a failed fetch refuses with fetch_failed and never reads the local ref", () => {
  const { dir } = repoWithDefaultBranch(CONFIG_YAML);
  try {
    const failing = () => { throw new Error("network down"); };
    const r = readDefaultBranchConfig({ repoRoot: dir, defaultBranch: "main", fetchOrigin: failing });
    assert.equal(r.ok, false);
    assert.equal(r.state, "fetch_failed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the default fetch is bounded, prompt-free and separates the branch with --", () => {
  const calls = [];
  defaultFetchOrigin("main", { repoRoot: "/r" }, (cmd, args, opts) => calls.push({ cmd, args, opts }));
  assert.equal(calls[0].cmd, "git");
  assert.deepEqual(calls[0].args, ["fetch", "origin", "--", "main"]);
  assert.equal(calls[0].opts.timeout, 30000);
  assert.equal(calls[0].opts.killSignal, "SIGKILL");
  assert.equal(calls[0].opts.env.GIT_TERMINAL_PROMPT, "0");
  assert.equal(calls[0].opts.cwd, "/r");
});

test("a fetch timeout from the default fetch yields fetch_failed", () => {
  const timeout = () => { throw Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" }); };
  const r = readDefaultBranchConfig({
    repoRoot: ".", defaultBranch: "main",
    fetchOrigin: (branch, ctx) => defaultFetchOrigin(branch, ctx, timeout),
  });
  assert.equal(r.state, "fetch_failed");
});

test("the reader fetches the default branch before reading", () => {
  const { dir } = repoWithDefaultBranch(CONFIG_YAML);
  try {
    const calls = [];
    const r = readDefaultBranchConfig({ repoRoot: dir, defaultBranch: "main", fetchOrigin: (branch) => calls.push(branch) });
    assert.deepEqual(calls, ["main"]);
    assert.equal(r.ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function fakeGit({ files = {}, showFails = [], lsFails = false }) {
  return (args) => {
    if (args[0] === "rev-parse") return "sha\n";
    if (args[0] === "ls-tree") {
      if (lsFails) throw new Error("ls-tree failed");
      const name = args[args.length - 1];
      return name in files ? `${name}\n` : "";
    }
    if (args[0] === "show") {
      const name = args[1].split(":")[1];
      if (showFails.includes(name)) throw new Error("show failed");
      return files[name];
    }
    throw new Error(`unexpected git ${args.join(" ")}`);
  };
}

test("the first existing .devloops file wins and a later valid file is never consulted", () => {
  const git = fakeGit({ files: { ".devloops": "version: 1\n", ".devloops.yaml": CONFIG_YAML } });
  const r = readDefaultBranchConfig({ repoRoot: ".", defaultBranch: "main", git, fetchOrigin: noFetch });
  assert.equal(r.parsed.autonomy, undefined, "bare .devloops has no key; .devloops.yaml is shadowed");
});

test("an existing .devloops that git cannot show is malformed and does not fall through", () => {
  const git = fakeGit({ files: { ".devloops": CONFIG_YAML, ".devloops.yaml": CONFIG_YAML }, showFails: [".devloops"] });
  const r = readDefaultBranchConfig({ repoRoot: ".", defaultBranch: "main", git, fetchOrigin: noFetch });
  assert.equal(r.ok, false);
  assert.equal(r.state, "malformed");
});

test("a path-absent report falls through to the next filename; a listing failure is malformed", () => {
  const git = fakeGit({ files: { ".devloops.yml": CONFIG_YAML } });
  assert.equal(readDefaultBranchConfig({ repoRoot: ".", defaultBranch: "main", git, fetchOrigin: noFetch }).ok, true);
  const broken = fakeGit({ lsFails: true });
  assert.equal(readDefaultBranchConfig({ repoRoot: ".", defaultBranch: "main", git: broken, fetchOrigin: noFetch }).state, "malformed");
});

test("the default branch comes from the full symbolic ref, so a local origin/<branch> branch cannot make it null (--short would disambiguate to remotes/origin/<branch>)", () => {
  const calls = [];
  const git = (args) => {
    calls.push(args);
    if (args[0] === "symbolic-ref") return "refs/remotes/origin/release/2026\n";
    return fakeGit({ files: { ".devloops": CONFIG_YAML } })(args);
  };
  const r = readDefaultBranchConfig({ repoRoot: "/nonexistent", git, fetchOrigin: noFetch });
  assert.equal(r.defaultBranch, "release/2026");
  assert.deepEqual(calls[0], ["symbolic-ref", "refs/remotes/origin/HEAD"]);
});

test("an unresolved origin/HEAD refuses with default_branch_unresolved instead of guessing main", () => {
  const git = () => { throw new Error("no origin/HEAD"); };
  const r = readDefaultBranchConfig({ repoRoot: "/nonexistent", git, fetchOrigin: noFetch });
  assert.equal(r.ok, false);
  assert.equal(r.state, "default_branch_unresolved");
  const empty = readDefaultBranchConfig({ repoRoot: "/nonexistent", git: () => "refs/remotes/origin/\n", fetchOrigin: noFetch });
  assert.equal(empty.ok, false);
  assert.equal(empty.state, "default_branch_unresolved");
});

test("a .devloops.json source is parsed as JSON, so YAML-only content is malformed", () => {
  const git = fakeGit({ files: { ".devloops.json": CONFIG_YAML } });
  const r = readDefaultBranchConfig({ repoRoot: ".", defaultBranch: "main", git, fetchOrigin: noFetch });
  assert.equal(r.ok, false);
  assert.equal(r.state, "malformed");
});
