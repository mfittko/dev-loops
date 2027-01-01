import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { NATIVE_PI_SESSION_MARKER } from "@dev-loops/core/loop/run-context";
import { createMergeOrder } from "../../scripts/controller/merge-order.mts";
import { startController } from "../../scripts/controller/store.mts";
import { resolveOperatorPathRefusal } from "../../scripts/github/_operator-path-commits.mts";
import { defaultPostMergeComment, mergePr } from "../../scripts/github/merge-pr.mts";
import { viewPr } from "../../scripts/github/view-pr.mts";
import { watchCiStatus } from "../../scripts/github/probe-ci-status.mts";
import { refreshPrBase } from "../../scripts/loop/refresh-pr-base.mts";
import { answerGh, createGitHubState, installGhBridge, removeGhBridge } from "../_github-fake.mjs";
import { addLocalOrigin, DEFAULT_TEST_PR_BODY, initGitFixture, runIdFreeEnv } from "../_helpers.mjs";
import { checkout, onCleanup } from "./_harness.mjs";

const PR = { repo: "o/r", pr: 7 };
const OTHER = { repo: "o/r", pr: 8 };
const HEAD = "a".repeat(40);

function manage(store, target, approvedBy = "human") {
  assert.equal(store.controllerClaim(target, { runId: "seed" }).ok, true);
  assert.equal(store.handoff(target, { runId: "seed" }).ok, true);
  if (approvedBy) assert.equal(store.grantMerge(target, { base: "main", approvedBy }).ok, true);
}

/** As the v1 merge: the last wrapped check runs directly before the write, and a refusal of it sends nothing. */
function send(runtime, head = HEAD, base = "origin/main") {
  const refused = runtime.checkOperatorPathCommits({ head, base });
  if (refused) throw Object.assign(new Error(refused.reason), { mergePrFailure: { merged: false, recovery: refused.recovery } });
}
const rows = (store) => store.openWrites().map((row) => [row.kind, row.state]);

/** A merge order on stubs: `gh` is the GitHub state, `calls` the merges, comments and runs. */
function stubbed(store, { commands = {}, ...options } = {}) {
  const gh = { state: "OPEN", baseRefName: "main", headRefOid: HEAD, headRefName: "feature", closingIssuesReferences: [], body: "" };
  const calls = [];
  const order = createMergeOrder(store, {
    root: "/nowhere",
    readState: async () => ({ nextAction: "await_final_human_approval" }),
    readPr: async () => ({ ...gh }),
    worktreeOf: () => store.dir,
    startRun: async (target) => (calls.push(["run", target.pr]), { ok: true }),
    ...options,
    commands: {
      checkOperatorPathCommits: () => null,
      merge: async ({ pr }, runtime) => {
        send(runtime);
        assert.deepEqual(rows(store), [["merge", "sent"]], "the row exists before the write");
        calls.push(["merge", pr]);
        return { merged: true };
      },
      refreshBase: async ({ pr }) => (calls.push(["refresh", pr]), { ok: true, action: "verdict_current", pushed: true }),
      postMergeComment: async () => void calls.push(["comment"]),
      watchCi: async () => ({ status: "success", ciStatus: "success" }),
      reconcile: async () => void calls.push(["rerun"]),
      ...commands,
    },
  });
  return { order, gh, calls };
}

const names = (waits) => waits.map((wait) => `${wait.pr} ${wait.name}`);
/** Behind, dirty and conflicting give this state. A conflicting head has no base freshness. */
const stale = { nextAction: "resolve_merge_conflicts", preApprovalGate: { currentHeadClean: true } };
/** The error of a merge write without an answer. */
const lost = () => Object.assign(new Error("the merge is unknown"), { mergePrFailure: { merged: null } });

test("a merge needs a permission, which ends with a withdrawal, another base or a closed pull request", async () => {
  const { store } = checkout();
  manage(store, PR, null);
  const { order, gh, calls } = stubbed(store);
  assert.deepEqual(await order.pass(), []);
  assert.equal(store.grantMerge(OTHER, { base: "main", approvedBy: "human" }).error, "not_managed");
  assert.equal(store.grantMerge(PR, { base: "main", approvedBy: "a bot[bot]" }).error, "invalid_permission");

  store.grantMerge(PR, { base: "main", approvedBy: "human" });
  assert.equal(store.withdrawMerge(PR).ok, true);
  await order.pass();

  store.grantMerge(PR, { base: "main", approvedBy: "human" });
  gh.baseRefName = "release";
  const [changed] = await order.pass();
  assert.equal(changed.name, "base_changed");
  assert.match(changed.recovery, /grant the merge permission again/);
  assert.deepEqual(store.mergePermissions(), []);

  // A grant for the new base during the pass stays, and the pass asks for no further one.
  store.grantMerge(PR, { base: "main", approvedBy: "human" });
  const readPr = async () => (store.grantMerge(PR, { base: "release", approvedBy: "human" }), { ...gh });
  assert.deepEqual(await stubbed(store, { readPr }).order.pass(), []);
  assert.deepEqual(store.mergePermissions().map((entry) => entry.base), ["release"]);

  gh.baseRefName = "main";
  store.grantMerge(PR, { base: "main", approvedBy: "human" });
  gh.state = "CLOSED";
  await order.pass();
  assert.deepEqual([calls, store.mergePermissions()], [[], []]);

  store.grantMerge(PR, { base: "main", approvedBy: "human" });
  store.grantMerge(PR, { base: "main", approvedBy: "human" });
  const issue = { repo: "o/r", issue: 5 };
  assert.equal(store.withdrawMerge(issue).error, "not_a_pull_request");
  for (const act of [store.endPermission, store.releaseWrites]) assert.throws(() => act(issue), (error) => /pull request number/.test(error.recovery));
  assert.equal(store.mergePermissions().length, 1, "an issue target withdraws nothing and says so");

  assert.equal(store.drop(PR).ok, true);
  assert.deepEqual(store.mergePermissions(), [], "the permission leaves with the claim");
});

