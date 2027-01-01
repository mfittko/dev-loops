// Second refiner call of the auto grill (GRILL-SECOND-REFINER). Both model CLIs are stubs.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "bun:test";
import { loadDevLoopConfigStrict } from "@dev-loops/core/config";
import { resolveRoleModel } from "@dev-loops/core/config/role-routing";
import { runCli } from "../../scripts/loop/ask-second-refiner.mts";

const main = async (argv, io) => { await runCli(argv, io); return process.exitCode; };
import { initGitFixture, withTempDir } from "../_helpers.mjs";

const SCRIPT = path.resolve("scripts/loop/ask-second-refiner.mts");
const ENABLED = "version: 1\nrefinement:\n  secondModel: pi\nmodels:\n  tiers:\n    high:\n      claude: opus\n      pi: stub/refiner-model\n";

async function stubCli(dir, name, { version = "1.0.4", out = "the answer\n", exit = 0, sleep = 0 } = {}) {
  await mkdir(path.join(dir, "bin"), { recursive: true });
  const file = path.join(dir, "bin", name);
  await writeFile(path.join(dir, "bin", `${name}.out`), out);
  await writeFile(file, `#!/bin/sh
echo start >> '${dir}/bin/${name}.starts'
if [ "$1" = "--version" ]; then echo ${version}; exit 0; fi
printf '%s\\n' "$@" > '${dir}/bin/${name}.argv'
pwd > '${dir}/bin/${name}.cwd'
ls -A | wc -l > '${dir}/bin/${name}.entries'
cat > '${dir}/bin/${name}.stdin'
echo $$ > '${dir}/bin/${name}.pid'
echo sent >> '${dir}/bin/${name}.calls'
if [ ${sleep} -gt 0 ]; then exec sleep ${sleep}; fi
cat '${dir}/bin/${name}.out'
exit ${exit}
`);
  await chmod(file, 0o755);
}

const withRepo = (fn) => withTempDir(async (raw) => {
  const dir = await realpath(raw);
  initGitFixture(dir);
  await writeFile(path.join(dir, ".devloops"), ENABLED);
  await writeFile(path.join(dir, "q.md"), "# Questions\n");
  await stubCli(dir, "pi");
  await stubCli(dir, "claude");
  return fn(dir);
}, { prefix: "dev-loops-second-refiner-" });

const envFor = (dir, lane = "claude") => ({ PATH: `${dir}/bin:/usr/bin:/bin`, HOME: dir, ...(lane === "claude" ? { CLAUDECODE: "1" } : lane === "codex" ? { CODEX_THREAD_ID: "t" } : {}) });
const read = (dir, file) => readFile(path.join(dir, "bin", file), "utf8");
const count = (dir, file) => read(dir, file).then((text) => text.trim().split("\n").length, () => 0);
const calls = (dir, name) => count(dir, `${name}.calls`);
// Every process start, the version probe included.
const starts = (dir, name) => count(dir, `${name}.starts`);

async function run(dir, { lane = "claude", argv = ["--input-file", "q.md"] } = {}) {
  const out = [];
  const err = [];
  const code = await main(argv, { cwd: dir, env: envFor(dir, lane), stdout: { write: (s) => out.push(s) }, stderr: { write: (s) => err.push(s) } });
  process.exitCode = 0;
  return { code, result: out.length ? JSON.parse(out[0]) : null, refusal: code && err.length ? JSON.parse(err[0]) : null, stderr: err.join("") };
}

test("a Claude Code lane makes one tool-less pi call in an empty directory with the refiner model", async () => {
  await withRepo(async (dir) => {
    const { code, result } = await run(dir);
    assert.equal(code, 0);
    assert.deepEqual({ ...result, elapsedSeconds: 0 }, { ok: true, status: "answered", reason: null, answer: "the answer", elapsedSeconds: 0 });
    const { config } = await loadDevLoopConfigStrict({ repoRoot: dir });
    const model = resolveRoleModel(config, { role: "refiner", harness: "pi" });
    assert.equal(model, "stub/refiner-model");
    assert.deepEqual((await read(dir, "pi.argv")).trim().split("\n"), ["-p", "--model", model, "--no-session", "--no-tools", "--no-context-files", "--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-approve"]);
    assert.equal(await read(dir, "pi.stdin"), "# Questions\n");
    assert.equal((await read(dir, "pi.entries")).trim(), "0");
    const cwd = (await read(dir, "pi.cwd")).trim();
    assert.notEqual(cwd, dir);
    assert.equal(existsSync(cwd), false);
    assert.equal(await calls(dir, "pi"), 1);
    assert.equal(await starts(dir, "pi"), 2); // version probe and call
    assert.equal(await starts(dir, "claude"), 0);
  });
});

