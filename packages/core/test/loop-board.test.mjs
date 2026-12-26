import assert from "node:assert/strict";
import { test } from "bun:test";

import { buildLoopBoard } from "../src/loop/loop-board.mjs";

const NOW = Date.parse("2026-12-23T12:00:00.000Z");
const hoursAgo = (h) => new Date(NOW - h * 3600_000).toISOString();
const active = (runId = "run-a") => ({ activeRun: { runId, claimedAt: hoursAgo(2) }, history: [{ type: "claim", at: hoursAgo(2) }] });
const released = (h) => ({ activeRun: null, history: [{ type: "claim", at: hoursAgo(h + 1) }, { type: "release", at: hoursAgo(h) }] });
const gate = (nextAction, extra = {}) => ({ lifecycleState: "state", nextAction, currentHeadSha: "abc", mergeStateStatus: "CLEAN", reason: "why", ...extra });

const board = (units, { gates = {}, lanes = {}, rounds = async () => 1 } = {}) => buildLoopBoard({
  now: NOW,
  readOpenPrs: async () => units.map((unit) => unit.pr),
  readCoordinationStates: async () => units,
  readGateCoordination: async (pr) => {
    const value = gates[pr] ?? gate("wait_for_ci");
    if (value instanceof Error) throw value;
    return value;
  },
  readLaneInfo: async (pr) => lanes[pr] ?? null,
  countRounds: rounds,
});

test("lists active and recently released units with rounds and idle time, omits old and report_done units", async () => {
  const result = await board(
    [
      { pr: 9, state: released(23) },
      { pr: 1, state: active() },
      { pr: 2, state: released(25) },
      { pr: 3, state: released(1) },
    ],
    {
      gates: { 3: gate("report_done") },
      lanes: { 1: { lastActivityAt: hoursAgo(1), ageMinutes: 60, stale: false } },
      rounds: async (_pr, name) => (name === "draft_gate" ? 2 : 0),
    },
  );
  const fields = { lifecycleState: "state", nextAction: "wait_for_ci", rounds: { draft_gate: 2, pre_approval_gate: 0 }, headSha: "abc", mergeStateStatus: "CLEAN" };
  assert.deepEqual(result, {
    ok: true,
    generatedAt: "2026-12-23T12:00:00.000Z",
    units: [
      { pr: 1, claim: { runId: "run-a", active: true, claimedAt: hoursAgo(2) }, idleSeconds: 3600, ...fields },
      { pr: 9, claim: { runId: null, active: false, claimedAt: null }, idleSeconds: null, ...fields },
    ],
    operatorActions: [],
  });
});

test("derives one operator action per operator wait and none for agent-clearable or CI waits", async () => {
  const stale = { lastActivityAt: hoursAgo(3), ageMinutes: 180, stale: true };
  const result = await board(
    [1, 2, 3, 4, 5, 6, 7, 8].map((pr) => ({ pr, state: pr === 8 ? released(1) : active() })),
    {
      gates: {
        1: gate("await_final_human_approval"),
        2: gate("report_blocked", { blockedOn: "operator_decision" }),
        3: gate("resolve_adr_tripwire"),
        4: gate("resolve_size_budget"),
        6: gate("wait_for_ci"),
        7: gate("report_blocked", { agentRemedy: { command: "x" } }),
      },
      lanes: { 5: stale, 8: stale },
    },
  );
  const fromGate = (pr, action, detail = "why") => ({ pr, action, detail, source: "gate-coordination" });
  assert.deepEqual(result.operatorActions, [
    fromGate(1, "approve merge"),
    fromGate(2, "unblock", "operator_decision: why"),
    fromGate(3, "ADR tripwire decision"),
    fromGate(4, "size budget decision"),
    { pr: 5, action: "check or take over stale run", detail: "no activity for 180 min", source: "runner-coordination" },
  ]);
});

