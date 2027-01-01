import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "bun:test";
import { INSIDE_PI_ENV } from "@dev-loops/core/harness";
import { GATE_ACTION_TRAITS } from "@dev-loops/core/loop/gate-actions";
import { NATIVE_PI_SESSION_MARKER } from "@dev-loops/core/loop/run-context";
import { runCli as cli } from "../../cli/index.mjs";
import { liveDeps, runCli } from "../../scripts/controller/commands.mts";
import { startController } from "../../scripts/controller/store.mts";
import { removeGhBridge } from "../_github-fake.mjs";
import { runIdFreeEnv, useGhBridge } from "../_helpers.mjs";
import { checkout, commands, onCleanup } from "./_harness.mjs";

const PR = { repo: "o/r", pr: 7 };
const ROOT = path.resolve(import.meta.dirname, "../..");
/** A terminal: no marker of a harness session. */
const TERMINAL = Object.fromEntries(Object.entries(runIdFreeEnv()).filter(([name]) => !["CLAUDECODE", "CODEX_THREAD_ID", NATIVE_PI_SESSION_MARKER, ...Object.keys(INSIDE_PI_ENV)].includes(name)));
const SESSIONS = [{ CLAUDECODE: "1" }, { CODEX_THREAD_ID: "t" }, { [NATIVE_PI_SESSION_MARKER]: "p" }, ...Object.entries(INSIDE_PI_ENV).map(([name, value]) => ({ [name]: value }))];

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
function controllerOn(made, { mode = "silent", github = {}, io = {}, worktreeOf = () => made.root } = {}) {
  const facts = { nextAction: "run_draft_gate", ...github };
  const env = { ...TERMINAL, FAKE_MODE: mode };
  const readState = async (target) => { facts.onRead?.(); return { nextAction: facts.byPr?.[target.pr] ?? facts.nextAction }; };
  const readPr = async () => ({ state: "OPEN", baseRefName: "main", headRefOid: "a".repeat(40), headRefName: "feature", closingIssuesReferences: [], body: "" });
  const signals = new EventEmitter();
  const deps = () => ({
    loop: { commands, claudeBin: made.claudeBin, env, readState, readPr, worktreeOf },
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
  rmSync(path.join(made.root, ".pi"), { recursive: true });
  const refused = await call(made.root, ["run"], { platform: "linux" });
  assert.deepEqual([refused.code, refused.json.error, existsSync(path.join(made.root, ".pi/controller"))], [1, "unsupported_platform", false]);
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
  // A terminal-only command stays in the form for a terminal.
  made.store.saveWaits([{ repo: "o/r", issue: null, pr: 7, name: "open_questions", message: "why" }]);
  assert.equal((await call(made.root, ["status"], { env })).json.targets[0].next, "dev-loops controller resume --pr 7");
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
    [["toString"], /one subcommand/],
    [["constructor"], /one subcommand/],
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
    ["coordinator_required", "operator", "status"],
    ["ci_failed", "operator", "status"],
    ["base_changed", "operator", "permit --pr 7 --base <branch> --approved-by <login>"],
    ["refresh_refused", "operator", "status"],
    ["merge_refused", "operator", "status"],
    ["merge_unknown", "operator", "resume --pr 7"],
    ["active_run_exists", "operator", "start --pr 7"],
    ["after_merge_unproven", "operator", "resume --pr 7"],
    ["push_unknown", "operator", "status"],
    ["rerun_unknown", "operator", "status"],
    ["read_failed", "operator", "status"],
    ["several_closing_issues", "operator", "status"],
    ["report_blocked", "operator", "status"],
    ["not_managed", "operator", "start --pr 7"],
    ["no_run", "operator", "status"],
    ["unconfirmed_runs", "operator", "resume"],
    ["await_final_human_approval", "operator", "permit --pr 7 --base <branch> --approved-by <login>"],
    ["declare_merge_ready", "operator", "permit --pr 7 --base <branch> --approved-by <login>"],
    ["stale_base", "operator", "permit --pr 7 --base <branch> --approved-by <login>"],
    ["resolve_merge_conflicts", "operator", "status"],
    ["nothing_to_confirm", "operator", "resume --pr 7"],
    ["controller_stopping", "operator", "status"],
    ["request_failed", "operator", "status"],
    ["not_started", "operator", "status"],
    ["login_missing", "operator", "resume"],
    ["quota_used_up", "operator", "resume"],
  ];
  // Each other next action that the loop can wait on, so a new one gets a row here.
  for (const action of Object.keys(GATE_ACTION_TRAITS)) {
    if (action !== "report_done" && !GATE_ACTION_TRAITS[action].routine && !rows.some(([name]) => name === action)) rows.push([action, "operator", "status"]);
  }
  for (const [name, mustAct, next] of rows) {
    made.store.saveWaits([{ repo: "o/r", issue: null, pr: 7, name, message: `why ${name}` }]);
    const target = await row(made);
    assert.deepEqual([target.mustAct, target.next, target.waits], [mustAct, `dev-loops controller ${next}`, [{ name, message: `why ${name}` }]], name);
  }
  made.store.grantMerge(PR, { base: "main", approvedBy: "human" });
  for (const name of ["await_final_human_approval", "declare_merge_ready", "stale_base"]) {
    made.store.saveWaits([{ repo: "o/r", issue: null, pr: 7, name, message: "ready" }]);
    const permitted = await row(made);
    assert.deepEqual([permitted.permission, permitted.mustAct, permitted.next], [{ base: "main", approvedBy: "human" }, "controller", "dev-loops controller withdraw --pr 7"], name);
  }
  // With a permission the controller repeats the merge itself.
  made.store.saveWaits([{ repo: "o/r", issue: null, pr: 7, name: "merge_unknown", message: "no answer" }]);
  const unclear = await row(made);
  assert.deepEqual([unclear.mustAct, unclear.next], ["controller", "dev-loops controller status"]);
  // Two open merges of one repository can block each other, and another wait still needs the operator.
  for (const [other, mustAct] of [
    [{ repo: "o/r", pr: 8, name: "merge_unknown" }, "operator"],
    [{ repo: "o/s", pr: 8, name: "merge_unknown" }, "controller"],
    [{ repo: "o/r", pr: 7, name: "merge_refused" }, "operator"],
  ]) {
    made.store.saveWaits([{ repo: "o/r", issue: null, pr: 7, name: "merge_unknown", message: "no answer" }, { issue: null, message: "other", ...other }]);
    assert.equal((await row(made)).mustAct, mustAct, `${other.repo} ${other.name}`);
  }
  // The failed run has no recorded end, so it still reads as running.
  assert.equal(made.store.beginRun(PR, { runId: "open", worktree: made.root, linkedIssue: null, startCommit: "a", clean: true }).ok, true);
  made.store.saveWaits([{ repo: "o/r", issue: null, pr: 7, name: "run_failed", message: "no end" }]);
  const failed = await row(made);
  assert.deepEqual([failed.running, failed.mustAct, failed.next], ["open", "operator", "dev-loops controller run"]);
  // After a shutdown the texts stay, and each wait needs the controller first.
  made.controller.release();
  for (const [name] of rows) {
    made.store.saveWaits([{ repo: "o/r", issue: null, pr: 7, name, message: "left" }]);
    const target = await row(made);
    assert.deepEqual([target.mustAct, target.next], ["operator", "dev-loops controller run"], name);
  }
});

