// loop wait-until: a bounded foreground wait on a local condition (the probe argv runs without a shell).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";
import { SUBCOMMAND_ROUTES } from "../../cli/index.mjs";
import { main, parseWaitUntilArgs, waitUntil } from "../../scripts/loop/wait-until.mjs";

const SCRIPT = fileURLToPath(new URL("../../scripts/loop/wait-until.mjs", import.meta.url));
const NODE = process.execPath;
const run = (...args) => {
  const cli = spawnSync(NODE, [SCRIPT, ...args], { encoding: "utf8", timeout: 30_000 });
  return { status: cli.status, json: JSON.parse(cli.stdout) };
};

test("COPILOT-FOLLOWUP-WAIT-TOOLS and the wait-watch procedure list loop wait-until for a local condition and keep the capped probes for PR, CI and Copilot", () => {
  const skill = readFileSync(fileURLToPath(new URL("../../skills/copilot-pr-followup/SKILL.md", import.meta.url)), "utf8");
  const rule = skill.split("\n").find((line) => line.startsWith("`COPILOT-FOLLOWUP-WAIT-TOOLS`:"));
  assert.match(rule, /loop wait-until --timeout <seconds> -- <probe command>.*local, non-GitHub condition/u);
  assert.match(rule, /PR, CI and Copilot waits keep their capped probes/u);
  const procedure = readFileSync(fileURLToPath(new URL("../../skills/docs/wait-watch-procedure.md", import.meta.url)), "utf8");
  assert.match(procedure, /local, non-GitHub condition[\s\S]*loop wait-until --timeout <seconds> -- <probe command>/u);
  assert.match(procedure, /PR, CI and Copilot waits\s+keep their capped probes/u);
});

test("loop wait-until is routed from the loop namespace", () => {
  assert.equal(SUBCOMMAND_ROUTES.loop["wait-until"], "scripts/loop/wait-until.mjs");
});

test("exits 0 with outcome met and the attempt count when the probe exits 0", () => {
  const { status, json } = run("--timeout", "5", "--", NODE, "-e", "process.exit(0)");
  assert.equal(status, 0);
  assert.equal(json.ok, true);
  assert.equal(json.outcome, "met");
  assert.equal(json.attempts, 1);
});

test("--timeout 0 runs one immediate check and exits 2 with the last probe exit code", () => {
  const { status, json } = run("--timeout", "0", "--", NODE, "-e", "process.exit(3)");
  assert.equal(status, 2);
  assert.equal(json.outcome, "timeout");
  assert.equal(json.attempts, 1);
  assert.equal(json.lastExitCode, 3);
});

test("a probe that starts failing then passes is met on a later attempt", async () => {
  const exits = [1, 1, 0];
  const spawn = () => ({ status: exits.shift() });
  let t = 0;
  const result = await waitUntil({ probe: ["x"], timeoutMs: 60_000, spawn, now: () => t, delay: async (ms) => { t += ms; } });
  assert.deepEqual({ outcome: result.outcome, attempts: result.attempts, elapsedMs: result.elapsedMs }, { outcome: "met", attempts: 3, elapsedMs: 4000 });
});

test("the timeout ends a wait whose probe never passes", async () => {
  let t = 0;
  const result = await waitUntil({ probe: ["x"], timeoutMs: 5000, spawn: () => ({ status: 1 }), now: () => t, delay: async (ms) => { t += ms; } });
  assert.deepEqual({ outcome: result.outcome, lastExitCode: result.lastExitCode }, { outcome: "timeout", lastExitCode: 1 });
  assert.equal(result.attempts, 4);
});

test("each probe spawn runs without a shell and is killed when the remaining time ends", () => {
  const started = Date.now();
  const { status, json } = run("--timeout", "0.3", "--", NODE, "-e", "setTimeout(() => {}, 30000)");
  assert.equal(status, 2);
  assert.equal(json.outcome, "timeout");
  assert.equal(json.lastExitCode, null);
  assert.ok(Date.now() - started < 10_000);
  const seen = [];
  waitUntil({ probe: ["a b", "$(x)"], timeoutMs: 0, spawn: (...args) => { seen.push(args); return { status: 0 }; } });
  assert.equal(seen[0][0], "a b");
  assert.deepEqual(seen[0][1], ["$(x)"]);
  assert.equal(seen[0][2].shell, false);
  assert.equal(seen[0][2].killSignal, "SIGKILL");
});

