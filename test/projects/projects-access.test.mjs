import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  validateProjectsRepo,
  paginateNodes,
  discoverProjects,
  listProjectFields,
  extractStatus,
  classifyQueueExitCode,
} from "@dev-loops/core/projects/projects-access";
import { readFieldValue, resolveFieldOption, resolveProjectItem } from "../../packages/core/src/projects/board-access.mjs";

// Mock runChild: returns queued gh-graphql payloads in order, and records the
// `--field after=<cursor>` value seen on each call so cursor forwarding is
// observable. A response may carry { error } to simulate a non-zero gh exit.
function mockRunChild(responses) {
  const afterSeen = [];
  let i = 0;
  const runChild = async (_cmd, args) => {
    const idx = args.indexOf("--field");
    // Find the after=... field arg, if any.
    let after = null;
    for (let a = 0; a < args.length - 1; a++) {
      if (args[a] === "--field" && args[a + 1].startsWith("after=")) after = args[a + 1].slice("after=".length);
    }
    afterSeen.push(after);
    void idx;
    if (i >= responses.length) throw new Error(`Unexpected gh call #${i + 1} (only ${responses.length} mocked)`);
    const resp = responses[i++];
    if (resp.error) return { code: 1, stdout: "", stderr: resp.error };
    return { code: 0, stdout: JSON.stringify(resp.payload), stderr: "" };
  };
  return { runChild, afterSeen };
}

const conn = (nodes, { hasNextPage = false, endCursor = null } = {}) => ({ nodes, pageInfo: { hasNextPage, endCursor } });

describe("validateProjectsRepo", () => {
  it("returns the input unchanged for a valid owner/name", () => {
    assert.equal(validateProjectsRepo("mfittko/dev-loops"), "mfittko/dev-loops");
    assert.equal(validateProjectsRepo("a/b"), "a/b");
    assert.equal(validateProjectsRepo("Org-1/repo.name_2"), "Org-1/repo.name_2");
  });

  for (const [label, value] of [
    ["empty", ""],
    ["missing", undefined],
    ["non-string", 5],
    ["leading whitespace", " a/b"],
    ["trailing whitespace", "a/b "],
    ["no slash", "owneronly"],
    ["empty owner", "/name"],
    ["empty name", "owner/"],
    ["owner ends with dash-only rule", "-owner/name"],
    ["name with slash", "owner/na/me"],
  ]) {
    it(`throws INVALID_REPO for ${label}`, () => {
      assert.throws(() => validateProjectsRepo(value), (err) => err.code === "INVALID_REPO");
    });
  }
});

describe("paginateNodes", () => {
  it("concatenates pages in order and forwards endCursor as the next after", async () => {
    const { runChild, afterSeen } = mockRunChild([
      { payload: { data: { c: conn([1, 2], { hasNextPage: true, endCursor: "CUR1" }) } } },
      { payload: { data: { c: conn([3, 4], { hasNextPage: true, endCursor: "CUR2" }) } } },
      { payload: { data: { c: conn([5], { hasNextPage: false }) } } },
    ]);
    const nodes = await paginateNodes({
      query: "q",
      variables: { projectId: "P" },
      selectConnection: (p) => p?.data?.c,
      env: {},
      runChild,
      entity: "items",
    });
    assert.deepEqual(nodes, [1, 2, 3, 4, 5]);
    // First call has no after; subsequent calls forward the prior endCursor.
    assert.deepEqual(afterSeen, [null, "CUR1", "CUR2"]);
  });

  it("returns a single page without setting after", async () => {
    const { runChild, afterSeen } = mockRunChild([
      { payload: { data: { c: conn([{ id: "x" }], { hasNextPage: false }) } } },
    ]);
    const nodes = await paginateNodes({ query: "q", selectConnection: (p) => p?.data?.c, env: {}, runChild });
    assert.deepEqual(nodes, [{ id: "x" }]);
    assert.deepEqual(afterSeen, [null]);
  });

  it("fails closed with GH_API_ERROR when hasNextPage is true but endCursor is missing", async () => {
    const { runChild } = mockRunChild([
      { payload: { data: { c: conn([1], { hasNextPage: true, endCursor: null }) } } },
    ]);
    await assert.rejects(
      paginateNodes({ query: "q", selectConnection: (p) => p?.data?.c, env: {}, runChild, entity: "items" }),
      (err) => err.code === "GH_API_ERROR" && /Invalid items payload/.test(err.message),
    );
  });

  it("treats a missing connection as an empty final page", async () => {
    const { runChild } = mockRunChild([{ payload: { data: {} } }]);
    const nodes = await paginateNodes({ query: "q", selectConnection: (p) => p?.data?.c, env: {}, runChild });
    assert.deepEqual(nodes, []);
  });
});

describe("discoverProjects", () => {
  it("selects the user root and traverses all pages when kind is not org", async () => {
    const { runChild } = mockRunChild([
      { payload: { data: { user: { projectsV2: conn([{ id: "a", number: 1 }], { hasNextPage: true, endCursor: "C" }) } } } },
      { payload: { data: { user: { projectsV2: conn([{ id: "b", number: 2 }], { hasNextPage: false }) } } } },
    ]);
    const projects = await discoverProjects("octocat", "user", {}, runChild);
    assert.deepEqual(projects.map((p) => p.number), [1, 2]);
  });

  it("selects the organization root when kind is org", async () => {
    const { runChild } = mockRunChild([
      { payload: { data: { organization: { projectsV2: conn([{ id: "o", number: 9 }], { hasNextPage: false }) } } } },
    ]);
    const projects = await discoverProjects("acme", "org", {}, runChild);
    assert.deepEqual(projects.map((p) => p.id), ["o"]);
  });
});

