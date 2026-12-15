import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";

import { detectScope, detectVersionOnlyManifests } from "../../scripts/loop/detect-change-scope.mjs";

// GATE-EXEC-PROPORTIONALITY: detectScope feeds the gate coordinator's light-mode size
// cap (resolve-gate-dispatch.mjs) and MUST diff the `cwd` repo regardless of
// an ambient GIT_DIR/GIT_WORK_TREE — a poisoned env pointing at a DIFFERENT
// (possibly clean) repo must never silently under-report scope, which would
// fail-OPEN the non-overridable size cap.

function git(cwd, ...args) {
  execFileSync("git", args, { cwd, encoding: "utf8" });
}

async function makeRepo() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-scope-"));
  git(dir, "init", "-q");
  git(dir, "config", "user.email", "t@t.t");
  git(dir, "config", "user.name", "t");
  git(dir, "config", "commit.gpgsign", "false");
  return dir;
}

test("detectScope reports the base..head diff scope for the head", async () => {
  const dir = await makeRepo();
  try {
    await writeFile(path.join(dir, "a.txt"), "one\n", "utf8");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "base");
    const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
    await writeFile(path.join(dir, "a.txt"), "one\ntwo\n", "utf8");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "head");
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
    const result = detectScope({ base, head, cwd: dir });
    assert.equal(result.ok, true);
    assert.equal(result.filesChanged, 1);
    assert.equal(result.linesChanged, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("detectScope ignores an ambient GIT_DIR/GIT_WORK_TREE pointing at a DIFFERENT repo", async () => {
  const realRepo = await makeRepo();
  const poisonRepo = await makeRepo();
  const savedGitDir = process.env.GIT_DIR;
  const savedGitWorkTree = process.env.GIT_WORK_TREE;
  try {
    // Poison repo: a clean, empty history — if the env override leaked
    // through, the diff would resolve HERE and report zero changed files,
    // fail-OPENing the size cap this scope feeds.
    await writeFile(path.join(poisonRepo, "clean.txt"), "clean\n", "utf8");
    git(poisonRepo, "add", "-A");
    git(poisonRepo, "commit", "-qm", "poison base");

    // Real repo: the actual diff we want measured, well over any light-mode cap.
    await writeFile(path.join(realRepo, "a.txt"), "one\n", "utf8");
    git(realRepo, "add", "-A");
    git(realRepo, "commit", "-qm", "base");
    const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: realRepo, encoding: "utf8" }).trim();
    for (let i = 0; i < 5; i += 1) {
      await writeFile(path.join(realRepo, `risky-${i}.txt`), "two\nthree\n", "utf8");
    }
    git(realRepo, "add", "-A");
    git(realRepo, "commit", "-qm", "head");
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: realRepo, encoding: "utf8" }).trim();

    process.env.GIT_DIR = path.join(poisonRepo, ".git");
    process.env.GIT_WORK_TREE = poisonRepo;
    const result = detectScope({ base, head, cwd: realRepo });
    assert.equal(result.ok, true);
    assert.equal(result.filesChanged, 5, "must measure the real repo's diff, not the poisoned/clean one");
  } finally {
    if (savedGitDir === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = savedGitDir;
    if (savedGitWorkTree === undefined) delete process.env.GIT_WORK_TREE; else process.env.GIT_WORK_TREE = savedGitWorkTree;
    await rm(realRepo, { recursive: true, force: true });
    await rm(poisonRepo, { recursive: true, force: true });
  }
});

const manifestText = (version, over = {}) => `${JSON.stringify({ name: "x", version, scripts: { test: "t" }, dependencies: { "@dev-loops/core": `^${version}` }, ...over }, null, 2)}\n`;

// Builds base and head commits from `{ path: text|null }` maps (null removes the file).
async function commitPair(dir, baseFiles, headFiles) {
  const rev = () => execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
  const commitFiles = async (files) => {
    for (const [rel, text] of Object.entries(files)) {
      const abs = path.join(dir, rel);
      await mkdir(path.dirname(abs), { recursive: true });
      await rm(abs, { force: true });
      if (text !== null) await writeFile(abs, text, "utf8");
    }
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "c", "--allow-empty");
  };
  await commitFiles(baseFiles);
  const base = rev();
  await commitFiles(headFiles);
  return { base, head: rev() };
}