test("degrades one unit on a failed gate read, a failed round count or an unreadable coordination file", async () => {
  const result = await board(
    [{ pr: 1, state: active() }, { pr: 2, state: active() }, { pr: 3, error: "bad json" }],
    {
      gates: { 1: new Error("toolchain_head_mismatch: refused") },
      rounds: async () => { throw new Error("no ledger"); },
    },
  );
  const nulls = { lifecycleState: null, nextAction: null, rounds: null, headSha: null, mergeStateStatus: null };
  assert.deepEqual(result.units[0], { pr: 1, claim: { runId: "run-a", active: true, claimedAt: hoursAgo(2) }, idleSeconds: null, ...nulls, error: "toolchain_head_mismatch: refused" });
  assert.deepEqual(result.units[1].rounds, { draft_gate: null, pre_approval_gate: null });
  assert.equal(result.units[1].error, undefined);
  assert.deepEqual(result.units[2], { pr: 3, claim: { runId: null, active: false, claimedAt: null }, idleSeconds: null, ...nulls, error: "bad json" });
});

test("reads at most eight units at a time and keeps units and actions in PR order", async () => {
  const prs = Array.from({ length: 20 }, (_, i) => i + 1);
  let inFlight = 0;
  let peak = 0;
  const result = await buildLoopBoard({
    now: NOW,
    readOpenPrs: async () => prs,
    readCoordinationStates: async () => prs.map((pr) => ({ pr, state: active() })).reverse(),
    readGateCoordination: async (pr) => {
      peak = Math.max(peak, ++inFlight);
      // Later PRs of a chunk settle first.
      for (let tick = pr % 8; tick < 8; tick += 1) await null;
      inFlight -= 1;
      return gate("await_final_human_approval");
    },
    readLaneInfo: async () => null,
    countRounds: async () => 1,
  });
  assert.equal(peak, 8);
  assert.deepEqual(result.units.map((u) => u.pr), prs);
  assert.deepEqual(result.operatorActions.map((a) => a.pr), prs);
});

test("a unit whose PR is not open gets no read and no row, also with an active claim or an unreadable state file", async () => {
  const reads = [];
  const read = (name, value) => async (pr) => { reads.push([name, pr]); return value; };
  const result = await buildLoopBoard({
    now: NOW,
    readOpenPrs: async () => [2],
    readCoordinationStates: async () => [{ pr: 1, state: active() }, { pr: 2, state: active() }, { pr: 3, error: "bad json" }],
    readGateCoordination: read("gate", gate("wait_for_ci", { currentHeadSha: null })),
    readLaneInfo: read("lane", null),
    countRounds: async () => 1,
  });
  assert.deepEqual(reads, [["gate", 2], ["lane", 2]]);
  assert.deepEqual(result.units.map((u) => u.pr), [2]);
});

test("a failed open PR list rejects the board before any unit read", async () => {
  await assert.rejects(buildLoopBoard({
    now: NOW,
    readOpenPrs: async () => { throw new Error("list boom"); },
    readCoordinationStates: async () => assert.fail("no list, no read"),
  }), /list boom/);
});

test("idle seconds are never negative", async () => {
  const result = await board([{ pr: 1, state: active() }], { lanes: { 1: { lastActivityAt: hoursAgo(-1), stale: false } } });
  assert.equal(result.units[0].idleSeconds, 0);
});

test("a unit without a head has null rounds and a failed lane read is reported on the unit", async () => {
  const result = await buildLoopBoard({
    now: NOW,
    readOpenPrs: async () => [1],
    readCoordinationStates: async () => [{ pr: 1, state: active() }],
    readGateCoordination: async () => gate("wait_for_ci", { currentHeadSha: null }),
    readLaneInfo: async () => { throw new Error("lane boom"); },
    countRounds: async () => assert.fail("no head, no count"),
  });
  assert.deepEqual(result.units[0].rounds, { draft_gate: null, pre_approval_gate: null });
  assert.equal(result.units[0].idleSeconds, null);
  assert.equal(result.units[0].error, "lane boom");
  assert.equal(result.units[0].nextAction, "wait_for_ci");
});
