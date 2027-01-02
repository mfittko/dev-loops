import { setDefaultTimeout, test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { mergePr, main } from "../../scripts/github/merge-pr.mts";
import { runDeferralFollowUp, runPostMergeSteps } from "../../scripts/github/_merge-post-steps.mts";
import { cleanupWorktree } from "../../scripts/loop/cleanup-worktree.mts";
import { captureStream, initGitFixture, useMergeFake, writeGhStub } from "../_helpers.mjs";
import { NATIVE_PI_SESSION_MARKER } from "@dev-loops/core/loop/run-context";
import { boardRunChild } from "../projects/_fixtures.mjs";
import { ciReadStub } from "./_replaced-run-fixture.mjs";

// Each case builds real git repos, which can outlast the shared per-test ceiling under CI load.
setDefaultTimeout(30000);

// Post-merge steps run by merge-pr.mjs against real temp git repos (a bare
// origin, a main checkout, a linked worktree under tmp/worktrees/dev-loops/),
// with a stubbed gh runtime.

const ORIGIN_URL = "https://github.com/mfittko/dev-loops.git";
const MERGE_COMMIT = "aaaa1c9d2b7e4a6f0c5d8e1b3a7f2c9d5e8b1a4c";
const BRANCH = "issue-7";
const OPTIONS = { repo: "mfittko/dev-loops", pr: 7, humanApprovedBy: "mfittko", method: "squash", stableRelease: false, standingAuthorization: true };
const MARKER = "action-ran.txt";

// Host git config (for example a global pushInsteadOf) must not reach fixture git.
// An ambient GIT_DIR/GIT_WORK_TREE (git hook, rebase --exec) would redirect fixture git into the real checkout.
const FIXTURE_GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_DIR: undefined, GIT_WORK_TREE: undefined };

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: FIXTURE_GIT_ENV }).trim();
}

// A bare origin, a main checkout on `main`, and a linked worktree
// tmp/worktrees/dev-loops/issue-7 on branch issue-7. `behind` pushes one more
// commit to origin/main so the main checkout's local main lags it. `actions`
// declares postMerge.actions in the main checkout's .devloops; there is no
// scripts/ dir.
function makeRepo({ behind = true, actions = null } = {}) {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "merge-post-")));
  const origin = path.join(base, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin], { env: FIXTURE_GIT_ENV });
  const mainCheckout = path.join(base, "main");
  mkdirSync(mainCheckout);
  initGitFixture(mainCheckout, { branch: "main", remote: origin });
  git(mainCheckout, ["push", "-q", "-u", "origin", "main"]); // origin still is the bare path here
  // origin names the --repo slug; insteadOf routes it to the local bare repo.
  git(mainCheckout, ["remote", "set-url", "origin", ORIGIN_URL]);
  git(mainCheckout, ["config", `url.${origin}.insteadOf`, ORIGIN_URL]);
  const worktree = path.join(mainCheckout, "tmp/worktrees/dev-loops/issue-7");
  git(mainCheckout, ["worktree", "add", "-q", "-b", BRANCH, worktree]);
  if (behind) {
    git(worktree, ["commit", "-q", "--allow-empty", "-m", "merged work"]);
    git(worktree, ["push", "-q", origin, `${BRANCH}:main`]);
  }
  if (actions) {
    const lines = ["version: 1", "postMerge:", "  actions:"];
    for (const { name, run } of actions) lines.push(`    - name: ${name}`, `      run: ${run}`);
    writeFileSync(path.join(mainCheckout, ".devloops"), `${lines.join("\n")}\n`);
  }
  return { base, mainCheckout, worktree, origin };
}

const localMain = (repo) => git(repo.mainCheckout, ["rev-parse", "refs/heads/main"]);
const originMain = (repo) => git(repo.origin, ["rev-parse", "refs/heads/main"]);
const listed = (repo) => git(repo.mainCheckout, ["worktree", "list", "--porcelain"]);

// The PR head is the worktree's HEAD, so the cleanup's head-SHA match holds.
function makeRuntime(repo, { prView = {}, mergeCode = 0, postMergeState = "MERGED", postMergeSteps, cwd = repo.mainCheckout } = {}) {
  const head = git(repo.worktree, ["rev-parse", "HEAD"]);
  const view = {
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    title: "fix: post-merge steps",
    headRefOid: head,
    baseRefName: "main",
    headRefName: BRANCH,
    baseRefOid: MERGE_COMMIT,
    isDraft: false,
    state: "OPEN",
    body: "",
    closingIssuesReferences: [],
    url: "https://github.com/mfittko/dev-loops/pull/7",
    statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }],
    ...prView,
  };
  const runtime = {
    // Without the harness markers: an inherited one would make the merge consume from the real approval directory.
    env: { ...process.env, ...repo.ghEnv, GH_TOKEN: "t", DEV_LOOPS_GH_STUB: "1", CLAUDECODE: undefined,[NATIVE_PI_SESSION_MARKER]: undefined, CODEX_THREAD_ID: undefined },
    cwd,
    ghJson: async (args) => {
      if (args[0] === "run" && args[1] === "list") return [];
      if (args.join(" ").includes("/pulls/") || args.join(" ").includes("/issues/")) return [];
      if (args.includes("mergeCommit,state")) return { mergeCommit: { oid: MERGE_COMMIT }, state: postMergeState };
      return view;
    },
    runChild: async (cmd, args) => (args[0] === "pr" && args[1] === "merge"
      ? { stdout: JSON.stringify(postMergeState === "MERGED" ? { sha: MERGE_COMMIT } : {}), stderr: mergeCode ? "merge blocked" : "", code: mergeCode }
      : { stdout: "", stderr: "", code: 0 }),
    detectEvidence: async () => ({ ok: true, sizeOutcome: "pass", touchesT1: false, failures: [], currentHeadSha: head }),
    fetchHeadDeclaredKeys: async () => [],
    fetchPrHead: () => {},
    isAncestor: () => true,
    detectOriginSlug: () => "mfittko/dev-loops",
    evaluateAdrTripwire: async () => ({ outcome: "pass" }),
    readMergeDiff: () => "",
    checkOperatorPathCommits: () => null,
    // The base `.devloops` read needs origin/main; the no-origin case removes that ref, so stub the read.
    readDevloopsSource: () => ({ ok: true, raw: null, path: ".devloops" }),
    loadConfig: async () => ({ config: { autonomy: { humanMergeOnly: false }, refinement: { maxCopilotRounds: 0 } }, errors: [] }),
  };
  if (postMergeSteps) runtime.postMergeSteps = postMergeSteps;
  return useMergeFake(runtime);
}

