import { test } from "bun:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { READONLY_SUBAGENT_ROLES, decideBashGate, isRootPullLineWithIndexEntry } from "@dev-loops/core/claude/hook-decisions";
import { POLICY_HOOK_COMPLIANT_FORMS, TERMINAL_STOP_REASONS, withHookMarker } from "@dev-loops/core/loop/bash-gate-decisions";
import { NATIVE_PI_PARENT_SESSION_MARKER } from "@dev-loops/core/loop/run-context";
import extension from "../extension/index.ts";
import { mapAgentToolsForPi, renderPiAgent } from "../extension/sync-packaged-agents.ts";
import { BASH_RESTRICTED_ROLES, DEV_LOOPS_ROLES, PI_POLICY_HOOK_COMPLIANT_FORMS } from "../extension/readonly-role-gate.ts";

const repoRoot = path.resolve(fileURLToPath(new URL("../", import.meta.url)));
const PULL = "dev-loops-run scripts/github/pull-work-order.mjs j1-0123abcd";

// Registers the extension on a Pi double and returns the real `tool_call` handler.
// A grant write under test goes to this object's directory; `process.env` itself would reach the real one.
const APPROVAL_ENV = { DEVLOOPS_APPROVAL_TEST_MODE: "1", DEVLOOPS_APPROVAL_DIR: path.join(os.tmpdir(), `pi-approvals-${process.pid}`) };

function toolCallHandler() {
  const events = new Map();
  extension({ on: (e, h) => events.set(e, h), registerCommand() {}, exec: async () => ({ code: 0 }) }, { approvalEnv: APPROVAL_ENV });
  return events.get("tool_call");
}

// The native async markers the runner sets in-process, alongside the calling session id the ctx
// supplies. Both are snapshotted/restored so a test never leaks a marker into a sibling test.
const NATIVE_ENV_MARKERS = ["PI_SUBAGENT_CHILD", NATIVE_PI_PARENT_SESSION_MARKER];

async function callWith(prompt, command, toolName = "bash", env = {}, sessionId) {
  const priors = NATIVE_ENV_MARKERS.map((name) => [name, process.env[name]]);
  for (const name of NATIVE_ENV_MARKERS) {
    if (env[name] === undefined) delete process.env[name];
    else process.env[name] = env[name];
  }
  try {
    const ctx = {
      getSystemPrompt: prompt === undefined ? undefined : () => prompt,
      ...(sessionId === undefined ? {} : { sessionManager: { getSessionId: () => sessionId } }),
    };
    return await toolCallHandler()({ toolName, input: typeof command === "object" ? command : { command } }, ctx);
  } finally {
    for (const [name, prior] of priors) {
      if (prior === undefined) delete process.env[name];
      else process.env[name] = prior;
    }
  }
}

const tag = (name) => `<active_agent name="${name}"/>`;

// role undefined = untagged main agent; otherwise a pi-subagents tag for that name.
async function callAs(role, command, toolName = "bash") {
  return callWith(role === undefined ? "base prompt" : tag(role), command, toolName);
}

test("Pi judge runs the sanctioned pull and nothing else (J7)", async () => {
  assert.deepEqual(await callAs("judge", PULL), { block: false });
  assert.deepEqual(await callAs("dev-loops:judge", PULL), { block: false });
  for (const cmd of ["rm -rf /", "bun run test", `${PULL} && ls`, `${PULL}; id`, "git diff", "cat README.md"]) {
    assert.equal((await callAs("judge", cmd)).block, true, cmd);
  }
});

test("Pi judge and reviewer run the root pull form only when the root holds the execution index entry", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-root-pull-"));
  try {
    fs.mkdirSync(path.join(root, "tmp", "work-order-executions"), { recursive: true });
    fs.writeFileSync(path.join(root, "tmp", "work-order-executions", "j1-0123abcd.json"), "{}");
    fs.writeFileSync(path.join(root, "tmp", "work-order-executions", "r1-0123abcd.json"), "{}");
    const line = (r, id = "j1-0123abcd") => `dev-loops-run --repo-root ${r} scripts/github/pull-work-order.mjs ${id}`;
    assert.deepEqual(await callAs("judge", line(root)), { block: false });
    assert.equal((await callAs("judge", line(`${root}/missing`))).block, true);
    assert.deepEqual(await callAs("review", line(root, "r1-0123abcd")), { block: false });
    assert.equal((await callAs("review", line(`${root}/missing`, "r1-0123abcd"))).block, true);
    assert.equal(decideBashGate({ command: line(root), agentType: "judge", rootPullIndexed: isRootPullLineWithIndexEntry(line(root)) }).decision, "allow");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Pi judge may run the check line, but not chained or .. forms, and other restricted roles may not", async () => {
  const line = "dev-loops-run scripts/loop/check-judge-decision.mjs --file /w/tmp/gate-judge/o-r/pr-1/r1/verdict.json";
  assert.deepEqual(await callAs("judge", line), { block: false });
  assert.equal((await callAs("judge", `${line}; id`)).block, true);
  assert.equal((await callAs("judge", line.replace("/w/tmp/gate-judge/o-r", "/w/tmp/gate-judge/../x"))).block, true);
  assert.equal((await callAs("review", line)).block, true);
});

