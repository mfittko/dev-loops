import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import path from "node:path";
import { test } from "bun:test";
import { startController } from "../../scripts/controller/store.mts";
import { createControllerLoop } from "../../scripts/controller/loop.mts";
import { claimRunnerOwnership, loadRunnerCoordinationState } from "../../scripts/loop/_pr-runner-coordination.mts";
import { detectPrGateCoordinationState } from "../../scripts/loop/detect-pr-gate-coordination-state.mts";
import { refreshPrBase } from "../../scripts/loop/refresh-pr-base.mts";
import { buildAdrTripwireField, buildSizeBudgetField } from "@dev-loops/core/loop/pr-gate-coordination";
import { buildPlanFilePromotionMarker } from "@dev-loops/core/loop/plan-file-promote-contract";
import { answerCurrentHeadCi, makeGhMock, NO_APPROVAL_KEY_ENV, runIdFreeEnv, trustGhEntries, useGhBridge } from "../_helpers.mjs";
import { checkout, commands, onCleanup } from "./_harness.mjs";

const ISSUE = { repo: "o/r", issue: 5 };
const PR = { repo: "o/r", pr: 7 };
const names = (waits) => waits.map((wait) => wait.name);

/** A store claim of the controller without a run, as `start` will leave it. */
function manage(store, target) {
  assert.equal(store.controllerClaim(target, { runId: "seed" }).ok, true);
  assert.equal(store.handoff(target, { runId: "seed" }).ok, true);
}

/** A loop on the fake harness. `github` holds what the two reads answer, and `reads` counts the state reads. */
function loopOn(site, { mode = "ok", github = {}, options = {}, store = site.store } = {}) {
  const facts = { nextAction: "run_draft_gate", pr: { closingIssuesReferences: [], body: "" }, ...github };
  const reads = [];
  const env = { ...process.env, FAKE_MODE: mode };
  const loop = createControllerLoop(store, {
    commands,
    claudeBin: site.claudeBin,
    env,
    readState: async (target) => { reads.push(target.pr); return { nextAction: facts.nextAction }; },
    readPr: async () => facts.pr,
    worktreeOf: () => site.root,
    ...options,
  });
  onCleanup(() => loop.shutdown("stop"));
  return { loop, facts, reads, env };
}

const lastRun = (site) => site.seen().runId;

test("a valid packet leads to the next routine action, and waits and report_done start no coordinator", async () => {
  const site = checkout();
  manage(site.store, PR);
  const { loop, facts, reads } = loopOn(site);
  const [first, second] = [loop.pass(), loop.pass()];
  assert.equal(first, second, "a call during a pass gets that pass");
  assert.deepEqual(await first, []);
  await loop.settled();
  const firstRun = lastRun(site);
  assert.deepEqual(await loop.pass(), []);
  await loop.settled();
  assert.notEqual(lastRun(site), firstRun, "the next routine action starts a new run");
  assert.deepEqual(site.store.pendingRuns(), []);
  const last = lastRun(site);
  for (const action of ["wait_for_ci", "await_final_human_approval", "resolve_merge_conflicts"]) {
    facts.nextAction = action;
    assert.deepEqual(names(await loop.pass()), [action]);
  }
  assert.equal(reads.length, 5, "a named wait of the next action is read again");
  facts.nextAction = "report_done";
  assert.deepEqual(await loop.pass(), []);
  assert.equal(site.store.read(PR), null, "report_done drops the claim");
  assert.equal(lastRun(site), last);
}, 60_000);

