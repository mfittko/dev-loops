// Every dev-loops hook deny ends with exactly one marker line (OPS-POLICY-HOOK-DENIAL-RECOVERABLE,
// OPS-HOOK-STOP-CLASS): `policy-hook: <id>; compliant form: <text>` or `stop: <class>; <id>; <reason>`.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";
import { POLICY_HOOK_COMPLIANT_FORMS, TERMINAL_STOP_REASONS, decideBashGateDeny, decideSubagentHarnessCliDeny, withHookMarker } from "../src/loop/bash-gate-decisions.mjs";
import {
  decideAgentDispatch, decideBashGate, decideCoordinatorWriteGuard, decideFixerWriteGuard, decideJudgeWriteGuard,
  decideSubagentStopGuard, decideWorkerWriteGuard, decideWorktreeCheckoutGuard, decideWriteGuard,
} from "../src/claude/hook-decisions.mjs";
import { ASK_APPROVAL_RECOVERY, buildApprovalQuestion } from "../src/github/ask-merge-approval.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

const POLICY_KEYS = [
  "OPS-NO-INLINE-INTERPRETER", "COPILOT-FOLLOWUP-WAIT-TOOLS", "OPS-NO-TIMEOUT-WRAPPER", "OPS-NO-PATTERN-KILL", "OPERATOR-DECISION-RECORDER",
  "SUBISSUE-NO-ADHOC-BYPASS", "COPILOT-FOLLOWUP-REPLY-RESOLVE-HELPER", "COPILOT-FOLLOWUP-REQUEST-HELPER-ONLY",
  "ADR-TRIPWIRE-STANDING-WAIVER", "WORKTREE-NO-STASH", "RAW-GH-WRAPPER-ONLY", "OPS-DRAFT-FIRST-PR", "OPERATOR-OWNED-LINE",
  "COORDINATOR-VERIFY-BOUNDARY", "OPS-EDITOR-TOOL-WRITES", "COORDINATOR_DELEGATION_BOUNDARY", "GATE_COORDINATOR_REQUIRED", "JUDGE_READ_BOUNDARY",
  "FIXER_PULL_LINE", "JUDGE_WRITE_BOUNDARY", "WORKTREE-WRONG-CHECKOUT-GUARD", "FIXER_NO_GRANT",
  "WORKER_PULL_LINE", "WORKER_NO_GRANT",
  "AGENT_OVERRIDE_NAMESPACED_DISPATCH", "GATE_COORDINATOR_DISPATCH_SCOPE", "GATE_DISPATCH_NOT_VERBATIM",
  "MAIN_AGENT_FIXER_VIA_COORDINATOR",
  "MERGE_ASK_APPROVAL_NAME_HIT", "LOCAL-COMMIT-BEFORE-EXIT", "SUBAGENT_HARNESS_CLI",
];
const STOP_KEYS = [
  "STOP-HUMAN-MERGE-001", "RAW-GH-PR-MERGE-BYPASS", "WORKTREE-SUBAGENT-PUSH-GUARD", "MAIN-AGENT-ORCHESTRATOR-PUSH", "GATE-COMMENT-DRAFT-REQUIREMENTS",
  "SUBAGENT_EXTERNAL_WRITE", "MAIN_AGENT_READONLY_BOUNDARY", "FIXER_MUTATION_BOUNDARY", "MERGE-ASK-APPROVAL", "HOOK_GUARD_FAILED",
];

test("the two marker maps are frozen, pinned and disjoint, and every stop class is escalate or process-change", () => {
  assert.deepEqual(Object.keys(POLICY_HOOK_COMPLIANT_FORMS), POLICY_KEYS);
  assert.deepEqual(Object.keys(TERMINAL_STOP_REASONS), STOP_KEYS);
  assert.ok(Object.isFrozen(POLICY_HOOK_COMPLIANT_FORMS) && Object.isFrozen(TERMINAL_STOP_REASONS));
  assert.ok(POLICY_KEYS.every((k) => !STOP_KEYS.includes(k)));
  for (const [id, { class: cls, reason }] of Object.entries(TERMINAL_STOP_REASONS)) {
    assert.ok(["escalate", "process-change"].includes(cls), id);
    assert.equal(reason.split(/[.!?](?:\s|$)/).filter(Boolean).length, 1, `${id} reason is one sentence`);
  }
  assert.deepEqual(STOP_KEYS.filter((k) => TERMINAL_STOP_REASONS[k].class === "process-change"), ["HOOK_GUARD_FAILED"]);
});

