import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import path from "node:path";
import { test } from "bun:test";
import { runCli as cli } from "../../cli/index.mjs";
import { runCli } from "../../scripts/controller/commands.mts";
import { startController } from "../../scripts/controller/store.mts";
import { runIdFreeEnv } from "../_helpers.mjs";
import { checkout, commands, onCleanup } from "./_harness.mjs";

const PR = { repo: "o/r", pr: 7 };
const ROOT = path.resolve(import.meta.dirname, "../..");
/** A terminal: no marker of a harness session. */
const TERMINAL = Object.fromEntries(Object.entries(runIdFreeEnv()).filter(([name]) => !["CLAUDECODE", "CODEX_THREAD_ID", "PI_SESSION_ID", "PI_SESSION", "PI_CODING_AGENT"].includes(name)));
const SESSIONS = [{ CLAUDECODE: "1" }, { CODEX_THREAD_ID: "t" }, { PI_SESSION_ID: "p" }, { PI_CODING_AGENT: "true" }];

/** A checkout of `o/r` with no running controller. */
function site({ lock = false } = {}) {
  const made = checkout();
  made.git("remote", "add", "origin", "https://github.com/o/r.git");
  if (!lock) made.controller.release();
  return made;
}

async function call(cwd, argv, io = {}) {
  let out = "";
  let err = "";
  const sink = (append) => ({ write: (chunk) => { append(chunk); return true; } });
  const previous = process.exitCode;
  await runCli(argv, { cwd, env: TERMINAL, platform: "darwin", stdout: sink((chunk) => { out += chunk; }), stderr: sink((chunk) => { err += chunk; }), ...io });
  const code = process.exitCode ?? 0;
  process.exitCode = previous ?? 0;
  const text = out || err;
  return { code, text, json: text.startsWith("{") ? JSON.parse(text) : null };
}

const until = async (check) => {
  for (let tries = 0; tries < 600; tries += 1) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("the condition did not become true");
};

/** `controller run` on the fake harness, in this process. */
function controllerOn(made, { mode = "silent", github = {}, io = {} } = {}) {
  const facts = { nextAction: "run_draft_gate", ...github };
  const env = { ...TERMINAL, FAKE_MODE: mode };
  const readState = async () => ({ nextAction: facts.nextAction });
  const readPr = async () => ({ state: "OPEN", baseRefName: "main", headRefOid: "a".repeat(40), headRefName: "feature", closingIssuesReferences: [], body: "" });
  const signals = new EventEmitter();
  const deps = () => ({
    loop: { commands, claudeBin: made.claudeBin, env, readState, readPr, worktreeOf: () => made.root },
    merge: { env, readState, readPr, worktreeOf: () => made.root, commands: {} },
  });
  let log = "";
  const previous = process.exitCode;
  let out = "";
  const done = runCli(["run"], { cwd: made.root, env, platform: "darwin", signals, deps, passMs: 20, stdout: { write: (chunk) => { out += chunk; } }, stderr: { write: (chunk) => { log += chunk; } }, ...io })
    .then(() => { process.exitCode = previous ?? 0; return JSON.parse(out); });
  onCleanup(async () => { signals.emit("SIGINT"); signals.emit("SIGINT"); await done; });
  return { done, signals, facts, log: () => log };
}

const row = async (made) => (await call(made.root, ["status"])).json.targets[0];

test("another platform than macOS refuses `run` before a lock or a claim, and names the platform and the manual run", async () => {
  const made = checkout();
  made.controller.release();
  const before = existsSync(path.join(made.root, ".pi/controller/controller.db"));
  const refused = await call(made.root, ["run"], { platform: "linux" });
  assert.deepEqual([refused.code, refused.json.error, before], [1, "unsupported_platform", true]);
  assert.match(refused.json.message, /not on linux/);
  assert.match(refused.json.recovery, /run the lane by hand/);
});

test("`controller run` as a process refuses with the platform first, and on macOS with the harness session", () => {
  const made = site();
  const result = spawnSync("node", [path.join(ROOT, "cli/index.mjs"), "controller", "run"], { cwd: made.root, encoding: "utf8", env: { ...TERMINAL, CLAUDECODE: "1" }, timeout: 60_000 });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(JSON.parse(result.stdout).error, process.platform === "darwin" ? "harness_session" : "unsupported_platform");
});