test("without the key, on a Pi lane and on a Codex lane, nothing is started", async () => {
  await withRepo(async (dir) => {
    for (const [lane, devloops, reason] of [["claude", "version: 1\n", "not_enabled"], ["pi", ENABLED, "unsupported_harness"], ["codex", ENABLED, "unsupported_harness"]]) {
      await writeFile(path.join(dir, ".devloops"), devloops);
      const { code, result } = await run(dir, { lane });
      assert.deepEqual([code, result.status, result.reason], [0, "skipped", reason], lane);
    }
    assert.equal(await starts(dir, "pi") + await starts(dir, "claude"), 0);
  });
});

test("skips, failures, a missing model, a config load error and blank output each carry a reason and exit 0", async () => {
  for (const [name, stub, devloops, status, reason] of [
    ["passed-through skip", { version: "1.0.3" }, ENABLED, "skipped", "isolation_unavailable"],
    ["passed-through failure", { exit: 3 }, ENABLED, "failed", "nonzero_exit"],
    ["missing model", {}, "version: 1\nrefinement:\n  secondModel: pi\n", "skipped", "model_missing"],
    ["config load error", {}, "version: nope\n", "failed", "config_load_failed"],
    ["blank output", { out: " \n" }, ENABLED, "failed", "blank_output"],
  ]) {
    await withRepo(async (dir) => {
      await stubCli(dir, "pi", stub);
      await writeFile(path.join(dir, ".devloops"), devloops);
      const { code, result, stderr } = await run(dir);
      assert.deepEqual([code, result.status, result.reason, result.answer], [0, status, reason, null], name);
      if (reason === "config_load_failed") assert.match(stderr, /^config_load_failed: .*\.devloops.*Fix or remove.*\n$/);
      if (reason === "config_load_failed" || reason === "model_missing") assert.equal(await starts(dir, "pi"), 0, name);
    });
  }
});

test("SIGTERM on the script returns failed and leaves no model process", async () => {
  await withRepo(async (dir) => {
    await stubCli(dir, "pi", { sleep: 20 });
    const child = spawn(process.execPath, [SCRIPT, "--input-file", "q.md"], { cwd: dir, env: envFor(dir), stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    const closed = new Promise((resolve) => child.on("close", resolve));
    for (let i = 0; i < 200 && (await calls(dir, "pi")) === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    const pid = Number((await read(dir, "pi.pid")).trim());
    child.kill("SIGTERM");
    assert.equal(await closed, 0);
    assert.deepEqual([JSON.parse(out).status, JSON.parse(out).reason], ["failed", "interrupted"]);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  });
});

test("a throw from the launch function returns internal_error, exits 0 and starts no model process", async () => {
  await withRepo(async (dir) => {
    // A missing TMPDIR makes mkdtemp throw; it is set for the child only.
    const child = spawn(process.execPath, [SCRIPT, "--input-file", "q.md"], { cwd: dir, env: { ...envFor(dir), TMPDIR: path.join(dir, "missing") }, stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    assert.equal(await new Promise((resolve) => child.on("close", resolve)), 0);
    assert.deepEqual(JSON.parse(out), { ok: true, status: "failed", reason: "internal_error", answer: null, elapsedSeconds: null });
    assert.equal(await starts(dir, "pi"), 0);
  });
});

test("a bad input file or argument exits 2 with a recovery and starts no process", async () => {
  await withRepo(async (dir) => {
    await writeFile(path.join(dir, "blank"), " \n\t\n");
    for (const [argv, error, recovery] of [
      [[], /missing --input-file/, /--input-file <path>/],
      [["--input-file", "nope"], /missing or unreadable/, /--input-file <path>/],
      [["--input-file", "bin"], /missing or unreadable/, /--input-file <path>/],
      [["--input-file", "blank"], /is blank/, /--input-file <path>/],
      [["--input-file", "q.md", "--jq", "[["], /./, /--help/],
    ]) {
      const { code, refusal } = await run(dir, { argv });
      assert.deepEqual([code, refusal.ok], [2, false], argv.join(" "));
      assert.match(refusal.error, error);
      assert.match(refusal.recovery, recovery);
    }
    assert.equal(await starts(dir, "pi"), 0);
  });
});
