import assert from "node:assert/strict";
import { mkdir, symlink } from "node:fs/promises";
import path from "node:path";
import { test } from "bun:test";

import { runNode, withTempDir, writeGhStub } from "../_helpers.mjs";

const scriptPath = path.resolve("scripts/loop/detect-tracker-first-loop-state.mts");

test("the issue state comes from the gh-wire issue read and the open PR from the search", async () => {
  await withTempDir(async (dir) => {
    const { env } = await writeGhStub(dir, [
      { assertArgs: ["issue", "view", "7", "--repo", "owner/repo"], stdout: JSON.stringify({ state: "OPEN" }) },
      { assertArgs: ["pr", "list", "--repo", "owner/repo"], stdout: JSON.stringify({ number: 9, state: "OPEN", headRefName: "x" }) },
    ]);
    const result = await runNode(scriptPath, ["--repo", " owner/repo", "--issue", "7"], { env, cwd: dir });
    assert.equal(result.code, 0, result.stderr);
    const { snapshot } = JSON.parse(result.stdout);
    assert.equal(snapshot.rawTrackerState, "OPEN");
    assert.equal(snapshot.prLinked, true);
  });
});

test("a failed issue read exits 1 with the gh failure message", async () => {
  await withTempDir(async (dir) => {
    const { env } = await writeGhStub(dir, [{ assertArgs: ["issue", "view", "7"], exitCode: 1, stderr: "boom\n" }]);
    const result = await runNode(scriptPath, ["--repo", "owner/repo", "--issue", "7"], { env, cwd: dir });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /gh command failed:/);
  });
});

test("a missing gh program fails the PR search", async () => {
  await withTempDir(async (dir) => {
    const { env } = await writeGhStub(dir, [{ assertArgs: ["issue", "view", "7"], stdout: JSON.stringify({ state: "OPEN" }) }]);
    // PATH holds only bun, which the stub of the issue read needs.
    const bin = path.join(dir, "bin");
    await mkdir(bin);
    await symlink(process.execPath, path.join(bin, "bun"));
    const result = await runNode(scriptPath, ["--repo", "owner/repo", "--issue", "7"], { env: { ...env, PATH: bin }, cwd: dir });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /gh command failed: .*(ENOENT|not found)/);
  });
});
