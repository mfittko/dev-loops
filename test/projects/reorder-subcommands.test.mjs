import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { classifyQueueExitCode } from "@dev-loops/core/projects/projects-access";
import { main, runCli } from "../../scripts/projects/reorder-queue-item.mts";
import {
  userPayload,
  existingProject,
  itemsByContentResponse as getItemsByContentResponse,
  issueSideItemsResponse,
  itemNodeResponse,
  fieldsResponse,
} from "./_fixtures.mjs";
import { useGhBridge } from "../_helpers.mjs";

// ── Helpers ─────────────────────────────────────────────────────────────

const mockRunChild = (responses) => useGhBridge(ghMock(responses));
function ghMock(responses) {
  let callIndex = 0;
  const calls = [];
  const fn = async (_cmd, args, _env) => {
    calls.push(args);
    if (callIndex >= responses.length) {
      throw new Error("Unexpected gh call #" + (callIndex + 1) + " (only " + responses.length + " mocked)");
    }
    const resp = responses[callIndex++];
    if (resp.error) {
      return { code: 1, stdout: "", stderr: resp.error };
    }
    return { code: 0, stdout: JSON.stringify(resp.payload), stderr: "" };
  };
  fn.calls = calls;
  return fn;
}

function extractGraphqlInput(args) {
  const vars = {};
  for (const arg of args) {
    if (typeof arg === "string") {
      const eq = arg.indexOf("=");
      if (eq > 0 && !arg.startsWith("query=")) {
        const key = arg.slice(0, eq);
        const value = arg.slice(eq + 1);
        vars[key] = value;
      }
    }
  }
  return Object.keys(vars).length > 0 ? vars : null;
}

function countMutations(calls) {
  return calls.filter((args) =>
    args.some((a) => typeof a === "string" && a.startsWith("query=") && a.includes("mutation")),
  ).length;
}

// ── Fixtures ────────────────────────────────────────────────────────────
// Shared shapes come from ./_fixtures.mjs; suite-specific fixtures stay local.

function listUserProjectsResponse(projects) {
  return {
    data: {
      user: {
        projectsV2: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: projects,
        },
      },
    },
  };
}

const EXISTING_PROJECT = existingProject();

function makeItemContent(ref, typename, repo) {
  return {
    __typename: typename || "Issue",
    number: ref,
    repository: { nameWithOwner: repo || "mfittko/dev-loops" },
  };
}

function makeItemNode(itemId, ref, typename, status) {
  return {
    id: itemId,
    fieldValues: {
      nodes: [
        {
          field: { id: "PVTSSF_status", name: "Status" },
          name: status || "Backlog",
        },
      ],
    },
    content: makeItemContent(ref, typename),
  };
}

function updatePositionResponse() {
  return {
    data: { updateProjectV2ItemPosition: { clientMutationId: null } },
  };
}

// Each ref resolves through its own issue-side lookup (number) or node lookup
// (item id); the board listing is read only for the before/after snapshot.
const onIssueSide = (node) => ({ payload: issueSideItemsResponse([node]) });

// ── move-to-top subcommand ────────────────────────────────────────────────