const BASH = { repoSlug: "o/r", managedRepoSlug: "o/r", inManagedContext: true };
const bash = (command, over = {}) => decideBashGate({ command, ...BASH, ...over }).reason;
const fixerCheckouts = [{ root: "/r", branch: "b" }];
const IDENT = "f1-0123abcd";
const pointer = (id) => `Run \`dev-loops-run scripts/github/pull-work-order.mjs ${id}\`; follow its printed work order exactly. Exit 1: report its JSON verbatim, stop.`;
// An inherited git or coordinator variable would change a fixture outcome.
const cleanEnv = (env = {}) => {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    !k.startsWith("GIT_") && !["DEVLOOPS_COORDINATOR_READONLY", "DEVLOOPS_COMMIT_AUTH_PENDING", "DEVLOOPS_ALLOW_MAIN"].includes(k)));
  return { ...inherited, ...env };
};
const hook = (script, input, env = {}) => {
  const r = spawnSync("node", ["--import", path.join(root, "test/github/ask-approval-userinfo-preload.mjs"), path.join(root, ".claude/hooks", script)], {
    input: JSON.stringify(input), encoding: "utf8", env: cleanEnv(env), timeout: 10000,
  });
  assert.equal(r.error, undefined, `${script} did not finish: ${r.error}`);
  return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason : r.stderr.trim();
};
const approvalText = buildApprovalQuestion({ repo: "o/r", pr: 7, headSha: "a".repeat(40), patchId: "c".repeat(40) });

