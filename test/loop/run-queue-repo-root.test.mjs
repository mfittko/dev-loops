import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";

const scriptPath = fileURLToPath(new URL("../../scripts/loop/run-queue.mjs", import.meta.url));

test("run-queue reads the queue of the repository of the working directory", async () => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), "run-queue-cwd-"));
  try {
    spawnSync("git", ["init", "-q", fixture]);
    await mkdir(path.join(fixture, ".pi"), { recursive: true });
    const entry = { target: "issue-1", kind: "issue", status: "queued", dependsOn: [] };
    await writeFile(path.join(fixture, ".pi", "dev-loop-queue.json"), JSON.stringify({ version: 1, entries: [entry] }));
    const result = spawnSync((Bun.which("node") ?? "node"), [scriptPath, "--repo", "own/repo"], {
      cwd: fixture,
      encoding: "utf8",
    });
    assert.match(result.stderr, /Queue: 1 entries, 1 pending/);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});
