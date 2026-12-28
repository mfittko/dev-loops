import { afterAll, describe, expect, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";

import { main as add } from "../../scripts/projects/add-queue-item.mts";
import { main as ensure } from "../../scripts/projects/ensure-queue-board.mts";
import { main as list } from "../../scripts/projects/list-queue-items.mts";
import { main as move } from "../../scripts/projects/move-queue-item.mts";
import { main as parked } from "../../scripts/projects/list-parked-unrefined-items.mts";
import { decideAdmission, NOT_READ } from "../../packages/core/src/projects/next-up-placement.mts";
import { resolveColumnRef, DEFAULT_STATE_COLUMN_NAMES } from "../../packages/core/src/projects/board-columns.mts";
import { existingProject, fieldsResponse, issueSideItemsResponse, itemsByContentResponse } from "./_fixtures.mjs";
import { useGhBridge } from "../_helpers.mjs";

const repo = "acme/repo";
const checkout = mkdtempSync(nodePath.join(tmpdir(), "board-renamed-"));
writeFileSync(nodePath.join(checkout, ".devloops"), "version: 1\nqueue:\n  statusColumns:\n    next_up: Queue\n");
afterAll(() => rmSync(checkout, { recursive: true, force: true }));

// A board with one PR card (none for `add`), answered by query text. Records the written option ids and fields.
function board(optionNames, { card = null, cards = [] } = {}) {
  const writes = [];
  const field = { id: "F_1", name: "Status", options: optionNames.map((name, i) => ({ id: `opt${i}`, name, color: "GRAY", description: "" })) };
  const node = { id: "PVTI_10", fieldValues: { nodes: card ? [{ field: { id: "F_1", name: "Status" }, name: card }] : [] }, content: { __typename: "PullRequest", number: 10, repository: { nameWithOwner: repo }, labels: { nodes: [] } } };
  const gh = async (_command, args) => {
    const query = args.find((arg) => arg.startsWith("query=")) ?? "";
    const value = (key) => args.find((arg) => arg.startsWith(`${key}=`))?.slice(key.length + 1);
    const ok = (data) => ({ code: 0, stdout: JSON.stringify({ data }), stderr: "" });
    if (/mutation\(/u.test(query)) writes.push(query.match(/(\w+)\(input/u)?.[1] ?? "createField");
    if (query.includes("updateProjectV2ItemFieldValue")) {
      writes.push(field.options.find((o) => o.id === value("optionId")).name);
      return ok({ updateProjectV2ItemFieldValue: { projectV2Item: { id: "PVTI_10" } } });
    }
    if (query.includes("updateProjectV2Field(")) {
      // The options arrive as `options[][key]=value` words; a repeated key starts the next option.
      const sent = [];
      for (const arg of args) {
        const [, key, text] = /^options\[\]\[(\w+)\]=(.*)$/su.exec(arg) ?? [];
        if (!key) continue;
        if (sent.length === 0 || key in sent.at(-1)) sent.push({});
        sent.at(-1)[key] = text;
      }
      field.options = sent.map((o, i) => ({ ...o, id: o.id ?? `new${i}` }));
      return ok({ updateProjectV2Field: { projectV2Field: { id: "F_1", name: "Status", options: field.options } } });
    }
    if (query.includes("updateProjectV2ItemPosition")) return ok({ updateProjectV2ItemPosition: { clientMutationId: null } });
    if (query.includes("addProjectV2ItemById")) return ok({ addProjectV2ItemById: { item: { id: "PVTI_10" } } });
    if (query.includes("linkProjectV2ToRepository")) return ok({ linkProjectV2ToRepository: { clientMutationId: null } });
    if (query.includes("projectsV2(")) return ok({ user: { projectsV2: { pageInfo: { hasNextPage: false }, nodes: [existingProject()] } } });
    if (query.includes("fields(first")) return ok(fieldsResponse([field]).data);
    if (query.includes("items(first:100")) return ok(itemsByContentResponse(cards).data);
    if (query.includes("projectItems(")) return ok(issueSideItemsResponse(card ? [node] : []).data);
    if (query.includes("issueOrPullRequest")) return ok({ repository: { issueOrPullRequest: { id: "PR_10", __typename: "PullRequest", labels: { nodes: [] } } } });
    if (query.includes("repository(owner")) return ok({ repository: { id: "R_1" } });
    if (query.includes("user(login")) return ok({ user: { id: "U_1" } });
    throw new Error(`Unexpected gh call: ${args.join(" ")}`);
  };
  return { writes, deps: { env: {}, runChild: useGhBridge(gh), cwd: checkout } };
}

describe("a board with a renamed Next Up column", () => {
  it("setup adds no second column, and a second setup writes only the repo link", async () => {
    const { writes, deps } = board(["Backlog", "In Progress", "Done"]);
    assert.deepEqual((await ensure({ repo, project: 1 }, deps)).repairs.additive, ["Queue"]);
    writes.length = 0;
    const result = await ensure({ repo, project: 1 }, deps);
    assert.deepEqual(result.repairs, { additive: [], renameCandidates: [], renamesApplied: [], conflicts: [] });
    assert.deepEqual(writes, ["linkProjectV2ToRepository"]);
  });

  it("setup reports the old name as a rename to the configured name", async () => {
    const { deps } = board(["Backlog", "Next Up", "In Progress", "Done"]);
    assert.deepEqual((await ensure({ repo, project: 1 }, deps)).repairs.renameCandidates, [{ from: "Next Up", to: "Queue" }]);
  });

  for (const [title, options, word] of [
    ["the configured name", ["Backlog", "Queue"], "Queue"],
    ["the default name on a renamed board", ["Backlog", "Queue"], "Next Up"],
    ["an old board column", ["Backlog", "Ready"], "Queue"],
  ]) {
    it(`add and move reach the pickup column by ${title}, with placement`, async () => {
      for (const [run, card] of [
        [(deps) => add({ repo, project: "1", item: 10, column: word }, deps), null],
        [(deps) => move({ repo, project: "1", item: "10", toColumn: word }, deps), "Backlog"],
      ]) {
        const { writes, deps } = board(options, { card });
        const result = await run(deps);
        assert.equal(result.placement.ok, true);
        assert.ok(writes.includes(options[1]));
      }
    });
  }
});

// A second checkout for other settings.
function checkoutWith(devloops) {
  const dir = mkdtempSync(nodePath.join(tmpdir(), "board-settings-"));
  writeFileSync(nodePath.join(dir, ".devloops"), devloops);
  return dir;
}

describe("board column settings", () => {
  it("a default add does not reach a pickup column that is named with an old Backlog name", async () => {
    const cwd = checkoutWith("version: 1\nqueue:\n  statusColumns:\n    next_up: Todo\n");
    const { writes, deps } = board(["Todo", "Doing", "Done"]);
    await assert.rejects(add({ repo, project: "1", item: 10 }, { ...deps, cwd }), { code: "COLUMN_NOT_FOUND" });
    assert.deepEqual(writes, []);
    rmSync(cwd, { recursive: true, force: true });
  });

  it("list filters on the column that an old or default name stands for", async () => {
    const cards = [{ id: "PVTI_10", fieldValues: { nodes: [{ field: { id: "F_1", name: "Status" }, name: "Queue" }] }, content: { __typename: "PullRequest", number: 10 } }];
    const { deps } = board(["Backlog", "Queue"], { cards });
    const listed = await list({ repo, project: "1", column: "Next Up" }, deps);
    assert.deepEqual(listed.items.map((i) => i.prNumber), [10]);
  });

  it("setup renames In Progress to the in_progress name when Ready for Review has its own column", async () => {
    const cwd = checkoutWith("version: 1\nqueue:\n  statusColumns:\n    in_progress: Doing\n    ready_for_review: Review\n");
    const { deps } = board(["Backlog", "Next Up", "In Progress", "Done", "Review"]);
    const { repairs } = await ensure({ repo, project: 1 }, { ...deps, cwd });
    assert.deepEqual(repairs.renameCandidates, [{ from: "In Progress", to: "Doing" }]);
    rmSync(cwd, { recursive: true, force: true });
  });

  it("add and move take only an exact column name when the settings file cannot be read", async () => {
    const cwd = checkoutWith("version: 1\nqueue: [\n");
    for (const [run, card] of [
      [(deps) => add({ repo, project: "1", item: 10 }, deps), null],
      // The park move of reconcile is this move.
      [(deps) => move({ repo, project: "1", item: "10", toColumn: "Backlog" }, deps), "Doing"],
    ]) {
      const { writes, deps } = board(["Todo", "Doing", "Done"], { card });
      await assert.rejects(run({ ...deps, cwd }), { code: "CONFIG_ERROR" });
      assert.deepEqual(writes, []);
    }
    rmSync(cwd, { recursive: true, force: true });
  });

  it("the parked list does not reach a column by alias when the settings file cannot be read", async () => {
    const cwd = checkoutWith("version: 1\nqueue: [\n");
    const { deps } = board(["Todo", "Doing", "Done"]);
    await assert.rejects(parked({ repo, project: "1" }, { ...deps, cwd }), { code: "COLUMN_NOT_FOUND" });
    rmSync(cwd, { recursive: true, force: true });
  });

  it("setup renames In Progress to the in_progress name when Ready for Review has no setting", async () => {
    const cwd = checkoutWith("version: 1\nqueue:\n  statusColumns:\n    in_progress: Doing\n");
    const { deps } = board(["Backlog", "Next Up", "In Progress", "Done"]);
    const { repairs } = await ensure({ repo, project: 1 }, { ...deps, cwd });
    assert.deepEqual(repairs.renameCandidates, [{ from: "In Progress", to: "Doing" }]);
    rmSync(cwd, { recursive: true, force: true });
  });

  it("add refuses an old pickup name when the settings file cannot be read", async () => {
    const cwd = checkoutWith("version: 1\nqueue: [\n");
    const { writes, deps } = board(["Backlog", "Ready"]);
    await assert.rejects(add({ repo, project: "1", item: 10, column: "Ready" }, { ...deps, cwd }), { code: "CONFIG_ERROR" });
    assert.deepEqual(writes, []);
    rmSync(cwd, { recursive: true, force: true });
  });
});

describe("resolveColumnRef", () => {
  it("keeps two distinct options apart", () => {
    expect(resolveColumnRef("Ready", ["Next Up", "Ready"], DEFAULT_STATE_COLUMN_NAMES)).toEqual({ name: "Ready", logical: null });
    expect(resolveColumnRef("Ready", ["Ready"], DEFAULT_STATE_COLUMN_NAMES)).toEqual({ name: "Ready", logical: "next_up" });
    expect(resolveColumnRef("On hold", ["On hold"], DEFAULT_STATE_COLUMN_NAMES)).toEqual({ name: "On hold", logical: null });
  });
});

describe("decideAdmission", () => {
  it("refuses a fact that was not read, and names the read as the recovery", () => {
    assert.throws(
      () => decideAdmission({ refinement: { action: "enqueue" }, ownership: NOT_READ }),
      (err) => err.code === "ADMISSION_FACT_UNREAD" && /assignees of the issue was not read\. Run the command again/.test(err.message),
    );
  });
});

describe("setup and the configured On hold name", () => {
  for (const [option, onHold, to, additive] of [
    ["Pending", null, "Backlog", []],
    ["Ready", null, "Next Up", ["Backlog"]],
    ["Pending", "Pending", null, ["Backlog"]],
    ["Ready", "Ready", null, ["Backlog", "Next Up"]],
  ]) {
    it(`${option} with on_hold ${onHold ?? "unset"} ${to ? `is renamed to ${to}` : "keeps its name"}`, async () => {
      const cwd = checkoutWith(onHold ? `version: 1\nqueue:\n  statusColumns:\n    on_hold: ${onHold}\n` : "version: 1\n");
      const options = option === "Pending" ? ["Pending", "Next Up", "In Progress", "Done"] : ["Ready", "In Progress", "Done"];
      const { deps } = board(options);
      const { repairs } = await ensure({ repo, project: 1, repairRename: true }, { ...deps, cwd });
      assert.deepEqual(repairs.renamesApplied, to ? [{ from: option, to }] : []);
      assert.deepEqual(repairs.additive, additive);
      rmSync(cwd, { recursive: true, force: true });
    });
  }
});
