import { afterAll, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runCli } from "../../scripts/projects/reconcile-queue.mts";
import { main, gatherLiveFacts } from "../../scripts/loop/_reconcile-queue.mts";
import { boardRunChild, itemNodeResponse } from "./_fixtures.mjs";
import { useGhBridge } from "../_helpers.mjs";
import { claimRunnerOwnership, defaultRunnerCoordinationFilePathForTarget, loadRunnerCoordinationState, recordExitSignalForRunner, releaseRunnerOwnership } from "../../scripts/loop/_pr-runner-coordination.mts";
import { describeRunnerLiveness, resolveStaleRunnerMaxAgeMs } from "../../scripts/loop/_stale-runner-detection.mts";

// Facts consumed by planReconcile. An open linked PR with no live claim.
const READY_LINKED_PR = { itemKind: "issue", issueState: "OPEN", prState: "OPEN", liveClaim: false };
const LIVE_LINKED_PR = { ...READY_LINKED_PR, liveClaim: true };
// Nothing to derive (no linked PR) → untouched.
const UNTOUCHED = { itemKind: "issue", issueState: "OPEN", prState: null };
const CLOSED_ISSUE = { itemKind: "issue", issueState: "CLOSED", prState: null };

const OPEN_LINKED_PR_FACTS = { itemKind: "issue", issueState: "OPEN", prState: "OPEN" };

// Batched-query alias payload helpers (detectLinkedIssuePrs).
const batchTimeline = (nodes) => ({ timelineItems: { pageInfo: { hasNextPage: false }, nodes } });
const crossRef = (number, willCloseTarget = true) => ({
  __typename: "CrossReferencedEvent",
  createdAt: "2026-05-12T10:00:00Z",
  willCloseTarget,
  source: { __typename: "PullRequest", number, state: "OPEN", url: `https://github.com/o/r/pull/${number}`, repository: { nameWithOwner: "o/r" } },
});

const tmpDirs = [];
const tmp = () => { const d = mkdtempSync(path.join(tmpdir(), "reconcile-claims-")); tmpDirs.push(d); return d; };
afterAll(() => { for (const d of tmpDirs) rmSync(d, { recursive: true, force: true }); });

describe("reconcile-queue without a board", () => {
  const empty = { ok: true, moved: 0, unchanged: 0, reconciled: [] };
  const repoArgs = ["--repo", "o/r"];

  async function captureCli(argv, options) {
    let stdout = "";
    let stderr = "";
    const previousExitCode = process.exitCode;
    try {
      await runCli(argv, {
        ...options,
        stdout: { write: (chunk) => { stdout += chunk; } },
        stderr: { write: (chunk) => { stderr += chunk; } },
      });
      return { stdout, stderr, exitCode: process.exitCode };
    } finally {
      process.exitCode = previousExitCode;
    }
  }

  it.each([
    ["no settings file", null],
    ["no tracker section", "version: 1\nqueue: {}"],
    ["no board entry", "version: 1\ntracker: {}"],
  ])("returns an empty result without calling GitHub with %s", async (_name, settings) => {
    const cwd = tmp();
    if (settings !== null) writeFileSync(path.join(cwd, ".devloops"), settings);
    const calls = [];
    const runChild = async (...args) => { calls.push(args); throw new Error("unexpected gh call"); };
    const options = { cwd, env: {}, runChild };
    assert.deepEqual(await main({ repo: "o/r" }, options), empty);
    assert.deepEqual(await captureCli(repoArgs, options), {
      stdout: `${JSON.stringify(empty)}\n`, stderr: "", exitCode: 0,
    });
    assert.deepEqual(calls, []);
  });

  it("uses the standard output options for the empty result", async () => {
    const options = { cwd: tmp(), env: {} };
    for (const [flags, stdout, exitCode] of [
      [["--jq", ".moved"], "0\n", 0],
      [["--fields", "moved,unchanged"], "0\t0\n", 0],
      [["--silent"], "", 0],
      [["--jq", ".moved > 0", "--silent"], "", 1],
    ]) {
      assert.deepEqual(await captureCli([...repoArgs, ...flags], options), { stdout, stderr: "", exitCode });
    }
  });

  it.each([
    ["missing repo", [], /--repo is required/],
    ["malformed repo", ["--repo", "o/r/extra"], /--repo must be exactly owner\/name/],
    ["malformed explicit project", [...repoArgs, "--project", "0"], /--project must be a positive integer/],
  ])("rejects %s", async (_name, argv, message) => {
    const result = await captureCli(argv, { cwd: tmp(), env: {} });
    assert.equal(result.exitCode, 1);
    assert.equal(result.stdout, "");
    assert.match(JSON.parse(result.stderr).error, message);
  });

  it.each([
    ["malformed YAML", "tracker: [", /Invalid config file/],
    ["scalar settings", "broken", /must be an object/],
    ["sequence settings", "[]", /must be an object/],
    ["scalar tracker", "version: 1\ntracker: broken", /tracker: Invalid input/],
    ["sequence tracker", "version: 1\ntracker: []", /tracker: Invalid input/],
    ["unreadable settings", mkdirSync, /Cannot read config file/],
    ["dangling settings symlink", (file) => symlinkSync("missing-settings", file), /broken symlink/],
    ["invalid board selector", "version: 1\ntracker:\n  board:\n    number: 0\n", /tracker\.board\.number/],
  ])("rejects %s when there is no explicit target", async (_name, settings, message) => {
    const cwd = tmp();
    const file = path.join(cwd, ".devloops");
    if (typeof settings === "function") settings(file);
    else writeFileSync(file, settings);
    const calls = [];
    const runChild = async (...args) => { calls.push(args); throw new Error("unexpected gh call"); };
    const result = await captureCli(repoArgs, { cwd, env: {}, runChild });
    assert.equal(result.exitCode, 2);
    assert.equal(result.stdout, "");
    const error = JSON.parse(result.stderr);
    assert.equal(error.code, "CONFIG_ERROR");
    assert.match(error.error, message);
    assert.deepEqual(calls, []);
  });
});