test("a permission that is withdrawn during the pass merges nothing", async () => {
  const { store } = checkout();
  manage(store, PR);
  const readState = async () => (store.withdrawMerge(PR), { nextAction: "await_final_human_approval" });
  const { order, calls } = stubbed(store, { readState });
  await order.pass();
  assert.deepEqual(calls, []);

  // The base refresh sends no push for it either.
  store.grantMerge(PR, { base: "main", approvedBy: "human" });
  const pushes = [];
  const runChild = async (_command, args) => (args[0] === "push" && pushes.push(args), { code: 0, stdout: HEAD, stderr: "" });
  const refreshBase = async (_target, seams) => {
    store.withdrawMerge(PR);
    const pushed = await seams.runChild("git", ["push", "origin", "feature"], seams.env);
    return { ok: false, error: pushed.stderr };
  };
  const [refused] = await stubbed(store, { runChild, readState: async () => stale, commands: { refreshBase } }).order.pass();
  assert.deepEqual([refused.name, pushes, rows(store)], ["refresh_refused", [], []]);
  assert.match(refused.detail, /withdrawn or changed/);

  // A refresh that ends without a permission starts no coordinator run.
  store.grantMerge(PR, { base: "main", approvedBy: "human" });
  const resolve = async () => (store.withdrawMerge(PR), { ok: true, action: "coordinator_required", reason: "conflicts_resolved", pushed: false });
  const handed = stubbed(store, { readState: async () => stale, commands: { refreshBase: resolve } });
  await handed.order.pass();
  assert.deepEqual(handed.calls, []);
});

test("a failed read keeps the base of the pull request that waits for CI until its deadline", async () => {
  const { store } = checkout();
  manage(store, PR);
  manage(store, OTHER);
  let time = 0;
  let broken = false;
  const { order, calls } = stubbed(store, {
    now: () => time,
    ciTimeoutMs: 10,
    readState: async ({ pr }) => (pr === 7 ? stale : { nextAction: "declare_merge_ready" }),
    commands: { watchCi: async () => { if (broken) throw new Error("502"); return { status: "pending" }; } },
  });
  await order.pass();
  broken = true;
  assert.deepEqual(names(await order.pass()), ["7 read_failed"]);
  assert.deepEqual(calls, [["refresh", 7]]);
  time = 11;
  await order.pass();
  assert.deepEqual(calls.at(-1), ["merge", 8]);
});

test("a merge without a result holds the new base of a retargeted pull request", async () => {
  const { store } = checkout();
  manage(store, PR);
  manage(store, OTHER, null);
  assert.equal(store.grantMerge(OTHER, { base: "release", approvedBy: "human" }).ok, true);
  store.beginWrite({ ...PR, base: "main", kind: "merge", head: HEAD });
  const merged = [];
  const { order, gh } = stubbed(store, { commands: { merge: async ({ pr }) => (merged.push(pr), { merged: false }) } });
  gh.baseRefName = "release";
  await order.pass();
  assert.deepEqual(merged, []);

  // Two open merges on one base block each other: the own row of 7 does not hide the row of 8.
  assert.equal(store.grantMerge(PR, { base: "release", approvedBy: "human" }).ok, true);
  store.beginWrite({ ...OTHER, base: "release", kind: "merge", head: HEAD });
  await order.pass();
  assert.deepEqual(merged, []);
  store.releaseWrites(PR);
  await order.pass();
  assert.deepEqual(merged, [OTHER.pr]);

  // A failed read of the retargeted pull request releases no base. Each list is one pass: [base of 7, read of 7 fails].
  const failures = {
    "after a successful read": [["release", false], ["release", true]],
    "first read after the retarget": [["main", false], ["release", true]],
    "a new controller": [["release", true]],
  };
  for (const [name, passes] of Object.entries(failures)) {
    const site = checkout();
    manage(site.store, PR);
    manage(site.store, OTHER, null);
    site.store.beginWrite({ ...PR, base: "main", kind: "merge", head: HEAD });
    let base;
    let fail;
    const readPr = async ({ pr }) => {
      if (pr === PR.pr && fail) throw new Error("502 from GitHub");
      return { ...view, baseRefName: pr === PR.pr ? base : "release" };
    };
    const landed = [];
    const retargeted = stubbed(site.store, { readPr, commands: { merge: async ({ pr }) => (landed.push(pr), { merged: false }) } });
    const view = retargeted.gh;
    let waits;
    for ([base, fail] of passes) {
      if (base === "release") assert.equal(site.store.grantMerge(OTHER, { base, approvedBy: "human" }).ok, true);
      waits = await retargeted.order.pass();
    }
    // 7 may repeat its own merge; 8 must not send one.
    assert.deepEqual([landed.includes(OTHER.pr), waits.find((wait) => wait.pr === PR.pr)?.detail], [false, "502 from GitHub"], name);
  }
});

test("a withdrawal or another base during the v1 merge check sends nothing", async () => {
  const cases = [
    { base: "origin/main", during: (store) => assert.equal(store.withdrawMerge(PR).ok, true, "nothing is sent yet") },
    { base: "origin/release", during: () => {} },
  ];
  for (const { base, during } of cases) {
    const { store } = checkout();
    manage(store, PR);
    const merge = async (_options, runtime) => {
      during(store);
      send(runtime, HEAD, base);
      return assert.fail("the check refuses");
    };
    const { order } = stubbed(store, { commands: { merge } });
    const [wait] = await order.pass();
    assert.equal(wait.name, "merge_refused", base);
    assert.match(wait.recovery, /grant the merge permission again/, base);
    assert.deepEqual(rows(store), [], base);
  }
});

