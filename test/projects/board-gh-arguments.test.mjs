// The full `gh` argument lists of the board commands, with query texts and call order.
// The snapshot is the recorded contract: a change to a board query or argument form must show here.
import { afterAll, describe, expect, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { main as add } from "../../scripts/projects/add-queue-item.mjs";
import { main as list } from "../../scripts/projects/list-queue-items.mjs";
import { main as move } from "../../scripts/projects/move-queue-item.mjs";
import { main as reorder } from "../../scripts/projects/reorder-queue-item.mjs";
import { existingProject, fieldsResponse, itemNodeResponse, issueSideItemsResponse, itemsByContentResponse, statusField } from "./_fixtures.mjs";

const cwd = mkdtempSync(nodePath.join(tmpdir(), "board-gh-args-"));
afterAll(() => rmSync(cwd, { recursive: true, force: true }));

const repo = "acme/repo";
const boardItem = (number, typename) => ({
  id: `PVTI_${number}`,
  fieldValues: { nodes: [{ field: { id: "PVTSSF_status", name: "Status" }, name: "Next Up" }] },
  content: { __typename: typename, number, repository: { nameWithOwner: repo }, labels: { nodes: [] } },
});

// Answers each gh call by its arguments, and records them. `lookup` is the item the lookups find.
function recorder({ lookup = null } = {}) {
  const calls = [];
  const runChild = async (_command, args) => {
    calls.push(args);
    const out = (payload) => ({ code: 0, stdout: JSON.stringify(payload), stderr: "" });
    if (args[0] === "issue") return out({ assignees: [{ login: "copilot-swe-agent" }] });
    const query = args.find((arg) => arg.startsWith("query=")) ?? "";
    const number = Number(args.find((arg) => arg.startsWith("number="))?.slice("number=".length));
    const projects = { projectsV2: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [existingProject()] } };
    if (query.includes("updateProjectV2ItemPosition")) return out({ data: { updateProjectV2ItemPosition: { clientMutationId: null } } });
    if (query.includes("updateProjectV2ItemFieldValue")) return out({ data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: "PVTI_10" } } } });
    if (query.includes("addProjectV2ItemById")) return out({ data: { addProjectV2ItemById: { item: { id: "PVTI_10" } } } });
    if (query.includes("projectsV2(")) return out({ data: query.includes("organization(") ? { organization: projects } : { user: projects } });
    if (query.includes("fields(first")) return out(fieldsResponse([statusField()]));
    if (query.includes("items(first:100, after")) return out(itemsByContentResponse([boardItem(11, "Issue"), boardItem(10, "Issue")]));
    if (query.includes("... on ProjectV2Item {")) return out(itemNodeResponse(boardItem(10, "Issue")));
    if (query.includes("projectItems(")) return out(issueSideItemsResponse(lookup ? [boardItem(number, lookup)] : []));
    if (query.includes("lastEditedAt")) return out({ body: "## AC / DoD matrix\n\n| Criterion outcome | Required completion evidence |\n|---|---|\n| it works | a test |\n\n## Non-goals\n\n- None.\n" });
    if (query.includes("issueOrPullRequest")) return out({ data: { repository: { issueOrPullRequest: { id: "PR_10", __typename: "PullRequest", labels: { nodes: [] } } } } });
    if (query.includes("user(login")) return out({ data: { user: { id: "U_1" } } });
    throw new Error(`Unexpected gh call: ${args.join(" ")}`);
  };
  return { calls, deps: { env: {}, runChild, cwd } };
}

// One line per gh call keeps the record small.
const lines = (calls) => calls.map((args) => JSON.stringify(args));

describe("board gh argument lists", () => {
  it("queue list, project by number", async () => {
    const { calls, deps } = recorder();
    assert.equal((await list({ repo, project: "1" }, deps)).ok, true);
    expect(lines(calls)).toMatchSnapshot();
  });

  it("queue move by number into Next Up, project by title", async () => {
    const { calls, deps } = recorder();
    const node = boardItem(10, "Issue");
    node.fieldValues.nodes[0].name = "Backlog";
    const inner = deps.runChild;
    deps.runChild = async (command, args) => {
      const response = await inner(command, args);
      if (!args.some((arg) => arg.includes("projectItems("))) return response;
      return { ...response, stdout: JSON.stringify(issueSideItemsResponse([node])) };
    };
    const result = await move({ repo, projectTitle: "Dev Loop Queue", item: "10", toColumn: "Next Up" }, deps);
    assert.equal(result.placement.ok, true);
    expect(lines(calls)).toMatchSnapshot();
  });

  it("queue move by node id, organization board address", async () => {
    const { calls, deps } = recorder();
    const result = await move({ repo, project: "https://github.com/orgs/acme/projects/1", item: "PVTI_10", toColumn: "Done" }, deps);
    assert.equal(result.item.newColumn, "Done");
    expect(lines(calls)).toMatchSnapshot();
  });

  it("queue add --next-up for a PR, project by number", async () => {
    const { calls, deps } = recorder();
    const result = await add({ repo, project: "1", item: 10, nextUp: true }, deps);
    assert.equal(result.placement.ok, true);
    expect(lines(calls)).toMatchSnapshot();
  });

  it("queue reorder order, project by title", async () => {
    const { calls, deps } = recorder({ lookup: "Issue" });
    const result = await reorder({ repo, projectTitle: "Dev Loop Queue", _subcommand: "order", _positional: ["10", "11"] }, deps);
    assert.equal(result.moves.length, 2);
    expect(lines(calls)).toMatchSnapshot();
  });
});
