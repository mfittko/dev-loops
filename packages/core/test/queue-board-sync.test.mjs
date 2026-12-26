import assert from "node:assert/strict";
import { test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  loadBoardConfig,
  syncBoardStatus,
  nonSuccessBoardColumn,
  boardColumnForLoopState,
  loadStateColumnMap,
  LOGICAL_COLUMN,
  DEFAULT_STATE_COLUMN_NAMES,
  deriveReconcileColumn,
  planReconcile,
} from "../src/loop/queue-board-sync.mjs";

async function makeRepo(configYaml) {
  const dir = await mkdtemp(path.join(tmpdir(), "queue-board-sync-"));
  if (configYaml) {
    await writeFile(path.join(dir, ".devloops"), configYaml);
  }
  return dir;
}

test("loadBoardConfig returns disabled when no .devloops", async () => {
  const dir = await makeRepo(null);
  try {
    assert.deepEqual(loadBoardConfig(dir), { enabled: false });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("loadBoardConfig enabled by projectNumber", async () => {
  const dir = await makeRepo("tracker:\n  board:\n    number: 7\n");
  try {
    assert.deepEqual(loadBoardConfig(dir), { enabled: true, projectNumber: 7 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("loadBoardConfig enabled by boardTitle", async () => {
  const dir = await makeRepo('tracker:\n  board:\n    title: "My Queue"\n');
  try {
    assert.deepEqual(loadBoardConfig(dir), { enabled: true, boardTitle: "My Queue" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("loadBoardConfig resolves tracker.board.number without a stale title (#1589)", async () => {
  // A project number is stable across renames; a title is not. The queue must
  // resolve the board from `tracker.board.number` alone — no `title` required.
  const dir = await makeRepo("tracker:\n  board:\n    number: 3\n");
  try {
    assert.deepEqual(loadBoardConfig(dir), { enabled: true, projectNumber: 3 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("loadBoardConfig ignores a removed queue.board block (#1701)", async () => {
  // queue.board is no longer an alias; only tracker.board resolves a board.
  const dir = await makeRepo('queue:\n  board:\n    title: "dev-loops Queue"\n');
  try {
    assert.deepEqual(loadBoardConfig(dir), { enabled: false });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("syncBoardStatus skips when board not configured", async () => {
  const dir = await makeRepo(null);
  try {
    const result = await syncBoardStatus("owner/repo", dir, 42, "In Progress", {});
    assert.equal(result.ok, true);
    assert.equal(result.skipped, true);
    assert.equal(result.reason, "board not configured");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("syncBoardStatus moves item when configured", async () => {
  const dir = await makeRepo("tracker:\n  board:\n    number: 5\n");
  try {
    const moved = [];
    const result = await syncBoardStatus(
      "owner/repo",
      dir,
      42,
      "In Progress",
      { GH_TOKEN: "mock" },
      {
        moveQueueItem: async (args, _ctx) => {
          moved.push(args);
          return { ok: true, item: { newColumn: args.toColumn } };
        },
      },
    );
    assert.equal(result.ok, true);
    assert.equal(result.skipped, false);
    assert.equal(moved.length, 1);
    assert.deepEqual(moved[0], {
      repo: "owner/repo",
      // move-queue-item validates project + item as string refs; syncBoardStatus
      // stringifies the resolved number/item before delegating.
      project: "5",
      item: "42",
      toColumn: "In Progress",
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// QUEUE-ENQUEUE-REFINEMENT-GATE: the move runs the gate only when it receives cwd.
test("syncBoardStatus forwards dependencies.cwd to the move (gate) and omits it otherwise", async () => {
  const dir = await makeRepo("tracker:\n  board:\n    number: 5\n");
  try {
    const contexts = [];
    const moveQueueItem = async (_args, ctx) => {
      contexts.push(ctx);
      return { ok: true };
    };
    await syncBoardStatus("owner/repo", dir, 42, "Next Up", {}, { moveQueueItem, cwd: dir });
    await syncBoardStatus("owner/repo", dir, 42, "Next Up", {}, { moveQueueItem });
    assert.equal(contexts[0].cwd, dir);
    assert.equal(contexts[1].cwd, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// AC #5 (#874): both dev-loop transitions move the item. "In Progress" is
// covered above (PR-ready); this covers the merge → "Done" transition with the
// same stringified-ref contract.
test("syncBoardStatus moves item to Done (merge transition)", async () => {
  const dir = await makeRepo("tracker:\n  board:\n    number: 5\n");
  try {
    const moved = [];
    const result = await syncBoardStatus(
      "owner/repo",
      dir,
      42,
      "Done",
      { GH_TOKEN: "mock" },
      {
        moveQueueItem: async (args, _ctx) => {
          moved.push(args);
          return { ok: true, item: { newColumn: args.toColumn } };
        },
      },
    );
    assert.equal(result.ok, true);
    assert.equal(result.skipped, false);
    assert.equal(moved.length, 1);
    assert.deepEqual(moved[0], {
      repo: "owner/repo",
      project: "5",
      item: "42",
      toColumn: "Done",
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("syncBoardStatus fail-open when move fails", async () => {
  const dir = await makeRepo("tracker:\n  board:\n    number: 5\n");
  try {
    const result = await syncBoardStatus(
      "owner/repo",
      dir,
      42,
      "Done",
      { GH_TOKEN: "mock" },
      {
        moveQueueItem: async () => {
          throw new Error("API rate limit");
        },
      },
    );
    assert.equal(result.ok, true);
    assert.equal(result.skipped, true);
    assert.equal(result.reason, "API rate limit");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("nonSuccessBoardColumn uses default", async () => {
  const dir = await makeRepo("tracker:\n  board:\n    number: 5\n");
  try {
    assert.equal(nonSuccessBoardColumn(dir), "Backlog");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("nonSuccessBoardColumn uses configured value", async () => {
  const dir = await makeRepo("tracker:\n  board:\n    number: 5\nqueue:\n  nonSuccessStatus: Todo\n");
  try {
    assert.equal(nonSuccessBoardColumn(dir), "Todo");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("loadBoardConfig surfaces config read errors", async () => {
  const dir = await makeRepo(null);
  try {
    await writeFile(path.join(dir, ".devloops"), "queue: [invalid yaml");
    const result = loadBoardConfig(dir);
    assert.equal(result.enabled, false);
    assert.match(result.reason, /config read\/parse error/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ── boardColumnForLoopState (AC1, AC3, AC5) ──────────────────────────────

test("boardColumnForLoopState maps issue_opened / issue_intake / no_pr to Next Up (AC1)", () => {
  assert.equal(boardColumnForLoopState("issue_opened"), "Next Up");
  assert.equal(boardColumnForLoopState("issue_intake"), "Next Up");
  assert.equal(boardColumnForLoopState("no_pr"), "Next Up");
});

test("boardColumnForLoopState maps pr_draft to In Progress (#2029)", () => {
  // A draft PR exists → a runner is active; the item is no longer pickable.
  assert.equal(boardColumnForLoopState("pr_draft"), "In Progress");
});

test("boardColumnForLoopState maps active/feedback states to In Progress (AC1)", () => {
  for (const state of [
    "pr_ready_no_feedback",
    "waiting_for_copilot_review",
    "ready_to_rerequest_review",
    "local_implementation_active",
    "implementation",
    "feedback_resolution",
    "unresolved_feedback_present",
    "already_fixed_needs_reply_resolve",
    "waiting_for_ci",
    "blocked_needs_user_decision",
  ]) {
    assert.equal(boardColumnForLoopState(state), "In Progress", `state ${state}`);
  }
});

test("boardColumnForLoopState maps final_approval_ready to In Progress by default (AC1)", () => {
  assert.equal(boardColumnForLoopState("final_approval_ready"), "In Progress");
});

test("boardColumnForLoopState uses configured Ready for Review column for final_approval_ready when present (AC1)", () => {
  const mapping = {
    columnNames: { ...DEFAULT_STATE_COLUMN_NAMES, [LOGICAL_COLUMN.READY_FOR_REVIEW]: "Ready for Review" },
  };
  assert.equal(boardColumnForLoopState("final_approval_ready", mapping), "Ready for Review");
});

test("boardColumnForLoopState maps merged / issue_closed / done to Done (AC1)", () => {
  assert.equal(boardColumnForLoopState("merged"), "Done");
  assert.equal(boardColumnForLoopState("issue_closed"), "Done");
  assert.equal(boardColumnForLoopState("done"), "Done");
});

test("boardColumnForLoopState falls back to In Progress for unknown states (documented default)", () => {
  assert.equal(boardColumnForLoopState("some_unmapped_state"), "In Progress");
  assert.equal(boardColumnForLoopState(undefined), "In Progress");
  assert.equal(boardColumnForLoopState(null), "In Progress");
});

test("boardColumnForLoopState honors a config-driven column name override (AC3)", () => {
  const mapping = {
    columnNames: {
      ...DEFAULT_STATE_COLUMN_NAMES,
      [LOGICAL_COLUMN.NEXT_UP]: "Todo",
      [LOGICAL_COLUMN.IN_PROGRESS]: "Doing",
      [LOGICAL_COLUMN.DONE]: "Shipped",
    },
  };
  assert.equal(boardColumnForLoopState("issue_opened", mapping), "Todo");
  assert.equal(boardColumnForLoopState("pr_draft", mapping), "Doing");
  assert.equal(boardColumnForLoopState("waiting_for_copilot_review", mapping), "Doing");
  assert.equal(boardColumnForLoopState("merged", mapping), "Shipped");
});

test("boardColumnForLoopState honors a per-state override via stateColumnMap (AC3)", () => {
  const mapping = {
    stateColumnMap: { blocked_needs_user_decision: LOGICAL_COLUMN.NEXT_UP },
    columnNames: DEFAULT_STATE_COLUMN_NAMES,
  };
  // overridden logical column, default name
  assert.equal(boardColumnForLoopState("blocked_needs_user_decision", mapping), "Next Up");
});

test("boardColumnForLoopState supports a reverse transition merged->Done then reopened->In Progress (AC5)", () => {
  // forward: merged sits in Done
  assert.equal(boardColumnForLoopState("merged"), "Done");
  // reverted: PR reopened back to ready -> In Progress (moves backward)
  assert.equal(boardColumnForLoopState("pr_ready_no_feedback"), "In Progress");
  // ready -> draft still stays In Progress: a runner owns the draft PR (#2029)
  assert.equal(boardColumnForLoopState("pr_draft"), "In Progress");
  // reverting all the way to no PR returns the item to Next Up (pickable again)
  assert.equal(boardColumnForLoopState("no_pr"), "Next Up");
});

// ── loadStateColumnMap (AC2/AC3/AC6) ─────────────────────────────────────

test("loadStateColumnMap returns defaults when no config present", async () => {
  const dir = await makeRepo(null);
  try {
    const mapping = loadStateColumnMap(dir);
    // Built on null-prototype objects (prototype-pollution hardening), so
    // compare contents rather than prototype identity.
    assert.deepEqual({ ...mapping.columnNames }, { ...DEFAULT_STATE_COLUMN_NAMES });
    assert.deepEqual({ ...mapping.stateColumnMap }, {});
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("loadStateColumnMap reads queue.statusColumns overrides (AC3)", async () => {
  const dir = await makeRepo(
    "tracker:\n  board:\n    number: 5\nqueue:\n  statusColumns:\n    next_up: Todo\n    done: Shipped\n",
  );
  try {
    const mapping = loadStateColumnMap(dir);
    assert.equal(mapping.columnNames[LOGICAL_COLUMN.NEXT_UP], "Todo");
    assert.equal(mapping.columnNames[LOGICAL_COLUMN.DONE], "Shipped");
    // untouched logical columns keep defaults
    assert.equal(
      mapping.columnNames[LOGICAL_COLUMN.IN_PROGRESS],
      DEFAULT_STATE_COLUMN_NAMES[LOGICAL_COLUMN.IN_PROGRESS],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("loadStateColumnMap surfaces a non-ENOENT read/parse error (fail-closed contract, #1098)", async () => {
  // Un-parseable `.devloops` (mapping then sequence at root) → YAMLParseError.
  const dir = await makeRepo("queue: renamed\n- broken\n");
  try {
    const mapping = loadStateColumnMap(dir);
    // Error is surfaced (not swallowed) so next_up pickup consumers fail closed
    // instead of silently querying the default literal column.
    assert.ok(mapping.error, "expected a config read/parse error to be surfaced");
    // Backward compatible: columnNames still present (defaults) for the 4
    // existing .columnNames-only callers that ignore `error`.
    assert.equal(mapping.columnNames[LOGICAL_COLUMN.NEXT_UP], "Next Up");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("loadStateColumnMap returns error:null for a clean/missing config (#1098)", async () => {
  const dir = await makeRepo(null);
  try {
    assert.equal(loadStateColumnMap(dir).error, null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("loadStateColumnMap reads queue.stateColumnMap per-state overrides (AC3)", async () => {
  const dir = await makeRepo(
    "tracker:\n  board:\n    number: 5\nqueue:\n  stateColumnMap:\n    final_approval_ready: ready_for_review\n  statusColumns:\n    ready_for_review: \"Ready for Review\"\n",
  );
  try {
    const mapping = loadStateColumnMap(dir);
    assert.equal(boardColumnForLoopState("final_approval_ready", mapping), "Ready for Review");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("loadStateColumnMap ignores unknown statusColumns keys (allow-list)", async () => {
  const dir = await makeRepo(
    "tracker:\n  board:\n    number: 5\nqueue:\n  statusColumns:\n    bogus_column: Nope\n    next_up: Todo\n",
  );
  try {
    const mapping = loadStateColumnMap(dir);
    // valid override applies
    assert.equal(mapping.columnNames[LOGICAL_COLUMN.NEXT_UP], "Todo");
    // unknown logical-column key is not copied in
    assert.equal(Object.prototype.hasOwnProperty.call(mapping.columnNames, "bogus_column"), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("loadStateColumnMap ignores stateColumnMap entries with an unknown logical-column value", async () => {
  const dir = await makeRepo(
    "tracker:\n  board:\n    number: 5\nqueue:\n  stateColumnMap:\n    pr_draft: not_a_column\n    blocked_needs_user_decision: next_up\n",
  );
  try {
    const mapping = loadStateColumnMap(dir);
    // invalid value ignored — pr_draft keeps its default logical column (In Progress, #2029)
    assert.equal(Object.prototype.hasOwnProperty.call(mapping.stateColumnMap, "pr_draft"), false);
    assert.equal(boardColumnForLoopState("pr_draft", mapping), "In Progress");
    // valid value applies
    assert.equal(mapping.stateColumnMap["blocked_needs_user_decision"], "next_up");
    assert.equal(boardColumnForLoopState("blocked_needs_user_decision", mapping), "Next Up");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("loadStateColumnMap is not vulnerable to prototype pollution via config keys", async () => {
  const dir = await makeRepo(
    'tracker:\n  board:\n    number: 5\nqueue:\n  statusColumns:\n    __proto__: { polluted: yes }\n  stateColumnMap:\n    __proto__: { polluted: yes }\n',
  );
  try {
    const mapping = loadStateColumnMap(dir);
    // Object.prototype must remain unpolluted.
    assert.equal({}.polluted, undefined);
    assert.equal(Object.prototype.polluted, undefined);
    // The dangerous key is not copied into the result objects either.
    assert.equal(mapping.columnNames.polluted, undefined);
    assert.equal(mapping.stateColumnMap.polluted, undefined);
    // Valid defaults still intact.
    assert.equal(mapping.columnNames[LOGICAL_COLUMN.IN_PROGRESS], "In Progress");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("syncBoardStatus is a no-op when board config disabled, driven by mapping (AC2/AC6)", async () => {
  const dir = await makeRepo(null);
  try {
    const column = boardColumnForLoopState("waiting_for_copilot_review", loadStateColumnMap(dir));
    const result = await syncBoardStatus("owner/repo", dir, 42, column, {});
    assert.equal(result.ok, true);
    assert.equal(result.skipped, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("syncBoardStatus is a logged no-op when item is not on the board (AC4)", async () => {
  const dir = await makeRepo("tracker:\n  board:\n    number: 5\n");
  try {
    const logs = [];
    const result = await syncBoardStatus(
      "owner/repo",
      dir,
      42,
      "In Progress",
      { GH_TOKEN: "mock" },
      {
        log: (msg) => logs.push(msg),
        moveQueueItem: async () => {
          throw Object.assign(new Error("item 42 is not on project board 5"), {
            code: "ITEM_NOT_ON_BOARD",
          });
        },
      },
    );
    assert.equal(result.ok, true);
    assert.equal(result.skipped, true);
    assert.match(result.reason, /not on/i);
    assert.equal(logs.length, 1, "expected exactly one log for the no-op");
    assert.match(logs[0], /no-op: item 42 is not on the board/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("syncBoardStatus also treats ITEM_NOT_FOUND as the not-on-board no-op (AC4)", async () => {
  const dir = await makeRepo("tracker:\n  board:\n    number: 5\n");
  try {
    const logs = [];
    const result = await syncBoardStatus(
      "owner/repo",
      dir,
      42,
      "In Progress",
      { GH_TOKEN: "mock" },
      {
        log: (msg) => logs.push(msg),
        moveQueueItem: async () => {
          throw Object.assign(new Error("Item #42 not found in project"), {
            code: "ITEM_NOT_FOUND",
          });
        },
      },
    );
    assert.equal(result.skipped, true);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /not on the board/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("syncBoardStatus logs a distinct fail-open message for non-not-on-board errors", async () => {
  const dir = await makeRepo("tracker:\n  board:\n    number: 5\n");
  try {
    const logs = [];
    const result = await syncBoardStatus(
      "owner/repo",
      dir,
      42,
      "In Progress",
      { GH_TOKEN: "mock" },
      {
        log: (msg) => logs.push(msg),
        moveQueueItem: async () => {
          throw Object.assign(new Error("API rate limit exceeded"), { code: "GH_API_ERROR" });
        },
      },
    );
    assert.equal(result.ok, true);
    assert.equal(result.skipped, true);
    assert.equal(logs.length, 1);
    // Must NOT be mistaken for the AC4 not-on-board no-op.
    assert.doesNotMatch(logs[0], /not on the board/);
    assert.match(logs[0], /sync failed \(fail-open\)/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("syncBoardStatus resolves boardTitle to project number and moves item", async () => {
  const dir = await makeRepo('tracker:\n  board:\n    title: "BoardTitle Test Queue"\n');
  try {
    const moved = [];
    const result = await syncBoardStatus(
      "owner/repo",
      dir,
      42,
      "In Progress",
      { GH_TOKEN: "mock" },
      {
        moveQueueItem: async (args, _ctx) => {
          moved.push(args);
          return { ok: true, item: { newColumn: args.toColumn } };
        },
        runChild: async (_cmd, args, _env) => {
          const queryField = args.find((a) => typeof a === "string" && a.startsWith("query="));
          const query = queryField ? queryField.slice(6) : "";
          if (query.includes("user(login:$login) { id }")) {
            return { code: 0, stdout: JSON.stringify({ data: { user: { id: "U_owner" } } }), stderr: "" };
          }
          if (query.includes("projectsV2(first:50")) {
            return {
              code: 0,
              stdout: JSON.stringify({
                data: {
                  user: {
                    projectsV2: {
                      nodes: [
                        { id: "P_9", number: 9, title: "BoardTitle Test Queue", url: "http://example.com/9" },
                      ],
                      pageInfo: { hasNextPage: false, endCursor: null },
                    },
                  },
                },
              }),
              stderr: "",
            };
          }
          return { code: 1, stdout: "", stderr: "unexpected query" };
        },
      },
    );
    assert.equal(result.ok, true);
    assert.equal(result.skipped, false);
    assert.equal(moved.length, 1);
    assert.deepEqual(moved[0], {
      repo: "owner/repo",
      project: "9",
      item: "42",
      toColumn: "In Progress",
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ── deriveReconcileColumn / planReconcile (#1069) ─────────────────────────

test("deriveReconcileColumn: an open linked PR never derives In Progress", () => {
  for (const itemKind of ["pr", "issue"]) {
    assert.equal(deriveReconcileColumn({ itemKind, issueState: "OPEN", prState: "OPEN" }), null);
  }
});

test("deriveReconcileColumn: merged PR → Done", () => {
  assert.equal(
    deriveReconcileColumn({ itemKind: "pr", issueState: null, prState: "MERGED" }),
    LOGICAL_COLUMN.DONE,
  );
});

test("deriveReconcileColumn: closed issue → Done", () => {
  assert.equal(
    deriveReconcileColumn({ itemKind: "issue", issueState: "CLOSED", prState: null }),
    LOGICAL_COLUMN.DONE,
  );
});

test("deriveReconcileColumn: open issue with no linked PR → null (#1057-shape, untouched)", () => {
  assert.equal(
    deriveReconcileColumn({ itemKind: "issue", issueState: "OPEN", prState: null }),
    null,
  );
});

test("deriveReconcileColumn: closed-unmerged PR → null (untouched)", () => {
  assert.equal(
    deriveReconcileColumn({ itemKind: "pr", issueState: null, prState: "CLOSED" }),
    null,
  );
});

test("deriveReconcileColumn: open issue with a MERGED linked PR → Done", () => {
  assert.equal(
    deriveReconcileColumn({ itemKind: "issue", issueState: "OPEN", prState: "MERGED" }),
    LOGICAL_COLUMN.DONE,
  );
});

const OPEN_PR_NO_CLAIM = { itemKind: "pr", issueState: null, prState: "OPEN", liveClaim: false };

test("planReconcile: an In Progress item with an open PR and no live claim moves to Next Up", () => {
  const items = [{ itemId: "P_1", issueNumber: null, prNumber: 1, status: "In Progress" }];
  const { moves, unchanged } = planReconcile(items, new Map([["P_1", OPEN_PR_NO_CLAIM]]), DEFAULT_STATE_COLUMN_NAMES);
  assert.equal(unchanged, 0);
  assert.deepEqual(moves, [{ itemId: "P_1", number: 1, from: "In Progress", to: "Next Up" }]);
});

test("planReconcile: a live claim, or a column other than In Progress, leaves the item in place", () => {
  const items = [
    { itemId: "P_live", issueNumber: null, prNumber: 1, status: "In Progress" },
    { itemId: "P_backlog", issueNumber: null, prNumber: 2, status: "Backlog" },
    { itemId: "P_nextup", issueNumber: null, prNumber: 3, status: "Next Up" },
  ];
  const facts = new Map([
    ["P_live", { ...OPEN_PR_NO_CLAIM, liveClaim: true }],
    ["P_backlog", OPEN_PR_NO_CLAIM],
    ["P_nextup", OPEN_PR_NO_CLAIM],
  ]);
  const { moves, unchanged } = planReconcile(items, facts, DEFAULT_STATE_COLUMN_NAMES);
  assert.deepEqual(moves, []);
  assert.equal(unchanged, 3);
});

test("planReconcile: an open On hold card whose PR has no live claim stays in place", () => {
  const items = [{ itemId: "P_hold", issueNumber: null, prNumber: 1, status: "On hold" }];
  const { moves, unchanged } = planReconcile(items, new Map([["P_hold", OPEN_PR_NO_CLAIM]]), DEFAULT_STATE_COLUMN_NAMES);
  assert.deepEqual(moves, []);
  assert.equal(unchanged, 1);
});

test("planReconcile: an open card with no Status moves to the park column; a closed one moves to Done", () => {
  const items = [
    { itemId: "I_open", issueNumber: 1, prNumber: null, status: null },
    { itemId: "I_closed", issueNumber: 2, prNumber: null, status: null },
    { itemId: "I_ok", issueNumber: 3, prNumber: null, status: "Next Up" },
  ];
  const facts = new Map([
    ["I_open", { itemKind: "issue", issueState: "OPEN", prState: null }],
    ["I_closed", { itemKind: "issue", issueState: "CLOSED", prState: null }],
    ["I_ok", { itemKind: "issue", issueState: "OPEN", prState: null }],
  ]);
  const { moves, unchanged } = planReconcile(items, facts, DEFAULT_STATE_COLUMN_NAMES, "Parked");
  assert.deepEqual(moves, [
    { itemId: "I_open", number: 1, from: null, to: "Parked" },
    { itemId: "I_closed", number: 2, from: null, to: "Done" },
  ]);
  assert.equal(unchanged, 1);
  assert.deepEqual(planReconcile([{ ...items[0], status: "Parked" }], facts, DEFAULT_STATE_COLUMN_NAMES, "Parked").moves, []);
});

test("planReconcile: a no-Status card with no facts (draft issue, other repo) is unchanged, not parked", () => {
  const items = [{ itemId: "D_1", issueNumber: null, prNumber: null, status: null }];
  const { moves, unchanged } = planReconcile(items, new Map(), DEFAULT_STATE_COLUMN_NAMES, "Parked");
  assert.deepEqual(moves, []);
  assert.equal(unchanged, 1);
});

test("planReconcile: a closed unmerged PR card with no Status moves to Done, and a second run moves nothing", () => {
  const items = [{ itemId: "P_1", issueNumber: null, prNumber: 4, status: null }];
  const facts = new Map([["P_1", { itemKind: "pr", issueState: null, prState: "CLOSED" }]]);
  assert.deepEqual(planReconcile(items, facts, DEFAULT_STATE_COLUMN_NAMES, "Parked").moves, [{ itemId: "P_1", number: 4, from: null, to: "Done" }]);
  assert.deepEqual(planReconcile([{ ...items[0], status: "Done" }], facts, DEFAULT_STATE_COLUMN_NAMES, "Parked").moves, []);
});

test("planReconcile: a fact gap is reported with a reason and is not counted as unchanged", () => {
  const items = [{ itemId: "I_1", issueNumber: 1, prNumber: null, status: "Backlog" }];
  const facts = new Map([["I_1", { itemKind: "issue", issueState: "OPEN", prState: null, liveClaim: false, gap: "no contentState" }]]);
  const { moves, unchanged, gaps } = planReconcile(items, facts, DEFAULT_STATE_COLUMN_NAMES);
  assert.deepEqual(moves, []);
  assert.equal(unchanged, 0);
  assert.deepEqual(gaps, [{ number: 1, error: "no contentState" }]);
});

test("planReconcile: idempotent — items already in derived column produce no moves", () => {
  const items = [
    { itemId: "I_a", issueNumber: 1, prNumber: null, status: "In Progress" },
    { itemId: "I_b", issueNumber: null, prNumber: 2, status: "Done" },
  ];
  const facts = new Map([
    ["I_a", { itemKind: "issue", issueState: "OPEN", prState: "OPEN", liveClaim: true }],
    ["I_b", { itemKind: "pr", issueState: null, prState: "MERGED" }],
  ]);
  const { moves, unchanged } = planReconcile(items, facts, DEFAULT_STATE_COLUMN_NAMES);
  assert.deepEqual(moves, []);
  assert.equal(unchanged, items.length);
});

test("planReconcile: multi-repo number collision — two items share a number but keyed by itemId each get their own move (order-independent)", () => {
  // repo-A PR #5 (merged → Done) and repo-B issue #5 (closed →
  // Done) share the bare number 5. Keying by itemId keeps them distinct.
  const items = [
    { itemId: "I_prA", issueNumber: null, prNumber: 5, status: "Backlog" },
    { itemId: "I_issB", issueNumber: 5, prNumber: null, status: "Backlog" },
  ];
  const facts = new Map([
    ["I_prA", { itemKind: "pr", issueState: null, prState: "MERGED" }],
    ["I_issB", { itemKind: "issue", issueState: "CLOSED", prState: null }],
  ]);
  const { moves } = planReconcile(items, facts, DEFAULT_STATE_COLUMN_NAMES);
  // Each item gets its own correct move regardless of iteration order.
  const byItemId = new Map(moves.map((m) => [m.itemId, m]));
  assert.deepEqual(byItemId.get("I_prA"), { itemId: "I_prA", number: 5, from: "Backlog", to: "Done" });
  assert.deepEqual(byItemId.get("I_issB"), { itemId: "I_issB", number: 5, from: "Backlog", to: "Done" });
  assert.equal(moves.length, 2);
});
