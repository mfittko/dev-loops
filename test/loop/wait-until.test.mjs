// loop wait-until: a bounded foreground wait on a local condition (the probe argv runs without a shell).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";
import { SUBCOMMAND_ROUTES } from "../../scripts/lib/command-routes.mjs";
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

test("a probe that is not a dev-loops-run call is refused before it runs, with a recovery that names the dev-loops-run form", () => {
  for (const probe of [["node", "-e", "1"], ["bash", "-c", "true"], ["test", "-f", "x"], ["curl", "https://example.invalid"], ["/usr/bin/dev-loops-run", "x"]]) {
    const { status, json } = run("--timeout", "0", "--", ...probe);
    assert.equal(status, 1, probe.join(" "));
    assert.equal(json.ok, false, probe.join(" "));
    assert.equal(json.code, "wait_until_probe_refused", probe.join(" "));
    assert.match(json.recovery, /`dev-loops-run --repo-root <checkout> <script>/u, probe.join(" "));
  }
});

test("a dev-loops-run probe is accepted and runs", async () => {
  const accepted = ["dev-loops-run", "--repo-root", "/repo", "scripts/loop/wait-until.mjs", "--help"];
  assert.deepEqual(parseWaitUntilArgs(["--timeout", "0", "--", ...accepted]), { timeoutMs: 0, probe: accepted });
  const seen = [];
  const result = await waitUntil({ probe: accepted, timeoutMs: 0, spawn: (...args) => { seen.push(args); return { status: 0 }; } });
  assert.equal(result.outcome, "met");
  assert.deepEqual([seen[0][0], seen[0][1]], ["dev-loops-run", accepted.slice(1)]);
});

test("waitUntil is met when the probe exits 0 and times out with the last probe exit code after one immediate check", async () => {
  const met = await waitUntil({ probe: [NODE, "-e", "process.exit(0)"], timeoutMs: 5000 });
  assert.deepEqual({ outcome: met.outcome, attempts: met.attempts }, { outcome: "met", attempts: 1 });
  const late = await waitUntil({ probe: [NODE, "-e", "process.exit(3)"], timeoutMs: 0 });
  assert.deepEqual({ outcome: late.outcome, attempts: late.attempts, lastExitCode: late.lastExitCode }, { outcome: "timeout", attempts: 1, lastExitCode: 3 });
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

test("each probe spawn runs without a shell and is killed when the remaining time ends", async () => {
  const started = Date.now();
  const json = await waitUntil({ probe: [NODE, "-e", "setTimeout(() => {}, 30000)"], timeoutMs: 300 });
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

test("the deadline kills the probe's whole process group, so a grandchild does not outlive the call", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wait-until-group-"));
  const marker = join(dir, "grandchild-ran");
  const grandchild = `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x")`;
  const script = `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(`setTimeout(() => { ${grandchild} }, 1500)`)}], { stdio: "ignore" }); setTimeout(() => {}, 30000)`;
  try {
    const result = await waitUntil({ probe: [NODE, "-e", script], timeoutMs: 400 });
    assert.equal(result.outcome, "timeout");
    await new Promise((resolve) => setTimeout(resolve, 2500));
    assert.equal(existsSync(marker), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a probe's exit kills the group, so a grandchild left running does not outlive the probe", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wait-until-exit-"));
  const marker = join(dir, "grandchild-ran");
  const grandchild = `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x")`;
  const script = `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(`setTimeout(() => { ${grandchild} }, 1500)`)}], { stdio: "ignore" }).unref()`;
  try {
    const result = await waitUntil({ probe: [NODE, "-e", script], timeoutMs: 5000 });
    assert.equal(result.outcome, "met");
    await new Promise((resolve) => setTimeout(resolve, 2500));
    assert.equal(existsSync(marker), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a probe that cannot start is an error with a recovery, not a timeout", async () => {
  await assert.rejects(
    waitUntil({ probe: ["definitely-not-a-command-3258"], timeoutMs: 0 }),
    (error) => error.code === "wait_until_probe_failed" && /definitely-not-a-command-3258/.test(error.recovery),
  );
});

// Runs main with an injected wait, returning the printed JSON and the exit code; process.exitCode is reset.
async function runMain(argv, result) {
  const chunks = [];
  const write = process.stdout.write;
  process.stdout.write = (chunk) => { chunks.push(String(chunk)); return true; };
  try {
    await main(argv, { wait: async ({ timeoutMs }) => ({ ok: true, attempts: 2, elapsedMs: timeoutMs, ...result }) });
  } finally {
    process.stdout.write = write;
  }
  const code = process.exitCode;
  process.exitCode = 0;
  return { code, json: JSON.parse(chunks.join("")) };
}

test("main exits 0 with outcome met and exits 2 with outcome timeout", async () => {
  const probe = ["dev-loops-run", "--repo-root", "/repo", "scripts/loop/path-exists.mjs", "--path", "x"];
  const met = await runMain(["--timeout", "60", "--", ...probe], { outcome: "met" });
  assert.deepEqual({ code: met.code, outcome: met.json.outcome }, { code: 0, outcome: "met" });
  const timeout = await runMain(["--timeout", "60", "--", ...probe], { outcome: "timeout", lastExitCode: 1 });
  assert.deepEqual({ code: timeout.code, outcome: timeout.json.outcome }, { code: 2, outcome: "timeout" });
});

test("loop wait-until with the path-exists probe is met for an existing file and times out for a missing one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wait-until-"));
  const probeFor = (name) => ["dev-loops-run", "--repo-root", fileURLToPath(new URL("../..", import.meta.url)), "scripts/loop/path-exists.mjs", "--path", join(dir, name)];
  try {
    writeFileSync(join(dir, "here"), "");
    const spawn = (_cmd, args, options) => spawnSync(NODE, [fileURLToPath(new URL("../../scripts/loop/path-exists.mjs", import.meta.url)), ...args.slice(args.indexOf("--path"))], options);
    const met = await waitUntil({ probe: probeFor("here"), timeoutMs: 0, spawn });
    assert.equal(met.outcome, "met");
    const late = await waitUntil({ probe: probeFor("never"), timeoutMs: 0, spawn });
    assert.deepEqual({ outcome: late.outcome, lastExitCode: late.lastExitCode }, { outcome: "timeout", lastExitCode: 1 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a --timeout above 170 s returns pending with a reissue that carries the remaining timeout and the probe", async () => {
  const { code, json } = await runMain(["--timeout", "200", "--", "dev-loops-run", "--repo-root", "a b"], { outcome: "timeout", lastExitCode: 1 });
  assert.equal(code, 2);
  assert.equal(json.outcome, "pending");
  assert.equal(json.remainingTimeoutSeconds, 30);
  assert.match(json.reissue, /scripts\/loop\/wait-until\.mjs --timeout 30 -- dev-loops-run --repo-root 'a b'$/u);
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
  assert.deepEqual(parseWaitUntilArgs(["--timeout=1.5", "--", "dev-loops-run", "x"]), { timeoutMs: 1500, probe: ["dev-loops-run", "x"] });
  const cli = spawnSync(NODE, [SCRIPT, "--help"], { encoding: "utf8", timeout: 30_000 });
  assert.equal(cli.status, 0);
  assert.match(cli.stdout, /^Usage: wait-until\.mjs --timeout <seconds> -- <command>/u);
  assert.match(cli.stdout, /process group; the deadline or the probe's exit kills that group/u);
  assert.match(readFileSync(fileURLToPath(new URL("../../skills/docs/wait-watch-procedure.md", import.meta.url)), "utf8"), /process group; the deadline\s+or the probe's exit kills that group/u);
});

test("the final check with 1 ms left still gets the one-second minimum probe time", async () => {
  const timeouts = [];
  let t = 0;
  const spawn = (_cmd, _args, options) => { timeouts.push(options.timeout); return { status: 1 }; };
  // the delay ends 1 ms before the deadline, so the last probe sees remaining = 1
  await waitUntil({ probe: ["x"], timeoutMs: 2001, spawn, now: () => t, delay: async (ms) => { t += ms; } });
  assert.deepEqual(timeouts, [2001, 1000, 1000]);
});