test("a pull request that the run of its linked issue blocks names `resume` for that issue", async () => {
  const made = site({ lock: true });
  assert.equal(made.store.controllerClaim(PR, { runId: "seed" }).ok, true);
  assert.equal(made.store.handoff(PR, { runId: "seed" }).ok, true);
  assert.equal(made.store.beginRun({ repo: "o/r", issue: 5 }, { runId: "of-issue", worktree: made.root, linkedIssue: null, startCommit: "a", clean: true }).ok, true);
  made.store.endRun("of-issue", "crashed");
  made.store.saveWaits([{ repo: "o/r", issue: null, pr: 7, name: "unconfirmed_run", message: made.store.pendingRuns()[0].message }]);
  const { targets } = (await call(made.root, ["status"])).json;
  assert.equal(targets.find((target) => target.pr === 7).next, "dev-loops controller resume --issue 5");
});

test("an upper-case origin names the same repository", async () => {
  const made = site({ lock: true });
  made.git("remote", "set-url", "origin", "https://github.com/O/R.git");
  assert.equal(made.store.beginRun(PR, { runId: "live", worktree: made.root, linkedIssue: null, startCommit: "a", clean: true }).ok, true);
  assert.equal((await call(made.root, ["stop", "--pr", "7"])).json.ok, true);
});

