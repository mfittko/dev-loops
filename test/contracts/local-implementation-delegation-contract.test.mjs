import {
  assert,
  readRepo,
  test,
} from "../imported-assets-helpers.mjs";
import { assertRuleOwned, assertRulePresent } from "./_rule-helpers.mjs";
import { parseMarkdownSections } from "../../packages/core/src/loop/issue-refinement-artifact.mts";
import { extractRelativeMarkdownLinks } from "../../scripts/docs/validate-links.mjs";

const SKILL_PATH = "skills/local-implementation/SKILL.md";

test("local-implementation skill owns the delegation table by rule ID", async () => {
  assertRulePresent("LOCAL-DELEGATION-TABLE");
  assertRuleOwned("LOCAL-DELEGATION-TABLE", SKILL_PATH);
  const content = await readRepo(SKILL_PATH);
  for (const role of ["developer", "quality", "docs", "fixer"]) {
    assert.match(content, new RegExp("\\|\\s*`" + role + "`\\s*\\|", "i"), `delegation table should route work to \`${role}\``);
  }
});

test("local implementation delegates handoff derivation and lifecycle to their owners", async () => {
  const content = await readRepo(SKILL_PATH);
  const sections = parseMarkdownSections(content);
  const section = sections.find(({ bodyLines }) => bodyLines.some((line) => line.includes("../docs/workflow-handoff-contract.md")));
  assert.ok(section, "missing handoff owner");
  const body = section.bodyLines.join("\n");
  const links = extractRelativeMarkdownLinks(body).map(({ rawTarget }) => rawTarget);
  for (const owner of ["../docs/workflow-handoff-contract.md", "../docs/pr-lifecycle-contract.md"]) {
    assert.ok(links.includes(owner), `missing owner: ${owner}`);
  }
  for (const field of ["requiredReads", "nextAction"]) assert.ok(body.includes(`\`${field}\``));
});

test("local-implementation developer loop prescribes no pre-PR gate fan-out (LOCAL-DEV-SELF-CHECK-NO-FANOUT)", async () => {
  assertRulePresent("LOCAL-DEV-SELF-CHECK-NO-FANOUT");
  assertRuleOwned("LOCAL-DEV-SELF-CHECK-NO-FANOUT", SKILL_PATH);
  const content = await readRepo(SKILL_PATH);
  const loop = content.match(/## Implementation loop for the phase[\s\S]*?(?=\n## )/)?.[0];
  assert.ok(loop, "SKILL must contain an 'Implementation loop for the phase' section");

  // Gate rules: one literal check each.
  assert.match(loop, /MUST NOT dispatch review subagents/);
  assert.match(loop, /MUST NOT be summarized as clean/);
  assert.doesNotMatch(loop, /resolveReviewerRole/);
  for (const token of [/`draft_gate`/, /`pre_approval_gate`/, /gate-review-comment-contract\.md/]) {
    assert.match(loop, token);
  }
});