it.each([
  ["version: 1\ntracker:\n  board:\n    number: 7\n", undefined, "7"],
  ["version: 1\ntracker:\n  board:\n    title: Configured Board\n", "9", "9"],
  [null, "9", "9"],
])("resolves the board for settings %j and explicit project %s", async (settings, project, expected) => {
  const cwd = tmp();
  if (settings !== null) writeFileSync(path.join(cwd, ".devloops"), settings);
  const listArgs = [];
  await main({ repo: "o/r", project }, {
    cwd,
    listItems: async (args) => { listArgs.push(args); return { items: [] }; },
  });
  assert.deepEqual(listArgs, [{ repo: "o/r", project: expected, projectTitle: undefined }]);
});

it("refuses a broken settings file with an explicit project, before any read", async () => {
  const cwd = tmp();
  for (const broken of ["tracker: [", "tracker: broken"]) {
    writeFileSync(path.join(cwd, ".devloops"), broken);
    await assert.rejects(main({ repo: "o/r", project: "9" }, { cwd, listItems: async () => assert.fail("read the board") }), { code: "CONFIG_ERROR" });
  }
});

it("refuses a broken root settings file from a subdirectory", async () => {
  const root = tmp();
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  execFileSync("git", ["init", "-q"], { cwd: root, env, timeout: 30_000 });
  writeFileSync(path.join(root, ".devloops"), "tracker: [");
  const cwd = path.join(root, "sub");
  mkdirSync(cwd);
  await assert.rejects(main({ repo: "o/r", project: "9" }, { cwd, listItems: async () => assert.fail("read the board") }), { code: "CONFIG_ERROR" });
});

it("uses configured destination columns with an explicit project", async () => {
  const cwd = tmp();
  writeFileSync(path.join(cwd, ".devloops"), `
version: 1
queue:
  nonSuccessStatus: Blocked
  statusColumns:
    done: Finished
`);
  const moves = [];
  const result = await main({ repo: "o/r", project: "9" }, {
    cwd,
    env: {},
    listItems: async () => ({ items: [
      { itemId: "I_open", issueNumber: 1, status: null },
      { itemId: "I_closed", issueNumber: 2, status: null },
    ] }),
    gatherFacts: async () => new Map([["I_open", UNTOUCHED], ["I_closed", CLOSED_ISSUE]]),
    readStatus: async () => null,
    moveItem: async ({ project, item, toColumn }) => { moves.push([project, item, toColumn]); },
  });
  assert.equal(result.moved, 2);
  assert.deepEqual(moves, [["9", "I_open", "Blocked"], ["9", "I_closed", "Finished"]]);
});

// Run main() with fully injected deps so no network / gh / .devloops is needed.
// cwd omitted → loadStateColumnMap falls back to the AC1 default column names,
// so "In Progress"/"Done" resolve deterministically.
function run({ items, facts, moveCalls }) {
  return main(
    { repo: "o/r", project: "7" },
    {
      env: {},
      listItems: async () => ({ items }),
      gatherFacts: async () => new Map(facts),
      moveItem: async (args) => { moveCalls.push(args); return { ok: true }; },
    },
  );
}

