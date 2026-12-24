import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "bun:test";
import { buildSourceTemplate } from "../../scripts/github/_role-template.mjs";

const ID = "LOCAL-DEV-METRIC-LOOP";

test("the metric loop rule is registered once as agent-enforced", () => {
  const url = new URL("../../skills/docs/required-rules.json", import.meta.url);
  const entries = JSON.parse(readFileSync(url, "utf8")).requiredRules.filter((r) => r.id === ID);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].enforcement, "agent");
});

test("the developer role template carries the metric loop rule section", () => {
  assert.match(buildSourceTemplate("developer").text, new RegExp(`^### ${ID}$`, "mu"));
});

test("the refiner role template gap classes carry the metric row gap", () => {
  const gaps = buildSourceTemplate("refiner").text.split("\n## Grill gap classes\n")[1]?.split("\n## ")[0] ?? "";
  assert.match(gaps, new RegExp(`Metric row without a measurement command.*${ID}`, "u"));
});
