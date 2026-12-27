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

test("the owner doc names the policy-hook marker line and the verbatim quote", async () => {
  assertRuleOwned(RULE, OWNER);
  assertRuleOwned("OPS-NO-TIMEOUT-WRAPPER", OWNER);
  const doc = await readRepo(OWNER);
  const ruleAnchor = doc.indexOf(`\`${RULE}\`:`);
  assert.ok(ruleAnchor >= 0, `${RULE} anchor is missing`);
  const rule = doc.slice(ruleAnchor).split("\n")[0];
  for (const token of ["policy-hook: <rule-id>; compliant form: <text>", "`policy-hook:`", "quotes the denial text verbatim"]) {
    assert.ok(rule.includes(token), `${RULE} text is missing: ${token}`);
  }
});

test("each role surface cites the rule and still states the permission or classifier stop", async () => {
  for (const file of ROLE_FILES) {
    const text = await readRepo(file);
    assert.ok(text.includes(RULE), `${file} must cite ${RULE}`);
    assert.match(text, /permission or classifier denial/, `${file} must keep the permission or classifier stop`);
  }
});