test("in a harness session `run`, `resume` and `permit` refuse before a write; `start`, `stop`, `withdraw` and `status` work", async () => {
  const made = site({ lock: true });
  assert.equal(made.store.controllerClaim(PR, { runId: "seed" }).ok, true);
  for (const marker of SESSIONS) {
    const env = { ...TERMINAL, ...marker };
    for (const argv of [["run"], ["resume"], ["resume", "--pr", "7"], ["permit", "--pr", "7", "--base", "main", "--approved-by", "human"]]) {
      const refused = await call(made.root, argv, { env });
      assert.deepEqual([refused.code, refused.json.error], [1, "harness_session"], `${JSON.stringify(marker)} ${argv[0]}`);
      assert.match(refused.json.recovery, /in a terminal/);
    }
  }
  assert.deepEqual([made.store.mergePermissions(), made.store.takeRequests()], [[], []]);
  const env = { ...TERMINAL, CLAUDECODE: "1" };
  assert.equal(made.store.grantMerge(PR, { base: "main", approvedBy: "human" }).ok, true);
  assert.equal((await call(made.root, ["withdraw", "--pr", "7"], { env })).json.ok, true);
  assert.deepEqual(made.store.mergePermissions(), []);
  assert.equal((await call(made.root, ["start", "--issue", "5"], { env })).json.ok, true);
  made.store.beginRun(PR, { runId: "live", worktree: made.root, linkedIssue: null, startCommit: "a", clean: true });
  assert.equal((await call(made.root, ["stop", "--pr", "7"], { env })).json.ok, true);
  assert.deepEqual(made.store.takeRequests(), [{ action: "start", target: { repo: "o/r", issue: 5 } }, { action: "stop", target: PR }]);
  assert.equal((await call(made.root, ["status"], { env })).json.controller, "running");
});

test("`start`, `resume` and `stop` refuse without a controller and name `run`; a new controller drops old requests and texts", async () => {
  const made = site();
  for (const argv of [["start", "--pr", "7"], ["resume", "--pr", "7"], ["resume"], ["stop", "--issue", "5"]]) {
    const refused = await call(made.root, argv);
    assert.deepEqual([refused.code, refused.json.error], [1, "no_controller"], argv.join(" "));
    assert.match(refused.json.recovery, /dev-loops controller run/);
  }
  made.store.addRequest({ action: "start", target: PR });
  made.store.saveWaits([{ repo: "o/r", issue: null, pr: 7, name: "parked", message: "old" }]);
  const next = startController(made.root);
  onCleanup(() => next.release());
  assert.deepEqual([next.store.takeRequests(), next.store.waitTexts()], [[], []]);
  assert.equal((await call(made.root, ["stop", "--pr", "7"])).json.error, "no_run");
});

test("a wrong call is refused with the usage as recovery", async () => {
  const made = site();
  for (const [argv, message] of [
    [[], /one subcommand/],
    [["restart"], /one subcommand/],
    [["run", "--pr", "7"], /takes no --pr/],
    [["start"], /needs --issue or --pr/],
    [["start", "--pr", "7", "--issue", "5"], /one of --issue and --pr/],
    [["permit", "--pr", "7"], /needs --pr, --base and --approved-by/],
    [["withdraw"], /needs --pr/],
  ]) {
    const refused = await call(made.root, argv);
    assert.equal(refused.code, 1, argv.join(" "));
    assert.match(refused.text, message, argv.join(" "));
    assert.match(refused.text, /--help/, argv.join(" "));
  }
});

test("status names for each wait who must act and the next command", async () => {
  const made = site({ lock: true });
  assert.equal(made.store.controllerClaim(PR, { runId: "seed" }).ok, true);
  assert.equal(made.store.handoff(PR, { runId: "seed" }).ok, true);
  const rows = [
    ["wait_for_ci", "controller", "status"],
    ["wait_for_copilot_review", "controller", "status"],
    ["parked", "controller", "status"],
    ["run_active", "controller", "status"],
    ["unconfirmed_run", "operator", "resume --pr 7"],
    ["open_questions", "operator", "resume --pr 7"],
    ["pre_pr_handback", "operator", "resume --pr 7"],
    ["coordinator_not_started", "operator", "resume --pr 7"],
    ["start_failed", "operator", "resume --pr 7"],
    ["repeated_run", "operator", "resume --pr 7"],
    ["run_failed", "operator", "run"],
    ["coordinator_required", "operator", "resume --pr 7"],
    ["ci_failed", "operator", "resume --pr 7"],
    ["base_changed", "operator", "resume --pr 7"],
    ["refresh_refused", "operator", "resume --pr 7"],
    ["merge_refused", "operator", "resume --pr 7"],
    ["merge_unknown", "operator", "resume --pr 7"],
    ["after_merge_unproven", "operator", "resume --pr 7"],
    ["push_unknown", "operator", "resume --pr 7"],
    ["read_failed", "operator", "resume --pr 7"],
    ["report_blocked", "operator", "resume --pr 7"],
    ["await_final_human_approval", "operator", "permit --pr 7 --base <branch> --approved-by <login>"],
    ["declare_merge_ready", "operator", "permit --pr 7 --base <branch> --approved-by <login>"],
  ];
  for (const [name, mustAct, next] of rows) {
    made.store.saveWaits([{ repo: "o/r", issue: null, pr: 7, name, message: `why ${name}` }]);
    const target = await row(made);
    assert.deepEqual([target.mustAct, target.next, target.waits], [mustAct, `dev-loops controller ${next}`, [{ name, message: `why ${name}` }]], name);
  }
  made.store.grantMerge(PR, { base: "main", approvedBy: "human" });
  const permitted = await row(made);
  assert.deepEqual([permitted.permission, permitted.next], [{ base: "main", approvedBy: "human" }, "dev-loops controller withdraw --pr 7"]);
});

