import { assert, parseFrontmatter, readRepo, test } from "../imported-assets-helpers.mjs";
import { assertRuleOwned } from "./_rule-helpers.mjs";

test("reviewer and judge start fresh, and the reviewer configuration routes to the neutral-context and source-read owner", async () => {
  const owner = "skills/docs/gate-review-sub-loop-contract.md";
  assertRuleOwned("GATE-EXEC-BUILD-ONCE-SEED", owner);
  assertRuleOwned("GATE-EXEC-SOURCE-READ-WORKTREE", "skills/docs/gate-coordinator-fanout-contract.md");
  const reviewer = await readRepo("agents/review.agent.md");
  assert.equal(parseFrontmatter(reviewer).defaultContext, "fresh");
  assert.equal(parseFrontmatter(await readRepo("agents/judge.agent.md")).defaultContext, "fresh");
  assert.ok((await readRepo("agents/templates/review.md")).includes(owner));
  // Configuration/ownership are executable structure. No regex can establish
  // that a conductor withheld its conversation or that a reviewer read the
  // reviewed worktree. Sentinel/locality tests cover the mechanical guards;
  // those agent choices remain independent semantic-review scenarios.
});
