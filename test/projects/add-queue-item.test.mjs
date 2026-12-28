import { afterAll, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { main as mainInCwd, parseCliArgs, runCli } from "../../scripts/projects/add-queue-item.mts";
import {
  userPayload,
  noUserPayload,
  orgPayload,
  statusField,
  existingProject,
  fieldsResponse as getFieldsResponse,
  issueSideItemsResponse,
} from "./_fixtures.mjs";
import { useGhBridge } from "../_helpers.mjs";

// ── Helpers ─────────────────────────────────────────────────────────────

// A `main` call without its own cwd runs in an empty temp dir, never in the checkout
// whose own .devloops would otherwise supply the board and column config.
const defaultCwd = mkdtempSync(nodePath.join(tmpdir(), "add-queue-item-default-cwd-"));
afterAll(() => rmSync(defaultCwd, { recursive: true, force: true }));
const main = (args, deps = {}) => mainInCwd(args, { cwd: defaultCwd, ...deps });

// Ownership reads and the claim edit are answered by argv so they never shift the
// positional graphql responses. Default: Copilot-assigned, so no claim runs.
// `calls` records every gh argv in order.
const mockRunChild = (...args) => useGhBridge(ghMock(...args));
function ghMock(responses, { assignees = [{ login: "copilot-swe-agent" }], viewer = "me", calls = [] } = {}) {
  let callIndex = 0;
  return async (_cmd, args, _env) => {
    calls.push(args);
    if (args[0] === "issue" && args[1] === "view" && args.includes("assignees")) {
      if (assignees instanceof Error) return { code: 1, stdout: "", stderr: assignees.message };
      return { code: 0, stdout: JSON.stringify({ assignees }), stderr: "" };
    }
    if (args[0] === "api" && args[1] === "user") {
      return viewer === null ? { code: 1, stdout: "", stderr: "no auth" } : { code: 0, stdout: JSON.stringify({ login: viewer }), stderr: "" };
    }
    if (args[0] === "issue" && args[1] === "edit") return { code: 0, stdout: "", stderr: "" };
    if (callIndex >= responses.length) {
      throw new Error(`Unexpected gh call #${callIndex + 1} (only ${responses.length} mocked)`);
    }
    const resp = responses[callIndex++];
    if (resp.raw) return resp.raw;
    if (resp.error) {
      return { code: 1, stdout: "", stderr: resp.error };
    }
    // Like GitHub, return __typename only when the query selects it (#3268).
    const queried = args.some((a) => a.startsWith("query=") && a.includes("__typename"));
    const body = JSON.stringify(resp.payload, (k, v) => (k === "__typename" && !queried ? undefined : v));
    return { code: 0, stdout: body, stderr: "" };
  };
}

// ── Fixtures ────────────────────────────────────────────────────────────
// userPayload/noUserPayload/orgPayload/statusField/existingProject/fieldsResponse/
// itemsByContentResponse are shared from ./_fixtures.mjs. Fixtures whose shape is
// specific to this suite stay local below.

function listUserProjectsResponse(projects) {
  return {
    data: {
      user: {
        projectsV2: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: projects },
      },
    },
  };
}

const STATUS_FIELD = statusField();

const EXISTING_PROJECT = existingProject();

function emptyItemsResponse() {
  return issueSideItemsResponse([]);
}

function resolveIssueResponse(issueId) {
  return {
    data: {
      repository: {
        issueOrPullRequest: {
          id: issueId,
          __typename: "Issue",
        },
      },
    },
  };
}

function resolvePrResponse(prId) {
  return {
    data: {
      repository: {
        issueOrPullRequest: {
          id: prId,
          __typename: "PullRequest",
        },
      },
    },
  };
}

// `gh api graphql` body read (issueOrPullRequest node) for the refinement-artifact gate
// (issue #1251), fired only when an issue targets the pickup column.
function issueBodyResponse(body) {
  return { body };
}

function refinedIssueBodyResponse() {
  return issueBodyResponse("## AC / DoD matrix\n\n| Criterion outcome | Required completion evidence |\n|---|---|\n| the feature works end to end | a focused test proves the feature works |\n\n## Non-goals\n\n- None.\n");
}

function unrefinedIssueBodyResponse() {
  return issueBodyResponse("## Problem\n\nSomething is wrong.\n");
}

function addItemResponse(itemId) {
  return {
    data: {
      addProjectV2ItemById: { item: { id: itemId } },
    },
  };
}

function updateFieldResponse() {
  return {
    data: {
      updateProjectV2ItemFieldValue: { projectV2Item: { id: "PVTI_new" } },
    },
  };
}

function makeItemNode(itemId, content, status) {
  const fieldValues = status != null
    ? { nodes: [{ field: { id: "PVTSSF_status", name: "Status" }, name: status }] }
    : { nodes: [] };
  return { id: itemId, fieldValues, content };
}

function makeContent(type, number) {
  const __typename = type === "PR" ? "PullRequest" : "Issue";
  return { __typename, number, repository: { nameWithOwner: "mfittko/dev-loops" } };
}

// ── Tests ───────────────────────────────────────────────────────────────

