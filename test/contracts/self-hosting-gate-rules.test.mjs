// The self-hosting gate rules live in their canonical docs.
import { assert, readRepo, test } from "../imported-assets-helpers.mjs";
import { assertRuleOwned, assertRulePresent } from "./_rule-helpers.mjs";

const collapse = (text) => text.replace(/\s+/g, " ");

test("GATE-SELF-HOST-EXPAND-CONTRACT and GRILL-SELF-HOST-PATH are registered and owned", async () => {
  const manifest = JSON.parse(await readRepo("skills/docs/required-rules.json"));
  for (const [id, owner] of [
    ["GATE-SELF-HOST-EXPAND-CONTRACT", "skills/docs/gate-review-sub-loop-contract.md"],
    ["GRILL-SELF-HOST-PATH", "skills/loop-grill/SKILL.md"],
  ]) {
    assertRulePresent(id);
    assertRuleOwned(id, owner);
    assert.ok(manifest.requiredRules.some((rule) => rule.id === id), `expected ${id} in required-rules.json`);
  }
});

test("WORKTREE-SCRIPT-LAUNCHER-CWD names the --repo-root form and the dispatched pull line in its plain and root forms", async () => {
  const doc = await readRepo("skills/docs/worktree-guidance.md");
  const start = doc.indexOf("<!-- rule: WORKTREE-SCRIPT-LAUNCHER-CWD -->");
  const rule = collapse(doc.slice(start, doc.indexOf("\n## ", start)));
  for (const token of [
    "`dev-loops-run --repo-root <checkout> scripts/<path>`",
    "`dev-loops-run scripts/github/pull-work-order.mjs <id>`",
    "`dev-loops-run --repo-root <root> scripts/github/pull-work-order.mjs <id>`",
  ]) {
    assert.ok(rule.includes(token), `rule names ${token}`);
  }
});
