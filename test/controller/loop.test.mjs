import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "bun:test";
import { startController } from "../../scripts/controller/store.mts";
import { createMergeOrder } from "../../scripts/controller/merge-order.mts";
import { createControllerLoop } from "../../scripts/controller/loop.mts";
import { claimRunnerOwnership, loadRunnerCoordinationState } from "../../scripts/loop/_pr-runner-coordination.mts";
import { detectPrGateCoordinationState } from "../../scripts/loop/detect-pr-gate-coordination-state.mts";
import { refreshPrBase } from "../../scripts/loop/refresh-pr-base.mts";
import { GATE_ACTION_TRAITS } from "@dev-loops/core/loop/gate-actions";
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
    readState: async (target) => { reads.push(target.pr); return { nextAction: facts.nextAction, reason: facts.reason, recovery: facts.recovery, preApprovalGate: facts.preApprovalGate }; },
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
  const waiting = Object.keys(GATE_ACTION_TRAITS).filter((action) => action === "wait_for_ci" || (action !== "report_done" && !GATE_ACTION_TRAITS[action].routine));
  for (const action of waiting) {
    facts.nextAction = action;
    const waits = await loop.pass();
    assert.deepEqual(names(waits), [action]);
    assert.ok(!waits[0].detail.includes(action), `the stored text names no next action: ${action}`);
    // The loop holds none of these, so `resume` has nothing to release and starts nothing.
    assert.equal(await loop.resume(PR), null, action);
  }
  assert.equal(lastRun(site), last);
  facts.nextAction = "resolve_merge_conflicts";
  const sha = "b".repeat(40);
  [facts.reason, facts.recovery] = [`head ${sha} is behind, and the round at ${sha} is old.`, `ask: "Proceed at head ${sha}?"`];
  const [unclean] = await loop.pass();
  assert.deepEqual([unclean.detail, unclean.recovery], ["the current head is behind, and the round at an earlier head is old.",
    "operator: run `dev-loops loop gate-coordination --repo o/r --pr 7`; it prints the exact recovery for the current head."]);
  // A refused gate round gives one text as reason and recovery, and its grant question holds the commit id.
  facts.reason = facts.recovery = `Grant pre_approval_gate round 3 for o/r PR #7 at head ${sha}?`;
  const [grant] = await loop.pass();
  assert.equal(grant.detail, grant.recovery, "a recovery inside a reason is replaced, so no altered grant question is shown");
  assert.doesNotMatch(grant.detail, /Grant|at the current head\?/);
  facts.recovery ="operator: fix the branch.";
  assert.equal((await loop.pass())[0].recovery, facts.recovery, "a recovery without a commit id is stored unchanged");
  facts.preApprovalGate = { currentHeadClean: true };
  const [behind] = await loop.pass();
  assert.deepEqual([behind.name, behind.recovery], ["stale_base", undefined], "the controller refreshes a clean stale base, so no manual step is named");
  assert.match(behind.detail, /controller refreshes the base/);
  assert.equal(await loop.resume(PR), null, "stale_base");
  assert.equal(reads.length, waiting.length + 6,"a named wait of the next action is read again");
  facts.nextAction = "report_done";
  assert.deepEqual(await loop.pass(), []);
  assert.equal(site.store.read(PR), null, "report_done drops the claim");
  assert.equal(lastRun(site), last);
}, 60_000);

/** Two passes over one managed pull request. `tries` counts the worktree reads, the first step of each action. */
async function twoPasses({ github, options = {}, store = (real) => real, resume = false } = {}) {
  const site = checkout();
  manage(site.store, PR);
  let tries = 0;
  const worktreeOf = () => { tries += 1; return options.worktreeOf ? options.worktreeOf() : site.root; };
  const { loop } = loopOn(site, { github, options: { ...options, worktreeOf }, store: store(site.store) });
  const first = await loop.pass();
  // For a wait that the loop does not hold: `resume` releases nothing and starts nothing.
  if (resume) assert.equal(await loop.resume(PR), null);
  const second = await loop.pass();
  assert.deepEqual(site.store.pendingRuns(), []);
  return { first, second, tries };
}

