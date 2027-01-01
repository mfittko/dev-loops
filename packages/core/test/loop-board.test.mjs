import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";

import { ACTION_TEXT, buildLoopBoard, emittedAt, writeRecord } from "../src/loop/loop-board.mjs";
import { PR_CHECKPOINT_ACTION } from "../src/loop/pr-gate-coordination.mjs";

const NOW = Date.parse("2026-12-23T12:00:00.000Z");
const MIN = 60_000;
const ago = (minutes) => new Date(NOW - minutes * MIN).toISOString();
const id = (minutes) => `c${NOW - minutes * MIN}-aaaaaaaa`;
const order = (minutes) => ({ executionIdentity: id(minutes), fileAt: NOW - minutes * MIN });
const oldOrder = (minutes) => ({ executionIdentity: null, fileAt: NOW - minutes * MIN });
const handback = (minutes, extra = {}) => ({ executionIdentity: id(minutes), at: ago(minutes), pr: null, status: "report_blocked", nextAction: "report_blocked", openQuestions: [], ...extra });
const ask = (...questions) => questions.map((question) => ({ question, scope: "denial" }));
const claim = (minutes = 5) => ({ activeRun: { runId: "run-a", claimedAt: ago(minutes), updatedAt: ago(minutes) }, history: [] });
const ref = (number, repo = "o/r") => ({ number, repository: { name: repo.split("/")[1], owner: { login: repo.split("/")[0] } } });
const openPr = (number, extra = {}) => ({
  number, title: `feat(loop): change ${number} (#1)`, body: "", url: `https://x/pull/${number}`, author: { login: "me" }, isDraft: false,
  headRefOid: `head${number}`, baseRefName: "main", mergeStateStatus: "CLEAN", statusCheckRollup: [], closingIssuesReferences: [], ...extra,
});
const gate = (pr, nextAction, minutes = 1, extra = {}) => ({ headSha: `head${pr}`, readAt: ago(minutes), lifecycleState: "life", nextAction, reason: "why", blockedOn: null, mergeStateStatus: "CLEAN", ...extra });
const ghIssue = (number, extra = {}) => ({ __typename: "Issue", number, state: "OPEN", title: `Issue ${number}`, url: `https://x/issues/${number}`, author: { login: "me" }, ...extra });
const merged = (number, extra = {}) => ({ number, title: "t", body: "", mergedAt: ago(1), closingIssuesReferences: { nodes: [] }, ...extra });

const board = ({ prs = [], claims = {}, workOrders = {}, handbacks = {}, gates = {}, issues = {}, milestones = [], mergedPrs = [], lanes = {}, github, humanMergeOnly = true, ...overrides } = {}) => buildLoopBoard({
  now: NOW,
  repo: "o/r",
  humanMergeOnly,
  readOpenPrs: async () => prs,
  readCoordinationStates: async () => Object.entries(claims).map(([pr, state]) => ({ pr: Number(pr), state })),
  readWorkRecords: async () => ({ workOrders, handbacks }),
  readGateState: async (pr) => gates[pr] ?? null,
  readGithub: github ?? (async (numbers) => ({
    milestones: { nodes: milestones },
    pullRequests: { nodes: mergedPrs },
    ...Object.fromEntries(numbers.map((n) => [`i${n}`, issues[n] ?? ghIssue(n)])),
  })),
  readLaneInfo: async (pr) => lanes[pr] ?? null,
  countRounds: async () => 1,
  ...overrides,
});
const unitOf = async (input, number = 1) => (await board(input)).units.find((u) => (u.pr ?? u.issue) === number);

const NO_CLAIM = { runId: null, active: false, claimedAt: null };
const local = { idleSeconds: null, lifecycleState: null, nextAction: null, rounds: null, stateReadAt: null, stateOfOldHead: null, decision: null };
const prUnit = (number, extra) => ({
  pr: number, issue: null, title: `change ${number}`, url: `https://x/pull/${number}`, author: "me", where: "here", step: "final_review",
  claim: NO_CLAIM, headSha: `head${number}`, mergeStateStatus: "CLEAN", ...local, rounds: { draft_gate: 1, pre_approval_gate: 1 }, ...extra,
});
const issueUnit = (number, extra) => ({
  pr: null, issue: number, title: `Issue ${number}`, url: `https://x/issues/${number}`, author: "me", where: "here", step: "build",
  claim: NO_CLAIM, headSha: null, mergeStateStatus: null, ...local, ...extra,
});
const HANDS = { state: "hands_over", stateText: "Changes hands: a new coordinator starts" };
const UNKNOWN = { state: "unknown", stateText: "No review state yet" };
const away = { where: "elsewhere", rounds: null, lastEventAt: null, ...UNKNOWN };

