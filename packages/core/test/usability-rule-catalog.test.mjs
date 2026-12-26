import assert from "node:assert/strict";
import { test } from "bun:test";

import {
  USABILITY_RULES,
  judgeCitationIds,
  resolveUsabilityRuleCatalog,
  testerRubricRules,
} from "../src/loop/usability-rule-catalog.mjs";

const IDS = [
  "ux-named-heuristics",
  "ux-task-rubric",
  "ux-instant-ui",
  "ux-last-change-wins",
  "ux-accessible-standard-features",
  "ux-honest-baseline",
  "ux-variants",
  "ux-stand-in-ready",
  "ux-simplicity",
];
const CONSUMER = ["ux-instant-ui", "ux-last-change-wins"];

test("the catalog holds rules 1 to 9 in order, each with an id, a title and a consumerApp flag", () => {
  assert.deepEqual(USABILITY_RULES.map((r) => r.id), IDS);
  for (const rule of USABILITY_RULES) {
    assert.deepEqual(Object.keys(rule), ["id", "title", "consumerApp"]);
    assert.ok(rule.title.trim());
    assert.equal(typeof rule.consumerApp, "boolean");
    assert.ok(Object.isFrozen(rule));
  }
});

test("rules 3 and 4 are the consumer-app rules of the tester rubric inputs and are in the judge citation set", () => {
  const catalog = resolveUsabilityRuleCatalog({});
  assert.deepEqual(testerRubricRules(catalog).map((r) => r.id), CONSUMER);
  assert.deepEqual(judgeCitationIds(catalog), IDS);
});

test("repository rules follow the shipped rules and join the citation set, not the consumer-app rubric", () => {
  const catalog = resolveUsabilityRuleCatalog({ usabilityRules: [{ id: "shop-one-cart", title: "One cart." }] });
  assert.deepEqual(judgeCitationIds(catalog), [...IDS, "shop-one-cart"]);
  assert.deepEqual(testerRubricRules(catalog).map((r) => r.id), CONSUMER);
});
