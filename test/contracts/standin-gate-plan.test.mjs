import assert from "node:assert/strict";
import { test } from "bun:test";
import { readFileSync } from "node:fs";

const GATE_PLAN_FIELDS = ["Class per slice", "Disposable globs", "Seam paths", "Persistence paths", "Light review", "Replacement", "Decision", "Size per class"];

test("the grill refuses grill-clean on a stand-in issue without every Gate plan field and names the recovery", () => {
  const skill = readFileSync("skills/loop-grill/SKILL.md", "utf8");
  assert.match(skill, /## Gate plan/);
  for (const field of GATE_PLAN_FIELDS) assert.ok(skill.includes(`\`${field}\``), `loop-grill names the ${field} field`);
  assert.match(skill, /Never emit `grill-clean` while one is missing\. Recovery: add the missing fields/);
});

test("the gate review contract documents the stand-in path tier, t3 thresholds and spike profile", () => {
  const doc = readFileSync("skills/docs/gate-review-sub-loop-contract.md", "utf8");
  for (const term of ["Branch by Abstraction", "match.paths", "RISK_PATH_DENYLIST_DEFAULT", "localImplementation.lightMode.riskPaths", "softLoc", "waiverLoc", "Spike profile", "--ui-review", "Durable", "Seam", "Disposable"]) {
    assert.ok(doc.includes(term), `gate-review-sub-loop-contract documents ${term}`);
  }
});