test("a run of the linked issue that bound no pull request keeps the merge order out", async () => {
  const site = checkout();
  manage(site.store, PR);
  const issue = { repo: "o/r", issue: 5 };
  assert.equal(site.store.beginRun(issue, { runId: "ctl-9", worktree: site.root, linkedIssue: null, startCommit: HEAD, clean: true }).ok, true);
  site.store.handoff(issue, { runId: "ctl-9" });
  site.store.endRun("ctl-9", "crashed");
  const { order, gh, calls } = stubbed(site.store);
  gh.closingIssuesReferences = [{ number: 5 }];
  await order.pass();
  assert.deepEqual(calls, []);
});

test("a board order that cannot be read merges nothing into that base", async () => {
  const { store } = checkout();
  manage(store, PR);
  const { order, calls } = stubbed(store, { boardOrder: async () => { throw new Error("no board"); } });
  assert.deepEqual(names(await order.pass()), ["7 read_failed"]);
  assert.deepEqual(calls, []);
});

test("a run that is alive or unconfirmed keeps the merge order out of its worktree", async () => {
  const site = checkout();
  manage(site.store, PR);
  const run = { runId: "ctl-1", worktree: site.root, linkedIssue: null, startCommit: HEAD, clean: true };
  assert.equal(site.store.beginRun(PR, run).ok, true);
  const { order, calls } = stubbed(site.store, { readState: async () => stale });
  await order.pass();
  site.store.handoff(PR, { runId: "ctl-1" });
  site.store.endRun("ctl-1", "crashed");
  await order.pass();
  assert.deepEqual(calls, []);
});

test("the board position goes before the number, and a parked pull request enters the order again", async () => {
  const { store } = checkout();
  manage(store, PR);
  manage(store, OTHER);
  let time = 0;
  let ci = { status: "pending", ciStatus: "pending" };
  const states = { 7: stale, 8: stale };
  const { order, calls } = stubbed(store, {
    now: () => time,
    ciTimeoutMs: 10,
    boardOrder: async () => [8, 7],
    readState: async ({ pr }) => states[pr],
    commands: { watchCi: async () => ci },
  });
  assert.deepEqual(names(await order.pass()), ["8 wait_for_ci"]);
  states[8] = { nextAction: "wait_for_ci" };
  assert.deepEqual(names(await order.pass()), ["8 wait_for_ci"], "the turn holds the base");
  assert.deepEqual(calls, [["refresh", 8]]);
  time = 11;
  assert.deepEqual(names(await order.pass()), ["8 parked", "7 wait_for_ci"]);
  assert.deepEqual(calls, [["refresh", 8], ["refresh", 7]]);

  ci = { status: "failure", ciStatus: "failure" };
  states[7] = { nextAction: "wait_for_ci" };
  assert.deepEqual(names(await order.pass()), ["7 ci_failed"]);
  states[8] = { nextAction: "await_final_human_approval" };
  await order.pass();
  assert.deepEqual(calls.at(-1), ["merge", 8]);
});

test("a base refresh that needs a content decision starts one coordinator run, and the next pull request takes its turn", async () => {
  const { store } = checkout();
  manage(store, PR);
  manage(store, OTHER);
  let start = { ok: false, error: "run_active", message: "another run", recovery: "operator: wait" };
  let starts = 0;
  const resolved = { ok: true, action: "coordinator_required", reason: "conflicts_resolved", pushed: false };
  const failed = { ...resolved, reason: "resolver_error", error: "git fetch failed" };
  let refreshed = resolved;
  let refreshes = 0;
  const { order, calls, gh } = stubbed(store, {
    readState: async ({ pr }) => (pr === 7 ? stale : { nextAction: "declare_merge_ready" }),
    startRun: async () => { starts += 1; return start; },
    commands: { refreshBase: async () => { refreshes += 1; return refreshed; } },
  });
  const wait = async () => (await order.pass())[0];
  assert.deepEqual(names(await order.pass()), ["7 run_active"]);
  assert.deepEqual(calls, [["merge", 8]]);
  start = { ok: true };
  refreshed = failed;
  assert.match((await wait()).detail, /git fetch failed/);
  const other = await wait();
  assert.equal(other.name, "coordinator_required");
  assert.match(other.detail, /git fetch failed/);
  assert.match(other.recovery, /fix the cause; the next pass tries the refresh again/);
  assert.doesNotMatch(other.recovery, /conflict/);
  refreshed = { ...failed, conflictFiles: ["a.txt"] };
  assert.match((await wait()).recovery, /resolve the conflict and push\. Each pass also tries/);
  assert.equal(starts, 2, "a refused start is tried again, and a started run is not repeated");
  refreshed = { ok: true, action: "verdict_current", pushed: true };
  assert.deepEqual(names(await order.pass()), ["7 wait_for_ci"], "the refresh of the same head is tried again");
  assert.equal(starts, 2);

  // A resolved conflict gives the same answer at the same head, so it is not resolved again.
  for (const [head, total] of [[HEAD, 6], ["b".repeat(40), 7]]) {
    gh.headRefOid = head;
    refreshed = resolved;
    await order.pass();
    const again = await wait();
    assert.match(again.detail, /conflicts_resolved/);
    assert.match(again.recovery, /resolve the conflict and push\.$/);
    assert.equal(refreshes, total);
  }
  assert.equal(starts, 3);

  // The answer holds for one base branch: after a retarget the same head is refreshed against the new base.
  gh.baseRefName = "release";
  assert.equal(store.grantMerge(PR, { base: "release", approvedBy: "human" }).ok, true);
  refreshed = { ok: true, action: "verdict_current", pushed: true };
  assert.deepEqual(names(await order.pass()), ["7 wait_for_ci"]);
  assert.deepEqual([refreshes, starts], [8, 3]);

  // A push that GitHub shows holds the base through CI, whatever the refresh answers after it.
  for (const answer of [
    { ok: true, action: "coordinator_required", reason: "verdict_not_current", pushed: true },
    { ok: false, error: "GitHub head differs from the pushed head", recovery: "run the script again" },
  ]) {
    const after = checkout();
    manage(after.store, PR);
    manage(after.store, OTHER);
    let state = stale;
    const pushed = stubbed(after.store, {
      readState: async ({ pr }) => (pr === 7 ? state : { nextAction: "declare_merge_ready" }),
      runChild: async (_command, args) => ({ code: 0, stdout: args[0] === "rev-parse" ? HEAD : "", stderr: "" }),
      commands: {
        refreshBase: async (_target, seams) => (await seams.runChild("git", ["push", "origin", "feature"], seams.env), answer),
        watchCi: async () => ({ status: "pending" }),
      },
    });
    await pushed.order.pass();
    state = { nextAction: "wait_for_ci" };
    assert.deepEqual(names(await pushed.order.pass()), ["7 wait_for_ci"], JSON.stringify(answer));
    assert.deepEqual(pushed.calls, [], "no merge of 8 while CI runs");
  }
});