test("Pi and Claude judge gates agree on the decision-check matcher", async () => {
  const ok = "dev-loops-run scripts/loop/check-judge-decision.mjs --file /w/tmp/gate-judge/o-r/pr-1/r1/verdict.json";
  const inputs = [ok, `  ${ok}  `, `${ok}; id`, `${ok} && ls`, ok.replace("/w/tmp/gate-judge/o-r", "/w/tmp/gate-judge/../x"),
    ok.replace("tmp/gate-judge", "tmp/other"), ok.replace("verdict.json", "verdict.txt"), ok.replace("dev-loops-run ", ""), ok.replace("/verdict", "/a b")];
  for (const command of inputs) {
    const claudeAllows = decideBashGate({ command, agentType: "judge" }).decision === "allow";
    assert.equal((await callAs("judge", command)).block, !claudeAllows, command);
  }
});

test("Pi reviewer reads and searches but cannot run tests or builds", async () => {
  for (const cmd of ["git diff origin/main...HEAD", "grep -rn foo src", "rg foo", "cat README.md", PULL,
    "cd /w/tree && dev-loops-run scripts/github/verify-fresh-review-context.mjs --context-path a.json",
    "dev-loops-run --repo-root /w/tree scripts/github/verify-fresh-review-context.mjs --context-path a.json",
    'dev-loops-run --repo-root "/Users/x/My Projects/dev-loops/tmp/worktrees/a" scripts/github/verify-fresh-review-context.mjs',
    "dev-loops-run scripts/github/emit-reviewer-blocked.mjs --head abc", "jq .adjacentCode a.json", "find src -name x.ts", 'git -C "/w/tree" diff origin/main...HEAD']) {
    assert.deepEqual(await callAs("review", cmd), { block: false }, cmd);
  }
  for (const cmd of ["bun run test", "npm test", "bun run build", "node script.mjs", "cat a > b", "git push", "grep x $(id)", "ls; bun test",
    "rg --pre bun foo test/", "rg --pre sh . x", "git grep -Obun foo", "git grep --open-files-in-pager=sh x", "git diff --output=x", "git diff --ext-diff",
    "find . -exec sh -c x ;", "find . -delete", 'dev-loops-run --repo-root "/Users/x/My Projects/a" scripts/github/verify-fresh-review-context.mjs && rm -rf /tmp/x', 'dev-loops-run --repo-root "/Users/x/a" scripts/github/edit-pr.mjs', "dev-loops-run scripts/other.mjs","dev-loops-run scripts/loop/other.mjs --file x", "cd /w && bun test", "git -C /w push",
    "rg '--pre' bun foo test/", "rg --p're' bun foo", 'git diff "--output=x"', 'git grep "-Obun" foo', "git grep -nObun foo", "file -bC -m x", "find . '-delete'", "rg foo *", "find . -delet?", "rg --hostname-bin=make foo", "rg --host=make foo", "file --compile -m x", "file --comp -m x",
    "node scripts/github/merge-pr.mjs --check", "rg merge-pr scripts; node scripts/github/merge-pr.mjs --check", "rg merge-pr scripts > out.txt"]) {
    assert.equal((await callAs("review", cmd)).block, true, cmd);
  }
});

test("Pi reviewer grep, find and ls calls with a merge-pr pattern or path are allowed", async () => {
  const inputs = {
    grep: { pattern: "merge-pr", path: "scripts" },
    find: { pattern: "merge-pr", path: "scripts" },
    ls: { path: "scripts/github/merge-pr.mjs" },
  };
  for (const [toolName, input] of Object.entries(inputs)) {
    assert.deepEqual(await callAs("review", input, toolName), { block: false }, toolName);
  }
});

const REVIEW_FORM = "the command stays denied; take the next read from the work order's pinned evidence with the native read tool; if no authorized read remains, return a typed blocked result that quotes the denial verbatim";
const REVIEW_MARKER = `policy-hook: REVIEW_READ_BOUNDARY; compliant form: ${REVIEW_FORM}`;

