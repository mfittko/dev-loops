import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { afterAll, test } from "bun:test";
import { writeGhStub as writeGhStubHelper } from "../_helpers.mjs";
import { parseCliArgs } from "../../scripts/loop/detect-internal-only-pr.mts";
import { buildPatternMatchers } from "../../scripts/loop/_internal-only.mts";

const scriptPath = path.join(import.meta.dirname, "..", "..", "scripts", "loop", "detect-internal-only-pr.mts");

// A runNode call without a cwd runs in an empty fixture repo, never in the checkout
// whose own .devloops would otherwise replace the shipped default patterns.
const emptyRepo = mkdtempSync(path.join(os.tmpdir(), "dev-loops-detect-internal-cwd-"));
mkdirSync(path.join(emptyRepo, ".git"));
afterAll(() => rmSync(emptyRepo, { recursive: true, force: true }));

async function runNode(args = [], options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn((Bun.which("node") ?? "node"), [scriptPath, ...args], {
      cwd: options.cwd ?? emptyRepo,
      env: options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("error", reject);
    child.on("close", (code) => { resolve({ code, stdout, stderr }); });
  });
}

async function writeGhStub(tempDir, entries) {
  const { env } = await writeGhStubHelper(tempDir, entries);
  return env;
}

// Run the CLI against a gh stub that lists `files`; `devloops` (optional) is written as the cwd repo's .devloops.
async function detect(files, { devloops, extra = [] } = {}) {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-internal-"));
  try {
    let cwd;
    if (devloops !== undefined) {
      await mkdir(path.join(tempDir, ".git"));
      await writeFile(path.join(tempDir, ".devloops"), devloops);
      cwd = tempDir;
    }
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "files", "--jq", ".files[].path"],
        stdout: files,
      },
    ]);
    const result = await runNode(["--repo", "owner/repo", "--pr", "17", ...extra], { env, cwd });
    assert.equal(result.code, 0);
    return JSON.parse(result.stdout);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Argument validation
// ---------------------------------------------------------------------------

test("detect-internal-only-pr --help prints usage", async () => {
  const result = await runNode(["--help"]);
  assert.equal(result.code, 0);
  assert(result.stdout.includes("detect-internal-only-pr.mjs"));
  assert(result.stdout.includes("--repo"));
  assert(result.stdout.includes("--pr"));
  assert(!result.stdout.includes("--config"));
});

test("detect-internal-only-pr rejects missing arguments", async () => {
  const result = await runNode(["--repo", "owner/repo"]);
  assert.equal(result.code, 1);
  const err = JSON.parse(result.stderr);
  assert.equal(err.ok, false);
  assert(err.error.includes("--pr"));
});

test("detect-internal-only-pr rejects unknown flags and the removed --config flag", async () => {
  for (const flag of ["--unknown", "--config"]) {
    const result = await runNode(["--repo", "owner/repo", "--pr", "17", flag, "x"]);
    assert.equal(result.code, 1);
    const err = JSON.parse(result.stderr);
    assert.equal(err.ok, false);
    assert(err.error.includes("Unknown argument"));
  }
});

test("parseCliArgs parses valid arguments", () => {
  const parsed = parseCliArgs(["--repo", "owner/repo", "--pr", "17"]);
  assert.equal(parsed.repo, "owner/repo");
  assert.equal(parsed.pr, 17);
});

// ---------------------------------------------------------------------------
// Pattern source: loadDevLoopConfig (.devloops over the shipped default)
// ---------------------------------------------------------------------------

test("a .devloops internalPathPatterns override replaces the shipped default", async () => {
  const custom = "version: 1\ninternalPathPatterns:\n  - \"^custom/\"\n  - \"^internal/\"\n";
  assert.equal((await detect("custom/foo.mjs\ninternal/bar.sh\n", { devloops: custom })).internalOnly, true);
  assert.equal((await detect("scripts/foo.mjs\n", { devloops: custom })).internalOnly, false);
});

