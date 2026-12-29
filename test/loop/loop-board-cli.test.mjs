import assert from "node:assert/strict";
import { access, mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, test } from "bun:test";

import { resolveRepoCoordinationRoot } from "../../scripts/loop/_pr-runner-coordination.mts";
import { writePrGateCoordinationSnapshot } from "../../scripts/loop/detect-pr-gate-coordination-state.mts";
import { runCli } from "../../scripts/loop/loop-board.mts";
import { installGhBridge, removeGhBridge } from "../_github-fake.mjs";
import { runNode, withTempDir, writeGhStub } from "../_helpers.mjs";

afterEach(removeGhBridge);

const scriptPath = fileURLToPath(new URL("../../scripts/loop/loop-board.mts", import.meta.url));
const sink = () => {
  const chunks = [];
  return { write: (chunk) => { chunks.push(String(chunk)); return true; }, text: () => chunks.join("") };
};

const writeState = async (dir, pr, body) => {
  const root = path.join(dir, ".pi", "runner-coordination", "o", "r");
  await mkdir(root, { recursive: true });
  await writeFile(path.join(root, `pr-${pr}.json`), body);
};
const claim = (pr) => JSON.stringify({ schemaVersion: 2, target: { repo: "o/r", pr }, activeRun: { runId: "run-a", claimedAt: "2026-12-23T10:00:00.000Z" }, history: [] });
const openPrs = (...numbers) => async () => ({ code: 0, stdout: JSON.stringify(numbers.map((number) => ({ number }))), stderr: "" });

test("reads the coordination files, degrades a refused unit, exits 0 and runs the detector read-only", async () => {
  await withTempDir(async (dir) => {
    await writeState(dir, 1, claim(1));
    await writeState(dir, 2, claim(2));
    await writeState(dir, 3, "not json");
    const stdout = sink();
    let runtime;
    process.exitCode = 0;
    installGhBridge(openPrs(1, 2, 3));
    await runCli(["--repo", "o/r", "--json"], {
      stdout,
      cwd: dir,
      env: { DEVLOOPS_RUN_ID: "run-b", KEEP: "1" },
      detect: async (options, received) => {
        runtime = received;
        if (options.pr === 1) throw new Error("toolchain_head_mismatch: refused");
        return { lifecycleState: "s", nextAction: "wait_for_ci", currentHeadSha: "abc", mergeStateStatus: "CLEAN" };
      },
      laneInfo: async () => null,
      countRounds: async () => 3,
    });
    assert.equal(process.exitCode, 0);
    const out = JSON.parse(stdout.text());
    assert.deepEqual(out.units.map((u) => [u.pr, u.nextAction, u.rounds?.draft_gate ?? null]), [[1, null, null], [2, "wait_for_ci", 2], [3, null, null]]);
    assert.match(out.units[0].error, /toolchain_head_mismatch/);
    assert.ok(out.units[2].error);
    assert.deepEqual(runtime.env, { KEEP: "1" });
    assert.deepEqual(await runtime.releaseAsyncRunnerOwnershipImpl(), {});
    assert.equal(runtime.readOnly, true);
    assert.equal(typeof runtime.checkBaseFreshness, "function");
    assert.equal(runtime.cwd, resolveRepoCoordinationRoot(dir));
    // The board's own runner plus read-only: a load with this runtime persists no snapshot.
    await writePrGateCoordinationSnapshot({ repo: "o/r", pr: 2 }, { ...runtime, coordinationSnapshotRoot: dir }, { currentHeadSha: "abc" });
    await assert.rejects(access(path.join(dir, "gate-coordination")));
  });
});

test("a coordination file that loads no state gives an error row", async () => {
  await withTempDir(async (dir) => {
    await writeState(dir, 1, "null");
    await symlink(path.join(dir, "gone"), path.join(dir, ".pi", "runner-coordination", "o", "r", "pr-2.json"));
    const stdout = sink();
    installGhBridge(openPrs(1, 2));
    await runCli(["--repo", "o/r"], { stdout, cwd: dir, env: {}, laneInfo: async () => null });
    const out = JSON.parse(stdout.text());
    assert.deepEqual(out.units.map((u) => [u.pr, /holds no state/.test(u.error)]), [[1, true], [2, true]]);
  });
});

test("an absent coordination directory gives an empty board", async () => {
  await withTempDir(async (dir) => {
    const stdout = sink();
    installGhBridge(openPrs());
    await runCli(["--repo", "o/r"], { stdout, cwd: dir, env: {} });
    const out = JSON.parse(stdout.text());
    assert.deepEqual([out.ok, out.units, out.operatorActions], [true, [], []]);
  });
});

test("lists the open PRs with one bounded read", async () => {
  await withTempDir(async (dir) => {
    const calls = [];
    installGhBridge(async (command, args) => {
      calls.push(args);
      return openPrs()();
    });
    await runCli(["--repo", "o/r"], { stdout: sink(), cwd: dir, env: {} });
    assert.deepEqual(calls, [["pr", "list", "--repo", "o/r", "--state", "open", "--limit", "100", "--json", "number"]]);
  });
});

test("the deadline of the open PR list is 60 s and an expired one exits 1", async () => {
  await withTempDir(async (dir) => {
    installGhBridge(openPrs());
    const { timeout } = AbortSignal;
    const delays = [];
    // The board asks for its signal first; the client then asks for one per request.
    AbortSignal.timeout = (ms) => { delays.push(ms); return delays.length === 1 ? AbortSignal.abort() : timeout(ms); };
    let text = "";
    const previousExitCode = process.exitCode;
    try {
      await runCli(["--repo", "o/r"], { stdout: sink(), cwd: dir, env: {}, stderr: { write: (chunk) => { text += chunk; } } });
      assert.equal(process.exitCode, 1);
    } finally {
      AbortSignal.timeout = timeout;
      process.exitCode = previousExitCode ?? 0;
    }
    assert.deepEqual(delays, [60000, 60000]);
    assert.match(text, /Listing the open PRs failed:/);
  });
});

test("a failed open PR list prints a JSON error on stderr and exits 1", async () => {
  await withTempDir(async (dir) => {
    const { env } = await writeGhStub(dir, [{ exitCode: 1, stderr: "gh: offline" }]);
    const result = await runNode(scriptPath, ["--repo", "o/r"], { cwd: dir, env });
    assert.equal(result.code, 1, result.stderr);
    const error = JSON.parse(result.stderr.trim().split("\n").at(-1));
    assert.equal(error.ok, false);
    assert.match(error.error, /Listing the open PRs failed: .*gh: offline/);
    assert.equal(result.stdout, "");
  });
});

test("a failed repo auto-detection names --repo", async () => {
  await withTempDir(async (dir) => {
    let text = "";
    const previousExitCode = process.exitCode;
    await runCli([], { cwd: dir, env: {}, stderr: { write: (chunk) => { text += chunk; } } });
    const exitCode = process.exitCode;
    process.exitCode = previousExitCode ?? 0;
    assert.equal(exitCode, 1);
    assert.match(text, /Repo auto-detection failed\. Set origin remote or use --repo\./);
  });
});

for (const args of [["extra"], ["--repo", "../x"]]) {
  test(`${args.join(" ")} prints a JSON error with the usage hint on stderr and exits 2`, async () => {
    const result = await runNode(scriptPath, args);
    assert.equal(result.code, 2, result.stderr);
    const error = JSON.parse(result.stderr.trim().split("\n").at(-1));
    assert.equal(error.ok, false);
    assert.equal(error.hint, "run with --help for usage");
    assert.equal(result.stdout, "");
  });
}
