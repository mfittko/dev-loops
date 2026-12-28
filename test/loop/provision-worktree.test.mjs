import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  lstatSync,
  readlinkSync,
  existsSync,
  symlinkSync,
  cpSync,
  copyFileSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { initGitFixture, runGitFixture } from "../_helpers.mjs";

import {
  provisionWorktree,
  parseProvisionWorktreeCliArgs,
} from "../../scripts/loop/provision-worktree.mjs";

// ---------------------------------------------------------------------------
// Fixture: a main checkout with a .devloops and a worktree dir.
// ---------------------------------------------------------------------------

function makeFixture(devloops) {
  const base = mkdtempSync(path.join(tmpdir(), "wt-prov-"));
  const repoRoot = path.join(base, "main");
  const worktreePath = path.join(base, "wt");
  mkdirSync(repoRoot, { recursive: true });
  mkdirSync(worktreePath, { recursive: true });
  writeFileSync(path.join(repoRoot, ".devloops"), devloops);
  return { base, repoRoot, worktreePath, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

// ---------------------------------------------------------------------------
// Arg parsing
// ---------------------------------------------------------------------------

test("parseProvisionWorktreeCliArgs: requires --worktree-path and --repo-root", () => {
  assert.throws(() => parseProvisionWorktreeCliArgs(["--repo-root", "/r"]), /worktree-path/);
  assert.throws(() => parseProvisionWorktreeCliArgs(["--worktree-path", "/w"]), /repo-root/);
});

test("parseProvisionWorktreeCliArgs: --help short-circuits", () => {
  assert.equal(parseProvisionWorktreeCliArgs(["--help"]).help, true);
});

// ---------------------------------------------------------------------------
// Copy
// ---------------------------------------------------------------------------

test("provision: copies a literal file", async () => {
  const fx = makeFixture("version: 1\nworktree:\n  entries:\n    - path: config/app.yml\n      mode: copy\n");
  try {
    mkdirSync(path.join(fx.repoRoot, "config"));
    writeFileSync(path.join(fx.repoRoot, "config/app.yml"), "key: value\n");

    const res = await provisionWorktree({ worktreePath: fx.worktreePath, repoRoot: fx.repoRoot });
    assert.equal(res.ok, true);
    assert.equal(res.summary.copied, 1);
    const dest = path.join(fx.worktreePath, "config/app.yml");
    assert.equal(readFileSync(dest, "utf8"), "key: value\n");
  } finally {
    fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Symlink a directory (absolute)
// ---------------------------------------------------------------------------

test("provision: symlinks a directory with an absolute target", async () => {
  const fx = makeFixture("version: 1\nworktree:\n  entries:\n    - path: data/big\n      mode: link\n");
  try {
    mkdirSync(path.join(fx.repoRoot, "data/big"), { recursive: true });
    writeFileSync(path.join(fx.repoRoot, "data/big/blob.bin"), "x");

    const res = await provisionWorktree({ worktreePath: fx.worktreePath, repoRoot: fx.repoRoot });
    assert.equal(res.summary.linked, 1);
    const dest = path.join(fx.worktreePath, "data/big");
    assert.ok(lstatSync(dest).isSymbolicLink());
    const target = readlinkSync(dest);
    assert.ok(path.isAbsolute(target), `expected absolute symlink, got ${target}`);
    assert.equal(target, path.join(fx.repoRoot, "data/big"));
  } finally {
    fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Glob expansion
// ---------------------------------------------------------------------------

test("provision: expands a glob pattern", async () => {
  const fx = makeFixture("version: 1\nworktree:\n  entries:\n    - path: 'config/*.yml'\n      mode: copy\n");
  try {
    mkdirSync(path.join(fx.repoRoot, "config"));
    writeFileSync(path.join(fx.repoRoot, "config/a.yml"), "a");
    writeFileSync(path.join(fx.repoRoot, "config/b.yml"), "b");
    writeFileSync(path.join(fx.repoRoot, "config/c.txt"), "c");

    const res = await provisionWorktree({ worktreePath: fx.worktreePath, repoRoot: fx.repoRoot });
    assert.equal(res.summary.copied, 2);
    assert.ok(existsSync(path.join(fx.worktreePath, "config/a.yml")));
    assert.ok(existsSync(path.join(fx.worktreePath, "config/b.yml")));
    assert.ok(!existsSync(path.join(fx.worktreePath, "config/c.txt")));
  } finally {
    fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Fail-soft on missing source
// ---------------------------------------------------------------------------

test("provision: missing source fails soft (warns, continues, ok)", async () => {
  const fx = makeFixture("version: 1\nworktree:\n  entries:\n    - path: config/absent.yml\n      mode: copy\n");
  try {
    const res = await provisionWorktree({ worktreePath: fx.worktreePath, repoRoot: fx.repoRoot });
    assert.equal(res.ok, true);
    assert.equal(res.summary.copied, 0);
    assert.ok(res.summary.warnings >= 1);
    // literal missing path → skip with source-missing reason
    assert.ok(res.actions.some((a) => a.mode === "skip" && a.reason === "source-missing"));
  } finally {
    fx.cleanup();
  }
});

test("provision: empty glob fails soft", async () => {
  const fx = makeFixture("version: 1\nworktree:\n  entries:\n    - path: 'config/*.nope'\n      mode: copy\n");
  try {
    const res = await provisionWorktree({ worktreePath: fx.worktreePath, repoRoot: fx.repoRoot });
    assert.equal(res.ok, true);
    assert.ok(res.actions.some((a) => a.mode === "skip" && a.reason === "no-match"));
  } finally {
    fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Path traversal rejection
// ---------------------------------------------------------------------------

test("provision: rejects a path-traversal source", async () => {
  const fx = makeFixture("version: 1\nworktree:\n  entries:\n    - path: ../outside/secret\n      mode: copy\n");
  try {
    // create the outside file to prove it is rejected on path, not existence
    mkdirSync(path.join(fx.base, "outside"), { recursive: true });
    writeFileSync(path.join(fx.base, "outside/secret"), "leak");

    const res = await provisionWorktree({ worktreePath: fx.worktreePath, repoRoot: fx.repoRoot });
    assert.equal(res.ok, true);
    assert.equal(res.summary.rejected, 1);
    assert.equal(res.summary.copied, 0);
    assert.ok(!existsSync(path.join(fx.worktreePath, "secret")));
  } finally {
    fx.cleanup();
  }
});

test("provision: rejects a source that is a symlink escaping the main checkout", async () => {
  const fx = makeFixture("version: 1\nworktree:\n  entries:\n    - path: config/leak\n      mode: copy\n");
  try {
    // outside the repo: a real secret
    mkdirSync(path.join(fx.base, "outside"), { recursive: true });
    writeFileSync(path.join(fx.base, "outside/secret"), "leak");
    // lexically-inside source path, but it's a symlink pointing outside repoRoot
    mkdirSync(path.join(fx.repoRoot, "config"));
    symlinkSync(path.join(fx.base, "outside/secret"), path.join(fx.repoRoot, "config/leak"));

    const res = await provisionWorktree({ worktreePath: fx.worktreePath, repoRoot: fx.repoRoot });
    assert.equal(res.ok, true);
    assert.equal(res.summary.rejected, 1);
    assert.equal(res.summary.copied, 0);
    assert.ok(!existsSync(path.join(fx.worktreePath, "config/leak")));
  } finally {
    fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Idempotent reuse
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Fail-closed: a config with load/validation errors yields zero CONFIG-DRIVEN
// actions. The workspace self-link (#1144) is unconditional — a structural
// need, not a config-driven copy/link entry — so it still runs.
// ---------------------------------------------------------------------------

test("provision: config with errors yields zero config-driven actions (fail-closed)", async () => {
  const fx = makeFixture("version: 1\nworktree:\n  entries:\n    - path: config/app.yml\n      mode: copy\n");
  try {
    // A real, present source — proves the EMPTY treatment is driven by the
    // config errors, not by a missing file.
    mkdirSync(path.join(fx.repoRoot, "config"));
    writeFileSync(path.join(fx.repoRoot, "config/app.yml"), "key: value\n");

    const loadConfig = async () => ({
      config: { version: 1, worktree: { entries: [{ path: "config/app.yml", mode: "copy" }] } },
      errors: [{ field: "worktree.entries", reason: "invalid" }],
    });

    const res = await provisionWorktree(
      { worktreePath: fx.worktreePath, repoRoot: fx.repoRoot },
      { loadConfig },
    );
    assert.equal(res.ok, true);
    // Only the unconditional self-links remain (no agents/ sources in the fixture).
    assert.deepEqual(res.actions.map((a) => a.entry), ["node_modules/@dev-loops/core", "node_modules/@dev-loops/gh-wire"]);
    assert.equal(res.summary.copied, 0);
    assert.equal(res.summary.linked, 0);
    assert.ok(res.summary.warnings >= 1, "one WARN about the invalid config");
    assert.ok(!existsSync(path.join(fx.worktreePath, "config/app.yml")));
  } finally {
    fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Fail-soft on a per-entry copy/link error (e.g. EACCES / ENOTDIR): one entry
// fails but is recorded as a skip and the run does NOT throw; others process.
// ---------------------------------------------------------------------------

test("provision: a per-entry copy failure is recorded as skip and does not throw", async () => {
  const fx = makeFixture(
    "version: 1\nworktree:\n  entries:\n    - path: blocked/file.yml\n      mode: copy\n    - path: ok.yml\n      mode: copy\n",
  );
  try {
    mkdirSync(path.join(fx.repoRoot, "blocked"));
    writeFileSync(path.join(fx.repoRoot, "blocked/file.yml"), "x");
    writeFileSync(path.join(fx.repoRoot, "ok.yml"), "y");
    // Make the failing entry's dest parent (worktree/blocked) a FILE so
    // mkdir(recursive) for blocked/file.yml throws ENOTDIR — a genuine
    // per-entry fs failure. The "ok.yml" entry is independent and must still copy.
    writeFileSync(path.join(fx.worktreePath, "blocked"), "not a dir");

    // Must not throw despite the per-entry failure.
    const res = await provisionWorktree({ worktreePath: fx.worktreePath, repoRoot: fx.repoRoot });
    assert.equal(res.ok, true);
    // The failed entry is recorded as a skip carrying the failure reason.
    const failed = res.actions.find((a) => a.mode === "skip" && /copy-failed:/.test(a.reason || ""));
    assert.ok(failed, `expected a copy-failed skip action, got ${JSON.stringify(res.actions)}`);
    assert.ok(res.summary.warnings >= 1);
    // The independent entry still processed — the loop continued past the failure.
    assert.equal(res.summary.copied, 1);
    assert.equal(readFileSync(path.join(fx.worktreePath, "ok.yml"), "utf8"), "y");
  } finally {
    fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Workspace self-link: node_modules/@dev-loops/core -> worktree's OWN
// packages/core (#1144) — unconditional, independent of .devloops entries.
// ---------------------------------------------------------------------------

test("provision: links node_modules/@dev-loops/core to the worktree's OWN packages/core", async () => {
  const fx = makeFixture("version: 1\n");
  try {
    mkdirSync(path.join(fx.worktreePath, "packages/core"), { recursive: true });
    writeFileSync(path.join(fx.worktreePath, "packages/core/index.mjs"), "export const x = 1;\n");

    const res = await provisionWorktree({ worktreePath: fx.worktreePath, repoRoot: fx.repoRoot });
    const action = res.actions.find((a) => a.entry === "node_modules/@dev-loops/core");
    assert.ok(action, `expected a self-link action, got ${JSON.stringify(res.actions)}`);
    assert.equal(action.mode, "link");

    const dest = path.join(fx.worktreePath, "node_modules/@dev-loops/core");
    assert.ok(lstatSync(dest).isSymbolicLink());
    assert.ok(!path.isAbsolute(readlinkSync(dest)), "expected a relative symlink target");
    // Resolves to the worktree's OWN packages/core, not the main checkout's.
    assert.equal(realpathSync(dest), realpathSync(path.join(fx.worktreePath, "packages/core")));
  } finally {
    fx.cleanup();
  }
});

test("provision: workspace self-link is idempotent on re-provision", async () => {
  const fx = makeFixture("version: 1\n");
  try {
    mkdirSync(path.join(fx.worktreePath, "packages/core"), { recursive: true });

    const first = await provisionWorktree({ worktreePath: fx.worktreePath, repoRoot: fx.repoRoot });
    const firstAction = first.actions.find((a) => a.entry === "node_modules/@dev-loops/core");
    assert.equal(firstAction.mode, "link");

    const second = await provisionWorktree({ worktreePath: fx.worktreePath, repoRoot: fx.repoRoot });
    const secondAction = second.actions.find((a) => a.entry === "node_modules/@dev-loops/core");
    assert.equal(secondAction.mode, "skip");
    assert.equal(secondAction.reason, "exists");
    // skip/exists is only granted for the exact relative target form.
    assert.equal(
      readlinkSync(path.join(fx.worktreePath, "node_modules/@dev-loops/core")),
      path.join("..", "..", "packages", "core"),
    );
  } finally {
    fx.cleanup();
  }
});

test("provision: normalizes an absolute-but-correct pre-existing link to relative", async () => {
  const fx = makeFixture("version: 1\n");
  try {
    mkdirSync(path.join(fx.worktreePath, "packages/core"), { recursive: true });
    // Absolute link that resolves to the CORRECT dir — still not the required
    // relative form, so it must be replaced (reported as link, not skip/exists).
    const scopeDir = path.join(fx.worktreePath, "node_modules/@dev-loops");
    mkdirSync(scopeDir, { recursive: true });
    symlinkSync(path.join(fx.worktreePath, "packages/core"), path.join(scopeDir, "core"));

    const res = await provisionWorktree({ worktreePath: fx.worktreePath, repoRoot: fx.repoRoot });
    const action = res.actions.find((a) => a.entry === "node_modules/@dev-loops/core");
    assert.equal(action.mode, "link");

    const dest = path.join(fx.worktreePath, "node_modules/@dev-loops/core");
    assert.equal(readlinkSync(dest), path.join("..", "..", "packages", "core"));
    assert.equal(realpathSync(dest), realpathSync(path.join(fx.worktreePath, "packages/core")));
  } finally {
    fx.cleanup();
  }
});

test("provision: workspace self-link replaces a stale/broken symlink", async () => {
  const fx = makeFixture("version: 1\n");
  try {
    mkdirSync(path.join(fx.worktreePath, "packages/core"), { recursive: true });
    // Simulate the up-tree bug: an existing link pointing at some OTHER core
    // (e.g. the main checkout's), which must be replaced, not left in place.
    const scopeDir = path.join(fx.worktreePath, "node_modules/@dev-loops");
    mkdirSync(scopeDir, { recursive: true });
    const staleTarget = path.join(fx.repoRoot, "packages/core"); // does not even exist — broken too
    symlinkSync(staleTarget, path.join(scopeDir, "core"));

    const res = await provisionWorktree({ worktreePath: fx.worktreePath, repoRoot: fx.repoRoot });
    const action = res.actions.find((a) => a.entry === "node_modules/@dev-loops/core");
    assert.equal(action.mode, "link");

    const dest = path.join(fx.worktreePath, "node_modules/@dev-loops/core");
    assert.equal(realpathSync(dest), realpathSync(path.join(fx.worktreePath, "packages/core")));
  } finally {
    fx.cleanup();
  }
});

test("provision: workspace self-link never clobbers a real dir/file at the dest", async () => {
  const fx = makeFixture("version: 1\n");
  try {
    mkdirSync(path.join(fx.worktreePath, "packages/core"), { recursive: true });
    const scopeDir = path.join(fx.worktreePath, "node_modules/@dev-loops");
    mkdirSync(path.join(scopeDir, "core"), { recursive: true });
    writeFileSync(path.join(scopeDir, "core/marker.txt"), "not a symlink");

    const res = await provisionWorktree({ worktreePath: fx.worktreePath, repoRoot: fx.repoRoot });
    const action = res.actions.find((a) => a.entry === "node_modules/@dev-loops/core");
    assert.equal(action.mode, "skip");
    assert.equal(action.reason, "dest-conflict");
    assert.ok(existsSync(path.join(scopeDir, "core/marker.txt")), "real dest left untouched");
  } finally {
    fx.cleanup();
  }
});

test("provision: creates a missing gh-wire link and replaces one that points to another checkout", async () => {
  const fx = makeFixture("version: 1\n");
  try {
    const own = path.join(fx.worktreePath, "packages/gh-wire");
    const other = path.join(fx.repoRoot, "packages/gh-wire");
    mkdirSync(own, { recursive: true });
    mkdirSync(other, { recursive: true });
    const dest = path.join(fx.worktreePath, "node_modules/@dev-loops/gh-wire");
    const provision = async () => (await provisionWorktree({ worktreePath: fx.worktreePath, repoRoot: fx.repoRoot }))
      .actions.find((a) => a.entry === "node_modules/@dev-loops/gh-wire");

    assert.equal((await provision()).mode, "link");
    assert.equal(readlinkSync(dest), path.join("..", "..", "packages", "gh-wire"));
    assert.equal((await provision()).reason, "exists");

    rmSync(dest);
    symlinkSync(other, dest);
    assert.equal((await provision()).mode, "link");
    assert.equal(realpathSync(dest), realpathSync(own));
  } finally {
    fx.cleanup();
  }
});

test("provision: workspace self-link fails soft when the worktree has no packages/core", async () => {
  const fx = makeFixture("version: 1\n");
  try {
    // No packages/core created in the worktree at all.
    const res = await provisionWorktree({ worktreePath: fx.worktreePath, repoRoot: fx.repoRoot });
    const action = res.actions.find((a) => a.entry === "node_modules/@dev-loops/core");
    assert.equal(action.mode, "skip");
    assert.equal(action.reason, "source-missing");
    assert.ok(!existsSync(path.join(fx.worktreePath, "node_modules")));
  } finally {
    fx.cleanup();
  }
});

test("provision: idempotent on reuse (second run skips)", async () => {
  const fx = makeFixture("version: 1\nworktree:\n  entries:\n    - path: config/app.yml\n      mode: copy\n    - path: data/big\n      mode: link\n");
  try {
    mkdirSync(path.join(fx.repoRoot, "config"));
    writeFileSync(path.join(fx.repoRoot, "config/app.yml"), "v");
    mkdirSync(path.join(fx.repoRoot, "data/big"), { recursive: true });

    const first = await provisionWorktree({ worktreePath: fx.worktreePath, repoRoot: fx.repoRoot });
    assert.equal(first.summary.copied, 1);
    assert.equal(first.summary.linked, 1);

    const second = await provisionWorktree({ worktreePath: fx.worktreePath, repoRoot: fx.repoRoot });
    assert.equal(second.summary.copied, 0);
    assert.equal(second.summary.linked, 0);
    // 2 config-driven entries (exists) + the two workspace self-links (this fixture
    // has no packages/core or packages/gh-wire, so both are source-missing skips on both runs).
    assert.equal(second.summary.skipped, 4);
  } finally {
    fx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// node_modules source rejection (#1627)
// ---------------------------------------------------------------------------

test("provision: rejects an entry whose source resolves under node_modules", async () => {
  const fx = makeFixture(
    "version: 1\nworktree:\n  entries:\n    - path: node_modules/some-pkg\n      mode: link\n",
  );
  try {
    const srcDir = path.join(fx.repoRoot, "node_modules", "some-pkg");
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(path.join(srcDir, "index.js"), "x\n");

    const res = await provisionWorktree({ worktreePath: fx.worktreePath, repoRoot: fx.repoRoot });

    assert.equal(res.summary.rejected, 1);
    const reject = res.actions.find((a) => a.mode === "reject");
    assert.ok(reject, "expected a reject action");
    assert.equal(reject.reason, "node_modules");
    // The forbidden dependency tree must not be linked into the worktree.
    assert.equal(existsSync(path.join(fx.worktreePath, "node_modules", "some-pkg")), false);
  } finally {
    fx.cleanup();
  }
});

test("provision: does not reject normal entries when the main checkout lives under a node_modules dir (#1712)", async () => {
  // WORKTREE-DEPS-ISOLATED targets the MAIN checkout's own node_modules, not
  // an arbitrary ancestor dir named node_modules. A consumer repo installed at
  // /work/node_modules/consumer must not have every provisioning entry rejected.
  const base = mkdtempSync(path.join(tmpdir(), "wt-nm-\u002d"));
  const repoRoot = path.join(base, "node_modules", "consumer");
  mkdirSync(repoRoot, { recursive: true });
  const worktreePath = path.join(base, "consumer-wt");
  mkdirSync(worktreePath, { recursive: true });
  try {
    writeFileSync(
      path.join(repoRoot, ".devloops"),
      "version: 1\nworktree:\n  entries:\n    - path: config/app.yml\n      mode: copy\n",
    );
    mkdirSync(path.join(repoRoot, "config"));
    writeFileSync(path.join(repoRoot, "config/app.yml"), "key: value\n");

    const res = await provisionWorktree({ worktreePath, repoRoot });
    assert.equal(res.summary.rejected, 0, `expected no rejections, got ${JSON.stringify(res.actions)}`);
    assert.equal(res.summary.copied, 1);
    assert.equal(readFileSync(path.join(worktreePath, "config/app.yml"), "utf8"), "key: value\n");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// #2865: the .pi/agents render runs only when the worktree has its own agents/ sources.
test("provisionWorktree: renders .pi/agents from the worktree's agents/ sources", async () => {
  const fx = makeFixture("version: 1\n");
  try {
    writeFileSync(path.join(fx.worktreePath, "package.json"), JSON.stringify({ name: "dev-loops" }));
    mkdirSync(path.join(fx.worktreePath, "agents"));
    writeFileSync(path.join(fx.worktreePath, "agents", "x.agent.md"), "---\nname: x\ndescription: x\ntools: read, search, execute, bash\n---\nbody\n");
    const res = await provisionWorktree({ worktreePath: fx.worktreePath, repoRoot: fx.repoRoot });
    assert.ok(res.actions.some((a) => a.entry === ".pi/agents" && a.mode === "render"));
    const tools = readFileSync(path.join(fx.worktreePath, ".pi", "agents", "x.agent.md"), "utf8").match(/^tools: (.+)$/m)[1].split(",").map((t) => t.trim());
    for (const t of ["grep", "find", "ls", "bash"]) assert.ok(tools.includes(t), t);
    for (const t of ["search", "execute"]) assert.ok(!tools.includes(t), `no ${t}`);
  } finally {
    fx.cleanup();
  }
});

test("provisionWorktree: a non-dev-loops package with agents/ gets no .pi/agents", async () => {
  const fx = makeFixture("version: 1\n");
  try {
    writeFileSync(path.join(fx.worktreePath, "package.json"), JSON.stringify({ name: "some-consumer" }));
    mkdirSync(path.join(fx.worktreePath, "agents"));
    writeFileSync(path.join(fx.worktreePath, "agents", "x.agent.md"), "---\nname: x\ndescription: x\ntools: read\n---\nbody\n");
    const res = await provisionWorktree({ worktreePath: fx.worktreePath, repoRoot: fx.repoRoot });
    assert.ok(!res.actions.some((a) => a.entry === ".pi/agents"));
    assert.ok(!existsSync(path.join(fx.worktreePath, ".pi", "agents")));
  } finally {
    fx.cleanup();
  }
});

test("provisionWorktree: a regular file at .pi/agents fails soft with a warning and records a render-failed skip action", async () => {
  const fx = makeFixture("version: 1\n");
  try {
    writeFileSync(path.join(fx.worktreePath, "package.json"), JSON.stringify({ name: "dev-loops" }));
    mkdirSync(path.join(fx.worktreePath, "agents"));
    writeFileSync(path.join(fx.worktreePath, "agents", "x.agent.md"), "---\nname: x\ndescription: x\ntools: read\n---\nbody\n");
    mkdirSync(path.join(fx.worktreePath, ".pi"));
    writeFileSync(path.join(fx.worktreePath, ".pi", "agents"), "not a directory\n");
    const res = await provisionWorktree({ worktreePath: fx.worktreePath, repoRoot: fx.repoRoot });
    assert.equal(res.ok, true);
    assert.ok(res.summary.warnings >= 1);
    const act = res.actions.find((a) => a.entry === ".pi/agents");
    assert.equal(act.mode, "skip");
    assert.match(act.reason, /^render-failed: /);
  } finally {
    fx.cleanup();
  }
});

test("provisionWorktree: a worktree without agents/ gets no .pi/agents", async () => {
  const fx = makeFixture("version: 1\n");
  try {
    const res = await provisionWorktree({ worktreePath: fx.worktreePath, repoRoot: fx.repoRoot });
    assert.ok(!res.actions.some((a) => a.entry === ".pi/agents"));
    assert.ok(!existsSync(path.join(fx.worktreePath, ".pi", "agents")));
  } finally {
    fx.cleanup();
  }
});

test("provisionWorktree: a tracked .pi/agents symlink is left untouched and recorded as a skip", async () => {
  const fx = makeFixture("version: 1\n");
  try {
    const wt = fx.worktreePath;
    writeFileSync(path.join(wt, "package.json"), JSON.stringify({ name: "dev-loops" }));
    mkdirSync(path.join(wt, "agents"));
    writeFileSync(path.join(wt, "agents", "x.agent.md"), "---\nname: x\ndescription: x\ntools: read\n---\nbody\n");
    mkdirSync(path.join(wt, ".pi"));
    symlinkSync("../agents", path.join(wt, ".pi", "agents"));
    initGitFixture(wt, { commit: null });
    runGitFixture(wt, ["add", "-A"]);
    runGitFixture(wt, ["commit", "-q", "-m", "init"]);
    const res = await provisionWorktree({ worktreePath: wt, repoRoot: fx.repoRoot });
    const act = res.actions.find((a) => a.entry === ".pi/agents");
    assert.equal(act.mode, "skip");
    assert.match(act.reason, /\.pi\/agents/);
    assert.equal(readlinkSync(path.join(wt, ".pi", "agents")), "../agents");
    assert.equal(runGitFixture(wt, ["status", "--porcelain"]).replace(/.*node_modules.*\n?/g, ""), "");
  } finally {
    fx.cleanup();
  }
});

// A packaged install runs the CLI under Node from node_modules, where .ts cannot load.
test("provision-worktree CLI under Node from a node_modules package layout renders Pi-valid .pi/agents", () => {
  const fx = makeFixture("version: 1\n");
  try {
    const repoDir = path.resolve(import.meta.dirname, "..", "..");
    const pkg = path.join(fx.base, "node_modules", "dev-loops");
    const built = path.join(fx.base, "built");
    execFileSync("node", [path.join(repoDir, "scripts", "release", "build-packages.mts"), built], { timeout: 300_000 });
    cpSync(path.join(built, "dev-loops", "scripts"), path.join(pkg, "scripts"), { recursive: true });
    const core = path.join(fx.base, "node_modules", "@dev-loops", "core");
    cpSync(path.join(built, "core"), core, { recursive: true });
    symlinkSync(path.join(repoDir, "packages", "core", "node_modules"), path.join(core, "node_modules"));
    mkdirSync(path.join(pkg, "agents"));
    writeFileSync(path.join(pkg, "agents", "x.agent.md"), "---\nname: x\ndescription: x\ntools: read, search, execute\n---\nbody\n");
    const wt = fx.worktreePath;
    writeFileSync(path.join(wt, "package.json"), JSON.stringify({ name: "dev-loops" }));
    cpSync(path.join(pkg, "agents"), path.join(wt, "agents"), { recursive: true });
    const out = execFileSync("node", [path.join(pkg, "scripts", "loop", "provision-worktree.mjs"), "--worktree-path", wt, "--repo-root", fx.repoRoot], { encoding: "utf8" });
    assert.ok(JSON.parse(out).actions.some((a) => a.entry === ".pi/agents" && a.mode === "render"), out);
    const tools = readFileSync(path.join(wt, ".pi", "agents", "x.agent.md"), "utf8").match(/^tools: (.+)$/m)[1];
    assert.equal(tools, "read, grep, find, ls, bash");
  } finally {
    fx.cleanup();
  }
}, 300_000);

// #2854 slice 3: provisioning threads the repo's config into the Pi render.
test("provisionWorktree: the .pi/agents render pins the model the repo config resolves for the agent's role", async () => {
  const fx = makeFixture("version: 1\nmodels:\n  tiers:\n    low:\n      claude: sonnet\n      pi: fixture/pinned-model\n  roleTiers:\n    developer: low\n");
  try {
    copyFileSync(path.join(fx.repoRoot, ".devloops"), path.join(fx.worktreePath, ".devloops"));
    writeFileSync(path.join(fx.worktreePath, "package.json"), JSON.stringify({ name: "dev-loops" }));
    mkdirSync(path.join(fx.worktreePath, "agents"));
    for (const name of ["developer", "judge"]) {
      writeFileSync(path.join(fx.worktreePath, "agents", `${name}.agent.md`), `---\nname: ${name}\ndescription: x\ntools: read\n---\nbody\n`);
    }
    await provisionWorktree({ worktreePath: fx.worktreePath, repoRoot: fx.repoRoot });
    const rendered = (name) => readFileSync(path.join(fx.worktreePath, ".pi", "agents", `${name}.agent.md`), "utf8");
    assert.match(rendered("developer"), /^model: "fixture\/pinned-model"$/m);
    assert.doesNotMatch(rendered("judge"), /^model:/m);
  } finally {
    fx.cleanup();
  }
});

test("provisionWorktree: pins .pi/agents models from the worktree's config, not the main checkout's", async () => {
  const cfg = (m) => `version: 1\nmodels:\n  tiers:\n    low:\n      claude: sonnet\n      pi: ${m}\n  roleTiers:\n    x: low\n`;
  const fx = makeFixture(cfg("main/model"));
  try {
    writeFileSync(path.join(fx.worktreePath, ".devloops"), cfg("worktree/model"));
    writeFileSync(path.join(fx.worktreePath, "package.json"), JSON.stringify({ name: "dev-loops" }));
    mkdirSync(path.join(fx.worktreePath, "agents"));
    writeFileSync(path.join(fx.worktreePath, "agents", "x.agent.md"), "---\nname: x\ndescription: x\ntools: read\n---\nbody\n");
    await provisionWorktree({ worktreePath: fx.worktreePath, repoRoot: fx.repoRoot });
    assert.match(readFileSync(path.join(fx.worktreePath, ".pi", "agents", "x.agent.md"), "utf8"), /^model: "worktree\/model"$/m);
  } finally {
    fx.cleanup();
  }
});
