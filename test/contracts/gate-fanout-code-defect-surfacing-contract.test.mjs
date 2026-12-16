import { assert, readRepo, test } from "../imported-assets-helpers.mjs";
import { assertRuleOwned } from "./_rule-helpers.mjs";
import { extractRelativeMarkdownLinks } from "../../scripts/docs/validate-links.mjs";

function assertAdversarialOwnerReference(content) {
  assert.ok(content.includes("COPILOT-FOLLOWUP-ADVERSARIAL-BRIEFING"));
  assert.ok(extractRelativeMarkdownLinks(content).some(({ rawTarget }) =>
    rawTarget === "../skills/docs/gate-coordinator-fanout-contract.md"));
}

test("scoped reviewers reference the single adversarial-briefing owner", async () => {
  assertRuleOwned("COPILOT-FOLLOWUP-ADVERSARIAL-BRIEFING", "skills/docs/gate-coordinator-fanout-contract.md");
  // The reviewer procedure lives in the review role template (ADR 2482), which names the owner by ID and repository path.
  const template = await readRepo("agents/templates/review.md");
  assert.ok(template.includes("COPILOT-FOLLOWUP-ADVERSARIAL-BRIEFING"));
  assert.ok(template.includes("skills/docs/gate-coordinator-fanout-contract.md"));
  // Full-diff fallback and meaningful contextWidened attribution are agent
  // duties. Context/prompt tests cover supplied bytes and pointers; neither
  // keyword matching nor owner discovery proves that a reviewer finds bugs.
});

test("the known-findings delivery sits in Phase 2 prose outside the adversarial-briefing rule block", async () => {
  const doc = await readRepo("skills/docs/gate-coordinator-fanout-contract.md");
  const [ruleBlock, afterBlock] = doc.split("<!-- rule: COPILOT-FOLLOWUP-ADVERSARIAL-BRIEFING -->\n")[1].split("\n\n");
  assert.ok(!ruleBlock.includes("--known-findings"));
  assert.ok(afterBlock.includes("--known-findings <path>"));
});

test("the copilot-pr-followup skill keeps no child gate recipe, fixer guard steps or post-merge copy", async () => {
  const skill = await readRepo("skills/copilot-pr-followup/SKILL.md");
  for (const gone of ["COPILOT-FOLLOWUP-ADVERSARIAL-BRIEFING", "Capability check (step 0)", "pre-write-remote-freshness-guard", "pre-commit-branch-guard", "Mandatory post-merge retrospective checkpoint write", "handoff_recorded"]) {
    assert.ok(!skill.includes(gone), `the skill no longer holds ${gone}`);
  }
  const fixer = await readRepo("agents/templates/fixer.md");
  assert.match(fixer, /pre-write-remote-freshness-guard\.mjs --branch '<mutationAuthority\.branch>'/);
  assert.match(fixer, /pre-commit-branch-guard\.mjs --expected-branch '<mutationAuthority\.branch>'/);
});

test("adversarial-owner discovery survives wording changes and refuses broken routing", () => {
  for (const label of ["Review behavior", "Required reviewing instructions"]) {
    const reference = `Follow COPILOT-FOLLOWUP-ADVERSARIAL-BRIEFING in\n[${label}](../skills/docs/gate-coordinator-fanout-contract.md).`;
    assertAdversarialOwnerReference(reference);
    assert.throws(() => assertAdversarialOwnerReference(reference.replace("COPILOT-FOLLOWUP-ADVERSARIAL-BRIEFING", "unowned advice")));
    assert.throws(() => assertAdversarialOwnerReference(reference.replace("../skills/docs/gate-coordinator-fanout-contract.md", "../skills/other/SKILL.md")));
  }
});