function withRepo(opts, fn) {
  return async () => {
    const repo = makeRepo(opts);
    if (opts.actions) {
      repo.ghEnv = (await writeGhStub(repo.base, [{ assertArgs: ["pr", "diff", "--name-only"], stdout: "README.md\n" }])).env;
    }
    try {
      await fn(repo);
    } finally {
      rmSync(repo.base, { recursive: true, force: true });
    }
  };
}

test("AC1: a successful merge removes the linked worktree holding the head branch", withRepo({}, async (repo) => {
  const result = await mergePr(OPTIONS, makeRuntime(repo));
  assert.equal(result.ok, true);
  assert.equal(result.merged, true);
  assert.equal(existsSync(repo.worktree), false, "the worktree dir is gone");
  assert.ok(!listed(repo).includes(repo.worktree), "git worktree list no longer lists it");
  assert.deepEqual(result.postMerge.worktreeCleanup, { ok: true, removed: repo.worktree, reason: "removed", branch: { deleted: true, reason: "deleted" } });
}));

test("AC2: a successful merge fast-forwards the main checkout's local main to origin/main", withRepo({}, async (repo) => {
  assert.notEqual(localMain(repo), originMain(repo), "precondition: local main is behind");
  const result = await mergePr(OPTIONS, makeRuntime(repo));
  assert.equal(result.postMerge.fastForward.status, "fast_forwarded");
  assert.equal(localMain(repo), originMain(repo));
}));

test("AC2: a main checkout on another branch reports not_on_main with its diagnostic and changes no ref", withRepo({}, async (repo) => {
  git(repo.mainCheckout, ["switch", "-q", "-c", "side"]);
  const mainBefore = localMain(repo);
  const sideBefore = git(repo.mainCheckout, ["rev-parse", "refs/heads/side"]);
  const result = await mergePr(OPTIONS, makeRuntime(repo));
  const { fastForward } = result.postMerge;
  assert.equal(fastForward.status, "not_on_main");
  assert.match(fastForward.diagnostic.message, /main_checkout_not_on_main/);
  assert.match(fastForward.diagnostic.message, /is on side, 1 commit\(s\) behind/);
  assert.equal(localMain(repo), mainBefore);
  assert.equal(git(repo.mainCheckout, ["rev-parse", "refs/heads/side"]), sideBefore);
}));

test("AC3: the repo's postMerge.actions run in a checkout without scripts/", withRepo({ actions: [{ name: "touch-marker", run: `touch ${MARKER}` }] }, async (repo) => {
  assert.equal(existsSync(path.join(repo.mainCheckout, "scripts")), false);
  const result = await mergePr(OPTIONS, makeRuntime(repo));
  assert.ok(existsSync(path.join(repo.mainCheckout, MARKER)), "the action ran in the main checkout");
  assert.equal(result.postMerge.actions.ok, true);
  assert.deepEqual(result.postMerge.actions.results, [{ name: "touch-marker", status: "ok", detail: null }]);
}));

test("AC3: a repo with no declared actions produces an empty result and no error", withRepo({}, async (repo) => {
  const result = await mergePr(OPTIONS, makeRuntime(repo));
  assert.deepEqual(result.postMerge.actions, { ok: true, results: [] });
}));