describe("add-queue-item", () => {
  describe("argument parsing", () => {
    it("requires --repo", async () => {
      await assert.rejects(
        () => main({ project: "1", item: 10 }),
        /--repo is required/,
      );
    });

    it("requires --project", async () => {
      await assert.rejects(
        () => main({ repo: "mfittko/dev-loops", item: 10 }),
        /--project is required/,
      );
    });

    it("requires --item", async () => {
      await assert.rejects(
        () => main({ repo: "mfittko/dev-loops", project: "1" }),
        /--item is required/,
      );
    });

    it("refuses a single-dash value for a free-form flag", () => {
      assert.throws(() => parseCliArgs(["--column", "-x"]), (e) => e.message === "Missing value for --column");
      assert.equal(parseCliArgs(["--column", "In Progress"]).column, "In Progress");
    });

    it("rejects non-integer item", async () => {
      await assert.rejects(
        () => main({ repo: "mfittko/dev-loops", project: "1", item: "not-a-number" }),
        /--item is required/,
      );
    });

    it("rejects invalid project format", async () => {
      await assert.rejects(
        () => main({ repo: "mfittko/dev-loops", project: "not-a-number", item: 10 }),
        /--project must be a positive integer/,
      );
    });

    it("sends an option ID of digits as a raw string field", async () => {
      const calls = [];
      const field = { ...STATUS_FIELD, options: [{ id: "98236657", name: "Backlog" }] };
      const responses = [
        { payload: userPayload() },
        { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
        { payload: getFieldsResponse([field]) },
        { payload: emptyItemsResponse() },
        { payload: resolveIssueResponse("I_kwDO_10") },
        { payload: addItemResponse("PVTI_new") },
        { payload: updateFieldResponse() },
      ];
      await main(
        { repo: "mfittko/dev-loops", project: "1", item: 10 },
        { runChild: mockRunChild(responses, { calls }) },
      );
      const mutation = calls.at(-1);
      const index = mutation.indexOf("optionId=98236657");
      assert.notEqual(index, -1);
      assert.equal(mutation[index - 1], "--raw-field");
    });

    it("accepts project node ID", async () => {
      const responses = [
        { payload: userPayload() },
        { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
        { payload: getFieldsResponse([STATUS_FIELD]) },
        { payload: emptyItemsResponse() },
        { payload: resolveIssueResponse("I_kwDO_10") },
        { payload: addItemResponse("PVTI_new") },
        { payload: updateFieldResponse() },
      ];
      const result = await main(
        { repo: "mfittko/dev-loops", project: "PVT_proj1", item: 10 },
        { env: {}, runChild: mockRunChild(responses) },
      );
      assert.equal(result.ok, true);
    });
  });

  describe("success path — add new item", () => {
    it("adds an issue with default Backlog status", async () => {
      const responses = [
        { payload: userPayload() },
        { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
        { payload: getFieldsResponse([STATUS_FIELD]) },
        { payload: emptyItemsResponse() },
        { payload: resolveIssueResponse("I_kwDO_10") },
        { payload: addItemResponse("PVTI_new") },
        { payload: updateFieldResponse() },
      ];
      const result = await main(
        { repo: "mfittko/dev-loops", project: "1", item: 10 },
        { env: {}, runChild: mockRunChild(responses) },
      );
      assert.equal(result.ok, true);
      assert.equal(result.item.itemId, "PVTI_new");
      assert.equal(result.item.issueNumber, 10);
      assert.equal(result.item.prNumber, null);
      assert.equal(result.item.status, "Backlog");
      assert.equal(result.item.alreadyPresent, false);
    });

    it("adds a PR to project", async () => {
      const responses = [
        { payload: userPayload() },
        { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
        { payload: getFieldsResponse([STATUS_FIELD]) },
        { payload: emptyItemsResponse() },
        { payload: resolvePrResponse("PR_kwDO_20") },
        { payload: addItemResponse("PVTI_pr") },
        { payload: updateFieldResponse() },
      ];
      const result = await main(
        { repo: "mfittko/dev-loops", project: "1", item: 20 },
        { env: {}, runChild: mockRunChild(responses) },
      );
      assert.equal(result.ok, true);
      assert.equal(result.item.prNumber, 20);
      assert.equal(result.item.issueNumber, null);
      assert.equal(result.item.status, "Backlog");
      assert.equal(result.item.alreadyPresent, false);
    });

    it("adds with custom --status", async () => {
      const responses = [
        { payload: userPayload() },
        { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
        { payload: getFieldsResponse([STATUS_FIELD]) },
        { payload: emptyItemsResponse() },
        { payload: resolveIssueResponse("I_kwDO_10") },
        { payload: addItemResponse("PVTI_new") },
        { payload: updateFieldResponse() },
      ];
      const result = await main(
        { repo: "mfittko/dev-loops", project: "1", item: 10, status: "In Progress" },
        { env: {}, runChild: mockRunChild(responses) },
      );
      assert.equal(result.ok, true);
      assert.equal(result.item.status, "In Progress");
      assert.equal(result.item.alreadyPresent, false);
    });
  });

  describe("no-op when already present", () => {
    it("returns alreadyPresent:true when item already in project", async () => {
      const existingItem = makeItemNode("PVTI_existing", makeContent("Issue", 10), "Next Up");
      const responses = [
        { payload: userPayload() },
        { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
        { payload: getFieldsResponse([STATUS_FIELD]) },
        { payload: issueSideItemsResponse([existingItem]) },
        // No resolve, add, or update calls expected
      ];
      const result = await main(
        { repo: "mfittko/dev-loops", project: "1", item: 10 },
        { env: {}, runChild: mockRunChild(responses) },
      );
      assert.equal(result.ok, true);
      assert.equal(result.item.itemId, "PVTI_existing");
      assert.equal(result.item.issueNumber, 10);
      assert.equal(result.item.prNumber, null);
      assert.equal(result.item.status, "Next Up");
      assert.equal(result.item.alreadyPresent, true);
    });

    it("returns alreadyPresent:true for PR already in project", async () => {
      const existingItem = makeItemNode("PVTI_existing_pr", makeContent("PR", 20), "Done");
      const responses = [
        { payload: userPayload() },
        { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
        { payload: getFieldsResponse([STATUS_FIELD]) },
        { payload: issueSideItemsResponse([existingItem]) },
      ];
      const result = await main(
        { repo: "mfittko/dev-loops", project: "1", item: 20 },
        { env: {}, runChild: mockRunChild(responses) },
      );
      assert.equal(result.ok, true);
      assert.equal(result.item.prNumber, 20);
      assert.equal(result.item.alreadyPresent, true);
    });

    it("signals moved:false when already present in a DIFFERENT column (#1306)", async () => {
      // Item sits in "Backlog" but the caller requests "Next Up" — stay a no-op
      // (no resolve/add/update calls) yet surface the ignored column request.
      const existingItem = makeItemNode("PVTI_existing", makeContent("Issue", 10), "Backlog");
      const responses = [
        { payload: userPayload() },
        { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
        { payload: getFieldsResponse([STATUS_FIELD]) },
        { payload: issueSideItemsResponse([existingItem]) },
        // No resolve, add, or update calls expected — still an idempotent no-op.
      ];
      const result = await main(
        { repo: "mfittko/dev-loops", project: "1", item: 10, column: "Next Up" },
        { env: {}, runChild: mockRunChild(responses) },
      );
      assert.equal(result.ok, true);
      assert.equal(result.item.alreadyPresent, true);
      assert.equal(result.item.status, "Backlog");
      assert.equal(result.item.moved, false);
      assert.equal(result.item.currentColumn, "Backlog");
      assert.equal(result.item.requestedColumn, "Next Up");
    });

    it("omits the moved signal when already present in the SAME column", async () => {
      const existingItem = makeItemNode("PVTI_existing", makeContent("Issue", 10), "Backlog");
      const responses = [
        { payload: userPayload() },
        { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
        { payload: getFieldsResponse([STATUS_FIELD]) },
        { payload: issueSideItemsResponse([existingItem]) },
      ];
      const result = await main(
        { repo: "mfittko/dev-loops", project: "1", item: 10, column: "Backlog" },
        { env: {}, runChild: mockRunChild(responses) },
      );
      assert.equal(result.item.alreadyPresent, true);
      assert.equal(result.item.status, "Backlog");
      assert.equal("moved" in result.item, false);
      assert.equal("currentColumn" in result.item, false);
      assert.equal("requestedColumn" in result.item, false);
    });

    it("sets the requested Status on an already-present card that has none", async () => {
      const existingItem = makeItemNode("PVTI_existing", makeContent("Issue", 10), null);
      const responses = [
        { payload: userPayload() },
        { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
        { payload: getFieldsResponse([STATUS_FIELD]) },
        { payload: issueSideItemsResponse([existingItem]) },
        { payload: resolveIssueResponse("I_kwDO_10") },
        // No add call: only the Status update.
        { payload: updateFieldResponse() },
      ];
      const result = await main(
        { repo: "mfittko/dev-loops", project: "1", item: 10, column: "Backlog" },
        { env: {}, runChild: mockRunChild(responses) },
      );
      assert.equal(result.item.itemId, "PVTI_existing");
      assert.equal(result.item.alreadyPresent, true);
      assert.equal(result.item.status, "Backlog");
      assert.equal("moved" in result.item, false);
      assert.equal("currentColumn" in result.item, false);
      assert.equal("requestedColumn" in result.item, false);
    });

    it("preserves On hold after 20 other fields through the item's own projectItems", async () => {
      const existingItem = makeItemNode("PVTI_deep", makeContent("Issue", 10), "On hold");
      existingItem.fieldValues.nodes.unshift(...Array(20).fill({ field: { name: "Other" } }));
      const calls = [];
      const mocked = mockRunChild([
        { payload: userPayload() },
        { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
        { payload: getFieldsResponse([STATUS_FIELD]) },
        { payload: issueSideItemsResponse([existingItem]) },
        // No resolve, add, or update calls expected.
      ]);
      const result = await main(
        { repo: "mfittko/dev-loops", project: "1", item: 10, column: "Backlog" },
        { env: {}, runChild: useGhBridge(async (cmd, args, env) => { calls.push(args.join(" ")); return mocked(cmd, args, env); }) },
      );
      assert.equal(result.item.itemId, "PVTI_deep");
      assert.equal(result.item.status, "On hold");
      assert.match(calls[3], /fieldValueByName\(name:\s*"Status"\)/);
      assert.equal(result.item.alreadyPresent, true);
      assert.equal(result.item.moved, false);
      assert.equal(calls.length, 4);
      assert.ok(calls[3].includes("projectItems(first:100"), "the lookup reads the item's own projectItems");
      assert.ok(!calls.some((c) => c.includes("addProjectV2ItemById") || c.includes("updateProjectV2ItemFieldValue")));
    });

    for (const value of [undefined, {}, null]) {
      it(`does not write when the Status lookup is inconclusive (${JSON.stringify(value)})`, async () => {
        const payload = issueSideItemsResponse([{ id: "PVTI_1", fieldValueByName: value }]);
        if (value === null) payload.errors = [{ type: "FORBIDDEN", message: "Status unavailable" }];
        const mocked = mockRunChild([
          { payload: userPayload() },
          { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
          { payload: getFieldsResponse([STATUS_FIELD]) },
          { payload },
        ]);
        await assert.rejects(() => main({ repo: "mfittko/dev-loops", project: "1", item: 10 }, { env: {}, runChild: mocked }), /Status lookup failed/);
      });
    }

    it("adds the item when its projectItems hold no entry on this board", async () => {
      const elsewhere = makeItemNode("PVTI_elsewhere", makeContent("Issue", 10), "Backlog");
      const responses = [
        { payload: userPayload() },
        { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
        { payload: getFieldsResponse([STATUS_FIELD]) },
        { payload: { data: { repository: { issueOrPullRequest: { projectItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ ...elsewhere, isArchived: false, project: { id: "PVT_other" } }] } } } } } },
        { payload: resolveIssueResponse("I_kwDO_10") },
        { payload: addItemResponse("PVTI_new") },
        { payload: updateFieldResponse() },
      ];
      const result = await main(
        { repo: "mfittko/dev-loops", project: "1", item: 10 },
        { env: {}, runChild: mockRunChild(responses) },
      );
      assert.equal(result.ok, true);
      assert.equal(result.item.alreadyPresent, false);
    });

    it("adds the item when another board's FORBIDDEN partial error accompanies no match", async () => {
      const responses = [
        { payload: userPayload() },
        { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
        { payload: getFieldsResponse([STATUS_FIELD]) },
        {
          payload: {
            data: { repository: { issueOrPullRequest: { projectItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [null] } } } },
            errors: [{ type: "FORBIDDEN", message: "Resource not accessible by integration" }],
          },
        },
        { payload: resolveIssueResponse("I_kwDO_10") },
        { payload: addItemResponse("PVTI_new") },
        { payload: updateFieldResponse() },
      ];
      const result = await main(
        { repo: "mfittko/dev-loops", project: "1", item: 10 },
        { env: {}, runChild: mockRunChild(responses) },
      );
      assert.equal(result.ok, true);
      assert.equal(result.item.alreadyPresent, false);
    });
  });

  describe("already-present lookup fails closed on a non-FORBIDDEN GraphQL error", () => {
    for (const payload of [
      { data: null, errors: [{ type: "INTERNAL", message: "boom" }] },
      { data: { repository: { issueOrPullRequest: { projectItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [null] } } } }, errors: [{ type: "TIMEOUT", message: "slow" }] },
    ]) {
      it(`rejects with GRAPHQL_ERROR and runs no add or update (${payload.errors[0].type})`, async () => {
        const calls = [];
        const responses = [
          { payload: userPayload() },
          { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
          { payload: getFieldsResponse([STATUS_FIELD]) },
          { payload },
        ];
        const mocked = mockRunChild(responses);
        await assert.rejects(
          () => main(
            { repo: "mfittko/dev-loops", project: "1", item: 10 },
            { env: {}, runChild: useGhBridge(async (cmd, args, env) => { calls.push(args.join(" ")); return mocked(cmd, args, env); }) },
          ),
          (err) => err.code === "GRAPHQL_ERROR",
        );
        assert.ok(!calls.some((c) => c.includes("addProjectV2ItemById") || c.includes("updateProjectV2ItemFieldValue")));
      });
    }
  });

  describe("error paths — not found", () => {
    it("throws PROJECT_NOT_FOUND for missing project", async () => {
      const responses = [
        { payload: userPayload() },
        { payload: listUserProjectsResponse([]) },
      ];
      try {
        await main(
          { repo: "mfittko/dev-loops", project: "999", item: 10 },
          { env: {}, runChild: mockRunChild(responses) },
        );
        assert.fail("should have thrown");
      } catch (err) {
        assert.equal(err.code, "PROJECT_NOT_FOUND");
      }
    });

    it("throws FIELD_NOT_FOUND when Status field missing", async () => {
      const responses = [
        { payload: userPayload() },
        { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
        { payload: getFieldsResponse([]) },
      ];
      try {
        await main(
          { repo: "mfittko/dev-loops", project: "1", item: 10 },
          { env: {}, runChild: mockRunChild(responses) },
        );
        assert.fail("should have thrown");
      } catch (err) {
        assert.equal(err.code, "FIELD_NOT_FOUND");
      }
    });

    it("throws COLUMN_NOT_FOUND for unknown status", async () => {
      const responses = [
        { payload: userPayload() },
        { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
        { payload: getFieldsResponse([STATUS_FIELD]) },
      ];
      try {
        await main(
          { repo: "mfittko/dev-loops", project: "1", item: 10, status: "Icebox" },
          { env: {}, runChild: mockRunChild(responses) },
        );
        assert.fail("should have thrown");
      } catch (err) {
        assert.equal(err.code, "COLUMN_NOT_FOUND");
      }
    });

    it("throws CONTENT_NOT_FOUND when issue/PR doesn't exist", async () => {
      const responses = [
        { payload: userPayload() },
        { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
        { payload: getFieldsResponse([STATUS_FIELD]) },
        { payload: emptyItemsResponse() },
        {
          payload: { data: { repository: { issue: null, pr: null } } },
        },
      ];
      try {
        await main(
          { repo: "mfittko/dev-loops", project: "1", item: 999 },
          { env: {}, runChild: mockRunChild(responses) },
        );
        assert.fail("should have thrown");
      } catch (err) {
        assert.equal(err.code, "CONTENT_NOT_FOUND");
        assert.match(err.message, /not found/);
      }
    });

    it("throws CONTENT_NOT_FOUND when repo doesn't exist", async () => {
      const responses = [
        { payload: userPayload() },
        { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
        { payload: getFieldsResponse([STATUS_FIELD]) },
        { payload: emptyItemsResponse() },
        {
          payload: { data: { repository: null } },
        },
      ];
      try {
        await main(
          { repo: "mfittko/dev-loops", project: "1", item: 10 },
          { env: {}, runChild: mockRunChild(responses) },
        );
        assert.fail("should have thrown");
      } catch (err) {
        assert.equal(err.code, "CONTENT_NOT_FOUND");
      }
    });

    it("keeps a non-NOT_FOUND GraphQL error (gh exit 1) as GRAPHQL_ERROR with its message", async () => {
      const payload = {
        data: { repository: null },
        errors: [{ type: "FORBIDDEN", message: "Resource not accessible by integration" }],
      };
      const responses = [
        { payload: userPayload() },
        { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
        { payload: getFieldsResponse([STATUS_FIELD]) },
        { payload: emptyItemsResponse() },
        { raw: { code: 1, stdout: JSON.stringify(payload), stderr: "gh: Resource not accessible by integration" } },
      ];
      await assert.rejects(
        () => main(
          { repo: "mfittko/dev-loops", project: "1", item: 10 },
          { env: {}, runChild: mockRunChild(responses) },
        ),
        (err) => err.code === "GRAPHQL_ERROR" && /Resource not accessible by integration/.test(err.message),
      );
    });
  });

  describe("error paths — API errors", () => {
    // A gh CLI/GraphQL failure on the user probe now falls through to the org
    // probe (#1949); when both fail the same way (e.g. a systemic auth
    // failure), resolveOwner fails closed with NO_USER_ID and preserves the
    // underlying org-probe error via `cause`.
    it("throws on gh CLI failure", async () => {
      const responses = [
        { error: "gh: authentication required" },
        { error: "gh: authentication required" },
      ];
      try {
        await main(
          { repo: "mfittko/dev-loops", project: "1", item: 10 },
          { env: {}, runChild: mockRunChild(responses) },
        );
        assert.fail("should have thrown");
      } catch (err) {
        assert.equal(err.code, "NO_USER_ID");
        assert.equal(err.cause.code, "GH_API_ERROR");
      }
    });

    it("throws on GraphQL errors", async () => {
      const responses = [
        { payload: { errors: [{ message: "Could not resolve" }] } },
        { payload: { errors: [{ message: "Could not resolve" }] } },
      ];
      try {
        await main(
          { repo: "mfittko/dev-loops", project: "1", item: 10 },
          { env: {}, runChild: mockRunChild(responses) },
        );
        assert.fail("should have thrown");
      } catch (err) {
        assert.equal(err.code, "NO_USER_ID");
        assert.equal(err.cause.code, "GRAPHQL_ERROR");
      }
    });
  });

  describe("owner resolution", () => {
    it("resolves org owner", async () => {
      const orgProject = { id: "PVT_org", number: 1, title: "Org Queue", url: "https://github.com/orgs/myorg/projects/1" };
      const responses = [
        { payload: noUserPayload() },
        { payload: orgPayload() },
        {
          payload: {
            data: { organization: { projectsV2: { pageInfo: { hasNextPage: false }, nodes: [orgProject] } } },
          },
        },
        { payload: getFieldsResponse([STATUS_FIELD]) },
        { payload: emptyItemsResponse() },
        { payload: resolveIssueResponse("I_org_10") },
        { payload: addItemResponse("PVTI_org_new") },
        { payload: updateFieldResponse() },
      ];
      const result = await main(
        { repo: "myorg/repo", project: "1", item: 10 },
        { env: {}, runChild: mockRunChild(responses) },
      );
      assert.equal(result.ok, true);
    });
  });

  describe("--column / --status flag alias (issue #912)", () => {
    const base = ["--repo", "mfittko/dev-loops", "--project", "1", "--item", "42"];

    it("--column sets the target column", () => {
      const args = parseCliArgs([...base, "--column", "Next Up"]);
      assert.equal(args.column, "Next Up");
    });

    it("--status is accepted as a back-compat alias (parsed into args.status)", () => {
      const args = parseCliArgs([...base, "--status", "Next Up"]);
      assert.equal(args.status, "Next Up");
      assert.equal(args.column, undefined);
    });

    it("main() resolves the --status alias to the same target column as --column", async () => {
      const responses = [
        { payload: userPayload() },
        { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
        { payload: getFieldsResponse([STATUS_FIELD]) },
        { payload: emptyItemsResponse() },
        { payload: resolveIssueResponse("I_kwDO_10") },
        { payload: refinedIssueBodyResponse() },
        { payload: addItemResponse("PVTI_new") },
        { payload: updateFieldResponse() },
      ];
      const result = await main(
        { repo: "mfittko/dev-loops", project: "1", item: 10, status: "Next Up" },
        { env: {}, runChild: mockRunChild(responses) },
      );
      assert.equal(result.item.status, "Next Up");
    });

    it("main() rejects conflicting --column and --status values", async () => {
      await assert.rejects(
        () =>
          main(
            { repo: "mfittko/dev-loops", project: "1", item: 10, column: "Next Up", status: "Backlog" },
            { env: {}, runChild: mockRunChild([]) },
          ),
        /Conflicting --column .* and --status/,
      );
    });

    it("main() accepts --column and --status when they agree", async () => {
      const responses = [
        { payload: userPayload() },
        { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
        { payload: getFieldsResponse([STATUS_FIELD]) },
        { payload: emptyItemsResponse() },
        { payload: resolveIssueResponse("I_kwDO_10") },
        { payload: refinedIssueBodyResponse() },
        { payload: addItemResponse("PVTI_new") },
        { payload: updateFieldResponse() },
      ];
      const result = await main(
        { repo: "mfittko/dev-loops", project: "1", item: 10, column: "Next Up", status: "Next Up" },
        { env: {}, runChild: mockRunChild(responses) },
      );
      assert.equal(result.item.status, "Next Up");
    });
  });

  describe("--next-up flag (#1091)", () => {
    const base = ["--repo", "mfittko/dev-loops", "--project", "1", "--item", "42"];

    it("parses --next-up as a boolean", () => {
      const args = parseCliArgs([...base, "--next-up"]);
      assert.equal(args.nextUp, true);
    });

    it("main() lands the item in the Next Up column", async () => {
      const responses = [
        { payload: userPayload() },
        { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
        { payload: getFieldsResponse([STATUS_FIELD]) },
        { payload: emptyItemsResponse() },
        { payload: resolveIssueResponse("I_kwDO_10") },
        { payload: refinedIssueBodyResponse() },
        { payload: addItemResponse("PVTI_new") },
        { payload: updateFieldResponse() },
      ];
      const result = await main(
        { repo: "mfittko/dev-loops", project: "1", item: 10, nextUp: true },
        { env: {}, runChild: mockRunChild(responses) },
      );
      assert.equal(result.ok, true);
      assert.equal(result.item.status, "Next Up");
    });

    it("main() accepts --next-up together with an agreeing --column \"Next Up\"", async () => {
      const responses = [
        { payload: userPayload() },
        { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
        { payload: getFieldsResponse([STATUS_FIELD]) },
        { payload: emptyItemsResponse() },
        { payload: resolveIssueResponse("I_kwDO_10") },
        { payload: refinedIssueBodyResponse() },
        { payload: addItemResponse("PVTI_new") },
        { payload: updateFieldResponse() },
      ];
      const result = await main(
        { repo: "mfittko/dev-loops", project: "1", item: 10, nextUp: true, column: "Next Up" },
        { env: {}, runChild: mockRunChild(responses) },
      );
      assert.equal(result.item.status, "Next Up");
    });

    it("main() rejects --next-up combined with a conflicting --column", async () => {
      await assert.rejects(
        () =>
          main(
            { repo: "mfittko/dev-loops", project: "1", item: 10, nextUp: true, column: "Backlog" },
            { env: {}, runChild: mockRunChild([]) },
          ),
        /Conflicting --next-up and --column\/--status/,
      );
    });
  });

  describe("--next-up resolves the configured next_up column (#1098)", () => {
    const TODO_STATUS_FIELD = {
      id: "PVTSSF_status",
      name: "Status",
      options: [
        { id: "opt1", name: "Backlog" },
        { id: "opt2", name: "Todo" },
        { id: "opt3", name: "In Progress" },
        { id: "opt4", name: "Done" },
      ],
    };

    async function withTempCwd(contents, fn) {
      const dir = mkdtempSync(nodePath.join(tmpdir(), "add-queue-statuscol-"));
      try {
        if (contents !== null) writeFileSync(nodePath.join(dir, ".devloops"), contents, "utf-8");
        return await fn(dir);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    it("main() lands --next-up in the overridden statusColumns.next_up column (\"Todo\")", async () => {
      await withTempCwd('tracker:\n  board:\n    number: 1\nqueue:\n  statusColumns:\n    next_up: "Todo"\n', async (cwd) => {
        const responses = [
          { payload: userPayload() },
          { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
          { payload: getFieldsResponse([TODO_STATUS_FIELD]) },
          { payload: emptyItemsResponse() },
          { payload: resolveIssueResponse("I_kwDO_10") },
          { payload: refinedIssueBodyResponse() },
          { payload: addItemResponse("PVTI_new") },
          { payload: updateFieldResponse() },
        ];
        const result = await main(
          { repo: "mfittko/dev-loops", project: "1", item: 10, nextUp: true },
          { env: {}, runChild: mockRunChild(responses), cwd },
        );
        assert.equal(result.ok, true);
        assert.equal(result.item.status, "Todo");
      });
    });

    it("main() accepts --next-up together with an agreeing --column \"Todo\" under the same override", async () => {
      await withTempCwd('tracker:\n  board:\n    number: 1\nqueue:\n  statusColumns:\n    next_up: "Todo"\n', async (cwd) => {
        const responses = [
          { payload: userPayload() },
          { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
          { payload: getFieldsResponse([TODO_STATUS_FIELD]) },
          { payload: emptyItemsResponse() },
          { payload: resolveIssueResponse("I_kwDO_10") },
          { payload: refinedIssueBodyResponse() },
          { payload: addItemResponse("PVTI_new") },
          { payload: updateFieldResponse() },
        ];
        const result = await main(
          { repo: "mfittko/dev-loops", project: "1", item: 10, nextUp: true, column: "Todo" },
          { env: {}, runChild: mockRunChild(responses), cwd },
        );
        assert.equal(result.ok, true);
        assert.equal(result.item.status, "Todo");
      });
    });

    it("main() rejects --next-up + the OLD literal --column \"Next Up\" once next_up is renamed to \"Todo\"", async () => {
      await withTempCwd('tracker:\n  board:\n    number: 1\nqueue:\n  statusColumns:\n    next_up: "Todo"\n', async (cwd) => {
        await assert.rejects(
          () =>
            main(
              { repo: "mfittko/dev-loops", project: "1", item: 10, nextUp: true, column: "Next Up" },
              { env: {}, runChild: mockRunChild([]), cwd },
            ),
          /Conflicting --next-up and --column\/--status/,
        );
      });
    });

    it("main() fails CLOSED on a malformed .devloops when --next-up drives the target (no literal fallback)", async () => {
      // Genuinely un-parseable YAML → loadStateColumnMap surfaces an error;
      // --next-up must throw rather than silently querying the literal "Next Up".
      await withTempCwd("queue: renamed\n- broken\n", async (cwd) => {
        await assert.rejects(
          () =>
            main(
              { repo: "mfittko/dev-loops", project: "1", item: 10, nextUp: true },
              { env: {}, runChild: mockRunChild([]), cwd },
            ),
          /config read\/parse error/,
        );
      });
    });

    it("main() with an override-free .devloops still resolves --next-up to the default \"Next Up\" (hermetic cwd)", async () => {
      // Hermetic: explicit empty-config temp cwd so this can't break if the real
      // repo's .devloops ever gains a next_up override.
      await withTempCwd("tracker:\n  board:\n    number: 1\n", async (cwd) => {
        const responses = [
          { payload: userPayload() },
          { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
          { payload: getFieldsResponse([STATUS_FIELD]) },
          { payload: emptyItemsResponse() },
          { payload: resolveIssueResponse("I_kwDO_10") },
          { payload: refinedIssueBodyResponse() },
          { payload: addItemResponse("PVTI_new") },
          { payload: updateFieldResponse() },
        ];
        const result = await main(
          { repo: "mfittko/dev-loops", project: "1", item: 10, nextUp: true },
          { env: {}, runChild: mockRunChild(responses), cwd },
        );
        assert.equal(result.ok, true);
        assert.equal(result.item.status, "Next Up");
      });
    });
  });

  describe("refinement-artifact enqueue gate (issue #1251)", () => {
    it("throws MISSING_REFINEMENT_ARTIFACT (no mutation) for an un-refined issue + --next-up, interactive", async () => {
      const responses = [
        { payload: userPayload() },
        { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
        { payload: getFieldsResponse([STATUS_FIELD]) },
        { payload: emptyItemsResponse() },
        { payload: resolveIssueResponse("I_kwDO_10") },
        { payload: unrefinedIssueBodyResponse() },
        // No addItemResponse/updateFieldResponse: block must not mutate the board.
      ];
      try {
        await main(
          { repo: "mfittko/dev-loops", project: "1", item: 10, nextUp: true },
          { env: {}, runChild: mockRunChild(responses) },
        );
        assert.fail("should have thrown");
      } catch (err) {
        assert.equal(err.code, "MISSING_REFINEMENT_ARTIFACT");
        assert.match(err.message, /loop-grill/);
      }
    });

    it("diverts an un-refined issue + --next-up + --auto to the non-pickup park column", async () => {
      const responses = [
        { payload: userPayload() },
        { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
        { payload: getFieldsResponse([STATUS_FIELD]) },
        { payload: emptyItemsResponse() },
        { payload: resolveIssueResponse("I_kwDO_10") },
        { payload: unrefinedIssueBodyResponse() },
        { payload: addItemResponse("PVTI_new") },
        { payload: updateFieldResponse() },
      ];
      const result = await main(
        { repo: "mfittko/dev-loops", project: "1", item: 10, nextUp: true, auto: true },
        { env: {}, runChild: mockRunChild(responses) },
      );
      assert.equal(result.ok, true);
      assert.equal(result.item.status, "Backlog");
      assert.equal(result.refinement.refined, false);
      assert.equal(result.refinement.diverted, true);
      assert.equal(result.refinement.requestedColumn, "Next Up");
      assert.equal(result.refinement.parkedColumn, "Backlog");
      assert.match(result.refinement.reason, /loop-grill/);
    });

    it("lands an already-refined issue in Next Up untouched", async () => {
      const responses = [
        { payload: userPayload() },
        { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
        { payload: getFieldsResponse([STATUS_FIELD]) },
        { payload: emptyItemsResponse() },
        { payload: resolveIssueResponse("I_kwDO_10") },
        { payload: refinedIssueBodyResponse() },
        { payload: addItemResponse("PVTI_new") },
        { payload: updateFieldResponse() },
      ];
      const result = await main(
        { repo: "mfittko/dev-loops", project: "1", item: 10, nextUp: true },
        { env: {}, runChild: mockRunChild(responses) },
      );
      assert.equal(result.ok, true);
      assert.equal(result.item.status, "Next Up");
      assert.equal(result.refinement.refined, true);
    });

    it("lands a linked-doc-only refined issue in Next Up untouched", async () => {
      // The gate resolves the linked doc against the `cwd` option, which `main` passes as `repoRoot`.
      const dir = mkdtempSync(nodePath.join(tmpdir(), "add-queue-item-"));
      const sentinel = nodePath.resolve(`tmp/refinement/.add-queue-item-sentinel-${process.pid}`);
      mkdirSync(nodePath.dirname(sentinel), { recursive: true });
      writeFileSync(sentinel, "", "utf-8");
      mkdirSync(nodePath.join(dir, "tmp/refinement"), { recursive: true });
      writeFileSync(nodePath.join(dir, "tmp/refinement/10-plan.md"), "# Plan\n", "utf-8");
      try {
      try {
      const responses = [
        { payload: userPayload() },
        { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
        { payload: getFieldsResponse([STATUS_FIELD]) },
        { payload: emptyItemsResponse() },
        { payload: resolveIssueResponse("I_kwDO_10") },
        { payload: issueBodyResponse("## Plan\n\nSee tmp/refinement/10-plan.md for details.\n\n## Non-goals\n\n- None.\n") },
        { payload: addItemResponse("PVTI_new") },
        { payload: updateFieldResponse() },
      ];
      const result = await main(
        { repo: "mfittko/dev-loops", project: "1", item: 10, nextUp: true },
        { env: {}, runChild: mockRunChild(responses), cwd: dir },
      );
      assert.equal(result.ok, true);
      assert.equal(result.item.status, "Next Up");
      assert.equal(result.refinement.refined, true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
      assert.equal(existsSync(sentinel), true);
      } finally {
        rmSync(sentinel, { force: true });
      }
    });

    it("skips the gate for a non-pickup target column (default Backlog)", async () => {
      const responses = [
        { payload: userPayload() },
        { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
        { payload: getFieldsResponse([STATUS_FIELD]) },
        { payload: emptyItemsResponse() },
        { payload: resolveIssueResponse("I_kwDO_10") },
        // No gh-issue-view call expected: the gate only fires for pickup targets.
        { payload: addItemResponse("PVTI_new") },
        { payload: updateFieldResponse() },
      ];
      const result = await main(
        { repo: "mfittko/dev-loops", project: "1", item: 10 },
        { env: {}, runChild: mockRunChild(responses) },
      );
      assert.equal(result.ok, true);
      assert.equal(result.item.status, "Backlog");
      assert.equal(result.refinement, undefined);
    });

    it("skips the gate for a PR targeting --next-up", async () => {
      const responses = [
        { payload: userPayload() },
        { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
        { payload: getFieldsResponse([STATUS_FIELD]) },
        { payload: emptyItemsResponse() },
        { payload: resolvePrResponse("PR_kwDO_20") },
        // No gh-issue-view call expected: the gate is scoped to issues.
        { payload: addItemResponse("PVTI_pr") },
        { payload: updateFieldResponse() },
      ];
      const result = await main(
        { repo: "mfittko/dev-loops", project: "1", item: 20, nextUp: true },
        { env: {}, runChild: mockRunChild(responses) },
      );
      assert.equal(result.ok, true);
      assert.equal(result.item.status, "Next Up");
      assert.equal(result.refinement, undefined);
    });

    it("fails closed (COLUMN_NOT_FOUND) on divert when the configured park column is absent from the board", async () => {
      const dir = mkdtempSync(nodePath.join(tmpdir(), "add-queue-park-"));
      try {
        // queue.nonSuccessStatus names a column that does not exist in STATUS_FIELD.
        writeFileSync(nodePath.join(dir, ".devloops"), "queue:\n  nonSuccessStatus: \"Ice Box\"\n", "utf-8");
        const responses = [
          { payload: userPayload() },
          { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
          { payload: getFieldsResponse([STATUS_FIELD]) },
          { payload: emptyItemsResponse() },
          { payload: resolveIssueResponse("I_kwDO_10") },
          { payload: unrefinedIssueBodyResponse() },
          // No add/update mocks: the divert must fail before mutating the board.
        ];
        await assert.rejects(
          main(
            { repo: "mfittko/dev-loops", project: "1", item: 10, nextUp: true, auto: true },
            { env: {}, runChild: mockRunChild(responses), cwd: dir },
          ),
          (err) => err.code === "COLUMN_NOT_FOUND" && /Ice Box/.test(err.message),
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("fails closed (INVALID_STATUS) when the configured park column equals the pickup column", async () => {
      const dir = mkdtempSync(nodePath.join(tmpdir(), "add-queue-parkeqpickup-"));
      try {
        // nonSuccessStatus == the pickup column would divert an un-refined item
        // back into Next Up, defeating the gate — must fail closed.
        writeFileSync(nodePath.join(dir, ".devloops"), "queue:\n  nonSuccessStatus: \"Next Up\"\n", "utf-8");
        const responses = [
          { payload: userPayload() },
          { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
          { payload: getFieldsResponse([STATUS_FIELD]) },
          { payload: emptyItemsResponse() },
          { payload: resolveIssueResponse("I_kwDO_10") },
          { payload: unrefinedIssueBodyResponse() },
          // No add/update mocks: must fail before mutating the board.
        ];
        await assert.rejects(
          main(
            { repo: "mfittko/dev-loops", project: "1", item: 10, nextUp: true, auto: true },
            { env: {}, runChild: mockRunChild(responses), cwd: dir },
          ),
          (err) => err.code === "INVALID_STATUS" && /pickup column/.test(err.message),
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe("optional --project resolved from .devloops (#1035)", () => {
    function addResponses(project) {
      return [
        { payload: userPayload() },
        { payload: listUserProjectsResponse([project]) },
        { payload: getFieldsResponse([STATUS_FIELD]) },
        { payload: emptyItemsResponse() },
        { payload: resolveIssueResponse("I_kwDO_10") },
        { payload: addItemResponse("PVTI_new") },
        { payload: updateFieldResponse() },
      ];
    }

    async function withTempCwd(contents, fn) {
      const dir = mkdtempSync(nodePath.join(tmpdir(), "add-queue-cfg-"));
      try {
        if (contents !== null) writeFileSync(nodePath.join(dir, ".devloops"), contents, "utf-8");
        return await fn(dir);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    function noopStream() {
      return { write() {} };
    }

    it("main() resolves the board by title when --project is omitted (projectTitle)", async () => {
      const result = await main(
        { repo: "mfittko/dev-loops", projectTitle: "Dev Loop Queue", item: 10 },
        { env: {}, runChild: mockRunChild(addResponses(EXISTING_PROJECT)) },
      );
      assert.equal(result.ok, true);
      assert.equal(result.item.itemId, "PVTI_new");
    });

    it("main() fails closed with INVALID_PROJECT when neither --project nor projectTitle given", async () => {
      await assert.rejects(
        () => main({ repo: "mfittko/dev-loops", item: 10 }, { env: {}, runChild: mockRunChild([]) }),
        (e) => e.code === "INVALID_PROJECT" && /tracker\.board/.test(e.message),
      );
    });

    it("runCli resolves projectNumber from .devloops when --project omitted", async () => {
      await withTempCwd("tracker:\n  board:\n    number: 1\n", async (cwd) => {
        await runCli(["--repo", "mfittko/dev-loops", "--item", "10"], {
          env: {}, cwd, runChild: mockRunChild(addResponses(EXISTING_PROJECT)),
          stdout: noopStream(), stderr: noopStream(),
        });
        assert.equal(process.exitCode, 0);
      });
    });

    it("runCli resolves boardTitle from .devloops when --project omitted", async () => {
      await withTempCwd("tracker:\n  board:\n    title: \"Dev Loop Queue\"\n", async (cwd) => {
        await runCli(["--repo", "mfittko/dev-loops", "--item", "10"], {
          env: {}, cwd, runChild: mockRunChild(addResponses(EXISTING_PROJECT)),
          stdout: noopStream(), stderr: noopStream(),
        });
        assert.equal(process.exitCode, 0);
      });
    });

    it("runCli: explicit --project wins over .devloops", async () => {
      const other = { id: "PVT_flag", number: 9, title: "Flag Project", url: "u" };
      await withTempCwd("tracker:\n  board:\n    number: 1\n", async (cwd) => {
        // Only project #9 is returned; if .devloops (#1) had won, resolution would 404.
        await runCli(["--repo", "mfittko/dev-loops", "--project", "9", "--item", "10"], {
          env: {}, cwd, runChild: mockRunChild(addResponses(other)),
          stdout: noopStream(), stderr: noopStream(),
        });
        assert.equal(process.exitCode, 0);
      });
    });

    it("runCli exits 1 with the shared missing-value text when --repo has no value", async () => {
      let err = "";
      await runCli(["--repo"], {
        env: {}, cwd: defaultCwd, runChild: mockRunChild([]),
        stdout: noopStream(), stderr: { write(s) { err += s; } },
      });
      assert.equal(process.exitCode, 1);
      assert.match(err, /Missing value for --repo/);
      process.exitCode = 0;
    });

    it("runCli fails closed (exit 1) when neither --project nor .devloops resolves", async () => {
      await withTempCwd(null, async (cwd) => {
        let err = "";
        await runCli(["--repo", "mfittko/dev-loops", "--item", "10"], {
          env: {}, cwd, runChild: mockRunChild([]),
          stdout: noopStream(), stderr: { write(s) { err += s; } },
        });
        assert.equal(process.exitCode, 1);
        assert.match(err, /INVALID_PROJECT/);
        process.exitCode = 0; // avoid leaking a failure code into the test runner
      });
    });
  });

  describe("QUEUE-NEXT-UP-OWNERSHIP (pickup-column ownership)", () => {
    const GRAPHQL_PREFIX = () => [
      { payload: userPayload() },
      { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
      { payload: getFieldsResponse([STATUS_FIELD]) },
      { payload: emptyItemsResponse() },
      { payload: resolveIssueResponse("I_kwDO_10") },
    ];
    const WRITES = () => [{ payload: addItemResponse("PVTI_new") }, { payload: updateFieldResponse() }];
    const ARGS = { repo: "mfittko/dev-loops", project: "1", item: 10, nextUp: true };
    const isEdit = (a) => a[0] === "issue" && a[1] === "edit";
    const isMutation = (a) => a.some((x) => typeof x === "string" && /mutation/u.test(x));
    const indexOf = (calls, pred) => calls.findIndex(pred);

    it("assigns @me to an unassigned refined issue before the add and Status mutations", async () => {
      const calls = [];
      const result = await main(ARGS, {
        env: {},
        runChild: mockRunChild([...GRAPHQL_PREFIX(), { payload: refinedIssueBodyResponse() }, ...WRITES()], { assignees: [], calls }),
      });
      assert.equal(result.item.status, "Next Up");
      const edit = indexOf(calls, isEdit);
      assert.ok(edit >= 0, "expected an issue edit");
      assert.deepEqual(calls[edit].slice(-2), ["--add-assignee", "@me"]);
      assert.ok(edit < indexOf(calls, isMutation), "the assignee write must precede the first board mutation");
    });

    for (const auto of [false, true]) {
      it(`refuses an issue assigned only to another human with no write (auto=${auto})`, async () => {
        const calls = [];
        await assert.rejects(
          () => main({ ...ARGS, auto }, {
            env: {},
            runChild: mockRunChild([...GRAPHQL_PREFIX(), { payload: auto ? unrefinedIssueBodyResponse() : refinedIssueBodyResponse() }], { assignees: [{ login: "alice" }], viewer: "viewerlogin", calls }),
          }),
          (err) => err.code === "ASSIGNED_TO_OTHER" && /alice/u.test(err.message) && /dev-loops loop startup --pr <pr> --review/u.test(err.message),
        );
        assert.equal(calls.some(isEdit) || calls.some(isMutation), false);
      });
    }

    it("names only the other assignee when the viewer is co-assigned", async () => {
      await assert.rejects(
        () => main(ARGS, {
          env: {},
          runChild: mockRunChild([...GRAPHQL_PREFIX(), { payload: refinedIssueBodyResponse() }], { assignees: [{ login: "viewerlogin" }, { login: "alice" }], viewer: "viewerlogin" }),
        }),
        (err) => err.code === "ASSIGNED_TO_OTHER" && /alice/u.test(err.message) && !/viewerlogin/u.test(err.message),
      );
    });

    it("exits 4 from the CLI on ASSIGNED_TO_OTHER", async () => {
      let err = "";
      await runCli(["--repo", "mfittko/dev-loops", "--project", "1", "--item", "10", "--next-up"], {
        env: {}, cwd: defaultCwd,
        runChild: mockRunChild([...GRAPHQL_PREFIX(), { payload: refinedIssueBodyResponse() }], { assignees: [{ login: "alice" }] }),
        stdout: { write() {} }, stderr: { write(s) { err += s; } },
      });
      assert.equal(process.exitCode, 4);
      assert.match(err, /ASSIGNED_TO_OTHER/);
      process.exitCode = 0;
    });

    it("makes no assignee write for an issue assigned to the viewer alone or to Copilot", async () => {
      for (const [assignees, viewer] of [[[{ login: "viewerlogin" }], "viewerlogin"], [[{ login: "copilot-swe-agent" }], null]]) {
        const calls = [];
        const result = await main(ARGS, {
          env: {},
          runChild: mockRunChild([...GRAPHQL_PREFIX(), { payload: refinedIssueBodyResponse() }, ...WRITES()], { assignees, viewer, calls }),
        });
        assert.equal(result.item.status, "Next Up");
        assert.equal(calls.some(isEdit), false);
        // The Copilot case resolves no viewer login.
        assert.equal(calls.some((a) => a[0] === "api" && a[1] === "user"), viewer !== null);
      }
    });

    it("makes no assignee write when the interactive refinement gate blocks", async () => {
      const calls = [];
      await assert.rejects(
        () => main(ARGS, {
          env: {},
          runChild: mockRunChild([...GRAPHQL_PREFIX(), { payload: unrefinedIssueBodyResponse() }], { assignees: [], calls }),
        }),
        (err) => err.code === "MISSING_REFINEMENT_ARTIFACT",
      );
      assert.equal(calls.some(isEdit), false);
    });

    it("makes no assignee write when --auto diverts the issue to the park column", async () => {
      const calls = [];
      const result = await main({ ...ARGS, auto: true }, {
        env: {},
        runChild: mockRunChild([...GRAPHQL_PREFIX(), { payload: unrefinedIssueBodyResponse() }, ...WRITES()], { assignees: [], calls }),
      });
      assert.equal(result.refinement.diverted, true);
      assert.equal(calls.some(isEdit), false);
    });

    it("refuses with no write when the assignee read fails", async () => {
      const calls = [];
      await assert.rejects(
        () => main(ARGS, {
          env: {},
          runChild: mockRunChild([...GRAPHQL_PREFIX(), { payload: refinedIssueBodyResponse() }], { assignees: new Error("boom"), calls }),
        }),
        /gh issue view 10 failed: boom/u,
      );
      assert.equal(calls.some(isEdit) || calls.some(isMutation), false);
    });
  });

  describe("QUEUE-NEXT-UP-PRIORITY-ORDER (pickup-column write)", () => {
    const isPosition = (a) => a.some((x) => typeof x === "string" && x.includes("updateProjectV2ItemPosition"));
    const positionResponse = { payload: { data: { updateProjectV2ItemPosition: { clientMutationId: null } } } };
    const labeled = (response, ...names) => {
      response.data.repository.issueOrPullRequest.labels = { nodes: names.map((name) => ({ name })) };
      return response;
    };
    const listing = () => ({
      payload: {
        data: {
          node: {
            items: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                { ...makeItemNode("PVTI_a", { ...makeContent("Issue", 1), labels: { nodes: [{ name: "prio:0" }] } }, "Next Up") },
                { ...makeItemNode("PVTI_b", { ...makeContent("Issue", 2), labels: { nodes: [{ name: "prio:1" }] } }, "Next Up") },
              ],
            },
          },
        },
      },
    });
    const prefix = (items = []) => [
      { payload: userPayload() },
      { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
      { payload: getFieldsResponse([STATUS_FIELD]) },
      { payload: issueSideItemsResponse(items) },
    ];

    it("places a new --next-up card by priority after its Status write", async () => {
      const calls = [];
      const responses = [
        ...prefix(),
        { payload: labeled(resolveIssueResponse("I_kwDO_10"), "prio:1") },
        { payload: refinedIssueBodyResponse() },
        { payload: addItemResponse("PVTI_new") },
        { payload: updateFieldResponse() },
        listing(),
        positionResponse,
      ];
      const result = await main({ repo: "mfittko/dev-loops", project: "1", item: 10, nextUp: true }, { env: {}, runChild: mockRunChild(responses, { calls }) });
      assert.deepEqual(result.placement, { ok: true, afterId: "PVTI_b" });
      const positions = calls.filter(isPosition);
      assert.equal(positions.length, 1);
      assert.ok(positions[0].includes("itemId=PVTI_new") && positions[0].includes("afterId=PVTI_b"));
    });

    async function withPriorities(yaml, fn) {
      const cwd = mkdtempSync(nodePath.join(tmpdir(), "add-queue-priorities-"));
      writeFileSync(nodePath.join(cwd, ".devloops"), `version: 1\npriorities: ${yaml}\n`);
      try {
        return await fn(cwd);
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    }

    it("places by the configured labels with a renamed .devloops", async () => {
      await withPriorities('{ P0: "now", P1: "soon" }', async (cwd) => {
        const board = listing();
        const [a] = board.payload.data.node.items.nodes;
        a.content.labels.nodes = [{ name: "now" }];
        const responses = [
          ...prefix(),
          { payload: labeled(resolveIssueResponse("I_kwDO_10"), "soon") },
          { payload: refinedIssueBodyResponse() },
          { payload: addItemResponse("PVTI_new") },
          { payload: updateFieldResponse() },
          board,
          positionResponse,
        ];
        const result = await main({ repo: "mfittko/dev-loops", project: "1", item: 10, nextUp: true }, { env: {}, cwd, runChild: mockRunChild(responses) });
        // The "prio:1" card has no level here, so the "soon" card lands above it.
        assert.deepEqual(result.placement, { ok: true, afterId: "PVTI_a" });
      });
    });

    for (const target of [{ nextUp: true }, { column: "Next Up" }]) {
      it(`stops with CONFIG_ERROR before any gh call on a malformed priorities key (${JSON.stringify(target)})`, async () => {
        await withPriorities('{ P4: "later" }', async (cwd) => {
          const calls = [];
          await assert.rejects(
            () => main({ repo: "mfittko/dev-loops", project: "1", item: 10, ...target }, { env: {}, cwd, runChild: mockRunChild([], { calls }) }),
            (err) => err.code === "CONFIG_ERROR" && /priorities/.test(err.message),
          );
          assert.equal(calls.length, 0);
        });
      });
    }

    it('stops with CONFIG_ERROR before any gh call on an unparseable .devloops with --column "Next Up"', async () => {
      await withPriorities('{ P0: "now"', async (cwd) => {
        const calls = [];
        await assert.rejects(
          () => main({ repo: "mfittko/dev-loops", project: "1", item: 10, column: "Next Up" }, { env: {}, cwd, runChild: mockRunChild([], { calls }) }),
          (err) => err.code === "CONFIG_ERROR" && /config read\/parse error/.test(err.message),
        );
        assert.equal(calls.length, 0);
      });
    });

    it("reports an unparseable .devloops, not a flag conflict, with --next-up and --column Ready", async () => {
      await withPriorities('{ P0: "now"', async (cwd) => {
        const calls = [];
        await assert.rejects(
          () => main({ repo: "mfittko/dev-loops", project: "1", item: 10, nextUp: true, column: "Ready" }, { env: {}, cwd, runChild: mockRunChild([], { calls }) }),
          (err) => err.code === "CONFIG_ERROR" && /config read\/parse error/.test(err.message),
        );
        assert.equal(calls.length, 0);
      });
    });

    it("places a present card that has no Status", async () => {
      const calls = [];
      const responses = [
        ...prefix([makeItemNode("PVTI_existing", makeContent("Issue", 10), null)]),
        { payload: labeled(resolveIssueResponse("I_kwDO_10"), "prio:0") },
        { payload: refinedIssueBodyResponse() },
        { payload: updateFieldResponse() },
        listing(),
        positionResponse,
      ];
      const result = await main({ repo: "mfittko/dev-loops", project: "1", item: 10, column: "Next Up" }, { env: {}, runChild: mockRunChild(responses, { calls }) });
      assert.deepEqual(result.placement, { ok: true, afterId: "PVTI_a" });
      assert.ok(calls.filter(isPosition)[0].includes("itemId=PVTI_existing"));
    });

    it("makes no position call for a present card that already has a Status", async () => {
      const calls = [];
      const result = await main(
        { repo: "mfittko/dev-loops", project: "1", item: 10, column: "Next Up" },
        { env: {}, runChild: mockRunChild(prefix([makeItemNode("PVTI_existing", makeContent("Issue", 10), "Backlog")]), { calls }) },
      );
      assert.equal(result.placement, undefined);
      assert.equal(calls.some(isPosition), false);
    });

    it("makes no position call for --column Backlog or a headless --auto divert", async () => {
      for (const [args, middle] of [
        [{ column: "Backlog" }, []],
        [{ nextUp: true, auto: true }, [{ payload: unrefinedIssueBodyResponse() }]],
      ]) {
        const calls = [];
        const responses = [...prefix(), { payload: resolveIssueResponse("I_kwDO_10") }, ...middle, { payload: addItemResponse("PVTI_new") }, { payload: updateFieldResponse() }];
        const result = await main({ repo: "mfittko/dev-loops", project: "1", item: 10, ...args }, { env: {}, runChild: mockRunChild(responses, { calls }) });
        assert.equal(result.item.status, "Backlog");
        assert.equal(result.placement, undefined);
        assert.equal(calls.some(isPosition), false);
      }
    });

    for (const [name, tail] of [
      ["board read", [{ error: "gh: simulated read failure" }]],
      ["position mutation", [listing(), { error: "gh: simulated mutation failure" }]],
    ]) {
      it(`keeps the Status write and reports placement ok:false when the ${name} fails`, async () => {
        const responses = [...prefix(), { payload: resolveIssueResponse("I_kwDO_10") }, { payload: refinedIssueBodyResponse() }, { payload: addItemResponse("PVTI_new") }, { payload: updateFieldResponse() }, ...tail];
        const result = await main({ repo: "mfittko/dev-loops", project: "1", item: 10, nextUp: true }, { env: {}, runChild: mockRunChild(responses) });
        assert.equal(result.item.status, "Next Up");
        assert.equal(result.placement.ok, false);
        assert.match(result.placement.reason, /simulated (read|mutation) failure.*queue reorder/u);
      });
    }
  });
});
