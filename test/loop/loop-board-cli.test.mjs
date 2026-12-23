import assert from "node:assert/strict";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";

import { runCli } from "../../scripts/loop/loop-board.mjs";
import { runNode, withTempDir } from "../_helpers.mjs";

const scriptPath = fileURLToPath(new URL("../../scripts/loop/loop-board.mjs", import.meta.url));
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

test("reads the coordination files, degrades a refused unit, exits 0 and cannot write GitHub or claims", async () => {
  await withTempDir(async (dir) => {
    await writeState(dir, 1, claim(1));
    await writeState(dir, 2, claim(2));
    await writeState(dir, 3, "not json");
    const stdout = sink();
    let runtime;
    process.exitCode = 0;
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
    for (const args of [
      ["api", "-X", "POST", "repos/o/r/issues/1/comments"],
      ["api", "--method", "PATCH", "x"],
      ["api", "-XPOST", "x"],
      ["api", "--method=POST", "x"],
      ["api", "-iXDELETE", "x"],
      ["api", "x", "-f", "body=a"],
      ["api", "x", "-F", "n=1"],
      ["api", "x", "-fbody=a"],
      ["api", "x", "--field", "a=b"],
      ["api", "x", "--raw-field=a=b"],
      ["api", "x", "--input", "file"],
      ["api", "graphql", "-f", "query=mutation { a }"],
      ["api", "graphql", "--field=query=mutation { a }"],
      ["pr", "comment", "1", "--body", "a"],
      ["pr", "ready", "1"],
      ["issue", "edit", "1"],
      ["run", "rerun", "1"],
    ]) {
      await assert.rejects(runtime.runChild("gh", args), /read-only/, args.join(" "));
    }
  });
});

test("the gh reads the detector makes reach gh", async () => {
  await withTempDir(async (dir) => {
    await writeState(dir, 1, claim(1));
    let runtime;
    await runCli(["--repo", "o/r"], { stdout: sink(), cwd: dir, env: {}, detect: async (_options, received) => { runtime = received; return {}; }, laneInfo: async () => null });
    const bin = path.join(dir, "gh");
    await writeFile(bin, "#!/bin/sh\n", { mode: 0o755 });
    for (const args of [
      ["pr", "view", "1"],
      ["issue", "view", "1"],
      ["api", "user"],
      ["api", "--paginate", "--slurp", "repos/o/r/issues/1/comments"],
      ["api", "-X", "GET", "x", "-f", "a=b"],
      ["api", "graphql", "--field", "query=query { a }", "--field", "n=1"],
    ]) {
      assert.equal((await runtime.runChild("gh", args, { PATH: dir })).code, 0, args.join(" "));
    }
  });
});

test("a coordination file that loads no state gives an error row", async () => {
  await withTempDir(async (dir) => {
    await writeState(dir, 1, "null");
    await symlink(path.join(dir, "gone"), path.join(dir, ".pi", "runner-coordination", "o", "r", "pr-2.json"));
    const stdout = sink();
    await runCli(["--repo", "o/r"], { stdout, cwd: dir, env: {}, laneInfo: async () => null });
    const out = JSON.parse(stdout.text());
    assert.deepEqual(out.units.map((u) => [u.pr, /holds no state/.test(u.error)]), [[1, true], [2, true]]);
  });
});

test("an absent coordination directory gives an empty board", async () => {
  await withTempDir(async (dir) => {
    const stdout = sink();
    await runCli(["--repo", "o/r"], { stdout, cwd: dir, env: {} });
    const out = JSON.parse(stdout.text());
    assert.deepEqual([out.ok, out.units, out.operatorActions], [true, [], []]);
  });
});

for (const args of [["--nope"], ["extra"], ["--repo"], ["--repo", "../x"]]) {
  test(`${args.join(" ")} prints a JSON error on stderr and exits 2`, async () => {
    const result = await runNode(scriptPath, args);
    assert.equal(result.code, 2, result.stderr);
    assert.equal(JSON.parse(result.stderr.trim().split("\n").at(-1)).ok, false);
    assert.equal(result.stdout, "");
  });
}