test("a merge without an answer blocks its base and is repeated only while GitHub does not show it", async () => {
  const { store } = checkout();
  manage(store, PR);
  manage(store, OTHER);
  let answer = lost;
  const merged = [];
  const merge = async ({ pr }, runtime) => {
    merged.push(pr);
    if (answer === lost) send(runtime, sent);
    throw answer();
  };
  let sent = HEAD;
  const { order, gh } = stubbed(store, { commands: { merge } });
  const [first] = await order.pass();
  assert.equal(first.name, "merge_unknown");
  assert.match(first.recovery, /the merge is repeated while it keeps its permission/);
  assert.equal(store.withdrawMerge(PR).error, "merge_sent");
  sent = "b".repeat(40);
  const [again] = await order.pass();
  assert.deepEqual([again.detail, again.recovery], [first.detail, first.recovery], "one state, one recovery");
  assert.deepEqual(store.openWrites().map((row) => row.head), [sent], "a row that is used again names the present head");
  gh.headRefOid = sent;
  // The repeat is refused by the check: the first call can still merge, so the base stays blocked.
  answer = () => Object.assign(new Error("merge_approval"), { mergePrFailure: { merged: false } });
  assert.deepEqual(names(await order.pass()), ["7 merge_unknown", "7 merge_refused"]);
  assert.deepEqual(merged, [7, 7, 7], "no merge of 8");
  assert.equal(store.openWrites().length, 1);

  gh.state = "MERGED";
  const waits = await order.pass();
  assert.equal(waits[0].name, "after_merge_unproven");
  assert.match(waits[0].recovery, /release the wait/);
  assert.deepEqual(rows(store), [["after_merge", "unknown"]]);
  store.releaseWrites(PR);
  assert.deepEqual(store.openWrites(), []);

  const released = checkout();
  manage(released.store, PR);
  let sends = 0;
  const during = async (_options, runtime) => {
    sends += 1;
    send(runtime);
    released.store.releaseWrites(PR);
    throw lost();
  };
  const open = stubbed(released.store, { commands: { merge: during } }).order;
  await open.pass();
  assert.deepEqual(rows(released.store), [["merge", "unknown"]], "a release during the call keeps its result");
  released.store.releaseWrites(PR);
  await open.pass();
  assert.deepEqual([released.store.mergePermissions(), sends], [[], 1], "a released merge needs a new grant");

  // Another base keeps its permission, and so does a release without an open merge.
  released.store.grantMerge(PR, { base: "release", approvedBy: "human" });
  for (const kind of ["merge", "push"]) {
    released.store.beginWrite({ ...PR, base: "main", kind, head: HEAD });
    released.store.releaseWrites(PR);
    assert.equal(released.store.mergePermissions().length, 1, kind);
  }

  // A store error after the merge was sent keeps the base for the rest of the pass, with and without a result of it.
  const comment = async (runtime) => {
    await runtime.postMergeComment({});
    throw new Error("the process ended after the comment");
  };
  const errors = [
    { fails: "endWrite", state: "unknown", end: async () => { throw lost(); }, left: [["merge", "sent"]] },
    { fails: "endWrite", state: "unknown", end: comment, left: [["after_merge", "sent"]] },
    { fails: "endPermission", end: async () => ({ merged: true }), left: [] },
    // The later row is refused once and a later step throws: the merge is not proven unsent.
    { fails: "beginWrite", end: async (runtime) => { await runtime.postMergeComment({}).catch(() => {}); throw new Error("a later step threw"); }, left: [["merge", "sent"]] },
  ];
  for (const { fails, state, end, left } of errors) {
    const site = checkout();
    manage(site.store, PR);
    manage(site.store, OTHER);
    let thrown = false;
    const failing = (...args) => {
      if (!thrown && (!state || args[1] === state)) {
        thrown = true;
        throw new Error("database is locked");
      }
      return site.store[fails](...args);
    };
    const sends = [];
    const merge = async ({ pr }, runtime) => (sends.push(pr), send(runtime), end(runtime));
    const waits = await stubbed({ ...site.store, [fails]: failing }, { commands: { merge } }).order.pass();
    assert.deepEqual([names(waits), sends, rows(site.store)], [["7 read_failed"], [7], left], `${fails} ${left}`);
  }
});

