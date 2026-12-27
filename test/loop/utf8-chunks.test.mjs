// A UTF-8 character that is split between two chunks must reach the reader unchanged.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "bun:test";

import { readRecordFromStdin } from "../../packages/core/src/bash-exit-one.mjs";
import { runChild } from "../../packages/core/src/cli/primitives.mjs";
import { readInput } from "../../packages/core/src/github/review-threads.mjs";
import { listRepoAsyncRuns } from "../../scripts/loop/conductor-monitor.mjs";

const E_ACUTE = Buffer.from("é");

// Writes the two bytes of one character with a pause, on stdout and stderr.
const SPLIT_CHILD = `
  process.stdout.write(Buffer.from([0xc3]));
  process.stderr.write(Buffer.from([0xc3]));
  setTimeout(() => {
    process.stdout.write(Buffer.from([0xa9]));
    process.stderr.write(Buffer.from([0xa9]));
  }, 100);
`;

function splitStdin() {
  const stream = new PassThrough();
  stream.write(Buffer.concat([Buffer.from('"'), E_ACUTE.subarray(0, 1)]));
  setTimeout(() => stream.end(Buffer.concat([E_ACUTE.subarray(1), Buffer.from('"')])), 20);
  return stream;
}

test("the child runner keeps a character that arrives in two chunks", async () => {
  const result = await runChild(process.execPath, ["-e", SPLIT_CHILD]);
  assert.deepEqual(result, { code: 0, stdout: "é", stderr: "é" });
});

test("the standard input readers keep a character that arrives in two chunks", async () => {
  assert.equal(await readInput({ stdin: splitStdin() }), '"é"');
  assert.equal(await readRecordFromStdin(splitStdin()), "é");
});

test("the session header reader keeps a character that crosses its read buffer", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-utf8-chunks-"));
  try {
    const runDir = path.join(dir, "sessions", "project", "run-split", "run-0");
    const artifacts = path.join(dir, "sessions", "subagent-artifacts");
    await mkdir(runDir, { recursive: true });
    await mkdir(artifacts, { recursive: true });
    await writeFile(path.join(artifacts, "run-split_dev-loop_0_meta.json"), JSON.stringify({ runId: "run-split", agent: "dev-loop", exitCode: 0 }));
    const prefix = `{"cwd":"${dir}/`;
    // The first byte of "é" is the last byte of the first 4096-byte read.
    const cwd = `${dir}/${"a".repeat(4095 - Buffer.byteLength(prefix))}é`;
    await writeFile(path.join(runDir, "session.jsonl"), `${JSON.stringify({ cwd })}\n`);
    const runs = await listRepoAsyncRuns(
      { repo: "owner/repo" },
      { repoRoot: dir, sessionRoots: [path.join(dir, "sessions")], asyncRunRoots: [path.join(dir, "none")], asyncResultRoots: [path.join(dir, "none")] },
    );
    assert.equal(runs[0]?.cwd, cwd);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
