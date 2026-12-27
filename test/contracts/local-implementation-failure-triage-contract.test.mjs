import {
  assert,
  readRepo,
  test,
} from "../imported-assets-helpers.mjs";
import { assertRuleOwned, assertRulePresent } from "./_rule-helpers.mjs";

const SKILL_PATH = "skills/local-implementation/SKILL.md";

test("local-implementation skill owns the narrow failure-triage order by rule ID", async () => {
  assertRulePresent("LOCAL-FAILURE-TRIAGE-ORDER");
  assertRuleOwned("LOCAL-FAILURE-TRIAGE-ORDER", SKILL_PATH);

  const content = await readRepo(SKILL_PATH);
  const section = content.split("## Narrow failure-triage fast path")[1]?.split(/^## /m)[0] ?? "";
  assert.ok((section.match(/^\d+\.\s/gm) ?? []).length >= 7, "narrow failure-triage fast path should keep its 7 ordered steps");
  assert.match(section, /`git status`/);
});
