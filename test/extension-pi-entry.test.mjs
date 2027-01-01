// The answers of the Pi entry per input: the answer, the exit code and the order of the commands and writes.
import { test, afterAll } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { gitEnvNoDirOverrides } from "@dev-loops/core/loop/git-env";
import registerExtension from "../extension/index.ts";
import { createPostMergeUpdateHook, PRE_PR_READY_GATE_SCRIPT } from "../extension/post-merge-update.ts";
import { useGhBridge } from "./_helpers.mjs";

const root = mkdtempSync(path.join(os.tmpdir(), "pi-entry-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

// The hook reads GH_REPO, so the shell that starts the tests must not set it.
const shellRepo = process.env.GH_REPO;
delete process.env.GH_REPO;
afterAll(() => { if (shellRepo !== undefined) process.env.GH_REPO = shellRepo; });

// The later steps run only when the origin of the main checkout names the merged repository.
const managed = path.join(root, "managed");
mkdirSync(managed);
writeFileSync(path.join(managed, ".devloops"), "version: 1\n");
for (const args of [["init", "--quiet"], ["config", "remote.origin.url", "git@github.com:o/n.git"]]) {
  execFileSync("git", args, { cwd: managed, env: gitEnvNoDirOverrides() });
}

function toolCall(approvalDir) {
  const events = new Map();
  const env = { DEVLOOPS_APPROVAL_TEST_MODE: "1", DEVLOOPS_APPROVAL_DIR: approvalDir };
  registerExtension({ on: (e, h) => events.set(e, h), registerCommand() {}, exec: async () => ({ code: 0 }) }, { approvalEnv: env });
  return events.get("tool_call");
}
const grantCount = (dir) => (existsSync(path.join(dir, "merge-owner")) ? readdirSync(path.join(dir, "merge-owner")).length : 0);

const WRAPPER = "dev-loops-run scripts/github/merge-pr.mjs --repo o/n --pr 5 --human-approved-by u";

test.each([
  ["readable: the merge wrapper call passes and writes one grant", { command: WRAPPER }, false, undefined, 1],
  ["unreadable: an unusable approval directory passes and writes nothing", { command: WRAPPER }, true, undefined, 0],
  ["refused: a raw merge is blocked and writes nothing", { command: "gh pr merge 5" }, false, "RAW-GH-PR-MERGE-BYPASS", 0],
  ["refused: a raw merge in a wait-until probe is blocked", { command: "dev-loops loop wait-until -- gh pr merge 5" }, false, "RAW-GH-PR-MERGE-BYPASS", 0],
])("Pi tool_call, %s", async (_name, input, unusable, rule, grants) => {
  const dir = path.join(mkdtempSync(path.join(root, "ap-")), "approvals");
  if (unusable) writeFileSync(dir, "a file, not a directory");
  const answer = await toolCall(dir)({ toolName: "bash", input }, { cwd: managed });
  if (rule) {
    assert.equal(answer.block, true);
    assert.ok(answer.reason.includes(rule), answer.reason);
  } else assert.deepEqual(answer, { block: false });
  if (unusable) assert.equal(readFileSync(dir, "utf8"), "a file, not a directory");
  else assert.equal(grantCount(dir), grants);
});

const REMOTES = "git config --get-regexp '^remote\\..*\\.(url|gh-resolved)$'";
const ORIGIN = "remote.origin.url git@github.com:o/n.git\n";
const UPSTREAM = `${ORIGIN}remote.upstream.url git@github.com:u/n.git\n`;

function typedHook({ fail = () => null, postMergeSteps, remotes = ORIGIN } = {}) {
  const commands = [];
  const notes = [];
  const exec = async (command) => {
    commands.push(command);
    const failed = fail(command);
    if (failed) return failed;
    const stdout = command === "git rev-parse --show-toplevel" ? `${managed}\n`
      : command === REMOTES ? remotes
        : command === "git worktree list" ? `${managed}  deadbeef [main]\n`
          : command.endsWith("rev-parse --symbolic-full-name HEAD") ? "refs/heads/main\n" : "";
    return { code: 0, stdout, stderr: "", killed: false };
  };
  const ctx = { cwd: managed, hasUI: true, ui: { notify: (message, level) => notes.push([level, message]) } };
  return { hook: createPostMergeUpdateHook({ exec, postMergeSteps }), commands, notes, ctx };
}
const RESOLVE = ["git rev-parse --show-toplevel", REMOTES];

test.each([
  ["readable: a typed merge runs and gives its exit code", "gh pr merge 5", () => null, 0, [...RESOLVE, "gh pr merge 5", REMOTES]],
  ["refused: a failed merge gives its exit code and queues nothing", "gh pr merge 5", (c) => c.startsWith("gh pr merge") && { code: 1, stderr: "not mergeable" }, 1, [...RESOLVE, "gh pr merge 5"]],
  ["unreadable: no origin still runs the typed merge", "gh pr merge 5", (c) => c.startsWith("git config") && { code: 1 }, 0, [...RESOLVE, "gh pr merge 5"]],
  ["refused: a ready flip without a number", "gh pr ready", () => null, 1, RESOLVE],
  ["refused: a ready flip that fails the gate", "gh pr ready 5", (c) => c.startsWith(PRE_PR_READY_GATE_SCRIPT) && { code: 1, stderr: '{"error":"no draft_gate"}' }, 1, [...RESOLVE, `${PRE_PR_READY_GATE_SCRIPT} --repo o/n --pr 5`]],
])("Pi user_bash, %s", async (_name, command, fail, exitCode, expected) => {
  const { hook, commands, ctx } = typedHook({ fail });
  const answer = await hook.onUserBash({ command, cwd: managed }, ctx);
  assert.equal(answer.result.exitCode, exitCode);
  assert.deepEqual(commands, expected);
  if (exitCode !== 0) {
    await hook.onAgentEnd({}, ctx);
    assert.deepEqual(commands, expected);
  }
});

test("Pi user_bash, unreadable: a directory outside a repository passes through", async () => {
  const { hook, commands, ctx } = typedHook({ fail: (c) => c.startsWith("git rev-parse") && { code: 128 } });
  assert.equal(await hook.onUserBash({ command: "gh pr merge 5", cwd: managed }, ctx), undefined);
  assert.deepEqual(commands, [RESOLVE[0]]);
});

const STEPS = ["fastForward", "worktreeCleanup", "deferralFollowUp", "board", "actions"];
const MERGED = { state: "MERGED", headRefName: "feat", headRefOid: "a".repeat(40), closingIssuesReferences: [{ number: 7 }] };

// The later steps record their run and context. `failing` names a step that throws until `heal` is called.
function recordingSteps(failing) {
  const ran = [];
  const contexts = [];
  let broken = failing;
  const steps = Object.fromEntries(STEPS.map((name) => [name, async (context) => {
    ran.push(name);
    contexts.push(context);
    if (name === broken) throw new Error(`${name} broke`);
    return name === "fastForward" ? { status: "fast_forwarded" } : { ok: true, results: [] };
  }]));
  return { steps, ran, contexts, heal: () => { broken = undefined; } };
}
const fakePr = (view) => useGhBridge(async () => (view ? { code: 0, stdout: JSON.stringify(view), stderr: "" } : { code: 1, stdout: "", stderr: "HTTP 502" }));
const typedMerge = async ({ hook, ctx }) => {
  await hook.onUserBash({ command: "gh pr merge 5", cwd: managed }, ctx);
  await hook.onAgentEnd({}, ctx);
};

test("after a typed merge, agent_end runs the later steps of the merge command in order", async () => {
  fakePr(MERGED);
  const { steps, ran, contexts } = recordingSteps();
  const session = typedHook({ postMergeSteps: steps });
  await typedMerge(session);
  assert.deepEqual(session.commands, [...RESOLVE, "gh pr merge 5", REMOTES, "git worktree list"]);
  assert.deepEqual(ran, STEPS);
  const { mainCheckout, repo, pr, branch, headSha, closingIssues } = contexts[0];
  assert.deepEqual({ mainCheckout, repo, pr, branch, headSha, closingIssues },
    { mainCheckout: managed, repo: "o/n", pr: 5, branch: "feat", headSha: MERGED.headRefOid, closingIssues: [7] });
  assert.deepEqual(session.notes.at(-1), ["info", "Post-merge steps completed for PR #5"]);
});

test.each(STEPS)("a failed %s step warns, and a second typed merge repeats only that step", async (failing) => {
  fakePr(MERGED);
  const { steps, ran, heal } = recordingSteps(failing);
  const session = typedHook({ postMergeSteps: steps });
  await typedMerge(session);
  assert.deepEqual(ran, STEPS);
  const [level, message] = session.notes.at(-1);
  assert.equal(level, "warning");
  assert.ok(message.includes(`${failing}: ${failing} broke`) && message.includes("Run `gh pr merge 5 --repo o/n` again"), message);
  heal();
  ran.length = 0;
  await typedMerge(session);
  assert.deepEqual(ran, [failing]);
  ran.length = 0;
  await typedMerge(session);
  assert.deepEqual(ran, []);
});

test.each([
  ["an open PR (merge queued with --auto)", { ...MERGED, state: "OPEN" }, "not merged"],
  ["an unreadable PR", null, "skipped"],
])("after a typed merge, %s runs no later step, names the recovery and keeps another merge's actions", async (_name, view, text) => {
  fakePr(view);
  const { steps, ran } = recordingSteps();
  const session = typedHook({ postMergeSteps: steps });
  await session.hook.onUserBash({ command: "git merge feature", cwd: managed }, session.ctx);
  await typedMerge(session);
  assert.deepEqual(ran, []);
  assert.ok(session.commands.some((command) => command.includes("run-post-merge-actions")), session.commands.join("\n"));
  const [level, message] = session.notes.at(-1);
  assert.equal(level, "warning");
  assert.ok(message.includes(text) && message.includes("gh pr merge 5 --repo o/n"), message);
});

test("the actions step of a typed merge runs the runner with node and reads its failed result", async () => {
  fakePr(MERGED);
  const { steps: { actions: _default, ...steps } } = recordingSteps();
  const failed = JSON.stringify({ ok: false, results: [{ name: "deploy", status: "failed", detail: "boom" }] });
  const session = typedHook({ postMergeSteps: steps, fail: (c) => c.startsWith("node ") && { code: 1, stdout: failed } });
  await typedMerge(session);
  const command = session.commands.at(-1);
  assert.match(command, /^node .*run-post-merge-actions\.mts.* --repo-root .* --pr 5$/);
  assert.match(session.notes.at(-1)[1], /actions: deploy: boom/);
});

test("a finished deferral step that needs a manual step shows it", async () => {
  fakePr(MERGED);
  const { steps } = recordingSteps();
  const session = typedHook({ postMergeSteps: { ...steps, deferralFollowUp: async () => ({ ok: true, recovery: "post the bullets by hand" }) } });
  await typedMerge(session);
  assert.ok(session.notes.some(([level, message]) => level === "warning" && message.includes("post the bullets by hand")));
});

// The real result shapes of `_merge-post-steps`, `cleanupWorktree`, `syncBoardStatus` and the actions runner.
const originSkip = "skipped: the main checkout /m has origin x/y, not --repo o/n";
const boardRow = (reason) => ({ ok: true, results: [{ target: 7, ok: true, skipped: true, reason }] });
const cleanup = (reason) => ({ ok: true, removed: null, reason });
test.each([
  ["a board skip after a failed lookup", "board", boardRow("HTTP 502"), "board: HTTP 502"],
  ["a board skip for a broken settings file", "board", boardRow("Invalid .devloops"), "board: Invalid .devloops"],
  ["no board configured", "board", boardRow("board not configured"), null],
  ["an item that is not on the board", "board", boardRow('Item #7 not found in project "Q" for repo "o/n"'), null],
  ["a kept worktree", "worktreeCleanup", cleanup("skipped: git did not remove /w without --force: dirty"), "git did not remove /w"],
  ["no linked worktree", "worktreeCleanup", cleanup("skipped: no linked worktree under tmp/worktrees/dev-loops/ has branch feat checked out"), null],
  ["an origin skip of the cleanup", "worktreeCleanup", cleanup(originSkip), "worktreeCleanup: skipped: the main checkout"],
  ["an origin skip of the deferral step", "deferralFollowUp", { ok: true, releaseIssue: null, comment: null, reason: originSkip, recovery: null }, "deferralFollowUp: skipped: the main checkout"],
  ["an origin skip of the board", "board", { ok: true, results: [], reason: originSkip }, "board: skipped: the main checkout"],
  ...[
    "git could not delete refs/heads/feat (lock); recovery: run `git update-ref -d refs/heads/feat abc` from the main checkout",
    "skipped: cannot list worktrees (error)",
  ].map((reason) => [`a branch left by a failure: ${reason}`, "worktreeCleanup", { ok: true, removed: "/w", branch: { deleted: false, reason } }, `worktreeCleanup: ${reason}`]),
  ...["deleted", "skipped: no local branch feat", "kept: refs/heads/feat is at abc, not the merged head def", "kept: /w has feat checked out"]
    .map((reason) => [`a finished branch result: ${reason}`, "worktreeCleanup", { ok: true, removed: "/w", branch: { deleted: reason === "deleted", reason } }, null]),
  ["a failed action", "actions",{ ok: false, results: [{ name: "a", status: "skipped", detail: "no change" }, { name: "deploy", status: "failed", detail: "run failed: exit code 2" }] }, "actions: deploy: run failed: exit code 2"],
])("after a typed merge, %s", async (_name, step, result, warning) => {
  fakePr(MERGED);
  const { steps } = recordingSteps();
  const session = typedHook({ postMergeSteps: { ...steps, [step]: async () => result } });
  await typedMerge(session);
  const [level, message] = session.notes.at(-1);
  assert.equal(level, warning ? "warning" : "info", message);
  if (warning) assert.ok(message.includes(warning), message);
});

test.each([
  ["no repo flag", "gh pr merge 5", true],
  ["the slug of this repository", "gh pr merge 5 --repo O/N", true],
  ["another repository in the attached -R form", "gh pr merge 5 -Rx/y", false],
  ["another repository in GH_REPO", "export GH_REPO=x/y; gh pr merge 5", false],
  ["a preceding cd", "cd ../other && gh pr merge 5", false],
  ["a preceding cd and the origin slug", "cd ../other && gh pr merge 5 --repo o/n", false],
  ["a cd after an echoed merge call", 'echo "gh pr merge 5" && cd ../other && gh pr merge 5', false],
  ["a cd after a merge call in a comment", "# gh pr merge for the docs repo\ncd ../docs\ngh pr merge 5", false],
  ["-r before the number", "gh pr merge -r 5", true],
  ["-r after the number", "gh pr merge 5 -r", true],
  ["-R and the origin slug before the number", "gh pr merge -R o/n 5", true],
  ["-r and no number", "gh pr merge -r", false],
  ["GH_REPO of another repository in the environment", "gh pr merge 5", false, { env: "x/y" }],
  ["an upstream remote", "gh pr merge 5", false, { remotes: UPSTREAM }],
  ["an upstream remote and origin marked base", "gh pr merge 5", true, { remotes: `${UPSTREAM}remote.origin.gh-resolved base\n` }],
  ["upstream marked base", "gh pr merge 5", false, { remotes: `${UPSTREAM}remote.upstream.gh-resolved base\n` }],
  ["origin marked with another repository", "gh pr merge 5", false, { remotes: `${ORIGIN}remote.origin.gh-resolved x/y\n` }],
  // The first read resolves the repository, the second one reads for the merge.
  ["unreadable remotes", "gh pr merge 5", false, { fail: ((reads) => (c) => c === REMOTES && ++reads > 1 && { code: 1 })(0) }],
  ["an upstream remote and the origin slug", "gh pr merge 5 --repo o/n", true, { remotes: UPSTREAM }],
  // A flag with a value other than the repository is outside the plain form.
  ["a numeric subject after the number", "gh pr merge 5 -t 2026", false],
  ["a numeric subject before the number", "gh pr merge -t 2026 5", false],
  ["a quoted subject", 'gh pr merge --subject "Release 2026" 5', false],
  ["a numeric body", "gh pr merge --squash --body 7 5", false],
  ["a numeric subject and no number", "gh pr merge -t 2026", false],
  ["an attached quoted subject and the origin slug", 'gh pr merge --repo o/n -t"Release 7 notes" 5', false],
  ["a clustered quoted subject and the origin slug", 'gh pr merge --repo o/n -dt"Release 7 notes" 5', false],
  ["a partly quoted subject and the origin slug", 'gh pr merge --repo o/n -t Release" 7 notes" 5', false],
  ["the --repo= form and clustered switches", "gh pr merge --repo=o/n -sd 5", true],
  ["two numbers", "gh pr merge 5 6 --repo o/n", false],
  // Without the origin slug, only one plain `gh pr merge` call counts.
  ["env -C", "env -C ../other gh pr merge 5", false],
  ["env --chdir", "env --chdir=../other gh pr merge 5", false],
  ["GIT_DIR", "GIT_DIR=../other/.git gh pr merge 5", false],
  ["env -C and the origin slug", "env -C ../other gh pr merge 5 --repo o/n", false],
  ["a second command on a new line", "gh pr merge 5\ncd ../other", false],
  ["a redirect", "gh pr merge 5 > log", false],
  ["a preceding command", "true; gh pr merge 5", false],
  ["an expansion", "gh pr merge 5 $FLAGS", false],
  ["a brace expansion", "gh pr merge 5 {-Rx/y,-d}", false],
  ["a quoted flag", 'gh pr merge 5 "-Rx/y"', false],
  ["a substitution in a quoted body", 'gh pr merge 5 -b "$(cat notes)"', false],
  ["a pull request URL as the body", "gh pr merge 5 -b https://github.com/x/y/pull/5", false],
  ["plain flags", "gh pr merge 5 --squash --delete-branch", true],
  ["a following command", "gh pr merge 5 && echo done", false],
  ["a prefix assignment", "FOO=1 gh pr merge 5", false],
  ["the command wrapper", "command gh pr merge 5", false],
  ["a repo flag as the quoted body after a value flag", 'gh pr merge 5 -t -b "-Rx/y"', false],
  ["a subshell merge after a git merge", "git merge x && (gh pr merge 5)", false],
])("a typed merge with %s queues the later steps: %s", async (_name, command, queued, { env, ...facts } = {}) => {
  fakePr(MERGED);
  const { steps, ran, contexts } = recordingSteps();
  const session = typedHook({ postMergeSteps: steps, ...facts });
  if (env) process.env.GH_REPO = env;
  try {
    await session.hook.onUserBash({ command, cwd: managed }, session.ctx);
  } finally {
    delete process.env.GH_REPO;
  }
  const notes = [...session.notes];
  await session.hook.onAgentEnd({}, session.ctx);
  assert.deepEqual(ran, queued ? STEPS : []);
  if (queued) assert.equal(contexts[0].pr, 5);
  else assert.match(notes.at(-1)[1], /For a pull request of o\/n, run `gh pr merge <number> --repo o\/n` again/);
});

// The dev-loops origin makes the `pi update` of the older steps reachable.
const OWN = "remote.origin.url git@github.com:mfittko/dev-loops.git\n";

test.each([
  "env -C ../other gh pr merge 5",
  "env -C ../other gh pr merge 5 --repo mfittko/dev-loops",
  "FOO=1 gh pr merge 5",
])("a typed merge behind env or an assignment passes through with the warning: %s", async (command) => {
  const { steps, ran } = recordingSteps();
  const session = typedHook({ postMergeSteps: steps, remotes: OWN });
  assert.equal(await session.hook.onUserBash({ command, cwd: managed }, session.ctx), undefined);
  await session.hook.onAgentEnd({}, session.ctx);
  assert.deepEqual(ran, []);
  // No merge run, `pi update`, older fast-forward, older cleanup or `postMerge.actions` command.
  assert.deepEqual(session.commands, RESOLVE);
  assert.match(session.notes.at(-1)[1], /run `gh pr merge <number> --repo mfittko\/dev-loops` again/);
});

// The later steps compare the merged slug with the real origin of the main checkout.
const setOrigin = (slug) => execFileSync("git", ["config", "remote.origin.url", `git@github.com:${slug}.git`], { cwd: managed, env: gitEnvNoDirOverrides() });

test.each([
  ["alone repeats no fast-forward", [], false],
  ["beside a git merge keeps the older fast-forward", ["git merge feature"], true],
])("a second typed merge in the dev-loops repository %s", async (_name, others, fastForwards) => {
  fakePr(MERGED);
  const { steps, ran, heal } = recordingSteps("board");
  const session = typedHook({ postMergeSteps: steps, remotes: OWN });
  setOrigin("mfittko/dev-loops");
  try {
    await typedMerge(session);
    heal();
    ran.length = 0;
    session.commands.length = 0;
    for (const command of others) await session.hook.onUserBash({ command, cwd: managed }, session.ctx);
    await typedMerge(session);
  } finally {
    setOrigin("o/n");
  }
  assert.deepEqual(ran, ["board"]);
  assert.equal(session.commands.some((command) => command.endsWith(" fetch origin main")), fastForwards, session.commands.join("\n"));
});

// No command reader sees these forms: Pi runs them, the entry queues nothing, and only the text test warns.
test.each([
  ["a subshell", "(gh pr merge 5)", RESOLVE, 1, () => null],
  ["sudo", "sudo gh pr merge 5", RESOLVE, 1, () => null],
  ["a help request", "gh pr merge --help", [], 0, () => null],
  ["a help request in a subshell", "(gh pr merge --help)", [], 0, () => null],
  ["sudo outside a repository", "sudo gh pr merge 5", [RESOLVE[0]], 0, (c) => c.startsWith("git rev-parse") && { code: 128 }],
])("a typed merge behind %s passes through", async (_name, command, commands, warnings, fail) => {
  const session = typedHook({ fail });
  assert.equal(await session.hook.onUserBash({ command, cwd: managed }, session.ctx), undefined);
  assert.deepEqual(session.commands, commands);
  assert.equal(session.notes.length, warnings);
  if (warnings) assert.match(session.notes[0][1], /run `gh pr merge <number> --repo o\/n` again/);
});

// A command with more than one merge, or a failed one, gets no later steps, and one warning when a merge may target this repository.
test.each([
  ["two merges of this repository", "gh pr merge 5 && gh pr merge 6", 1],
  ["this repository, then another one", "gh pr merge 5 && gh pr merge 1 --repo x/y", 1],
  ["another repository, then this one", "gh pr merge 1 --repo x/y && gh pr merge 5 --repo o/n", 1],
  ["another repository, then an unseen merge", "gh pr merge 1 --repo x/y && (gh pr merge 5)", 1],
  ["two merges of another repository", "gh pr merge 1 --repo x/y && gh pr merge 2 --repo x/y", 0],
  ["a failed command after a merge", "gh pr merge 5; false", 1, () => ({ code: 1 })],
  ["a failed plain call that may have merged", "gh pr merge 5 --squash --delete-branch", 1, () => ({ code: 1 })],
  ["a ready flip, then a merge", "gh pr ready 5 && gh pr merge 5 --squash", 1],
  ["a ready flip of another repository, then a merge", "gh pr ready 1 --repo x/y && gh pr merge 5", 1],
  ["a ready flip, then a merge of another repository", "gh pr ready 5 && gh pr merge 1 --repo x/y", 0],
])("a typed command with %s queues no later step", async (_name, command, warnings, result) => {
  const { steps, ran } = recordingSteps();
  const session = typedHook({ postMergeSteps: steps, fail: (c) => c === command && result?.() });
  await session.hook.onUserBash({ command, cwd: managed }, session.ctx);
  const notes = [...session.notes];
  await session.hook.onAgentEnd({}, session.ctx);
  assert.deepEqual(ran, []);
  assert.equal(notes.length, warnings, notes.join("\n"));
  if (warnings) assert.match(notes[0][1], /run `gh pr merge <number> --repo o\/n` again/);
});

test.each([
  ["a readable origin", () => null, /run `gh pr merge <number> --repo o\/n` again/],
  ["an unreadable origin", (c) => c.startsWith("git config") && { code: 1 }, /Repair remote\.origin\.url first, then run `gh pr merge <number> --repo <owner\/name>` again/],
])("a typed merge without a PR number and with %s names the recovery", async (_name, fail, recovery) => {
  const session = typedHook({ fail });
  await session.hook.onUserBash({ command: "gh pr merge --squash", cwd: managed }, session.ctx);
  assert.match(session.notes.at(-1)[1], recovery);
});