const down = () => { throw new Error("GitHub is down"); };

test("a failed read and a throwing drop are read again", async () => {
  const rows = [
    [{ options: { worktreeOf: down } }, /GitHub is down/],
    [{ options: { readState: async () => down() } }, /GitHub is down/],
    [{ options: { readPr: async () => down() } }, /GitHub is down/],
    [{ options: { readState: async () => ({}) } }, /no next action/],
    [{ github: { pr: { ok: true, pr: { closingIssuesReferences: [{ number: 5 }], body: "" } } } }, /no closing references or no body/],
    [{ github: { pr: { closingIssuesReferences: [] } } }, /no closing references or no body/],
    [{ github: { nextAction: "report_done" }, store: (real) => ({ ...real, drop: down }) }, /GitHub is down/],
  ];
  for (const [setup, detail] of rows) {
    const { first, second, tries } = await twoPasses({ ...setup, resume: true });
    assert.deepEqual([names(first), names(second), tries], [["read_failed"], ["read_failed"], 2], String(detail));
    assert.match(first[0].detail, detail);
  }
}, 60_000);

test("a failed start is held, with its recovery", async () => {
  const refusedEmit = async (_argv, { stdout }) => { stdout.write('{"ok":false,"error":"no_order"}\n'); };
  const rows = [
    ["coordinator_not_started", { commands: { ...commands, emitWorkOrder: refusedEmit } }, /no_order/, /fix the cause/],
    ["start_failed", { worktreeOf: () => "/nonexistent" }, /nonexistent/],
  ];
  for (const [name, options, detail, recovery] of rows) {
    let starts = 0;
    const readPr = async () => { starts += 1; return { closingIssuesReferences: [], body: "" }; };
    const { first, second } = await twoPasses({ options: { ...options, readPr } });
    assert.deepEqual([names(first), second, starts], [[name], first, 1], name);
    assert.match(first[0].detail, detail, name);
    if (recovery) assert.match(first[0].recovery, recovery, name);
  }
}, 60_000);

test("a refused drop is tried again, with its recovery", async () => {
  const refusedDrop = () => ({ ok: false, error: "active_run_exists", message: "claimed", recovery: "operator: release it." });
  const { first, second, tries } = await twoPasses({ github: { nextAction: "report_done" }, store: (real) => ({ ...real, drop: refusedDrop }), resume: true });
  assert.deepEqual([names(first), second, tries], [["active_run_exists"], first, 2]);
  assert.match(first[0].recovery, /release it/);
}, 60_000);

