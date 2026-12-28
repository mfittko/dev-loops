import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";
import { rethrowParseArgsError } from "../../packages/core/src/cli/primitives.mts";
import { ensureOriginHead } from "../_helpers.mjs";
import { resolveScriptPath } from "../../scripts/lib/command-routes.mts";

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
const ROOT = fileURLToPath(new URL("../../", import.meta.url));

function run(script, args) {
  ensureOriginHead(ROOT); // the trust-config load runs before the parse, and a pull_request checkout has no origin/HEAD
  const result = spawnSync("node", [resolveScriptPath(script), ...args], { encoding: "utf8", cwd: ROOT, timeout: 60000 });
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

test("a strict-parseArgs round step refuses --no-such-flag=value with a recovery", () => {
  const { status, payloads } = run("scripts/loop/wait-for-gate-units.mjs", ["--no-such-flag=value"]);
  assert.notEqual(status, 0);
  const refused = payloads.find((payload) => typeof payload.recovery === "string");
  assert.ok(refused, `no recovery field in: ${JSON.stringify(payloads)}`);
  assert.match(refused.recovery, /--no-such-flag/);
});

test("rethrowParseArgsError passes a missing-value parseArgs error through unchanged", () => {
  const error = Object.assign(new Error("Option '--s <value>' argument missing"), { code: "ERR_PARSE_ARGS_INVALID_OPTION_VALUE" });
  assert.throws(() => rethrowParseArgsError(error), (thrown) => thrown === error && thrown.recovery === undefined);
});

for (const [name, positional] of [["a plain positional", "stray"], ["a positional containing a quote", "it's"], ["an empty positional", ""]]) {
  test(`rethrowParseArgsError maps ${name} to Unknown argument with a recovery`, () => {
    const error = Object.assign(new Error(`Unexpected argument '${positional}'. This command does not take positional arguments`), { code: "ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL" });
    assert.throws(() => rethrowParseArgsError(error), (thrown) => {
      assert.equal(thrown.message, `Unknown argument: ${positional}`);
      assert.match(thrown.recovery, /^Rerun without .* and any value given with it; use only the flags the script documents\.$/);
      return true;
    });
    assert.throws(() => rethrowParseArgsError(error, { help: true }), (thrown) => /run the script with --help/.test(thrown.recovery));
  });
}

for (const flag of ["--no-such-flag", "--it's"]) {
  test(`rethrowParseArgsError maps an unknown option ${flag} to Unknown argument with a recovery`, () => {
    const error = Object.assign(new Error(`Unknown option '${flag}'. To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- "${flag}"`), { code: "ERR_PARSE_ARGS_UNKNOWN_OPTION" });
    assert.throws(() => rethrowParseArgsError(error), (thrown) => {
      assert.equal(thrown.message, `Unknown argument: ${flag}`);
      assert.ok(thrown.recovery.startsWith(`Rerun without ${flag} and any value`));
      return true;
    });
  });
}

test("write-gate-findings-log.mjs --help says it reads carried angles from the fan-in ledger and takes no carry-forward flag (ac:1)", () => {
  const { status, stdout } = run("scripts/github/write-gate-findings-log.mjs", ["--help"]);
  assert.equal(status, 0);
  assert.match(stdout, /Carried angles[^\n]*keyed fan-in ledger[^\n]*no carry-forward flag/);
});
