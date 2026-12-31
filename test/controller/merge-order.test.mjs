import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { NATIVE_PI_SESSION_MARKER } from "@dev-loops/core/loop/run-context";
import { createMergeOrder } from "../../scripts/controller/merge-order.mts";
import { startController } from "../../scripts/controller/store.mts";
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

/** A merge order on stubs: `gh` is the GitHub state, `calls` the merges, comments and runs. */
function stubbed(store, { commands = {}, ...options } = {}) {
  const gh = { state: "OPEN", baseRefName: "main", headRefOid: HEAD, headRefName: "feature" };
  const calls = [];
  const order = createMergeOrder(store, {
    root: "/nowhere",
    readState: async () => ({ nextAction: "await_final_human_approval" }),
    readPr: async () => ({ ...gh }),
    worktreeOf: () => "/nowhere",
    startRun: async (target) => void calls.push(["run", target.pr]),
    ...options,
    commands: {
      merge: async ({ pr }) => (calls.push(["merge", pr]), { merged: true }),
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
const stale = { nextAction: "resolve_merge_conflicts", baseFreshness: { status: "base_stale_integrate_first" }, preApprovalGate: { currentHeadClean: true } };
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

  gh.baseRefName = "main";
  store.grantMerge(PR, { base: "main", approvedBy: "human" });
  gh.state = "CLOSED";
  await order.pass();
  assert.deepEqual([calls, store.mergePermissions()], [[], []]);

  store.grantMerge(PR, { base: "main", approvedBy: "human" });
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
  const { order, calls } = stubbed(store, {
    readState: async ({ pr }) => (pr === 7 ? stale : { nextAction: "declare_merge_ready" }),
    commands: { refreshBase: async () => ({ ok: true, action: "coordinator_required", reason: "conflicts_resolved", pushed: false }) },
  });
  assert.deepEqual(names(await order.pass()), ["7 coordinator_required"]);
  assert.deepEqual(calls, [["run", 7], ["merge", 8]]);
  await order.pass();
  assert.equal(calls.filter(([kind]) => kind === "run").length, 1);
});

test("a merge without an answer blocks its base and is repeated only while GitHub does not show it", async () => {
  const { store } = checkout();
  manage(store, PR);
  manage(store, OTHER);
  let answer = lost;
  const merged = [];
  const { order, gh } = stubbed(store, { commands: { merge: async ({ pr }) => { merged.push(pr); throw answer(); } } });
  assert.deepEqual(names(await order.pass()), ["7 merge_unknown"]);
  assert.equal(store.withdrawMerge(PR).error, "merge_sent");
  // The repeat is refused by the check: the first call can still merge, so the base stays blocked.
  answer = () => Object.assign(new Error("merge_approval"), { mergePrFailure: { merged: false } });
  assert.deepEqual(names(await order.pass()), ["7 merge_unknown", "7 merge_refused"]);
  assert.deepEqual(merged, [7, 7], "no merge of 8");
  assert.equal(store.openWrites().length, 1);

  gh.state = "MERGED";
  const waits = await order.pass();
  assert.equal(waits[0].name, "after_merge_unproven");
  assert.match(waits[0].recovery, /release the wait/);
  assert.deepEqual(store.openWrites().map((row) => [row.kind, row.state]), [["after_merge", "unknown"]]);
  store.releaseWrites(PR);
  assert.deepEqual(store.openWrites(), []);
});

test("a comment without an answer is not repeated, and the pull request stops with a question", async () => {
  const { store } = checkout();
  manage(store, PR);
  let comments = 0;
  const { order } = stubbed(store, {
    commands: {
      // As the v1 merge: a failed record comment does not fail the merge.
      merge: async (_options, runtime) => (await runtime.postMergeComment({}).catch(() => {}), { merged: true }),
      postMergeComment: async () => { comments += 1; throw new Error("no answer"); },
    },
  });
  assert.deepEqual(names(await order.pass()), ["7 after_merge_unproven"]);
  assert.deepEqual(names(await order.pass()), ["7 after_merge_unproven"]);
  assert.equal(comments, 1);
  assert.deepEqual(store.mergePermissions(), [], "the merge itself stays confirmed");
});

test("a rerun of the gate evidence check without an answer is repeated", async () => {
  const { store } = checkout();
  manage(store, PR);
  let reruns = 0;
  const { order } = stubbed(store, {
    readState: async () => stale,
    commands: {
      reconcile: async () => { if ((reruns += 1) === 1) throw new Error("no answer"); },
      // As the v1 refresh: a failed reconcile does not fail the refresh.
      refreshBase: async (target, seams) => (await seams.reconcile(target).catch(() => {}), { ok: true, action: "verdict_current" }),
      watchCi: async () => ({ status: "pending" }),
    },
  });
  await order.pass();
  assert.deepEqual(store.openWrites().map((row) => [row.kind, row.state]), [["rerun", "unknown"]]);
  await order.pass();
  assert.deepEqual([reruns, store.openWrites()], [2, []]);
});

test("a push of the base refresh without an answer pushes the same commit again", async () => {
  const site = checkout();
  manage(site.store, PR);
  site.git("checkout", "-qb", "feature");
  const head = site.git("rev-parse", "HEAD");
  const merged = site.git("commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "base merge");
  const pushes = [];
  let answer = { code: 1, stdout: "", stderr: "connection reset" };
  const runChild = async (command, args, env, stdin, spawnOptions) => {
    if (args[0] !== "push") {
      try {
        return { code: 0, stdout: execFileSync(command, args, { cwd: spawnOptions.cwd, env, encoding: "utf8" }), stderr: "" };
      } catch (error) {
        return { code: error.status, stdout: "", stderr: String(error.stderr) };
      }
    }
    pushes.push(args.at(-1));
    return answer;
  };
  const { order, gh } = stubbed(site.store, { readState: async () => stale, worktreeOf: () => site.root, runChild,
    commands: {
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
  assert.deepEqual(names(await order.pass()), ["7 refresh_refused"]);
  assert.deepEqual(names(await order.pass()), ["7 push_unknown"]);
  assert.equal(pushes.length, 2, "no second refresh starts over an open push");
  answer = { code: 0, stdout: "", stderr: "" };
  await order.pass();
  assert.equal(pushes.at(-1), `${merged}:refs/heads/feature`);
  assert.equal(site.git("rev-parse", "HEAD"), merged);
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
    readPr: async (target) => (await viewPr({ ...target, fields: "state,baseRefName,headRefOid,headRefName" }, { env })).pr,
    startRun: async () => assert.fail("no conflict"),
    commands: {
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