test("the Pi map is frozen, holds the reviewer form verbatim and shares no key with the core maps", () => {
  assert.ok(Object.isFrozen(PI_POLICY_HOOK_COMPLIANT_FORMS));
  assert.equal(PI_POLICY_HOOK_COMPLIANT_FORMS.REVIEW_READ_BOUNDARY, REVIEW_FORM);
  for (const key of Object.keys(PI_POLICY_HOOK_COMPLIANT_FORMS)) {
    assert.ok(!Object.hasOwn(POLICY_HOOK_COMPLIANT_FORMS, key), key);
    assert.ok(!Object.hasOwn(TERMINAL_STOP_REASONS, key), key);
  }
});

test("a Pi call with an id in no map throws", () => {
  assert.throws(() => withHookMarker("NOT_REGISTERED", "r", null, PI_POLICY_HOOK_COMPLIANT_FORMS), /unregistered deny id/);
  assert.throws(() => withHookMarker("REVIEW_READ_BOUNDARY", "r"), /unregistered deny id/);
});

const markerLines = (reason) => reason.split("\n").filter((l) => /^(?:policy-hook|stop):/.test(l));

function assertReviewMarker(decision, expected, command) {
  assert.equal(decision.block, true, command);
  assert.equal(decision.reason.split("\n").at(-1), expected, command);
  assert.equal(markerLines(decision.reason).length, 1, command);
}

// The guard returns `block: true` and never runs a command, so a denied command never executes.
test("every Pi reviewer denial ends with exactly one REVIEW_READ_BOUNDARY marker, whatever the command shape", async () => {
  for (const cmd of ["jq . a; git diff", "jq . a && git diff", "grep x a | sh", "cat a || cat b", "cat a & cat b",
    "cat a; cat b # note", "cd /w && jq . a; git diff", "bun test", "bun run build", "npm test",
    "dev-loops-run scripts/github/verify-fresh-review-context.mjs --context-path a.json; jq . a", "rm -rf /",
    "", "grep 'foo src", "'bun' test", "node scripts/github/merge-pr.mjs --check",
    "rg merge-pr scripts; node scripts/github/merge-pr.mjs --check"]) {
    assertReviewMarker(await callAs("review", cmd), REVIEW_MARKER, cmd);
  }
});

test("the REVIEW_READ_BOUNDARY compliant form keeps the command denied and tells the reviewer to stop retrying", () => {
  const form = PI_POLICY_HOOK_COMPLIANT_FORMS.REVIEW_READ_BOUNDARY;
  assert.match(form, /command stays denied/);
  assert.match(form, /typed blocked result/);
  assert.doesNotMatch(form, /re-?run|split|one per bash call|each read/i);
});

test("a judge and an unresolved role keep no marker, and the reviewer allow list is unchanged", async () => {
  for (const role of ["judge", ""]) {
    const decision = await callAs(role, "jq . a; git diff");
    assert.equal(decision.block, true, role);
    assert.ok(!decision.reason.includes("policy-hook:"), role);
  }
  for (const cmd of ["cd /w && jq . a", "cd /w && git diff", "jq . a", PULL]) {
    assert.deepEqual(await callAs("review", cmd), { block: false }, cmd);
  }
});

test("Pi tool_call fails closed on a blank marker and leaves the unmarked and non-read-only callers alone", async () => {
  for (const marker of ["", "  ", "dev-loops:"]) assert.equal((await callAs(marker, "ls")).block, true, JSON.stringify(marker));
  assert.equal((await callAs("dev-loops: judge", "rm -rf /")).block, true);
  assert.deepEqual(await callAs(undefined, "bun run test"), { block: false });
  assert.deepEqual(await callAs("developer", "bun run test"), { block: false });
  assert.deepEqual(await callAs("judge", "bun run test", "read"), { block: false });
});

function toolsOf(file) {
  return /^tools:\s*(.*)$/m.exec(fs.readFileSync(path.join(repoRoot, file), "utf8"))[1].split(/[\s,]+/).filter(Boolean);
}

test("source agents, generated .claude assets and the Pi mapping agree on read-only role capabilities", () => {
  for (const role of BASH_RESTRICTED_ROLES) assert.ok(READONLY_SUBAGENT_ROLES.includes(role), role);
  for (const role of READONLY_SUBAGENT_ROLES) {
    const source = toolsOf(`agents/${role}.agent.md`);
    const claude = toolsOf(`.claude/agents/${role}.md`).map((t) => t.toLowerCase());
    const pi = mapAgentToolsForPi(source);
    const piRendered = renderPiAgent(fs.readFileSync(path.join(repoRoot, `agents/${role}.agent.md`), "utf8"));
    assert.deepEqual(toolsOfText(piRendered), pi);
    // Shell access exists on all three surfaces; the Pi gate restricts it to the role's allowed operations.
    assert.equal(source.includes("bash"), claude.includes("bash"), role);
    assert.equal(pi.includes("bash"), claude.includes("bash"), role);
    // Write access agrees across the three surfaces.
    for (const tool of ["edit", "write"]) {
      assert.equal(pi.includes(tool), claude.includes(tool), `${role} ${tool}`);
    }
  }
});

