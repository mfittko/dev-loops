import assert from "node:assert/strict";
import { test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));

const GATE_PLAN_FIELDS = ["Class per slice", "Disposable globs", "Seam paths", "Persistence paths", "Light review", "Replacement", "Decision"];

test("the grill refuses grill-clean on a stand-in issue without every Gate plan field and names the recovery", () => {
  const skill = readFileSync(path.join(repoRoot, "skills/loop-grill/SKILL.md"), "utf8");
  assert.match(skill, /## Gate plan/);
  for (const field of GATE_PLAN_FIELDS) assert.ok(skill.includes(`\`${field}\``), `loop-grill names the ${field} field`);
  assert.match(skill, /Never emit `grill-clean` while one is missing\. Recovery: add the missing fields/);
});

test("the grill drops the Size per class field and reads the class from Class per slice alone", () => {
  const skill = readFileSync(path.join(repoRoot, "skills/loop-grill/SKILL.md"), "utf8");
  assert.ok(!skill.includes("Size per class"));
  assert.match(skill, /the class of each slice comes from `Class per slice` alone/);
});

test("LOCAL-DEV-SIZE-STOP is a growth stop that holds no softLoc or waiverLoc stop", () => {
  const doc = readFileSync(path.join(repoRoot, "skills/docs/pre-pr-review-contract.md"), "utf8");
  const rule = doc.split("\n").find((line) => line.startsWith("`LOCAL-DEV-SIZE-STOP`"));
  assert.ok(rule, "LOCAL-DEV-SIZE-STOP rule line exists");
  assert.doesNotMatch(rule, /softLoc|waiverLoc/);
  assert.match(rule, /outside the planned phase/);
});

test("a previously refined stand-in with an incomplete Gate plan does not take the zero-iteration exit", () => {
  const skill = readFileSync(path.join(repoRoot, "skills/loop-grill/SKILL.md"), "utf8");
  const step1 = skill.slice(skill.indexOf("## Step 1 — Load the target"), skill.indexOf("## Step 1b"));
  assert.match(step1, /stand-in issue that lacks a complete `## Gate plan`[^.]*NOT a zero-iteration exit, even when it already carries provenance/);
});

test("the gate review contract documents the stand-in path tier, t3 thresholds and spike profile", () => {
  const doc = readFileSync(path.join(repoRoot, "skills/docs/gate-review-sub-loop-contract.md"), "utf8");
  for (const term of ["Branch by Abstraction", "match.paths", "RISK_PATH_DENYLIST_DEFAULT", "localImplementation.lightMode.riskPaths", "softLoc", "waiverLoc", "Spike profile", "--ui-review", "Durable", "Seam", "Disposable"]) {
    assert.ok(doc.includes(term), `gate-review-sub-loop-contract documents ${term}`);
  }
});