test("a changed base or a closed pull request ends the permission while the merge has no result", async () => {
  for (const change of [{ baseRefName: "release" }, { state: "CLOSED" }]) {
    const { store } = checkout();
    manage(store, PR);
    const merge = async (_options, runtime) => { send(runtime); throw lost(); };
    const { order, gh } = stubbed(store, { commands: { merge } });
    await order.pass();
    Object.assign(gh, change);
    await order.pass();
    assert.deepEqual([store.mergePermissions(), rows(store)], [[], [["merge", "unknown"]]]);
  }
});

test("a new controller reads GitHub for each sent row and repeats no comment or later action", async () => {
  const { store } = checkout();
  manage(store, PR);
  manage(store, OTHER);
  const write = (target, kind) => store.beginWrite({ ...target, base: "main", kind, head: HEAD });
  write(PR, "merge");
  write(OTHER, "after_merge");
  const { order, gh, calls } = stubbed(store);
  gh.state = "MERGED";
  assert.deepEqual(names(await order.pass()), ["7 after_merge_unproven", "8 after_merge_unproven"]);
  assert.deepEqual(names(await order.pass()), ["8 after_merge_unproven", "7 after_merge_unproven"]);
  assert.deepEqual(calls, [], "no merge, comment or rerun");
});

test("a merge row ends as rejected when the head moved, and the order goes on", async () => {
  const { store } = checkout();
  manage(store, PR);
  store.beginWrite({ ...PR, base: "main", kind: "merge", head: "b".repeat(40) });
  const { order, calls } = stubbed(store);
  assert.deepEqual(await order.pass(), []);
  assert.deepEqual([calls, rows(store)], [[["merge", 7]], []]);
});

test("a repository action without a result after the merge stops with a question", async () => {
  const { store } = checkout();
  manage(store, PR);
  const merge = async (_options, runtime) => (send(runtime), { merged: true, postMerge: { actions: { ok: false, reason: "no answer" } } });
  const { order } = stubbed(store, { commands: { merge } });
  const [wait] = await order.pass();
  assert.deepEqual([wait.name, wait.detail, rows(store)], ["after_merge_unproven", "actions: no answer", [["after_merge", "unknown"]]]);

  // A skipped follow-up comment with a manual step is open, one without is done. A failed or skipped action is named.
  const results = [{ name: "sync", status: "ok", detail: null }, { name: "deploy", status: "failed", detail: "run failed: exit code 1" }];
  const comment = (reason, recovery) => ({ deferralFollowUp: { ok: true, reason, recovery } });
  const unsettled = [["after_merge", "unknown"]];
  for (const [postMerge, detail, open] of [
    [comment("skipped: no milestone", "post the bullets"), "deferralFollowUp: skipped: no milestone; post the bullets", unsettled],
    [comment("skipped: no milestone", null), undefined, []],
    [{ deferralFollowUp: { ok: false, reason: "502", recovery: null } }, "deferralFollowUp: 502", unsettled],
    [{ actions: { ok: false, results } }, "actions: deploy: run failed: exit code 1", unsettled],
    [{ actions: { ok: true, results: [], reason: "skipped: no origin" } }, "actions: skipped: no origin", unsettled],
  ]) {
    const site = checkout();
    manage(site.store, PR);
    const answered = async (_options, runtime) => (send(runtime), { merged: true, postMerge });
    const waits = await stubbed(site.store, { commands: { merge: answered } }).order.pass();
    assert.deepEqual([waits[0]?.detail, site.store.openWrites()[0]?.detail ?? undefined, rows(site.store)], [detail, detail, open]);
  }

  const site = checkout();
  manage(site.store, PR);
  const missed = { ok: true, results: [{ target: 7, ok: true, skipped: true, reason: "no board answer" }] };
  let merges = 0;
  const board = stubbed(site.store, { commands: { merge: async (_options, runtime) => (send(runtime), (merges += 1), { merged: true, postMerge: { board: missed } }) } });
  assert.deepEqual(await board.order.pass(), []);
  await board.order.pass();
  assert.deepEqual([merges, rows(site.store), site.store.mergePermissions()], [1, [], []], "a missed board move leaves a confirmed merge");
});

test("a crash during the steps after the merge leaves the later row, and nothing of them is repeated", async () => {
  const { store } = checkout();
  manage(store, PR);
  const merge = async (_options, runtime) => {
    send(runtime);
    await runtime.postMergeComment({});
    throw new Error("the process ended at the board column");
  };
  const first = stubbed(store, { commands: { merge } });
  assert.deepEqual(names(await first.order.pass()), ["7 after_merge_unproven"]);
  const next = stubbed(store);
  next.gh.state = "MERGED";
  assert.deepEqual(names(await next.order.pass()), ["7 after_merge_unproven"]);
  assert.deepEqual([first.calls, next.calls, rows(store)], [[["comment"]], [], [["after_merge", "unknown"]]]);
});

test("a head without any check is waited for after the refresh", async () => {
  const { store } = checkout();
  manage(store, PR);
  const { order, calls } = stubbed(store, { readState: async () => stale, commands: { watchCi: async () => ({ status: "success", ciStatus: "none" }) } });
  await order.pass();
  assert.deepEqual(names(await order.pass()), ["7 wait_for_ci"]);
  assert.deepEqual(calls, [["refresh", 7]]);
});