const FIXTURES = {
  "OPS-NO-INLINE-INTERPRETER": () => bash("node -e 'x'"),
  "COPILOT-FOLLOWUP-WAIT-TOOLS": () => bash("nohup node scripts/github/probe-copilot-review.mjs --pr 5 > /tmp/x.log 2>&1 &"),
  "OPS-NO-TIMEOUT-WRAPPER": () => bash("timeout 30 dev-loops-run cli/index.mjs gate resolve-validation"),
  "OPS-NO-PATTERN-KILL": () => bash("pkill -f x"),
  "OPERATOR-DECISION-RECORDER": () => bash("dev-loops-run cli/index.mjs decision record --kind accept", { agentType: "developer" }),
  "SUBISSUE-NO-ADHOC-BYPASS": () => bash("gh api -X POST repos/o/r/issues/5/sub_issues -f child=6"),
  "COPILOT-FOLLOWUP-REPLY-RESOLVE-HELPER": () => bash("gh api graphql -f query='mutation { resolveReviewThread }'"),
  "COPILOT-FOLLOWUP-REQUEST-HELPER-ONLY": () => bash("gh api -X POST repos/o/r/pulls/5/requested_reviewers -f reviewers[]=x"),
  "ADR-TRIPWIRE-STANDING-WAIVER": () => bash("gh pr edit 5 --body hello"),
  "WORKTREE-NO-STASH": () => bash("git stash"),
  "RAW-GH-WRAPPER-ONLY": () => bash("gh issue close 5"),
  "OPS-DRAFT-FIRST-PR": () => bash("gh pr create --fill"),
  "OPERATOR-OWNED-LINE": () => hook("pre-tool-use-bash-gate.mjs", { tool_name: "Bash", tool_input: { command: "gh issue comment 5 --body hi" }, cwd: root }),
  "COORDINATOR-VERIFY-BOUNDARY": () => bash("bun run verify", { agentType: "dev-loop", enforceCoordinator: true }),
  "OPS-EDITOR-TOOL-WRITES": () => bash("echo x > src/a.mjs", { agentType: "developer", shellWrites: [{ path: "src/a.mjs", op: "write", unresolvable: false, repoMutation: true, existingFile: true }] }),
  COORDINATOR_DELEGATION_BOUNDARY: () => decideCoordinatorWriteGuard({ filePath: "a", isRepoMutation: true, enforce: true, agentType: "dev-loop" }).reason,
  GATE_COORDINATOR_REQUIRED: () => decideAgentDispatch({ callerAgentType: "dev-loop", targetAgentType: "judge", prompt: "x" }).reason,
  JUDGE_READ_BOUNDARY: () => bash("ls", { agentType: "judge" }),
  FIXER_PULL_LINE: () => bash(`cd /x && dev-loops-run scripts/github/pull-work-order.mjs ${IDENT}`, { agentType: "fixer" }),
  JUDGE_WRITE_BOUNDARY: () => decideJudgeWriteGuard({ agentType: "judge", targetPath: "/x", gateJudgeRoots: [] }).reason,
  "WORKTREE-WRONG-CHECKOUT-GUARD": () => decideWorktreeCheckoutGuard({ filePath: "f", activeWorktreeRoot: "/w", isMainCheckoutTracked: true }).reason,
  FIXER_NO_GRANT: () => decideFixerWriteGuard({ agentType: "fixer", targetPath: "/r/x", checkouts: fixerCheckouts, grants: [] }).reason,
  WORKER_PULL_LINE: () => bash("dev-loops-run scripts/github/pull-work-order.mjs --role=developer", { agentType: "developer" }),
  WORKER_NO_GRANT: () => decideWorkerWriteGuard({ agentType: "developer", targetPath: "/r/x", checkouts: fixerCheckouts, grants: [] }).reason,
  AGENT_OVERRIDE_NAMESPACED_DISPATCH: () => decideAgentDispatch({ targetAgentType: "dev-loops:fixer", agentOverrides: "fixer" }).reason,
  GATE_COORDINATOR_DISPATCH_SCOPE: () => decideAgentDispatch({ callerAgentType: "gate-coordinator", targetAgentType: "fixer" }).reason,
  GATE_DISPATCH_NOT_VERBATIM: () => decideAgentDispatch({ callerAgentType: "gate-coordinator", targetAgentType: "review", prompt: "hi" }).reason,
  MAIN_AGENT_FIXER_VIA_COORDINATOR: () => decideAgentDispatch({ targetAgentType: "fixer", prompt: "fix it" }).reason,
  MERGE_ASK_APPROVAL_NAME_HIT: () => hook("pre-tool-use-approval-guard.mjs", { tool_name: "Bash", tool_input: { command: "cat .claude/hooks/post-tool-use-ask-approval.mjs" }, cwd: root }),
  "LOCAL-COMMIT-BEFORE-EXIT": () => decideSubagentStopGuard({ cwd: "/a/tmp/worktrees/x", porcelain: " M a" }).reason,
  SUBAGENT_HARNESS_CLI: () => bash("claude -p hi", { agentType: "developer" }),
  "STOP-HUMAN-MERGE-001": () => bash("gh pr merge 5", { humanMergeOnly: true }),
  "RAW-GH-PR-MERGE-BYPASS": () => bash("gh pr merge 5"),
  "WORKTREE-SUBAGENT-PUSH-GUARD": () => bash("git push --force origin b", { agentType: "developer" }),
  "MAIN-AGENT-ORCHESTRATOR-PUSH": () => bash("DEVLOOPS_ALLOW_MAIN=1 git push origin main"),
  "GATE-COMMENT-DRAFT-REQUIREMENTS": () => bash("gh pr ready 5"),
  SUBAGENT_EXTERNAL_WRITE: () => bash("gh issue comment 5 --body hi", { agentType: "developer" }),
  MAIN_AGENT_READONLY_BOUNDARY: () => decideWriteGuard({ filePath: "a", isRepoMutation: true, enforce: true }).reason,
  FIXER_MUTATION_BOUNDARY: () => decideFixerWriteGuard({ agentType: "fixer", targetPath: "/r/x", symlinked: true, checkouts: fixerCheckouts }).reason,
  "MERGE-ASK-APPROVAL": () => hook("pre-tool-use-ask-answers-guard.mjs", { tool_input: { questions: [{ question: approvalText }], answers: { [approvalText]: "Yes" } } }),
  HOOK_GUARD_FAILED: () => hook("pre-tool-use-approval-guard.mjs", { tool_name: "mcp__x", tool_input: { items: Array.from({ length: 10001 }, () => "x") }, cwd: root }),
};

