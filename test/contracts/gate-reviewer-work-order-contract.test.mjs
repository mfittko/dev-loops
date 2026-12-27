import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";
import { GATE_DOCS } from "../../scripts/loop/gate-runbook.mjs";
import { assertRuleOwned } from "./_rule-helpers.mjs";

const repoRoot = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");
const CONTRACT = "skills/docs/gate-review-sub-loop-contract.md";
const COORD = "skills/docs/gate-coordinator-contract.md";
const FANOUT = "skills/docs/gate-coordinator-fanout-contract.md";
const ALL_GATE_DOCS = GATE_DOCS.map((name) => `skills/docs/${name}`);

// The full rule paragraph: from its marker to the next rule marker or heading.
function ruleBlock(content, id) {
  const start = content.indexOf(`<!-- rule: ${id} -->`);
  assert.ok(start !== -1, `${id} marker present`);
  const rest = content.slice(start + 1);
  const ends = [rest.indexOf("<!-- rule:"), rest.search(/\n#{2,4} /)].filter((i) => i !== -1);
  return rest.slice(0, Math.min(...ends));
}

test("BUILD-ONCE-SEED and FANOUT-DISPATCH-EMIT seed by reference through requiredReads", () => {
  for (const [id, doc] of [["GATE-EXEC-BUILD-ONCE-SEED", CONTRACT], ["GATE-EXEC-FANOUT-DISPATCH-EMIT", FANOUT]]) {
    assertRuleOwned(id, doc);
    assert.match(ruleBlock(read(doc), id), /requiredReads/);
  }
  // Evidence rule: one literal check that clipped evidence stays forbidden.
  assert.match(ruleBlock(read(CONTRACT), "GATE-EXEC-BUILD-ONCE-SEED"), /MUST NOT[^.]*clip/);
});

test("the first-wave release rule is owned and names its telemetry field", () => {
  assertRuleOwned("GATE-EXEC-FIRST-WAVE-RELEASE", COORD);
  assert.match(ruleBlock(read(COORD), "GATE-EXEC-FIRST-WAVE-RELEASE"), /`cacheReuseVerified: false`/);
});

test("the retired primer rules are gone from the contract and the registry; the identity guards stay registered", () => {
  const contract = ALL_GATE_DOCS.map(read).join("\n");
  const registry = JSON.parse(read("skills/docs/required-rules.json")).requiredRules.map((r) => (typeof r === "string" ? r : r.id));
  for (const retired of ["GATE-EXEC-PRIME", "GATE-EXEC-PRIMER-EVIDENCE"]) {
    assert.equal(contract.includes(`<!-- rule: ${retired} -->`), false, `${retired} marker retired`);
    assert.equal(registry.includes(retired), false, `${retired} retired from required-rules.json`);
  }
  assert.doesNotMatch(contract, /primer-evidence/);
  for (const guard of ["GATE-EXEC-BRIEFING-PREFIX", "GATE-EXEC-ROUND-RETIREMENT", "GATE-EXEC-RESOLVED-ANGLE-EVIDENCE", "GATE-EXEC-FANOUT-DISPATCH-EMIT", "GATE-EXEC-CACHE-TELEMETRY"]) {
    assert.ok(registry.includes(guard), `${guard} stays registered`);
    assert.ok(contract.includes(`<!-- rule: ${guard} -->`), `${guard} stays owned by the contract`);
  }
});

test("per-harness delivery: the Pi and Claude rows relay the dispatchPrompt", () => {
  const contract = read(FANOUT);
  const table = contract.slice(contract.indexOf("**Per-harness delivery.**"), contract.indexOf("**Content inlining.**"));
  for (const lead of ["| Code-driven Pi", "| Agent-driven Claude Code"]) {
    const row = table.split("\n").find((line) => line.startsWith(lead));
    assert.ok(row, "delivery row present");
    assert.match(row, /`dispatchPrompt`/);
  }
});

test("review agent names the required-read field and the blocked emitter", () => {
  const agent = read("agents/templates/review.md");
  const bullet = agent.slice(agent.indexOf("- Required reads:")).split("\n- ")[0];
  assert.ok(bullet.includes("`required: true`"), "names the manifest field");
  assert.ok(bullet.includes("`emit-reviewer-blocked.mjs`"), "names the blocked emitter");
});
