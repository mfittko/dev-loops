import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { classifyQueueExitCode } from "@dev-loops/core/projects/projects-access";
import { main } from "../../scripts/projects/reorder-queue-item.mts";
import {
  userPayload,
  existingProject,
  issueSideItemsResponse,
  itemNodeResponse,
  itemsByContentResponse,
} from "./_fixtures.mjs";
import { useGhBridge } from "../_helpers.mjs";

// ── Helpers ─────────────────────────────────────────────────────────────

const mockRunChild = (responses) => useGhBridge(ghMock(responses));
function ghMock(responses) {
  let callIndex = 0;
  return async (_cmd, args, _env) => {
    if (callIndex >= responses.length) {
      throw new Error("Unexpected gh call #" + (callIndex + 1) + " (only " + responses.length + " mocked)");
    }
    const resp = responses[callIndex++];
    if (resp.error) {
      return { code: 1, stdout: "", stderr: resp.error };
    }
    return { code: 0, stdout: JSON.stringify(resp.payload), stderr: "" };
  };
}

function extractGraphqlInput(args) {
  // gh sends: ["api", "graphql", "--raw-field", "query=...", "--raw-field", "projectId=...", ...]
  const vars = {};
  for (const arg of args) {
    if (typeof arg === "string") {
      const eq = arg.indexOf("=");
      if (eq > 0 && !arg.startsWith("query=")) {
        const key = arg.slice(0, eq);
        const value = arg.slice(eq + 1);
        if (value !== "null" && value !== "undefined") {
          vars[key] = value;
        }
      }
    }
  }
  return Object.keys(vars).length > 0 ? vars : null;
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

function emptyItemsResponse() {
  return issueSideItemsResponse([]);
}

// The before and after board snapshots of the shared reorder path.
const EMPTY_LISTING = { payload: itemsByContentResponse([]) };

function updatePositionResponse() {
  return {
    data: {
      updateProjectV2ItemPosition: {
        clientMutationId: null,
      },
    },
  };
}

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

// ── Tests ───────────────────────────────────────────────────────────────

describe("reorder-queue-item — move to top (no --after)", () => {
  it("moves an item to top by issue number", async () => {
    const responses = [
      { payload: userPayload() },
      { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
      { payload: issueSideItemsResponse([makeItemNode("PVTI_item_1", 630)]) },
      EMPTY_LISTING, { payload: updatePositionResponse() }, EMPTY_LISTING,
    ];
    const runChild = mockRunChild(responses);

    // Intercept the mutation call to check input
    const orig = runChild;
    let capturedInput = null;
    const wrapped = async (cmd, args, env) => {
      const result = await orig(cmd, args, env);
      // The mutation is the 4th call (index 3 in responses)
      // extract input from gh args
      const input = extractGraphqlInput(args);
      if (input?.itemId) capturedInput = input;
      return result;
    };

    const result = await main(
      { repo: "mfittko/dev-loops", project: "1", item: "630" },
      { runChild: useGhBridge(wrapped) },
    );

    assert.ok(result.ok);
    assert.strictEqual(result.item.itemId, "PVTI_item_1");
    assert.strictEqual(result.item.issueNumber, 630);
    assert.strictEqual(result.item.position, "top");
    assert.strictEqual(result.after_ref, null);
    assert.deepStrictEqual(Object.keys(result).sort(), ["after", "after_ref", "before", "item", "ok"]);
    assert.ok(capturedInput !== null, "Should have captured mutation input");
    assert.strictEqual(capturedInput.projectId, "PVT_proj1");
    assert.strictEqual(capturedInput.itemId, "PVTI_item_1");
    assert.strictEqual("afterId" in capturedInput, false);
  });

  it("moves an item to top by item node ID", async () => {
    const responses = [
      { payload: userPayload() },
      { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
      { payload: itemNodeResponse(makeItemNode("PVTI_item_x", 88, "PullRequest")) },
      EMPTY_LISTING, { payload: updatePositionResponse() }, EMPTY_LISTING,
    ];
    const runChild = mockRunChild(responses);

    let capturedInput = null;
    const wrapped = async (cmd, args, env) => {
      const result = await runChild(cmd, args, env);
      const input = extractGraphqlInput(args);
      if (input?.itemId) capturedInput = input;
      return result;
    };

    const result = await main(
      { repo: "mfittko/dev-loops", project: "1", item: "PVTI_item_x" },
      { runChild: useGhBridge(wrapped) },
    );

    assert.ok(result.ok);
    assert.strictEqual(result.item.itemId, "PVTI_item_x");
    assert.strictEqual(result.item.prNumber, 88);
    assert.strictEqual(result.item.position, "top");
    assert.strictEqual(result.after_ref, null);
    assert.ok(capturedInput !== null);
    assert.strictEqual(capturedInput.afterId, undefined);
  });

  // Regression (#1227): a real project item node ID whose base64url payload
  // contains a hyphen was rejected by an [A-Za-z0-9_] validator.
  it("moves an item to top by an item node ID containing a hyphen", async () => {
    const hyphenId = "PVTI_lAHOAAT8js4BaBePzgxz5-I";
    const responses = [
      { payload: userPayload() },
      { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
      { payload: itemNodeResponse(makeItemNode(hyphenId, 88, "PullRequest")) },
      EMPTY_LISTING, { payload: updatePositionResponse() }, EMPTY_LISTING,
    ];

    const result = await main(
      { repo: "mfittko/dev-loops", project: "1", item: hyphenId },
      { runChild: mockRunChild(responses) },
    );

    assert.ok(result.ok);
    assert.strictEqual(result.item.itemId, hyphenId);
  });
});

describe("reorder-queue-item — move after another item", () => {
  it("moves an item after another by issue numbers", async () => {
    const responses = [
      { payload: userPayload() },
      { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
      // One issue-side lookup per ref: item, then after-item.
      { payload: issueSideItemsResponse([makeItemNode("PVTI_item_630", 630)]) },
      { payload: issueSideItemsResponse([makeItemNode("PVTI_item_625", 625)]) },
      EMPTY_LISTING, { payload: updatePositionResponse() }, EMPTY_LISTING,
    ];
    const runChild = mockRunChild(responses);

    let capturedInput = null;
    const wrapped = async (cmd, args, env) => {
      const result = await runChild(cmd, args, env);
      const input = extractGraphqlInput(args);
      if (input?.itemId) capturedInput = input;
      return result;
    };

    const result = await main(
      { repo: "mfittko/dev-loops", project: "1", item: "630", after: "625" },
      { runChild: useGhBridge(wrapped) },
    );

    assert.ok(result.ok);
    assert.strictEqual(result.item.position, "after");
    assert.strictEqual(result.after_ref.itemId, "PVTI_item_625");
    assert.strictEqual(result.after_ref.issueNumber, 625);
    assert.deepStrictEqual(Object.keys(result).sort(), ["after", "after_ref", "before", "item", "ok"]);
    assert.deepStrictEqual(result.before, []);
    assert.deepStrictEqual(result.after, []);
    assert.ok(capturedInput !== null);
    assert.strictEqual(capturedInput.projectId, "PVT_proj1");
    assert.strictEqual(capturedInput.itemId, "PVTI_item_630");
    assert.strictEqual(capturedInput.afterId, "PVTI_item_625");
  });

  it("flag form fails closed with INVALID_MIXED_STATUS (exit 1) when the items sit in different Status columns", async () => {
    const responses = [
      { payload: userPayload() },
      { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
      { payload: issueSideItemsResponse([makeItemNode("PVTI_item_630", 630, "Issue", "Backlog")]) },
      { payload: issueSideItemsResponse([makeItemNode("PVTI_item_625", 625, "Issue", "Done")]) },
    ];
    await assert.rejects(
      () => main({ repo: "mfittko/dev-loops", project: "1", item: "630", after: "625" }, { runChild: mockRunChild(responses) }),
      (err) => err.code === "INVALID_MIXED_STATUS" && classifyQueueExitCode(err) === 1,
    );
  });

  it("fails closed when after item is not found", async () => {
    const responses = [
      { payload: userPayload() },
      { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
      // Item 630 is on the board, after-ref 999 is not.
      { payload: issueSideItemsResponse([makeItemNode("PVTI_item_630", 630)]) },
      { payload: issueSideItemsResponse([]) },
    ];
    const runChild = mockRunChild(responses);

    await assert.rejects(
      () => main(
        { repo: "mfittko/dev-loops", project: "1", item: "630", after: "999" },
        { runChild },
      ),
      (err) => err.code === "ITEM_NOT_FOUND",
    );
  });

  it("fails closed when item is same as after item", async () => {
    const responses = [
      { payload: userPayload() },
      { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
      // Item and after-ref both resolve to 630.
      { payload: issueSideItemsResponse([makeItemNode("PVTI_item_630", 630)]) },
      { payload: issueSideItemsResponse([makeItemNode("PVTI_item_630", 630)]) },
    ];
    const runChild = mockRunChild(responses);

    await assert.rejects(
      () => main(
        { repo: "mfittko/dev-loops", project: "1", item: "630", after: "630" },
        { runChild },
      ),
      (err) => err.message.includes("itself"),
    );
  });
});

describe("reorder-queue-item — error handling", () => {
  it("fails closed when item is not found", async () => {
    const responses = [
      { payload: userPayload() },
      { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
      { payload: emptyItemsResponse() },
    ];
    const runChild = mockRunChild(responses);

    await assert.rejects(
      () => main(
        { repo: "mfittko/dev-loops", project: "1", item: "999" },
        { runChild },
      ),
      (err) => err.code === "ITEM_NOT_FOUND",
    );
  });

  it("fails closed when project is not found", async () => {
    const responses = [
      { payload: userPayload() },
      { payload: listUserProjectsResponse([]) },
    ];
    const runChild = mockRunChild(responses);

    await assert.rejects(
      () => main(
        { repo: "mfittko/dev-loops", project: "99", item: "630" },
        { runChild },
      ),
      (err) => err.code === "PROJECT_NOT_FOUND",
    );
  });
});

describe("reorder-queue-item — URI project resolution", () => {
  it("resolves a user-scoped board URI without a resolveOwner round-trip", async () => {
    const responses = [
      { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
      { payload: issueSideItemsResponse([makeItemNode("PVTI_item_1", 630)]) },
      EMPTY_LISTING, { payload: updatePositionResponse() }, EMPTY_LISTING,
    ];
    const result = await main(
      {
        repo: "mfittko/dev-loops",
        project: "https://github.com/users/mfittko/projects/1",
        item: "630",
      },
      { runChild: mockRunChild(responses) },
    );
    assert.ok(result.ok);
    assert.strictEqual(result.item.itemId, "PVTI_item_1");
    assert.strictEqual(result.item.issueNumber, 630);
    assert.strictEqual(result.item.position, "top");
  });
});

describe("reorder-queue-item — board title resolution (no --project)", () => {
  it("main() resolves the board by title when --project is omitted (projectTitle)", async () => {
    const responses = [
      { payload: userPayload() },
      { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
      { payload: issueSideItemsResponse([makeItemNode("PVTI_item_1", 630)]) },
      EMPTY_LISTING, { payload: updatePositionResponse() }, EMPTY_LISTING,
    ];
    const result = await main(
      {
        repo: "mfittko/dev-loops",
        projectTitle: "Dev Loop Queue",
        item: "630",
      },
      { runChild: mockRunChild(responses) },
    );
    assert.ok(result.ok);
    assert.strictEqual(result.item.itemId, "PVTI_item_1");
    assert.strictEqual(result.item.issueNumber, 630);
  });
});

describe("reorder-queue-item — mutation input construction", () => {
  it("constructs top-position mutation input correctly", async () => {
    const responses = [
      { payload: userPayload() },
      { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
      { payload: issueSideItemsResponse([makeItemNode("PVTI_item_1", 630)]) },
      EMPTY_LISTING, { payload: updatePositionResponse() }, EMPTY_LISTING,
    ];
    const runChild = mockRunChild(responses);

    let capturedInput = null;
    const wrapped = async (cmd, args, env) => {
      const result = await runChild(cmd, args, env);
      const input = extractGraphqlInput(args);
      if (input?.itemId) capturedInput = input;
      return result;
    };

    await main(
      { repo: "mfittko/dev-loops", project: "1", item: "630" },
      { runChild: useGhBridge(wrapped) },
    );

    assert.deepStrictEqual(capturedInput, {
      projectId: "PVT_proj1",
      itemId: "PVTI_item_1",
    });
    assert.strictEqual("afterId" in capturedInput, false);
  });

  it("constructs after-item mutation input correctly", async () => {
    const responses = [
      { payload: userPayload() },
      { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
      // Item 630 resolves from the issue side, the after-ref node ID by node.
      { payload: issueSideItemsResponse([makeItemNode("PVTI_item_630", 630)]) },
      { payload: itemNodeResponse(makeItemNode("PVTI_item_625", 625)) },
      EMPTY_LISTING, { payload: updatePositionResponse() }, EMPTY_LISTING,
    ];
    const runChild = mockRunChild(responses);

    let capturedInput = null;
    const wrapped = async (cmd, args, env) => {
      const result = await runChild(cmd, args, env);
      const input = extractGraphqlInput(args);
      if (input?.itemId) capturedInput = input;
      return result;
    };

    await main(
      { repo: "mfittko/dev-loops", project: "1", item: "630", after: "PVTI_item_625" },
      { runChild: useGhBridge(wrapped) },
    );

    assert.deepStrictEqual(capturedInput, {
      projectId: "PVT_proj1",
      itemId: "PVTI_item_630",
      afterId: "PVTI_item_625",
    });
  });
});