function toolsOfText(text) {
  return /^tools:\s*(.*)$/m.exec(text)[1].split(/[\s,]+/).filter(Boolean);
}

test("the Pi pull-line matcher agrees with the Claude gate's parseSanctionedPullLine", async () => {
  const { parseSanctionedPullLine } = await import("@dev-loops/core/claude/hook-decisions");
  const lines = [
    PULL,
    "dev-loops-run scripts/github/pull-work-order.mjs --ref r1 --digest abc --execution j1-0123abcd",
    `${PULL} extra`,
    `${PULL}; id`,
    "dev-loops-run scripts/github/pull-work-order.mjs",
    "node scripts/github/pull-work-order.mjs j1-0123abcd",
  ];
  for (const line of lines) {
    assert.equal((await callAs("judge", line)).block, parseSanctionedPullLine(line) === null, line);
  }
});

test("the plugin-namespaced discussion role resolves and keeps bash", async () => {
  assert.deepEqual(await callWith(tag("dev-loops:discussion"), "dev-loops-run scripts/github/wait-issue-comment.mjs --help"), { block: false });
});

test("the role comes from the tag in prefix or appended form, and the env marker is gone", async () => {
  assert.equal((await callWith(`${tag("judge")}\n\nYou are a judge.`, "cat README.md")).block, true);
  assert.equal((await callWith(`Base prompt.\n\n${tag("judge")}`, "cat README.md")).block, true);
  assert.deepEqual(await callWith(`${tag("dev-loops:judge")} x`, PULL), { block: false });
  const legacyEnv = "DEVLOOPS_" + "AGENT_TYPE";
  const prior = process.env[legacyEnv];
  process.env[legacyEnv] = "judge";
  try {
    assert.deepEqual(await callWith("base prompt", "cat README.md"), { block: false });
  } finally {
    if (prior === undefined) delete process.env[legacyEnv];
    else process.env[legacyEnv] = prior;
  }
  assert.deepEqual(await callWith(undefined, "cat README.md"), { block: false });
});

test("every roster role resolves to its capability", async () => {
  const names = fs.readdirSync(path.join(repoRoot, "agents")).filter((n) => n.endsWith(".agent.md"))
    .map((n) => /^name:\s*"?([^"\n]+)"?/m.exec(fs.readFileSync(path.join(repoRoot, "agents", n), "utf8"))[1]);
  assert.deepEqual([...names].sort(), [...DEV_LOOPS_ROLES].sort());
  for (const name of names) {
    assert.deepEqual(await callAs(name, PULL), { block: false }, name);
    assert.equal((await callAs(name, "cat README.md")).block, name === "judge", `${name} cat`);
    assert.equal((await callAs(name, "bun run test")).block, name === "judge" || name === "review", `${name} bun`);
  }
});

const FAIL_CLOSED_PROMPTS = [
  tag(""), tag("  "), tag("dev-loops:"), tag("dev-loops:nope"),
  tag("dev-loops :nope"), tag("dev-loops : nope"),
  `${tag("nope")} ${tag("dev-loops:nope")}`, `${tag("dev-loops:nope")} ${tag("nope")}`,
  `${tag("judge")} ${tag("developer")}`, `${tag("judge")} ${tag("review")}`,
];
for (const prompt of FAIL_CLOSED_PROMPTS) {
  test(`role resolution fails closed for ${JSON.stringify(prompt)}`, async () => {
    assert.equal((await callWith(prompt, "ls")).block, true, prompt);
  });
}

