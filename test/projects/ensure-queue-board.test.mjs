import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { main, STANDARD_COLUMNS } from "../../scripts/projects/ensure-queue-board.mts";
import { userPayload, orgPayload, noUserPayload, statusField, existingProject } from "./_fixtures.mjs";
import { useGhBridge } from "../_helpers.mjs";

// ── Helpers ─────────────────────────────────────────────────────────────

const mockRunChild = (responses) => useGhBridge(ghMock(responses));
function ghMock(responses) {
  let callIndex = 0;
  return async (_cmd, args, _env) => {
    if (callIndex >= responses.length) {
      throw new Error(`Unexpected gh call #${callIndex + 1} (only ${responses.length} mocked)`);
    }
    const resp = responses[callIndex++];
    if (resp.error) {
      return { code: 1, stdout: "", stderr: resp.error };
    }
    return { code: 0, stdout: JSON.stringify(resp.payload), stderr: "" };
  };
}

/** Records every gh argv in `calls` while replaying `responses`. */
function recordingRunChild(responses, calls) {
  const mocked = mockRunChild(responses);
  return useGhBridge(async (cmd, args, env) => { calls.push(args); return mocked(cmd, args, env); });
}

/** Rebuilds the option list of the update call the way gh does: a repeated key starts a new element. */
function sentOptions(calls) {
  const update = calls.find((args) => args.some((arg) => arg.includes("updateProjectV2Field")));
  assert.ok(update, "an updateProjectV2Field mutation is sent");
  const options = [];
  update.forEach((arg, index) => {
    const match = /^options\[\]\[(\w+)\]=(.*)$/su.exec(arg);
    if (!match) return;
    assert.equal(update[index - 1], "--raw-field");
    const [, key, value] = match;
    if (options.length === 0 || key in options.at(-1)) options.push({});
    options.at(-1)[key] = value;
  });
  assert.ok(!update.some((arg) => arg.startsWith("options=")), "options are not sent as a string");
  return options;
}

// The Status field that GitHub creates on every new Projects V2 board.
const BUILTIN_STATUS_FIELD = {
  id: "PVTSSF_builtin",
  name: "Status",
  options: [
    { id: "todo", name: "Todo", color: "GREEN", description: "d" },
    { id: "doing", name: "In Progress", color: "YELLOW", description: "" },
    { id: "done", name: "Done", color: "PURPLE", description: "" },
  ],
};

const newProjectResponses = () => [
  { payload: getFieldsResponse([BUILTIN_STATUS_FIELD]) },
  { payload: updateFieldResponse() },
  { payload: repoIdPayload() },
  { payload: linkRepoResponse() },
];

// ── Fixtures ────────────────────────────────────────────────────────────
// userPayload/orgPayload/noUserPayload plus the statusField/existingProject
// builders are shared from ./_fixtures.mjs. This suite passes realistic node
// ids explicitly and keeps its own getFieldsResponse (its projection omits
// pageInfo), so the create/repair path's shape stays visible here.

function noOrgPayload() {
  return { data: { organization: null } };
}

function repoIdPayload() {
  return { data: { repository: { id: "R_kgDOABC456" } } };
}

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

function listOrgProjectsResponse(projects) {
  return {
    data: {
      organization: {
        projectsV2: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: projects,
        },
      },
    },
  };
}

function getFieldsResponse(fields) {
  return {
    data: { node: { fields: { nodes: fields, pageInfo: { hasNextPage: false } } } },
  };
}

function createProjectResponse(project) {
  return {
    data: { createProjectV2: { projectV2: project } },
  };
}

function createFieldResponse(field) {
  return {
    data: { createProjectV2Field: { projectV2Field: field } },
  };
}

function linkRepoResponse() {
  return {
    data: { linkProjectV2ToRepository: { clientMutationId: null } },
  };
}

function updateFieldResponse(options) {
  return {
    data: {
      updateProjectV2Field: {
        projectV2Field: {
          id: "PVTSSF_updated",
          name: "Status",
          options: options ?? [
            { id: "opt1", name: "Backlog", color: "GRAY" },
            { id: "opt2", name: "Next Up", color: "BLUE" },
            { id: "opt3", name: "In Progress", color: "YELLOW" },
            { id: "opt4", name: "Done", color: "GREEN" },
          ],
        },
      },
    },
  };
}