const NOT_MERGED_CASES = [
  { name: "refused merge (precondition failure)", overrides: { prView: { mergeable: "CONFLICTING" } }, error: /Merge preconditions not satisfied/ },
  { name: "refused merge write", overrides: { mergeCode: 1 }, error: /the merge of PR #7 was refused/ },
  { name: "merge answer without a merge commit", overrides: { postMergeState: "OPEN" }, error: /the merge of PR #7 is unknown/ },
];

for (const { name, overrides, error } of NOT_MERGED_CASES) {
  test(`AC5: ${name} never calls a post-merge step`, withRepo({ actions: [{ name: "touch-marker", run: `touch ${MARKER}` }] }, async (repo) => {
    const calls = [];
    const spy = (step) => async () => { calls.push(step); return null; };
    const postMergeSteps = { fastForward: spy("fastForward"), worktreeCleanup: spy("worktreeCleanup"), board: spy("board"), actions: spy("actions") };
    await assert.rejects(mergePr(OPTIONS, makeRuntime(repo, { ...overrides, postMergeSteps })), error);
    assert.deepEqual(calls, []);
  }));

  test(`AC5: ${name} leaves the worktree, main ref, and actions untouched`, withRepo({ actions: [{ name: "touch-marker", run: `touch ${MARKER}` }] }, async (repo) => {
    const mainBefore = localMain(repo);
    await assert.rejects(mergePr(OPTIONS, makeRuntime(repo, overrides)), error);
    assert.ok(existsSync(repo.worktree));
    assert.ok(listed(repo).includes(repo.worktree));
    assert.equal(localMain(repo), mainBefore);
    assert.equal(existsSync(path.join(repo.mainCheckout, MARKER)), false);
  }));
}

const ACTIONS = [{ name: "touch-marker", run: `touch ${MARKER}` }];

test("AC6: a fast-forward git error is recorded and the other steps still run", withRepo({ actions: ACTIONS }, async (repo) => {
  renameSync(repo.origin, `${repo.origin}.gone`);
  const result = await mergePr(OPTIONS, makeRuntime(repo));
  assert.equal(result.ok, true);
  assert.equal(result.merged, true);
  assert.equal(result.postMerge.fastForward.status, "skipped");
  assert.ok(result.postMerge.fastForward.reason.length > 0);
  assert.equal(result.postMerge.worktreeCleanup.removed, repo.worktree);
  assert.ok(existsSync(path.join(repo.mainCheckout, MARKER)));
}));

test("AC6: a cleanup git refusal is recorded and the other steps still run", withRepo({ actions: ACTIONS }, async (repo) => {
  git(repo.mainCheckout, ["worktree", "lock", repo.worktree]);
  const result = await mergePr(OPTIONS, makeRuntime(repo));
  assert.equal(result.ok, true);
  assert.equal(result.merged, true);
  assert.equal(result.postMerge.worktreeCleanup.removed, null);
  assert.match(result.postMerge.worktreeCleanup.reason, /^skipped: git did not remove /);
  assert.ok(existsSync(repo.worktree));
  assert.equal(result.postMerge.fastForward.status, "fast_forwarded");
  assert.ok(existsSync(path.join(repo.mainCheckout, MARKER)));
}));

test("AC6: a failing action is recorded and the other steps still run", withRepo({ actions: [{ name: "boom", run: "exit 3" }] }, async (repo) => {
  const result = await mergePr(OPTIONS, makeRuntime(repo));
  assert.equal(result.ok, true);
  assert.equal(result.merged, true);
  assert.equal(result.postMerge.actions.ok, false);
  assert.equal(result.postMerge.actions.results[0].status, "failed");
  assert.equal(result.postMerge.fastForward.status, "fast_forwarded");
  assert.equal(result.postMerge.worktreeCleanup.removed, repo.worktree);
}));

test("AC6: a thrown step records its reason, later steps still run, and the CLI exits 0", withRepo({}, async (repo) => {
  const boom = (label) => async () => { throw new Error(`${label} exploded`); };
  const postMergeSteps = { fastForward: boom("ff"), worktreeCleanup: boom("cleanup"), deferralFollowUp: boom("followup"), board: boom("board"), actions: boom("actions") };
  const stdout = captureStream();
  const code = await main(
    ["--repo", OPTIONS.repo, "--pr", String(OPTIONS.pr), "--human-approved-by", "mfittko", "--standing-authorization"],
    { ...makeRuntime(repo, { postMergeSteps }), stdout },
  );
  assert.equal(code, 0);
  const result = JSON.parse(stdout.get());
  assert.equal(result.ok, true);
  assert.equal(result.merged, true);
  assert.deepEqual(result.postMerge, {
    fastForward: { status: "skipped", reason: "ff exploded" },
    worktreeCleanup: { ok: false, removed: null, reason: "cleanup exploded" },
    deferralFollowUp: { ok: false, releaseIssue: null, comment: null, reason: "followup exploded", recovery: null },
    board: { ok: false, results: [], reason: "board exploded" },
    actions: { ok: false, results: [], reason: "actions exploded" },
  });
}));

test("the steps run in the hooks' order against the main checkout with the head branch", withRepo({}, async (repo) => {
  const calls = [];
  const spy = (step) => async (context) => { calls.push({ step, context }); return null; };
  await mergePr(OPTIONS, makeRuntime(repo, { cwd: repo.worktree, postMergeSteps: { fastForward: spy("fastForward"), worktreeCleanup: spy("worktreeCleanup"), deferralFollowUp: spy("deferralFollowUp"), board: spy("board"), actions: spy("actions") } }));
  assert.deepEqual(calls.map((c) => c.step), ["fastForward", "worktreeCleanup", "deferralFollowUp", "board", "actions"]);
  for (const { context } of calls) {
    assert.equal(realpathSync(context.mainCheckout), repo.mainCheckout, "resolved from the linked worktree cwd");
    assert.equal(context.cwd, repo.worktree);
    assert.equal(context.branch, BRANCH);
    assert.equal(context.pr, OPTIONS.pr);
    assert.equal(context.repo, OPTIONS.repo);
    assert.equal(context.headSha, git(repo.worktree, ["rev-parse", "HEAD"]));
  }
}));

test("the merge is recorded on stderr before any post-merge step runs", withRepo({}, async (repo) => {
  const stderr = captureStream();
  const seen = [];
  const spy = () => async () => { seen.push(stderr.get()); return null; };
  const runtime = makeRuntime(repo, { postMergeSteps: { fastForward: spy(), worktreeCleanup: spy(), deferralFollowUp: spy(), board: spy(), actions: spy() } });
  await mergePr(OPTIONS, { ...runtime, stderr });
  assert.equal(seen.length, 5);
  assert.match(seen[0], new RegExp(`merged ${OPTIONS.repo}#${OPTIONS.pr} \\(merge commit ${MERGE_COMMIT}\\)`));
}));

const STEP_NAMES = ["fastForward", "worktreeCleanup", "deferralFollowUp", "board", "actions"];
const reasons = (postMerge) => STEP_NAMES.map((name) => postMerge[name].reason);

test("a worktree HEAD past the merged head (unpushed commits) is kept", withRepo({}, async (repo) => {
  const runtime = makeRuntime(repo);
  git(repo.worktree, ["commit", "-q", "--allow-empty", "-m", "unpushed"]);
  const result = await mergePr(OPTIONS, runtime);
  assert.equal(result.postMerge.worktreeCleanup.removed, null);
  assert.match(result.postMerge.worktreeCleanup.reason, /does not match the merged head/);
  assert.ok(existsSync(repo.worktree));
}));

for (const [label, arrange, pattern] of [
  ["an origin naming another repo", (repo) => git(repo.mainCheckout, ["remote", "set-url", "origin", "https://github.com/someone/else.git"]), /has origin someone\/else, not --repo mfittko\/dev-loops/],
  ["no origin remote", (repo) => git(repo.mainCheckout, ["remote", "remove", "origin"]), /no readable origin remote/],
]) {
  test(`${label} skips every step, injected or default, with a reason`, withRepo({ actions: ACTIONS }, async (repo) => {
    arrange(repo);
    const calls = [];
    const result = await mergePr(OPTIONS, makeRuntime(repo, { postMergeSteps: { actions: async () => { calls.push("actions"); return null; } } }));
    assert.equal(result.ok, true);
    assert.equal(result.merged, true);
    for (const reason of reasons(result.postMerge)) assert.match(reason, pattern);
    assert.deepEqual(calls, []);
    assert.ok(existsSync(repo.worktree));
    assert.equal(existsSync(path.join(repo.mainCheckout, MARKER)), false);
  }));
}

test("an SSH host-alias origin naming --repo still runs the post-merge steps", withRepo({}, async (repo) => {
  const alias = "git@github-work:mfittko/dev-loops.git";
  git(repo.mainCheckout, ["remote", "set-url", "origin", alias]);
  git(repo.mainCheckout, ["config", `url.${repo.origin}.insteadOf`, alias]);
  const result = await mergePr(OPTIONS, makeRuntime(repo));
  assert.equal(result.postMerge.worktreeCleanup.removed, repo.worktree);
  assert.equal(localMain(repo), originMain(repo));
}));

test("in test mode the default steps refuse a main checkout outside the tmp dir; injected steps still run", withRepo({}, async (repo) => {
  const saved = process.env.TMPDIR;
  const elsewhere = realpathSync(mkdtempSync(path.join(tmpdir(), "merge-post-elsewhere-")));
  const mainBefore = localMain(repo);
  try {
    process.env.TMPDIR = elsewhere;
    const calls = [];
    const result = await mergePr(OPTIONS, makeRuntime(repo, { postMergeSteps: { actions: async () => { calls.push("actions"); return { ok: true, results: [] }; } } }));
    assert.match(result.postMerge.fastForward.reason, /test mode/);
    assert.match(result.postMerge.worktreeCleanup.reason, /test mode/);
    assert.deepEqual(calls, ["actions"]);
    assert.ok(existsSync(repo.worktree));
    assert.equal(localMain(repo), mainBefore);
  } finally {
    if (saved === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = saved;
    rmSync(elsewhere, { recursive: true, force: true });
  }
}));

test("the cleanup keeps the worktree the merge runs from (the injected runtime.cwd)", withRepo({}, async (repo) => {
  assert.ok(!process.cwd().startsWith(repo.base), "process.cwd() stays outside the worktree");
  const result = await mergePr(OPTIONS, makeRuntime(repo, { cwd: repo.worktree }));
  assert.equal(result.postMerge.worktreeCleanup.removed, null);
  assert.match(result.postMerge.worktreeCleanup.reason, /is inside/);
  assert.ok(result.postMerge.worktreeCleanup.reason.includes(repo.worktree), "the reason names the worktree");
  assert.ok(existsSync(repo.worktree));
}));

test("a merged PR without a reported head branch skips the cleanup with a reason", withRepo({}, async (repo) => {
  const result = await mergePr(OPTIONS, makeRuntime(repo, { prView: { headRefName: "" } }));
  assert.deepEqual(result.postMerge.worktreeCleanup, { ok: true, removed: null, reason: "skipped: the merged PR reported no head branch" });
  assert.ok(existsSync(repo.worktree));
}));

// Issue 3380: the merge moves the board card to Done. boardRunChild simulates the Projects calls of the move.
// `answer` replaces the answer of every board request.
function withBoard(repo, runtime, { board, failOn = null, log = [], done = "Done", answer = null }) {
  const columns = done === "Done" ? "" : `queue:\n  statusColumns:\n    done: ${done}\n`;
  writeFileSync(path.join(repo.mainCheckout, ".devloops"), `version: 1\ntracker:\n  board:\n    number: 7\n${columns}`);
  const boardChild = boardRunChild({ board, log, failOn, repo: OPTIONS.repo, done });
  runtime.runChild = (cmd, args, ...rest) => ciReadStub(args, {}) ?? (args[0] === "pr" && args[1] === "merge"
    ? { code: 0, stdout: JSON.stringify({ sha: MERGE_COMMIT }), stderr: "" }
    : args[0] === "issue" && args[1] === "comment" ? { code: 0, stdout: "", stderr: "" } : (answer ?? boardChild)(cmd, args, ...rest));
  return runtime;
}

test("3380: a board move that hangs ends at its 60 s deadline and leaves ok, merged and the exit code unchanged", withRepo({}, async (repo) => {
  const board = new Map([[41, "In Progress"], [42, "In Progress"]]);
  const timeout = AbortSignal.timeout;
  // A 60 s timeout runs out when the test aborts it, so no real time decides; every other timeout stays.
  const deadlines = [];
  AbortSignal.timeout = (ms) => {
    if (ms !== 60_000) return timeout.call(AbortSignal, ms);
    deadlines.push(new AbortController());
    return deadlines.at(-1).signal;
  };
  const stdout = captureStream();
  let code;
  let requests = 0;
  const hang = () => {
    requests += 1;
    for (const deadline of deadlines) deadline.abort(new DOMException("deadline passed", "TimeoutError"));
    return new Promise(() => {});
  };
  try {
    code = await main(
      ["--repo", OPTIONS.repo, "--pr", String(OPTIONS.pr), "--human-approved-by", "mfittko", "--standing-authorization"],
      { ...withBoard(repo, makeRuntime(repo, { prView: { closingIssuesReferences: [{ number: 41 }, { number: 42 }] } }), { board, answer: hang }), stdout },
    );
  } finally {
    AbortSignal.timeout = timeout;
  }
  const result = JSON.parse(stdout.get());
  assert.equal(code, 0);
  assert.equal(result.ok, true);
  assert.equal(result.merged, true);
  assert.deepEqual(result.postMerge.board.results.map((r) => r.skipped), [true, true]);
  // One deadline for both moves: it has passed before the second one, which sends no request.
  assert.equal(requests, 1);
  assert.equal(board.get(41), "In Progress");
}));

test("3380: the board move refuses the backoff retry of a secondary rate limit", withRepo({}, async (repo) => {
  const board = new Map([[7, "In Progress"]]);
  const boardChild = boardRunChild({ board, repo: OPTIONS.repo });
  const limited = { code: 1, stdout: JSON.stringify({ errors: [{ message: "You have exceeded a secondary rate limit" }] }), stderr: "gh: limited" };
  const answer = async (command, args) => (args.some((arg) => arg.includes("projectsV2(")) ? limited : boardChild(command, args));
  const result = await mergePr(OPTIONS, withBoard(repo, makeRuntime(repo), { board, answer }));
  assert.match(result.postMerge.board.results[0].reason, /deadline/);
}));

test("3380: a merge moves the card to the renamed Done column of queue.statusColumns", withRepo({}, async (repo) => {
  const board = new Map([[7, "In Progress"]]);
  const result = await mergePr(OPTIONS, withBoard(repo, makeRuntime(repo), { board, done: "Shipped" }));
  assert.deepEqual(result.postMerge.board.results.map((r) => [r.target, r.skipped]), [[7, false]]);
  assert.equal(board.get(7), "Shipped");
}));

test("a merge with a settings file that fails the schema moves no card and still reports merged", withRepo({}, async (repo) => {
  const board = new Map([[7, "In Progress"]]);
  const result = await mergePr(OPTIONS, withBoard(repo, makeRuntime(repo), { board, done: 5 }));
  assert.equal(result.merged, true);
  assert.deepEqual(result.postMerge.board.results.map((r) => [r.target, r.skipped]), [[7, true]]);
  assert.match(result.postMerge.board.results[0].reason, /\.devloops[\s\S]*Fix or remove/);
  assert.equal(board.get(7), "In Progress");
}));

test("3380: a merge moves each same-repo closing issue to Done, not the PR", withRepo({}, async (repo) => {
  const board = new Map([[41, "In Progress"], [7, "In Progress"]]);
  const runtime = makeRuntime(repo, { prView: { closingIssuesReferences: [{ number: 41 }, { number: 42, repository: { owner: { login: "other" }, name: "repo" } }] } });
  const result = await mergePr(OPTIONS, withBoard(repo, runtime, { board }));
  assert.equal(result.postMerge.board.ok, true);
  assert.deepEqual(result.postMerge.board.results.map((r) => [r.target, r.skipped]), [[41, false]]);
  assert.equal(board.get(41), "Done");
  assert.equal(board.get(7), "In Progress");
}));

test("3380: a merge that closes no issue moves the PR card to Done", withRepo({}, async (repo) => {
  const board = new Map([[7, "In Progress"]]);
  const result = await mergePr(OPTIONS, withBoard(repo, makeRuntime(repo), { board }));
  assert.deepEqual(result.postMerge.board.results.map((r) => [r.target, r.skipped]), [[7, false]]);
  assert.equal(board.get(7), "Done");
}));

test("3380: a failed board move is reported under postMerge, changes no merge field or exit code and keeps no record", withRepo({}, async (repo) => {
  const board = new Map([[7, "In Progress"]]);
  const stdout = captureStream();
  const code = await main(
    ["--repo", OPTIONS.repo, "--pr", String(OPTIONS.pr), "--human-approved-by", "mfittko", "--standing-authorization"],
    { ...withBoard(repo, makeRuntime(repo), { board, failOn: "updateProjectV2ItemFieldValue" }), stdout },
  );
  const result = JSON.parse(stdout.get());
  assert.equal(code, 0);
  assert.equal(result.ok, true);
  assert.equal(result.merged, true);
  assert.equal(result.postMerge.board.results[0].skipped, true);
  assert.match(result.postMerge.board.results[0].reason, /simulated board failure/);
  assert.equal(board.get(7), "In Progress");
  assert.equal(existsSync(path.join(repo.mainCheckout, ".pi")), false);
}));

test("3380: a repo with no board configured makes no board call and reports a skipped move", withRepo({}, async (repo) => {
  const runtime = makeRuntime(repo);
  const calls = [];
  const gh = runtime.runChild;
  runtime.runChild = (command, args, env) => { calls.push(args); return gh(command, args, env); };
  const result = await mergePr(OPTIONS, runtime);
  assert.equal(result.merged, true);
  assert.equal(calls.some((args) => args[0] === "api" && args[1] === "graphql"), false);
  assert.deepEqual(result.postMerge.board.results.map((r) => [r.target, r.skipped]), [[7, true]]);
}));

// The deferralFollowUp step records the deferred findings of the closing issue on the milestone's release issue (ADR 4122, ADR 4362).
const REPO = OPTIONS.repo;
const sourceLine = (pr) => `Gate findings deferred from https://github.com/${REPO}/pull/${pr} (recorded as a comment; no issue is created for a deferred finding):`;
const bullet = (fp, text) => `- \`${fp.repeat(16).slice(0, 16)}\` **low** (\`naming\`): ${text}`;
const deferral = (pr, bullets, createdAt) => ({ body: ["<!-- dev-loops:deferred-summary -->", sourceLine(pr), "", ...bullets].join("\n"), created_at: createdAt, author_association: "OWNER", user: { login: "mfittko", type: "User" } });
const linkComment = (createdAt) => ({ body: "<!-- dev-loops:deferral-follow-up-link -->\nDeferred gate findings moved elsewhere.", created_at: createdAt, author_association: "OWNER", user: { login: "mfittko", type: "User" } });
const OWN = deferral(7, [bullet("1", "first"), bullet("2", "second")], "2026-12-01T00:00:00Z");

const RELEASE_URL = `https://github.com/${REPO}/issues/800#issuecomment-9`;
const PR_URL = `https://github.com/${REPO}/pull/7`;
const RELEASE = { number: 800, title: "Release v1.2.0" };

function followUp({ comments = [OWN], milestone = { number: 5, title: "v1.2.0" }, open = [RELEASE], failPost = false, failLink = false, failRead = null, closingIssues = [41] } = {}) {
  const runs = [];
  const reads = [];
  const context = {
    repo: REPO, pr: 7, mainCheckout: "/main", closingIssues, env: { GH_TOKEN: "t", DEV_LOOPS_GH_STUB: "1" },
    ghJson: async (args) => {
      // The milestone read is one `issue view`; every other read names its REST path.
      const path = args.find((arg) => String(arg).startsWith("repos/")) ?? "issue view";
      reads.push(path);
      if (failRead && path.includes(failRead)) throw new Error("read failed");
      if (path.endsWith("/comments?per_page=100")) return comments;
      if (path.startsWith(`repos/${REPO}/issues?`)) return open;
      return { milestone };
    },
    runChild: async (cmd, args) => {
      runs.push(args);
      if (args[0] === "issue" && args[1] === "comment" && args[2] === "800") return failPost ? { code: 1, stdout: "", stderr: "post failed" } : { code: 0, stdout: `${RELEASE_URL}\n`, stderr: "" };
      if (args[0] === "issue" && args[1] === "comment") return failLink ? { code: 1, stdout: "", stderr: "link failed" } : { code: 0, stdout: `https://github.com/${REPO}/issues/41#issuecomment-1\n`, stderr: "" };
      throw new Error(`unexpected gh call: ${args.join(" ")}`);
    },
  };
  return { context, runs, reads, run: () => { useMergeFake(context); return runDeferralFollowUp(context); } };
}
const arg = (args, flag) => args[args.indexOf(flag) + 1];
const commentsOn = (runs, issue) => runs.filter((args) => args[0] === "issue" && args[1] === "comment" && args[2] === issue);
const posted = (runs) => commentsOn(runs, "800");
const linked = (runs) => commentsOn(runs, "41");
const postedBody = (runs) => arg(posted(runs)[0], "--body");

test("followUp: one release-issue comment for the deduplicated bullets of every PR, then the link comment that points to it", async () => {
  // The open-issue list arrives as two --slurp pages, with the release issue on the second one.
  const h = followUp({ comments: [OWN, deferral(6, [bullet("2", "second"), bullet("3", "third")], "2026-12-02T00:00:00Z")], open: [[{ number: 799, title: "Other work" }], [RELEASE]] });
  const result = await h.run();
  assert.deepEqual(result, { ok: true, releaseIssue: 800, comment: RELEASE_URL, reason: null, recovery: null });
  assert.ok(h.reads.includes(`repos/${REPO}/issues?milestone=5&state=open&per_page=100`));
  assert.equal(h.runs.length, 2, "two comments and no other write");
  assert.equal(posted(h.runs).length, 1);
  assert.equal(postedBody(h.runs), [
    "<!-- dev-loops:deferral-follow-up -->",
    `Deferred gate findings from ${PR_URL}, which closed https://github.com/${REPO}/issues/41:`,
    "",
    bullet("1", "first"), bullet("2", "second"), bullet("3", "third"),
  ].join("\n"));
  assert.equal(arg(h.runs[1], "--body"), `<!-- dev-loops:deferral-follow-up-link -->\nDeferred gate findings recorded on ${RELEASE_URL} when ${PR_URL} closed this issue.`);
});

test("followUp: no milestone, no matching release issue or two of them skips with a recovery and posts nothing", async () => {
  const cases = [
    [{ milestone: null }, /^skipped: issue 41 has no milestone$/],
    [{ open: [{ ...RELEASE, pull_request: {} }, { number: 801, title: "Release v1.2.0 notes" }] }, /^skipped: milestone v1\.2\.0 holds 0 open issues titled "Release v1\.2\.0"$/],
    [{ open: [RELEASE, { ...RELEASE, number: 801 }] }, /^skipped: milestone v1\.2\.0 holds 2 open issues/],
  ];
  for (const [options, pattern] of cases) {
    const h = followUp(options);
    const result = await h.run();
    assert.equal(result.ok, true);
    assert.equal(result.releaseIssue, null);
    assert.equal(result.comment, null);
    assert.match(result.reason, pattern);
    assert.match(result.recovery, /deferral bullets of issue 41 .*comment-issue\.mjs .*link comment on issue 41 \(first line <!-- dev-loops:deferral-follow-up-link -->\); the combined retro also reads them on issue 41/);
    assert.equal(h.runs.length, 0);
  }
});

test("followUp: skips with a reason when there is no closing issue, no deferral comment from this PR, or no bullet newer than the last link comment", async () => {
  const cases = [
    [followUp({ closingIssues: [] }), /no closing issue holds a trusted deferral comment/],
    [followUp({ comments: [deferral(6, [bullet("1", "other")], "2026-12-01T00:00:00Z")] }), /no closing issue holds a trusted deferral comment/],
    [followUp({ comments: [{ ...OWN, author_association: "NONE", user: { login: "stranger", type: "User" } }] }), /no closing issue holds a trusted deferral comment/],
    [followUp({ comments: [OWN, linkComment("2026-12-03T00:00:00Z")] }), /no deferred finding on issue 41 is newer/],
  ];
  for (const [h, pattern] of cases) {
    const result = await h.run();
    assert.equal(result.ok, true);
    assert.equal(result.releaseIssue, null);
    assert.match(result.reason, pattern);
    assert.equal(result.recovery, null);
    assert.equal(posted(h.runs).length + linked(h.runs).length, 0, "no comment");
  }
});

test("followUp: a reopened issue that closes again records only the bullets after the newest trusted link comment; an untrusted link comment does not end the window", async () => {
  const stranger = { ...linkComment("2026-12-09T00:00:00Z"), author_association: "NONE", user: { login: "stranger", type: "User" } };
  const h = followUp({ comments: [OWN, linkComment("2026-12-03T00:00:00Z"), deferral(7, [bullet("4", "later")], "2026-12-04T00:00:00Z"), stranger] });
  const result = await h.run();
  assert.equal(result.ok, true);
  const body = postedBody(h.runs);
  assert.match(body, /later/);
  assert.doesNotMatch(body, /first|second/);
});

test("followUp: a release-issue comment failure reports ok false with the manual recovery and posts no link comment", async () => {
  const h = followUp({ failPost: true });
  const result = await h.run();
  assert.equal(result.ok, false);
  assert.equal(result.comment, null);
  assert.equal(result.releaseIssue, 800);
  assert.match(result.reason, /post failed/);
  assert.ok(result.recovery.startsWith(`check release issue 800 for a <!-- dev-loops:deferral-follow-up --> comment that names ${PR_URL}; if none exists, post `), result.recovery);
  assert.match(result.recovery, /deferral bullets of issue 41 on the release issue 800 with scripts\/github\/comment-issue\.mjs .*; in both cases post the link comment on issue 41 \(first line <!-- dev-loops:deferral-follow-up-link -->\)$/);
  assert.equal(linked(h.runs).length, 0);
});

test("followUp: a read failure before the release issue is known names placeholders in the recovery and posts nothing", async () => {
  for (const [failRead, pattern] of [["/comments?", /issue <closing issue> on the release issue <release issue>/], ["issues?milestone", /issue 41 on the release issue <release issue>/]]) {
    const h = followUp({ failRead });
    const result = await h.run();
    assert.equal(result.ok, false);
    assert.equal(result.releaseIssue, null);
    assert.match(result.reason, /read failed/);
    assert.match(result.recovery, pattern);
    assert.equal(h.runs.length, 0);
  }
});

test("followUp: a link comment failure keeps the release-issue comment and names it in the recovery", async () => {
  const h = followUp({ failLink: true });
  const result = await h.run();
  assert.equal(result.ok, false);
  assert.equal(result.releaseIssue, 800);
  assert.equal(result.comment, RELEASE_URL);
  assert.match(result.reason, /link failed/);
  assert.equal(result.recovery, `the release-issue comment ${RELEASE_URL} exists; post the link comment on issue 41 (first line <!-- dev-loops:deferral-follow-up-link -->)`);
});

test("followUp: a multi-line bullet reaches the release-issue comment whole, followed by the next bullet once", async () => {
  const multi = `${bullet("1", "Guard drops the timeout.")}\nThe retry loop then spins forever.`;
  const h = followUp({ comments: [deferral(7, [multi, bullet("2", "second")], "2026-12-01T00:00:00Z")] });
  assert.equal((await h.run()).ok, true);
  const body = postedBody(h.runs);
  assert.ok(body.endsWith(`\n${multi}\n${bullet("2", "second")}`));
  assert.equal(body.split(bullet("2", "second")).length, 2);
});

test("followUp: a merge through mergePr reports postMerge.deferralFollowUp and a failure keeps ok and merged true", withRepo({}, async (repo) => {
  const runtime = makeRuntime(repo, { prView: { closingIssuesReferences: [{ number: 41 }] } });
  const ghJson = runtime.ghJson;
  let failing = false;
  let milestone = { number: 5, title: "v1.2.0" };
  runtime.ghJson = async (args) => {
    const path = args.find((a) => String(a).startsWith("repos/")) ?? "";
    if (path.endsWith("/issues/41/comments?per_page=100")) return [OWN];
    if (args[0] === "issue") return { milestone };
    if (path.startsWith(`repos/${REPO}/issues?milestone=5`)) return [RELEASE];
    return ghJson(args);
  };
  const run = runtime.runChild;
  runtime.runChild = async (cmd, args, env) => {
    if (args[0] === "issue" && args[1] === "comment") return failing ? { code: 1, stdout: "", stderr: "post failed" } : { code: 0, stdout: `${RELEASE_URL}\n`, stderr: "" };
    return run(cmd, args, env);
  };
  const filed = await mergePr(OPTIONS, runtime);
  assert.equal(filed.postMerge.deferralFollowUp.ok, true);
  assert.equal(filed.postMerge.deferralFollowUp.releaseIssue, 800);
  failing = true;
  const failed = await mergePr(OPTIONS, runtime);
  assert.equal(failed.ok, true);
  assert.equal(failed.merged, true);
  assert.equal(failed.postMerge.deferralFollowUp.ok, false);
  assert.match(failed.postMerge.deferralFollowUp.recovery, /comment-issue\.mjs/);
  failing = false;
  milestone = null;
  const skipped = await mergePr(OPTIONS, runtime);
  assert.equal(skipped.merged, true);
  assert.equal(skipped.postMerge.deferralFollowUp.ok, true);
  assert.match(skipped.postMerge.deferralFollowUp.reason, /^skipped: issue 41 has no milestone/);
}));

// ADR 4137: a trusted deferral-resolved comment drops the named bullets.
const resolvedRecord = (bullets, createdAt, extra = {}) => ({ body: ["<!-- dev-loops:deferral-resolved -->", "", ...bullets].join("\n"), created_at: createdAt, author_association: "OWNER", user: { login: "mfittko", type: "User" }, ...extra });

test("followUp: replaying PR 4111, a resolved fingerprint is dropped, a repeated fingerprint changes nothing, an unresolved bullet is still recorded", async () => {
  const pr4111 = "e95937bf7694acae";
  const question = `- \`${pr4111}\` **question** (\`scope\`): is the guard intended for slice PRs`;
  const h = followUp({
    comments: [
      deferral(7, [question, bullet("2", "second")], "2026-12-01T00:00:00Z"),
      resolvedRecord([`- \`${pr4111}\` fixed in a later slice`], "2026-12-02T00:00:00Z"),
      resolvedRecord([`- \`${pr4111}\` fixed again`], "2026-12-02T01:00:00Z"),
    ],
  });
  const result = await h.run();
  assert.equal(result.releaseIssue, 800);
  const body = postedBody(h.runs);
  assert.doesNotMatch(body, new RegExp(pr4111));
  assert.match(body, /second/);
});

test("followUp: every bullet resolved, or resolved with the rest rejected, posts nothing and reports the resolved-or-rejected reason", async () => {
  const all = followUp({ comments: [OWN, resolvedRecord([bullet("1", "a"), bullet("2", "b")], "2026-12-02T00:00:00Z")] });
  const result = await all.run();
  assert.equal(result.releaseIssue, null);
  assert.equal(result.reason, "skipped: every remaining deferred finding on issue 41 is resolved or rejected by the operator");
  assert.equal(all.runs.length, 0);
  const mixed = followUp({ comments: [OWN, resolvedRecord([bullet("1", "a")], "2026-12-02T00:00:00Z")] });
  mixed.context.rejected = new Set(["2".repeat(16)]);
  assert.match((await mixed.run()).reason, /is resolved or rejected by the operator$/);
});

test("followUp: a deferral-resolved comment from an untrusted author changes nothing", async () => {
  const h = followUp({ comments: [OWN, resolvedRecord([bullet("1", "a"), bullet("2", "b")], "2026-12-02T00:00:00Z", { author_association: "NONE", user: { login: "stranger", type: "User" } })] });
  assert.equal((await h.run()).releaseIssue, 800);
  assert.match(postedBody(h.runs), /first/);
});

test("followUp: a resolved record older than the newest link comment does not apply to the next bullet window", async () => {
  const h = followUp({ comments: [OWN, resolvedRecord([bullet("3", "a")], "2026-12-02T00:00:00Z"), linkComment("2026-12-03T00:00:00Z"), deferral(7, [bullet("3", "again")], "2026-12-04T00:00:00Z")] });
  assert.equal((await h.run()).releaseIssue, 800);
  assert.match(postedBody(h.runs), /again/);
});

// ADR 4242: --operator-focus-file drops the rejected fingerprints from the release-issue comment.
async function mergeWithFocus(repo, items) {
  const focusFile = path.join(repo.base, "focus.json");
  writeFileSync(focusFile, JSON.stringify({ items }));
  const runtime = makeRuntime(repo, { prView: { closingIssuesReferences: [{ number: 41 }] } });
  const ghJson = runtime.ghJson;
  runtime.ghJson = async (args) => {
    const p = args.find((a) => String(a).startsWith("repos/")) ?? "";
    if (p.endsWith("/issues/41/comments?per_page=100")) return [OWN];
    if (args[0] === "issue") return { milestone: { number: 5, title: "v1.2.0" } };
    if (p.startsWith(`repos/${REPO}/issues?milestone=5`)) return [RELEASE];
    return ghJson(args);
  };
  const runs = [];
  const run = runtime.runChild;
  runtime.runChild = async (cmd, args, env) => {
    runs.push(args);
    if (args[0] === "issue" && args[1] === "comment") return { code: 0, stdout: `${RELEASE_URL}\n`, stderr: "" };
    return run(cmd, args, env);
  };
  const result = await mergePr({ ...OPTIONS, operatorFocusFile: focusFile }, runtime);
  return { result, runs };
}

test("followUp: a fingerprint the operator rejected is not recorded through mergePr, the other bullet is", withRepo({}, async (repo) => {
  const { result, runs } = await mergeWithFocus(repo, [{ fingerprint: "1".repeat(16), decision: "reject: not a defect" }]);
  assert.equal(result.postMerge.deferralFollowUp.releaseIssue, 800);
  const body = postedBody(runs);
  assert.doesNotMatch(body, /first/);
  assert.match(body, /second/);
}));

test("followUp: a defer decision keeps the bullet", withRepo({}, async (repo) => {
  const { runs } = await mergeWithFocus(repo, [{ fingerprint: "1".repeat(16), decision: "defer" }]);
  const body = postedBody(runs);
  assert.match(body, /first/);
  assert.match(body, /second/);
}));

test("followUp: every fingerprint rejected posts no release-issue comment and no link comment and reports why", withRepo({}, async (repo) => {
  const { result, runs } = await mergeWithFocus(repo, [
    { fingerprint: "1".repeat(16), decision: "reject: no" },
    { fingerprint: "2".repeat(16), decision: "Reject: no" },
  ]);
  assert.equal(result.postMerge.deferralFollowUp.ok, true);
  assert.equal(result.postMerge.deferralFollowUp.releaseIssue, null);
  assert.match(result.postMerge.deferralFollowUp.reason, /^skipped: the operator rejected every remaining deferred finding on issue 41/);
  assert.equal(posted(runs).length + linked(runs).length, 0);
}));

const laterContext = (repo, extra = {}) => ({
  mainCheckout: repo.mainCheckout, cwd: process.cwd(), repo: OPTIONS.repo, pr: OPTIONS.pr, branch: BRANCH, headSha: git(repo.worktree, ["rev-parse", "HEAD"]),
  closingIssues: [], env: process.env, cleanupWorktree, ...extra,
});
const STUB_ENV = { ...process.env, GH_TOKEN: "t", DEV_LOOPS_GH_STUB: "1" };

test("a second run of the later steps after a failed deferralFollowUp link comment posts the findings once", withRepo({}, async (repo) => {
  // An untrusted copy of the source line on the release issue must not count as posted.
  const copy = { body: `<!-- dev-loops:deferral-follow-up -->\nDeferred gate findings from ${PR_URL}, which closed https://github.com/${REPO}/issues/41:`, created_at: "2026-12-02T00:00:00Z", author_association: "NONE", user: { login: "stranger", type: "User" } };
  const onRelease = [copy];
  const h = followUp();
  const { ghJson, runChild } = h.context;
  h.context.ghJson = async (args) => (args.some((a) => String(a).endsWith("/issues/800/comments?per_page=100")) ? onRelease : ghJson(args));
  let failLink = true;
  h.context.runChild = async (cmd, args) => {
    const result = await runChild(cmd, args);
    if (args[2] === "800") onRelease.push({ body: arg(args, "--body"), html_url: RELEASE_URL, created_at: "2026-12-02T00:00:00Z", author_association: "OWNER", user: { login: "mfittko", type: "User" } });
    return args[2] === "41" && failLink ? { code: 1, stdout: "", stderr: "link failed" } : result;
  };
  useMergeFake(h.context);
  const context = laterContext(repo, { closingIssues: [41], env: STUB_ENV });
  const first = await runPostMergeSteps(context, { board: async () => ({ ok: true }) });
  assert.equal(first.deferralFollowUp.ok, false);
  failLink = false;
  const second = await runPostMergeSteps(context, { board: async () => ({ ok: true }) });
  assert.deepEqual([second.deferralFollowUp.ok, second.deferralFollowUp.comment], [true, RELEASE_URL]);
  assert.equal(posted(h.runs).length, 1, "one release-issue comment");
  assert.equal(linked(h.runs).length, 2, "the failed link comment and the one that landed");
}));

test("a second run of the later steps after a failed board move moves the card", withRepo({}, async (repo) => {
  const board = new Map([[7, "In Progress"]]);
  const context = laterContext(repo, { env: STUB_ENV });
  useMergeFake(withBoard(repo, {}, { board, failOn: "updateProjectV2ItemFieldValue" }));
  const first = await runPostMergeSteps(context);
  assert.equal(first.board.results[0].skipped, true);
  assert.equal(board.get(7), "In Progress");
  useMergeFake(withBoard(repo, {}, { board }));
  await runPostMergeSteps(context);
  assert.equal(board.get(7), "Done");
}));

for (const step of ["fastForward", "worktreeCleanup", "actions"]) {
  test(`a second run of the later steps after a failed ${step} step completes them`, withRepo({ actions: [{ name: "touch-marker", run: `touch ${MARKER}` }] }, async (repo) => {
    const context = laterContext(repo);
    const first = await runPostMergeSteps(context, { [step]: async () => { throw new Error("step failed"); } });
    assert.match(first[step].reason, /step failed/);
    const second = await runPostMergeSteps(context);
    assert.equal(second.fastForward.status === "fast_forwarded" || second.fastForward.status === "already_up_to_date", true, JSON.stringify(second.fastForward));
    for (const name of ["worktreeCleanup", "deferralFollowUp", "board", "actions"]) assert.equal(second[name].ok, true, `${name}: ${JSON.stringify(second[name])}`);
    assert.equal(existsSync(repo.worktree), false);
    assert.equal(localMain(repo), originMain(repo));
  }));
}
