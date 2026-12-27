import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";

const scriptPath = fileURLToPath(new URL("../../scripts/loop/run-queue.mjs", import.meta.url));
const ALL_OPTIONS = ["--repo", "own/repo", "--merge-authorized", "--parallel", "--max-parallel", "2", "--redispatch-max-retries", "2"];

test("queue run keeps its options, exit codes and output", async () => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), "run-queue-"));
  try {
    spawnSync("git", ["init", "-q", fixture], { timeout: 10_000 });
    const bin = path.join(fixture, "bin");
    await mkdir(bin);
    await writeFile(path.join(bin, "gh"), "#!/bin/sh\nexit 1\n");
    await chmod(path.join(bin, "gh"), 0o755);
    const run = (args) => spawnSync(Bun.which("node") ?? "node", [scriptPath, ...args], {
      cwd: fixture,
      encoding: "utf8",
      timeout: 30_000,
      env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` },
    });

    const empty = run(["--repo", "own/repo"]);
    assert.equal(empty.status, 0);
    assert.deepEqual(JSON.parse(empty.stdout), { ok: true, message: "Queue is empty", results: [] });

    const entry = { target: 1, kind: "issue", status: "queued", dependsOn: [] };
    await mkdir(path.join(fixture, ".pi"));
    await writeFile(path.join(fixture, ".pi", "dev-loop-queue.json"), JSON.stringify({ version: 1, entries: [entry] }));
    for (const args of [["--repo", "own/repo"], ALL_OPTIONS]) {
      const result = run(args);
      assert.equal(result.status, 0);
      assert.deepEqual(JSON.parse(result.stdout), {
        ok: true,
        noop: true,
        reason: "no-orchestrator",
        message:
          "queue run is a deterministic adapter with no orchestrator wired (no runEntry); " +
          "leaving board columns unchanged. Items move to Done only on a real terminal signal.",
        results: [],
        queue: { version: 1, entries: [entry] },
      });
      assert.match(result.stderr, /Queue: 1 entries, 1 pending/);
    }

    const help = run(["--help"]);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /dev-loops queue run --repo <owner\/name> \[--merge-authorized\]/);

    for (const [args, error] of [
      [[], /--repo <owner\/name> is required/],
      [["--repo", "own/repo", "--nope"], /unknown argument: --nope/],
      [["--repo", "own/repo", "extra"], /unknown argument: extra/],
      [["--repo", "own/repo", "--parallel=1"], /unknown argument: --parallel=1/],
      [["--repo", "own/repo", "--max-parallel", "0"], /--max-parallel/],
      [["--repo", "own/repo", "--redispatch-max-retries", "x"], /--redispatch-max-retries/],
    ]) {
      const result = run(args);
      assert.equal(result.status, 1, args.join(" "));
      assert.equal(result.stdout, "");
      assert.match(result.stderr, error);
    }
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
}, 60_000);
