import assert from "node:assert/strict";
import { test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { agentRowLabel, newToasts, register } from "../../.claude/hooks/loop-board.mjs";
import { formatCliError } from "../../scripts/lib/format-cli-error.mjs";

const hooksDir = path.resolve(fileURLToPath(new URL("../../.claude/hooks/", import.meta.url)));
const ROOT = "/work/my repo";
const PLUGIN = "/plug";
const REMEDY = `run node '${PLUGIN}/bin/dev-loops-run' --repo-root '${ROOT}' cli/index.mjs loop board --json in a terminal to see the failure`;

const NOW = Date.parse("2026-01-01T12:00:00.000Z");
const ago = (minutes) => new Date(NOW - minutes * 60_000).toISOString();
const unit = (pr, over = {}) => ({
  pr, issue: null, title: `Change ${pr}`, author: "me", where: "here", step: "final_review", state: "running", stateText: "Work runs",
  decision: null, stateReadAt: null, stateOfOldHead: null, lastEventAt: ago(1), ...over,
});
const decided = (pr, id, text, since = ago(12), over = {}) => unit(pr, { state: "decision", stateText: "Your decision is needed", decision: { id, text, since }, ...over });
const silent = (pr, minutes, over = {}) => unit(pr, { state: "silent", stateText: `Silent for ${minutes} min`, lastEventAt: ago(minutes), ...over });
const boardOf = (units, over = {}) => ({ ok: true, generatedAt: ago(0), silentAfterMinutes: 20, release: null, units, operatorActions: [], ...over });
const ran = (board) => ({ exitCode: 0, stdout: JSON.stringify(board), stderr: "" });
const RELEASE = { title: "v1.5.0", dueOn: "2027-01-07T23:00:00Z", openCount: 4, openIssues: [] };

const agentInfo = (id, type, over = {}) => ({
  id, type: `dev-loops:${type}`, description: "work order", status: "running", startTime: 1, tokenCount: 10, label: "", ...over,
});
const coordinator = (id, name, over = {}) => agentInfo(id, "dev-loop", { description: `coordinator ${name}`, status: "waiting", ...over });

const el = (type) => (props) => ({ type, props });
const ELEMENTS = { Box: el("Box"), Text: el("Text"), Button: el("Button"), Progress: el("Progress") };

// One line for each leaf of a column; the parts of a row share a line.
function lines(node) {
  const { type, props } = node;
  if (type === "Text") return [props.children];
  if (type === "Button") return [`[${props.hotkey ? `${props.hotkey}: ` : ""}${props.label}]`];
  if (type === "Progress") return [`<${props.label} ${props.valueText}>`];
  const parts = props.children.map(lines);
  return props.flexDirection === "row" ? [parts.flat().join(" | ")] : parts.flat();
}
const walk = (node) => [node, ...[node.props.children].flat().filter((child) => child?.props).flatMap(walk)];

// The stub records every call on `$`; any member it lacks throws when the mod touches it.
// Without `agents` it has no `$.agent`, so the mod starts no second timer.
function stubSession(result, { agents, fill = async () => ({ isFilled: true }) } = {}) {
  const calls = [];
  const timers = [];
  const clock = { now: NOW };
  const record = (name, value) => (...args) => {
    calls.push([name, ...args]);
    return value;
  };
  const $ = {
    plugin: { root: "/plug" },
    command: { register: record("command.register", Promise.resolve({})) },
    session: { root: record("session.root", Promise.resolve(ROOT)) },
    process: { run: (...args) => (calls.push(["process.run", ...args]), result()) },
    prompt: { fill: (args) => (calls.push(["prompt.fill", args]), fill()), submit: record("prompt.submit") },
    ui: {
      open: record("ui.open", Promise.resolve()),
      invalidate: record("ui.invalidate"),
      resolve: record("ui.resolve", ELEMENTS),
      toast: record("ui.toast"),
    },
    clock: {
      now: async () => (calls.push(["clock.now"]), clock.now),
      every: (ms, fn) => {
        calls.push(["clock.every", ms]);
        const timer = { ms, fn, cancelled: false, cancel: () => (calls.push(["timer.cancel"]), (timer.cancelled = true)) };
        timers.push(timer);
        return timer;
      },
    },
  };
  if (agents) $.agent = { list: async () => (calls.push(["agent.list"]), agents()) };
  return { $, calls, timers, clock };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

async function load(session) {
  const hooks = {};
  register((event, matcher, hook) => {
    const entry = hook ? { matcher, hook } : { hook: matcher };
    hooks[matcher.component === "AgentRow" ? "agentRow" : event] = entry;
    return { catch: (handler) => (entry.catch = handler) };
  });
  await hooks["session.start"].hook(session.$, {}, async () => ({}));
  const run = async (args = "") => {
    await hooks["command.run"].hook(session.$, { command: "loop-board", args }, async () => ({}));
    await flush();
  };
  const tree = (surface = "desktop") => hooks["ui.render"].hook(session.$, { surface });
  const pane = (surface) => lines(tree(surface));
  const plain = () => lines(hooks["ui.render"].catch(session.$, { surface: "desktop" }));
  const press = async (key, surface) => {
    await walk(tree(surface)).find((node) => node.type === "Button" && node.props.key === key).props.onPress();
    await flush();
  };
  return { hooks, run, tree, pane, plain, press };
}

const names = (calls, name) => calls.filter(([called]) => called === name);
const toastsOf = (session) => names(session.calls, "ui.toast").map(([, text]) => text);

async function open(board, options) {
  const session = stubSession(async () => ran(board), options);
  const mod = await load(session);
  await mod.run();
  return { session, mod };
}

// DoD10 fixture: a decision, a running round, a CI wait, a silent change, two PRs elsewhere and a release.
const FIXTURE = boardOf([
  decided(1, "d1", "Approve the merge", ago(12), { title: "Start check", stateReadAt: ago(12) }),
  silent(2, 34, { title: "Finding fields", step: "build" }),
  unit(3, { title: "Move commands", step: "draft_review" }),
  unit(4, { title: "Sync main", state: "waits_ci", stateText: "Waits for CI", stateReadAt: ago(9), stateOfOldHead: true }),
  unit(5, { where: "elsewhere", author: "bot", state: "unknown", stateText: "No review state yet" }),
  unit(6, { where: "elsewhere", author: "bot", state: "unknown", stateText: "No review state yet" }),
], { release: RELEASE });
const ROUND = [coordinator("c", "PR 3"), agentInfo("r", "gate-coordinator", { parentId: "c" }), agentInfo("v1", "review", { parentId: "r" }), agentInfo("v2", "review", { parentId: "r" })];

test("the desktop and terminal panes draw the same fixture board", async () => {
  const { mod } = await open(FIXTURE, { agents: () => [...ROUND, agentInfo("x", "Explore")] });
  assert.deepEqual(mod.pane("desktop"), [
    "1 decision waits for you",
    "Start check: Approve the merge | 12 min",
    "[a: Ask me now]",
    "Start check", "<Final review 3 of 4>", "Waits for you: Approve the merge", "Review state is 12 min old",
    "Finding fields", "<Build 1 of 4>", "Silent for 34 min | [c: Ask Claude to check]",
    "Move commands", "<Draft review 2 of 4>", "2 reviewers work",
    "Sync main", "<Final review 3 of 4>", "Waits for CI", "Review state is 9 min old, of an older commit",
    "bot: 2 PRs elsewhere",
    "Other agents: 1",
    "v1.5.0: 4 issues open, due 7 January",
  ]);
  assert.deepEqual(mod.pane("terminal"), [
    "1 decision waits for you",
    "Start check: Approve the merge | 12 min",
    "[a: Ask me now]",
    "Start check | final review | Waits for you: Approve the merge | Review state is 12 min old",
    "Finding fields | build | Silent for 34 min | [c: Ask Claude to check]",
    "Move commands | draft review | 2 reviewers work",
    "Sync main | final review | Waits for CI | Review state is 9 min old, of an older commit",
    "Other agents: 1",
    "v1.5.0: 4 issues open, due 7 January",
  ]);
  assert.deepEqual(mod.pane("vscode"), mod.pane("terminal"));
});

const orange = (mod, surface) => walk(mod.tree(surface)).filter((node) => node.props.color === "warning").map((node) => node.props.children);
const failNextRead = async (session) => {
  session.$.process.run = async () => ({ exitCode: 1, stdout: "", stderr: "bad" });
  session.timers[0].fn();
  await flush();
};
const LIVE_ON_1 = () => [coordinator("c", "PR 1")];
for (const [state, board, agents, expected, colored = [], options = {}] of [
  ["two decisions", boardOf([decided(1, "a", "Q one"), decided(2, "b", "Q two")]), undefined,
    ["2 decisions wait for you", "Change 1: Q one | 12 min"], ["Change 1: Q one", "Waits for you: Q one", "Waits for you: Q two"]],
  ["a decision of an elsewhere change", boardOf([decided(1, "a", "Q", ago(1), { where: "elsewhere", author: "bot" }), unit(2, { where: "elsewhere", author: "bot" })]), undefined,
    ["1 decision waits for you", "Change 1: Q | 1 min", "bot: 1 PRs elsewhere"], ["Change 1: Q", "Waits for you: Q"]],
  ["a decision beside a silent change", boardOf([decided(1, "a", "Q"), silent(2, 34)]), undefined, ["1 decision waits for you", "Silent for 34 min | [c: Ask Claude to check]"], ["Change 1: Q", "Waits for you: Q"]],
  ["nothing runs", boardOf([unit(1, { state: "hands_over", stateText: "Changes hands: a new coordinator starts" })]), undefined,
    ["0 of 1 changes are running", "Nothing waits for you", "Changes hands: a new coordinator starts"]],
  ["all run", boardOf([unit(1)]), undefined, ["1 of 1 changes are running", "Nothing waits for you", "Work runs"]],
  ["a silent change", boardOf([silent(1, 34), unit(2)]), undefined, ["Change 1 is silent for 34 min", "Silent for 34 min | [c: Ask Claude to check]"]],
  ["ages in days and hours", boardOf([decided(1, "a", "Q", ago(3 * 1440)), unit(2, { stateReadAt: ago(90) })]), undefined,
    ["Change 1: Q | 3 d", "Review state is 1 h old"], ["Change 1: Q", "Waits for you: Q"]],
  ["two silent changes", boardOf([silent(1, 40), silent(2, 25)]), undefined,
    ["Change 1 is silent for 40 min and 1 more", "Silent for 40 min | [c: Ask Claude to check]", "Silent for 25 min | [Ask Claude to check]"]],
  ["a stopped agent", boardOf([silent(1, 34)]), () => [coordinator("c", "PR 1", { status: "completed" })],
    ["Change 1 is silent for 34 min", "Silent for 34 min | [c: Ask Claude to check]"]],
  ["ready to merge", boardOf([unit(1, { state: "ready_to_merge", stateText: "Ready to merge", step: "merge" })]), undefined, ["Ready to merge", "<Merge 4 of 4>"]],
  ["a base wait", boardOf([unit(1, { state: "waits_base", stateText: "Waits for an update from main" })]), undefined, ["Waits for an update from main"]],
  ["a live agent on a base wait", boardOf([unit(1, { state: "waits_base", stateText: "Waits for an update from main", stateReadAt: ago(9) })]), LIVE_ON_1,
    ["1 of 1 changes are running", "Coordinator waits"]],
  ["a live agent on a silent change", boardOf([silent(1, 34)]), LIVE_ON_1, ["1 of 1 changes are running", "Coordinator waits"]],
  ["an unreadable claim", boardOf([unit(1, { error: "boom" })]), undefined, ["Work runs", "Its local claim could not be read"]],
  ["empty", boardOf([], { release: { ...RELEASE, dueOn: null, openCount: 1 } }), undefined, ["No change is in work", "v1.5.0: 1 issue open"]],
  ["a CI wait", boardOf([unit(1, { state: "waits_ci", stateText: "Waits for CI" })]), undefined, ["Waits for CI"]],
  ["a review state of an older commit", boardOf([unit(1, { stateReadAt: ago(9), stateOfOldHead: true })]), undefined, ["Review state is 9 min old, of an older commit"]],
  ["an unknown state", boardOf([unit(1, { state: "unknown", stateText: "No review state yet" })]), undefined, ["No review state yet"]],
  ["a failed command with the last rows", boardOf([unit(1)]), undefined, ["loop board failed: exit 1: bad", "Last read 0 min ago", "Work runs"], [],
    { act: failNextRead }],
  ["a refused fill", boardOf([decided(1, "a", "Q")]), undefined, ["[a: Ask me now] | Type: Ask me the open decision of PR 1."], ["Change 1: Q", "Waits for you: Q"],
    { fill: async () => ({ isFilled: false }), act: (session, mod) => mod.press("ask-decision") }],
]) {
  test(`the pane draws ${state}`, async () => {
    const { session, mod } = await open(board, { agents, fill: options.fill });
    await options.act?.(session, mod);
    const drawn = mod.pane("desktop");
    for (const line of expected) assert.ok(drawn.includes(line), `${line} in ${JSON.stringify(drawn)}`);
    for (const surface of ["desktop", "terminal"]) assert.deepEqual(orange(mod, surface), colored);
    if (state === "a live agent on a base wait") assert.ok(!drawn.some((line) => /Review state|Waits for an update/.test(line)));
    if (state === "a live agent on a silent change") assert.ok(!drawn.some((line) => /silent/i.test(line)));
  });
}

test("ready to merge is grey", async () => {
  const { mod } = await open(boardOf([unit(1, { state: "ready_to_merge", stateText: "Ready to merge" })]));
  assert.equal(walk(mod.tree()).find((node) => node.props.children === "Ready to merge").props.dimColor, true);
});

const changeLines = (mod) => mod.pane("terminal").filter((line) => line.includes(" | "));

test("agents join the change of their nearest named ancestor", async () => {
  const board = boardOf([unit(1), unit(2, { issue: 7 }), unit(3, { issue: 7 }), unit(null, { issue: 8, title: "Issue 8" }), unit(4, { issue: 9 })]);
  const agents = [
    coordinator("c", "PR 1", { status: "completed" }),
    agentInfo("r", "gate-coordinator", { parentId: "c" }),
    agentInfo("j", "judge", { parentId: "r", startTime: 5 }),
    agentInfo("v1", "review", { parentId: "r" }),
    agentInfo("v2", "review", { parentId: "r" }),
    coordinator("second", "PR 1"),
    coordinator("two-prs", "issue 7"),
    coordinator("bare", "issue 8"),
    coordinator("only", "issue 9"),
    agentInfo("f", "fixer", { parentId: "only", startTime: 4 }),
    agentInfo("j4", "judge", { parentId: "only", startTime: 5 }),
    agentInfo("stray", "developer", { parentId: "gone" }),
    agentInfo("off-board", "developer", { description: "coordinator PR 99" }),
    agentInfo("loop", "developer", { parentId: "loop" }),
    agentInfo("done", "developer", { status: "completed" }),
  ];
  const { mod } = await open(board, { agents: () => agents });
  assert.deepEqual(changeLines(mod), [
    "Change 1 | final review | 2 reviewers work",
    "Change 2 | final review | Work runs",
    "Change 3 | final review | Work runs",
    "Issue 8 | final review | Coordinator waits",
    "Change 4 | final review | Judge works",
  ]);
  assert.ok(mod.pane().includes("Other agents: 4"));
});

test("156 agents give one line for each change and no list", async () => {
  const agents = [coordinator("a", "PR 1"), coordinator("b", "PR 2")];
  for (let i = 0; i < 154; i += 1) agents.push(agentInfo(`d${i}`, "developer", { parentId: i % 2 ? "a" : "b" }));
  const { mod } = await open(boardOf([unit(1), unit(2)]), { agents: () => agents });
  assert.deepEqual(mod.pane("terminal"), [
    "2 of 2 changes are running", "Nothing waits for you",
    "Change 1 | final review | Developer works", "Change 2 | final review | Developer works",
  ]);
});

test("the activity age appears after the first observed change of tokenCount", async () => {
  let tokenCount = 100;
  let failing = false;
  const agents = () => {
    if (failing) throw new Error("no list");
    return [coordinator("c", "PR 1"), agentInfo("d", "developer", { parentId: "c", tokenCount })];
  };
  const { session, mod } = await open(boardOf([unit(1)]), { agents });
  const [poll] = session.timers.filter((timer) => timer.ms === 5000);
  const tick = async (ms) => {
    session.clock.now += ms;
    poll.fn();
    await flush();
    return changeLines(mod)[0];
  };
  assert.equal(await tick(5000), "Change 1 | final review | Developer works");
  tokenCount = 200;
  assert.equal(await tick(5000), "Change 1 | final review | Developer works, 0 s ago");
  assert.equal(await tick(6000), "Change 1 | final review | Developer works, 6 s ago");
  failing = true;
  assert.equal(await tick(5000), "Change 1 | final review | Work runs");
  failing = false;
  assert.equal(await tick(5000), "Change 1 | final review | Developer works, 16 s ago");
  assert.equal(await tick(34 * 60_000), "Change 1 | final review | Developer works, 34 min ago");
  await mod.run("off");
  assert.deepEqual(session.timers.map((timer) => timer.cancelled), [true, true]);
});

for (const [label, fill] of [["accepted", async () => ({ isFilled: true })], ["refused without a cause", async () => ({ isFilled: false })], ["rejected", async () => { throw new Error("no"); }]]) {
  test(`a press appends its sentence and sends nothing: ${label}`, async () => {
    const { session, mod } = await open(boardOf([decided(1, "a", "Q"), silent(null, 34, { issue: 8 })]), { fill });
    await mod.press("ask-decision");
    await mod.press("check-issue 8", "terminal");
    assert.deepEqual(names(session.calls, "prompt.fill").map(([, args]) => args), [
      { text: " Ask me the open decision of PR 1.", mode: "append" },
      { text: " Check why issue 8 is silent.", mode: "append" },
    ]);
    assert.equal(names(session.calls, "prompt.submit").length, 0);
    const typed = mod.pane("terminal").join("\n").match(/Type: [^|\n]+\./g);
    assert.deepEqual(typed, label === "accepted" ? null : ["Type: Ask me the open decision of PR 1.", "Type: Check why issue 8 is silent."]);
    session.timers[0].fn();
    await flush();
    assert.doesNotMatch(mod.pane().join("\n"), /Type:/);
  });
}

test("a toast appears once for each new decision id", async () => {
  const boards = [
    boardOf([decided(7, "a", "Q one", ago(1), { title: "T" })]),
    boardOf([decided(7, "a", "Q one", ago(3), { title: "T" })]),
    boardOf([decided(7, "b", "Q two", ago(1), { title: "T" })]),
    boardOf([unit(8, { state: "ready_to_merge" })], { operatorActions: [{ pr: 8, action: "approve merge" }] }),
  ];
  const session = stubSession(async () => ran(boards.shift()));
  const mod = await load(session);
  await mod.run();
  for (let i = 0; i < 3; i += 1) {
    session.timers[0].fn();
    await flush();
  }
  assert.equal(boards.length, 0);
  assert.deepEqual(toastsOf(session), ["T: Q one", "T: Q two"]);
  assert.deepEqual(newToasts(new Set(), boardOf([unit(8)])), []);
});

test("a failed toast and a missing clock drop no later toast and still draw the board", async () => {
  const session = stubSession(async () => ran(boardOf([decided(1, "a", "Q one"), decided(2, "b", "Q two")])));
  delete session.$.clock.now;
  const attempted = [];
  session.$.ui.toast = async (text) => {
    if (attempted.push(text) === 1) throw new Error("no toast");
  };
  const mod = await load(session);
  await mod.run();
  assert.deepEqual(attempted, ["Change 1: Q one", "Change 2: Q two"]);
  assert.equal(mod.pane()[0], "2 decisions wait for you");
});

test("external text stays one line without control or format characters, and agent text is not shown", async () => {
  const bad = "a\u001b[2J\nb\u202ec\u200bd\u2028e";
  const safe = "a [2J b c d e";
  const board = boardOf([decided(1, "a", bad, ago(1), { title: bad }), unit(2, { where: "elsewhere", author: bad }), unit(3)], { release: { ...RELEASE, title: bad, dueOn: null } });
  const secret = "sk-secret-123";
  // The agent sits on a change without a decision, so its activity text is drawn.
  const { session, mod } = await open(board, { agents: () => [coordinator("c", "PR 3"), agentInfo("d", "developer", { parentId: "c", label: secret, description: secret, type: secret })] });
  const drawn = mod.pane("desktop");
  assert.ok(drawn.includes(`${safe}: ${safe} | 1 min`));
  assert.ok(drawn.includes(`${safe}: 1 PRs elsewhere`));
  assert.ok(drawn.includes(`${safe}: 4 issues open`));
  assert.ok(drawn.includes(`Waits for you: ${safe}`));
  assert.deepEqual(toastsOf(session), [`${safe}: ${safe}`]);
  for (const surface of ["desktop", "terminal"]) {
    assert.ok(mod.pane(surface).join("\n").includes("Agent works"));
    assert.doesNotMatch(JSON.stringify(mod.tree(surface)), new RegExp(`${secret}|/plug|/work`));
  }
});

test("a missing or failing agent list draws the board without activity and starts no agent timer", async () => {
  const board = boardOf([unit(1)]);
  for (const options of [undefined, { agents: () => { throw new Error("no list"); } }]) {
    const { session, mod } = await open(board, options);
    assert.deepEqual(mod.pane("terminal"), ["1 of 1 changes are running", "Nothing waits for you", "Change 1 | final review | Work runs"]);
    assert.equal(session.timers.length, 1);
  }
});

test("a failed first agent read is retried by the 120 s timer", async () => {
  let reads = 0;
  const { session, mod } = await open(boardOf([unit(1)]), {
    agents: () => {
      if ((reads += 1) === 1) throw new Error("no list yet");
      return [coordinator("c", "PR 1")];
    },
  });
  assert.deepEqual(changeLines(mod), ["Change 1 | final review | Work runs"]);
  for (let i = 0; i < 2; i += 1) {
    session.timers[0].fn();
    await flush();
  }
  assert.deepEqual(changeLines(mod), ["Change 1 | final review | Coordinator waits"]);
  assert.deepEqual(session.timers.map((timer) => timer.ms), [120000, 5000]);
});

test("two pending first agent reads start one agent timer", async () => {
  const settle = [];
  const { session } = await open(boardOf([]), { agents: () => new Promise((resolve) => settle.push(resolve)) });
  session.timers[0].fn();
  await flush();
  assert.equal(settle.length, 2);
  for (const resolve of settle) resolve([]);
  await flush();
  assert.deepEqual(session.timers.map((timer) => timer.ms), [120000, 5000]);
});

test("/loop-board off during the first agent read starts no agent timer", async () => {
  let settle;
  const { session, mod } = await open(boardOf([]), { agents: () => new Promise((resolve) => (settle = resolve)) });
  await mod.run("off");
  settle([]);
  await flush();
  assert.deepEqual(names(session.calls, "clock.every"), [["clock.every", 120000]]);
});

test("the silent headline counts up to generatedAt, as the row text does", async () => {
  const session = stubSession(async () => ran(boardOf([silent(1, 34)])));
  session.clock.now += 5 * 60_000;
  const mod = await load(session);
  await mod.run();
  assert.equal(mod.pane()[0], "Change 1 is silent for 34 min");
});

test("a failed refresh removes the sentence to type", async () => {
  const { session, mod } = await open(boardOf([decided(1, "a", "Q")]), { fill: async () => ({ isFilled: false }) });
  await mod.press("ask-decision");
  await failNextRead(session);
  assert.doesNotMatch(mod.pane().join("\n"), /Type:/);
});

test("a PR elsewhere without an author counts for an unknown author", async () => {
  const { mod } = await open(boardOf([unit(1, { where: "elsewhere", author: null })]));
  assert.ok(mod.pane().includes("unknown author: 1 PRs elsewhere"));
});

test("a board of an older command shows one line", async () => {
  const { mod } = await open({ ok: true, units: [{ pr: 1 }], operatorActions: [] });
  const line = ["The loop board command is older than this plugin. Update dev-loops."];
  assert.deepEqual(mod.pane(), line);
  assert.deepEqual(mod.plain(), line);
});

test("a board without generatedAt counts as an older command", async () => {
  const { mod } = await open(boardOf([silent(1, 34)], { generatedAt: undefined }));
  const line = ["The loop board command is older than this plugin. Update dev-loops."];
  assert.deepEqual(mod.pane(), line);
  assert.deepEqual(mod.plain(), line);
});

test("the catch handler of the pane draws plain text", async () => {
  const { mod } = await open(FIXTURE);
  assert.deepEqual(mod.plain(), [
    "1 decision waits for you",
    "Start check: Approve the merge",
    "Start check: Waits for you: Approve the merge",
    "Finding fields: Silent for 34 min",
    "Move commands: Work runs",
    "Sync main: Waits for CI",
  ]);
});

test("a failed read shows the failure, the remedy and the last board with its age", async () => {
  let result = ran(boardOf([unit(1)]));
  const session = stubSession(async () => result);
  const mod = await load(session);
  await mod.run();
  session.clock.now += 5 * 60_000;
  result = { exitCode: 1, stdout: "", stderr: `warning: slow\n${formatCliError(new Error("no origin remote"))}\n` };
  session.timers[0].fn();
  await flush();
  assert.deepEqual(mod.pane("terminal").slice(0, 5), [
    "loop board failed: exit 1: no origin remote", REMEDY, "Last read 5 min ago", "1 of 1 changes are running", "Nothing waits for you",
  ]);
});

for (const [label, result, failure] of [
  ["a rejected call", () => Promise.reject(new Error("timed out after 90000 ms")), "timed out after 90000 ms"],
  ["a non-zero exit", async () => ({ exitCode: 2, stdout: "", stderr: "bad flag\nusage" }), "exit 2: bad flag"],
  ["ok: false", async () => ran({ ok: false, error: "no origin" }), "no origin"],
  ["bad JSON", async () => ({ exitCode: 0, stdout: "not json", stderr: "" }), "unreadable output"],
  ["no units", async () => ran({ ok: true }), "unreadable output"],
  ["a null unit", async () => ran(boardOf([null])), "unreadable output"],
]) {
  test(`${label} shows the failure and the remedy in the pane`, async () => {
    const mod = await load(stubSession(result));
    await mod.run();
    assert.deepEqual(mod.pane(), [`loop board failed: ${failure}`, REMEDY]);
  });
}

test("register stays inert until /loop-board, refreshes every 120 s and /loop-board off cancels the timer", async () => {
  const session = stubSession(async () => ran(boardOf([unit(7)])));
  const mod = await load(session);
  assert.equal(names(session.calls, "process.run").length, 0);
  assert.equal(names(session.calls, "clock.every").length, 0);
  assert.deepEqual(mod.hooks["command.run"].matcher, { command: "loop-board" });
  assert.deepEqual(mod.hooks["ui.render"].matcher, { component: "Pane", requestId: "loop-board" });

  await mod.run();
  assert.equal(names(session.calls, "process.run").length, 1);
  assert.deepEqual(names(session.calls, "clock.every"), [["clock.every", 120000]]);
  assert.equal(mod.pane()[0], "1 of 1 changes are running");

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
  assert.deepEqual(mod.pane(), ["Run /loop-board to load the loop board."]);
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
  assert.deepEqual(mod.pane(), ["Loading the loop board..."]);
});

test("a refresh that returns after /loop-board off writes no pane and no toast", async () => {
  const { settle, result } = deferredRuns();
  const session = stubSession(result);
  const mod = await load(session);
  await mod.run();
  await mod.run("off");
  settle[0](ran(boardOf([decided(7, "a", "Q")])));
  await flush();
  assert.deepEqual(mod.pane(), STOPPED);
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
  settle[0](ran(boardOf([decided(7, "a", "Q")])));
  await flush();
  assert.equal(mod.pane()[0], "No change is in work");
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
  assert.deepEqual(mod.pane(), STOPPED);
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
  assert.deepEqual(mod.pane(), ["loop board failed: no session root", REMEDY.replace(ROOT, "<repo root>")]);
  assert.equal(names(session.calls, "process.run").length, 0);
});

test("the failure remedy single-quotes a root with a $ and a single quote", async () => {
  const session = stubSession(() => Promise.reject(new Error("boom")));
  session.$.session.root = async () => "/work/$team/it's";
  const mod = await load(session);
  await mod.run();
  assert.equal(mod.pane()[1], REMEDY.replace(`'${ROOT}'`, () => `'/work/$team/it'\\''s'`));
});

test("the mod calls only its one process call and command, UI, agent, prompt and clock calls", async () => {
  const { session, mod } = await open(boardOf([decided(7, "a", "Q")]), { agents: () => [] });
  await mod.press("ask-decision");
  await mod.run("off");
  assert.deepEqual(names(session.calls, "process.run"), [[
    "process.run",
    ["node", "/plug/bin/dev-loops-run", "--repo-root", ROOT, "cli/index.mjs", "loop", "board", "--json"],
    { timeoutMs: 90000 },
  ]]);
  assert.deepEqual([...new Set(session.calls.map(([name]) => name))].sort(), [
    "agent.list", "clock.every", "clock.now", "command.register", "process.run", "prompt.fill", "session.root", "timer.cancel",
    "ui.invalidate", "ui.open", "ui.resolve", "ui.toast",
  ]);
});

test("after a reload each open decision toasts once more", async () => {
  const board = boardOf([decided(7, "a", "Q")]);
  const { session: before } = await open(board);
  before.timers[0].fn();
  await flush();
  assert.equal(toastsOf(before).length, 1);
  assert.deepEqual(toastsOf((await open(board)).session), ["Change 7: Q"]);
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

// The engine loads a mod only when each use of `$` is spelled `$.noun.event(...)`.
test("the mod spells every use of $ as a literal call", () => {
  const text = fs.readFileSync(path.join(hooksDir, "loop-board.mjs"), "utf8");
  const source = ts.createSourceFile("loop-board.mjs", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const plain = (node) => ts.isPropertyAccessExpression(node) && !node.questionDotToken;
  const bad = [];
  let uses = 0;
  const visit = (node) => {
    const { parent } = node;
    if (ts.isIdentifier(node) && node.text === "$" && !ts.isParameter(parent) && !(ts.isCallExpression(parent) && parent.arguments.includes(node))) {
      uses += 1;
      const member = parent.parent;
      const call = member?.parent;
      const ok = plain(parent) && plain(member)
        && (member.getText() === "$.plugin.root" || (ts.isCallExpression(call) && call.expression === member && !call.questionDotToken));
      if (!ok) bad.push((member ?? parent).getText());
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  assert.ok(uses, "expected at least one use of $");
  assert.deepEqual(bad, []);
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