describe("listProjectFields", () => {
  it("traverses the single-select field connection to completion", async () => {
    const f = (name) => ({ id: name, name, options: [] });
    const { runChild } = mockRunChild([
      { payload: { data: { node: { fields: conn([f("Status")], { hasNextPage: true, endCursor: "C" }) } } } },
      { payload: { data: { node: { fields: conn([f("Priority")], { hasNextPage: false }) } } } },
    ]);
    const fields = await listProjectFields("P", {}, runChild);
    assert.deepEqual(fields.map((x) => x.name), ["Status", "Priority"]);
  });
});

describe("extractStatus", () => {
  it("returns the name of the first field value owned by the Status field", () => {
    const node = {
      fieldValues: {
        nodes: [
          { field: { name: "Priority" }, name: "High" },
          { field: { name: "Status" }, name: "In Progress" },
          { field: { name: "Status" }, name: "Done" },
        ],
      },
    };
    assert.equal(extractStatus(node), "In Progress");
  });

  it("returns null when no Status field value is present", () => {
    assert.equal(extractStatus({ fieldValues: { nodes: [{ field: { name: "Priority" }, name: "High" }] } }), null);
    assert.equal(extractStatus({ fieldValues: { nodes: [] } }), null);
    assert.equal(extractStatus({}), null);
    assert.equal(extractStatus(null), null);
  });

  it("skips malformed field-value entries without a field", () => {
    const node = { fieldValues: { nodes: [null, { name: "orphan" }, { field: { name: "Status" }, name: "Next Up" }] } };
    assert.equal(extractStatus(node), "Next Up");
  });
});

describe("board-access with a field other than Status", () => {
  const respond = (payload, queries = []) => async (_cmd, args) => {
    queries.push(args.find((arg) => arg.startsWith("query=")));
    return { code: 0, stdout: JSON.stringify(payload), stderr: "" };
  };
  const item = (value) => ({ id: "I_1", project: { id: "P_1" }, fieldValueByName: value, content: { repository: { nameWithOwner: "a/b" } } });
  const onItem = (value) => ({ data: { repository: { issueOrPullRequest: { projectItems: conn([item(value)]) } } } });
  const lookup = (itemRef, payload, queries, fieldName = "Stage") =>
    resolveProjectItem({ projectId: "P_1", repo: "a/b", itemRef, fieldName, env: {}, runChild: respond(payload, queries) });

  it("asks the item queries for Stage and reads its value from both item shapes", async () => {
    for (const [itemRef, payload] of [
      [{ kind: "number", value: 1 }, onItem({ name: "Review" })],
      [{ kind: "id", value: "I_1" }, { data: { node: item({ name: "Review" }) } }],
    ]) {
      const queries = [];
      const node = await lookup(itemRef, payload, queries);
      assert.ok(queries[0].includes('fieldValueByName(name: "Stage")'), queries[0]);
      assert.equal(readFieldValue(node, "Stage"), "Review");
    }
    const listed = { fieldValues: { nodes: [{ field: { name: "Status" }, name: "Done" }, { field: { name: "Stage" }, name: "Review" }] } };
    assert.equal(readFieldValue(listed, "Stage"), "Review");
  });

  it("escapes a field name with a double quote in the query", async () => {
    const queries = [];
    await lookup({ kind: "number", value: 1 }, onItem({ name: "Review" }), queries, 'My "Stage"');
    assert.ok(queries[0].includes('fieldValueByName(name: "My \\"Stage\\"")'), queries[0]);
  });

  it("names Stage in the error of a failed lookup", async () => {
    await assert.rejects(lookup({ kind: "number", value: 1 }, onItem({})), { code: "GH_API_ERROR", message: "Stage lookup failed for project item I_1" });
  });

  it("resolves a Stage option and names Stage when the field or the option is missing", async () => {
    const stage = { id: "F_1", name: "Stage", options: [{ id: "o1", name: "Review" }] };
    const resolve = (fields, optionName) => resolveFieldOption({
      project: { id: "P_1", title: "Board", number: 3 },
      fieldName: "Stage",
      optionName,
      env: {},
      runChild: respond({ data: { node: { fields: conn(fields) } } }),
    });
    assert.deepEqual(await resolve([stage], "Review"), { field: stage, option: stage.options[0] });
    assert.deepEqual(await resolve([stage]), { field: stage, option: null });
    await assert.rejects(resolve([], "Review"), { code: "FIELD_NOT_FOUND", message: 'Stage field not found in project "Board" (number 3)' });
    await assert.rejects(resolve([stage], "Nope"), { code: "COLUMN_NOT_FOUND", message: 'Column "Nope" not found in Stage field. Available: Review' });
  });
});

describe("classifyQueueExitCode", () => {
  it("maps INVALID_* to 1, *_NOT_FOUND to 3, MISSING_REFINEMENT_ARTIFACT to 4 and the rest to 2", () => {
    const table = [
      ["INVALID_ITEM", 1],
      ["INVALID_REPO", 1],
      ["INVALID_ARGS", 1],
      ["ITEM_NOT_FOUND", 3],
      ["PROJECT_NOT_FOUND", 3],
      ["CONTENT_NOT_FOUND", 3],
      ["MISSING_REFINEMENT_ARTIFACT", 4],
      ["GH_API_ERROR", 2],
      [undefined, 2],
    ];
    for (const [code, exit] of table) {
      assert.equal(classifyQueueExitCode({ code }), exit, String(code));
    }
  });
});