test("lists every change here and elsewhere in order with all fields", async () => {
  const result = await board({
    prs: [
      openPr(1),
      openPr(2, { isDraft: true }),
      openPr(4, { author: { login: "bot" } }),
      openPr(5),
      openPr(8, { closingIssuesReferences: [ref(20), ref(21)] }),
      openPr(9, { closingIssuesReferences: [ref(30, "other/repo")] }),
    ],
    claims: { 1: claim(5) },
    workOrders: { 2: order(5), 3: order(5), 6: order(5), 7: order(5), 8: order(5), 9: order(5), 20: order(5), 30: order(60 * 25) },
    issues: { 6: ghIssue(6, { state: "CLOSED" }) },
    mergedPrs: [merged(70, { body: "Refs #7 [slice: a]" })],
  });
  const at = { lastEventAt: ago(5) };
  assert.deepEqual(result.units, [
    prUnit(1, { claim: { runId: "run-a", active: true, claimedAt: ago(5) }, ...at, state: "running", stateText: "Work runs" }),
    prUnit(2, { step: "draft_review", ...at, ...HANDS }),
    issueUnit(3, { ...at, ...HANDS }),
    prUnit(4, { author: "bot", ...away }),
    prUnit(5, away),
    prUnit(8, { ...at, ...HANDS }),
    prUnit(9, { ...at, ...HANDS }),
  ]);
  assert.deepEqual([result.ok, result.generatedAt, result.silentAfterMinutes, result.release, result.operatorActions], [true, ago(0), 20, null, []]);
});

test("a PR takes its issue from one closing reference or a lone Refs line, and covers that issue", async () => {
  const result = await board({
    prs: [openPr(1, { closingIssuesReferences: [ref(20)] }), openPr(2, { body: "Refs #21 [slice: a]" })],
    workOrders: { 20: order(5), 21: order(5) },
  });
  assert.deepEqual(result.units.map((u) => [u.pr, u.issue, u.where]), [[1, 20, "here"], [2, 21, "here"]]);
});