describe("reorder — move-to-top subcommand", () => {
  it("moves an item to top via positional ref and reports diff", async () => {
    const items = [
      makeItemNode("PVTI_a", 625, "Issue", "Next Up"),
      makeItemNode("PVTI_b", 630, "Issue", "Next Up"),
    ];
    const responses = [
      { payload: userPayload() },
      { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
      onIssueSide(items[1]), // resolve 630
      { payload: getItemsByContentResponse(items) }, // before snapshot
      { payload: updatePositionResponse() },
      { payload: getItemsByContentResponse([items[1], items[0]]) }, // after-order snapshot
    ];
    const runChild = mockRunChild(responses);

    const result = await main(
      { _subcommand: "move-to-top", _positional: ["630"], repo: "mfittko/dev-loops", project: "1" },
      { runChild },
    );

    assert.ok(result.ok);
    assert.strictEqual(result.item.itemId, "PVTI_b");
    assert.strictEqual(result.item.issueNumber, 630);
    assert.strictEqual(result.item.position, "top");
    assert.ok(Array.isArray(result.before), "before order present");
    assert.ok(Array.isArray(result.after), "after order present");
    assert.deepStrictEqual(result.before.map((x) => x.itemId), ["PVTI_a", "PVTI_b"]);
    assert.deepStrictEqual(result.after.map((x) => x.itemId), ["PVTI_b", "PVTI_a"]);
  });
});

// ── move-after subcommand ─────────────────────────────────────────────────

describe("reorder — move-after subcommand", () => {
  it("moves item after another via two positional refs", async () => {
    const items = [
      makeItemNode("PVTI_630", 630, "Issue", "Next Up"),
      makeItemNode("PVTI_625", 625, "Issue", "Next Up"),
    ];
    const responses = [
      { payload: userPayload() },
      { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
      onIssueSide(items[0]), // resolve 630
      onIssueSide(items[1]), // resolve 625
      { payload: getItemsByContentResponse(items) }, // before snapshot
      { payload: updatePositionResponse() },
      { payload: getItemsByContentResponse([items[1], items[0]]) }, // after snapshot
    ];
    const runChild = mockRunChild(responses);

    let capturedInput = null;
    const wrapped = async (cmd, args, env) => {
      const r = await runChild(cmd, args, env);
      if (args.some((a) => typeof a === "string" && a.includes("mutation"))) {
        capturedInput = extractGraphqlInput(args);
      }
      return r;
    };
    wrapped.calls = runChild.calls;

    const result = await main(
      { _subcommand: "move-after", _positional: ["630", "625"], repo: "mfittko/dev-loops", project: "1" },
      { runChild: useGhBridge(wrapped) },
    );

    assert.ok(result.ok);
    assert.strictEqual(result.item.position, "after");
    assert.strictEqual(result.after_ref.itemId, "PVTI_625");
    assert.strictEqual(capturedInput.itemId, "PVTI_630");
    assert.strictEqual(capturedInput.afterId, "PVTI_625");
  });
});

// ── order subcommand ──────────────────────────────────────────────────────

describe("reorder — order subcommand", () => {
  it("sets explicit ordering for a sequence with chained mutations", async () => {
    const items = [
      makeItemNode("PVTI_1", 101, "Issue", "Next Up"),
      makeItemNode("PVTI_2", 102, "Issue", "Next Up"),
      makeItemNode("PVTI_3", 103, "Issue", "Next Up"),
    ];
    // order 103 101 102: resolve 3 refs, before snapshot, 3 mutations, after snapshot
    const responses = [
      { payload: userPayload() },
      { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
      onIssueSide(items[2]),
      onIssueSide(items[0]),
      onIssueSide(items[1]),
      { payload: getItemsByContentResponse(items) }, // before snapshot
      { payload: updatePositionResponse() }, // 103 -> top
      { payload: updatePositionResponse() }, // 101 -> after 103
      { payload: updatePositionResponse() }, // 102 -> after 101
      { payload: getItemsByContentResponse([items[2], items[0], items[1]]) }, // after snapshot
    ];
    const runChild = mockRunChild(responses);

    const result = await main(
      { _subcommand: "order", _positional: ["103", "101", "102"], repo: "mfittko/dev-loops", project: "1" },
      { runChild },
    );

    assert.ok(result.ok);
    assert.strictEqual(result.moves.length, 3);
    assert.strictEqual(result.moves[0].position, "top");
    assert.strictEqual(result.moves[1].position, "after");
    assert.strictEqual(result.moves[2].position, "after");
    assert.strictEqual(countMutations(runChild.calls), 3);
    assert.deepStrictEqual(result.after.map((x) => x.itemId), ["PVTI_3", "PVTI_1", "PVTI_2"]);
  });

  it("fails closed when refs span different Status columns (no mutation)", async () => {
    const items = [
      makeItemNode("PVTI_1", 101, "Issue", "Next Up"),
      makeItemNode("PVTI_2", 102, "Issue", "In Progress"), // different column
    ];
    const responses = [
      { payload: userPayload() },
      { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
      onIssueSide(items[0]),
      onIssueSide(items[1]),
    ];
    const runChild = mockRunChild(responses);

    await assert.rejects(
      () => main({ _subcommand: "order", _positional: ["101", "102"], repo: "mfittko/dev-loops", project: "1" }, { runChild }),
      (err) => err.code === "INVALID_MIXED_STATUS" && classifyQueueExitCode(err) === 1 && /same Status column/.test(err.message),
    );
    assert.strictEqual(countMutations(runChild.calls), 0, "no mutation on a mixed-status plan");
  });
});

describe("reorder — order partial-failure recovery", () => {
  it("reports how many moves were applied when a mid-sequence mutation fails", async () => {
    const items = [
      makeItemNode("PVTI_1", 101, "Issue", "Next Up"),
      makeItemNode("PVTI_2", 102, "Issue", "Next Up"),
      makeItemNode("PVTI_3", 103, "Issue", "Next Up"),
    ];
    // order 103 101 102: resolve 3 refs, before snapshot, mutation 1 ok, mutation 2 fails
    const responses = [
      { payload: userPayload() },
      { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
      onIssueSide(items[2]),
      onIssueSide(items[0]),
      onIssueSide(items[1]),
      { payload: getItemsByContentResponse(items) }, // before snapshot
      { payload: updatePositionResponse() }, // move 1 ok
      { error: "boom" }, // move 2 fails
    ];
    const runChild = mockRunChild(responses);

    await assert.rejects(
      () => main(
        { _subcommand: "order", _positional: ["103", "101", "102"], repo: "mfittko/dev-loops", project: "1" },
        { runChild },
      ),
      (err) => {
        assert.strictEqual(err.appliedMoves, 1);
        assert.strictEqual(err.totalMoves, 3);
        assert.match(err.message, /order partially applied: 1 of 3/);
        assert.match(err.message, /re-run the same order command/);
        return true;
      },
    );
  });
});

// ── --dry-run ─────────────────────────────────────────────────────────────

describe("reorder — --dry-run", () => {
  it("prints intended mutations without executing them (move-to-top)", async () => {
    const items = [makeItemNode("PVTI_b", 630, "Issue", "Next Up")];
    const responses = [
      { payload: userPayload() },
      { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
      onIssueSide(items[0]),
      { payload: getItemsByContentResponse(items) }, // before snapshot
    ];
    const runChild = mockRunChild(responses);

    const result = await main(
      { _subcommand: "move-to-top", _positional: ["630"], repo: "mfittko/dev-loops", project: "1", dryRun: true },
      { runChild },
    );

    assert.ok(result.ok);
    assert.strictEqual(result.dryRun, true);
    assert.ok(Array.isArray(result.mutations));
    assert.strictEqual(result.mutations.length, 1);
    assert.ok(result.mutations[0].query.includes("updateProjectV2ItemPosition"));
    assert.strictEqual(result.mutations[0].variables.itemId, "PVTI_b");
    assert.ok(Array.isArray(result.before), "before snapshot present in dry-run");
    // No mutation gh calls were made
    assert.strictEqual(countMutations(runChild.calls), 0);
  });

  it("prints all chained mutations for order without executing", async () => {
    const items = [
      makeItemNode("PVTI_1", 101, "Issue", "Next Up"),
      makeItemNode("PVTI_2", 102, "Issue", "Next Up"),
    ];
    const responses = [
      { payload: userPayload() },
      { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
      onIssueSide(items[1]),
      onIssueSide(items[0]),
      { payload: getItemsByContentResponse(items) }, // before snapshot
    ];
    const runChild = mockRunChild(responses);

    const result = await main(
      { _subcommand: "order", _positional: ["102", "101"], repo: "mfittko/dev-loops", project: "1", dryRun: true },
      { runChild },
    );

    assert.strictEqual(result.dryRun, true);
    assert.strictEqual(result.mutations.length, 2);
    assert.strictEqual(result.mutations[0].variables.afterId ?? null, null);
    assert.strictEqual(result.mutations[1].variables.afterId, "PVTI_2");
    assert.strictEqual(countMutations(runChild.calls), 0);
  });
});

// ── legacy flag form ──────────────────────────────────────────────────────

describe("reorder — legacy flag form", () => {
  it("rejects a stray positional argument (fail closed)", async () => {
    const runChild = mockRunChild([]); // should never reach a gh call
    await assert.rejects(
      () => main(
        { _positional: ["630"], repo: "mfittko/dev-loops", project: "1", item: "630" },
        { runChild },
      ),
      (err) => err.code === "INVALID_ARGS" && /Unexpected argument: 630/.test(err.message),
    );
  });

  it("includes a before snapshot in --dry-run output (parity with subcommands)", async () => {
    const items = [makeItemNode("PVTI_b", 630, "Issue", "Next Up")];
    const responses = [
      { payload: userPayload() },
      { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
      onIssueSide(items[0]),
      { payload: getItemsByContentResponse(items) }, // before snapshot
    ];
    const runChild = mockRunChild(responses);

    const result = await main(
      { _positional: [], repo: "mfittko/dev-loops", project: "1", item: "630", dryRun: true },
      { runChild },
    );

    assert.ok(result.ok);
    assert.strictEqual(result.dryRun, true);
    assert.strictEqual(result.mutations.length, 1);
    assert.strictEqual(result.mutations[0].variables.itemId, "PVTI_b");
    assert.deepStrictEqual(result.before, [
      { itemId: "PVTI_b", issueNumber: 630, prNumber: null, status: "Next Up" },
    ]);
    // owner, projects, one item lookup, one snapshot listing.
    assert.strictEqual(
      runChild.calls.filter((args) => args.some((a) => typeof a === "string" && a.startsWith("query="))).length,
      4,
    );
    assert.strictEqual(countMutations(runChild.calls), 0);
  });
});

// ── issue vs PR ref ───────────────────────────────────────────────────────

describe("reorder — issue and PR refs", () => {
  it("resolves a PR item ref for move-to-top", async () => {
    const items = [makeItemNode("PVTI_pr", 88, "PullRequest", "Next Up")];
    const responses = [
      { payload: userPayload() },
      { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
      onIssueSide(items[0]),
      { payload: getItemsByContentResponse(items) }, // before snapshot
      { payload: updatePositionResponse() },
      { payload: getItemsByContentResponse(items) }, // after snapshot
    ];
    const runChild = mockRunChild(responses);

    const result = await main(
      { _subcommand: "move-to-top", _positional: ["88"], repo: "mfittko/dev-loops", project: "1" },
      { runChild },
    );

    assert.ok(result.ok);
    assert.strictEqual(result.item.prNumber, 88);
    assert.strictEqual(result.item.issueNumber, null);
  });
});

// ── items the lagging board listing omits ─────────────────────────────────

describe("reorder — items missing from the board listing", () => {
  // GitHub's ProjectV2.items listing can lag by hours and omit newly added
  // items. Every listing fixture below is empty while the issue-side lookup
  // returns the items, so each form must succeed without the listing.
  const newA = makeItemNode("PVTI_newA", 2392, "Issue", "Backlog");
  const newB = makeItemNode("PVTI_newB", 2397, "Issue", "Backlog");
  const emptyListing = { payload: getItemsByContentResponse([]) };
  const base = [{ payload: userPayload() }, { payload: listUserProjectsResponse([EXISTING_PROJECT]) }];

  it("move-to-top succeeds", async () => {
    const runChild = mockRunChild([
      ...base, onIssueSide(newA), emptyListing, { payload: updatePositionResponse() }, emptyListing,
    ]);
    const result = await main(
      { _subcommand: "move-to-top", _positional: ["2392"], repo: "mfittko/dev-loops", project: "1" },
      { runChild },
    );
    assert.strictEqual(result.item.itemId, "PVTI_newA");
    assert.strictEqual(result.item.position, "top");
    assert.strictEqual(countMutations(runChild.calls), 1);
  });

  it("move-after succeeds with item and after-ref only on the issue side", async () => {
    const runChild = mockRunChild([
      ...base, onIssueSide(newA), onIssueSide(newB), emptyListing, { payload: updatePositionResponse() }, emptyListing,
    ]);
    const result = await main(
      { _subcommand: "move-after", _positional: ["2392", "2397"], repo: "mfittko/dev-loops", project: "1" },
      { runChild },
    );
    assert.strictEqual(result.item.itemId, "PVTI_newA");
    assert.strictEqual(result.after_ref.itemId, "PVTI_newB");
  });

  it("order succeeds", async () => {
    const runChild = mockRunChild([
      ...base, onIssueSide(newB), onIssueSide(newA), emptyListing,
      { payload: updatePositionResponse() }, { payload: updatePositionResponse() }, emptyListing,
    ]);
    const result = await main(
      { _subcommand: "order", _positional: ["2397", "2392"], repo: "mfittko/dev-loops", project: "1" },
      { runChild },
    );
    assert.deepStrictEqual(result.moves.map((m) => [m.itemId, m.afterId]), [
      ["PVTI_newB", null],
      ["PVTI_newA", "PVTI_newB"],
    ]);
    assert.strictEqual(countMutations(runChild.calls), 2);
  });

  it("flag form --item with --after node ID succeeds", async () => {
    const runChild = mockRunChild([
      ...base, onIssueSide(newA), { payload: itemNodeResponse(newB) }, emptyListing, { payload: updatePositionResponse() }, emptyListing,
    ]);
    const result = await main(
      { _positional: [], repo: "mfittko/dev-loops", project: "1", item: "2392", after: "PVTI_newB" },
      { runChild },
    );
    assert.strictEqual(result.item.itemId, "PVTI_newA");
    assert.strictEqual(result.after_ref.itemId, "PVTI_newB");
  });
});

// ── cross-project / not found error ───────────────────────────────────────

describe("reorder — cross-project error", () => {
  it("returns clear ITEM_NOT_FOUND when the issue is only on another project", async () => {
    const responses = [
      { payload: userPayload() },
      { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
      { payload: issueSideItemsResponse([makeItemNode("PVTI_other", 630, "Issue", "Next Up")], "PVT_other") },
    ];
    const runChild = mockRunChild(responses);

    await assert.rejects(
      () => main(
        { _subcommand: "move-to-top", _positional: ["630"], repo: "mfittko/dev-loops", project: "1" },
        { runChild },
      ),
      (err) => err.code === "ITEM_NOT_FOUND" && /not found in project/.test(err.message),
    );
  });

  it("fails closed when an item NODE ID ref belongs to another repo", async () => {
    // The item id exists on the board but its content is in a different repo.
    const node = makeItemNode("PVTI_other", 630, "Issue", "Next Up");
    node.content.repository.nameWithOwner = "other/repo";
    const responses = [
      { payload: userPayload() },
      { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
      { payload: itemNodeResponse(node) },
    ];
    const runChild = mockRunChild(responses);

    await assert.rejects(
      () => main(
        { _subcommand: "move-to-top", _positional: ["PVTI_other"], repo: "mfittko/dev-loops", project: "1" },
        { runChild },
      ),
      (err) => err.code === "ITEM_NOT_FOUND" && /is for repo "other\/repo"/.test(err.message),
    );
  });

  it("fails closed when an --item NODE ID belongs to another project", async () => {
    const responses = [
      { payload: userPayload() },
      { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
      { payload: itemNodeResponse(makeItemNode("PVTI_other", 630, "Issue", "Next Up"), "PVT_other") },
    ];
    const runChild = mockRunChild(responses);

    await assert.rejects(
      () => main(
        { _positional: [], repo: "mfittko/dev-loops", project: "1", item: "PVTI_other" },
        { runChild },
      ),
      (err) => err.code === "ITEM_NOT_FOUND" && /belongs to project "PVT_other"/.test(err.message),
    );
    assert.strictEqual(countMutations(runChild.calls), 0);
  });
});

// ── by-priority subcommand (QUEUE-NEXT-UP-PRIORITY-ORDER) ─────────────────
// `queue reorder by-priority` sorts the Next Up column of --repo by priority
// rank, ties keep their current order, writes only when the column is out
// of order.

const BY_PRIORITY_ISOLATED_CWD = mkdtempSync(nodePath.join(tmpdir(), "reorder-by-priority-isolated-"));

async function withTempDevloops(contents, fn) {
  const dir = mkdtempSync(nodePath.join(tmpdir(), "reorder-by-priority-tmpcwd-"));
  try {
    if (contents !== null) writeFileSync(nodePath.join(dir, ".devloops"), contents, "utf-8");
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// A board item fixture: { itemId, issueNumber|prNumber, status, labels: [...], repo }.
// `executeByPriority` re-resolves every desired item by issue/PR NUMBER (never
// node ID) before writing, so this mock answers both
// the whole-board listing query (fieldValues shape) and the per-item
// `issueOrPullRequest(number:...)` ref-resolution query (fieldValueByName
// shape) from the same fixtures.
const byPriorityRunChild = (options) => useGhBridge(ghByPriority(options));
function ghByPriority({ items = [], mutationFailOn = null, refStatusOverrides = {}, columns = ["Backlog", "Next Up", "In Progress", "Done"] } = {}) {
  let mutationCount = 0;
  const nodes = items.map((it) => ({
    id: it.itemId,
    fieldValues: { nodes: [{ field: { name: "Status" }, name: it.status ?? "Next Up" }] },
    content: {
      __typename: it.prNumber != null ? "PullRequest" : "Issue",
      number: it.prNumber ?? it.issueNumber,
      repository: { nameWithOwner: it.repo ?? "o/r" },
      labels: { nodes: (it.labels ?? []).map((name) => ({ name })) },
    },
  }));
  const extractVars = (argv) => {
    const vars = {};
    for (const arg of argv) {
      if (typeof arg !== "string" || arg.startsWith("query=")) continue;
      const eq = arg.indexOf("=");
      if (eq > 0) vars[arg.slice(0, eq)] = arg.slice(eq + 1);
    }
    return vars;
  };
  return async (_cmd, argv) => {
    const query = argv.find((a) => a.startsWith("query=")) ?? "";
    const json = (data) => ({ code: 0, stdout: JSON.stringify({ data }), stderr: "" });
    if (query.includes("projectsV2(first")) {
      return json({ user: { projectsV2: { nodes: [{ id: "P_1", number: 7, title: "Board" }], pageInfo: { hasNextPage: false, endCursor: null } } } });
    }
    if (query.includes("user(login")) return json({ user: { id: "U_1" } });
    if (query.includes("fields(first")) {
      return json(fieldsResponse([{ id: "F_1", name: "Status", options: columns.map((name, i) => ({ id: `opt${i}`, name })) }]).data);
    }
    if (query.includes("updateProjectV2ItemPosition")) {
      mutationCount += 1;
      if (mutationFailOn != null && mutationCount === mutationFailOn) {
        return { code: 1, stdout: "", stderr: "boom: API unreachable" };
      }
      return json({ updateProjectV2ItemPosition: { clientMutationId: null } });
    }
    if (query.includes("issueOrPullRequest(number")) {
      const num = Number(extractVars(argv).number);
      const match = items.find((it) => (it.prNumber ?? it.issueNumber) === num);
      const refNodes = match
        ? [{
            id: match.itemId,
            isArchived: false,
            project: { id: "P_1" },
            fieldValueByName: { name: refStatusOverrides[match.itemId] ?? match.status ?? "Next Up" },
            content: {
              __typename: match.prNumber != null ? "PullRequest" : "Issue",
              number: match.prNumber ?? match.issueNumber,
              repository: { nameWithOwner: match.repo ?? "o/r" },
              labels: { nodes: (match.labels ?? []).map((name) => ({ name })) },
            },
          }]
        : [];
      return json({ repository: { issueOrPullRequest: { projectItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: refNodes } } } });
    }
    return json({ node: { items: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } } });
  };
}

function runByPriority(child, extra = {}, cwd = BY_PRIORITY_ISOLATED_CWD) {
  return main({ _subcommand: "by-priority", _positional: [], repo: "o/r", project: "7", ...extra }, { runChild: child, cwd });
}

async function runReorderCliCaptured(argv, child, cwd = BY_PRIORITY_ISOLATED_CWD) {
  let out = "";
  let err = "";
  process.exitCode = 0;
  await runCli(argv, {
    stdout: { write: (s) => { out += s; } },
    stderr: { write: (s) => { err += s; } },
    runChild: child,
    cwd,
  });
  const code = process.exitCode;
  process.exitCode = 0;
  return { code, out, err };
}

describe("queue reorder by-priority — sort (#4484)", () => {
  it("a card relabeled to a higher priority moves up", async () => {
    const items = [
      { itemId: "I1", issueNumber: 1, labels: ["prio:1"] },
      { itemId: "I2", issueNumber: 2, labels: ["prio:0"] }, // relabeled up, was below I1
    ];
    const r = await runByPriority(byPriorityRunChild({ items }));
    assert.ok(r.ok);
    assert.deepEqual(r.moves.map((m) => m.itemId), ["I2", "I1"]);
  });

  it("a card relabeled to a lower priority moves down", async () => {
    const items = [
      { itemId: "I1", issueNumber: 1, labels: ["prio:3"] }, // relabeled down
      { itemId: "I2", issueNumber: 2, labels: ["prio:0"] },
    ];
    const r = await runByPriority(byPriorityRunChild({ items }));
    assert.ok(r.ok);
    assert.deepEqual(r.moves.map((m) => m.itemId), ["I2", "I1"]);
  });

  it("two cards of equal rank keep their current relative order", async () => {
    const items = [
      { itemId: "I1", issueNumber: 1, labels: ["prio:1"] },
      { itemId: "I2", issueNumber: 2, labels: ["prio:1"] },
      { itemId: "I3", issueNumber: 3, labels: ["prio:0"] },
    ];
    const r = await runByPriority(byPriorityRunChild({ items }));
    assert.ok(r.ok);
    assert.deepEqual(r.moves.map((m) => m.itemId), ["I3", "I1", "I2"]);
  });

  it("a card with no priority label sorts last", async () => {
    const items = [
      { itemId: "I1", issueNumber: 1, labels: [] },
      { itemId: "I2", issueNumber: 2, labels: ["prio:0"] },
    ];
    const r = await runByPriority(byPriorityRunChild({ items }));
    assert.ok(r.ok);
    assert.deepEqual(r.moves.map((m) => m.itemId), ["I2", "I1"]);
  });

  it("custom priority labels from .devloops `priorities` are honored", async () => {
    await withTempDevloops("priorities:\n  P0: urgent\n  P1: soon\n", async (cwd) => {
      const items = [
        { itemId: "I1", issueNumber: 1, labels: ["soon"] },
        { itemId: "I2", issueNumber: 2, labels: ["urgent"] },
      ];
      const r = await runByPriority(byPriorityRunChild({ items }), {}, cwd);
      assert.ok(r.ok);
      assert.deepEqual(r.moves.map((m) => m.itemId), ["I2", "I1"]);
    });
  });

  it("ignores cards of another Status column and another repository", async () => {
    const items = [
      { itemId: "I1", issueNumber: 1, labels: ["prio:1"] },
      { itemId: "I2", issueNumber: 2, labels: ["prio:0"] },
      { itemId: "I3", issueNumber: 3, labels: ["prio:0"], status: "Backlog" },
      { itemId: "I4", issueNumber: 4, labels: ["prio:0"], repo: "other/repo" },
    ];
    const r = await runByPriority(byPriorityRunChild({ items }));
    assert.ok(r.ok);
    assert.deepEqual(r.moves.map((m) => m.itemId), ["I2", "I1"]);
  });

  for (const [title, columns, status, nextUp, sorts] of [
    ["Next Up", ["Next Up"], "Next Up", null, true],
    ["Ready on a board without Next Up", ["Ready"], "Ready", null, true],
    ["Queue with next_up: Queue", ["Queue", "Ready"], "Queue", "Queue", true],
    ["Ready on a board that also holds Next Up", ["Next Up", "Ready"], "Ready", null, false],
    ["Backlog", ["Backlog", "Next Up"], "Backlog", null, false],
  ]) {
    it(`${sorts ? "sorts" : "does not sort"} cards in ${title}`, async () => {
      const items = [
        { itemId: "I1", issueNumber: 1, labels: ["prio:1"], status },
        { itemId: "I2", issueNumber: 2, labels: ["prio:0"], status },
      ];
      await withTempDevloops(nextUp ? `version: 1\nqueue:\n  statusColumns:\n    next_up: ${nextUp}\n` : null, async (cwd) => {
        const r = await runByPriority(byPriorityRunChild({ items, columns }), {}, cwd);
        assert.deepEqual(r.moves.map((m) => m.itemId), sorts ? ["I2", "I1"] : []);
      });
    });
  }

  it("a board without a Next Up column fails with COLUMN_NOT_FOUND", async () => {
    await assert.rejects(runByPriority(byPriorityRunChild({ columns: ["Backlog"] })), { code: "COLUMN_NOT_FOUND" });
  });

  it("matches --repo case-insensitively in before/after/dry-run-before", async () => {
    const items = [
      { itemId: "I1", issueNumber: 1, labels: ["prio:1"], repo: "O/R" },
      { itemId: "I2", issueNumber: 2, labels: ["prio:0"], repo: "O/R" },
    ];
    const r = await runByPriority(byPriorityRunChild({ items }));
    assert.ok(r.ok);
    assert.deepEqual(r.before.map((it) => it.itemId), ["I1", "I2"]);
    assert.deepEqual(r.moves.map((m) => m.itemId), ["I2", "I1"]);

    const dry = await runByPriority(byPriorityRunChild({ items }), { dryRun: true });
    assert.ok(dry.ok);
    assert.deepEqual(dry.before.map((it) => it.itemId), ["I1", "I2"]);
  });

  it("an empty Next Up column succeeds with no write", async () => {
    const r = await runByPriority(byPriorityRunChild({ items: [] }));
    assert.deepEqual(r, { ok: true, moves: [], before: [], after: [] });
  });

  it("a column already in order succeeds with no write", async () => {
    const items = [
      { itemId: "I1", issueNumber: 1, labels: ["prio:0"] },
      { itemId: "I2", issueNumber: 2, labels: ["prio:1"] },
    ];
    const r = await runByPriority(byPriorityRunChild({ items }));
    assert.ok(r.ok);
    assert.deepEqual(r.moves, []);
  });

  it("a column already in order with --dry-run reports the no-op explicitly", async () => {
    const items = [
      { itemId: "I1", issueNumber: 1, labels: ["prio:0"] },
      { itemId: "I2", issueNumber: 2, labels: ["prio:1"] },
    ];
    const r = await runByPriority(byPriorityRunChild({ items }), { dryRun: true });
    assert.deepEqual(r, { ok: true, dryRun: true, mutations: [], before: r.before });
    assert.deepEqual(r.before.map((it) => it.itemId), ["I1", "I2"]);
  });

  it("a card that leaves Next Up before the per-item lookup trips the mixed-column guard: exit 1, zero mutations", async () => {
    const items = [
      { itemId: "I1", issueNumber: 1, labels: ["prio:1"] },
      { itemId: "I2", issueNumber: 2, labels: ["prio:0"] },
    ];
    // The board scan still sees I1 in Next Up, but by the time by-priority
    // re-resolves it by number it has moved to another column — the shared
    // mixed-Status-column guard in executeReorder must still fire before any
    // write.
    let mutationCalls = 0;
    const child = byPriorityRunChild({ items, refStatusOverrides: { I1: "In Progress" } });
    const counting = async (...a) => {
      const q = a[1].find((x) => x.startsWith("query=")) ?? "";
      if (q.includes("updateProjectV2ItemPosition")) mutationCalls += 1;
      return child(...a);
    };
    const { code, err } = await runReorderCliCaptured(
      ["by-priority", "--repo", "o/r", "--project", "7"],
      counting,
    );
    assert.equal(code, 1);
    const parsed = JSON.parse(err);
    assert.equal(parsed.code, "INVALID_MIXED_STATUS");
    assert.equal(mutationCalls, 0);
  });

  it("a second run after a completed sort records zero position mutations", async () => {
    const outOfOrder = [
      { itemId: "I1", issueNumber: 1, labels: ["prio:1"] },
      { itemId: "I2", issueNumber: 2, labels: ["prio:0"] },
    ];
    const first = await runByPriority(byPriorityRunChild({ items: outOfOrder }));
    assert.ok(first.ok);
    assert.equal(first.moves.length, 2);
    // Re-run against the board already in the sorted order.
    const sorted = [
      { itemId: "I2", issueNumber: 2, labels: ["prio:0"] },
      { itemId: "I1", issueNumber: 1, labels: ["prio:1"] },
    ];
    const second = await runByPriority(byPriorityRunChild({ items: sorted }));
    assert.deepEqual(second.moves, []);
  });

  it("--dry-run writes nothing", async () => {
    const items = [
      { itemId: "I1", issueNumber: 1, labels: ["prio:1"] },
      { itemId: "I2", issueNumber: 2, labels: ["prio:0"] },
    ];
    let mutationCalls = 0;
    const child = byPriorityRunChild({ items });
    const counting = async (...a) => {
      const q = a[1].find((x) => x.startsWith("query=")) ?? "";
      if (q.includes("updateProjectV2ItemPosition")) mutationCalls += 1;
      return child(...a);
    };
    const r = await runByPriority(counting, { dryRun: true });
    assert.ok(r.ok);
    assert.equal(r.dryRun, true);
    assert.equal(mutationCalls, 0);
    assert.equal(r.mutations.length, 2);
  });

  it("an extra positional argument exits 1", async () => {
    const { code, err } = await runReorderCliCaptured(["by-priority", "123", "--repo", "o/r", "--project", "7"], byPriorityRunChild({ items: [] }));
    assert.equal(code, 1);
    assert.match(err, /takes no <ref> arguments/);
  });

  it("--help describes by-priority", async () => {
    const { code, out } = await runReorderCliCaptured(["--help"], byPriorityRunChild());
    assert.ok(!code);
    assert.match(out, /by-priority/);
  });
});

describe("queue reorder by-priority — fail-closed config (#4484)", () => {
  for (const withProject of [true, false]) {
    it(`a malformed .devloops stops with exit 2 and no write${withProject ? " (--project set)" : " (no --project)"}`, async () => {
      await withTempDevloops("queue: renamed\n- broken\n", async (cwd) => {
        let mutationCalls = 0;
        const child = byPriorityRunChild({ items: [{ itemId: "I1", issueNumber: 1, labels: [] }] });
        const counting = async (...a) => {
          const q = a[1].find((x) => x.startsWith("query=")) ?? "";
          if (q.includes("updateProjectV2ItemPosition")) mutationCalls += 1;
          return child(...a);
        };
        const argv = withProject ? ["by-priority", "--repo", "o/r", "--project", "7"] : ["by-priority", "--repo", "o/r"];
        const { code, err } = await runReorderCliCaptured(argv, counting, cwd);
        assert.equal(code, 2);
        const parsed = JSON.parse(err);
        assert.equal(parsed.code, "CONFIG_ERROR");
        assert.equal(mutationCalls, 0);
      });
    });

    it(`a malformed priorities key stops with exit 2 and no write${withProject ? " (--project set)" : " (no --project)"}`, async () => {
      await withTempDevloops("priorities:\n  P0: 123\n", async (cwd) => {
        let mutationCalls = 0;
        const child = byPriorityRunChild({ items: [{ itemId: "I1", issueNumber: 1, labels: [] }] });
        const counting = async (...a) => {
          const q = a[1].find((x) => x.startsWith("query=")) ?? "";
          if (q.includes("updateProjectV2ItemPosition")) mutationCalls += 1;
          return child(...a);
        };
        const argv = withProject ? ["by-priority", "--repo", "o/r", "--project", "7"] : ["by-priority", "--repo", "o/r"];
        const { code, err } = await runReorderCliCaptured(argv, counting, cwd);
        assert.equal(code, 2);
        const parsed = JSON.parse(err);
        assert.equal(parsed.code, "CONFIG_ERROR");
        assert.equal(mutationCalls, 0);
      });
    });

    it(`a nested/array priorities value stops with exit 2 and no write${withProject ? " (--project set)" : " (no --project)"}`, async () => {
      await withTempDevloops("priorities:\n  P0:\n    - urgent\n    - now\n", async (cwd) => {
        let mutationCalls = 0;
        const child = byPriorityRunChild({ items: [{ itemId: "I1", issueNumber: 1, labels: [] }] });
        const counting = async (...a) => {
          const q = a[1].find((x) => x.startsWith("query=")) ?? "";
          if (q.includes("updateProjectV2ItemPosition")) mutationCalls += 1;
          return child(...a);
        };
        const argv = withProject ? ["by-priority", "--repo", "o/r", "--project", "7"] : ["by-priority", "--repo", "o/r"];
        const { code, err } = await runReorderCliCaptured(argv, counting, cwd);
        assert.equal(code, 2);
        const parsed = JSON.parse(err);
        assert.equal(parsed.code, "CONFIG_ERROR");
        assert.equal(mutationCalls, 0);
      });
    });
  }

  it("a failed position write exits 2, names the recovery, and a re-run from the partial order completes it", async () => {
    const items = [
      { itemId: "I1", issueNumber: 1, labels: ["prio:2"] },
      { itemId: "I2", issueNumber: 2, labels: ["prio:1"] },
      { itemId: "I3", issueNumber: 3, labels: ["prio:0"] },
    ];
    // Desired order: I3, I2, I1. Fail the SECOND mutation (I1 after I2).
    const { code, err } = await runReorderCliCaptured(
      ["by-priority", "--repo", "o/r", "--project", "7"],
      byPriorityRunChild({ items, mutationFailOn: 2 }),
    );
    assert.equal(code, 2);
    const parsed = JSON.parse(err);
    assert.match(parsed.error, /run `queue reorder by-priority` again/);

    // Re-run from the partial order: I3 moved to top already, I2 and I1 unchanged.
    const partial = [
      { itemId: "I3", issueNumber: 3, labels: ["prio:0"] },
      { itemId: "I1", issueNumber: 1, labels: ["prio:2"] },
      { itemId: "I2", issueNumber: 2, labels: ["prio:1"] },
    ];
    const recovered = await runByPriority(byPriorityRunChild({ items: partial }));
    assert.ok(recovered.ok);
    assert.deepEqual(recovered.moves.map((m) => m.itemId), ["I3", "I2", "I1"]);
  });
});