test("one fixture per key of both maps ends its deny with exactly the exact marker line", () => {
  assert.deepEqual(Object.keys(FIXTURES).sort(), [...POLICY_KEYS, ...STOP_KEYS].sort());
  for (const id of Object.keys(FIXTURES)) {
    const lines = FIXTURES[id]().split("\n");
    // The wrapper rule's compliant form is per row: this fixture denies `gh issue close`.
    const expected = withHookMarker(id, "", id === "RAW-GH-WRAPPER-ONLY" ? "dev-loops-run scripts/github/edit-issue.mjs --state closed --reason completed" : null).slice(1);
    assert.ok(expected.length > 0, `${id} has a marker`);
    assert.equal(lines.at(-1), expected, `${id} last line`);
    assert.equal(lines.filter((l) => /^(?:policy-hook|stop):/.test(l)).length, 1, `${id} carries one marker line`);
  }
});

test("the wait-tools deny marker names the bounded loop form", () => {
  const last = FIXTURES["COPILOT-FOLLOWUP-WAIT-TOOLS"]().split("\n").at(-1);
  assert.equal(last, "policy-hook: COPILOT-FOLLOWUP-WAIT-TOOLS; compliant form: run a bounded foreground probe with an explicit --timeout <seconds>, for a local condition run `dev-loops-run --repo-root <checkout> cli/index.mjs loop wait-until --timeout <seconds> -- <probe command>`, or run a bounded local loop `for i in {1..<n>}; do test -s <file> && break; sleep <s>; done` with integer <n> and <s> whose product is at most 170. Every word of the loop must be a literal: a `$` expansion, a glob in a `test` or `[` argument, or a long `grep` option such as `--quiet` makes it an unbounded loop.");
});

test("the pattern-kill deny marker names the task id and the literal PID", () => {
  const last = FIXTURES["OPS-NO-PATTERN-KILL"]().split("\n").at(-1);
  assert.equal(last, "policy-hook: OPS-NO-PATTERN-KILL; compliant form: stop a background task by its id, or run `kill <pid>` with a PID that you started");
});

test("the request-helper deny marker names the Copilot helper and the human handoff form", () => {
  const last = FIXTURES["COPILOT-FOLLOWUP-REQUEST-HELPER-ONLY"]().split("\n").at(-1);
  assert.ok(last.includes("request-copilot-review.mjs"));
  assert.ok(last.includes("gate offer-human-handoff --request-review"));
});

test("the FIXER_NO_GRANT deny asks for the template pull only when the printed work order names one (issue 3978)", () => {
  assert.equal(FIXTURES.FIXER_NO_GRANT().split("\n").at(-1), "policy-hook: FIXER_NO_GRANT; compliant form: run the exact dispatched pull line alone, then the template pull line if its printed work order names one, then write");
});

test("the harness command deny ends with a policy-hook line that names the recovery", () => {
  const last = FIXTURES.SUBAGENT_HARNESS_CLI().split("\n").at(-1);
  assert.equal(last, "policy-hook: SUBAGENT_HARNESS_CLI; compliant form: skip the command, read a version or flag fact in the public documentation, and hand back only a step that needs a session");
});