test("a push row that the remote refuses or that lost its target ends without a further push", async () => {
  const cases = [
    { change: {}, stderr: "! [rejected] feature (non-fast-forward)", pushes: 1 },
    { change: { state: "CLOSED" }, pushes: 0 },
    { change: { baseRefName: "release" }, pushes: 0 },
    // The operator releases the row during the pull request read.
    { change: {}, release: true, pushes: 0 },
    // A permission that is withdrawn ends the row: before the pass without a worktree, or during the worktree lookup.
    { change: {}, withdraw: "before", pushes: 0 },
    { change: {}, withdraw: "lookup", pushes: 0 },
  ];
  for (const { change, stderr, pushes, release, withdraw } of cases) {
    const { store } = checkout();
    manage(store, PR);
    store.beginWrite({ ...PR, base: "main", kind: "push", head: "b".repeat(40) });
    let pushed = 0;
    const runChild = async (_command, args) => (args[0] === "push" ? (pushed += 1, { code: 1, stdout: "", stderr }) : { code: 0, stdout: "", stderr: "" });
    const { order, gh } = stubbed(store, {
      runChild,
      readState: async () => ({ nextAction: "wait_for_ci" }),
      ...(release && { readPr: async () => (store.releaseWrites(PR), { ...gh }) }),
      ...(withdraw && { worktreeOf: () => (withdraw === "before" ? assert.fail("no worktree is needed") : (store.withdrawMerge(PR), store.dir)) }),
    });
    Object.assign(gh, change);
    if (withdraw === "before") store.withdrawMerge(PR);
    await order.pass();
    assert.deepEqual([rows(store), pushed], [[], pushes], JSON.stringify({ change, withdraw }));
  }
});

test("an open push holds its base", async () => {
  for (const target of [PR, OTHER]) {
    const { store } = checkout();
    manage(store, PR);
    manage(store, OTHER);
    store.beginWrite({ ...target, base: "main", kind: "push", head: "b".repeat(40) });
    const runChild = async () => ({ code: 1, stdout: "", stderr: "connection reset" });
    const { order, calls } = stubbed(store, { runChild });
    assert.deepEqual(names(await order.pass()), [`${target.pr} push_unknown`]);
    assert.deepEqual(calls, [], "the other pull request does not merge");
  }
});

test("no push goes out without a full commit SHA, which would delete the branch", async () => {
  const { store } = checkout();
  manage(store, PR);
  const pushes = [];
  const runChild = async (_command, args) => (args[0] === "push" ? void pushes.push(args) : { code: 128, stdout: "", stderr: "fatal" });
  let answer;
  const refreshBase = async (_target, seams) => {
    answer = await seams.runChild("git", ["push", "origin", "feature"], seams.env);
    return { ok: false, error: "git push failed" };
  };
  const { order } = stubbed(store, { runChild, readState: async () => stale, commands: { refreshBase } });
  await order.pass();
  assert.deepEqual([answer.code, rows(store)], [1, []]);
  store.beginWrite({ ...PR, base: "main", kind: "push", head: "" });
  const [wait] = await order.pass();
  assert.equal(wait.name, "push_unknown");
  assert.match(wait.detail, /no full commit SHA/);
  assert.deepEqual(pushes, []);
});

test("a comment without an answer is not repeated, and the pull request stops with a question", async () => {
  // `locked`: the store refuses the row before the comment once, so the comment is not sent.
  for (const { locked, sent } of [{ locked: false, sent: 1 }, { locked: true, sent: 0 }]) {
    const { store } = checkout();
    manage(store, PR);
    let comments = 0;
    let throwing = locked;
    const beginWrite = (row) => {
      if (throwing && row.kind === "after_merge") {
        throwing = false;
        throw new Error("database is locked");
      }
      return store.beginWrite(row);
    };
    const { order } = stubbed({ ...store, beginWrite }, {
      commands: {
        // As the v1 merge: a failed record comment does not fail the merge.
        merge: async (_options, runtime) => (send(runtime), await runtime.postMergeComment({}).catch(() => {}), { merged: true }),
        postMergeComment: async () => { comments += 1; throw new Error("no answer"); },
      },
    });
    const waits = await order.pass();
    assert.deepEqual(names(waits), ["7 after_merge_unproven"], `locked: ${locked}`);
    assert.equal(waits[0].detail, `merge record comment: ${locked ? "database is locked" : "no answer"}`);
    assert.deepEqual(names(await order.pass()), ["7 after_merge_unproven"], `locked: ${locked}`);
    assert.equal(comments, sent);
    assert.deepEqual(store.mergePermissions(), [], "the merge itself stays confirmed");
  }
});

test("a rerun of the gate evidence check without an answer is repeated", async () => {
  const { store } = checkout();
  manage(store, PR);
  let reruns = 0;
  const { order } = stubbed(store, {
    readState: async () => stale,
    commands: {
      reconcile: async () => {
        assert.equal(store.openWrites()[0].kind, "rerun", "the row exists before the call");
        if ((reruns += 1) === 1) throw new Error("no answer");
      },
      // As the v1 refresh: a failed reconcile does not fail the refresh.
      refreshBase: async (target, seams) => (await seams.reconcile(target).catch(() => {}), { ok: true, action: "verdict_current" }),
      watchCi: async () => ({ status: "pending" }),
    },
  });
  await order.pass();
  assert.deepEqual(store.openWrites().map((row) => [row.kind, row.state]), [["rerun", "unknown"]]);
  await order.pass();
  assert.deepEqual([reruns, store.openWrites()], [2, []]);

  // The refresh pushes and then fails, so it never calls the reconcile.
  const site = checkout();
  manage(site.store, PR);
  let state = stale;
  const failed = stubbed(site.store, {
    readState: async () => state,
    runChild: async (_command, args) => ({ code: 0, stdout: args[0] === "rev-parse" ? HEAD : "", stderr: "" }),
    commands: {
      refreshBase: async (_target, seams) => {
        await seams.runChild("git", ["push", "origin", "feature"], seams.env);
        return { ok: false, error: "the state read failed" };
      },
    },
  });
  await failed.order.pass();
  assert.deepEqual(rows(site.store), [["rerun", "sent"]]);
  state = { nextAction: "wait_for_ci", preApprovalGate: { currentHeadClean: true } };
  await failed.order.pass();
  await failed.order.pass();
  assert.deepEqual([failed.calls, rows(site.store)], [[["rerun"]], []]);

  // A row that the operator releases during the state read is not repeated.
  site.store.beginWrite({ ...PR, base: "main", kind: "rerun", head: HEAD });
  const released = stubbed(site.store, { readState: async () => (site.store.releaseWrites(PR), state) });
  await released.order.pass();
  assert.deepEqual([released.calls.filter(([name]) => name === "rerun"), rows(site.store)], [[], []]);
});

