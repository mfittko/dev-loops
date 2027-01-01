import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { createPr } from "../../scripts/github/create-pr.mts";
import { enqueueBoardItem as enqueueWith, enqueueIssuelessLightweightPr as enqueueIssuelessWith } from "../../scripts/lib/enqueue-board-item.mts";
import { main as addItem } from "../../scripts/projects/add-queue-item.mts";
import { initGitFixture, runGitFixture, runNodeWithPrePrRecord, useGhBridge, writeGhStub as writeSharedGhStub } from "../_helpers.mjs";

// The assignee write after the create reuses the last entry of a stub.
const writeGhStub = (dir, entries, options) => writeSharedGhStub(dir, entries, { repeatLastOnOverflow: true, ...options });
const isFollowUp = (line) => line.includes('"edit"');

const enqueueBoardItem = (target) => enqueueWith({ addItem, ...target });
const enqueueIssuelessLightweightPr = (target) => enqueueIssuelessWith({ addItem, ...target });
const main = (argv, runtime) => createPr(argv, { stdout: process.stdout, stderr: process.stderr, ...runtime });

// ADR-TRIPWIRE-EARLY-SURFACE appends one `{adrTripwire,sizeBudget}` JSON line after gh stdout.
const withoutEarlySurface = (stdout) => stdout.split("\n").filter((line) => !line.startsWith("{\"adrTripwire\"")).join("\n");
const scriptPath = path.resolve("scripts/github/create-pr.mts");
const runNode = (args = [], options = {}) => runNodeWithPrePrRecord(scriptPath, args, options);

// #1629: linked-PR guard response with NO open linked PR — the happy path a
// closing-keyword create hits first (detectLinkedIssuePr graphql call) before
// the `gh pr create` call.
function graphqlNoLinkedPrPayload() {
  return `${JSON.stringify({
    data: {
      repository: {
        issue: {
          timelineItems: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [],
          },
        },
      },
    },
  })}\n`;
}

// mockRunChild mirrors test/projects/add-queue-item.test.mjs's fixture style: a
// sequential list of canned gh-graphql responses, bypassing any real subprocess.
const mockRunChild = (responses) => useGhBridge(ghMock(responses));
function ghMock(responses) {
  let callIndex = 0;
  return async (_command, args) => {
    // The create and its assignee write take no mocked answer.
    if (args[0] === "pr" && args[1] === "create") return { code: 0, stdout: "https://github.com/owner/repo/pull/42\n", stderr: "" };
    if (args[0] === "issue" && args[1] === "edit") return { code: 0, stdout: "", stderr: "" };
    if (callIndex >= responses.length) {
      throw new Error(`Unexpected gh call #${callIndex + 1} (only ${responses.length} mocked)`);
    }
    const resp = responses[callIndex++];
    return { code: 0, stdout: JSON.stringify(resp), stderr: "" };
  };
}

const STATUS_FIELD = {
  id: "PVTSSF_status",
  name: "Status",
  options: [
    { id: "opt1", name: "Backlog" },
    { id: "opt2", name: "Next Up" },
    { id: "opt3", name: "In Progress" },
    { id: "opt4", name: "Done" },
  ],
};

const PROJECT = { id: "PVT_proj1", number: 7, title: "Dev Loop Queue", url: "https://github.com/users/owner/projects/7" };

function userPayload() {
  return { data: { user: { id: "U_kgDOABC123" } } };
}
function listUserProjectsResponse(projects) {
  return { data: { user: { projectsV2: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: projects } } } };
}
function getFieldsResponse(fields) {
  return { data: { node: { fields: { nodes: fields, pageInfo: { hasNextPage: false } } } } };
}
// The issue-side lookup envelope: `issueOrPullRequest(n).projectItems`.
function projectItemsResponse(items) {
  const nodes = items.map((item) => ({ isArchived: false, project: { id: PROJECT.id }, ...item }));
  return { data: { repository: { issueOrPullRequest: { projectItems: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } } } } };
}
function resolvePrResponse(id) {
  return { data: { repository: { issueOrPullRequest: { id, __typename: "PullRequest" } } } };
}
function resolveIssueResponse(id) {
  return { data: { repository: { issueOrPullRequest: { id, __typename: "Issue" } } } };
}
function addItemResponse(itemId) {
  return { data: { addProjectV2ItemById: { item: { id: itemId } } } };
}
function updateFieldResponse() {
  return { data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: "PVTI_new" } } } };
}