test("a failed read, several closing issues and a refused start are held and not retried", async () => {
  const refusedEmit = async (_argv, { stdout }) => { stdout.write('{"ok":false,"error":"no_order"}\n'); };
  const rows = [
    ["read_failed", { options: { readState: async () => { throw new Error("GitHub is down"); } } }, /GitHub is down/],
    ["read_failed", { options: { readPr: async () => { throw new Error("GitHub is down"); } } }, /GitHub is down/],
    ["read_failed", { options: { readState: async () => ({}) } }, /no next action/],
    ["several_closing_issues", { github: { pr: { closingIssuesReferences: [{ number: 5 }, { number: 6 }] } } }, /#5, #6/],
    ["coordinator_not_started", { options: { commands: { ...commands, emitWorkOrder: refusedEmit } } }, /no_order/],
    ["start_failed", { options: { worktreeOf: () => "/nonexistent" } }, /nonexistent/],
  ];
  for (const [name, setup, detail] of rows) {
    const site = checkout();
    manage(site.store, PR);
    const { loop } = loopOn(site, setup);
    const waits = await loop.pass();
    assert.deepEqual(names(waits), [name]);
    assert.match(waits[0].detail, detail, name);
    assert.deepEqual((await loop.pass())[0], waits[0], `${name}: the same held wait`);
    assert.deepEqual(site.store.pendingRuns(), [], name);
  }
}, 60_000);

test("open questions and a hand-back before a pull request are held", async () => {
  for (const [mode, target, name] of [["question", PR, "open_questions"], ["no_pr", ISSUE, "pre_pr_handback"]]) {
    const site = checkout();
    manage(site.store, target);
    const { loop, reads } = loopOn(site, { mode });
    await loop.pass();
    await loop.settled();
    const run = lastRun(site);
    const read = reads.length;
    assert.deepEqual(names(await loop.pass()), [name]);
    await loop.settled();
    assert.deepEqual([lastRun(site), reads.length], [run, read], `${name}: no retry`);
  }
}, 60_000);

test("an issue run that opens a pull request continues with that pull request", async () => {
  const site = checkout();
  manage(site.store, ISSUE);
  const { loop, reads } = loopOn(site);
  await loop.pass();
  assert.deepEqual(reads, [], "an issue has no gate state to read");
  await loop.settled();
  await loop.pass();
  assert.deepEqual(reads, [7]);
  await loop.settled();
}, 60_000);

test("a coordinator without a packet, a killed controller and a stop start nothing", async () => {
  const site = checkout();
  manage(site.store, PR);
  const crashed = loopOn(site, { mode: "silent" });
  await crashed.loop.pass();
  await crashed.loop.settled();
  const [run] = site.store.pendingRuns();
  const waits = await crashed.loop.pass();
  assert.deepEqual(names(waits), ["unconfirmed_run"]);
  assert.match(waits[0].detail, new RegExp(`Run ${run.runId} .*can still work.*\`resume\``));
  assert.equal(crashed.reads.length, 1);
  assert.throws(() => startController(site.root), /already runs/, "a second controller fails at once");

  // A killed controller or a restarted host leaves a run without an end.
  site.controller.release();
  const killed = checkout();
  assert.equal(killed.store.beginRun(PR, { runId: "ctl-dead", worktree: killed.root, linkedIssue: null, startCommit: killed.git("rev-parse", "HEAD"), clean: true }).ok, true);
  killed.controller.release();
  const next = startController(killed.root);
  onCleanup(() => next.release());
  const restarted = loopOn(killed, { store: next.store });
  const [interrupted] = await restarted.loop.pass();
  assert.match(interrupted.detail, /ctl-dead .*no recorded end/);
  assert.equal(restarted.reads.length, 0);
}, 60_000);

test("shutdown stops the coordinators or waits for them, and starts nothing more", async () => {
  for (const [mode, choice, result] of [["sleep", "stop", "stopped"], ["ok", "wait", null]]) {
    const site = checkout();
    manage(site.store, PR);
    let ended;
    // The shutdown arrives while the start is under way, so its run must be part of the shutdown.
    const emitWorkOrder = (argv, io) => { ended = loop.shutdown(choice); return commands.emitWorkOrder(argv, io); };
    const { loop, reads } = loopOn(site, { mode, options: { commands: { ...commands, emitWorkOrder } } });
    await loop.pass();
    await ended;
    assert.deepEqual(site.store.pendingRuns().map((entry) => entry.result), result ? [result] : [], choice);
    assert.equal(site.store.read(PR).activeRun === null, choice === "wait", choice);
    assert.deepEqual(await loop.pass(), [], choice);
    assert.equal(reads.length, 1, choice);
  }
  // A shutdown that arrives during the state read starts nothing.
  const site = checkout();
  manage(site.store, PR);
  const { loop } = loopOn(site);
  const read = loop.pass();
  await loop.shutdown("wait");
  assert.deepEqual(await read, []);
  assert.equal(site.store.read(PR).activeRun, null);
  assert.throws(() => site.seen(), /ENOENT/);
}, 60_000);

test("a running target is not read", async () => {
  const site = checkout();
  manage(site.store, PR);
  const { loop, reads } = loopOn(site, { mode: "sleep" });
  await loop.pass();
  assert.deepEqual(await loop.pass(), []);
  assert.equal(reads.length, 1);
}, 60_000);

test("a rebuilt database continues from GitHub at the same head and at a new head", async () => {
  for (const [head, nextAction] of [["same", "run_pre_approval_gate"], ["new", "run_draft_gate"]]) {
    const site = checkout();
    manage(site.store, PR);
    const before = loopOn(site);
    await before.loop.pass();
    await before.loop.settled();
    await before.loop.shutdown("wait");
    if (head === "new") site.git("commit", "-qm", "next", "--allow-empty");
    site.controller.release();
    rmSync(path.join(site.store.dir, "controller.db"));
    const rebuilt = startController(site.root);
    onCleanup(() => rebuilt.release());
    rebuilt.store.confirmNoEarlierRuns();
    manage(rebuilt.store, PR);
    const after = loopOn(site, { store: rebuilt.store, github: { nextAction } });
    assert.deepEqual(await after.loop.pass(), [], head);
    await after.loop.settled();
    assert.deepEqual([after.reads, rebuilt.store.pendingRuns()], [[7], []], head);
  }
}, 60_000);

test("a crashed issue run blocks the linked pull request in another worktree", async () => {
  const site = checkout();
  const crashed = await site.start(ISSUE, "silent");
  await crashed.done;
  const other = path.join(site.root, "tmp", "other");
  site.git("worktree", "add", "-q", "--detach", other);
  manage(site.store, PR);
  const { loop } = loopOn(site, { github: { pr: { closingIssuesReferences: [{ number: 5 }] } }, options: { worktreeOf: (target) => (target.pr ? other : site.root) } });
  const waits = await loop.pass();
  const blocked = waits.find((wait) => wait.pr === 7);
  assert.equal(blocked.name, "unconfirmed_run");
  assert.match(blocked.detail, new RegExp(`Run ${crashed.runId} of issue o/r#5`));
}, 60_000);

/** A draft pull request without AC/DoD sections: the gate state is report_blocked, which releases a claim. */
function terminalGitHub(headSha, first = []) {
  const entries = trustGhEntries([
    ...first,
    { stdout: `${JSON.stringify({ number: 7, state: "OPEN", isDraft: true, headRefOid: headSha, mergeStateStatus: "CLEAN", body: `${buildPlanFilePromotionMarker("docs/phases/phase-9.md")}\n`, closingIssuesReferences: [], reviews: [], statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }] })}\n` },
    { stdout: '{"users":[]}\n' },
    { stdout: `${JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } } })}\n` },
    { stdout: `${JSON.stringify({ headRefOid: headSha })}\n` },
    { stdout: "[[]]\n" },
    { stdout: "[]\n" },
  ]);
  return useGhBridge(answerCurrentHeadCi(makeGhMock(entries).runChild, entries));
}

test("a state read and a base refresh at a terminal action keep the claim of the run", async () => {
  const site = checkout();
  const head = "a".repeat(40);
  const merged = "b".repeat(40);
  manage(site.store, PR);
  await claimRunnerOwnership({ ...PR, runId: "run-lane", cwd: site.root });
  const holders = async () => [(await loadRunnerCoordinationState({ ...PR, cwd: site.root })).state.activeRun?.runId, site.store.read(PR)?.kind];
  const env = runIdFreeEnv({ ...NO_APPROVAL_KEY_ENV, DEVLOOPS_RUN_ID: "run-lane" });
  const detect = (target, runChild) => detectPrGateCoordinationState(target, {
    env, ghCommand: "gh", runChild, repoRoot: site.root,
    evaluateEarlySurface: async () => ({ adrTripwire: buildAdrTripwireField(null), sizeBudget: buildSizeBudgetField(null) }),
    checkBaseFreshness: async () => ({ ok: true, status: "base_current" }),
  });

  const gh = terminalGitHub(head);
  const { loop } = loopOn(site, { options: { readState: (target) => detect(target, gh) } });
  assert.deepEqual(names(await loop.pass()), ["report_blocked"]);
  assert.deepEqual(await holders(), ["run-lane", "controller"]);

  const view = { headRefOid: head, headRefName: "issue-7", baseRefName: "main", isCrossRepository: false, state: "OPEN" };
  const refreshGh = terminalGitHub(merged, [{ stdout: JSON.stringify(view) }]);
  let local = head;
  const refreshed = await refreshPrBase(PR, {
    cwd: site.root,
    env,
    runChild: async (command, args) => {
      assert.equal(command, "git", "no gate command child");
      const stdout = args.includes("--abbrev-ref") ? "issue-7" : args[0] === "rev-parse" ? local : "";
      return { code: 0, stdout, stderr: "" };
    },
    resolve: async () => { local = merged; return { action: "clean_merge" }; },
    readState: (target) => detect(target, refreshGh),
  });
  assert.equal(refreshed.reason, "verdict_not_current", refreshed.error);
  assert.deepEqual(await holders(), ["run-lane", "controller"]);
}, 60_000);
