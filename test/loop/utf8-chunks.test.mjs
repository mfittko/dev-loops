// A UTF-8 character that is split between two chunks must reach the reader unchanged.
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "bun:test";

import { readRecordFromStdin } from "../../packages/core/src/bash-exit-one.mts";
import { runChild } from "../../packages/core/src/cli/primitives.mts";
import { readInput } from "../../packages/core/src/github/review-threads.mts";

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