test("a probe that cannot start is an error with a recovery, not a timeout", () => {
  const { status, json } = run("--timeout", "0", "--", "definitely-not-a-command-3258");
  assert.equal(status, 1);
  assert.equal(json.ok, false);
  assert.equal(json.code, "wait_until_probe_failed");
  assert.match(json.recovery, /definitely-not-a-command-3258/);
});

test("a --timeout above 170 s returns pending with a reissue that carries the remaining timeout and the probe", async () => {
  const chunks = [];
  const write = process.stdout.write;
  process.stdout.write = (chunk) => { chunks.push(String(chunk)); return true; };
  try {
    await main(["--timeout", "200", "--", "test", "-f", "a b"], { wait: async ({ timeoutMs }) => ({ ok: true, outcome: "timeout", attempts: 2, lastExitCode: 1, elapsedMs: timeoutMs }) });
  } finally {
    process.stdout.write = write;
  }
  const code = process.exitCode;
  process.exitCode = 0;
  const json = JSON.parse(chunks.join(""));
  assert.equal(code, 2);
  assert.equal(json.outcome, "pending");
  assert.equal(json.remainingTimeoutSeconds, 30);
  assert.match(json.reissue, /scripts\/loop\/wait-until\.mjs --timeout 30 -- test -f 'a b'$/u);
});

test("malformed arguments exit 1 with ok false, an error code and a recovery that shows the usage", () => {
  for (const args of [
    ["--", "true"],
    ["--timeout", "5", "true"],
    ["--timeout", "5", "--"],
    ["--timeout", "abc", "--", "true"],
    ["--timeout", "-5", "--", "true"],
    ["--timeout", "--", "true"],
    ["--timeout", "5", "--timeout", "6", "--", "true"],
    ["--timeout", "5", "--bogus", "--", "true"],
    [],
  ]) {
    const { status, json } = run(...args);
    assert.equal(status, 1, args.join(" "));
    assert.equal(json.ok, false, args.join(" "));
    assert.equal(json.code, "wait_until_usage", args.join(" "));
    assert.match(json.recovery, /wait-until\.mjs --timeout <seconds> -- <command> \[args\.\.\.\]/u, args.join(" "));
  }
});

test("the equals form of --timeout parses and --help prints the usage", () => {
  assert.deepEqual(parseWaitUntilArgs(["--timeout=1.5", "--", "true", "x"]), { timeoutMs: 1500, probe: ["true", "x"] });
  const cli = spawnSync(NODE, [SCRIPT, "--help"], { encoding: "utf8", timeout: 30_000 });
  assert.equal(cli.status, 0);
  assert.match(cli.stdout, /^Usage: wait-until\.mjs --timeout <seconds> -- <command>/u);
  assert.match(cli.stdout, /kills only the probe process, so the probe must be a single short check that forks no long-lived child/u);
  assert.match(readFileSync(fileURLToPath(new URL("../../skills/docs/wait-watch-procedure.md", import.meta.url)), "utf8"), /kills only the probe process, so the\s+probe must be a single short check that forks no long-lived child/u);
});

test("the final check with 1 ms left still gets the one-second minimum probe time", async () => {
  const timeouts = [];
  let t = 0;
  const spawn = (_cmd, _args, options) => { timeouts.push(options.timeout); return { status: 1 }; };
  // the delay ends 1 ms before the deadline, so the last probe sees remaining = 1
  await waitUntil({ probe: ["x"], timeoutMs: 2001, spawn, now: () => t, delay: async (ms) => { t += ms; } });
  assert.deepEqual(timeouts, [2001, 1000, 1000]);
});
