import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { pickPlacementAnchor, priorityRank } from "../../packages/core/src/projects/next-up-placement.mjs";

const card = (id, status, labels = [], repo = "o/n") => ({
  id,
  fieldValues: { nodes: [{ field: { name: "Status" }, name: status }] },
  content: { __typename: "Issue", number: 1, repository: { nameWithOwner: repo }, labels: { nodes: labels.map((name) => ({ name })) } },
});
const anchor = (items, labels, itemId = "PVTI_new") =>
  pickPlacementAnchor({ items, repo: "o/n", itemId, nextUpColumn: "Next Up", rank: priorityRank(labels) });

describe("priorityRank", () => {
  it("ranks prio:0 to prio:3 then no priority", () => {
    assert.deepEqual(["prio:0", "prio:1", "prio:2", "prio:3", "bug"].map((l) => priorityRank([l])), [0, 1, 2, 3, 4]);
    assert.equal(priorityRank([]), 4);
  });

  it("takes the highest of several priority labels", () => {
    assert.equal(priorityRank(["prio:2", "prio:0"]), 0);
  });
});

describe("pickPlacementAnchor", () => {
  it("returns no anchor for an empty Next Up", () => {
    assert.equal(anchor([card("a", "Backlog", ["prio:0"])], ["prio:0"]), null);
  });

  it("matches the repository case-insensitively and still ignores another repository", () => {
    const items = [card("a", "Next Up", ["prio:0"], "O/N"), card("b", "Next Up", ["prio:0"], "o/other"), card("c", "Next Up", ["prio:0"], "other/n")];
    assert.equal(pickPlacementAnchor({ items, repo: "O/n", itemId: "PVTI_new", nextUpColumn: "Next Up", rank: 0 }), "a");
    assert.equal(pickPlacementAnchor({ items: items.slice(1), repo: "o/n", itemId: "PVTI_new", nextUpColumn: "Next Up", rank: 0 }), null);
  });

  it("places a new prio:0 card below existing prio:0 cards", () => {
    const items = [card("a", "Next Up", ["prio:0"]), card("b", "Next Up", ["prio:0"]), card("c", "Next Up", ["prio:1"])];
    assert.equal(anchor(items, ["prio:0"]), "b");
  });

  it("places a prio:1 card between prio:0 and prio:2 cards", () => {
    const items = [card("a", "Next Up", ["prio:0"]), card("b", "Next Up", ["prio:2"])];
    assert.equal(anchor(items, ["prio:1"]), "a");
  });

  it("places an unlabeled card at the bottom", () => {
    const items = [card("a", "Next Up", ["prio:0"]), card("b", "Next Up", ["prio:3"]), card("c", "Next Up")];
    assert.equal(anchor(items, []), "c");
  });

  it("ranks a card with two priority labels by the highest", () => {
    const items = [card("a", "Next Up", ["prio:0"]), card("b", "Next Up", ["prio:1"])];
    assert.equal(anchor(items, ["prio:1", "prio:0"]), "a");
  });

  it("ignores a card from another repository", () => {
    const items = [card("a", "Next Up", ["prio:0"]), card("b", "Next Up", ["prio:0"], "other/repo")];
    assert.equal(anchor(items, ["prio:0"]), "a");
  });

  it("excludes the moved card itself", () => {
    const items = [card("a", "Next Up", ["prio:0"]), card("PVTI_new", "Next Up", ["prio:0"])];
    assert.equal(anchor(items, ["prio:0"]), "a");
  });

  it("skips a null node", () => {
    assert.equal(anchor([null, card("a", "Next Up", ["prio:1"])], ["prio:1"]), "a");
  });

  it("ignores cards in other columns", () => {
    const items = [card("a", "Next Up", ["prio:1"]), card("b", "In Progress", ["prio:1"])];
    assert.equal(anchor(items, ["prio:1"]), "a");
  });
});