test("`run` takes requests: a crash waits in status, `resume` starts one new run, `stop` waits again", async () => {
  const made = site();
  const first = controllerOn(made);
  await until(async () => (await call(made.root, ["status"])).json.controller === "running");
  assert.equal((await call(made.root, ["start", "--pr", "7"])).json.ok, true);
  const crashed = await until(async () => {
    const target = await row(made);
    return target?.waits.some((wait) => wait.name === "unconfirmed_run") ? target : null;
  });
  assert.deepEqual([crashed.mustAct, crashed.running, crashed.lastResult.result, crashed.next], ["operator", null, "crashed", "dev-loops controller resume --pr 7"]);
  assert.equal(made.store.runs().length, 1, "no automatic restart");

  // The next action is a wait, and the confirmation starts one run all the same.
  first.facts.nextAction = "wait_for_ci";
  assert.equal((await call(made.root, ["resume", "--pr", "7"])).json.ok, true);
  await until(() => made.store.runs().length === 2 && made.store.pendingRuns().length === 1 && made.store.pendingRuns()[0].runId !== crashed.lastResult.runId);
  first.signals.emit("SIGINT");
  assert.deepEqual(await first.done, { ok: true, stopped: "wait" });

  // A new controller reads the same database; its coordinator runs until `stop`.
  const second = controllerOn(made, { mode: "sleep" });
  await until(async () => (await call(made.root, ["status"])).json.controller === "running");
  assert.equal((await call(made.root, ["resume", "--pr", "7"])).json.ok, true);
  const running = await until(async () => {
    const target = await row(made);
    return target.running ? target : null;
  });
  assert.deepEqual([running.mustAct, running.next], ["coordinator", "dev-loops controller stop --pr 7"]);
  assert.equal((await call(made.root, ["stop", "--pr", "7"])).json.ok, true);
  await until(() => made.store.pendingRuns()[0]?.result === "stopped");
  assert.equal(made.store.runs().length, 3);
  second.signals.emit("SIGTERM");
  await second.done;
  const stopped = await row(made);
  assert.deepEqual([stopped.mustAct, stopped.next, stopped.waits.map((wait) => wait.name)], ["operator", "dev-loops controller run", ["unconfirmed_run"]]);
}, 120_000);

test("the first signal waits for the coordinator, the second one stops it", async () => {
  const made = site();
  const { signals, done, log } = controllerOn(made, { mode: "sleep" });
  await until(async () => (await call(made.root, ["status"])).json.controller === "running");
  await call(made.root, ["start", "--pr", "7"]);
  await until(() => made.store.runs().length === 1);
  signals.emit("SIGINT");
  assert.match(log(), /Press Ctrl-C again/);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(made.store.runs()[0].endedAt, null);
  signals.emit("SIGINT");
  assert.deepEqual(await done, { ok: true, stopped: "stop" });
  assert.equal(made.store.runs()[0].result, "stopped");
}, 60_000);

test("a new claim database starts nothing until `resume` without a target confirms it", async () => {
  const made = site();
  execFileSync("rm", [path.join(made.root, ".pi/controller/controller.db")]);
  const { log } = controllerOn(made);
  await until(() => log().includes("no pull request starts yet"));
  assert.match((await call(made.root, ["status"])).json.notice, /controller resume/);
  assert.equal((await call(made.root, ["resume"])).json.ok, true);
  assert.equal((await call(made.root, ["status"])).json.notice, undefined);
}, 60_000);

test("the CLI routes `controller status` in this process", async () => {
  const made = site();
  let out = "";
  assert.equal(await cli({ argv: ["controller", "status"], cwd: made.root, env: TERMINAL, stdout: { write: (chunk) => { out += chunk; } }, stderr: { write: () => {} } }), 0);
  assert.equal(JSON.parse(out).controller, "stopped");
});