describe("reconcile-queue main (#1069)", () => {
  it("a Backlog issue with an open linked PR and no claim stays in Backlog", async () => {
    const moveCalls = [];
    const result = await run({
      items: [{ itemId: "I_42", issueNumber: 42, prNumber: null, status: "Backlog" }],
      facts: [["I_42", READY_LINKED_PR]],
      moveCalls,
    });
    assert.equal(result.moved, 0);
    assert.equal(result.unchanged, 1);
    assert.equal(moveCalls.length, 0);
  });

  it("multi-repo number collision: two items share number 5 but each moves by its own itemId", async () => {
    const moveCalls = [];
    const result = await run({
      items: [
        { itemId: "I_prA", issueNumber: null, prNumber: 5, status: "Backlog" },
        { itemId: "I_issB", issueNumber: 5, prNumber: null, status: "Backlog" },
      ],
      facts: [
        ["I_prA", { itemKind: "pr", issueState: null, prState: "MERGED" }],
        ["I_issB", CLOSED_ISSUE],
      ],
      moveCalls,
    });
    assert.equal(result.moved, 2);
    const byItem = new Map(moveCalls.map((c) => [c.item, c.toColumn]));
    assert.equal(byItem.get("I_prA"), "Done");
    assert.equal(byItem.get("I_issB"), "Done");
  });

  it("idempotent: item already In Progress → no moves, and a second run also moves nothing", async () => {
    const items = [{ itemId: "I_42", issueNumber: 42, prNumber: null, status: "In Progress" }];
    const facts = [["I_42", LIVE_LINKED_PR]];

    const first = [];
    const r1 = await run({ items, facts, moveCalls: first });
    assert.equal(r1.moved, 0);
    assert.equal(r1.unchanged, items.length);
    assert.deepEqual(r1.reconciled, []);
    assert.equal(first.length, 0);

    const second = [];
    const r2 = await run({ items, facts, moveCalls: second });
    assert.equal(r2.moved, 0);
    assert.equal(second.length, 0);
  });

  it("a card with no Status moves to the park column in both modes, a closed one to Done, and a second run moves nothing", async () => {
    for (const skipTerminalColumn of [true, false]) {
      const moveCalls = [];
      const result = await main(
        { repo: "o/r", project: "7" },
        {
          env: {},
          skipTerminalColumn,
          listItems: async () => ({ items: [
            { itemId: "I_open", issueNumber: 1, prNumber: null, status: null },
            { itemId: "I_closed", issueNumber: 2, prNumber: null, status: null },
          ] }),
          gatherFacts: async () => new Map([["I_open", UNTOUCHED], ["I_closed", CLOSED_ISSUE]]),
          moveItem: async (args) => { moveCalls.push(args); return { ok: true }; },
          readStatus: async () => null,
        },
      );
      assert.deepEqual(moveCalls.map((c) => [c.item, c.toColumn]), [["I_open", "Backlog"], ["I_closed", "Done"]]);
      assert.equal(result.moved, 2);
      const again = await run({ items: [{ itemId: "I_open", issueNumber: 1, prNumber: null, status: "Backlog" }], facts: [["I_open", UNTOUCHED]], moveCalls: [] });
      assert.equal(again.moved, 0);
    }
  });

  for (const [status, atMove] of [["On hold"], [undefined], [null, null], [null, "In Progress"]]) {
    it(`checks Status by name after 20 other fields before parking (${status} then ${atMove})`, async () => {
      const itemId = "PVTI_1";
      const nodes = Array(20).fill({ field: { name: "Other" } });
      if (status) nodes.push({ field: { name: "Status" }, name: status });
      const payload = itemNodeResponse({ id: itemId, fieldValues: { nodes }, content: { repository: { nameWithOwner: "o/r" } } });
      if (status === undefined) payload.errors = [{ type: "NOT_FOUND", message: "Status unavailable" }];
      const board = new Map();
      const discover = boardRunChild({ board });
      let lookup;
      const result = await main({ repo: "o/r", project: "7" }, {
        env: {},
        listItems: async () => ({ items: [{ itemId, issueNumber: 1, prNumber: null, status: null }] }),
        gatherFacts: async () => new Map([[itemId, UNTOUCHED]]),
        runChild: useGhBridge(async (cmd, args) => {
          const query = args.find((arg) => arg.startsWith("query="));
          if (!query.includes("... on ProjectV2Item {")) return discover(cmd, args);
          if (lookup && atMove) payload.data.node.fieldValueByName = { name: atMove };
          lookup = query;
          return { code: 0, stdout: JSON.stringify(payload), stderr: "" };
        }),
      });
      assert.match(lookup, /fieldValueByName\(name:\s*"Status"\)/);
      assert.deepEqual([...board.values()], atMove === null ? ["Backlog"] : []);
      assert.equal(result.moved, atMove === null ? 1 : 0);
      if (atMove) {
        assert.equal(result.unchanged, 1);
        assert.deepEqual(result.reconciled, []);
      }
      if (status === undefined) assert.match(result.reconciled[0].error, /Status lookup failed/);
      if (status) assert.equal(result.unchanged, 1);
    });
  }

  it("a no-Status card whose re-read shows a Status is not moved; a failed re-read is a fact gap", async () => {
    const items = [{ itemId: "I_open", issueNumber: 1, prNumber: null, status: null }];
    const base = { env: {}, listItems: async () => ({ items }), gatherFacts: async () => new Map([["I_open", UNTOUCHED]]) };
    const moveCalls = [];
    const moveItem = async (a) => { moveCalls.push(a); return { ok: true }; };
    const stale = await main({ repo: "o/r", project: "7" }, { ...base, moveItem, readStatus: async () => "In Progress" });
    assert.equal(stale.moved, 0);
    assert.equal(stale.unchanged, 1);
    assert.equal(moveCalls.length, 0);
    const failed = await main({ repo: "o/r", project: "7" }, { ...base, moveItem, readStatus: async () => { throw new Error("boom"); } });
    assert.equal(failed.moved, 0);
    assert.match(failed.reconciled[0].error, /status re-read failed: boom/);
    assert.equal(moveCalls.length, 0);
  });

  it("Backlog/Next Up untouched: a Next Up item deriving null → no move", async () => {
    const moveCalls = [];
    const result = await run({
      items: [{ itemId: "I_7", issueNumber: 7, prNumber: null, status: "Next Up" }],
      facts: [["I_7", UNTOUCHED]],
      moveCalls,
    });
    assert.equal(result.moved, 0);
    assert.equal(result.unchanged, 1);
    assert.equal(moveCalls.length, 0);
  });

  it("a Next Up item with an open linked PR stays in Next Up", async () => {
    const moveCalls = [];
    const result = await run({
      items: [{ itemId: "I_9", issueNumber: 9, prNumber: null, status: "Next Up" }],
      facts: [["I_9", READY_LINKED_PR]],
      moveCalls,
    });
    assert.equal(result.moved, 0);
    assert.equal(moveCalls.length, 0);
  });

  it("gatherLiveFacts with doneColumn skips a Done-status item but still gathers a non-Done item", async () => {
    const calls = [];
    const runChild = async (cmd, argv) => {
      calls.push({ cmd, argv });
      return { code: 0, stdout: JSON.stringify({ data: { repository: { i2: batchTimeline([]) } } }), stderr: "" };
    };
    useGhBridge(runChild);
    const items = [
      { itemId: "I_done", issueNumber: 1, prNumber: null, status: "Done", contentState: "OPEN" },
      { itemId: "I_backlog", issueNumber: 2, prNumber: null, status: "Backlog", contentState: "OPEN" },
    ];
    const facts = await gatherLiveFacts(items, "o/r", { env: {}, runChild, doneColumn: "Done" });
    assert.equal(facts.has("I_done"), false);
    assert.equal(facts.has("I_backlog"), true);
    // Only the non-Done issue is queried, in one batch call.
    assert.equal(calls.length, 1);
    assert.ok(calls[0].argv.some((a) => a.includes("i2:") && !a.includes("i1:")));
  });

  it("maps contentState to facts: merged PR, closed issue, open issue with an open linked PR", async () => {
    const runChild = useGhBridge(async () => ({
      code: 0,
      stdout: JSON.stringify({ data: { repository: { i3: batchTimeline([crossRef(300)]), i4: batchTimeline([]) } } }),
      stderr: "",
    }));
    const items = [
      { itemId: "P", issueNumber: null, prNumber: 1, status: "Backlog", contentState: "MERGED" },
      { itemId: "C", issueNumber: 2, prNumber: null, status: "Backlog", contentState: "CLOSED" },
      { itemId: "L", issueNumber: 3, prNumber: null, status: "Backlog", contentState: "OPEN" },
      { itemId: "N", issueNumber: 4, prNumber: null, status: "Backlog", contentState: "OPEN" },
    ];
    const facts = await gatherLiveFacts(items, "o/r", { env: {}, runChild });
    assert.deepEqual(facts.get("P"), { itemKind: "pr", issueState: null, prState: "MERGED" });
    assert.deepEqual(facts.get("C"), CLOSED_ISSUE);
    assert.deepEqual(facts.get("L"), OPEN_LINKED_PR_FACTS);
    assert.deepEqual(facts.get("N"), UNTOUCHED);
  });

  it("a PR that only body-mentions a sibling issue does NOT link it (no move)", async () => {
    const runChild = useGhBridge(async () => ({
      code: 0,
      stdout: JSON.stringify({ data: { repository: { i1084: batchTimeline([crossRef(1128, false)]) } } }),
      stderr: "",
    }));
    const items = [{ itemId: "I_B", issueNumber: 1084, prNumber: null, status: "Backlog", contentState: "OPEN" }];
    const facts = await gatherLiveFacts(items, "o/r", { env: {}, runChild });
    assert.deepEqual(facts.get("I_B"), UNTOUCHED);
    const moveCalls = [];
    const result = await run({ items, facts: [...facts], moveCalls });
    assert.equal(result.moved, 0);
    assert.equal(moveCalls.length, 0);
  });

  it("gatherLiveFacts WITHOUT doneColumn gathers a Done-status item (explicit-run recovery)", async () => {
    const runChild = useGhBridge(async () => ({ code: 0, stdout: JSON.stringify({ data: { repository: { i1: batchTimeline([crossRef(5)]) } } }), stderr: "" }));
    const items = [{ itemId: "I_done", issueNumber: 1, prNumber: null, status: "Done", contentState: "OPEN" }];
    const facts = await gatherLiveFacts(items, "o/r", { env: {}, runChild });
    assert.deepEqual(facts.get("I_done"), OPEN_LINKED_PR_FACTS);
  });

  it("a failed batch query or missing contentState is reported as a fact gap and never fails the run", async () => {
    const runChild = useGhBridge(async () => ({ code: 1, stdout: "", stderr: "rate limited" }));
    const items = [
      { itemId: "I_1", issueNumber: 1, prNumber: null, status: "Backlog", contentState: "OPEN" },
      { itemId: "I_2", issueNumber: 2, prNumber: null, status: "Backlog" },
      { itemId: "P_3", issueNumber: null, prNumber: 3, status: "Backlog" },
      { itemId: "I_4", issueNumber: 4, prNumber: null, status: "Backlog", contentState: "CLOSED" },
    ];
    const facts = await gatherLiveFacts(items, "o/r", { env: {}, runChild, cwd: tmp() });
    const moveCalls = [];
    const result = await run({ items, facts: [...facts], moveCalls });
    assert.equal(result.ok, true);
    assert.equal(result.moved, 1);
    const gaps = result.reconciled.filter((e) => e.ok === false);
    assert.deepEqual(gaps.map((g) => g.number).sort(), [1, 2, 3]);
    assert.ok(gaps.every((g) => g.error && !("to" in g)));
    assert.equal(result.unchanged, 0);
  });

  it("a 150-item board makes at most 15 gh calls and no issue view or pr view", async () => {
    const calls = [];
    const board = [];
    for (let n = 1; n <= 144; n++) board.push({ id: `PVTI_${n}`, number: n, typename: "Issue", state: "OPEN" });
    for (let n = 1001; n <= 1006; n++) board.push({ id: `PVTI_${n}`, number: n, typename: "PullRequest", state: "MERGED" });
    const nodes = board.map((b) => ({
      id: b.id,
      fieldValues: { nodes: [{ field: { id: "PVTSSF_status", name: "Status" }, name: "Backlog" }] },
      content: { __typename: b.typename, id: `c${b.number}`, number: b.number, title: "t", url: `https://x/${b.number}`, state: b.state },
    }));
    const runChild = async (cmd, argv) => {
      calls.push(argv);
      const query = argv.find((a) => a.startsWith("query=")) ?? "";
      let payload;
      if (query.includes(": issue(number:")) {
        const repository = {};
        for (let n = 1; n <= 144; n++) if (query.includes(`i${n}: issue(`)) repository[`i${n}`] = batchTimeline(n === 7 ? [crossRef(900)] : n === 120 ? [crossRef(901)] : []);
        payload = { data: { repository } };
      } else if (query.includes("projectsV2")) {
        payload = { data: { user: { projectsV2: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ id: "PVT_1", number: 7, title: "Q", url: "u" }] } } } };
      } else if (query.includes("fields(")) {
        payload = { data: { node: { fields: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ id: "PVTSSF_status", name: "Status", options: [{ id: "o1", name: "Backlog" }, { id: "o2", name: "In Progress" }, { id: "o3", name: "Done" }] }] } } } };
      } else if (query.includes("items(")) {
        payload = { data: { node: { items: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } };
      } else {
        payload = { data: { user: { id: "U_1" } } };
      }
      return { code: 0, stdout: JSON.stringify(payload), stderr: "" };
    };
    useGhBridge(runChild);
    const moveCalls = [];
    const result = await main(
      { repo: "o/r", project: "7" },
      { env: {}, runChild, cwd: tmp(), skipTerminalColumn: true, moveItem: async (a) => { moveCalls.push(a); return { ok: true }; } },
    );
    assert.equal(result.ok, true);
    assert.ok(calls.length <= 15, `made ${calls.length} gh calls`);
    assert.ok(calls.every((argv) => argv[0] !== "issue" && argv[0] !== "pr"));
    // Backlog issues 7 and 120 have idle open PRs and stay; the six merged PR items move to Done.
    assert.equal(moveCalls.length, 6);
  });

  it("resolves .devloops boardTitle when --project is omitted and forwards projectTitle to list/move", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "reconcile-board-"));
    try {
      writeFileSync(path.join(dir, ".devloops"), 'version: 1\ntracker:\n  board:\n    title: "My Board"\n');

      const listArgs = [];
      const moveCalls = [];
      const result = await main(
        { repo: "o/r" }, // no project → must resolve boardTitle from .devloops
        {
          env: {},
          cwd: dir,
          listItems: async (a) => { listArgs.push(a); return { items: [{ itemId: "I_42", issueNumber: 42, prNumber: null, status: "Backlog" }] }; },
          gatherFacts: async () => new Map([["I_42", CLOSED_ISSUE]]),
          moveItem: async (a) => { moveCalls.push(a); return { ok: true }; },
        },
      );

      assert.equal(result.ok, true);
      assert.equal(result.moved, 1);
      assert.equal(listArgs.length, 1);
      assert.equal(listArgs[0].projectTitle, "My Board");
      assert.equal(listArgs[0].project, undefined);
      assert.equal(moveCalls.length, 1);
      assert.equal(moveCalls[0].projectTitle, "My Board");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Regression (#1227): reconcile passes the item's stable node id straight
  // through to the REAL move-queue-item main() (moveItem left undefined here,
  // unlike the mocked-moveItem tests above), so this exercises the actual
  // --item validator end to end against a live-shaped node ID with a hyphen
  // in its base64url payload. Only `gh` (runChild) is mocked, per house seams.
  it("reconcile end-to-end moves an item whose node ID contains a hyphen (real move-queue-item validator)", async () => {
    const hyphenId = "PVTI_lAHOAAT8js4BaBePzgxz5-I";
    const items = [{ itemId: hyphenId, issueNumber: 1196, prNumber: null, status: "Backlog" }];

    const ghResponses = [
      { data: { user: { id: "U_kgDOABC123" } } },
      {
        data: {
          user: {
            projectsV2: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [{ id: "PVT_proj1", number: 7, title: "Dev Loop Queue", url: "https://github.com/users/o/projects/7" }],
            },
          },
        },
      },
      {
        data: {
          node: {
            fields: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [{
                id: "PVTSSF_status",
                name: "Status",
                options: [{ id: "opt-backlog", name: "Backlog" }, { id: "opt-done", name: "Done" }],
              }],
            },
          },
        },
      },
      {
        // Direct item node lookup (`node(id)` as a ProjectV2Item on the project).
        data: {
          node: {
            id: hyphenId,
            isArchived: false,
            project: { id: "PVT_proj1" },
            fieldValueByName: { name: "Backlog" },
            content: { __typename: "Issue", number: 1196, repository: { nameWithOwner: "o/r" } },
          },
        },
      },
      { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: hyphenId } } } },
    ];
    let ghCall = 0;
    const runChild = async (cmd, argv, _env) => {
      if (ghCall >= ghResponses.length) {
        throw new Error(`Unexpected gh call #${ghCall + 1} (only ${ghResponses.length} mocked): ${cmd} ${argv.join(" ")}`);
      }
      const payload = ghResponses[ghCall++];
      return { code: 0, stdout: JSON.stringify(payload), stderr: "" };
    };
    useGhBridge(runChild);

    const result = await main(
      { repo: "o/r", project: "7" },
      {
        env: {},
        runChild,
        listItems: async () => ({ items }),
        gatherFacts: async () => new Map([[hyphenId, CLOSED_ISSUE]]),
        // moveItem intentionally omitted → real move-queue-item main() runs.
      },
    );

    assert.equal(result.ok, true);
    assert.equal(result.moved, 1);
    assert.deepEqual(result.reconciled, [{ number: 1196, from: "Backlog", to: "Done", ok: true }]);
  });

  it("QUEUE-NEXT-UP-OWNERSHIP: a Next Up move of another human's issue is one ok:false row and the next item still moves", async () => {
    const idA = "PVTI_lAHOAAT8js4BaBePzgxz5-A";
    const idB = "PVTI_lAHOAAT8js4BaBePzgxz5-B";
    const items = [
      { itemId: idA, issueNumber: 1, prNumber: null, status: "In Progress" },
      { itemId: idB, issueNumber: 2, prNumber: null, status: "In Progress" },
    ];
    const refinedBody = "## AC / DoD matrix\n| Criterion outcome | Required completion evidence |\n|---|---|\n| the feature works end to end | a focused test proves the feature works |\n\n## Non-goals\n- none";
    const node = (id, number) => ({ node: { id, isArchived: false, project: { id: "PVT_proj1" }, fieldValueByName: { name: "In Progress" }, content: { __typename: "Issue", number, repository: { nameWithOwner: "o/r" } } } });
    const projects = { data: { user: { projectsV2: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ id: "PVT_proj1", number: 7, title: "Dev Loop Queue", url: "https://github.com/users/o/projects/7" }] } } } };
    const fields = { data: { node: { fields: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ id: "PVTSSF_status", name: "Status", options: [{ id: "opt-ip", name: "In Progress" }, { id: "opt-nu", name: "Next Up" }] }] } } } };
    const graphql = [
      { data: { user: { id: "U_1" } } }, projects, fields, { data: node(idA, 1) }, { body: refinedBody },
      { data: { user: { id: "U_1" } } }, projects, fields, { data: node(idB, 2) }, { body: refinedBody },
      { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: idB } } } },
    ];
    const assigneesByIssue = { 1: [{ login: "alice" }], 2: [{ login: "copilot-swe-agent" }] };
    const calls = [];
    let graphqlCall = 0;
    const runChild = async (_cmd, argv) => {
      calls.push(argv);
      if (argv[0] === "issue" && argv[1] === "view") return { code: 0, stdout: JSON.stringify({ assignees: assigneesByIssue[argv[2]] }), stderr: "" };
      if (argv[0] === "api" && argv[1] === "user") return { code: 0, stdout: JSON.stringify({ login: "viewerlogin" }), stderr: "" };
      if (graphqlCall >= graphql.length) throw new Error(`Unexpected gh call: ${argv.join(" ")}`);
      return { code: 0, stdout: JSON.stringify(graphql[graphqlCall++]), stderr: "" };
    };
    useGhBridge(runChild);

    const result = await main(
      { repo: "o/r", project: "7" },
      {
        env: {}, runChild, cwd: tmp(),
        listItems: async () => ({ items }),
        gatherFacts: async () => new Map([[idA, READY_LINKED_PR], [idB, READY_LINKED_PR]]),
      },
    );

    assert.equal(result.moved, 1);
    assert.equal(result.reconciled.length, 2);
    assert.deepEqual({ ...result.reconciled[0], error: undefined }, { number: 1, from: "In Progress", to: "Next Up", ok: false, error: undefined });
    assert.match(result.reconciled[0].error, /QUEUE-NEXT-UP-OWNERSHIP.*alice/u);
    assert.deepEqual(result.reconciled[1], { number: 2, from: "In Progress", to: "Next Up", ok: true });
    assert.equal(calls.some((a) => a[0] === "issue" && a[1] === "edit"), false);
  });

  describe("claim-aware In Progress to Next Up", () => {
    const HOUR = 60 * 60 * 1000;
    const noGh = async () => ({ code: 0, stdout: JSON.stringify({ data: { repository: {} } }), stderr: "" });
    const prItem = (n, status = "In Progress") => ({ itemId: `P_${n}`, issueNumber: null, prNumber: n, status, contentState: "OPEN", url: `https://github.com/O/R/pull/${n}` });
    const claim = (cwd, pr, now) => claimRunnerOwnership({ repo: "o/r", pr, runId: `run-${pr}`, cwd, now });

    async function reconcile(items, cwd, runChild = noGh) {
      const moveCalls = [];
      const result = await main(
        { repo: "o/r", project: "7" },
        { env: {}, runChild, cwd, listItems: async () => ({ items }), moveItem: async (a) => { moveCalls.push(a); return { ok: true }; } },
      );
      return { result, moveCalls };
    }

    it("moves a PR item to Next Up for no record, a stale claim and an exit signal; a live claim stays", async () => {
      const cwd = tmp();
      assert.equal((await claim(cwd, 2, new Date(Date.now() - 3 * HOUR).toISOString())).ok, true);
      assert.equal((await claim(cwd, 3)).ok, true);
      assert.equal((await recordExitSignalForRunner({ repo: "o/r", pr: 3, runId: "run-3", cwd })).ok, true);
      assert.equal((await claim(cwd, 4)).ok, true);
      for (const pr of [2, 3]) {
        const { state } = await loadRunnerCoordinationState({ repo: "o/r", pr, cwd });
        assert.equal(describeRunnerLiveness(state, { maxAgeMs: resolveStaleRunnerMaxAgeMs({}, {}) }).stale, true);
      }
      const { result, moveCalls } = await reconcile([prItem(1), prItem(2), prItem(3), prItem(4)], cwd);
      assert.deepEqual(
        result.reconciled.map((e) => [e.number, e.to, e.ok]),
        [[1, "Next Up", true], [2, "Next Up", true], [3, "Next Up", true]],
      );
      assert.deepEqual(moveCalls.map((c) => c.item), ["P_1", "P_2", "P_3"]);
      assert.equal(result.unchanged, 1);
    });

    it("uses the PR number detectLinkedIssuePrs selects for an In Progress issue item", async () => {
      const cwd = tmp();
      await claim(cwd, 300);
      const runChild = useGhBridge(async () => ({
        code: 0,
        stdout: JSON.stringify({ data: { repository: { i10: batchTimeline([crossRef(300)]), i11: batchTimeline([crossRef(301)]) } } }),
        stderr: "",
      }));
      const items = [
        { itemId: "I_10", issueNumber: 10, prNumber: null, status: "In Progress", contentState: "OPEN", url: "https://github.com/o/r/issues/10" },
        { itemId: "I_11", issueNumber: 11, prNumber: null, status: "In Progress", contentState: "OPEN", url: "https://github.com/o/r/issues/11" },
      ];
      const { result } = await reconcile(items, cwd, runChild);
      // Issue 10 has a live claim on PR 300 and stays; issue 11 has no claim on PR 301.
      assert.deepEqual(result.reconciled, [{ number: 11, from: "In Progress", to: "Next Up", ok: true }]);
    });

    it("one run over a mixed board moves only the merged PR, the closed issue and the stale In Progress issue", async () => {
      const cwd = tmp();
      const runChild = useGhBridge(async () => ({
        code: 0,
        stdout: JSON.stringify({ data: { repository: {
          i3: batchTimeline([crossRef(903)]), i4: batchTimeline([]), i5: batchTimeline([crossRef(905)]), i6: batchTimeline([crossRef(906)]),
        } } }),
        stderr: "",
      }));
      const issue = (n, status, contentState = "OPEN") => ({ itemId: `I_${n}`, issueNumber: n, prNumber: null, status, contentState, url: `https://github.com/o/r/issues/${n}` });
      const items = [
        { itemId: "P_1", issueNumber: null, prNumber: 1, status: "In Progress", contentState: "MERGED" },
        issue(2, "In Progress", "CLOSED"),
        issue(3, "In Progress"),
        issue(4, "In Progress"),
        issue(5, "Backlog"),
        issue(6, "Next Up"),
      ];
      const { result } = await reconcile(items, cwd, runChild);
      assert.deepEqual(
        result.reconciled.map((e) => [e.number, e.to]),
        [[1, "Done"], [2, "Done"], [3, "Next Up"]],
      );
      assert.equal(result.unchanged, 3);
    });

    it("the startup path (skipTerminalColumn) keeps an idle In Progress PR with no claim and still moves a merged PR to Done", async () => {
      const cwd = tmp();
      const items = [prItem(1), { ...prItem(2), contentState: "MERGED" }];
      const moveCalls = [];
      const result = await main(
        { repo: "o/r", project: "7" },
        { env: {}, runChild: noGh, cwd, skipTerminalColumn: true, listItems: async () => ({ items }), moveItem: async (a) => { moveCalls.push(a); return { ok: true }; } },
      );
      assert.deepEqual(result.reconciled.map((e) => [e.number, e.to]), [[2, "Done"]]);
      assert.deepEqual(moveCalls.map((c) => c.item), ["P_2"]);
      assert.equal(result.unchanged, 1);
    });

    it("a missed Done move is repaired: the merged PR card and the closed issue card move to Done under the startup path and an explicit run", async () => {
      for (const skipTerminalColumn of [true, false]) {
        const items = [{ ...prItem(1), contentState: "MERGED" }, { itemId: "I_2", issueNumber: 2, prNumber: null, status: "In Progress", contentState: "CLOSED", url: "https://github.com/o/r/issues/2" }];
        const moveCalls = [];
        const result = await main(
          { repo: "o/r", project: "7" },
          { env: {}, runChild: noGh, cwd: tmp(), skipTerminalColumn, listItems: async () => ({ items }), moveItem: async (a) => { moveCalls.push(a); return { ok: true }; } },
        );
        assert.deepEqual(result.reconciled.map((e) => [e.number, e.to, e.ok]), [[1, "Done", true], [2, "Done", true]]);
        assert.deepEqual(moveCalls.map((c) => c.item), ["P_1", "I_2"]);
      }
    });

    it("moves an idle card in an old-named In Progress column to Next Up", async () => {
      useGhBridge(boardRunChild({ board: new Map(), inProgress: "Doing" }));
      const { result } = await reconcile([prItem(1, "Doing")], tmp());
      assert.deepEqual(result.reconciled, [{ number: 1, from: "Doing", to: "Next Up", ok: true }]);
    });

    it("an unreadable claim record is a fact gap while the other items still move", async () => {
      const cwd = tmp();
      const file = defaultRunnerCoordinationFilePathForTarget({ repo: "o/r", pr: 2 }, cwd);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, "{ not json");
      const { result, moveCalls } = await reconcile([prItem(1), prItem(2)], cwd);
      assert.equal(result.moved, 1);
      assert.equal(moveCalls[0].item, "P_1");
      const gap = result.reconciled.find((e) => e.number === 2);
      assert.equal(gap.ok, false);
      assert.ok(gap.error.length > 0);
      assert.equal("to" in gap, false);
      assert.equal(result.unchanged, 0);
    });

    it("a Backlog card with an unreadable claim record stays unchanged with no gap", async () => {
      const cwd = tmp();
      const file = defaultRunnerCoordinationFilePathForTarget({ repo: "o/r", pr: 2 }, cwd);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, "{ not json");
      const { result, moveCalls } = await reconcile([prItem(2, "Backlog")], cwd);
      assert.deepEqual(result.reconciled, []);
      assert.equal(moveCalls.length, 0);
      assert.equal(result.unchanged, 1);
    });

    it("without an In Progress column no claim is read and an unreadable record is no gap", async () => {
      const cwd = tmp();
      const file = defaultRunnerCoordinationFilePathForTarget({ repo: "o/r", pr: 2 }, cwd);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, "{ not json");
      const facts = (await gatherLiveFacts([prItem(2, "Backlog")], "o/r", { env: {}, runChild: noGh, cwd })).get("P_2");
      assert.equal(facts.liveClaim, undefined);
      assert.equal(facts.gap, undefined);
    });

    it("a no-Status card of this repo gets facts; a draft-issue card and another repo's card get none", async () => {
      const card = (itemId, issueNumber, url) => ({ itemId, issueNumber, prNumber: null, status: null, contentState: "OPEN", url });
      const facts = await gatherLiveFacts([
        card("I_1", 1, "https://github.com/o/r/issues/1"),
        card("D_1", null, null),
        card("I_9", 9, "https://github.com/Other/Repo/issues/9"),
      ], "o/r", { env: {}, runChild: async () => ({ code: 0, stdout: JSON.stringify({ data: { repository: { i1: batchTimeline([]) } } }), stderr: "" }) });
      assert.deepEqual([...facts.keys()], ["I_1"]);
    });

    it("an In Progress PR item from another repository stays in In Progress", async () => {
      const cwd = tmp();
      const other = { ...prItem(9), url: "https://github.com/Other/Repo/pull/9" };
      const { result, moveCalls } = await reconcile([other], cwd);
      assert.deepEqual(result.reconciled, []);
      assert.equal(moveCalls.length, 0);
      assert.equal(result.unchanged, 1);
    });

    it("an In Progress PR item with a null or non-github.com url stays in In Progress", async () => {
      const cwd = tmp();
      for (const url of [null, "", "not-a-url", "https://ghe.example.com/o/r/pull/12"]) {
        const { result, moveCalls } = await reconcile([{ ...prItem(12), url }], cwd);
        assert.deepEqual(result.reconciled, [], String(url));
        assert.equal(moveCalls.length, 0);
      }
      const { result } = await reconcile([{ ...prItem(13), url: "https://github.com/O/R/issues/13" }], cwd);
      assert.deepEqual(result.reconciled.map((e) => [e.number, e.to]), [[13, "Next Up"]]);
    });

    it("a claim taken between gatherFacts and the move keeps the card in In Progress", async () => {
      const cwd = tmp();
      const moveCalls = [];
      const result = await main(
        { repo: "o/r", project: "7" },
        {
          env: {},
          runChild: noGh,
          cwd,
          listItems: async () => ({ items: [prItem(21)] }),
          gatherFacts: async (...a) => {
            const facts = await gatherLiveFacts(...a);
            assert.equal(facts.get("P_21").liveClaim, false);
            await claim(cwd, 21);
            return facts;
          },
          moveItem: async (a) => { moveCalls.push(a); return { ok: true }; },
        },
      );
      assert.equal(moveCalls.length, 0);
      assert.equal(result.moved, 0);
      assert.equal(result.unchanged, 1);
    });

    it("a Next Up move receives cwd so the refinement gate can run", async () => {
      const cwd = tmp();
      const optsSeen = [];
      await main(
        { repo: "o/r", project: "7" },
        {
          env: {},
          runChild: noGh,
          cwd,
          listItems: async () => ({ items: [prItem(22)] }),
          gatherFacts: gatherLiveFacts,
          moveItem: async (a, o) => { optsSeen.push(o); return { ok: true }; },
        },
      );
      assert.equal(optsSeen.length, 1);
      assert.equal(optsSeen[0].cwd, cwd);
    });

    it("a released record on an In Progress PR item moves it to Next Up", async () => {
      const cwd = tmp();
      assert.equal((await claim(cwd, 5)).ok, true);
      assert.equal((await releaseRunnerOwnership({ repo: "o/r", pr: 5, runId: "run-5", cwd })).ok, true);
      const { result } = await reconcile([prItem(5)], cwd);
      assert.deepEqual(result.reconciled, [{ number: 5, from: "In Progress", to: "Next Up", ok: true }]);
    });
  });
});
