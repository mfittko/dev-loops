import { assert, readRepo, test } from "../imported-assets-helpers.mjs";
import { assertRuleOwned } from "./_rule-helpers.mjs";

const RULE = "OPS-ONE-COMMAND-PER-STEP";
const OWNER = "skills/docs/copilot-loop-operations.md";
const CITING_ROLES = ["agents/dev-loop.agent.md", "agents/developer.agent.md", "agents/fixer.agent.md"];

test("the owner doc states the one-command form, the read forms and the ask-driven fallback", async () => {
  assertRuleOwned(RULE, OWNER);
  const doc = await readRepo(OWNER);
  const anchor = doc.indexOf(`\`${RULE}\`:`);
  assert.ok(anchor >= 0, `${RULE} anchor is missing`);
  const rule = doc.slice(anchor).split("\n")[0];
  for (const phrase of [
    "a commit, a push, a verdict or validation record, `pr create`, the ready flip or a merge",
    "its own Bash call",
    "No `&&`, `||`, `;`, `|`, `&` or newline joins a lifecycle step to another command",
    "https://code.claude.com/docs/en/permissions.md",
    "Under Claude Code, an actor reads a repository file with the Read tool, and searches with the Grep tool when its tool list grants Grep.",
    "`scripts/github/` wrapper",
    "`probe-ci-status.mjs --commit <oid>` instead of a raw `gh run list`",
    "(full form for one read: `probe-ci-status.mjs --repo <owner/name> --commit <oid> --timeout 0`)",
    "`OPS-POLICY-HOOK-DENIAL-RECOVERABLE`",
    "the hand-back also names the exact denied command",
    "`Re-dispatch`",
    "`Operator runs it`",
    "the documented known gap under `PURPOSE-OPERATOR-ANSWERS-ONLY`, logged as a blocker in the issue that owns the stopping tool",
    "`Stop the lane`",
    "`MAIN-AGENT-OPERATOR-QUESTION-SCOPE`",
    "`MAIN-AGENT-ASK-NOT-BLOCK-LANES`",
    "never relays an operator approval to a subagent as consent",
    "no actor reruns the same denied form",
  ]) {
    assert.ok(rule.includes(phrase), `${RULE} text is missing: ${phrase}`);
  }
});

test("the three lifecycle roles cite the rule by ID", async () => {
  for (const file of CITING_ROLES) {
    assert.ok((await readRepo(file)).includes(RULE), `${file} must cite ${RULE}`);
  }
});

test("the fixer cites the rule outside the Codex after-pull section", async () => {
  const fixer = await readRepo("agents/fixer.agent.md");
  const codex = fixer.indexOf("## Codex after-pull setup");
  const next = fixer.indexOf("\n## ", codex + 1);
  assert.ok(codex >= 0 && next > codex, "fixer Codex after-pull section is missing");
  assert.ok(!fixer.slice(codex, next).includes(RULE), `${RULE} must not sit in the Codex after-pull section`);
  assert.ok(fixer.includes(RULE), `fixer must cite ${RULE}`);
});
