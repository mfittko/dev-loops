import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "bun:test";

// Issue 3436 (ac:2): an unknown-flag refusal of a round step names its recovery (RECOVERY-COMMAND-REQUIRED).
const ROUND_STEPS = [
  "scripts/loop/resolve-validation.mjs",
  "scripts/loop/resolve-gate-dispatch.mjs",
  "scripts/github/write-gate-context.mjs",
  "scripts/loop/spec-context.mjs",
  "scripts/github/resolve-angle-carry-forward.mjs",
  "scripts/github/wait-pr-checks.mjs",
  "scripts/github/emit-fanout-dispatch.mjs",
  "scripts/loop/wait-for-gate-units.mjs",
  "scripts/loop/consolidate-fanin.mjs",
  "scripts/loop/emit-judge-work-order.mjs",
  "scripts/loop/judge-pass.mjs",
  "scripts/github/write-gate-findings-log.mjs",
];
const ROOT = new URL("../../", import.meta.url).pathname;

function run(script, args) {
  const result = spawnSync("node", [script, ...args], { encoding: "utf8", cwd: ROOT, timeout: 60000 });
  const payloads = `${result.stdout}\n${result.stderr}`.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line));
  return { status: result.status, payloads, stdout: result.stdout };
}

// Flags a step needs before it reaches its unknown-flag check.
const REQUIRED_ARGS = {
  "scripts/loop/resolve-validation.mjs": ["--profile", "auto"],
  "scripts/github/emit-fanout-dispatch.mjs": ["--repo", "o/r", "--pr", "7", "--gate", "draft_gate", "--head-sha", "a".repeat(40)],
};

for (const script of ROUND_STEPS) {
  test(`${script} refuses an unknown flag with a recovery that names --help`, () => {
    const { status, payloads } = run(script, [...(REQUIRED_ARGS[script] ?? []), "--no-such-flag"]);
    assert.notEqual(status, 0);
    const refused = payloads.find((payload) => typeof payload.recovery === "string");
    assert.ok(refused, `no recovery field in: ${JSON.stringify(payloads)}`);
    assert.match(refused.recovery, /--no-such-flag/);
    assert.match(refused.recovery, /--help/);
  });
}

test("write-gate-findings-log.mjs --help says it reads carried angles from the fan-in ledger and takes no carry-forward flag (ac:1)", () => {
  const { status, stdout } = run("scripts/github/write-gate-findings-log.mjs", ["--help"]);
  assert.equal(status, 0);
  assert.match(stdout, /Carried angles[^\n]*keyed fan-in ledger[^\n]*no carry-forward flag/);
});
