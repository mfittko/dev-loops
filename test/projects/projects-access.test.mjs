import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  validateProjectsRepo,
  discoverProjects,
  extractStatus,
  classifyQueueExitCode,
} from "@dev-loops/core/projects/projects-access";
import { createGitHubClient } from "../../packages/core/src/github/ci-issue-transport.mts";
import { readFieldValue, resolveBoardOwner, resolveFieldOption, resolveProjectItem } from "../../packages/core/src/projects/board-access.mts";
import { FAKE_GITHUB_ENV, fakeGitHubFetch } from "../_github-fake.mjs";

// A client whose GraphQL requests `answer(body)` serves.
const clientOf = (answer) => createGitHubClient({
  env: FAKE_GITHUB_ENV,
  fetch: fakeGitHubFetch({ "POST /graphql": (_url, body) => answer(body) }).fetch,
});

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

describe("discoverProjects", () => {
  it("selects the root of the owner kind", async () => {
    for (const [kind, root] of [["user", "user"], ["org", "organization"]]) {
      const client = await clientOf(() => ({ data: { [root]: { projectsV2: conn([{ id: kind, number: 9 }]) } } }));
      assert.deepEqual((await discoverProjects("acme", kind, client)).map((p) => p.id), [kind]);
    }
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
  const respond = (payload, queries = []) => clientOf(({ query }) => {
    queries.push(query);
    return payload;
  });
  const item = (value) => ({ id: "I_1", project: { id: "P_1" }, fieldValueByName: value, content: { repository: { nameWithOwner: "a/b" } } });
  const onItem = (value) => ({ data: { repository: { issueOrPullRequest: { projectItems: conn([item(value)]) } } } });
  const lookup = async (itemRef, payload, queries, fieldName = "Stage") =>
    resolveProjectItem({ projectId: "P_1", repo: "a/b", itemRef, fieldName, client: await respond(payload, queries) });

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

  it("finds an item by id when the repository differs only in case", async () => {
    const node = { ...item({ name: "Review" }), content: { repository: { nameWithOwner: "A/B" } } };
    assert.equal((await lookup({ kind: "id", value: "I_1" }, { data: { node } })).id, "I_1");
  });

  it("refuses a content lookup page without hasNextPage, and a repeated cursor", async () => {
    const page = (pageInfo) => ({ data: { repository: { issueOrPullRequest: { projectItems: { nodes: [], pageInfo } } } } });
    await assert.rejects(lookup({ kind: "number", value: 1 }, page(undefined)), { code: "GH_API_ERROR", message: /hasNextPage is missing/ });
    await assert.rejects(lookup({ kind: "number", value: 1 }, page({ hasNextPage: true, endCursor: "c" })), { code: "GH_API_ERROR", message: /endCursor repeated/ });
  });

  it("refuses a content lookup without projectItems, so a present item never reads as absent", async () => {
    await assert.rejects(lookup({ kind: "number", value: 1 }, { data: { repository: { issueOrPullRequest: {} } } }), { code: "GH_API_ERROR", message: /projectItems is missing/ });
  });

  it("probes the organization only after a GraphQL error of the user probe", async () => {
    let probes = 0;
    const client = await clientOf(() => {
      probes += 1;
      return new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401, headers: { "content-type": "application/json" } });
    });
    await assert.rejects(resolveBoardOwner("acme", client), (error) => error.code !== "NO_USER_ID");
    assert.equal(probes, 1);
  });

  it("names Stage in the error of a failed lookup", async () => {
    await assert.rejects(lookup({ kind: "number", value: 1 }, onItem({})), { code: "GH_API_ERROR", message: "Stage lookup failed for project item I_1" });
  });

  it("resolves a Stage option and names Stage when the field or the option is missing", async () => {
    const stage = { id: "F_1", name: "Stage", options: [{ id: "o1", name: "Review" }] };
    const resolve = async (fields, optionName) => resolveFieldOption({
      project: { id: "P_1", title: "Board", number: 3 },
      fieldName: "Stage",
      optionName,
      client: await respond({ data: { node: { fields: conn(fields) } } }),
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
