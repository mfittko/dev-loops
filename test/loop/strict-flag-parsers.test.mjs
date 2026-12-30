import assert from "node:assert/strict";
import path from "node:path";
import { test } from "bun:test";

import { runNode } from "../_helpers.mjs";

// base: valid arguments. valueless: a string flag that gets no value (AC4, Part C scripts).
const CASES = [
  { script: "judge-pass.mjs", base: ["--repo", "o/n"], valueless: "--findings-file" },
  { script: "judge-pass.mjs", base: ["--repo", "o/n"], valueless: "--jq" },
  { script: "audit-pi-session.mjs", base: [], valueless: "--harness" },
];

for (const { script, base, valueless } of CASES) {
  test(`${script} rejects an unknown flag and a valueless string flag`, async () => {
    const run = (args) => runNode(path.resolve("scripts/loop", script), args);

    const bogus = await run([...base, "--bogus"]);
    assert.notEqual(bogus.code, 0, bogus.stdout);
    assert.match(bogus.stderr, /--bogus/);
    assert.match(bogus.stderr, /--help/);

    const bare = await run([...base, valueless]);
    assert.notEqual(bare.code, 0, bare.stdout);
    assert.match(bare.stderr, /Missing value for|requires a value|argument missing/i);
  });
}