test("role resolution fails closed per the resolution table", async () => {
  // A native async child: the runner's in-process child flag plus a non-blank parent session.
  const childEnv = { PI_SUBAGENT_CHILD: "1", [NATIVE_PI_PARENT_SESSION_MARKER]: "parent-1" };
  // The child's own session id differs from the recorded parent: fail closed to the pull line.
  assert.equal((await callWith("base prompt", "ls", "bash", childEnv, "child-1")).block, true);
  // Same shared process env, but the calling session is the recorded parent: unrestricted.
  assert.deepEqual(await callWith("base prompt", "ls", "bash", childEnv, "parent-1"), { block: false });
  // A lone child flag without the parent marker is not native-async evidence: unrestricted.
  assert.deepEqual(await callWith("base prompt", "ls", "bash", { PI_SUBAGENT_CHILD: "1" }), { block: false });
  assert.deepEqual(await callWith("base prompt", "ls"), { block: false });
  assert.deepEqual(await callWith(tag("developer"), "bun run test", "bash", childEnv, "child-1"), { block: false });
  assert.deepEqual(await callWith(tag("judge"), PULL, "bash", childEnv, "child-1"), { block: false });
  assert.equal((await callWith(tag("judge"), "cat README.md", "bash", childEnv, "child-1")).block, true);
  assert.deepEqual(await callWith(`${tag("judge")} ${tag("dev-loops:judge")}`, PULL), { block: false });
  for (const bare of ["reviewer", "worker", "scout"]) assert.deepEqual(await callWith(tag(bare), "bun run test"), { block: false }, bare);
});