const decisionCases = {
  "an open question": [
    { prs: [openPr(1)], workOrders: { 1: order(9) }, handbacks: { 1: handback(9, { openQuestions: ask("Which one?", "And?", "More?") }) } },
    { state: "decision", stateText: "Your decision is needed", decision: { id: `pr-1:question:${id(9)}`, text: "Which one? and 2 more", since: ago(9) } },
  ],
  "a question of an issue without a PR": [
    { workOrders: { 1: order(9) }, handbacks: { 1: handback(9, { openQuestions: ask("Which one?") }) } },
    { state: "decision", step: "build", decision: { id: `issue-1:question:${id(9)}`, text: "Which one?", since: ago(9) } },
  ],
  "an open question from 3 days ago": [
    { prs: [openPr(1)], workOrders: { 1: order(3 * 1440) }, handbacks: { 1: handback(3 * 1440, { openQuestions: ask("Old?") }) } },
    { state: "decision", where: "here", decision: { id: `pr-1:question:${id(3 * 1440)}`, text: "Old?", since: ago(3 * 1440) } },
  ],
  "a question before a newer work order": [
    { prs: [openPr(1)], workOrders: { 1: order(5) }, handbacks: { 1: handback(9, { openQuestions: ask("Which?") }) } },
    { state: "hands_over", decision: null },
  ],
  "a hand-back that names another PR": [
    { prs: [openPr(1)], workOrders: { 1: order(9) }, handbacks: { 1: handback(9, { pr: 99, openQuestions: ask("Which?") }) } },
    { state: "hands_over", decision: null },
  ],
  blockedOn: [
    { prs: [openPr(1)], claims: { 1: claim() }, gates: { 1: gate(1, "report_blocked", 2, { blockedOn: "operator_decision" }) } },
    { state: "decision", decision: { id: "pr-1:blocked:head1", text: "why", since: ago(2) } },
  ],
  "the ADR decision": [
    { prs: [openPr(1)], claims: { 1: claim() }, gates: { 1: gate(1, "resolve_adr_tripwire", 2) } },
    { state: "decision", decision: { id: "pr-1:blocked:head1", text: "why", since: ago(2) } },
  ],
  "the size decision": [
    { prs: [openPr(1)], claims: { 1: claim() }, gates: { 1: gate(1, "resolve_size_budget", 2) } },
    { state: "decision", decision: { id: "pr-1:blocked:head1", text: "why", since: ago(2) } },
  ],
  "a merge approval": [
    { prs: [openPr(1)], claims: { 1: claim() }, gates: { 1: gate(1, "await_final_human_approval", 2) } },
    { state: "decision", step: "final_review", decision: { id: "pr-1:merge:head1", text: "Approve the merge", since: ago(2) } },
  ],
  "a merge without humanMergeOnly": [
    { prs: [openPr(1)], claims: { 1: claim() }, gates: { 1: gate(1, "await_final_human_approval") }, humanMergeOnly: false },
    { state: "ready_to_merge", stateText: "Ready to merge", step: "merge", decision: null },
  ],
  "a gate decision before a newer work order": [
    { prs: [openPr(1)], claims: { 1: claim() }, workOrders: { 1: order(1) }, gates: { 1: gate(1, "resolve_adr_tripwire", 2) } },
    { state: "running", stateText: "Waits for your ADR decision", decision: null },
  ],
  "a silent change with a CI wait": [
    { prs: [openPr(1, { statusCheckRollup: [{ status: "IN_PROGRESS" }] })], workOrders: { 1: order(34) } },
    { state: "silent", stateText: "Silent for 34 min, waits for CI" },
  ],
  "a silent ready PR": [
    { prs: [openPr(1)], workOrders: { 1: order(34) }, gates: { 1: gate(1, "await_final_human_approval", 34) }, humanMergeOnly: false },
    { state: "silent", stateText: "Silent for 34 min, ready to merge", step: "final_review" },
  ],
  "a silent change behind its base": [
    { prs: [openPr(1, { mergeStateStatus: "BEHIND" })], workOrders: { 1: order(34) } },
    { state: "silent", stateText: "Silent for 34 min, waits for an update from main" },
  ],
  "a work order without a claim below 20 minutes": [
    { prs: [openPr(1)], workOrders: { 1: order(19) } },
    { state: "hands_over" },
  ],
  "a work order without a claim above 20 minutes": [
    { prs: [openPr(1)], workOrders: { 1: order(21) } },
    { state: "silent", stateText: "Silent for 21 min" },
  ],
  "a stale claim": [
    { prs: [openPr(1)], claims: { 1: claim(60) }, lanes: { 1: { lastActivityAt: ago(60), ageMinutes: 60, stale: true } } },
    { state: "silent", idleSeconds: 3600 },
  ],
  "a CI wait": [
    { prs: [openPr(1, { statusCheckRollup: [{ state: "PENDING" }] })], claims: { 1: claim() } },
    { state: "waits_ci", stateText: "Waits for CI" },
  ],
  "a pending gate-evidence check alone is no CI wait": [
    { prs: [openPr(1, { statusCheckRollup: [{ name: "gate-evidence", status: "IN_PROGRESS" }] })], claims: { 1: claim() } },
    { state: "running" },
  ],
  "a claim older than 24 h alone": [
    { prs: [openPr(1)], claims: { 1: claim(25 * 60) } },
    { where: "elsewhere", state: "unknown", lastEventAt: ago(25 * 60) },
  ],
  "an elsewhere PR with an old work order": [
    { prs: [openPr(1)], workOrders: { 1: order(25 * 60) }, handbacks: { 1: handback(9, { pr: 99 }) } },
    { where: "elsewhere", state: "unknown", lastEventAt: ago(25 * 60) },
  ],
  "a base wait": [
    { prs: [openPr(1, { mergeStateStatus: "DIRTY" })], claims: { 1: claim() } },
    { state: "waits_base", stateText: "Waits for an update from main" },
  ],
  "a running change with a gate action": [
    { prs: [openPr(1)], claims: { 1: claim() }, gates: { 1: gate(1, "run_pre_approval_gate") } },
    { state: "running", stateText: "Waits for the final review" },
  ],
  "an old current.json alone": [
    { prs: [openPr(1)], workOrders: { 1: oldOrder(60) } },
    { state: "unknown", stateText: "No review state yet", where: "here", lastEventAt: null, decision: null },
  ],
  "a hand-back older than an old current.json": [
    { prs: [openPr(1)], workOrders: { 1: oldOrder(5) }, handbacks: { 1: handback(9, { openQuestions: ask("Which?") }) } },
    { decision: null },
  ],
};