// Realistic GraphQL node ids passed explicitly; option set/number/title/url are
// the shared shape.
const STATUS_FIELD = statusField("PVTSSF_lADO...");

const EXISTING_PROJECT = existingProject("PVT_kwDO...");

// ── Tests ───────────────────────────────────────────────────────────────

describe("ensure-queue-board", () => {
  describe("create path", () => {
    it("creates the project and reuses and reorders the built-in Status field when the board does not exist (user)", async () => {
      const responses = [
        { payload: userPayload() },
        { payload: listUserProjectsResponse([]) },
        {
          payload: createProjectResponse({
            id: "PVT_new",
            number: 2,
            title: "Dev Loop Queue",
            url: "https://github.com/users/mfittko/projects/2",
          }),
        },
        ...newProjectResponses(),
      ];
      const calls = [];
      const result = await main(
        { repo: "mfittko/dev-loops" },
        { env: {}, runChild: recordingRunChild(responses, calls) },
      );
      assert.equal(result.ok, true);
      assert.equal(result.project.title, "Dev Loop Queue");
      assert.equal(result.project.number, 2);
      assert.ok(result.project.id);
      assert.ok(result.project.url);
      assert.equal(result.project.statusFieldId, "PVTSSF_builtin");
      assert.equal(result.project.linkedRepo, "mfittko/dev-loops");
      assert.ok(!calls.some((args) => args.some((arg) => arg.includes("createProjectV2Field"))));
      assert.deepEqual(sentOptions(calls), [
        { name: "Backlog", color: "GRAY", description: "d", id: "todo" },
        { name: "Next Up", color: "BLUE", description: "" },
        { name: "In Progress", color: "YELLOW", description: "", id: "doing" },
        { name: "Done", color: "PURPLE", description: "", id: "done" },
      ]);
    });

    it("sorts an unrecognized column of a new board after the standard columns", async () => {
      const field = {
        ...BUILTIN_STATUS_FIELD,
        options: [{ id: "ice", name: "Icebox", color: "GRAY", description: "" }, ...BUILTIN_STATUS_FIELD.options],
      };
      const responses = [
        { payload: userPayload() },
        { payload: listUserProjectsResponse([]) },
        {
          payload: createProjectResponse({
            id: "PVT_new", number: 2, title: "Dev Loop Queue",
            url: "https://github.com/users/mfittko/projects/2",
          }),
        },
        { payload: getFieldsResponse([field]) },
        ...newProjectResponses().slice(1),
      ];
      const calls = [];
      await main({ repo: "mfittko/dev-loops" }, { env: {}, runChild: recordingRunChild(responses, calls) });
      assert.deepEqual(
        sentOptions(calls).map((option) => option.name),
        ["Backlog", "Next Up", "In Progress", "Done", "Icebox"],
      );
    });

    it("creates project for org owner", async () => {
      const responses = [
        { payload: noUserPayload() },
        { payload: orgPayload() },
        { payload: listOrgProjectsResponse([]) },
        {
          payload: createProjectResponse({
            id: "PVT_org",
            number: 1,
            title: "Dev Loop Queue",
            url: "https://github.com/orgs/myorg/projects/1",
          }),
        },
        { payload: getFieldsResponse([]) },
        {
          payload: createFieldResponse({ id: "PVTSSF_org", name: "Status" }),
        },
        { payload: repoIdPayload() },
        { payload: linkRepoResponse() },
      ];
      const result = await main(
        { repo: "myorg/repo" },
        { env: {}, runChild: mockRunChild(responses) },
      );
      assert.equal(result.ok, true);
      assert.equal(result.project.number, 1);
    });

    it("uses custom title", async () => {
      const responses = [
        { payload: userPayload() },
        { payload: listUserProjectsResponse([]) },
        {
          payload: createProjectResponse({
            id: "PVT_custom", number: 3, title: "My Queue",
            url: "https://github.com/users/mfittko/projects/3",
          }),
        },
        ...newProjectResponses(),
      ];
      const result = await main(
        { repo: "mfittko/dev-loops", title: "My Queue" },
        { env: {}, runChild: mockRunChild(responses) },
      );
      assert.equal(result.ok, true);
      assert.equal(result.project.title, "My Queue");
    });
  });


  describe("--project lookup", () => {
    it("finds project by number when --project is provided", async () => {
      const responses = [
        { payload: userPayload() },
        { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
        { payload: getFieldsResponse([STATUS_FIELD]) },
        { payload: repoIdPayload() },
        { payload: linkRepoResponse() },
      ];
      const result = await main(
        { repo: "mfittko/dev-loops", project: 1 },
        { env: {}, runChild: mockRunChild(responses) },
      );
      assert.equal(result.ok, true);
      assert.equal(result.project.number, 1);
    });

    it("throws PROJECT_NOT_FOUND when --project number does not match any project", async () => {
      const responses = [
        { payload: userPayload() },
        { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
      ];
      try {
        await main(
          { repo: "mfittko/dev-loops", project: 999 },
          { env: {}, runChild: mockRunChild(responses) },
        );
        assert.fail("should have thrown");
      } catch (err) {
        assert.equal(err.code, "PROJECT_NOT_FOUND");
      }
    });
  });

  describe("--link-repo", () => {
    it("links new project to repo after creation", async () => {
      const responses = [
        { payload: userPayload() },
        { payload: listUserProjectsResponse([]) },
        {
          payload: createProjectResponse({
            id: "PVT_new",
            number: 2,
            title: "Dev Loop Queue",
            url: "https://github.com/users/mfittko/projects/2",
          }),
        },
        ...newProjectResponses(),
      ];
      const result = await main(
        { repo: "mfittko/dev-loops", linkRepo: "mfittko/dev-loops" },
        { env: {}, runChild: mockRunChild(responses) },
      );
      assert.equal(result.ok, true);
      assert.equal(result.project.linkedRepo, "mfittko/dev-loops");
      assert.equal(result.project.statusFieldId, "PVTSSF_builtin");
    });

    it("validates link-repo format", async () => {
      await assert.rejects(
        () => main({
          repo: "mfittko/dev-loops",
          linkRepo: "not-a-repo",
        }),
        /owner\/name/,
      );
    });

    it("defaults linkRepo to the given repo when --link-repo is omitted (QUEUE-BOARD-LINKED)", async () => {
      const responses = [
        { payload: userPayload() },
        { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
        { payload: getFieldsResponse([STATUS_FIELD]) },
        { payload: repoIdPayload() },
        { payload: linkRepoResponse() },
      ];
      const result = await main(
        { repo: "mfittko/dev-loops" },
        { env: {}, runChild: mockRunChild(responses) },
      );
      assert.equal(result.ok, true);
      assert.equal(result.project.linkedRepo, "mfittko/dev-loops");
    });
  });

  describe("column auto-repair", () => {
    it("auto-repairs missing columns instead of throwing", async () => {
      const partialField = {
        id: "PVTSSF_partial", name: "Status",
        options: [
          { id: "opt1", name: "Backlog", color: "GRAY" },
        ],
      };
      const responses = [
        { payload: userPayload() },
        { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
        { payload: getFieldsResponse([partialField]) },
        { payload: updateFieldResponse() },
        { payload: repoIdPayload() },
        { payload: linkRepoResponse() },
      ];
      const calls = [];
      const result = await main(
        { repo: "mfittko/dev-loops" },
        { env: {}, runChild: recordingRunChild(responses, calls) },
      );
      assert.equal(result.ok, true);
      assert.equal(result.project.statusFieldId, "PVTSSF_partial");
      assert.ok(calls.some((args) => args.includes("fieldId=PVTSSF_partial")));
      assert.deepEqual(sentOptions(calls).map((option) => option.name), ["Backlog", "Next Up", "In Progress", "Done"]);
    });

    it("keeps the id of every existing column and sends none for an added one", async () => {
      const field = {
        id: "PVTSSF_mixed", name: "Status",
        options: [
          { id: "opt1", name: "Icebox", color: "RED" },
          { id: "opt2", name: "Todo" },
          { id: "opt3", name: "Done" },
        ],
      };
      const calls = [];
      await main(
        { repo: "mfittko/dev-loops", repairRename: true },
        { env: {}, runChild: recordingRunChild([
          { payload: userPayload() },
          { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
          { payload: getFieldsResponse([field]) },
          { payload: updateFieldResponse() },
          { payload: repoIdPayload() },
          { payload: linkRepoResponse() },
        ], calls) },
      );
      assert.deepEqual(sentOptions(calls).map((o) => [o.name, o.id]), [
        ["Icebox", "opt1"],
        ["Backlog", "opt2"],
        ["Done", "opt3"],
        ["Next Up", undefined],
        ["In Progress", undefined],
      ]);
    });

    it("recovers an existing board that kept the built-in columns, without creating a project", async () => {
      const calls = [];
      const result = await main(
        { repo: "mfittko/dev-loops", project: 1, repairRename: true },
        { env: {}, runChild: recordingRunChild([
          { payload: userPayload() },
          { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
          ...newProjectResponses(),
        ], calls) },
      );
      assert.equal(result.project.linkedRepo, "mfittko/dev-loops");
      assert.ok(!calls.some((args) => args.some((arg) => arg.includes("createProjectV2"))));
      assert.deepEqual(sentOptions(calls).map((o) => o.name), ["Backlog", "In Progress", "Done", "Next Up"]);
    });

    it("auto-repairs completely non-standard columns", async () => {
      const nonStandardField = {
        id: "PVTSSF_nonstd", name: "Status",
        options: [
          { id: "opt1", name: "Todo", color: "RED" },
          { id: "opt2", name: "Doing", color: "YELLOW" },
          { id: "opt3", name: "Done", color: "GREEN" },
        ],
      };
      const responses = [
        { payload: userPayload() },
        { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
        { payload: getFieldsResponse([nonStandardField]) },
        { payload: updateFieldResponse() },
        { payload: repoIdPayload() },
        { payload: linkRepoResponse() },
      ];
      const calls = [];
      const result = await main(
        { repo: "mfittko/dev-loops" },
        { env: {}, runChild: recordingRunChild(responses, calls) },
      );
      assert.equal(result.ok, true);
      assert.equal(result.project.statusFieldId, "PVTSSF_nonstd");
      assert.deepEqual(sentOptions(calls).map((o) => [o.name, o.id]), [
        ["Todo", "opt1"],
        ["Doing", "opt2"],
        ["Done", "opt3"],
        ["Next Up", undefined],
      ]);
    });

    it("auto-repairs existing status field and links repo together", async () => {
      const partialField = {
        id: "PVTSSF_partial", name: "Status",
        options: [
          { id: "opt1", name: "In Progress", color: "YELLOW" },
          { id: "opt2", name: "Done", color: "GREEN" },
        ],
      };
      const responses = [
        { payload: userPayload() },
        { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
        { payload: getFieldsResponse([partialField]) },
        { payload: updateFieldResponse() },
        { payload: repoIdPayload() },
        { payload: linkRepoResponse() },
      ];
      const result = await main(
        { repo: "mfittko/dev-loops", linkRepo: "mfittko/dev-loops" },
        { env: {}, runChild: mockRunChild(responses) },
      );
      assert.equal(result.ok, true);
      assert.equal(result.project.statusFieldId, "PVTSSF_partial");
      assert.equal(result.project.linkedRepo, "mfittko/dev-loops");
    });
  });

  describe("already-exists path", () => {
    it("returns existing project when board and Status field exist", async () => {
      const responses = [
        { payload: userPayload() },
        { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
        { payload: getFieldsResponse([STATUS_FIELD]) },
        { payload: repoIdPayload() },
        { payload: linkRepoResponse() },
      ];
      const result = await main(
        { repo: "mfittko/dev-loops" },
        { env: {}, runChild: mockRunChild(responses) },
      );
      assert.equal(result.ok, true);
      assert.equal(result.project.id, "PVT_kwDO...");
      assert.equal(result.project.number, 1);
      assert.equal(result.project.title, "Dev Loop Queue");
      assert.equal(result.project.statusFieldId, "PVTSSF_lADO...");
    });

    it("creates Status field when project exists but field is missing", async () => {
      const responses = [
        { payload: userPayload() },
        { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
        { payload: getFieldsResponse([]) },
        {
          payload: createFieldResponse({ id: "PVTSSF_new", name: "Status" }),
        },
        { payload: repoIdPayload() },
        { payload: linkRepoResponse() },
      ];
      const result = await main(
        { repo: "mfittko/dev-loops" },
        { env: {}, runChild: mockRunChild(responses) },
      );
      assert.equal(result.ok, true);
      assert.equal(result.project.statusFieldId, "PVTSSF_new");
    });

    it("handles paginated project listing (>50 projects)", async () => {
      const page1 = {
        data: {
          user: {
            projectsV2: {
              pageInfo: { hasNextPage: true, endCursor: "cursor1" },
              nodes: Array.from({ length: 50 }, (_, i) => ({
                id: `PVT_${i}`, number: i, title: `Project ${i}`,
                url: `https://github.com/users/mfittko/projects/${i}`,
              })),
            },
          },
        },
      };
      const page2 = {
        data: {
          user: {
            projectsV2: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [EXISTING_PROJECT],
            },
          },
        },
      };
      const responses = [
        { payload: userPayload() },
        { payload: page1 },
        { payload: page2 },
        { payload: getFieldsResponse([STATUS_FIELD]) },
        { payload: repoIdPayload() },
        { payload: linkRepoResponse() },
      ];
      const result = await main(
        { repo: "mfittko/dev-loops" },
        { env: {}, runChild: mockRunChild(responses) },
      );
      assert.equal(result.ok, true);
      assert.equal(result.project.number, 1);
    });
  });

  describe("error paths", () => {
    it("throws on invalid repo format", async () => {
      await assert.rejects(() => main({ repo: "not-a-repo" }), /owner\/name/);
    });

    it("throws on repo with extra segments", async () => {
      await assert.rejects(() => main({ repo: "a/b/c" }), /owner\/name/);
    });

    it("throws on whitespace-padded repo", async () => {
      await assert.rejects(() => main({ repo: " owner/repo " }), /whitespace/);
    });

    it("throws on missing repo", async () => {
      await assert.rejects(() => main({}), /required/);
    });

    // A gh CLI/GraphQL failure on the user probe now falls through to the org
    // probe (#1949); when both fail the same way (e.g. a systemic auth
    // failure), resolveOwner fails closed with NO_USER_ID and preserves the
    // underlying org-probe error via `cause`.
    it("throws on GraphQL API error", async () => {
      const responses = [
        { error: "gh: authentication required" },
        { error: "gh: authentication required" },
      ];
      await assert.rejects(
        () => main({ repo: "mfittko/dev-loops" }, { env: {}, runChild: mockRunChild(responses) }),
        (error) => {
          assert.equal(error.code, "NO_USER_ID");
          assert.match(error.cause.message, /authentication required|gh: /);
          return true;
        },
      );
    });

    it("throws on GraphQL errors in payload", async () => {
      const responses = [
        { payload: { errors: [{ message: "Could not resolve to a User" }] } },
        { payload: { errors: [{ message: "Could not resolve to a User" }] } },
      ];
      await assert.rejects(
        () => main({ repo: "mfittko/dev-loops" }, { env: {}, runChild: mockRunChild(responses) }),
        (error) => {
          assert.equal(error.code, "NO_USER_ID");
          assert.match(error.cause.message, /GraphQL errors/);
          return true;
        },
      );
    });

    it("throws when neither user nor org resolves", async () => {
      const responses = [
        { payload: noUserPayload() },
        { payload: noOrgPayload() },
      ];
      await assert.rejects(
        () => main({ repo: "mfittko/dev-loops" }, { env: {}, runChild: mockRunChild(responses) }),
        /Could not resolve owner ID/,
      );
    });

    it("throws when --link-repo has unresolvable repository", async () => {
      const responses = [
        { payload: userPayload() },
        { payload: listUserProjectsResponse([]) },
        {
          payload: createProjectResponse({
            id: "PVT_new",
            number: 2,
            title: "Dev Loop Queue",
            url: "https://github.com/users/mfittko/projects/2",
          }),
        },
        { payload: getFieldsResponse([BUILTIN_STATUS_FIELD]) },
        { payload: updateFieldResponse() },
        {
          payload: { data: { repository: null } },
        },
      ];
      await assert.rejects(
        () => main(
          { repo: "mfittko/dev-loops", linkRepo: "nonexistent/repo" },
          { env: {}, runChild: mockRunChild(responses) },
        ),
        /Could not resolve repository ID/,
      );
    });
  });


  describe("STANDARD_COLUMNS", () => {
    it("has exactly 4 standard columns in correct order", () => {
      assert.equal(STANDARD_COLUMNS.length, 4);
      assert.deepEqual(STANDARD_COLUMNS.map((c) => c.name), ["Backlog", "Next Up", "In Progress", "Done"]);
    });
  });
});

describe("rename/reconcile drift", () => {
  const RENAMED_FIELD = {
    id: "PVTSSF_drift",
    name: "Status",
    options: [
      { id: "opt1", name: "Backlog" },
      { id: "opt2", name: "Ready" },
      { id: "opt3", name: "In Progress" },
      { id: "opt4", name: "Done" },
    ],
  };

  const NO_DRIFT_RESPONSES = () => [
    { payload: userPayload() },
    { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
    { payload: getFieldsResponse([STATUS_FIELD]) },
    { payload: repoIdPayload() },
    { payload: linkRepoResponse() },
  ];

  it("reports empty repairs when all standard columns are present", async () => {
    const result = await main(
      { repo: "mfittko/dev-loops" },
      { env: {}, runChild: mockRunChild(NO_DRIFT_RESPONSES()) },
    );
    assert.equal(result.ok, true);
    assert.deepEqual(result.repairs, {
      additive: [],
      renameCandidates: [],
      renamesApplied: [],
      conflicts: [],
    });
  });

  it("detects rename candidates without mutating when flag is absent", async () => {
    // No update response is provided; if the implementation mutates the field,
    // mockRunChild will throw on the unexpected call.
    const responses = [
      { payload: userPayload() },
      { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
      { payload: getFieldsResponse([RENAMED_FIELD]) },
      { payload: repoIdPayload() },
      { payload: linkRepoResponse() },
    ];
    const result = await main(
      { repo: "mfittko/dev-loops" },
      { env: {}, runChild: mockRunChild(responses) },
    );
    assert.equal(result.ok, true);
    assert.deepEqual(result.repairs.renamesApplied, []);
    assert.deepEqual(result.repairs.renameCandidates, [{ from: "Ready", to: "Next Up" }]);
    assert.deepEqual(result.repairs.additive, []); // avoids duplicate Next Up
    assert.deepEqual(result.repairs.conflicts, []);
  });

  it("renames equivalent columns when --repair-rename is authorized", async () => {
    const expectedOptions = [
      { id: "opt1", name: "Backlog" },
      { id: "opt2", name: "Next Up", color: "BLUE" },
      { id: "opt3", name: "In Progress" },
      { id: "opt4", name: "Done" },
    ];
    const responses = [
      { payload: userPayload() },
      { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
      { payload: getFieldsResponse([RENAMED_FIELD]) },
      { payload: updateFieldResponse(expectedOptions) },
      { payload: repoIdPayload() },
      { payload: linkRepoResponse() },
    ];
    const result = await main(
      { repo: "mfittko/dev-loops", repairRename: true },
      { env: {}, runChild: mockRunChild(responses) },
    );
    assert.equal(result.ok, true);
    assert.deepEqual(result.repairs.renamesApplied, [{ from: "Ready", to: "Next Up" }]);
    assert.deepEqual(result.repairs.renameCandidates, []);
    assert.deepEqual(result.repairs.additive, []);
  });

  it("reports conflicts when multiple columns map to the same standard", async () => {
    const conflictField = {
      id: "PVTSSF_conflict",
      name: "Status",
      options: [
        { id: "opt1", name: "Backlog" },
        { id: "opt2", name: "Ready" },
        { id: "opt3", name: "Next" },
        { id: "opt4", name: "In Progress" },
      ],
    };
    const responses = [
      { payload: userPayload() },
      { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
      { payload: getFieldsResponse([conflictField]) },
      { payload: repoIdPayload() },
      { payload: linkRepoResponse() },
    ];
    const result = await main(
      { repo: "mfittko/dev-loops", repairRename: true },
      { env: {}, runChild: mockRunChild(responses) },
    );
    assert.equal(result.ok, true);
    assert.equal(result.repairs.conflicts.length, 1);
    assert.ok(result.repairs.conflicts[0].reason.includes("Next Up"));
    assert.deepEqual(result.repairs.renamesApplied, []);
  });

  it("adds missing standard columns and detects drift in same repair pass", async () => {
    const mixedField = {
      id: "PVTSSF_mixed",
      name: "Status",
      options: [
        { id: "opt1", name: "Ready" },
        { id: "opt2", name: "In Progress" },
      ],
    };
    const expectedOptions = [
      { id: "opt1", name: "Next Up", color: "BLUE" },
      { id: "opt2", name: "In Progress" },
      { id: "new1", name: "Backlog", color: "GRAY" },
      { id: "new2", name: "Done", color: "GREEN" },
    ];
    const responses = [
      { payload: userPayload() },
      { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
      { payload: getFieldsResponse([mixedField]) },
      { payload: updateFieldResponse(expectedOptions) },
      { payload: repoIdPayload() },
      { payload: linkRepoResponse() },
    ];
    const result = await main(
      { repo: "mfittko/dev-loops", repairRename: true },
      { env: {}, runChild: mockRunChild(responses) },
    );
    assert.equal(result.ok, true);
    assert.deepEqual(result.repairs.renamesApplied, [{ from: "Ready", to: "Next Up" }]);
    assert.deepEqual(result.repairs.additive, ["Backlog", "Done"]);
  });
});

describe("rename conflict when standard already exists", () => {
  it("reports conflict when equivalent column exists alongside the canonical standard", async () => {
    const duplicateStandardField = {
      id: "PVTSSF_dup",
      name: "Status",
      options: [
        { id: "opt1", name: "Backlog" },
        { id: "opt2", name: "Next Up" },
        { id: "opt3", name: "Ready" },
        { id: "opt4", name: "In Progress" },
        { id: "opt5", name: "Done" },
      ],
    };
    const responses = [
      { payload: userPayload() },
      { payload: listUserProjectsResponse([EXISTING_PROJECT]) },
      { payload: getFieldsResponse([duplicateStandardField]) },
      { payload: repoIdPayload() },
      { payload: linkRepoResponse() },
    ];
    const result = await main(
      { repo: "mfittko/dev-loops", repairRename: true },
      { env: {}, runChild: mockRunChild(responses) },
    );
    assert.equal(result.ok, true);
    assert.equal(result.repairs.conflicts.length, 1);
    assert.equal(result.repairs.conflicts[0].option, "Ready");
    assert.deepEqual(result.repairs.renamesApplied, []);
    assert.deepEqual(result.repairs.additive, []);
  });

  it("returns repairs on newly created project", async () => {
    const responses = [
      { payload: userPayload() },
      { payload: listUserProjectsResponse([]) },
      {
        payload: createProjectResponse({
          id: "PVT_new",
          number: 2,
          title: "Dev Loop Queue",
          url: "https://github.com/users/mfittko/projects/2",
        }),
      },
      ...newProjectResponses(),
    ];
    const result = await main(
      { repo: "mfittko/dev-loops" },
      { env: {}, runChild: mockRunChild(responses) },
    );
    assert.equal(result.ok, true);
    assert.deepEqual(result.repairs, {
      additive: ["Next Up"],
      renameCandidates: [],
      renamesApplied: [{ from: "Todo", to: "Backlog" }],
      conflicts: [],
    });
  });
});
