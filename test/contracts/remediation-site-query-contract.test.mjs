import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";

import { assertRuleOwned } from "./_rule-helpers.mjs";

const repoRoot = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const readRepo = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");
const GATE_CONTRACT = "skills/docs/gate-judge-contract.md";
const COORDINATOR_RULES = "skills/docs/gate-coordinator-contract.md";

function ruleText(file, id) {
  const text = readRepo(file);
  const start = text.indexOf(`<!-- rule: ${id} -->`);
  assert.ok(start >= 0, `${id} missing from ${file}`);
  const end = text.indexOf("\n\n", start + 1);
  return text.slice(start, end < 0 ? undefined : end).replace(/\s+/g, " ");
}

test("the remediation site query rule lives in the gate contract and names its input-form and surface lists", () => {
  assertRuleOwned("GATE-EXEC-REMEDIATION-SITE-QUERY", GATE_CONTRACT);
  const rule = ruleText(GATE_CONTRACT, "GATE-EXEC-REMEDIATION-SITE-QUERY");
  for (const needle of ["defectClass", "siteQuery", "git grep", "acceptedForms", "rejectedForms", "one row per form in one test table", "PR body scope", "changes fragment", "JSDoc", "hook header", "doc comment", "skip reason", "ruleCitations", "registered rules"]) {
    assert.ok(rule.includes(needle), `rule text names ${needle}`);
  }
});

test("the judge and fixer role templates name the rule and their halves of it", () => {
  const judge = readRepo("agents/templates/judge.md");
  assert.ok(judge.includes("GATE-EXEC-REMEDIATION-SITE-QUERY"));
  for (const needle of ["siteQuery", "defectClass", "acceptedForms[]", "rejectedForms[]", "statedSurfaces[]", "required-rules.json"]) assert.ok(judge.includes(needle), `judge names ${needle}`);
  const fixer = readRepo("agents/templates/fixer.md");
  assert.ok(fixer.includes("GATE-EXEC-REMEDIATION-SITE-QUERY"));
  for (const needle of ["returnedSites[]", "residue", "never close it with a rationale alone"]) assert.ok(fixer.includes(needle), `fixer names ${needle}`);
  // The rule block under Rules carries the shared half (the template points to it).
  const rule = ruleText(GATE_CONTRACT, "GATE-EXEC-REMEDIATION-SITE-QUERY");
  for (const needle of ["one row per form in one test table", "skip reason", "ruleCitations"]) assert.ok(rule.includes(needle), `rule names ${needle}`);
});

test("the spec-authority conflict-evidence rule names the remedy fields", () => {
  const conflictEvidence = ruleText("skills/docs/spec-authority-contract.md", "SPEC-AUTHORITY-CONFLICT-EVIDENCE");
  assert.ok(conflictEvidence.includes("defectClass") && conflictEvidence.includes("siteQuery"));
});

test("recurrence escalation is removed from the registry, the gate contract and the coordinators", () => {
  assert.equal(readRepo("skills/docs/required-rules.json").includes("GATE-EXEC-RECURRENCE-ESCALATION"), false);
  for (const file of [GATE_CONTRACT, COORDINATOR_RULES, "agents/gate-coordinator.agent.md", "agents/dev-loop.agent.md", "agents/templates/coordinator.md"]) {
    const text = readRepo(file);
    assert.equal(text.includes("GATE-EXEC-RECURRENCE-ESCALATION"), false, file);
    assert.equal(text.includes("escalationsSkipped"), false, file);
  }
});