for (const [name, [input, expected]] of Object.entries(decisionCases)) {
  test(`decision and state: ${name}`, async () => {
    const unit = await unitOf(input);
    assert.deepEqual(Object.fromEntries(Object.keys(expected).map((key) => [key, unit[key]])), expected);
  });
}

test("a gate state of an older head gives no decision, no ready_to_merge and no operator action", async () => {
  const result = await board({ prs: [openPr(1)], claims: { 1: claim() }, gates: { 1: gate(1, "await_final_human_approval", 1, { headSha: "old" }) } });
  const [unit] = result.units;
  assert.deepEqual([unit.stateOfOldHead, unit.decision, unit.state, unit.step, unit.lifecycleState, unit.stateText], [true, null, "running", "final_review", "life", "Work runs"]);
  assert.deepEqual(result.operatorActions, []);
});

test("a present-head decision stays after 24 hours without local activity", async () => {
  const day = 25 * 60;
  const result = await board({ prs: [openPr(1)], claims: { 1: claim(day) }, workOrders: { 1: order(day) }, gates: { 1: gate(1, "resolve_adr_tripwire", 2) } });
  assert.deepEqual([result.units[0].where, result.units[0].state], ["elsewhere", "decision"]);
  assert.deepEqual(result.operatorActions, [{ pr: 1, action: "ADR tripwire decision", detail: "why", source: "gate-coordination" }]);
});

test("emittedAt accepts a time in the date range only", () => {
  assert.equal(emittedAt("c1798842596925-616d18f8"), 1798842596925);
  assert.equal(emittedAt("c8640000000000000-aaaaaaaa"), 8640000000000000);
  for (const identity of ["c8640000000000001-aaaaaaaa", "c99999999999999999-aaaaaaaa", null]) assert.equal(emittedAt(identity), null, String(identity));
});

test("keeps the operator actions of the present head and of a stale claim", async () => {
  const result = await board({
    prs: [1, 2, 3, 4, 5, 6].map((n) => openPr(n)),
    claims: Object.fromEntries([1, 2, 3, 4, 5, 6].map((n) => [n, claim()])),
    gates: {
      1: gate(1, "await_final_human_approval"),
      2: gate(2, "report_blocked", 1, { blockedOn: "operator_decision" }),
      3: gate(3, "resolve_adr_tripwire"),
      4: gate(4, "resolve_size_budget"),
      5: gate(5, "wait_for_ci"),
    },
    lanes: { 6: { lastActivityAt: ago(180), ageMinutes: 180, stale: true } },
  });
  const fromGate = (pr, action, detail = "why") => ({ pr, action, detail, source: "gate-coordination" });
  assert.deepEqual(result.operatorActions, [
    fromGate(1, "approve merge"),
    fromGate(2, "unblock", "operator_decision: why"),
    fromGate(3, "ADR tripwire decision"),
    fromGate(4, "size budget decision"),
    { pr: 6, action: "check or take over stale run", detail: "no activity for 180 min", source: "runner-coordination" },
  ]);
});

test("sorts decisions with the oldest first, then silent changes, then the others by number", async () => {
  const question = (minutes) => handback(minutes, { openQuestions: ask("Q?") });
  const result = await board({
    prs: [openPr(1), openPr(2), openPr(3), openPr(4)],
    workOrders: { 1: order(5), 2: order(40), 3: order(10), 4: order(30) },
    handbacks: { 3: question(10), 4: question(30) },
  });
  assert.deepEqual(result.units.map((u) => u.pr), [4, 3, 2, 1]);
});

test("a hand-back of an issue that names a PR gives no decision after a work order of that PR", async () => {
  const handbacks = { 20: handback(9, { pr: 1, openQuestions: ask("Which?") }) };
  const prs = [openPr(1)];
  const before = await board({ prs, workOrders: { 20: order(9) }, handbacks });
  assert.deepEqual(before.units.map((u) => [u.pr, u.issue, u.state]), [[1, 20, "decision"]]);
  const after = await board({ prs, workOrders: { 20: order(9), 1: order(5) }, handbacks });
  assert.deepEqual(after.units.map((u) => [u.pr, u.issue, u.decision]), [[1, 20, null]]);
});

test("a hand-back that names one of two PRs of an issue counts only for that PR", async () => {
  const closes = { closingIssuesReferences: [ref(20)] };
  const result = await board({ prs: [openPr(1, closes), openPr(2, closes)], workOrders: { 20: order(9) }, handbacks: { 20: handback(9, { pr: 2, openQuestions: ask("Which?") }) } });
  assert.deepEqual(result.units.map((u) => [u.pr, u.issue, u.state]), [[2, 20, "decision"], [1, 20, "hands_over"]]);
});

