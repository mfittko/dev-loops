// Conformance guard: the first-round gate must not auto-defer a finding on its severity label.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";

import { GATE_DOCS } from "../../scripts/loop/gate-runbook.mts";
import { parseMarkdownSections } from "../../packages/core/src/loop/issue-refinement-artifact.mts";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const read = (rel) => readFile(`${repoRoot}${rel}`, "utf8");

// The exact old auto-defer sentence in both spellings; its return is the regression to prevent.
const OLD_AUTODEFER_RE = /`low`\s+(?:is|MUST be)\s+deferred only when/;

const collapse = (text) => text.replace(/\s+/g, " ");
const sentences = (text) => collapse(text).split(/(?<=[.!?:])\s+(?=[A-Z`*(|-])/);

test("agents/templates/judge.md cites the low and nit owner rule and holds no severity auto-defer", async () => {
  const text = await read("agents/templates/judge.md");
  assert.match(text, /Severity is an INPUT[\s\S]{0,60}never an auto-gate/, "judge contract must state severity is an INPUT, never an auto-gate");
  assert.match(text, /`GATE-EXEC-LOW-ROUND-FLOOR`[\s\S]{0,200}`failOpen: true`/, "judge contract must cite the low/nit rule and failOpen");
  assert.doesNotMatch(text, OLD_AUTODEFER_RE, "judge contract must NOT re-introduce the severity-based auto-defer sentence for lows");
});

test("the Phase 3.5 judge contract cites the low-round floor and holds no severity auto-defer", async () => {
  const text = await read("skills/docs/gate-judge-contract.md");
  const section = parseMarkdownSections(text).find(({ bodyLines }) =>
    bodyLines.includes("<!-- rule: GATE-EXEC-JUDGE-PHASE -->"));
  assert.ok(section, "expected the GATE-EXEC-JUDGE-PHASE section");
  const body = section.bodyLines.join("\n");
  assert.match(body, /`GATE-EXEC-LOW-ROUND-FLOOR`/);
  assert.doesNotMatch(body, OLD_AUTODEFER_RE, "Phase 3.5 must NOT re-introduce the severity-based auto-defer sentence for lows");
});

// A sentence that grants a low finding a defer "from round 1" must carry the judge-acted-low exception
// (a judge `act` low is declinable on reproduction grounds only), so no allowance site re-defers it downstream.
const lowDeferGrants = (text) => sentences(text).filter((s) => /from round 1/i.test(s) && /\blow\b/i.test(s) && /defer/i.test(s));
const unexemptedGrants = (text) => lowDeferGrants(text).filter((s) => !(s.includes("`act`") && s.includes("reproduction")));

test("the sub-loop contract carries no round-1 low-defer grant (any reintroduced grant must exempt a judge-acted low)", async () => {
  const text = (await Promise.all(GATE_DOCS.map((name) => read(`skills/docs/${name}`)))).join("\n\n");
  assert.deepEqual(lowDeferGrants(text), []);
  assert.deepEqual(unexemptedGrants(text), []);
  // Reworded positive: the exception travels with the allowance in any phrasing.
  assert.deepEqual(unexemptedGrants("A low may be deferred from round 1, unless the judge marked it `act`; the fixer then declines only on reproduction grounds."), []);
  // Broken negative: an allowance without the exception is reported.
  assert.equal(unexemptedGrants("A low may be deferred from round 1 with no fix window.").length, 1);
  // Case-insensitive: a capitalized grant is still caught.
  assert.equal(unexemptedGrants("Defer is permitted From Round 1 for Low findings.").length, 1);
});

test("the operational fixer instructions exempt a judge-acted low from the round-1 defer allowance", async () => {
  // A conductor follows the copilot-pr-followup SKILL's own fixer instructions, which must carry the
  // same judge-acted-low exception or the downstream re-defer leak reopens there.
  const text = await read("skills/copilot-pr-followup/SKILL.md");
  const matches = text.match(/judge (?:disposed )?`act`[\s\S]{0,140}reproduction grounds/g) ?? [];
  assert.ok(matches.length >= 2, `both fixer-instruction sites (classify-findings + Phase 5 triage) must treat a judge-acted finding as a reproduction-only-declinable fix target (found ${matches.length})`);
});

test("the coordinator contract and the reviewer template keep the severity calibration floor", async () => {
  for (const file of ["skills/docs/gate-coordinator-contract.md", "agents/templates/review.md"]) {
    assert.match(collapse(await read(file)), /at least `medium`[^.]*never `low`/, file);
  }
  const judge = await read("agents/templates/judge.md");
  assert.match(judge, /coverage gap that hides a fail-open path[^.\n]*stays `medium`/);
});
