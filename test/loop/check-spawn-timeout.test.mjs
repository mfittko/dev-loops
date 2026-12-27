import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";

import { initGitFixture, runGitFixture } from "../_helpers.mjs";

const SCRIPT = path.resolve(import.meta.dirname, "../../scripts/loop/check-spawn-timeout.mjs");

// Commits `base` files, then `head` files on a branch, and runs the lint CLI with a failing `gh` stub on PATH.
async function lint({ base = {}, head, gitConfig = [] }) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-spawn-timeout-"));
  try {
    initGitFixture(dir, { branch: "main" });
    for (const [key, value] of gitConfig) runGitFixture(dir, ["config", key, value]);
    const write = async (files) => {
      for (const [file, text] of Object.entries(files)) {
        await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
        await writeFile(path.join(dir, file), text);
      }
      runGitFixture(dir, ["add", "."]);
      runGitFixture(dir, ["commit", "-q", "-m", "step"]);
    };
    await write({ "README.md": "x\n", ...base });
    runGitFixture(dir, ["checkout", "-q", "-b", "feat"]);
    await write(head);
    await mkdir(path.join(dir, "stub"));
    await writeFile(path.join(dir, "stub/gh"), `#!/bin/sh\necho called >> "${dir}/gh-called"\nexit 1\n`, { mode: 0o755 });
    const run = spawnSync(process.execPath, [SCRIPT, "--base", "main"], {
      cwd: dir,
      encoding: "utf8",
      timeout: 30_000,
      env: { ...process.env, PATH: `${path.join(dir, "stub")}${path.delimiter}${process.env.PATH}` },
    });
    return { status: run.status, out: JSON.parse(run.stdout), ghCalled: existsSync(path.join(dir, "gh-called")) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const F = "scripts/loop/thing.mjs";

test("ac:1 blocks each callee without a timeout, with file, line, callee and recovery", async () => {
  const text = [
    'spawnSync("a");',
    'execFileSync("b", []);',
    'runChild("c", [], { timeout: 5 });',
    'runChild("d", []);',
    "function sh(c) { return spawnSync(c); }",
    'execFileSync("e", [',
    "  timeout: 1,",
    'cp.execFileSync("m", []);',
  ].join("\n");
  const { status, out, ghCalled } = await lint({ head: { [F]: `${text}\n` } });
  assert.equal(status, 1);
  assert.equal(out.outcome, "block");
  assert.equal(out.ok, false);
  assert.deepEqual(out.findings, [
    { file: F, line: 1, callee: "spawnSync" },
    { file: F, line: 2, callee: "execFileSync" },
    { file: F, line: 3, callee: "runChild" },
    { file: F, line: 4, callee: "runChild" },
    { file: F, line: 5, callee: "spawnSync" },
    { file: F, line: 6, callee: "execFileSync" },
    { file: F, line: 8, callee: "execFileSync" },
  ]);
  assert.match(out.recovery, /timeoutMs/u);
  assert.match(out.recovery, /spawn-timeout:allow/u);
  assert.equal(ghCalled, false);
});

test("a call without a timeout in a .mts file is reported", async () => {
  const file = "scripts/loop/thing.mts";
  const { out } = await lint({ head: { [file]: 'spawnSync("a");\n' } });
  assert.deepEqual(out.findings, [{ file, line: 1, callee: "spawnSync" }]);
});

test("ac:1 passes calls with timeout, timeoutMs and multi-line options", async () => {
  const text = 'spawnSync("a", [], { timeout: 1 });\nexecFileSync("b", [], { timeout: 1 });\nrunChild("c", [], {\n  cwd,\n  timeoutMs: 1,\n});\nfunction runChild(cmd, args) {\n}\n';
  const { status, out } = await lint({ head: { [F]: text } });
  assert.equal(status, 0);
  assert.equal(out.outcome, "pass");
  assert.deepEqual(out.findings, []);
});

test("ac:1 ignores test files and files outside scripts/ and packages/", async () => {
  const call = 'spawnSync("a");\n';
  const { status, out } = await lint({
    head: { "packages/core/test/x.mjs": call, "scripts/loop/x.test.mjs": call, "docs/x.mjs": call },
  });
  assert.equal(status, 0);
  assert.equal(out.outcome, "pass");
});

test("ac:2 a reasoned marker on the first line exempts; a bare marker does not", async () => {
  const text = 'spawnSync("a"); // spawn-timeout:allow interactive editor\nspawnSync("b"); // spawn-timeout:allow\n';
  const { out } = await lint({ head: { [F]: text } });
  assert.deepEqual(out.findings, [{ file: F, line: 2, callee: "spawnSync" }]);
});

test("ac:1 an added ++ content line does not end the scan of its file", async () => {
  const { out } = await lint({ head: { [F]: 'const s = `\n++ note\n`;\nspawnSync("x");\n' } });
  assert.deepEqual(out.findings, [{ file: F, line: 4, callee: "spawnSync" }]);
});

test("ac:1 a quoted non-ASCII path is linted and does not leak state to the next file", async () => {
  const { out } = await lint({ head: { "scripts/loop/café.mjs": 'spawnSync("x");\n', "docs/x.mjs": 'spawnSync("y");\n' } });
  assert.deepEqual(out.findings, [{ file: "scripts/loop/café.mjs", line: 1, callee: "spawnSync" }]);
});

test("ac:3 diff.interHunkContext does not turn an unchanged call between two edits into an addition", async () => {
  const { out } = await lint({
    base: { [F]: 'a;\nspawnSync("old");\nb;\n' },
    head: { [F]: 'a2;\nspawnSync("old");\nb2;\n' },
    gitConfig: [["diff.interHunkContext", "1"]],
  });
  assert.deepEqual(out.findings, []);
});

test("ac:3 flags only the added call and makes no gh call", async () => {
  const { out, ghCalled } = await lint({
    base: { [F]: 'spawnSync("old");\n' },
    head: { [F]: 'spawnSync("old");\nspawnSync("new");\n' },
  });
  assert.deepEqual(out.findings, [{ file: F, line: 2, callee: "spawnSync" }]);
  assert.equal(ghCalled, false);
});