test("a PR that closes two issues reads the records of each and names no issue", async () => {
  const unit = await unitOf({
    prs: [openPr(1, { closingIssuesReferences: [ref(20), ref(21)] })],
    workOrders: { 21: order(9) },
    handbacks: { 21: handback(9, { openQuestions: ask("Which?") }) },
  });
  assert.deepEqual([unit.issue, unit.where, unit.state, unit.decision?.text], [null, "here", "decision", "Which?"]);
});

test("an issue ends when its hand-back names a PR that is not open,and stays with a newer work order", async () => {
  const handbacks = { 3: handback(9, { pr: 99, openQuestions: ask("Which?") }) };
  assert.deepEqual((await board({ workOrders: { 3: order(9) }, handbacks })).units, []);
  assert.deepEqual((await board({ workOrders: { 3: order(5) }, handbacks })).units.map((u) => u.issue), [3]);
});

test("a merge before the latest work order keeps its issue, and a number of a PR is no issue", async () => {
  const result = await board({
    workOrders: { 3: order(5), 4: order(5), 6: order(5) },
    claims: { 4: claim() },
    issues: { 6: { __typename: "PullRequest" } },
    mergedPrs: [merged(70, { mergedAt: ago(30), closingIssuesReferences: { nodes: [ref(3)] } })],
  });
  assert.deepEqual(result.units.map((u) => u.issue), [3]);
});

test("stateText exists for each gate action and holds no action token and no rule id", () => {
  for (const action of Object.values(PR_CHECKPOINT_ACTION)) {
    const text = ACTION_TEXT[action];
    assert.ok(typeof text === "string" && text.includes(" "), action);
    assert.doesNotMatch(text, /[a-z]_[a-z]|[A-Z]{2,}-[A-Z]{2,}/, action);
  }
});

const milestone = (title, dueOn, totalCount) => ({ title, dueOn, issues: { totalCount, nodes: totalCount ? [{ number: 5, title: "Open" }] : [] } });

test("release names the open milestone with open issues and the earliest due date", async () => {
  const milestones = [milestone("none", null, 3), milestone("past", "2026-01-01T00:00:00Z", 0), milestone("later", "2027-03-01T00:00:00Z", 1), milestone("next", "2027-01-07T00:00:00Z", 2)];
  assert.deepEqual((await board({ milestones })).release, { title: "next", dueOn: "2027-01-07T00:00:00Z", openCount: 2, openIssues: [{ number: 5, title: "Open" }] });
  assert.equal((await board({ milestones: milestones.slice(0, 2) })).release.title, "none");
  assert.equal((await board({ milestones: [] })).release, null);
});

test("a failed GitHub query gives a null release and keeps the changes", async () => {
  const result = await board({ prs: [openPr(1)], workOrders: { 3: order(5) }, github: async () => { throw new Error("boom"); } });
  assert.equal(result.release, null);
  assert.deepEqual(result.units.map((u) => [u.pr, u.issue, u.title, u.url]), [[1, null, "change 1", "https://x/pull/1"], [null, 3, "issue 3", null]]);
});

test("an unreadable claim file and a failed lane read are reported on the unit", async () => {
  const result = await board({
    prs: [openPr(1), openPr(2)],
    readCoordinationStates: async () => [{ pr: 1, state: claim() }, { pr: 2, error: "bad json" }],
    readLaneInfo: async () => { throw new Error("lane boom"); },
  });
  assert.deepEqual(result.units.map((u) => [u.pr, u.where, u.error]), [[1, "here", "lane boom"], [2, "here", "bad json"]]);
});

test("a failed open PR list rejects the board", async () => {
  await assert.rejects(board({ readOpenPrs: async () => { throw new Error("list boom"); } }), /list boom/);
});

test("a repeated write replaces the record, and a failed write removes the old one without a throw", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "loop-board-record-"));
  try {
    const file = path.join(dir, "a", "result.json");
    await writeRecord(file, { n: 1 });
    await writeRecord(file, { n: 2 });
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { n: 2 });
    await writeRecord(file, { n: 3 }, { write: async (temp) => { await writeFile(temp, "half"); throw new Error("disk full"); } });
    assert.deepEqual(await readdir(path.dirname(file)), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
