import { assert, readRepo, test } from "../imported-assets-helpers.mjs";
import { assertRuleOwned } from "./_rule-helpers.mjs";

const RULE = "OPS-POLICY-HOOK-DENIAL-RECOVERABLE";
const OWNER = "skills/docs/copilot-loop-operations.md";
const ROLE_FILES = [
  "agents/templates/fixer.md",
  "agents/templates/developer.md",
  "agents/templates/review.md",
  "agents/templates/judge.md",
  "agents/templates/gate-coordinator.md",
  "agents/templates/coordinator.md",
  "skills/dev-loop/SKILL.md",
];

test("the owner doc states the fail-open split, both stops and the recovery", async () => {
  assertRuleOwned(RULE, OWNER);
  assertRuleOwned("OPS-NO-TIMEOUT-WRAPPER", OWNER);
  const doc = await readRepo(OWNER);
  const ruleAnchor = doc.indexOf(`\`${RULE}\`:`);
  assert.ok(ruleAnchor >= 0, `${RULE} anchor is missing`);
  const rule = doc.slice(ruleAnchor).split("\n")[0];
  for (const phrase of [
    "policy-hook: <rule-id>; compliant form: <text>",
    "tries the named compliant form once within its role authority and continues only if the correction succeeds",
    "A failed correction stops the actor, who hands back the original denial verbatim and the correction result",
    "A denial without the `policy-hook:` marker line stops the actor immediately",
    "runs the compliant form only when its own role contract permits that action; otherwise it stops and hands back the denial text verbatim",
    "the actor quotes the denial text verbatim, and the orchestrator decides with the operator",
  ]) {
    assert.ok(rule.includes(phrase), `${RULE} text is missing: ${phrase}`);
  }
});

test("each role surface cites the rule and still states the permission or classifier stop", async () => {
  for (const file of ROLE_FILES) {
    const text = await readRepo(file);
    assert.ok(text.includes(RULE), `${file} must cite ${RULE}`);
    assert.match(text, /permission or classifier denial/, `${file} must keep the permission or classifier stop`);
  }
});

test("the old unscoped stop wording is gone and the runner stop condition stays", async () => {
  const fixer = await readRepo("agents/templates/fixer.md");
  const skill = await readRepo("skills/dev-loop/SKILL.md");
  assert.ok(!fixer.includes("A permission or classifier denial stops this actor immediately"), "fixer bullet is still unscoped");
  const workOrder = await readRepo("scripts/loop/emit-fixer-work-order.mjs");
  assert.ok(!workOrder.includes("A permission or classifier denial stops this actor immediately"), "fixer work order is still unscoped");
  const judgeOrder = await readRepo("scripts/loop/emit-judge-work-order.mjs");
  assert.ok(!judgeOrder.includes("A permission/classifier denial stops this actor immediately"), "judge work order is still unscoped");
  const ownerDoc = await readRepo(OWNER);
  const codexAnchor = ownerDoc.indexOf("`OPS-CODEX-RUNTIME-SETUP`:");
  assert.ok(codexAnchor >= 0, "OPS-CODEX-RUNTIME-SETUP anchor is missing");
  const codexSection = ownerDoc.slice(codexAnchor);
  assert.ok(!codexSection.includes("A permission or classifier denial stops this actor immediately: no subsequent read"), "OPS-CODEX-RUNTIME-SETUP last bullet is still unscoped");
  assert.ok(!skill.includes("does not retry the denied call in any command form"), "dev-loop skill sentence is still unscoped");
  assert.ok(skill.includes("- a harness permission or classifier denial, or an interruption."), "DEV-LOOP-RUNNER-STOP-CONDITIONS stop bullet is missing");
});
