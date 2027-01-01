import assert from "node:assert/strict";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "bun:test";
import { startController } from "../../scripts/controller/store.mts";
import { startCoordinatorRun } from "../../scripts/controller/coordinator-run.mts";
import { checkout, commands, onCleanup } from "./_harness.mjs";

const ISSUE = { repo: "o/r", issue: 5 };
const PR = { repo: "o/r", pr: 7 };
const { emitWorkOrder, checkHandback } = commands;

/** The state after every end without a packet: it waits, nothing starts, and one confirmation starts one run. */
async function waitsForOneConfirmation({ store, start }, target, runId, result) {
  const [waiting, ...more] = store.pendingRuns();
  assert.deepEqual([waiting.runId, waiting.result, more.length], [runId, result, 0]);
  assert.match(waiting.message, new RegExp(`Run ${runId} .*start commit [0-9a-f]{40}.*can still work.*\`resume\``));
  assert.match(waiting.recovery, /^operator: .*`resume`/);
  const refused = await start(target);
  assert.equal(refused.error, "unconfirmed_run");
  assert.match(refused.message, new RegExp(runId));
  assert.equal((await start(target, "ok", { resumes: "ctl-other" })).error, "nothing_to_confirm");
  const next = await start(target, "ok", { resumes: runId });
  assert.equal(next.ok, true);
  assert.equal((await start(target, "ok", { resumes: runId })).error, "nothing_to_confirm", "a second confirmation");
  assert.equal((await start(target)).error, "run_active");
  assert.equal((await next.done).result, "handback");
  assert.deepEqual(store.pendingRuns(), []);
}

test("a valid packet ends the run, binds the pull request of an issue run and needs no confirmation", async () => {
  const { store, start, seen } = checkout();
  const first = await start(ISSUE);
  const outcome = await first.done;
  assert.deepEqual([outcome.ok, outcome.result, outcome.packet.pr], [true, "handback", 7], outcome.message);
  assert.deepEqual(store.read(PR), store.read(ISSUE));
  assert.equal(store.read(PR).activeRun, null, "the controller claim stays held without a run");
  assert.deepEqual((await first.stop()).result, "handback", "stop after the end changes nothing");
  const { args, runId, interrupted, template } = seen();
  assert.equal(runId, first.runId);
  assert.equal(statSync(path.join(store.dir, "runs", `${first.runId}.log`)).mode & 0o777, 0o600);
  assert.equal(interrupted, null);
  assert.equal(args[args.indexOf("--agent") + 1], "dev-loops:dev-loop");
  assert.ok(!args.includes("--bare"));
  assert.match(template, /Join every worker with a blocking call/);
  assert.match(template, /handback-packet: /);
  // The pull request now belongs to the claim of the issue, and a new run starts without a confirmation.
  const second = await start(PR, "wrapped", {}, { FAKE_NEXT: "report_blocked" });
  assert.equal((await second.done).packet.nextAction, "report_blocked");
}, 60_000);

test("a coordinator that ends without a valid packet is a crash", async () => {
  for (const mode of ["silent", "error", "worker"]) {
    const site = checkout();
    const run = await site.start(PR, mode);
    const outcome = await run.done;
    assert.deepEqual([outcome.ok, outcome.result], [false, "crashed"], mode);
    assert.equal(process.exitCode ?? 0, 0, "a refused packet leaves the exit code of the controller");
    assert.match(outcome.message, /can still work.*`resume`.*Cause: /s, mode);
    assert.equal(site.store.read(PR).activeRun.runId, run.runId, "the claim still names the run");
    await waitsForOneConfirmation(site, PR, run.runId, "crashed");
  }
}, 120_000);

test("an end for a missing login or a used-up quota names its cause, and another error names none", async () => {
  for (const [mode, name, detail] of [
    ["login", "login_missing", "The login of Claude Code is missing."],
    ["login_text", "login_missing", "The login of Claude Code is missing."],
    ["quota", "quota_used_up", "The quota of Claude Code is used up. It resets at 2027-01-01T16:00:00.000Z."],
    ["quota_no_reset", "quota_used_up", "The quota of Claude Code is used up. Claude Code named no reset time."],
    ["quota_overage_rejected", "quota_used_up", "The quota of Claude Code is used up. It resets at 2027-01-01T16:00:00.000Z."],
    // Extra usage covers these rejections, so the later error is a server throttle.
    ["overage_allowed"],
    ["overage_warning"],
    ["throttle"],
  ]) {
    const site = checkout();
    const outcome = await (await site.start(PR, mode)).done;
    assert.deepEqual([outcome.result, outcome.cause], ["crashed", name && { name, detail }], mode);
    assert.equal(site.store.pendingRuns().length, 1, mode);
  }
}, 60_000);

