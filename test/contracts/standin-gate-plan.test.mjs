import assert from "node:assert/strict";
import { test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));

// Gate Plan fields the stand-in grill refuses grill-clean without.
const GATE_PLAN_FIELDS = ["Class per slice", "Disposable globs", "Seam paths", "Persistence paths", "Light review", "Replacement", "Decision"];

test("the grill names every Gate plan field and drops the Size per class field", () => {
  const skill = readFileSync(path.join(repoRoot, "skills/loop-grill/SKILL.md"), "utf8");
  assert.match(skill, /## Gate plan/);
  for (const field of GATE_PLAN_FIELDS) assert.ok(skill.includes(`\`${field}\``), `loop-grill names the ${field} field`);
  assert.match(skill, /Never emit `grill-clean` while one is missing/);
  assert.ok(!skill.includes("Size per class"));
});

test("LOCAL-DEV-SIZE-STOP holds no softLoc or waiverLoc stop", () => {
  const doc = readFileSync(path.join(repoRoot, "skills/docs/pre-pr-review-contract.md"), "utf8");
  const rule = doc.split("\n").find((line) => line.startsWith("`LOCAL-DEV-SIZE-STOP`"));
  assert.ok(rule, "LOCAL-DEV-SIZE-STOP rule line exists");
  assert.doesNotMatch(rule, /softLoc|waiverLoc/);
});

test("the gate review contract names the stand-in path tier, t3 thresholds and spike profile terms", () => {
  const doc = readFileSync(path.join(repoRoot, "skills/docs/gate-review-sub-loop-contract.md"), "utf8");
  for (const term of ["Branch by Abstraction", "match.paths", "RISK_PATH_DENYLIST_DEFAULT", "localImplementation.lightMode.riskPaths", "softLoc", "waiverLoc", "Spike profile", "--ui-review", "Durable", "Seam", "Disposable"]) {
    assert.ok(doc.includes(term), `gate-review-sub-loop-contract documents ${term}`);
  }
});