test("only an untagged session's bash call that names the merge script writes a merge-owner grant", async () => {
  const dir = APPROVAL_ENV.DEVLOOPS_APPROVAL_DIR;
  fs.rmSync(dir, { recursive: true, force: true });
  const owner = path.join(dir, "merge-owner");
  const count = () => (fs.existsSync(owner) ? fs.readdirSync(owner).length : 0);
  const command = "node scripts/github/merge-pr.mjs --check";
  const childEnv = { PI_SUBAGENT_CHILD: "1", [NATIVE_PI_PARENT_SESSION_MARKER]: "parent-1" };
  try {
    await callAs("developer", command);
    await callWith("base prompt", command, "bash", childEnv, "child-1");
    await callAs(undefined, "ls");
    assert.equal(count(), 0);
    assert.deepEqual(await callAs(undefined, command), { block: false });
    assert.equal(count(), 1);
    assert.equal(fs.readFileSync(path.join(owner, fs.readdirSync(owner)[0]), "utf8"), command);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a tagged role cannot write into merge-owner/ or run claude or pi, and the main session can", async () => {
  const handler = toolCallHandler();
  const call = (prompt, toolName, input) => handler({ toolName, input }, { getSystemPrompt: () => prompt, cwd: os.tmpdir() });
  const owner = path.join(APPROVAL_ENV.DEVLOOPS_APPROVAL_DIR, "merge-owner");
  const file = path.join(owner, "a".repeat(32));
  for (const role of ["developer", "fixer", "dev-loop", "mystery-role"]) {
    for (const [toolName, input] of [
      ["write", { path: file, content: "x" }],
      ["write", { path: `@${file}`, content: "x" }],
      ["write", { path: path.relative(os.tmpdir(), file), content: "x" }],
      ["edit", { path: file, edits: [] }],
      ["write", { path: "~/.config/dev-loops/merge-approvals/merge-owner/x", content: "x" }],
      ["write", { path: pathToFileURL(file).href, content: "x" }],
      ["edit", { path: `@${pathToFileURL(file).href}`, edits: [] }],
      ["write", { path: "file://not-local-host/x", content: "x" }],
      ["bash", { command: `echo x > ${file}` }],
      ["bash", { command: "pi -p hi" }],
      ["powershell", { command: `Set-Content ${file} x` }],
      ["subagent", { agent: "scout", task: "t", output: file }],
      ["subagent", { tasks: [{ agent: "scout", output: file }] }],
      ["subagent", { agent: "scout", cwd: APPROVAL_ENV.DEVLOOPS_APPROVAL_DIR, output: "merge-owner/x" }],
      ["subagent", { agent: "scout", sessionDir: owner }],
      ["subagent_launch", { agent: "scout", output: file }],
      // A value that names the directory is denied even when it does not resolve into it.
      ["subagent", { agent: "scout", output: "$HOME/.config/dev-loops/merge-approvals/x" }],
      ["subagent_launch", { agent: "scout", sessionDir: "$HOME/.config/dev-loops/merge-approvals" }],
      ["powershell", { command: "pi -p hi" }],
    ]) assert.equal((await call(tag(role), toolName, input)).block, true, `${role} ${toolName} ${JSON.stringify(input)}`);
    for (const toolName of ["bash", "powershell"]) {
      const { reason } = await call(tag(role), toolName, { command: "pi -p hi" });
      assert.equal(reason.split("\n").at(-1), withHookMarker("SUBAGENT_HARNESS_CLI", "").slice(1), `${role} ${toolName}`);
      assert.match(reason.split("\n").at(-1), /^policy-hook: SUBAGENT_HARNESS_CLI; compliant form: skip the command/);
    }
    assert.deepEqual(await call(tag(role), "write", { path: "notes.md", content: "x" }), { block: false }, role);
    assert.deepEqual(await call(tag(role), "subagent", { agent: "scout", task: "t", output: false }), { block: false }, role);
    assert.deepEqual(await call(tag(role), "subagent", { agent: "scout", task: "t", output: "notes.md" }), { block: false }, role);
  }
  assert.deepEqual(await call("base prompt", "write", { path: file, content: "x" }), { block: false });
  assert.deepEqual(await call("base prompt", "bash", { command: "pi -p hi" }), { block: false });
});

for (const toolName of ["subagent_resume", "subagent_workflow"]) {
  test(`a tagged role cannot name the approval directory as an output or session path of ${toolName}`, async () => {
    const handler = toolCallHandler();
    const call = (input) => handler({ toolName, input }, { getSystemPrompt: () => tag("developer"), cwd: os.tmpdir() });
    const owner = path.join(APPROVAL_ENV.DEVLOOPS_APPROVAL_DIR, "merge-owner");
    for (const input of [
      { options: { output: path.join(owner, "a".repeat(32)) } },
      { options: { sessionDir: owner } },
    ]) assert.equal((await call(input)).block, true, JSON.stringify(input));
    assert.deepEqual(await call({ options: { output: "notes.md" } }), { block: false });
  });
}

test("a tagged role cannot run a shell command from inside the approval directory", async () => {
  const handler = toolCallHandler();
  const call = (prompt, toolName, cwd) => handler({ toolName, input: { command: "echo x > merge-owner/x" } }, { getSystemPrompt: () => prompt, cwd });
  const dir = APPROVAL_ENV.DEVLOOPS_APPROVAL_DIR;
  for (const toolName of ["bash", "powershell"]) {
    for (const cwd of [dir, path.join(dir, "merge-owner")]) {
      const result = await call(tag("developer"), toolName, cwd);
      assert.equal(result.block, true, `${toolName} ${cwd}`);
      assert.match(result.reason, /stop: escalate/);
    }
    assert.deepEqual(await call(tag("developer"), toolName, os.tmpdir()), { block: false }, toolName);
  }
  assert.deepEqual(await call("base prompt", "bash", dir), { block: false });
});

test("a tagged role cannot reach the approval directory through a Unicode space that Pi maps to a space", async () => {
  const handler = toolCallHandler();
  const original = APPROVAL_ENV.DEVLOOPS_APPROVAL_DIR;
  APPROVAL_ENV.DEVLOOPS_APPROVAL_DIR = `${original} spaced`;
  try {
    const file = path.join(APPROVAL_ENV.DEVLOOPS_APPROVAL_DIR, "merge-owner", "a".repeat(32)).replaceAll(" ", "\u00a0");
    const result = await handler({ toolName: "write", input: { path: file, content: "x" } }, { getSystemPrompt: () => tag("developer"), cwd: os.tmpdir() });
    assert.equal(result.block, true);
  } finally {
    APPROVAL_ENV.DEVLOOPS_APPROVAL_DIR = original;
  }
});

test("parallel children resolve independently", async () => {
  const handler = toolCallHandler();
  const judge = { getSystemPrompt: () => tag("judge") };
  const dev = { getSystemPrompt: () => tag("developer") };
  const call = (ctx) => handler({ toolName: "bash", input: { command: "cat README.md" } }, ctx);
  assert.equal((await call(judge)).block, true);
  assert.equal((await call(dev)).block, false);
  assert.equal((await call(judge)).block, true);
});

test("the Pi judge has a shell-free read and search path", () => {
  const rendered = renderPiAgent(fs.readFileSync(path.join(repoRoot, "agents/judge.agent.md"), "utf8"));
  const tools = toolsOfText(rendered);
  for (const t of ["read", "grep", "find", "ls"]) assert.ok(tools.includes(t), t);
});

const ACCEPT = {
  A1: `jq '{resolvedAngles, scope}' "tmp/gate-context/o-r/pr-80/draft_gate-abc.json"`,
  A2: `jq '.allPassed' "/abs/tmp/gate-context/o-r/pr-1/draft_gate-abc.validation.json"`,
  A3: "grep -rn foo src | cut -c1-200",
  A4: 'grep -rn "foo bar" src',
  A5: "rg 'foo bar' src",
  A6: 'grep -rn "foo bar" src | cut -c1-200',
};
const REJECT = {
  R1: "rg --p're' bun foo",
  R2: `rg '--pre' bun foo`,
  R2b: 'git diff "--output=x"',
  R3: 'grep "$(id)" src',
  R3b: 'grep "a`id`" src',
  R3c: 'grep "a\\b" src',
  R3d: 'grep "a!" src',
  R4: "grep 'foo src",
  R5: "grep foo src | sh",
  R6: "grep foo src | cut -c1-200 | sh",
  R7: "grep foo src | cut -f1",
  R8: "'bun' test",
  R9: "rg foo *",
  R5b: "grep foo src |",
  R5c: "grep foo src | cut",
  R5d: "| cut -c1-200",
  R9b: `cd abc" && grep '"; touch PWN; #' src`,
  R9c: `git -C abc" grep '"; touch PWN2; #' src`,
  R11: "grep foo src\nbun run test",
  R12: "cd /w && grep x src\nrm -rf x",
  R13: "dev-loops-run scripts/github/verify-fresh-review-context.mjs --scope x && rm -rf y",
  R13b: "dev-loops-run scripts/github/emit-reviewer-blocked.mjs --head abc; rm -rf y",
};
for (const [id, cmd] of Object.entries(ACCEPT)) {
  test(`reviewer accepts ${id}`, async () => assert.deepEqual(await callAs("review", cmd), { block: false }));
}
for (const [id, cmd] of Object.entries(REJECT)) {
  test(`reviewer rejects ${id}`, async () => assert.equal((await callAs("review", cmd)).block, true));
}
test("reviewer rejects R10: the judge gains no reviewer form", async () => {
  for (const cmd of Object.values(ACCEPT)) assert.equal((await callAs("judge", cmd)).block, true, cmd);
  assert.equal((await callAs("judge", "jq '.allPassed' x.json")).block, true);
});

// Temporary checkouts for the raw-merge guard: `.git` is a directory or, in a linked worktree, a file.
async function withCheckouts(run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-raw-merge-"));
  const make = (name, { git = "dir", config = ".devloops" } = {}) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    if (git === "dir") fs.mkdirSync(path.join(dir, ".git"));
    if (git === "file") fs.writeFileSync(path.join(dir, ".git"), "gitdir: /elsewhere\n");
    if (config) fs.writeFileSync(path.join(dir, config), "");
    return dir;
  };
  try {
    await run({ root, make });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const inDir = (cwd, role, command, toolName = "bash") => toolCallHandler()(
  { toolName, input: { command } },
  { cwd, getSystemPrompt: () => (role === undefined ? "base prompt" : tag(role)) },
);

const RAW_MERGE_MARKER = withHookMarker("RAW-GH-PR-MERGE-BYPASS", "").slice(1);

test("a raw merge in a managed checkout is blocked for the main session and a developer", async () => {
  await withCheckouts(async ({ make }) => {
    const repo = make("repo");
    const cases = [
      ["bash", "gh pr merge 5"],
      ["bash", "gh api -X PUT repos/o/r/pulls/5/merge"],
      ["powershell", "gh pr merge 5"],
      ["bash", "gh pr merge 5 --repo other/x"],
      ["bash", "dev-loops loop wait-until -- gh pr merge 5"],
      ["bash", "dev-loops loop wait-until -- dev-loops loop wait-until -- gh pr merge 5"],
    ];
    for (const role of [undefined, "developer"]) {
      for (const [toolName, command] of cases) {
        const decision = await inDir(repo, role, command, toolName);
        assert.equal(decision.block, true, `${role} ${toolName} ${command}`);
        assert.equal(decision.reason.split("\n").at(-1), RAW_MERGE_MARKER, `${role} ${command}`);
      }
    }
  });
});

test("the raw-merge refusal names the wrapper, the hand-back and the human merge", async () => {
  await withCheckouts(async ({ make }) => {
    const repo = make("repo");
    for (const command of ["gh pr merge 5", "gh pr merge"]) {
      const { reason } = await inDir(repo, undefined, command);
      for (const text of [/scripts\/github\/merge-pr\.mjs/, /hands back the merge-ready evidence/, /autonomy\.humanMergeOnly/]) {
        assert.match(reason, text, command);
      }
      assert.match(reason.split("\n").at(-1), /^stop: escalate; RAW-GH-PR-MERGE-BYPASS; /, command);
    }
  });
});

test("a blocked raw merge leaves no merge-owner grant", async () => {
  await withCheckouts(async ({ make }) => {
    fs.rmSync(APPROVAL_ENV.DEVLOOPS_APPROVAL_DIR, { recursive: true, force: true });
    const decision = await inDir(make("repo"), undefined, "node scripts/github/merge-pr.mjs --check; gh pr merge 5");
    assert.equal(decision.block, true);
    assert.equal(fs.existsSync(path.join(APPROVAL_ENV.DEVLOOPS_APPROVAL_DIR, "merge-owner")), false);
  });
});

test("the nearest checkout of the session directory decides the raw-merge guard", async () => {
  await withCheckouts(async ({ root, make }) => {
    const repo = make("repo", { config: ".devloops.yaml" });
    const sub = path.join(repo, "a", "b");
    fs.mkdirSync(sub, { recursive: true });
    const link = path.join(root, "link");
    fs.symlinkSync(sub, link);
    for (const cwd of [sub, link, make("worktree", { git: "file" })]) {
      assert.equal((await inDir(cwd, undefined, "gh pr merge 5")).block, true, cwd);
    }
    const nested = make(path.join("repo", "nested"), { config: null });
    const outside = path.parse(root).root;
    for (const cwd of [outside, nested]) {
      assert.deepEqual(await inDir(cwd, undefined, "gh pr merge 5"), { block: false }, cwd);
    }
  });
});

test("a raw merge keeps the reviewer marker and the unmarked judge denial", async () => {
  await withCheckouts(async ({ make }) => {
    const repo = make("repo");
    assertReviewMarker(await inDir(repo, "review", "gh pr merge 5"), REVIEW_MARKER, "review");
    const judge = await inDir(repo, "judge", "gh pr merge 5");
    assert.equal(judge.block, true);
    assert.deepEqual(markerLines(judge.reason), []);
  });
});

test("no other Bash-gate rule blocks on Pi in a managed checkout", async () => {
  await withCheckouts(async ({ make }) => {
    const repo = make("repo");
    for (const command of ["gh pr create --fill", "node -e 'x'"]) {
      assert.deepEqual(await inDir(repo, undefined, command), { block: false }, command);
    }
  });
});

// A read-only child loads the whole extension, so the mutation-capable post-merge hooks must stay
// inert there: `isMergeCapableCommand` splits shell segments without quote awareness, so the
// reviewer's allowed read form below is misread as a merge. Without the guard `onToolResult` marks
// pending post-merge work and `onAgentEnd` runs pi update, checkout sync and cleanup (#2634).
test("a read-only Pi session never runs the mutation-capable post-merge hooks", async () => {
  const calls = [];
  const events = new Map();
  extension(
    { on: (e, h) => events.set(e, h), registerCommand() {}, exec: async () => ({ code: 0 }) },
    {
      postMergeUpdateHook: {
        getState: () => ({}),
        onSessionStart: () => {},
        onToolResult: async (event, ctx) => { calls.push(["tool_result", event, ctx]); },
        onUserBash: async (event, ctx) => { calls.push(["user_bash", event, ctx]); return undefined; },
        onAgentEnd: async (event, ctx) => { calls.push(["agent_end", event, ctx]); },
      },
    },
  );
  const piContext = (prompt, sessionId) => ({
    cwd: process.cwd(),
    getSystemPrompt: prompt === undefined ? undefined : () => prompt,
    ...(sessionId === undefined ? {} : { sessionManager: { getSessionId: () => sessionId } }),
  });
  const quotedMergeSearch = "grep '; gh pr merge 42 ;' README.md";
  // The native async markers are process-global; snapshot and clear them so the untagged main-agent
  // case below resolves unrestricted even when the test runner is itself a native child.
  const priors = NATIVE_ENV_MARKERS.map((name) => [name, process.env[name]]);
  for (const name of NATIVE_ENV_MARKERS) delete process.env[name];
  try {
    for (const [label, ctx] of [
      ["reviewer", piContext(tag("review"), "child-review")],
      ["judge", piContext(tag("judge"), "child-judge")],
      ["unresolved fail-closed child", piContext(tag(""), "child-blank")],
    ]) {
      await events.get("tool_result")({ toolName: "bash", input: { command: quotedMergeSearch } }, ctx);
      await events.get("user_bash")({ command: "gh pr merge 42", cwd: process.cwd() }, ctx);
      await events.get("agent_end")({}, ctx);
      assert.deepEqual(calls, [], `${label} must not reach the post-merge hooks`);
    }

    // An unrestricted session (the main agent, or a fixer/developer child) still runs them.
    const main = piContext(undefined, "main-session");
    await events.get("tool_result")({ toolName: "bash", input: { command: "gh pr merge 42 --squash" } }, main);
    await events.get("agent_end")({}, main);
    assert.deepEqual(calls.map(([name]) => name), ["tool_result", "agent_end"]);
  } finally {
    for (const [name, prior] of priors) {
      if (prior === undefined) delete process.env[name];
      else process.env[name] = prior;
    }
  }
});
