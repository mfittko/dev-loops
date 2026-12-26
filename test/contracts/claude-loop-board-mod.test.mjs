import assert from "node:assert/strict";
import { test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { agentRowLabel, newToasts, register, renderBoard } from "../../.claude/hooks/loop-board.mjs";
import { formatCliError } from "../../scripts/lib/format-cli-error.mjs";

const hooksDir = path.resolve(fileURLToPath(new URL("../../.claude/hooks/", import.meta.url)));
const ROOT = "/work/my repo";
const PLUGIN = "/plug";
const REMEDY = `run node '${PLUGIN}/bin/dev-loops-run' --repo-root '${ROOT}' cli/index.mjs loop board --json in a terminal to see the failure`;

const unit = (pr, headSha = "aaaaaaa") => ({
  pr,
  claim: { runId: "r1", active: true, claimedAt: null },
  idleSeconds: 185,
  lifecycleState: "ready",
  nextAction: "await_final_human_approval",
  rounds: { draft_gate: 1, pre_approval_gate: 2 },
  headSha,
  mergeStateStatus: "CLEAN",
});
const action = (pr) => ({ pr, action: "approve merge", detail: "gates clean", source: "gate-coordination" });
const boardOf = (units, operatorActions = []) => ({ ok: true, generatedAt: "2026-01-01T00:00:00.000Z", units, operatorActions });
const ran = (board) => ({ exitCode: 0, stdout: JSON.stringify(board), stderr: "" });

test("renderBoard renders one row per unit and the pending operator actions", () => {
  assert.deepEqual(renderBoard(ran(boardOf([unit(7), unit(9)], [action(7)])), ROOT), [
    "PR 7  ready  await_final_human_approval  draft r1  pre r2  merge:CLEAN  idle 3m",
    "PR 9  ready  await_final_human_approval  draft r1  pre r2  merge:CLEAN  idle 3m",
    "Pending operator actions",
    "PR 7: approve merge (gates clean) [gate-coordination]",
  ]);
});

test("renderBoard renders an empty board", () => {
  assert.deepEqual(renderBoard(ran(boardOf([])), ROOT), ["No live or recent units.", "Pending operator actions", "none"]);
});

test("renderBoard renders a degraded row with the first error line and shows missing values as -", () => {
  const degraded = { ...unit(7), error: "toolchain_head_mismatch: head not contained\nsecond line" };
  const bare = { ...unit(8), idleSeconds: null, lifecycleState: null, nextAction: null, rounds: null, mergeStateStatus: null };
  assert.deepEqual(renderBoard(ran(boardOf([degraded, bare])), ROOT).slice(0, 2), [
    "PR 7  error: toolchain_head_mismatch: head not contained",
    "PR 8  -  -  draft r-  pre r-  merge:-  idle -",
  ]);
});

test("renderBoard strips terminal control characters from board text", () => {
  const hostile = { ...action(7), detail: "\u001b[2Jgone\nmore" };
  assert.equal(renderBoard(ran(boardOf([], [hostile])), ROOT).at(-1), "PR 7: approve merge ( [2Jgone more) [gate-coordination]");
});

test("renderBoard renders a plain message for a rejected, failed, ok:false or unreadable call", () => {
  assert.deepEqual(renderBoard({ rejected: "spawn node ENOENT" }, ROOT, PLUGIN), ["loop board failed: spawn node ENOENT", REMEDY]);
  assert.deepEqual(renderBoard({ exitCode: 2, stdout: "", stderr: "bad flag\nusage" }, ROOT, PLUGIN), ["loop board failed: exit 2: bad flag", REMEDY]);
  assert.deepEqual(renderBoard(ran({ ok: false, error: "no origin" }), ROOT, PLUGIN), ["loop board failed: no origin", REMEDY]);
  assert.deepEqual(renderBoard({ exitCode: 0, stdout: "not json", stderr: "" }, ROOT, PLUGIN), ["loop board failed: unreadable output", REMEDY]);
  assert.deepEqual(renderBoard(ran({ ok: true }), ROOT, PLUGIN), ["loop board failed: unreadable output", REMEDY]);
});

test("the failure remedy single-quotes a root with a $ and a single quote", () => {
  assert.equal(
    renderBoard({ rejected: "boom" }, "/work/$team/it's", PLUGIN)[1],
    REMEDY.replace(`'${ROOT}'`, () => `'/work/$team/it'\\''s'`),
  );
});

test("renderBoard shows the error of the first {ok:false} stderr line on a non-zero exit", () => {
  const stderr = `warning: slow\n${formatCliError(new Error("no origin remote"))}\n`;
  assert.deepEqual(renderBoard({ exitCode: 1, stdout: "", stderr }, ROOT, PLUGIN), ["loop board failed: exit 1: no origin remote", REMEDY]);
});

test("renderBoard reports a null unit or operator action as unreadable output", () => {
  for (const board of [boardOf([null]), boardOf([], [null])]) {
    assert.deepEqual(renderBoard(ran(board), ROOT, PLUGIN), ["loop board failed: unreadable output", REMEDY]);
  }
});

test("newToasts fires once per (pr, action, headSha)", () => {
  const seen = new Set();
  const first = boardOf([unit(7)], [action(7)]);
  assert.deepEqual(newToasts(seen, first), ["PR 7: approve merge (gates clean)"]);
  assert.deepEqual(newToasts(seen, first), []);
  assert.deepEqual(newToasts(seen, boardOf([unit(7, "bbbbbbb")], [action(7)])), ["PR 7: approve merge (gates clean)"]);
});

// The stub records every call on `$`; any member it lacks throws when the mod touches it.
function stubSession(result) {
  const calls = [];
  const timers = [];
  const record = (name, value) => (...args) => {
    calls.push([name, ...args]);
    return value;
  };
  const $ = {
    plugin: { root: "/plug" },
    command: { register: record("command.register", Promise.resolve({})) },
    session: { root: record("session.root", Promise.resolve(ROOT)) },
    process: { run: (...args) => (calls.push(["process.run", ...args]), result()) },
    ui: {
      open: record("ui.open", Promise.resolve()),
      invalidate: record("ui.invalidate"),
      resolve: record("ui.resolve", { Box: (props) => ({ type: "Box", props }), Text: (props) => ({ type: "Text", props }) }),
      toast: record("ui.toast"),
    },
    clock: {
      every: (ms, fn) => {
        calls.push(["clock.every", ms]);
        const timer = { fn, cancelled: false, cancel: () => (calls.push(["timer.cancel"]), (timer.cancelled = true)) };
        timers.push(timer);
        return timer;
      },
    },
  };
  return { $, calls, timers };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

async function load(session) {
  const hooks = {};
  register((event, matcher, hook) => {
    hooks[matcher.component === "AgentRow" ? "agentRow" : event] = hook ? { matcher, hook } : { hook: matcher };
  });
  await hooks["session.start"].hook(session.$, {}, async () => ({}));
  const run = async (args = "") => {
    await hooks["command.run"].hook(session.$, { command: "loop-board", args }, async () => ({}));
    await flush();
  };
  const paneLines = () => hooks["ui.render"].hook(session.$, {}).props.children.map((child) => child.props.children);
  return { hooks, run, paneLines };
}

const names = (calls, name) => calls.filter(([called]) => called === name);
const toastsOf = (session) => names(session.calls, "ui.toast").map(([, text]) => text);

test("register stays inert until /loop-board, refreshes every 120 s and /loop-board off cancels the timer", async () => {
  const session = stubSession(async () => ran(boardOf([unit(7)], [action(7)])));
  const mod = await load(session);
  assert.equal(names(session.calls, "process.run").length, 0);
  assert.equal(names(session.calls, "clock.every").length, 0);
  assert.deepEqual(mod.hooks["command.run"].matcher, { command: "loop-board" });
  assert.deepEqual(mod.hooks["ui.render"].matcher, { component: "Pane", requestId: "loop-board" });

  await mod.run();
  assert.equal(names(session.calls, "process.run").length, 1);
  assert.deepEqual(names(session.calls, "clock.every"), [["clock.every", 120000]]);
  assert.match(mod.paneLines()[0], /^PR 7 {2}ready/);

  session.timers[0].fn();
  await flush();
  assert.equal(names(session.calls, "process.run").length, 2);

  await mod.run("off");
  assert.equal(session.timers[0].cancelled, true);
  assert.equal(names(session.calls, "process.run").length, 2);
});

test("running /loop-board twice keeps one live timer", async () => {
  const session = stubSession(async () => ran(boardOf([])));
  const mod = await load(session);
  await mod.run();
  await mod.run();
  assert.deepEqual(session.timers.map((timer) => timer.cancelled), [true, false]);
});

const STOPPED = ["Loop board stopped. Run /loop-board to start it."];
// A process call that stays pending until the test settles it.
function deferredRuns() {
  const settle = [];
  return { settle, result: () => new Promise((resolve) => settle.push(resolve)) };
}

test("the command, pane and invalidate calls carry their arguments", async () => {
  const session = stubSession(async () => ran(boardOf([])));
  const mod = await load(session);
  assert.deepEqual(mod.paneLines(), ["Run /loop-board to load the loop board."]);
  await mod.run();
  assert.deepEqual(names(session.calls, "command.register"), [["command.register", {
    name: "loop-board", description: "Show the dev-loops loop board.", argumentHint: "[off]", immediate: true,
  }]]);
  assert.deepEqual(names(session.calls, "ui.open"), [["ui.open", { id: "loop-board", title: "Loop board" }]]);
  assert.deepEqual([...new Set(names(session.calls, "ui.invalidate").map(([, arg]) => arg))], ["ui.render"]);
});

test("/loop-board sets the loading text until the first refresh returns", async () => {
  const { result } = deferredRuns();
  const mod = await load(stubSession(result));
  await mod.run();
  assert.deepEqual(mod.paneLines(), ["Loading the loop board..."]);
});

test("a refresh that returns after /loop-board off writes no pane and no toast", async () => {
  const { settle, result } = deferredRuns();
  const session = stubSession(result);
  const mod = await load(session);
  await mod.run();
  await mod.run("off");
  settle[0](ran(boardOf([unit(7)], [action(7)])));
  await flush();
  assert.deepEqual(mod.paneLines(), STOPPED);
  assert.deepEqual(toastsOf(session), []);
});

test("a refresh superseded by a new /loop-board writes no pane and no toast", async () => {
  const { settle, result } = deferredRuns();
  const session = stubSession(result);
  const mod = await load(session);
  await mod.run();
  await mod.run();
  settle[1](ran(boardOf([])));
  await flush();
  settle[0](ran(boardOf([unit(7)], [action(7)])));
  await flush();
  assert.equal(mod.paneLines()[0], "No live or recent units.");
  assert.deepEqual(toastsOf(session), []);
});

test("a rejected ui.open keeps the old timer", async () => {
  const session = stubSession(async () => ran(boardOf([])));
  const mod = await load(session);
  await mod.run();
  session.$.ui.open = async () => {
    throw new Error("no pane");
  };
  await assert.rejects(mod.run(), /no pane/);
  assert.deepEqual(session.timers.map((timer) => timer.cancelled), [false]);
});

test("/loop-board off during a pending ui.open creates no timer and starts no refresh", async () => {
  const session = stubSession(async () => ran(boardOf([])));
  let open;
  session.$.ui.open = () => new Promise((resolve) => (open = resolve));
  const mod = await load(session);
  const start = mod.run();
  await mod.run("off");
  open();
  await start;
  assert.equal(names(session.calls, "clock.every").length, 0);
  assert.equal(names(session.calls, "process.run").length, 0);
  assert.deepEqual(mod.paneLines(), STOPPED);
});

test("overlapping /loop-board runs leave one live timer", async () => {
  const session = stubSession(async () => ran(boardOf([])));
  const mod = await load(session);
  await Promise.all([mod.run(), mod.run()]);
  assert.deepEqual(session.timers.map((timer) => timer.cancelled), [true, false]);
});

test("a rejected session.root shows the error and a placeholder remedy without a process call", async () => {
  const session = stubSession(async () => ran(boardOf([])));
  session.$.session.root = async () => {
    throw new Error("no session root");
  };
  const mod = await load(session);
  await mod.run();
  assert.deepEqual(mod.paneLines(), ["loop board failed: no session root", REMEDY.replace(ROOT, "<repo root>")]);
  assert.equal(names(session.calls, "process.run").length, 0);
});

test("the mod calls only its one process call and command, UI and clock calls", async () => {
  const session = stubSession(async () => ran(boardOf([unit(7)], [action(7)])));
  const mod = await load(session);
  await mod.run();
  mod.paneLines();
  await mod.run("off");
  assert.deepEqual(names(session.calls, "process.run"), [[
    "process.run",
    ["node", "/plug/bin/dev-loops-run", "--repo-root", ROOT, "cli/index.mjs", "loop", "board", "--json"],
    { timeoutMs: 90000 },
  ]]);
  assert.deepEqual([...new Set(session.calls.map(([name]) => name))].sort(), [
    "clock.every", "command.register", "process.run", "session.root", "timer.cancel",
    "ui.invalidate", "ui.open", "ui.resolve", "ui.toast",
  ]);
});

test("a rejected process call shows the error and the remedy in the pane", async () => {
  const session = stubSession(async () => {
    throw new Error("timed out after 90000 ms");
  });
  const mod = await load(session);
  await mod.run();
  assert.deepEqual(mod.paneLines(), ["loop board failed: timed out after 90000 ms", REMEDY]);
});

test("after a reload each pending action toasts once more", async () => {
  const state = async () => ran(boardOf([unit(7), unit(9)], [action(7), action(9)]));
  const before = stubSession(state);
  const mod = await load(before);
  await mod.run();
  before.timers[0].fn();
  await flush();
  assert.equal(toastsOf(before).length, 2);

  const after = stubSession(state);
  await (await load(after)).run();
  assert.deepEqual(toastsOf(after), ["PR 7: approve merge (gates clean)", "PR 9: approve merge (gates clean)"]);
});

// `claude plugin validate` refuses a call that hands `$` to anything but a top-level function.
test("the mod passes $ only to top-level functions", () => {
  const text = fs.readFileSync(path.join(hooksDir, "loop-board.mjs"), "utf8");
  const source = ts.createSourceFile("loop-board.mjs", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const isFunction = (node) => node && (ts.isArrowFunction(node) || ts.isFunctionExpression(node));
  const topLevel = new Set(source.statements.flatMap((statement) => {
    if (ts.isFunctionDeclaration(statement)) return [statement.name.text];
    if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) return [];
    return statement.declarationList.declarations.filter((decl) => isFunction(decl.initializer)).map((decl) => decl.name.text);
  }));
  const passed = [];
  const visit = (node) => {
    if (ts.isCallExpression(node) && node.arguments.some((arg) => ts.isIdentifier(arg) && arg.text === "$")) {
      passed.push(node.expression.getText());
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  assert.ok(passed.length, "expected at least one call that passes $");
  assert.deepEqual(passed.filter((callee) => !topLevel.has(callee)), []);
});

test("hooks.json declares the mod module next to the hooks", () => {
  const config = JSON.parse(fs.readFileSync(path.join(hooksDir, "hooks.json"), "utf8"));
  assert.deepEqual(Object.keys(config).sort(), ["hooks", "modules"]);
  assert.deepEqual(config.modules, ["./loop-board.mjs"]);
  assert.ok(fs.existsSync(path.join(hooksDir, "loop-board.mjs")));
});

// The documented AgentRow props the label reads.
const agent = (over = {}) => ({
  description: "fixer PR 12 @abc1234",
  label: "Running tests",
  model: "claude-opus-5",
  tokenCount: 50_000,
  contextWindowSize: 200_000,
  tokenSamples: [40_000, 48_000, 50_000],
  status: "running",
  ...over,
});

test("the agent row label shows PR, short SHA, model, context % and token trend", () => {
  assert.equal(agentRowLabel(agent()), "PR 12 @abc1234  claude-opus-5  ctx 25%  +2000");
  assert.equal(agentRowLabel(agent({ description: "coordinator PR 7", tokenSamples: [60_000, 50_000] })), "PR 7  claude-opus-5  ctx 25%  -10000");
});

test("the agent row label flags ctx-high at and above 80 %, not below", () => {
  assert.equal(agentRowLabel(agent({ tokenCount: 160_000 })), "PR 12 @abc1234  claude-opus-5  ctx 80%  +2000  ctx-high");
  assert.match(agentRowLabel(agent({ tokenCount: 190_000 })), / ctx 95% .* ctx-high$/);
  assert.equal(agentRowLabel(agent({ tokenCount: 159_999 })), "PR 12 @abc1234  claude-opus-5  ctx 79%  +2000");
});

test("the agent row label flags idle for a running agent whose last 4 token samples are equal, and nothing less", () => {
  assert.match(agentRowLabel(agent({ tokenSamples: [1, 9, 9, 9, 9] })), / {2}\+0 {2}idle$/);
  for (const over of [{ tokenSamples: [9, 9, 9] }, { tokenSamples: [8, 9, 9, 9] }, { tokenSamples: [9, 9, 9, 9], status: "completed" }]) {
    assert.doesNotMatch(agentRowLabel(agent(over)), /idle/);
  }
});

test("the agent row label leaves out a missing model, context window or token trend", () => {
  assert.equal(agentRowLabel(agent({ model: undefined })), "PR 12 @abc1234  ctx 25%  +2000");
  for (const contextWindowSize of [undefined, 0]) {
    assert.equal(agentRowLabel(agent({ contextWindowSize, tokenCount: 190_000 })), "PR 12 @abc1234  claude-opus-5  +2000");
  }
  for (const tokenCount of [0, undefined]) {
    assert.equal(agentRowLabel(agent({ tokenCount })), "PR 12 @abc1234  claude-opus-5  +2000");
  }
  for (const tokenSamples of [[], [50_000], undefined]) {
    assert.equal(agentRowLabel(agent({ tokenSamples })), "PR 12 @abc1234  claude-opus-5  ctx 25%");
  }
});

test("without a description ref the agent row label starts with the label of Claude Code", () => {
  for (const description of ["coordinator work order", undefined]) {
    assert.equal(agentRowLabel(agent({ description })), "Running tests  claude-opus-5  ctx 25%  +2000");
  }
});

test("control characters never reach the agent row label", () => {
  assert.equal(agentRowLabel(agent({ description: undefined, label: "a\u001b[2J\nb", model: "m\u0007", tokenSamples: [] })), "a [2J b  m   ctx 25%");
});

test("the AgentRow hook changes only label and makes no call on $", async () => {
  const mod = await load(stubSession(async () => ran(boardOf([]))));
  assert.deepEqual(mod.hooks.agentRow.matcher, { component: "AgentRow" });
  const touched = [];
  const $ = new Proxy({}, { get: (_, name) => touched.push(name) });
  const e = { component: "AgentRow", requestId: "r", props: { ...agent(), id: "a1", isHidden: false, rowIds: ["a1"] } };
  const passed = [];
  const answer = await mod.hooks.agentRow.hook($, e, async (event) => (passed.push(event), "drawn"));
  assert.equal(answer, "drawn");
  assert.deepEqual(passed, [{ ...e, props: { ...e.props, label: "PR 12 @abc1234  claude-opus-5  ctx 25%  +2000" } }]);
  assert.deepEqual(touched, []);
});