test("an unknown-key .devloops fails closed with config_load_failed and no internalOnly verdict", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-internal-"));
  try {
    await mkdir(path.join(tempDir, ".git"));
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\nbogusKey: 1\n");
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "files", "--jq", ".files[].path"],
        stdout: "scripts/x.mjs\n",
      },
    ]);
    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], { env, cwd: tempDir });
    assert.notEqual(result.code, 0);
    assert.equal(result.stdout, "");
    const err = JSON.parse(result.stderr);
    assert.equal(err.ok, false);
    assert.equal(err.code, "config_load_failed");
    assert.equal("internalOnly" in err, false);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("a run from a repo subdirectory reads the repo-root .devloops override", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-internal-"));
  try {
    execFileSync("git", ["init"], { cwd: tempDir, stdio: "ignore" });
    await mkdir(path.join(tempDir, "packages"));
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\ninternalPathPatterns:\n  - \"^tools/\"\n");
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "files", "--jq", ".files[].path"],
        stdout: "scripts/x.mjs\n",
      },
    ]);
    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], { env, cwd: path.join(tempDir, "packages") });
    assert.equal(result.code, 0);
    // The override narrows internal paths to ^tools/, so scripts/ is consumer-facing.
    assert.equal(JSON.parse(result.stdout).internalOnly, false);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("the shipped default patterns apply when there is no .devloops", async () => {
  assert.equal((await detect("scripts/foo.mjs\ntest/foo.test.mjs\n")).internalOnly, true);
});

test("removed legacy .pi/dev-loop settings/overrides paths are ignored (removed #1701)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-detect-internal-"));
  try {
    await mkdir(path.join(tempDir, ".git"));
    const piDir = path.join(tempDir, ".pi", "dev-loop");
    await mkdir(piDir, { recursive: true });
    await writeFile(path.join(piDir, "overrides.yaml"), "internalPathPatterns:\n  - \"^bad/\"\n");
    await writeFile(path.join(piDir, "settings.yaml"), "internalPathPatterns:\n  - \"^good/\"\n");
    const env = await writeGhStub(tempDir, [
      {
        assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "files", "--jq", ".files[].path"],
        // internalOnly=false proves the legacy patterns ("^bad/", "^good/") did NOT load.
        stdout: "bad/foo.mjs\n",
      },
    ]);
    const result = await runNode(["--repo", "owner/repo", "--pr", "17"], { env, cwd: tempDir });
    assert.equal(result.code, 0);
    assert.equal(JSON.parse(result.stdout).internalOnly, false);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Pattern matchers
// ---------------------------------------------------------------------------

test("buildPatternMatchers converts strings to RegExp", () => {
  const matchers = buildPatternMatchers(["^scripts/", "^test/"]);
  assert.equal(matchers.length, 2);
  assert(matchers[0].test("scripts/foo.mjs"));
  assert(matchers[1].test("test/bar.test.mjs"));
  assert(!matchers[0].test("packages/foo.mjs"));
});

test("buildPatternMatchers skips invalid regex", () => {
  const matchers = buildPatternMatchers(["^valid/", "[invalid"]);
  assert.equal(matchers.length, 1);
});

// ---------------------------------------------------------------------------
// Integration: internal-only detection via gh stub
// ---------------------------------------------------------------------------

test("returns internalOnly=true for scripts+test changes", async () => {
  const output = await detect("scripts/foo.mjs\ntest/foo.test.mjs\n");
  assert.equal(output.ok, true);
  assert.equal(output.internalOnly, true);
  assert.deepEqual(output.files, ["scripts/foo.mjs", "test/foo.test.mjs"]);
  assert(output.reason.includes("internal tooling"));
});

test("returns internalOnly=false for consumer-facing changes", async () => {
  const output = await detect("packages/core/src/index.mjs\n");
  assert.equal(output.internalOnly, false);
  assert(output.reason.includes("Consumer-facing"));
});

test("returns internalOnly=false for mixed changes", async () => {
  assert.equal((await detect("scripts/foo.mjs\npackages/core/src/index.mjs\n")).internalOnly, false);
});

test("returns internalOnly=false for empty file list", async () => {
  const output = await detect("\n");
  assert.equal(output.internalOnly, false);
  assert(output.reason.includes("No files"));
});

test("returns internalOnly=true for docs-only changes", async () => {
  assert.equal((await detect("docs/readme.md\nskills/docs/contract.md\n")).internalOnly, true);
});

test("returns internalOnly=true for .pi config changes", async () => {
  assert.equal((await detect(".pi/dev-loop/settings.yaml\n.pi/dev-loop/defaults.yaml\n")).internalOnly, true);
});

test("treats non-matching unknown paths as consumer-facing", async () => {
  const output = await detect("scripts/foo.mjs\nunknown/custom-file.ts\n");
  assert.equal(output.internalOnly, false);
  assert(output.reason.includes("Consumer-facing"));
});
