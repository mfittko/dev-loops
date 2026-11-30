import assert from "node:assert/strict";
import path from "node:path";
import { test } from "bun:test";

import { runNode } from "../_helpers.mjs";

// base: valid arguments. valueless: a string flag that gets no value (AC4, Part C scripts).
const CASES = [
  { script: "judge-pass.mjs", base: ["--repo", "o/n"], valueless: "--findings-file" },
  { script: "judge-pass.mjs", base: ["--repo", "o/n"], valueless: "--jq" },
  { script: "detect-agent-stall.mjs", base: ["--repo", "o/n"], valueless: "--status" },
  { script: "detect-change-scope.mjs", base: [], valueless: "--base" },
  { script: "detect-tracker-first-loop-state.mjs", base: ["--issue", "1"], valueless: "--repo" },
  { script: "detect-issue-refinement-artifact.mjs", base: ["--repo", "o/n"], valueless: "--input" },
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

test("detect-agent-stall.mjs and detect-change-scope.mjs reject a positional argument", async () => {
  for (const [script, args] of [["detect-agent-stall.mjs", ["--repo", "o/n", "stray"]], ["detect-change-scope.mjs", ["stray"]]]) {
    const result = await runNode(path.resolve("scripts/loop", script), args);
    assert.equal(result.code, 1, result.stdout);
    assert.match(result.stderr, /Unknown argument: stray/);
  }
});

test("resolve-verdict-ledger-source.mjs rejects an unknown flag", async () => {
  const result = await runNode(path.resolve("scripts/loop/resolve-verdict-ledger-source.mjs"), ["--bogus"]);
  assert.equal(result.code, 1, result.stdout);
  assert.match(result.stderr, /Unknown argument: --bogus/);
});
