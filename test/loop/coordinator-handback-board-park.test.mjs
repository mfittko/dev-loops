// The accepted hand-back that waits on the operator parks its card in the configured On hold column.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runCli } from "../../scripts/loop/validate-coordinator-handback.mts";
import { assert, test } from "../imported-assets-helpers.mjs";
import { boardRunChild } from "../projects/_fixtures.mjs";
import { exitCodeOf, useGhBridge } from "../_helpers.mjs";

const sink = () => ({ text: "", write(chunk) { this.text += String(chunk); return true; } });
const PACKET = { pr: 7, head: "0123456789abcdef0123456789abcdef01234567", nextAction: "await_final_human_approval", workerRunning: false };
const BOARD = "version: 1\ntracker:\n  board:\n    number: 7\n";
const CONFIG = `${BOARD}queue:\n  statusColumns:\n    on_hold: Waiting\n`;

/** Runs the CLI over a temp repo root. `prView` answers `gh pr view`; `override` replaces the whole gh stub. */
async function handback({ packet = PACKET, target = { repo: "o/n", issue: 41 }, column = "In Progress", config = CONFIG, columns = ["Waiting"], inProgress, prView = null, override = null, failOn = null, budgetMs, stub = true, argv = [], packetName = "packet.json" } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "handback-park-"));
  try {
    await writeFile(path.join(dir, ".devloops"), config);
    const file = path.join(dir, packetName);
    await writeFile(file, JSON.stringify(packet));
    const board = new Map([[target.issue ?? 41, column], [target.pr ?? 7, column]]);
    const calls = [];
    const inner = boardRunChild({ board, repo: "o/n", columns, failOn, inProgress });
    const budgets = [];
    const runChild = async (command, args, env, stdinText, opts) => {
      calls.push(args);
      budgets.push(opts?.remainingMs?.());
      if (override) return override(args);
      if (args[0] === "pr" && args[1] === "view") return prView;
      return inner(command, args, env);
    };
    useGhBridge(runChild);
    const stdout = sink();
    const stderr = sink();
    const code = await exitCodeOf(runCli)(["--packet", file, "--execution", "c1-aaaaaaaa", ...argv], { stdout, stderr, cwd: dir, boardBudgetMs: budgetMs, ...(stub ? { runChild } : {}), verifyReceipts: async () => ({ ok: true, target }) });
    const moves = calls.filter((args) => args.some((arg) => arg.includes("updateProjectV2ItemFieldValue"))).length;
    return { code, stdout: stdout.text, lines: stderr.text.split("\n").filter(Boolean), board, calls, budgets, moves, file };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const OPEN = [{ question: "Accept the ADR?", scope: "adr_acceptance" }];
for (const [name, packet] of [
  ["await_final_human_approval", PACKET],
  ["report_blocked", { ...PACKET, nextAction: "report_blocked" }],
  ["report_blocked with an agent remedy", { ...PACKET, nextAction: "report_blocked", blocker: "stale claim", recovery: "re-run loop startup" }],
  ["a non-empty openQuestions", { ...PACKET, nextAction: "report_done", openQuestions: OPEN }],
  ["a decision stop", { status: "needs_decision", nextAction: "owner_decision_round_2_act_items", workerRunning: false, openQuestions: OPEN }],
]) {
  test(`${name} moves the target issue to the On hold column and names the next action and packet on stderr`, async () => {
    const r = await handback({ packet });
    assert.equal(r.code, 0);
    assert.deepEqual(JSON.parse(r.stdout), { ok: true });
    assert.equal(r.board.get(41), "Waiting");
    assert.deepEqual(r.lines, [`handback: accepted nextAction=${packet.nextAction} packet=${r.file}`]);
  });
}

for (const [name, packet] of [
  ["with pr and head", { pr: PACKET.pr, head: PACKET.head }],
  ["before a pull request exists", {}],
]) {
  test(`a supervised question stop ${name} is accepted at 0 boundaries and writes nothing to the board (#4883)`, async () => {
    const r = await handback({ packet: { ...packet, status: "orchestrator_decision", nextAction: "await_orchestrator_decision", workerRunning: false, routineBoundaries: 0 } });
    assert.equal(r.code, 0);
    assert.deepEqual(JSON.parse(r.stdout), { ok: true });
    assert.equal(r.calls.length, 0);
    assert.equal(r.board.get(41), "In Progress");
  });
}

test("a card in Next Up stays there", async () => {
  const r = await handback({ column: "Next Up" });
  assert.equal(r.board.get(41), "Next Up");
  assert.equal(r.moves, 0);
  assert.equal(r.lines.length, 1);
});

test("a card in an old-named In Progress column is parked", async () => {
  const r = await handback({ column: "Doing", inProgress: "Doing" });
  assert.equal(r.board.get(41), "Waiting");
  assert.equal(r.lines.length, 1);
});

const prView = (closing, body = "") => ({ code: 0, stdout: JSON.stringify({ closingIssuesReferences: closing, body }), stderr: "" });

test("a PR-only target parks the PR's closing issue", async () => {
  const r = await handback({ target: { repo: "o/n", pr: 7 }, prView: prView([{ number: 41 }]) });
  assert.equal(r.board.get(41), "Waiting");
  assert.equal(r.board.get(7), "In Progress");
});

test("a PR-only target with no closing issue in the repository parks the PR", async () => {
  const r = await handback({ target: { repo: "o/n", pr: 7 }, prView: prView([{ number: 41, repository: { owner: { login: "other" }, name: "repo" } }]) });
  assert.equal(r.board.get(7), "Waiting");
  assert.equal(r.board.get(41), "In Progress");
});

test("a failed gh pr view writes one failure line and moves nothing", async () => {
  const r = await handback({ target: { repo: "o/n", pr: 7 }, prView: { code: 1, stdout: "", stderr: "gh: no such PR" } });
  assert.equal(r.code, 0);
  assert.equal(r.moves, 0);
  assert.equal(r.lines[1], 'handback: board move of item 7 to "Waiting" failed: gh: no such PR');
});

for (const [name, opts, accepted] of [
  ["another nextAction with an empty openQuestions", { packet: { ...PACKET, nextAction: "report_done", openQuestions: [] } }, true],
  ["a refused packet", { packet: { ...PACKET, workerRunning: true } }, false],
  ["a target with no issue or PR number", { target: { repo: "o/n" } }, true],
  ["a config without queue.statusColumns.on_hold", { config: BOARD }, true],
  ["a repository without a board", { config: "version: 1\nqueue:\n  statusColumns:\n    on_hold: Waiting\n" }, true],
]) {
  test(`${name} makes no board call`, async () => {
    const r = await handback(opts);
    assert.equal(r.code, accepted ? 0 : 1);
    assert.equal(r.calls.length, 0);
    assert.equal(r.lines.length, accepted ? 1 : 0);
  });
}

for (const [name, opts, reason] of [
  ["a failing move", { failOn: "updateProjectV2ItemFieldValue" }, /simulated board failure/],
  ["a missing column", { columns: [] }, /Waiting/],
  ["a missing column whose name the defaults read as Backlog", { columns: [], config: `${BOARD}queue:\n  statusColumns:\n    on_hold: Pending\n` }, /Pending/],
  ["a hanging gh call", { override: () => new Promise(() => {}), budgetMs: 50 }, /no answer within 50 ms/],
]) {
  test(`${name} leaves stdout and the exit code unchanged and writes one failure line`, async () => {
    const r = await handback(opts);
    assert.equal(r.code, 0);
    assert.deepEqual(JSON.parse(r.stdout), { ok: true });
    assert.equal(r.lines.length, 2);
    assert.match(r.lines[1], /^handback: board move of item 41 to "(Waiting|Pending)" failed: /);
    assert.match(r.lines[1], reason);
    assert.equal(r.board.get(41), "In Progress");
    if (name.startsWith("a missing column")) assert.equal(r.moves, 0);
  });
}

test("the board requests get only the time that a slow gh pr view leaves of the one deadline", async () => {
  const later = (ms, value) => new Promise((resolve) => setTimeout(() => resolve(value), ms));
  const board = boardRunChild({ board: new Map([[41, "In Progress"]]), repo: "o/n", columns: ["Waiting"] });
  // 700 of 1000 ms go to `gh pr view`; each board answer takes 150 ms, so the move needs more than the rest.
  const override = (args) => (args[0] === "pr" ? later(700, prView([{ number: 41 }])) : later(150).then(() => board("gh", args)));
  const r = await handback({ budgetMs: 1000, target: { repo: "o/n", pr: 7 }, override });
  assert.match(r.lines[1], /failed: /);
  await later(1000);
  assert.equal(r.calls.some((args) => args.some((arg) => arg.includes("updateProjectV2ItemFieldValue"))), false);
});

test("in test mode the board move refuses without an injected gh stub", async () => {
  const saved = process.env.DEV_LOOPS_GH_STUB;
  delete process.env.DEV_LOOPS_GH_STUB;
  try {
    const r = await handback({ stub: false });
    assert.equal(r.code, 0);
    assert.match(r.lines[1], /was called in test mode without an injected stub/);
  } finally {
    if (saved !== undefined) process.env.DEV_LOOPS_GH_STUB = saved;
  }
});

for (const argv of [["--jq", "map(.)"], ["--fields", "ok", "--jq", ".ok"]]) {
  test(`a refused output filter (${argv.join(" ")}) exits 2 and makes no board call`, async () => {
    const r = await handback({ argv });
    assert.equal(r.code, 2);
    assert.equal(r.stdout, "");
    assert.equal(r.calls.length, 0);
  });
}

test("a gh call of the move gets the time left of the one budget, so a throttle slot wait is bounded", async () => {
  // The board requests run without a child; their signal bounds them (the hanging case).
  const r = await handback({ budgetMs: 5000, target: { repo: "o/n", pr: 7 }, prView: prView([{ number: 41 }]) });
  assert.ok(r.budgets[0] > 0 && r.budgets[0] <= 5000, String(r.budgets[0]));
});

for (const [name, config] of [["a malformed", "version: 1\nqueue: [\n"], ["a non-object", "- 1\n"], ["a schema-invalid", `${CONFIG}    done: 5\n`]]) {
  test(`${name} .devloops writes one failure line and makes no board call`, async () => {
    const r = await handback({ config });
    assert.equal(r.code, 0);
    assert.equal(r.calls.length, 0);
    assert.equal(r.lines.length, 2);
    assert.match(r.lines[1], /^handback: board move of item 41 to "On hold" failed: config_load_failed: /);
  });
}

test("a packet path with a newline stays on the one accepted line", async () => {
  const r = await handback({ packetName: "pack\r\net.json" });
  assert.deepEqual(r.lines, [`handback: accepted nextAction=await_final_human_approval packet=${r.file.replace("\r\n", " ")}`]);
});

test("the usage text names the board move, both stderr lines and the unchanged exit codes", async () => {
  const stdout = sink();
  await runCli(["--help"], { stdout, stderr: sink() });
  for (const text of ["queue.statusColumns.on_hold", "await_final_human_approval", "report_blocked", "openQuestions", "handback: accepted nextAction=", "handback: board move of item", "never changes stdout or the exit code"]) assert.ok(stdout.text.includes(text), text);
});