test("`resume` confirms only the run that waited when the operator gave it", async () => {
  const made = site({ lock: true });
  assert.equal(made.store.beginRun(PR, { runId: "late", worktree: made.root, linkedIssue: null, startCommit: "a", clean: true }).ok, true);
  await call(made.root, ["resume", "--pr", "7"]);
  made.store.endRun("late", "crashed");
  await call(made.root, ["resume", "--pr", "7"]);
  assert.deepEqual(made.store.takeRequests().map((request) => request.runId), [null, "late"]);
});

test("the recovery of a harness refusal repeats the flags, quoted for a shell", async () => {
  const made = site();
  const env = { ...TERMINAL, CLAUDECODE: "1" };
  assert.match((await call(made.root, ["resume", "--pr", "7"], { env })).json.recovery, /`dev-loops controller resume --pr 7`/);
  const { recovery } = (await call(made.root, ["permit", "--pr", "7", "--base", "x; rm y", "--approved-by", "human"], { env })).json;
  assert.match(recovery, /`dev-loops controller permit --pr 7 --base 'x; rm y' --approved-by human`/);
});

test("`resume` releases the writes that were open when the operator gave it, also without a claim", async () => {
  const made = site();
  controllerOn(made);
  await until(async () => (await call(made.root, ["status"])).json.controller === "running");
  const write = (head) => made.store.beginWrite({ ...PR, base: "main", kind: "after_merge", head });
  write("a");
  // The controller runs in this process, so it takes the request only after the second write began.
  made.store.addRequest({ action: "resume", target: PR });
  const later = write("b");
  await until(() => made.store.openWrites().length === 1);
  assert.deepEqual(made.store.openWrites().map((entry) => entry.id), [later]);
  await call(made.root, ["resume", "--pr", "7"]);
  await until(() => made.store.openWrites().length === 0);
  assert.deepEqual(made.store.runs(), []);
}, 60_000);

test("a merged pull request gets no new worktree for a read, and a broken settings file stops the board order", async () => {
  const made = site();
  const view = { state: "MERGED", headRefName: "gone", baseRefName: "main", headRefOid: "a".repeat(40), closingIssuesReferences: [], body: "" };
  useGhBridge(async () => ({ code: 0, stdout: JSON.stringify(view), stderr: "" }));
  onCleanup(removeGhBridge);
  const env = { ...TERMINAL, GH_TOKEN: "test" };
  assert.equal(await liveDeps(made.root, env).loop.worktreeOf(PR, true), made.root);
  // For a run it asks for a lane worktree. Without a reachable origin that fails, and never answers with the checkout.
  made.git("remote", "set-url", "origin", path.join(made.root, "no-origin"));
  assert.notEqual(await liveDeps(made.root, env).loop.worktreeOf(PR).catch(() => "refused"), made.root);
  for (const broken of ["queue: [", "tracker: foo\n"]) {
    writeFileSync(path.join(made.root, ".devloops"), broken);
    await assert.rejects(liveDeps(made.root, env).merge.boardOrder("o/r"), (error) => /settings cannot be read/.test(error.message) && /^operator: /.test(error.recovery), broken);
  }
});