test("stop ends the process of the run, and the pull request waits for the confirmation", async () => {
  const site = checkout();
  writeFileSync(path.join(site.root, "open-work"), "x");
  const run = await site.start(PR, "sleep");
  assert.equal((await run.stop()).result, "stopped");
  assert.match(site.store.pendingRuns()[0].message, /was stopped.*uncommitted changes/);
  await waitsForOneConfirmation(site, PR, run.runId, "stopped");
  assert.equal(site.seen().interrupted, `${site.git("rev-parse", "HEAD")} uncommitted`);
}, 60_000);

test("a controller that finds a run without an end never adopts it", async () => {
  const site = checkout();
  // A killed controller or a restarted host leaves exactly this row.
  assert.equal(site.store.beginRun(PR, { runId: "ctl-dead", worktree: site.root, linkedIssue: null, startCommit: site.git("rev-parse", "HEAD"), clean: true }).ok, true);
  site.controller.release();
  const next = startController(site.root);
  onCleanup(() => next.release());
  assert.match(next.store.pendingRuns()[0].message, /no recorded end/);
  await waitsForOneConfirmation(site, PR, "ctl-dead", "interrupted");
}, 60_000);

test("a run that waits also blocks its pull request after a drop of the claim", async () => {
  const { root, store } = checkout();
  const begin = (target, runId, worktree = path.join(root, "bin"), linkedIssue = null) => store.beginRun(target, { runId, worktree, linkedIssue, startCommit: "b".repeat(40), clean: true });
  const issue = (number) => ({ repo: "o/r", issue: number });
  const pr = (number) => ({ repo: "o/r", pr: number });
  const bind = (I, P, runId) => assert.equal(store.bindPr(issue(I), P, { runId }).ok, true);
  const handoff = (I, runId) => assert.equal(store.handoff(issue(I), { runId }).ok, true);
  /** A first run of issue I opens PR P and hands back, so the claim of I covers P. */
  const cover = (I, P, id) => {
    assert.equal(begin(issue(I), id).ok, true);
    bind(I, P, id);
    handoff(I, id);
    store.endRun(id, "handback");
  };
  // Each row has issue I, PR P of its claim and another PR Q. `run` leaves the earlier run `id` without an end.
  // A start is [target, linked issue]. It runs in another worktree, so only the target of the earlier run can block it.
  const rows = {
    "issue run, claim without PR": {
      run: (I, P, Q, id, dir) => begin(issue(I), id, dir),
      blocked: (I, P, Q) => [[issue(I)], [pr(Q), I]],
      free: (I, P, Q) => [[pr(Q)]],
    },
    "second issue run, claim with PR": {
      run: (I, P, Q, id, dir) => { cover(I, P, `${id}0`); return begin(issue(I), id, dir); },
      blocked: (I, P, Q) => [[issue(I)], [pr(P)], [pr(Q), I]],
      free: (I, P, Q) => [[pr(Q)]],
    },
    "issue run that bound its PR": {
      run: (I, P, Q, id, dir) => { begin(issue(I), id, dir); bind(I, P, id); },
      blocked: (I, P) => [[issue(I)], [pr(P)]],
      free: (I, P, Q) => [[pr(Q), I]],
    },
    "issue run, claim that got its PR without that run": {
      run: (I, P, Q, id, dir) => { begin(issue(I), id, dir); handoff(I, id); store.controllerClaim(issue(I), { runId: `${id}z` }); bind(I, P, `${id}z`); },
      blocked: (I, P, Q) => [[issue(I)], [pr(P)], [pr(Q), I]],
      free: (I, P, Q) => [[pr(Q)]],
    },
    "PR run, claim without PR": {
      run: (I, P, Q, id, dir) => begin(pr(Q), id, dir, I),
      blocked: (I, P, Q) => [[issue(I)], [pr(Q)]],
      free: (I, P) => [[pr(P), I]],
    },
    "PR run of the claim's PR": {
      run: (I, P, Q, id, dir) => { cover(I, P, `${id}0`); return begin(pr(P), id, dir); },
      blocked: (I, P) => [[issue(I)], [pr(P)]],
      free: (I, P, Q) => [[pr(Q), I]],
    },
    "PR run of another PR, claim with PR": {
      run: (I, P, Q, id, dir) => { cover(I, P, `${id}0`); return begin(pr(Q), id, dir, I); },
      blocked: (I, P, Q) => [[issue(I)], [pr(Q)]],
      free: (I, P) => [[pr(P), I]],
    },
    "second issue run, after a drop of the claim": {
      run: (I, P, Q, id, dir) => { cover(I, P, `${id}0`); begin(issue(I), id, dir); handoff(I, id); assert.equal(store.drop(issue(I)).ok, true); },
      blocked: (I, P) => [[issue(I)], [pr(P)]],
      free: (I, P, Q) => [[pr(Q)]],
    },
  };
  for (const [index, [name, row]] of Object.entries(rows).entries()) {
    const numbers = [1, 2, 3].map((offset) => 100 * (index + 1) + offset);
    const id = `r${index}`;
    const dir = path.join(root, id);
    mkdirSync(dir);
    row.run(...numbers, id, dir);
    const check = (error) => {
      for (const [target, linked] of row.blocked(...numbers)) {
        const refused = begin(target, `${id}x`, undefined, linked);
        assert.equal(refused.error, error, `${name}: ${JSON.stringify(target)}`);
        assert.match(refused.message, new RegExp(`Run ${id} of `), name);
      }
      assert.equal(begin(pr(9000 + index), `${id}w`, dir).error, error, `${name}: the same worktree`);
    };
    check("run_active");
    store.endRun(id, "crashed");
    check("unconfirmed_run");
    for (const [count, [target, linked]] of row.free(...numbers).entries()) {
      assert.equal(begin(target, `${id}f${count}`, undefined, linked).ok, true, `${name}: ${JSON.stringify(target)}`);
      store.endRun(`${id}f${count}`, "handback");
    }
  }
});