test("detectVersionOnlyManifests exempts only modified regular manifests whose change is version and first-party pins", async () => {
  const dir = await makeRepo();
  try {
    const { base, head } = await commitPair(
      dir,
      { "package.json": manifestText("1.0.0"), "packages/core/package.json": manifestText("1.0.0"), "other/package.json": manifestText("1.0.0"), "gone/package.json": manifestText("1.0.0") },
      { "package.json": manifestText("1.1.0"), "packages/core/package.json": manifestText("1.1.0", { scripts: { test: "changed" } }), "other/package.json": "{not json", "gone/package.json": null, "added/package.json": manifestText("1.1.0") },
    );
    assert.deepEqual(detectVersionOnlyManifests({ base, head, cwd: dir }), ["package.json"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("detectVersionOnlyManifests gives no exemption without a head or on a failed diff", async () => {
  const dir = await makeRepo();
  try {
    const { base, head } = await commitPair(dir, { "package.json": manifestText("1.0.0") }, { "package.json": manifestText("1.1.0") });
    assert.deepEqual(detectVersionOnlyManifests({ base, head, cwd: dir }), ["package.json"]);
    assert.deepEqual(detectVersionOnlyManifests({ base, cwd: dir }), []);
    assert.deepEqual(detectVersionOnlyManifests({ head, cwd: dir }), []);
    assert.deepEqual(detectVersionOnlyManifests({ base: "no-such-ref", head, cwd: dir }), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("detectVersionOnlyManifests gives no exemption for a symlinked manifest", async () => {
  const dir = await makeRepo();
  try {
    await writeFile(path.join(dir, "real-a.json"), manifestText("1.0.0"), "utf8");
    await writeFile(path.join(dir, "real-b.json"), manifestText("1.1.0"), "utf8");
    execFileSync("ln", ["-s", "real-a.json", "package.json"], { cwd: dir });
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "base");
    const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
    await rm(path.join(dir, "package.json"));
    execFileSync("ln", ["-s", "real-b.json", "package.json"], { cwd: dir });
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "head");
    assert.deepEqual(detectVersionOnlyManifests({ base, head: "HEAD", cwd: dir }), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("detectVersionOnlyManifests gives no exemption when a blob read fails", async () => {
  const dir = await makeRepo();
  try {
    const { base, head } = await commitPair(dir, { "package.json": manifestText("1.0.0") }, { "package.json": manifestText("1.1.0") });
    const sha = execFileSync("git", ["rev-parse", `${head}:package.json`], { cwd: dir, encoding: "utf8" }).trim();
    await rm(path.join(dir, ".git", "objects", sha.slice(0, 2), sha.slice(2)), { force: true });
    assert.deepEqual(detectVersionOnlyManifests({ base, head, cwd: dir }), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("detectScope skips a changes/*.md fragment from both counts", async () => {
  const dir = await makeRepo();
  try {
    await writeFile(path.join(dir, "a.md"), "base\n", "utf8");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "base");
    const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
    for (const dirName of ["scripts", "test", "changes"]) await mkdir(path.join(dir, dirName), { recursive: true });
    await writeFile(path.join(dir, "scripts", "fix.mjs"), "a\nb\nc\n", "utf8");
    await writeFile(path.join(dir, "test", "fix.test.mjs"), "t\nu\n", "utf8");
    await writeFile(path.join(dir, "changes", "1-fix.md"), "x\ny\nz\nw\n", "utf8");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "head");
    for (const detect of [detectScope]) {
      assert.deepEqual(detect({ base, head: "HEAD", cwd: dir }), { ok: true, filesChanged: 2, linesChanged: 5, rawFilesChanged: 3, rawLinesChanged: 9 }, detect.name);
      assert.equal(detect({ base, head: "does-not-exist", cwd: dir }).ok, false, detect.name);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
