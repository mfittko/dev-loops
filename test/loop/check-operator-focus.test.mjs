import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { main } from "../../scripts/loop/check-operator-focus.mjs";

// Every refusal goes to stdout; stderr stays empty.
async function run(argv) {
  let out = "";
  let err = "";
  const previous = process.exitCode;
  await main(argv, { stdout: { write: (t) => { out += t; } }, stderr: { write: (t) => { err += t; } } });
  const exitCode = process.exitCode;
  process.exitCode = previous;
  return { exitCode, out, err };
}

async function check(focus) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "check-operator-focus-"));
  try {
    const file = path.join(dir, "focus.json");
    if (focus !== undefined) await writeFile(file, JSON.stringify(focus));
    return await run(["--operator-focus-file", file]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("an unknown flag exits 1 with an ok:false JSON error on stdout", async () => {
  const { exitCode, out, err } = await run(["--bogus"]);
  assert.equal(exitCode, 1);
  assert.equal(err, "");
  const parsed = JSON.parse(out);
  assert.equal(parsed.ok, false);
  assert.ok(parsed.error && parsed.recovery);
});

test("a missing --operator-focus-file exits 1 with the recovery on stdout", async () => {
  const { exitCode, out, err } = await run([]);
  assert.equal(exitCode, 1);
  assert.equal(err, "");
  const parsed = JSON.parse(out);
  assert.equal(parsed.ok, false);
  assert.match(parsed.error, /--operator-focus-file is required/);
  assert.equal(parsed.recovery, "pass --operator-focus-file <path>");
});

const RECOVERY = "edit the focus file and run the check again";

test("a valid focus file prints ok", async () => {
  const { exitCode, out } = await check({ round: "x".repeat(2000), items: Array.from({ length: 200 }, (_, i) => ({ fingerprint: `f${i}`, decision: "d" })) });
  assert.equal(exitCode, 0);
  assert.deepEqual(JSON.parse(out), { ok: true });
});

for (const [name, focus, text] of [
  ["an over-long round", { round: "x".repeat(2001) }, /over 2000 characters/],
  ["201 items", { items: Array.from({ length: 201 }, (_, i) => ({ fingerprint: `f${i}`, decision: "d" })) }, /at most 200 entries/],
  ["an unknown field", { other: "x" }, /unknown field\(s\) other/],
  ["a missing file", undefined, /missing or unreadable/],
]) {
  test(`${name} exits 1 with the refusal and the recovery line`, async () => {
    const { exitCode, out, err } = await check(focus);
    assert.equal(exitCode, 1);
    assert.equal(err, "");
    assert.match(JSON.parse(out).error, text);
    assert.equal(JSON.parse(out).recovery, RECOVERY);
  });
}