test("while it stops, the controller carries out `stop` and refuses each other request", async () => {
  const made = site();
  const { signals, done, facts, log } = controllerOn(made, { mode: "sleep" });
  await until(async () => (await call(made.root, ["status"])).json.controller === "running");
  await call(made.root, ["start", "--pr", "7"]);
  await until(() => made.store.runs().length === 1);
  // Two waits for the operator, and the first signal during the state read of one: that pass ends with a part of them.
  facts.byPr = { 8: "resolve_merge_conflicts", 9: "resolve_merge_conflicts" };
  for (const pr of ["8", "9"]) await call(made.root, ["start", "--pr", pr]);
  const held = async () => (await call(made.root, ["status"])).json.targets.filter((target) => target.pr > 7 && target.waits.length > 0);
  await until(async () => (await held()).length === 2);
  facts.onRead = () => { facts.onRead = null; signals.emit("SIGINT"); };
  await until(() => log().includes("Press Ctrl-C again"));
  await call(made.root, ["start", "--issue", "5"]);
  await until(() => log().includes("controller_stopping"));
  assert.deepEqual((await held()).filter((target) => target.pr).map((target) => [target.pr, target.mustAct, target.waits[0].name]).sort(),
    [[8, "operator", "resolve_merge_conflicts"], [9, "operator", "resolve_merge_conflicts"]]);
  const refused = (await call(made.root, ["status"])).json.targets.find((target) => target.issue === 5);
  assert.deepEqual(refused.waits.map((wait) => wait.name), ["controller_stopping"]);
  assert.match(refused.waits[0].message, /controller run`, then repeat/);
  assert.equal((await call(made.root, ["stop", "--pr", "7"])).json.ok, true);
  assert.deepEqual(await done, { ok: true, stopped: "wait" });
  assert.equal(made.store.runs()[0].result, "stopped");
}, 60_000);

test("a request that fails is a wait of its target, and the next one of its batch still runs", async () => {
  const made = site();
  // A long pass interval, so the wait of the request is still there when the case reads it.
  controllerOn(made, { io: { passMs: 10_000 } });
  await until(async () => (await call(made.root, ["status"])).json.controller === "running");
  const db = new DatabaseSync(path.join(made.root, ".pi/controller/controller.db"));
  db.exec("INSERT INTO claims (repo, pr, kind) VALUES ('o/r', 9, 'bogus')");
  db.close();
  made.store.addRequest({ action: "start", target: { repo: "o/r", pr: 9 } });
  made.store.addRequest({ action: "start", target: PR });
  // Two repositories with one number keep one wait each.
  for (const repo of ["o/r", "o/s"]) made.store.addRequest({ action: "stop", target: { repo, pr: 8 } });
  await until(() => made.store.runs().length === 1);
  const stops = await until(async () => {
    const targets = (await call(made.root, ["status"])).json.targets.filter((target) => target.pr === 8);
    return targets.length > 0 && targets;
  });
  assert.deepEqual(stops.map((target) => [target.repo, target.waits[0].name]), [["o/r", "no_run"], ["o/s", "no_run"]]);
  const failed = await until(async () => (await call(made.root, ["status"])).json.targets.find((target) => target.pr === 9));
  assert.deepEqual([failed.waits.map((wait) => wait.name), failed.next], [["request_failed"], "dev-loops controller status"]);
  assert.match(failed.waits[0].message, /corrupt/);
}, 60_000);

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

  // A question that comes back after the first signal is still in `status`.
  const next = controllerOn(made, { mode: "late_question" });
  await until(async () => (await call(made.root, ["status"])).json.controller === "running");
  await call(made.root, ["resume", "--pr", "7"]);
  await until(() => made.store.runs().length === 2);
  await until(async () => (await row(made)).waits.length === 0);
  next.signals.emit("SIGINT");
  writeFileSync(path.join(made.root, "release"), "");
  assert.deepEqual(await next.done, { ok: true, stopped: "wait" });
  const asked = await row(made);
  assert.deepEqual([asked.mustAct, asked.waits.map((wait) => wait.name)], ["operator", ["open_questions"]]);
  assert.match(asked.waits[0].message, /Which store/);
}, 60_000);

test("a new claim database starts nothing until `resume` without a target confirms it", async () => {
  const made = site();
  execFileSync("rm", [path.join(made.root, ".pi/controller/controller.db")]);
  // A long pass interval, so the wait of the request is still there when the case reads it.
  const { log } = controllerOn(made, { io: { passMs: 10_000 } });
  await until(() => log().includes("no pull request starts yet"));
  assert.match((await call(made.root, ["status"])).json.notice, /controller resume/);
  await call(made.root, ["start", "--pr", "7"]);
  const refused = await until(() => row(made));
  assert.deepEqual([refused.waits[0].name, refused.next], ["unconfirmed_runs", "dev-loops controller resume"]);
  assert.equal((await call(made.root, ["resume"])).json.ok, true);
  assert.equal((await call(made.root, ["status"])).json.notice, undefined);
  await call(made.root, ["start", "--pr", "7"]);
  await until(() => made.store.runs().length === 1);
}, 60_000);

/** Two pull requests, each in its own worktree, whose runs end together for a used-up quota. */
async function twoQuotaWaits() {
  const made = site();
  const dirs = Object.fromEntries([7, 8, 9].map((pr) => {
    const dir = path.join(made.root, `tmp/lane-${pr}`);
    made.git("worktree", "add", "-q", "--detach", dir);
    return [pr, dir];
  }));
  const options = { mode: "late_quota", worktreeOf: (target) => dirs[target.pr] };
  const controller = controllerOn(made, options);
  await until(async () => (await call(made.root, ["status"])).json.controller === "running");
  for (const pr of ["7", "8"]) await call(made.root, ["start", "--pr", pr]);
  await until(() => made.store.runs().length === 2);
  const release = (end) => { for (const dir of Object.values(dirs)) end(path.join(dir, "release")); };
  release((file) => writeFileSync(file, ""));
  const targets = async () => (await call(made.root, ["status"])).json.targets;
  const waiting = (count) => until(async () => {
    const list = await targets();
    return list.filter((target) => target.waits[0]?.name === "quota_used_up").length === count && list;
  });
  await waiting(2);
  return { made, controller, options, release, targets, waiting };
}
const runsOf = (made) => made.store.runs().map((run) => run.pr).sort();

test("a used-up quota of two runs starts no third run, and one `resume` releases both", async () => {
  const { made, release, waiting } = await twoQuotaWaits();
  await call(made.root, ["start", "--pr", "9"]);
  const list = await waiting(3);
  assert.deepEqual(list.map((target) => [target.mustAct, target.next]), Array(3).fill(["operator", "dev-loops controller resume"]));
  assert.match(list[0].waits[0].message, /quota of Claude Code is used up\. It resets at 2027-01-01T16:00:00\.000Z/);
  assert.match(list[0].waits[0].message, /Run ctl-\S+ \(start commit [0-9a-f]{40}, worktree [^)]*lane-7\)/);
  assert.deepEqual(runsOf(made), [7, 8]);
  const write = made.store.beginWrite({ ...PR, base: "main", kind: "merge", head: "a".repeat(40) });
  assert.equal(made.store.grantMerge(PR, { base: "main", approvedBy: "human" }).ok, true);
  release((file) => rmSync(file));
  assert.match((await call(made.root, ["resume"])).json.message, /confirmation requested for runs that waited for a login or a quota: 2\. The controller takes these requests; `status` shows the result\./i);
  // One new run for each confirmed one, and the other target starts once the wait has ended.
  await until(() => made.store.runs().length === 5);
  assert.deepEqual([runsOf(made), made.store.pendingRuns()], [[7, 7, 8, 8, 9], []]);
  // A plain `resume` confirms runs only.
  assert.deepEqual([made.store.openWrites().map((row) => row.id), made.store.mergePermissions().length], [[write], 1]);
}, 120_000);

test("a restart of the controller forgets the quota wait: the runs stay unconfirmed and other starts are open", async () => {
  const { made, controller, options, targets } = await twoQuotaWaits();
  controller.signals.emit("SIGINT");
  await controller.done;
  controllerOn(made, options);
  await until(async () => (await call(made.root, ["status"])).json.controller === "running");
  await call(made.root, ["start", "--pr", "9"]);
  await until(() => made.store.runs().length === 3);
  const names = await until(async () => {
    const list = (await targets()).filter((target) => target.pr !== 9);
    return list.every((target) => target.waits.length > 0) && list.map((target) => target.waits[0].name);
  });
  assert.deepEqual(names, ["unconfirmed_run", "unconfirmed_run"]);
}, 120_000);

test("the CLI routes `controller status` in this process", async () => {
  const made = site();
  let out = "";
  assert.equal(await cli({ argv: ["controller", "status"], cwd: made.root, env: TERMINAL, stdout: { write: (chunk) => { out += chunk; } }, stderr: { write: () => {} } }), 0);
  assert.equal(JSON.parse(out).controller, "stopped");
});