test("a crashed issue run blocks a pull request in its worktree, and only the issue target resumes it", async () => {
  const { store, start } = checkout();
  const run = await start(ISSUE, "untrusted");
  const outcome = await run.done;
  assert.equal(outcome.result, "crashed");
  assert.match(outcome.message, /names no hand-back packet\. .*ignored the permissions\.allow rules/, "an untrusted workspace is named");
  const refused = await start(PR);
  assert.equal(refused.error, "unconfirmed_run");
  assert.match(refused.message, new RegExp(`Run ${run.runId} of issue o/r#5`));
  assert.equal((await start(PR, "ok", { resumes: run.runId })).error, "nothing_to_confirm");
  assert.equal(store.pendingRuns().length, 1);
  assert.equal((await (await start(ISSUE, "ok", { resumes: run.runId })).done).result, "handback");
}, 60_000);

test("a resume whose coordinator does not start keeps the run waiting", async () => {
  const { root, store, start } = checkout();
  const run = await start(PR, "silent");
  await run.done;
  // A resume that another waiting run refuses confirms nothing.
  const other = { runId: "other", worktree: path.join(root, "bin"), linkedIssue: null, startCommit: "b".repeat(40), clean: true };
  assert.equal(store.beginRun({ repo: "o/r", pr: 8 }, other).ok, true);
  store.endRun("other", "crashed");
  const blocked = store.beginRun(PR, { ...other, runId: "c", resumes: run.runId });
  assert.equal(blocked.error, "unconfirmed_run");
  assert.deepEqual(store.pendingRuns().map((entry) => entry.runId), [run.runId, "other"]);
  assert.equal(store.beginRun({ repo: "o/r", pr: 8 }, { ...other, runId: "d", resumes: "other" }).ok, true);
  store.endRun("d", "handback");
  const refused = await start(PR, "ok", { resumes: run.runId, claudeBin: path.join(root, "missing") });
  assert.equal(refused.error, "coordinator_not_started");
  assert.deepEqual(store.pendingRuns().map((entry) => entry.runId), [run.runId]);
}, 60_000);

test("a store error at the start or at the hand-back leaves a crashed run", async () => {
  const site = checkout();
  const broken = (name) => ({ ...site.store, [name]: () => { throw new Error("disk full"); } });
  const options = { commands: { emitWorkOrder, checkHandback }, worktree: site.root, linkedIssue: null, claudeBin: path.join(site.root, "bin/harness.cjs"), env: { ...process.env, FAKE_MODE: "ok" } };
  const run = await startCoordinatorRun(broken("handoff"), PR, options);
  assert.match((await run.done).message, /cannot be read or recorded: disk full/);
  assert.equal(site.store.pendingRuns()[0].result, "crashed");
  await assert.rejects(startCoordinatorRun(broken("recordProcessGroup"), PR, { ...options, resumes: run.runId }), /disk full/);
  assert.equal(site.store.pendingRuns()[0].result, "crashed");
  assert.notEqual(site.store.pendingRuns()[0].runId, run.runId);
}, 60_000);

test("a coordinator that never started waits for nothing", async () => {
  const { root, store, start } = checkout();
  const refused = await start(PR, "ok", { claudeBin: path.join(root, "missing") });
  assert.equal(refused.error, "coordinator_not_started");
  assert.match(refused.message, /ENOENT/);
  writeFileSync(path.join(root, ".devloops"), "version: [\n");
  assert.match((await start(PR)).message, /the work order was refused: /);
  // A refusal can write plain text, such as the usage, to stderr before its stdout result.
  const emitRefused = async (_argv, { stdout, stderr }) => { stderr.write("usage: emit\n"); stdout.write('{"ok":false,"error":"stdout_error"}\n'); };
  assert.match((await start(PR, "ok", { commands: { emitWorkOrder: emitRefused, checkHandback } })).message, /the work order was refused: stdout_error/);
  assert.equal(process.exitCode ?? 0, 0, "a refused work order leaves the exit code of the controller");
  assert.deepEqual(store.pendingRuns(), []);
  assert.equal(store.read(PR).activeRun, null);
});