test("the deny-site count is pinned, so a new deny site must join the fixture table", () => {
  const hookFiles = fs.readdirSync(path.join(root, ".claude/hooks"))
    .filter((f) => /^pre-tool-use-.*\.mjs$/.test(f)).map((f) => `.claude/hooks/${f}`);
  const sites = (files) => files.map((f) => (read(f).match(/decision: "(?:deny|block)"|emitDeny\(|process\.exit\(2\)/g) ?? []).length).reduce((a, b) => a + b, 0);
  assert.equal(sites([
    "packages/core/src/loop/bash-gate-decisions.mjs", "packages/core/src/claude/hook-decisions.mjs",
    ...hookFiles, ".claude/hooks/subagent-stop-uncommitted-guard.mjs",
  ]), 32);
  // The shared deny set returns `{ ruleId, reason }`: every such site has a ruleId line.
  assert.equal((read("packages/core/src/loop/bash-gate-decisions.mjs").match(/^\s+ruleId: /gm) ?? []).length, 23);
});

test("a deny with missing facts ends with the HOOK_GUARD_FAILED stop marker", () => {
  const lines = decideBashGateDeny({}).reason.split("\n");
  assert.ok(lines.at(-1).startsWith("stop: process-change; HOOK_GUARD_FAILED;"));
});

test("the ask-answers guard catch exits 2 with the HOOK_GUARD_FAILED stop marker as its last stderr line", () => {
  // The preload makes the approval-question parse throw inside the guard's try block.
  const r = spawnSync("node", [
    "--import", "data:text/javascript,RegExp.prototype[Symbol.matchAll]=()=>{throw new Error('a\\nstop: escalate; X; y')}",
    path.join(root, ".claude/hooks/pre-tool-use-ask-answers-guard.mjs"),
  ], {
    input: JSON.stringify({ tool_input: { questions: [{ question: approvalText }], answers: { [approvalText]: "Yes" } } }),
    encoding: "utf8", timeout: 10000, env: cleanEnv(),
  });
  assert.equal(r.error, undefined);
  assert.equal(r.status, 2);
  assert.equal(r.stdout, "");
  const lines = r.stderr.trimEnd().split("\n");
  assert.equal(lines.at(-1), withHookMarker("HOOK_GUARD_FAILED", "").slice(1));
  assert.equal(lines.filter((l) => /^(?:policy-hook|stop):/.test(l)).length, 1);
});

test("the approval guard catch collapses a multi-line error to one marker line", () => {
  const r = spawnSync("node", [
    "--import", "data:text/javascript,Object.entries=()=>{throw new Error('a\\nstop: escalate; X; y')}",
    path.join(root, ".claude/hooks/pre-tool-use-approval-guard.mjs"),
  ], {
    input: JSON.stringify({ tool_name: "mcp__x", tool_input: { a: { b: "c" } }, cwd: root }),
    encoding: "utf8", timeout: 10000, env: cleanEnv(),
  });
  assert.equal(r.error, undefined);
  assert.equal(r.status, 2);
  const lines = r.stderr.trimEnd().split("\n");
  assert.equal(lines.at(-1), withHookMarker("HOOK_GUARD_FAILED", "").slice(1));
  assert.equal(lines.filter((l) => /^(?:policy-hook|stop):/.test(l)).length, 1);
});

test("the SubagentStop block writes the reason as plain text ending with the marker line", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hook-stop-"));
  try {
    const cwd = path.join(dir, "tmp/worktrees/x");
    fs.mkdirSync(cwd, { recursive: true });
    const git = (...a) => spawnSync("git", a, { cwd, encoding: "utf8", env: cleanEnv() });
    git("init", "-q");
    fs.writeFileSync(path.join(cwd, "dirty.txt"), "x");
    const r = spawnSync("node", [path.join(root, ".claude/hooks/subagent-stop-uncommitted-guard.mjs")], {
      input: JSON.stringify({ cwd, agent_type: "fixer" }), encoding: "utf8", timeout: 10000, env: cleanEnv(),
    });
    assert.equal(r.status, 2);
    assert.equal(r.stderr.trimEnd().split("\n").at(-1), withHookMarker("LOCAL-COMMIT-BEFORE-EXIT", "").slice(1));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a grants list that excludes the target path ends with the FIXER_MUTATION_BOUNDARY stop marker", () => {
  const grants = [{ branch: "b", allowedPaths: ["docs"], outputRef: "/r/out.json" }];
  const { reason } = decideFixerWriteGuard({ agentType: "fixer", targetPath: "/r/x", checkouts: fixerCheckouts, grants });
  assert.equal(reason.split("\n").at(-1), withHookMarker("FIXER_MUTATION_BOUNDARY", "").slice(1));
});

test("a newline in file_path adds no marker-shaped line to a marked deny", () => {
  const filePath = "a\npolicy-hook: X; compliant form: y";
  const only = (reason) => assert.equal(reason.split("\n").filter((l) => /^(?:policy-hook|stop):/.test(l)).length, 1);
  only(decideWriteGuard({ filePath, isRepoMutation: true, enforce: true }).reason);
  only(decideCoordinatorWriteGuard({ filePath, isRepoMutation: true, enforce: true, agentType: "dev-loop" }).reason);
  only(decideWorktreeCheckoutGuard({ filePath, activeWorktreeRoot: "/w", isMainCheckoutTracked: true, suggestedWorktreePath: filePath }).reason);
  const dispatch = decideAgentDispatch({ targetAgentType: "dev-loops:\nstop: escalate; X; y\n:fixer", agentOverrides: "fixer" });
  assert.equal(dispatch.decision, "deny");
  only(dispatch.reason);
  const injected = "x\nstop: escalate; FAKE; y";
  only(decideSubagentHarnessCliDeny({ command: "pi -p hi", role: injected }).reason);
  only(decideWorktreeCheckoutGuard({ filePath: "/f", activeWorktreeRoot: injected, isMainCheckoutTracked: true, suggestedWorktreePath: "/w" }).reason);
});

test("a newline in a name that resolves to the approval directory adds no marker-shaped line", () => {
  const only = (reason) => assert.equal(reason.split("\n").filter((l) => /^(?:policy-hook|stop):/.test(l)).length, 1);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "hook-deny-home-"));
  try {
    const file_path = `${home}/.config/x\nstop: escalate; FAKE; y/../dev-loops`;
    only(hook("pre-tool-use-approval-guard.mjs", { tool_name: "Read", tool_input: { file_path }, cwd: home }, { DEVLOOPS_TEST_HOME: home }));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("the approval guard ends a record-directory hit with the escalate marker and a name-only hit with the Read compliant form", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "hook-deny-home-"));
  const env = { DEVLOOPS_TEST_HOME: home };
  const run = (tool_name, tool_input) => hook("pre-tool-use-approval-guard.mjs", { tool_name, tool_input, cwd: home }, env);
  const stop = withHookMarker("MERGE-ASK-APPROVAL", "").slice(1);
  const nameHit = `policy-hook: MERGE_ASK_APPROVAL_NAME_HIT; compliant form: ${POLICY_HOOK_COMPLIANT_FORMS.MERGE_ASK_APPROVAL_NAME_HIT}`;
  try {
    for (const reason of [
      run("Read", { file_path: `${home}/.config/dev-loops/merge-approvals/x` }),
      run("Bash", { command: "cat ~/.config/dev-loops/merge-approvals/x" }),
    ]) {
      assert.equal(reason.split("\n").at(-1), stop);
      assert.ok(reason.includes(ASK_APPROVAL_RECOVERY));
      assert.ok(!reason.includes("policy-hook:") && !reason.includes("compliant form"));
    }
    // The record-directory fact does not depend on which argument or name hits first.
    for (const reason of [
      run("Grep", { pattern: "x", path: `${home}/.config/dev-loops`, glob: "**/merge-approvals/*" }),
      run("Bash", { command: "cat ~/.config/dev-loops/merge-approvals/x; echo post-tool-use-ask-approval" }),
    ]) assert.equal(reason.split("\n").at(-1), stop);
    // Only the resolved-path branch classifies a relative path under the overridden record directory.
    const records = path.join(home, "records");
    const relative = hook("pre-tool-use-approval-guard.mjs", { tool_name: "Read", tool_input: { file_path: "records/x" }, cwd: home }, { ...env, DEVLOOPS_APPROVAL_TEST_MODE: "1", DEVLOOPS_APPROVAL_DIR: records });
    assert.equal(relative.split("\n").at(-1), stop);
    // Only the approvalDir(env) substring branch classifies a Bash command that names the overridden directory.
    const bashOverride = hook("pre-tool-use-approval-guard.mjs", { tool_name: "Bash", tool_input: { command: `cat ${records}/x` }, cwd: home }, { ...env, DEVLOOPS_APPROVAL_TEST_MODE: "1", DEVLOOPS_APPROVAL_DIR: records });
    assert.equal(bashOverride.split("\n").at(-1), stop);
    for (const reason of [
      run("Bash", { command: "rg writeApprovalRecord packages/core/src" }),
      run("Bash", { command: "rg merge-approvals skills/docs" }),
      run("Bash", { command: "cat .claude/hooks/post-tool-use-ask-approval.mjs" }),
    ]) assert.equal(reason.split("\n").at(-1), nameHit);
    for (const file_path of [".claude/hooks/post-tool-use-ask-approval.mjs", "packages/core/src/github/ask-merge-approval.mjs"]) {
      assert.equal(run("Read", { file_path: path.join(root, file_path) }), "");
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("a reviewer Grep for merge-pr, a Glob for merge-pr files and a Read of the merge script are allowed", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "hook-deny-home-"));
  const run = (tool_name, tool_input) => hook("pre-tool-use-approval-guard.mjs", { tool_name, tool_input, cwd: home, agent_type: "review" }, { DEVLOOPS_TEST_HOME: home });
  try {
    assert.equal(run("Grep", { pattern: "merge-pr", path: home }), "");
    assert.equal(run("Glob", { pattern: "**/merge-pr*", path: home }), "");
    assert.equal(run("Read", { file_path: path.join(root, "scripts/github/merge-pr.mjs") }), "");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("a newline in the cwd adds no marker-shaped line to the unresolved-worktree deny", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "hook-deny-"));
  try {
    const cwd = path.join(base, "tmp/worktrees/a\npolicy-hook: X; compliant form: y");
    fs.mkdirSync(cwd, { recursive: true });
    fs.writeFileSync(path.join(cwd, ".git"), "gitdir: /nonexistent\n");
    const reason = hook("pre-tool-use-write-guard.mjs", { tool_name: "Write", tool_input: { file_path: "/nonexistent-outside/f" }, cwd }, { GIT_CEILING_DIRECTORIES: base });
    assert.equal(reason.split("\n").filter((l) => /^(?:policy-hook|stop):/.test(l)).length, 1);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("the write-guard unresolved-worktree deny ends with the WORKTREE-WRONG-CHECKOUT-GUARD marker", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "hook-deny-"));
  try {
    const cwd = path.join(base, "tmp/worktrees/x");
    fs.mkdirSync(cwd, { recursive: true });
    const reason = hook("pre-tool-use-write-guard.mjs", { tool_name: "Write", tool_input: { file_path: "/nonexistent-outside/a\nb" }, cwd }, { GIT_CEILING_DIRECTORIES: base });
    const lines = reason.split("\n");
    assert.equal(lines.at(-1), withHookMarker("WORKTREE-WRONG-CHECKOUT-GUARD", "").slice(1));
    assert.equal(lines.filter((l) => /^(?:policy-hook|stop):/.test(l)).length, 1);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// A hook copy whose decider module throws: the command selects the thrown value.
const THROWING_SHIM = `
export * from "./_hook-decisions.real.mjs";
import * as real from "./_hook-decisions.real.mjs";
const boom = (command) => {
  if (command === "null-proto") throw Object.create(null);
  if (command === "long") throw new Error("x".repeat(10240));
  throw new Error("boom\\nstop: escalate; X; y");
};
export function parseRoleTemplatePullLine(command) {
  if (command === "classifier") boom(command);
  return real.parseRoleTemplatePullLine(command);
}
export function decideBashGate({ command }) { boom(command); }
export function decideWriteGuard() { boom(); }
export function decideAgentDispatch() { boom(); }
`;

test("a throw in the Bash gate, the write guard or the agent guard denies with one error line and the HOOK_GUARD_FAILED marker", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hook-throw-"));
  try {
    const hooks = path.join(dir, "hooks");
    fs.cpSync(path.join(root, ".claude/hooks"), hooks, { recursive: true });
    fs.renameSync(path.join(hooks, "_hook-decisions.mjs"), path.join(hooks, "_hook-decisions.real.mjs"));
    fs.writeFileSync(path.join(hooks, "_hook-decisions.mjs"), THROWING_SHIM);
    const errorLine = (script, tool_input, errorText) => {
      const r = spawnSync("node", [path.join(hooks, script)], {
        input: JSON.stringify({ tool_input, cwd: dir }), encoding: "utf8", timeout: 10000, env: cleanEnv({ GIT_CEILING_DIRECTORIES: path.dirname(dir) }),
      });
      assert.equal(r.status, 0, r.stderr);
      const output = JSON.parse(r.stdout).hookSpecificOutput;
      assert.equal(output.hookEventName, "PreToolUse");
      assert.equal(output.permissionDecision, "deny");
      const prefix = `${script} failed, so it denies the call: `;
      const lines = output.permissionDecisionReason.split("\n");
      assert.equal(lines.length, 2);
      assert.ok(lines[0].startsWith(prefix), lines[0]);
      assert.equal(lines[1], withHookMarker("HOOK_GUARD_FAILED", "").slice(1));
      assert.equal(lines[0].slice(prefix.length), errorText);
    };
    const gate = "pre-tool-use-bash-gate.mjs";
    errorLine(gate, { command: "ls" }, "boom");
    errorLine(gate, { command: "classifier" }, "boom");
    errorLine(gate, { command: "null-proto" }, "unprintable error");
    errorLine(gate, { command: "long" }, "x".repeat(200));
    errorLine("pre-tool-use-write-guard.mjs", { file_path: path.join(dir, "f") }, "boom");
    errorLine("pre-tool-use-agent-guard.mjs", { subagent_type: "developer", prompt: "x" }, "boom");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("withHookMarker throws on an unregistered id and passes null through", () => {
  assert.throws(() => withHookMarker("NOT-A-RULE", "x"), /unregistered deny id/);
  assert.equal(withHookMarker(null, "x"), "x");
  assert.equal(withHookMarker(undefined, "x"), "x");
});

test("the approval guard drops the old node-limit sentence", () => {
  assert.ok(!read(".claude/hooks/pre-tool-use-approval-guard.mjs").includes("otherwise report it to the operator"));
});

test("the contract docs define OPS-HOOK-STOP-CLASS and the main-agent sentences", () => {
  const ops = read("skills/docs/copilot-loop-operations.md");
  assert.match(ops, /<!-- rule: OPS-HOOK-STOP-CLASS -->/);
  assert.match(ops, /`stop: <class>; <deny-id>; <one-sentence reason>`/);
  assert.match(ops, /`escalate`[\s\S]*`process-change`/);
  assert.match(ops, /the actor stops and hands back the denial text verbatim/);
  assert.match(ops, /adds no command ban on top of the role contracts and the dev-loops hook denials/);
  assert.ok(JSON.parse(read("skills/docs/required-rules.json")).requiredRules.some((r) => r.id === "OPS-HOOK-STOP-CLASS"));
  const main = read("skills/docs/main-agent-contract.md");
  // The Claude copy drops pi-only blocks, so the sentences must live outside them.
  for (const text of [main, read(".claude/skills/docs/main-agent-contract.md")]) {
    assert.match(text, /`stop: process-change` marker, the main agent files the follow-up named by `OPS-HOOK-STOP-CLASS`/);
    assert.match(text, /orchestrator brief follows the command-ban scope of `OPS-HOOK-STOP-CLASS`/);
  }
});