test("a push of the base refresh without an answer pushes the same commit again", async () => {
  const site = checkout();
  manage(site.store, PR);
  manage(site.store, OTHER);
  site.git("checkout", "-qb", "feature");
  const head = site.git("rev-parse", "HEAD");
  const merged = site.git("commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "base merge");
  const pushes = [];
  let answer = { code: 1, stdout: "", stderr: "connection reset" };
  const reruns = [];
  const runChild = async (command, args, env, stdin, spawnOptions) => {
    if (args[0] === "log") reruns.push(spawnOptions);
    if (args[0] !== "push") {
      try {
        return { code: 0, stdout: execFileSync(command, args, { cwd: spawnOptions.cwd, env, encoding: "utf8" }), stderr: "" };
      } catch (error) {
        return { code: error.status, stdout: "", stderr: String(error.stderr) };
      }
    }
    assert.ok(site.store.openWrites().some((row) => row.kind === "push"), "the row exists before the push");
    pushes.push(args.at(-1));
    return answer;
  };
  const { order, gh } = stubbed(site.store, { readState: async () => stale, worktreeOf: () => site.root, runChild,
    commands: {
      reconcile: async (_target, seams) => void await seams.runChild("git", ["log", "-1"], seams.env),
      // As the v1 refresh: merge, push, and reset the branch when the push fails.
      refreshBase: async (_target, seams) => {
        site.git("reset", "-q", "--keep", merged);
        await seams.runChild("git", ["push", "origin", "feature"], seams.env, undefined, { cwd: site.root });
        site.git("reset", "-q", "--keep", head);
        return { ok: false, error: "git push failed", recovery: "run the script again" };
      },
      watchCi: async () => ({ status: "pending" }),
    },
  });
  gh.headRefOid = head;
  const [refused] = await order.pass();
  assert.equal(refused.name, "refresh_refused");
  assert.match(refused.recovery, /the next pass checks the push on GitHub and continues with the same commit/);
  assert.deepEqual(names(await order.pass()), ["7 push_unknown"]);
  assert.equal(pushes.length, 2, "no second refresh starts over an open push");
  answer = { code: 0, stdout: "", stderr: "" };
  await order.pass();
  assert.equal(pushes.at(-1), `${merged}:refs/heads/feature`);
  assert.equal(site.git("rev-parse", "HEAD"), merged);
  assert.deepEqual(rows(site.store), [["rerun", "sent"]], "the gate evidence check of the pushed head is owed");
  await order.pass();
  assert.deepEqual(reruns.map(({ cwd, timeoutMs }) => [cwd, timeoutMs > 0]), [[site.root, true]]);
  assert.deepEqual(site.store.openWrites(), []);
});

// The fake GitHub of the round test holds one pull request, so this case holds two states and asks each in turn.
test("two ready pull requests on one base merge one after the other, each on a fresh base with green CI", async () => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "merge-order-")));
  onCleanup(() => rmSync(dir, { recursive: true, force: true }));
  const env = runIdFreeEnv({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", DEV_LOOPS_GH_STUB: "1", GH_TOKEN: "fake-token", [NATIVE_PI_SESSION_MARKER]: undefined });
  const root = path.join(dir, "main");
  mkdirSync(root);
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"] }).trim();
  const commit = (cwd, file, content) => {
    writeFileSync(path.join(cwd, file), content);
    git(cwd, "add", "-A");
    git(cwd, "commit", "-qm", file);
  };
  initGitFixture(root, { branch: "main", commit: null });
  writeFileSync(path.join(root, ".devloops"), "version: 1\nrefinement:\n  maxCopilotRounds: 0\nautonomy:\n  humanMergeOnly: false\n");
  commit(root, ".gitignore", "tmp/\n.pi/\n");
  addLocalOrigin(root);
  const origin = path.join(root, ".git", "fake-origin.git");
  const ssh = path.join(root, ".git", "fake-ssh.sh");
  writeFileSync(ssh, `#!/bin/sh\ncase "$*" in *receive-pack*) exec git receive-pack '${origin}';; *) exec git upload-pack '${origin}';; esac\n`, { mode: 0o755 });
  git(root, "config", "core.sshCommand", ssh);
  git(root, "remote", "set-url", "origin", "git@github.com:o/r.git");

  const worktree = ({ pr }) => path.join(root, "tmp", `wt-${pr}`);
  const states = [PR, OTHER].map(({ pr }) => {
    git(root, "worktree", "add", "-q", "-b", `f${pr}`, worktree({ pr }), "main");
    commit(worktree({ pr }), `f${pr}.mjs`, `export const f${pr} = true;\n`);
    git(worktree({ pr }), "push", "-q", "origin", `f${pr}`);
    git(root, "--git-dir", origin, "symbolic-ref", `refs/pull/${pr}/head`, `refs/heads/f${pr}`);
    return createGitHubState({
      repo: "o/r",
      pr: {
        number: pr, title: `change ${pr}`, body: DEFAULT_TEST_PR_BODY, state: "OPEN", isDraft: false, url: `https://github.com/o/r/pull/${pr}`,
        headRefName: `f${pr}`, headRefOid: git(worktree({ pr }), "rev-parse", "HEAD"), baseRefName: "main", isCrossRepository: false,
        labels: [], closingIssuesReferences: [], author: { login: "author" }, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", files: [],
      },
      checks: [{ id: pr, name: "test", status: "completed", conclusion: "success" }],
    });
  });
  const stateOf = (pr) => states.find((state) => state.pr.number === pr);
  const sync = (state) => {
    [state.pr.headRefOid, state.pr.baseRefOid] = git(root, "--git-dir", origin, "rev-parse", state.pr.headRefName, state.pr.baseRefName).split("\n");
  };
  const unknown = [];
  installGhBridge(async (_command, args, _env, stdin) => {
    let refusal;
    for (const state of states) {
      try {
        sync(state);
        const out = answerGh(state, args, stdin);
        return { code: 0, stdout: typeof out === "string" ? out : JSON.stringify(out), stderr: "" };
      } catch (error) {
        refusal = error;
      }
    }
    unknown.push(refusal.message);
    return { code: 1, stdout: "", stderr: refusal.message };
  });
  onCleanup(removeGhBridge);

  /** The human approves the present head, as the v1 rules ask. */
  const approve = (pr) => {
    const state = stateOf(pr);
    sync(state);
    state.reviews.push({
      id: pr * 100 + state.reviews.length, node_id: `PRR_${pr}_${state.reviews.length}`, body: "", commit_id: state.pr.headRefOid, state: "APPROVED",
      submitted_at: "2027-01-01T00:00:00Z", html_url: `${state.pr.url}#pullrequestreview-1`, user: { login: "human", type: "User" }, author_association: "OWNER",
    });
  };
  const readState = async ({ pr }) => {
    const cwd = worktree({ pr });
    git(cwd, "fetch", "-q", "origin", "main");
    const head = git(cwd, "rev-parse", "HEAD");
    const fresh = git(cwd, "merge-base", "HEAD", "origin/main") === git(cwd, "rev-parse", "origin/main");
    return { currentHeadSha: head, preApprovalGate: { currentHeadClean: true }, ...(fresh ? { nextAction: "await_final_human_approval" } : stale) };
  };

  const controller = startController(root);
  onCleanup(() => controller.release());
  controller.store.confirmNoEarlierRuns();
  manage(controller.store, PR);
  manage(controller.store, OTHER);
  const merged = [];
  const order = createMergeOrder(controller.store, {
    root,
    env,
    readState,
    worktreeOf: worktree,
    readPr: async (target) => (await viewPr({ repo: target.repo, pr: target.pr, fields: "state,baseRefName,headRefOid,headRefName,closingIssuesReferences,body" }, { env })).pr,
    startRun: async () => assert.fail("no conflict"),
    commands: {
      checkOperatorPathCommits: resolveOperatorPathRefusal,
      refreshBase: refreshPrBase,
      reconcile: async () => ({ ok: true, action: "none" }),
      postMergeComment: defaultPostMergeComment,
      watchCi: (target) => watchCiStatus({ ...target, timeoutMs: 0, pollIntervalMs: 1000 }, { env, ensureOwnershipImpl: () => {}, headsNeverCheckless: true }),
      // The v1 merge check. Only the gate evidence, which a gate round writes, and the steps after the merge are stubs.
      merge: async (options, runtime) => {
        const state = stateOf(options.pr);
        sync(state);
        const head = state.pr.headRefOid;
        git(worktree(options), "fetch", "-q", "origin", "main");
        git(worktree(options), "merge-base", "--is-ancestor", "origin/main", head);
        const result = await mergePr(options, {
          ...runtime,
          stderr: { write: () => true },
          detectEvidence: async () => ({ ok: true, failures: [], currentHeadSha: head, draftGate: { visible: true, verdict: "clean" } }),
          postMergeSteps: Object.fromEntries(["fastForward", "worktreeCleanup", "deferralFollowUp", "board", "actions"].map((name) => [name, () => ({ ok: true })])),
        });
        // GitHub moves the base with the merge.
        git(root, "--git-dir", origin, "update-ref", "refs/heads/main", head);
        merged.push({ pr: options.pr, head });
        return result;
      },
    },
  });
  approve(7);
  approve(8);
  assert.deepEqual(names(await order.pass()), []);
  assert.deepEqual(merged.map((entry) => entry.pr), [7], "one merge for each base in one pass");

  const before = stateOf(8).pr.headRefOid;
  stateOf(8).checks[0] = { ...stateOf(8).checks[0], status: "in_progress", conclusion: "" };
  assert.deepEqual(names(await order.pass()), ["8 wait_for_ci"]);
  sync(stateOf(8));
  assert.notEqual(stateOf(8).pr.headRefOid, before, "the base is refreshed and pushed");
  assert.deepEqual(names(await order.pass()), ["8 wait_for_ci"]);

  stateOf(8).checks[0] = { ...stateOf(8).checks[0], status: "completed", conclusion: "success" };
  approve(8);
  assert.deepEqual(names(await order.pass()), []);
  assert.deepEqual(merged.map((entry) => entry.pr), [7, 8]);
  assert.deepEqual(states.map((state) => state.pr.state), ["MERGED", "MERGED"]);
  assert.deepEqual([controller.store.mergePermissions(), controller.store.openWrites()], [[], []]);
  assert.deepEqual(unknown, []);
}, 120_000);
