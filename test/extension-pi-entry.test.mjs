// The answers of the Pi entry per input: the answer, the exit code and the order of the commands and writes.
import { test, afterAll } from "bun:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import registerExtension from "../extension/index.ts";
import { createPostMergeUpdateHook, PRE_PR_READY_GATE_SCRIPT } from "../extension/post-merge-update.ts";

const root = mkdtempSync(path.join(os.tmpdir(), "pi-entry-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const managed = path.join(root, "managed");
mkdirSync(path.join(managed, ".git"), { recursive: true });
writeFileSync(path.join(managed, ".devloops"), "version: 1\n");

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
  assert.equal(unusable ? 0 : grantCount(dir), grants);
});

const q = (value) => `'${value}'`;
function typedHook({ fail = () => null } = {}) {
  const commands = [];
  const notes = [];
  const exec = async (command) => {
    commands.push(command);
    const failed = fail(command);
    if (failed) return failed;
    const stdout = command === "git rev-parse --show-toplevel" ? `${managed}\n`
      : command === "git config --get remote.origin.url" ? "git@github.com:o/n.git\n"
        : command === "git worktree list" ? `${managed}  deadbeef [main]\n`
          : command.endsWith("rev-parse --symbolic-full-name HEAD") ? "refs/heads/main\n" : "";
    return { code: 0, stdout, stderr: "", killed: false };
  };
  const ctx = { cwd: managed, hasUI: true, ui: { notify: (message, level) => notes.push([level, message]) } };
  return { hook: createPostMergeUpdateHook({ exec }), commands, notes, ctx };
}
const RESOLVE = ["git rev-parse --show-toplevel", "git config --get remote.origin.url"];

test.each([
  ["readable: a typed merge runs and gives its exit code", "gh pr merge 5", () => null, 0, [...RESOLVE, "gh pr merge 5"]],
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

test("after a typed merge, agent_end runs the later commands in order", async () => {
  const { hook, commands, ctx } = typedHook();
  await hook.onUserBash({ command: "gh pr merge 5", cwd: managed }, ctx);
  commands.length = 0;
  await hook.onAgentEnd({}, ctx);
  assert.equal(commands.length, 2);
  assert.equal(commands[0], "git worktree list");
  assert.ok(commands[1].includes("run-post-merge-actions") && commands[1].includes(q(managed)), commands[1]);
});
