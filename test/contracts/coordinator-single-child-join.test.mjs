// Contract guards for COORDINATOR-SINGLE-CHILD-JOIN and its notification fallback.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "bun:test";

const read = (file) => readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");
const CONTRACT = "skills/docs/gate-coordinator-fanout-contract.md";
const JOIN = "gate wait-for-units --artifact <hand-back path>";
const ID = "COORDINATOR-SINGLE-CHILD-JOIN";
const FALLBACK = "COORDINATOR-SINGLE-CHILD-JOIN-NOTIFICATION-FALLBACK";
const registered = (id) => JSON.parse(read("skills/docs/required-rules.json")).requiredRules.some((rule) => rule.id === id);

test("the single-child join rule and its fallback are registered, ordered after the harness join and name their literals", () => {
  const contract = read(CONTRACT);
  assert.ok(registered(ID) && registered(FALLBACK));
  const harness = contract.indexOf("rule: GATE-EXEC-HARNESS-JOIN");
  const join = contract.indexOf(`<!-- rule: ${ID} -->`);
  const fallback = contract.indexOf(`<!-- rule: ${FALLBACK} -->`);
  assert.ok(harness >= 0 && join > harness && fallback > join);
  const rule = contract.slice(fallback, contract.indexOf("**Re-run rule:**"));
  for (const token of ["`timeout`", "`--artifact`", "`--timeout 0`", "three consecutive `timeout`", "`COORDINATOR-HANDBACK-ONE-REPORT`"]) {
    assert.ok(rule.includes(token), `fallback names ${token}`);
  }
  assert.ok(read("skills/docs/anti-patterns.md").includes(`\`${FALLBACK}\``));
  for (const file of ["skills/dev-loop/SKILL.md", "agents/templates/coordinator.md", ".claude/skills/dev-loop/SKILL.md"]) {
    assert.ok(read(file).includes(FALLBACK), file);
  }
});

test("the developer and quality templates write the hand-back file that the join rule reads", () => {
  const file = "tmp/work-order-executions/<executionIdentity>.handback.json";
  for (const template of ["agents/templates/developer.md", "agents/templates/quality.md"]) {
    const text = read(template);
    assert.ok(text.includes('`{ "outcome": "done", "report": "<hand-back text>" }`') && text.includes(`\`${file}\``), template);
  }
  assert.ok(read(CONTRACT).includes(`\`<checkout>/${file}\``));
  assert.ok(read("agents/templates/fixer.md").includes('`{ "headSha": "<full pushed SHA>" }`'));
});

test("each routed --artifact join command carries the --after reference", () => {
  for (const file of [CONTRACT, "skills/docs/gate-fixer-contract.md", "skills/docs/pre-pr-review-contract.md", "skills/local-implementation/SKILL.md", "skills/copilot-pr-followup/SKILL.md", "skills/dev-loop/SKILL.md", "agents/templates/coordinator.md"]) {
    const text = read(file);
    for (let at = text.indexOf("gate wait-for-units --artifact"); at >= 0; at = text.indexOf("gate wait-for-units --artifact", at + 1)) {
      assert.match(text.slice(at, at + 160), /--after /, `${file} at ${at}`);
    }
  }
});

test("the routed fixer dispatch prose names the --artifact join command", () => {
  for (const file of [CONTRACT, "skills/local-implementation/SKILL.md", "skills/copilot-pr-followup/SKILL.md", "skills/dev-loop/SKILL.md", "agents/templates/coordinator.md"]) {
    assert.ok(read(file).includes(JOIN), file);
  }
});

test("each routed sentence that gives the --artifact join carries the Claude Code qualifier", () => {
  for (const file of ["skills/local-implementation/SKILL.md", "skills/copilot-pr-followup/SKILL.md", "skills/dev-loop/SKILL.md", "agents/templates/coordinator.md", ".claude/skills/dev-loop/SKILL.md"]) {
    const text = read(file);
    let at = text.indexOf(JOIN);
    assert.ok(at >= 0, file);
    for (; at >= 0; at = text.indexOf(JOIN, at + 1)) {
      assert.match(text.slice(Math.max(0, at - 400), at), /Claude Code/, `${file} at ${at}`);
    }
  }
});
