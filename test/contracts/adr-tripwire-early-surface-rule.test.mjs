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

test("the rule pins the first draft hand-back, the stop and the no-resume obligations", () => {
  const row = doc.split("\n").find((line) => line.includes("<!-- rule: ADR-TRIPWIRE-EARLY-SURFACE -->"));
  assert.match(row, /coordinator MUST report an advisory hit to the operator in its first draft hand-back, before the first `draft_gate` round/u);
  assert.match(row, /a block is advisory and does not change `nextAction`/u);
  assert.match(row, /coordinator MUST stop and hand back/u);
  assert.match(row, /orchestrator MUST NOT resume the coordinator while the coordination result still reports that action at the same head and PR body/u);
  assert.match(row, /resolve_adr_tripwire[\s\S]*report_blocked/u);
});

test("the rule names no resolve_size_budget action and no size waiver flag, in the rule row or the SKILL.md paragraph", () => {
  const row = doc.split("\n").find((line) => line.includes("<!-- rule: ADR-TRIPWIRE-EARLY-SURFACE -->"));
  const paragraph = read("skills/dev-loop/SKILL.md").split("\n").find((line) => line.startsWith("- The size-budget `block` and tripwire stops apply at the ready boundary"));
  for (const surface of [row, paragraph]) {
    assert.doesNotMatch(surface, /resolve_size_budget|--waive-size-budget/u);
  }
  assert.match(row, /`size_budget_human_approval` merge precondition owns which fresh head-pinned human approvals clear it .*, and no size flag does/u);
});

test("the escalate wording is advisory after the ready flip on the rule row, the SKILL.md paragraph and ADR 4080", () => {
  const row = doc.split("\n").find((line) => line.includes("<!-- rule: ADR-TRIPWIRE-EARLY-SURFACE -->"));
  const adr = read("docs/decisions/4080-size-escalate-no-longer-stops-the-coordinator.md");
  const paragraph = read("skills/dev-loop/SKILL.md").split("\n").find((line) => line.startsWith("- The size-budget `block` and tripwire stops apply at the ready boundary"));
  assert.ok(paragraph);
  const wording = /A size-budget `escalate` is advisory in a draft round and after the ready flip \(reported in the hand-back\), and merge-pr's `size_budget_human_approval` enforces the head-pinned approve-merge marker/u;
  const contradiction = /escalate`? ((stops|maps to `?resolve_size_budget|it is `resolve_size_budget)|[^.]*waiver)|existing runner stop on `escalate`|escalate`[^.]*(waive|waiver)/u;
  for (const surface of [row, paragraph]) {
    assert.match(surface, wording);
    assert.doesNotMatch(surface, contradiction);
  }
  assert.match(adr, /A size-budget `block` still stops the coordinator at the ready boundary/u);
  assert.match(adr, /`merge-pr` still refuses an escalated merge without the head-pinned size approval/u);
});
