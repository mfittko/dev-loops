import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";

const repoRoot = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const read = (rel) => readFileSync(path.join(repoRoot, rel), "utf8");
const doc = read("skills/docs/decision-record-contract.md");

test("ADR-TRIPWIRE-EARLY-SURFACE is registered once and owned by the decision record contract", () => {
  const rules = JSON.parse(read("skills/docs/required-rules.json")).requiredRules;
  assert.equal(rules.filter((r) => r.id === "ADR-TRIPWIRE-EARLY-SURFACE").length, 1);
  assert.equal(doc.split("<!-- rule: ADR-TRIPWIRE-EARLY-SURFACE -->").length, 2);
});

test("the rule row keeps the stop, the no-resume and the typed actions", () => {
  const row = doc.split("\n").find((line) => line.includes("<!-- rule: ADR-TRIPWIRE-EARLY-SURFACE -->"));
  assert.match(row, /MUST stop and hand back/u);
  assert.match(row, /MUST NOT resume the coordinator/u);
  assert.match(row, /resolve_adr_tripwire[\s\S]*report_blocked/u);
});

test("the rule names no resolve_size_budget action and no size waiver flag, and both surfaces name the size approval precondition", () => {
  const row = doc.split("\n").find((line) => line.includes("<!-- rule: ADR-TRIPWIRE-EARLY-SURFACE -->"));
  const paragraph = read("skills/dev-loop/SKILL.md").split("\n").find((line) => line.startsWith("- The size-budget `block` and tripwire stops apply at the ready boundary"));
  for (const surface of [row, paragraph]) {
    assert.doesNotMatch(surface, /resolve_size_budget|--waive-size-budget/u);
    assert.match(surface, /`size_budget_human_approval`/u);
  }
});