test("several closing issues are read again, and a start follows the correction", async () => {
  const site = checkout();
  manage(site.store, PR);
  const { loop, facts, reads } = loopOn(site, { github: { pr: { closingIssuesReferences: [{ number: 5 }, { number: 6 }], body: "" } } });
  const [wait] = await loop.pass();
  assert.equal(wait.name, "several_closing_issues");
  assert.match(wait.detail, /#5, #6/);
  assert.match(wait.recovery, /leave one closing reference/);
  assert.equal(await loop.resume(PR), null);
  assert.deepEqual(names(await loop.pass()), ["several_closing_issues"]);
  facts.pr = { closingIssuesReferences: [{ number: 5 }], body: "" };
  assert.deepEqual(await loop.pass(), []);
  assert.equal(reads.length, 3);
  await loop.settled();
  assert.match(lastRun(site), /^ctl-/);
}, 60_000);

test("a start refused by the run of another target starts after that run ends or is confirmed", async () => {
  const other = { repo: "o/r", pr: 8 };
  for (const [result, name] of [["handback", "run_active"], ["crashed", "unconfirmed_run"]]) {
    const site = checkout();
    const run = (runId, extra) => ({ runId, worktree: site.root, linkedIssue: null, startCommit: site.git("rev-parse", "HEAD"), clean: true, ...extra });
    manage(site.store, PR);
    assert.equal(site.store.beginRun(other, run("ctl-other")).ok, true);
    if (result === "crashed") site.store.endRun("ctl-other", result);
    const { loop } = loopOn(site);
    const blocked = (await loop.pass()).find((wait) => wait.pr === PR.pr);
    assert.equal(blocked.name, name);
    assert.match(blocked.recovery, /ctl-other/, name);
    // `resume` of this target confirms no run of another one.
    assert.equal(await loop.resume(PR), null, name);
    assert.equal((await loop.pass()).find((wait) => wait.pr === PR.pr).name, name);
    if (result === "crashed") {
      assert.equal(site.store.beginRun(other, run("ctl-next", { resumes: "ctl-other" })).ok, true);
    }
    const last = result === "crashed" ? "ctl-next" : "ctl-other";
    assert.equal(site.store.handoff(other, { runId: last }).ok, true);
    site.store.endRun(last, "handback");
    assert.equal(site.store.drop(other).ok, true);
    assert.deepEqual(await loop.pass(), [], name);
    await loop.settled();
    assert.match(lastRun(site), /^ctl-[0-9a-f]{8}-/, name);
  }
}, 60_000);

test("a claim with a bound pull request picks its issue from several closing issues", async () => {
  const site = checkout();
  assert.equal(site.store.controllerClaim(ISSUE, { runId: "seed" }).ok, true);
  assert.equal(site.store.bindPr(ISSUE, PR.pr, { runId: "seed" }).ok, true);
  assert.equal(site.store.handoff(ISSUE, { runId: "seed" }).ok, true);
  const { loop } = loopOn(site, { github: { pr: { closingIssuesReferences: [{ number: 5 }, { number: 6 }], body: "" } } });
  assert.deepEqual(await loop.pass(), []);
  await loop.settled();
  assert.match(lastRun(site), /^ctl-/);
}, 60_000);

test("a held wait names the pull request that its claim has now", async () => {
  const site = checkout();
  manage(site.store, ISSUE);
  const { loop } = loopOn(site, { mode: "no_pr" });
  await loop.pass();
  await loop.settled();
  assert.equal((await loop.pass())[0].pr, null);
  assert.equal(site.store.controllerClaim(ISSUE, { runId: "hand" }).ok, true);
  assert.equal(site.store.bindPr(ISSUE, PR.pr, { runId: "hand" }).ok, true);
  assert.equal(site.store.handoff(ISSUE, { runId: "hand" }).ok, true);
  const [held] = await loop.pass();
  assert.deepEqual([held.name, held.issue, held.pr], ["pre_pr_handback", 5, 7]);
  assert.doesNotMatch(held.detail, /next action|wait_for_ci/);
}, 60_000);

test("a run that ends during a pass is not reported as a foreign run", async () => {
  const site = checkout();
  const first = { repo: "o/r", pr: 8 };
  manage(site.store, first);
  manage(site.store, PR);
  let passes = 0;
  const readState = async ({ pr }) => {
    if (pr !== first.pr) return { nextAction: "run_draft_gate" };
    if ((passes += 1) > 1) await loop.settled();
    return { nextAction: "wait_for_ci" };
  };
  const { loop } = loopOn(site, { options: { readState } });
  assert.deepEqual(names(await loop.pass()), ["wait_for_ci"]);
  assert.deepEqual(names(await loop.pass()), ["wait_for_ci"]);
}, 60_000);

test("open questions and a hand-back before a pull request are held until the pull request ends", async () => {
  for (const [mode, target, name] of [["question", PR, "open_questions"], ["no_pr", ISSUE, "pre_pr_handback"]]) {
    const site = checkout();
    manage(site.store, target);
    const { loop, facts, reads } = loopOn(site, { mode });
    await loop.pass();
    await loop.settled();
    const run = lastRun(site);
    const read = reads.length;
    assert.deepEqual(names(await loop.pass()), [name]);
    await loop.settled();
    // Only a pull request is read while it is held.
    assert.deepEqual([lastRun(site), reads.length], [run, target.pr ? read + 1 : read], `${name}: no retry`);
    if (!target.pr) continue;
    facts.nextAction = "report_done";
    assert.deepEqual(await loop.pass(), []);
    assert.equal(site.store.read(target), null, "report_done drops a held claim");
    assert.equal(lastRun(site), run);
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
  assert.match(waits[0].recovery, new RegExp(`\`resume\` for run ${run.runId}`));
  assert.ok(waits[0].detail.endsWith(`Its output is in ${path.join(site.store.dir, "runs", `${run.runId}.log`)}.`), waits[0].detail);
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

  const halted = checkout();
  manage(halted.store, PR);
  assert.equal(halted.store.beginRun(PR, { runId: "ctl-halted", worktree: halted.root, linkedIssue: null, startCommit: halted.git("rev-parse", "HEAD"), clean: true }).ok, true);
  halted.store.endRun("ctl-halted", "stopped");
  const live = loopOn(halted);
  assert.deepEqual(names(await live.loop.pass()), ["unconfirmed_run"]);
  assert.equal(live.reads.length, 0);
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
  // An end that the store cannot record rejects the shutdown with its error, also when the run ends while a pass waits.
  const broken = checkout();
  manage(broken.store, PR);
  const read8 = Promise.withResolvers();
  const readState = async ({ pr }) => (pr === PR.pr ? { nextAction: "run_draft_gate" } : read8.promise);
  const failing = loopOn(broken, { mode: "sleep", store: { ...broken.store, endRun: down }, options: { readState } });
  await failing.loop.pass();
  manage(broken.store, { repo: "o/r", pr: 8 });
  const waiting = failing.loop.pass();
  const failed = failing.loop.shutdown("stop");
  // The run is stopped and gone before the read is released.
  await failing.loop.settled();
  read8.resolve({ nextAction: "run_draft_gate" });
  await assert.rejects(failed, /GitHub is down/);
  assert.deepEqual(await waiting, []);
  // The same error reaches a shutdown that arrives after the run ended, with no pass in between.
  const early = checkout();
  manage(early.store, PR);
  const gone = loopOn(early, { store: { ...early.store, endRun: down } });
  await gone.loop.pass();
  await gone.loop.settled();
  await assert.rejects(gone.loop.shutdown("wait"), /GitHub is down/);
  // A shutdown that arrives during the state read starts nothing.
  const site = checkout();
  manage(site.store, PR);
  const { loop } = loopOn(site);
  const read = loop.pass();
  await loop.shutdown("wait");
  assert.deepEqual(await read, []);
  assert.equal(site.store.read(PR).activeRun, null);
  assert.throws(() => site.seen(), /ENOENT/);
  // A `resume` whose read ends after the shutdown began says that it started nothing.
  assert.equal(site.store.beginRun(PR, { runId: "ctl-lost", worktree: site.root, linkedIssue: null, startCommit: "a", clean: true }).ok, true);
  site.store.endRun("ctl-lost", "crashed");
  const answer = Promise.withResolvers();
  const late = loopOn(site, { options: { readPr: () => answer.promise } });
  const resumed = late.loop.resume(PR, "ctl-lost");
  late.loop.close();
  answer.resolve({ closingIssuesReferences: [], body: "" });
  const { name, recovery } = await resumed;
  assert.deepEqual([name, recovery.startsWith("operator: ")], ["controller_stopping", true]);
  assert.equal(site.store.pendingRuns().length, 1);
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
    const earlier = lastRun(site);
    const initial = site.git("rev-parse", "HEAD");
    if (head === "new") site.git("commit", "-qm", "next", "--allow-empty");
    site.controller.release();
    rmSync(path.join(site.store.dir, "controller.db"));
    const rebuilt = startController(site.root);
    onCleanup(() => rebuilt.release());
    rebuilt.store.confirmNoEarlierRuns();
    manage(rebuilt.store, PR);
    // A run without a packet stays pending, so the store shows its start commit.
    const after = loopOn(site, { mode: "silent", store: rebuilt.store, github: { nextAction } });
    assert.deepEqual(await after.loop.pass(), [], head);
    await after.loop.settled();
    assert.deepEqual(after.reads, [7], head);
    const present = site.git("rev-parse", "HEAD");
    assert.deepEqual(rebuilt.store.pendingRuns().map((entry) => entry.startCommit), [present], head);
    assert.equal(present !== initial, head === "new", head);
    assert.notEqual(lastRun(site), earlier, `${head}: a new run started`);
  }
}, 60_000);

test("a crashed issue run blocks the linked pull request in another worktree", async () => {
  const site = checkout();
  const crashed = await site.start(ISSUE, "silent");
  await crashed.done;
  const other = path.join(site.root, "tmp", "other");
  site.git("worktree", "add", "-q", "--detach", other);
  manage(site.store, PR);
  const { loop } = loopOn(site, { github: { pr: { closingIssuesReferences: [{ number: 5 }], body: "" } }, options: { worktreeOf: (target) => (target.pr ? other : site.root) } });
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
  let state;
  const { loop } = loopOn(site, { options: { readState: async (target) => (state = await detect(target, gh)) } });
  const [blocked] = await loop.pass();
  assert.equal(blocked.name, "report_blocked");
  assert.ok(state.reason);
  assert.deepEqual([blocked.detail, blocked.recovery], [state.reason, state.recovery ?? undefined]);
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

test("no third run at one head and next action; a new head, another action and `resume` begin the count again", async () => {
  for (const change of ["head", "action", "resume"]) {
    const site = checkout();
    manage(site.store, PR);
    const { loop, facts } = loopOn(site, { github: { pr: { closingIssuesReferences: [], body: "", headRefOid: "head-one" } } });
    const pass = async () => {
      const waits = await loop.pass();
      await loop.settled();
      return names(waits);
    };
    await pass();
    facts.nextAction = "wait_for_ci";
    await pass();
    facts.nextAction = "run_draft_gate";
    await pass();
    assert.equal(site.store.runs().length, 2, change);
    assert.deepEqual([await pass(), site.store.runs().length], [["repeated_run"], 2], change);
    assert.doesNotMatch((await loop.pass())[0].detail, /head-one|run_draft_gate/, "the stored text holds no head and no next action");
    if (change === "head") facts.pr = { ...facts.pr, headRefOid: "head-two" };
    else if (change === "action") facts.nextAction = "run_pre_approval_gate";
    else assert.equal(await loop.resume(PR), null);
    assert.deepEqual([await pass(), await pass()], [[], []], change);
    assert.deepEqual([await pass(), site.store.runs().length], [["repeated_run"], 4], change);
  }
}, 120_000);

test("`resume` releases each held wait of the target and starts one new run", async () => {
  const refusedEmit = async (_argv, { stdout }) => { stdout.write('{"ok":false,"error":"no_order"}\n'); };
  let broken = true;
  const emitWorkOrder = (argv, io) => (broken ? refusedEmit : commands.emitWorkOrder)(argv, io);
  const rows = [
    ["open_questions", PR, () => ({ mode: "question" })],
    ["pre_pr_handback", ISSUE, () => ({ mode: "no_pr" })],
    ["coordinator_not_started", PR, () => ({ options: { commands: { ...commands, emitWorkOrder } } })],
    ["start_failed", PR, (site) => ({ options: { worktreeOf: () => site.root, commands: { ...commands, emitWorkOrder }, claudeBin: site.claudeBin }, store: { ...site.store, beginRun: (...args) => (broken ? down() : site.store.beginRun(...args)) } })],
    // The refusals of the claim store that the loop holds.
    ...["active_run_exists", "nothing_to_confirm"].map((error) => [error, PR, (site) => ({ store: { ...site.store, beginRun: (...args) => (broken ? { ok: false, error, message: error } : site.store.beginRun(...args)) } })]),
  ];
  // `run_failed` is the one held wait that neither way releases; its case is the last one of this file.
  for (const end of ["resume", "shutdown"]) {
    for (const [name, target, setup] of rows) {
      broken = name !== "open_questions" && name !== "pre_pr_handback";
      const site = checkout();
      manage(site.store, target);
      const { loop } = loopOn(site, setup(site));
      await loop.pass();
      await loop.settled();
      assert.deepEqual(names(await loop.pass()), [name]);
      await loop.settled();
      if (end === "shutdown") {
        // A held wait is no failure of the shutdown.
        await loop.shutdown("wait");
        continue;
      }
      const before = site.store.runs().length;
      broken = false;
      assert.equal(await loop.resume(target), null, name);
      await loop.pass();
      await loop.settled();
      assert.equal(site.store.runs().length, before + 1, name);
    }
  }
}, 120_000);

test("a run for the merge order does not start over a held wait, and `stop` and `resume` name an unmanaged target", async () => {
  const site = checkout();
  manage(site.store, PR);
  const { loop } = loopOn(site, { mode: "question" });
  assert.deepEqual(await loop.startRun(PR), { ok: true });
  await loop.settled();
  assert.equal((await loop.startRun(PR)).error, "open_questions");
  assert.equal((await loop.resume({ repo: "o/r", pr: 8 })).name, "not_managed");
  assert.equal((await loop.stop(PR)).name, "no_run");
}, 60_000);

test("the merge order starts no coordinator while two runs wait for a login and a quota, and `resume` of a run starts one", async () => {
  const site = checkout();
  const [other, third] = [{ repo: "o/r", pr: 8 }, { repo: "o/r", pr: 9 }];
  const lanes = Object.fromEntries([PR, other, third].map(({ pr }) => {
    const dir = path.join(site.root, `tmp/lane-${pr}`);
    site.git("worktree", "add", "-q", "--detach", dir);
    return [pr, dir];
  }));
  const { loop, env } = loopOn(site, { options: { worktreeOf: (target) => lanes[target.pr] } });
  // Both runs are under way before one of them ends.
  for (const [target, mode] of [[PR, "late_login"], [other, "late_quota"]]) {
    manage(site.store, target);
    env.FAKE_MODE = mode;
    assert.deepEqual(await loop.startRun(target), { ok: true });
  }
  for (const { pr } of [PR, other]) writeFileSync(path.join(lanes[pr], "release"), "");
  await loop.settled();

  manage(site.store, third);
  assert.equal(site.store.grantMerge(third, { base: "main", approvedBy: "human" }).ok, true);
  const order = createMergeOrder(site.store, {
    root: site.root,
    env,
    readState: async () => ({ nextAction: "resolve_merge_conflicts", preApprovalGate: { currentHeadClean: true } }),
    readPr: async () => ({ state: "OPEN", baseRefName: "main", headRefOid: "a".repeat(40), headRefName: "feature", closingIssuesReferences: [], body: "" }),
    worktreeOf: (target) => lanes[target.pr],
    startRun: loop.startRun,
    commands: { refreshBase: async () => ({ ok: true, pushed: false, reason: "conflicts_resolved" }) },
  });
  const [refused] = await order.pass();
  assert.deepEqual([refused.pr, refused.name], [third.pr, "login_missing"]);
  assert.match(refused.detail, /login of Claude Code is missing\. The quota of Claude Code is used up\..* ended for these causes/);
  assert.match(refused.recovery, /`dev-loops controller resume`/);
  for (const run of site.store.pendingRuns()) assert.ok(refused.detail.includes(`Run ${run.runId} (start commit ${run.startCommit}, worktree ${run.worktree})`), refused.detail);
  assert.equal(site.store.runs().length, 2);

  assert.equal(await loop.resume(PR, site.store.pendingRuns()[0].runId), null);
  writeFileSync(path.join(lanes[PR.pr], "release"), "");
  await loop.settled();
  assert.equal(site.store.runs().length, 3);
}, 60_000);

test("`resume` without the run that it confirms starts nothing over a run that waits", async () => {
  const site = checkout();
  manage(site.store, PR);
  const { loop } = loopOn(site, { mode: "silent" });
  await loop.pass();
  await loop.settled();
  const [waiting] = site.store.pendingRuns();
  assert.equal(await loop.resume(PR), null);
  assert.equal(await loop.resume(PR, "another"), null);
  assert.equal(site.store.runs().length, 1);
  assert.equal(await loop.resume(PR, waiting.runId), null);
  assert.equal(site.store.runs().length, 2);
  await loop.settled();
}, 60_000);

test("only a state read gets the main checkout: each run starts in the lane worktree", async () => {
  const lane = checkout().root;
  const worktreeOf = (_target, read) => (read ? site.root : lane);
  const site = checkout();
  manage(site.store, PR);
  const { loop } = loopOn(site, { mode: "silent", options: { worktreeOf } });
  const worktrees = [];
  for (const start of [() => loop.pass(), () => loop.resume(PR, site.store.pendingRuns()[0].runId)]) {
    await start();
    await loop.settled();
    worktrees.push(site.store.pendingRuns()[0].worktree);
  }
  assert.deepEqual(worktrees, [lane, lane]);
}, 60_000);

test("a run for the merge order does not count toward the repeat limit", async () => {
  const site = checkout();
  manage(site.store, PR);
  const { loop } = loopOn(site, { github: { pr: { closingIssuesReferences: [], body: "", headRefOid: "one" } } });
  for (const start of [() => loop.pass(), () => loop.startRun(PR), () => loop.pass()]) {
    await start();
    await loop.settled();
  }
  assert.equal(site.store.runs().length, 3);
}, 60_000);

test("`manage` writes one claim without an active run, so a crash cannot leave one behind", async () => {
  const site = checkout();
  const { loop } = loopOn(site, { store: { ...site.store, handoff: down } });
  assert.equal(loop.manage(PR), null);
  assert.equal(site.store.read(PR).activeRun, null);
});

test("`manage` takes a target into the controller once, and the next pass starts it", async () => {
  const site = checkout();
  const { loop } = loopOn(site);
  assert.equal(loop.manage(PR), null);
  assert.equal(loop.manage(PR), null);
  assert.deepEqual(await loop.pass(), []);
  await loop.settled();
  assert.equal(site.store.runs().length, 1);
}, 60_000);

test("a shutdown names each run whose end could not be recorded, and `resume` does not release it", async () => {
  const site = checkout();
  const other = { repo: "o/r", pr: 8 };
  manage(site.store, PR);
  manage(site.store, other);
  const lanes = { 7: site.root, 8: checkout().root };
  const { loop, facts } = loopOn(site, { store: { ...site.store, endRun: down }, options: { worktreeOf: ({ pr }) => lanes[pr] } });
  await loop.pass();
  const runs = site.store.runs().map((run) => run.runId);
  assert.equal(runs.length, 2);
  await loop.settled();
  assert.equal(await loop.resume(PR), null);
  // The pull request ends after its run handed back: the wait stays until the shutdown names it.
  facts.nextAction = "report_done";
  await loop.pass();
  const waits = await loop.pass();
  assert.deepEqual(names(waits), ["run_failed", "run_failed"]);
  assert.match(waits[0].recovery, /Ctrl-C.*controller run.*`resume`/);
  const error = await loop.shutdown("wait").then(() => null, (thrown) => thrown);
  for (const part of [...runs, "PR o/r#7", "PR o/r#8", "interrupted"]) assert.match(error.message, new RegExp(part));
  assert.match(error.recovery, /controller run.*`resume`/);
}, 60_000);