async function withTempDir(fn) {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-board-"));
  try {
    initGitFixture(tempDir, { branch: "main", remote: tempDir, commit: null });
    runGitFixture(tempDir, ["config", "commit.gpgsign", "false"]);
    runGitFixture(tempDir, ["commit", "-q", "--allow-empty", "-m", "init"]);
    runGitFixture(tempDir, ["branch", "feature"]);
    await fn(tempDir);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

async function writeDevloopsProjectNumber(tempDir, projectNumber) {
  await writeFile(path.join(tempDir, ".devloops"), `version: 1\ntracker:\n  board:\n    number: ${projectNumber}\n`, "utf8");
}

// --- enqueueIssuelessLightweightPr unit tests (AC1, AC3, AC4) ---

test("enqueueIssuelessLightweightPr: no .devloops board configured is a silent no-op", async () => {
  await withTempDir(async (tempDir) => {
    const board = await enqueueIssuelessLightweightPr({
      repo: "owner/repo",
      prNumber: 42,
      cwd: tempDir,
      env: {},
      runChild: mockRunChild([]),
    });
    assert.deepEqual(board, { enqueued: false, reason: "no-board-configured" });
  });
});

test("enqueueIssuelessLightweightPr: adds a new PR item in In Progress", async () => {
  await withTempDir(async (tempDir) => {
    await writeDevloopsProjectNumber(tempDir, 7);
    const responses = [
      userPayload(),
      listUserProjectsResponse([PROJECT]),
      getFieldsResponse([STATUS_FIELD]),
      projectItemsResponse([]),
      resolvePrResponse("PR_kwDO_42"),
      addItemResponse("PVTI_new"),
      updateFieldResponse(),
    ];
    const board = await enqueueIssuelessLightweightPr({
      repo: "owner/repo",
      prNumber: 42,
      cwd: tempDir,
      env: {},
      runChild: mockRunChild(responses),
    });
    assert.deepEqual(board, {
      enqueued: true,
      itemId: "PVTI_new",
      prNumber: 42,
      status: "In Progress",
      alreadyPresent: false,
    });
  });
});

test("enqueueIssuelessLightweightPr: idempotent — an already-present item is not duplicated", async () => {
  await withTempDir(async (tempDir) => {
    await writeDevloopsProjectNumber(tempDir, 7);
    const existing = {
      id: "PVTI_existing",
      fieldValueByName: { name: "In Progress" },
      content: { __typename: "PullRequest", number: 42, repository: { nameWithOwner: "owner/repo" } },
    };
    const responses = [
      userPayload(),
      listUserProjectsResponse([PROJECT]),
      getFieldsResponse([STATUS_FIELD]),
      projectItemsResponse([existing]),
    ];
    const board = await enqueueIssuelessLightweightPr({
      repo: "owner/repo",
      prNumber: 42,
      cwd: tempDir,
      env: {},
      runChild: mockRunChild(responses),
    });
    assert.deepEqual(board, {
      enqueued: true,
      itemId: "PVTI_existing",
      prNumber: 42,
      status: "In Progress",
      alreadyPresent: true,
    });
  });
});

test("enqueueIssuelessLightweightPr: missing --repo is a no-op, never calls gh", async () => {
  await withTempDir(async (tempDir) => {
    await writeDevloopsProjectNumber(tempDir, 7);
    const board = await enqueueIssuelessLightweightPr({
      repo: null,
      prNumber: 42,
      cwd: tempDir,
      env: {},
      runChild: mockRunChild([]),
    });
    assert.deepEqual(board, { enqueued: false, reason: "repo-not-specified" });
  });
});

test("enqueueIssuelessLightweightPr: unparsed PR number is a no-op, never calls gh", async () => {
  await withTempDir(async (tempDir) => {
    await writeDevloopsProjectNumber(tempDir, 7);
    const board = await enqueueIssuelessLightweightPr({
      repo: "owner/repo",
      prNumber: null,
      cwd: tempDir,
      env: {},
      runChild: mockRunChild([]),
    });
    assert.deepEqual(board, { enqueued: false, reason: "pr-number-not-parsed" });
  });
});

// --- enqueueBoardItem tests (QUEUE-BOARD-LINKED; generic board add, #1625) ---

test("enqueueBoardItem: adds a new ISSUE item into the requested Backlog column", async () => {
  await withTempDir(async (tempDir) => {
    await writeDevloopsProjectNumber(tempDir, 7);
    const responses = [
      userPayload(),
      listUserProjectsResponse([PROJECT]),
      getFieldsResponse([STATUS_FIELD]),
      projectItemsResponse([]),
      resolveIssueResponse("I_kwDO_10"),
      addItemResponse("PVTI_new"),
      updateFieldResponse(),
    ];
    const board = await enqueueBoardItem({
      repo: "owner/repo",
      itemNumber: 10,
      column: "Backlog",
      cwd: tempDir,
      env: {},
      runChild: mockRunChild(responses),
    });
    assert.deepEqual(board, {
      enqueued: true,
      itemId: "PVTI_new",
      issueNumber: 10,
      prNumber: null,
      status: "Backlog",
      alreadyPresent: false,
    });
  });
});

test("enqueueBoardItem: default column is In Progress (issue-less lightweight-PR back-compat)", async () => {
  await withTempDir(async (tempDir) => {
    await writeDevloopsProjectNumber(tempDir, 7);
    const responses = [
      userPayload(),
      listUserProjectsResponse([PROJECT]),
      getFieldsResponse([STATUS_FIELD]),
      projectItemsResponse([]),
      resolvePrResponse("PR_kwDO_42"),
      addItemResponse("PVTI_new"),
      updateFieldResponse(),
    ];
    const board = await enqueueBoardItem({
      repo: "owner/repo",
      itemNumber: 42,
      cwd: tempDir,
      env: {},
      runChild: mockRunChild(responses),
    });
    assert.equal(board.enqueued, true);
    assert.equal(board.status, "In Progress");
  });
});

test("enqueueBoardItem: an unconfigured board is a silent, fail-open no-op", async () => {
  await withTempDir(async (tempDir) => {
    const board = await enqueueBoardItem({
      repo: "owner/repo",
      itemNumber: 10,
      column: "Backlog",
      cwd: tempDir,
      env: {},
      runChild: mockRunChild([]),
    });
    assert.deepEqual(board, { enqueued: false, reason: "no-board-configured" });
  });
});

// --- main() end-to-end: gh pr create over a stubbed gh, board calls mocked in-process ---

test("create-pr --lightweight on an issue-less body enqueues the new PR board item (AC1)", async () => {
  await withTempDir(async (tempDir) => {
    await writeDevloopsProjectNumber(tempDir, 7);
    const { env } = await writeGhStub(tempDir, [{ stdout: "https://github.com/owner/repo/pull/42\n" }]);

    const responses = [
      userPayload(),
      listUserProjectsResponse([PROJECT]),
      getFieldsResponse([STATUS_FIELD]),
      projectItemsResponse([]),
      resolvePrResponse("PR_kwDO_42"),
      addItemResponse("PVTI_new"),
      updateFieldResponse(),
    ];

    const originalWrite = process.stdout.write.bind(process.stdout);
    let captured = "";
    process.stdout.write = (chunk) => {
      captured += chunk;
      return true;
    };
    let code;
    try {
      code = await main(
        ["--repo", "owner/repo", "--base", "main", "--head", "feature", "--title", "t", "--body", "no closing keyword here", "--lightweight"],
        { env, cwd: tempDir, runChild: mockRunChild(responses), validatePrePrReview: () => ({ ok: true }) },
      );
    } finally {
      process.stdout.write = originalWrite;
    }

    assert.equal(code, 0);
    assert.match(captured, /https:\/\/github\.com\/owner\/repo\/pull\/42/);
    const boardLine = captured.trim().split("\n").at(-1);
    assert.deepEqual(JSON.parse(boardLine), {
      board: { enqueued: true, itemId: "PVTI_new", prNumber: 42, status: "In Progress", alreadyPresent: false },
    });
  });
});

test("create-pr --lightweight with a Closes #N body is tracker-backed and byte-identical: no board call (AC2)", async () => {
  await withTempDir(async (tempDir) => {
    await writeDevloopsProjectNumber(tempDir, 7);
    const { env, ghLogPath } = await writeGhStub(tempDir, [
      { stdout: `${JSON.stringify({ body: "## AC / DoD matrix\n\n| Criterion | Evidence |\n|---|---|\n| it works | tests pass |\n" })}\n` },
      { stdout: graphqlNoLinkedPrPayload() },
      { stdout: "https://github.com/owner/repo/pull/42\n" },
    ], { logCalls: true });

    // Tracker-backed (closing keyword) body must satisfy the create-time
    // validate-pr-body-spec contract: Objective, In scope, AC + DoD checklists,
    // Non-goals, and the closing reference.
    const trackerBody = "## Objective\nShip it.\n\n## In scope\n- the change\n\n## Acceptance criteria\n- [ ] it works\n\n## Definition of done\n- [ ] tests pass\n\n## Non-goals\n- unrelated work\n\nCloses #9";
    const result = await runNode(
      ["--repo", "owner/repo", "--base", "main", "--head", "feature", "--title", "t", "--body", trackerBody, "--lightweight"],
      { env, cwd: tempDir },
    );

    assert.equal(result.code, 0);
    assert.equal(withoutEarlySurface(result.stdout), "https://github.com/owner/repo/pull/42\n");
    const ghCalls = (await readFile(ghLogPath, "utf8")).trim().split("\n").filter((line) => line && !isFollowUp(line));
    // issue read + linked-PR probe + gh pr create — no board calls
    assert.equal(ghCalls.length, 3);
  });
});

test("create-pr --lightweight on a no-board repo is a silent no-op noted in the JSON line (AC3)", async () => {
  await withTempDir(async (tempDir) => {
    const { env } = await writeGhStub(tempDir, [{ stdout: "https://github.com/owner/repo/pull/42\n" }]);

    const originalWrite = process.stdout.write.bind(process.stdout);
    let captured = "";
    process.stdout.write = (chunk) => {
      captured += chunk;
      return true;
    };
    let code;
    try {
      code = await main(
        ["--repo", "owner/repo", "--base", "main", "--head", "feature", "--title", "t", "--body", "no closing keyword", "--lightweight"],
        { env, cwd: tempDir, runChild: mockRunChild([]), validatePrePrReview: () => ({ ok: true }) },
      );
    } finally {
      process.stdout.write = originalWrite;
    }

    assert.equal(code, 0);
    const boardLine = captured.trim().split("\n").at(-1);
    assert.deepEqual(JSON.parse(boardLine), { board: { enqueued: false, reason: "no-board-configured" } });
  });
});

test("create-pr --lightweight without --body/--body-file never enqueues: reason body-not-provided (no explicit body source)", async () => {
  await withTempDir(async (tempDir) => {
    await writeDevloopsProjectNumber(tempDir, 7);
    const { env, ghLogPath } = await writeGhStub(tempDir, [{ stdout: "https://github.com/owner/repo/pull/42\n" }], { logCalls: true });

    const result = await runNode(
      ["--repo", "owner/repo", "--base", "main", "--head", "feature", "--title", "t", "--lightweight"],
      { env, cwd: tempDir },
    );

    assert.equal(result.code, 0);
    const boardLine = result.stdout.trim().split("\n").at(-1);
    assert.deepEqual(JSON.parse(boardLine), { board: { enqueued: false, reason: "body-not-provided" } });
    const ghCalls = (await readFile(ghLogPath, "utf8")).trim().split("\n").filter((line) => line && !isFollowUp(line));
    assert.equal(ghCalls.length, 1); // gh pr create only — no board calls
  });
});

test("create-pr --lightweight with --repo=owner/repo (equals form) enqueues the PR board item", async () => {
  await withTempDir(async (tempDir) => {
    await writeDevloopsProjectNumber(tempDir, 7);
    const { env } = await writeGhStub(tempDir, [{ stdout: "https://github.com/owner/repo/pull/42\n" }]);

    const responses = [
      userPayload(),
      listUserProjectsResponse([PROJECT]),
      getFieldsResponse([STATUS_FIELD]),
      projectItemsResponse([]),
      resolvePrResponse("PR_kwDO_42"),
      addItemResponse("PVTI_new"),
      updateFieldResponse(),
    ];

    const originalWrite = process.stdout.write.bind(process.stdout);
    let captured = "";
    process.stdout.write = (chunk) => {
      captured += chunk;
      return true;
    };
    let code;
    try {
      code = await main(
        // --base directly after --repo= proves the value comes from the inline
        // token, not the next argv element.
        ["--repo=owner/repo", "--base", "main", "--head", "feature", "--title", "t", "--body", "no closing keyword here", "--lightweight"],
        { env, cwd: tempDir, runChild: mockRunChild(responses), validatePrePrReview: () => ({ ok: true }) },
      );
    } finally {
      process.stdout.write = originalWrite;
    }

    assert.equal(code, 0);
    const boardLine = captured.trim().split("\n").at(-1);
    assert.deepEqual(JSON.parse(boardLine), {
      board: { enqueued: true, itemId: "PVTI_new", prNumber: 42, status: "In Progress", alreadyPresent: false },
    });
  });
});

test("create-pr without --lightweight never calls the board and never prints a board JSON line", async () => {
  await withTempDir(async (tempDir) => {
    await writeDevloopsProjectNumber(tempDir, 7);
    const { env, ghLogPath } = await writeGhStub(tempDir, [{ stdout: "https://github.com/owner/repo/pull/42\n" }], { logCalls: true });

    const result = await runNode(
      ["--repo", "owner/repo", "--base", "main", "--head", "feature", "--title", "t", "--body", "no closing keyword"],
      { env, cwd: tempDir },
    );

    assert.equal(result.code, 0);
    assert.equal(withoutEarlySurface(result.stdout), "https://github.com/owner/repo/pull/42\n");
    const ghCalls = (await readFile(ghLogPath, "utf8")).trim().split("\n").filter((line) => line && !isFollowUp(line));
    assert.equal(ghCalls.length, 1); // gh pr create only — no board calls
  });
});

// --- --lightweight boolean forms: every token consumed, last occurrence wins ---
// No .devloops board in the temp cwd, so an ENABLED run reports the
// no-board-configured JSON line (proof the flag was consumed and honored)
// while a DISABLED run prints the plain PR URL only. Either way the gh log
// must never contain a --lightweight token.

async function runLightweightForms(tempDir, lightweightTokens) {
  const { env, ghLogPath } = await writeGhStub(tempDir, [{ stdout: "https://github.com/owner/repo/pull/42\n" }], { logCalls: true });
  const result = await runNode(
    ["--repo", "owner/repo", "--base", "main", "--head", "feature", "--title", "t", "--body", "no closing keyword", ...lightweightTokens],
    { env, cwd: tempDir },
  );
  assert.equal(result.code, 0);
  const ghCalls = (await readFile(ghLogPath, "utf8")).trim().split("\n").filter((line) => line && !isFollowUp(line)).map((line) => JSON.parse(line));
  assert.equal(ghCalls.length, 1); // gh pr create only — no board calls (no board configured)
  assert.equal(ghCalls[0].some((arg) => arg.startsWith("--lightweight")), false); // consumed, never forwarded
  return result.stdout;
}

test("create-pr --lightweight=true enables the lightweight path (inline boolean form)", async () => {
  await withTempDir(async (tempDir) => {
    const stdout = await runLightweightForms(tempDir, ["--lightweight=true"]);
    assert.deepEqual(JSON.parse(stdout.trim().split("\n").at(-1)), { board: { enqueued: false, reason: "no-board-configured" } });
  });
});

test("create-pr --lightweight=false disables the lightweight path and is NOT forwarded to gh", async () => {
  await withTempDir(async (tempDir) => {
    const stdout = await runLightweightForms(tempDir, ["--lightweight=false"]);
    assert.equal(withoutEarlySurface(stdout), "https://github.com/owner/repo/pull/42\n");
  });
});

test("create-pr --lightweight=false then bare --lightweight: last occurrence wins (enabled)", async () => {
  await withTempDir(async (tempDir) => {
    const stdout = await runLightweightForms(tempDir, ["--lightweight=false", "--lightweight"]);
    assert.deepEqual(JSON.parse(stdout.trim().split("\n").at(-1)), { board: { enqueued: false, reason: "no-board-configured" } });
  });
});

test("create-pr bare --lightweight then --lightweight=false: last occurrence wins (disabled)", async () => {
  await withTempDir(async (tempDir) => {
    const stdout = await runLightweightForms(tempDir, ["--lightweight", "--lightweight=false"]);
    assert.equal(withoutEarlySurface(stdout), "https://github.com/owner/repo/pull/42\n");
  });
});
