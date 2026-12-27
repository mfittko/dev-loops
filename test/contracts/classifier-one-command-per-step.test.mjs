import { assert, readRepo, test } from "../imported-assets-helpers.mjs";
import { assertRuleOwned } from "./_rule-helpers.mjs";

const RULE = "OPS-ONE-COMMAND-PER-STEP";
const OWNER = "skills/docs/copilot-loop-operations.md";
const CITING_ROLES = ["agents/templates/coordinator.md", "agents/templates/developer.md", "agents/templates/fixer.md"];

test("the owner doc names the joining operators, the read wrapper, the ask options and the cited rules", async () => {
  assertRuleOwned(RULE, OWNER);
  const doc = await readRepo(OWNER);
  const anchor = doc.indexOf(`\`${RULE}\`:`);
  assert.ok(anchor >= 0, `${RULE} anchor is missing`);
  const rule = doc.slice(anchor).split("\n")[0];
  for (const token of [
    "No `&&`, `||`, `;`, `|`, `&` or newline joins a lifecycle step to another command",
    "`probe-ci-status.mjs --repo <owner/name> --commit <oid> --timeout 0`",
    "`OPS-POLICY-HOOK-DENIAL-RECOVERABLE`",
    "`Re-dispatch`",
    "`Operator runs it`",
    "`Stop the lane`",
    "`PURPOSE-OPERATOR-ANSWERS-ONLY`",
    "`MAIN-AGENT-OPERATOR-QUESTION-SCOPE`",
    "`MAIN-AGENT-ASK-NOT-BLOCK-LANES`",
    // Approval guard: an operator approval is never relayed as consent.
    "never relays an operator approval to a subagent as consent",
  ]) {
    assert.ok(rule.includes(token), `${RULE} text is missing: ${token}`);
  }
});

test("the three lifecycle roles cite the rule by ID", async () => {
  for (const file of CITING_ROLES) {
    assert.ok((await readRepo(file)).includes(RULE), `${file} must cite ${RULE}`);
  }
});

test("the fixer template cites the rule outside any Codex-only section", async () => {
  const fixer = await readRepo("agents/templates/fixer.md");
  const codexOnly = [...fixer.matchAll(/<!-- section: harness:codex -->([\s\S]*?)<!-- \/section -->/g)].map((match) => match[1]);
  assert.ok(codexOnly.every((section) => !section.includes(RULE)), `${RULE} must not sit in a Codex-only section`);
  assert.ok(fixer.includes(RULE), `fixer must cite ${RULE}`);
});
