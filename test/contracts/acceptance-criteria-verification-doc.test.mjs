import { assert, readRepo, test } from "../imported-assets-helpers.mjs";
import { assertRuleOwned } from "./_rule-helpers.mjs";

const OWNER = "skills/docs/acceptance-criteria-verification.md";

const step = async (predicate) => {
  const found = (await readRepo(OWNER)).split(/\n(?=\d+\. )/).find(predicate);
  assert.ok(found, "missing step");
  return found;
};

test("acceptance owner names the automatic-tick handoff and forbids agent ticks", async () => {
  assertRuleOwned("ACCEPT-CRITERIA-VERIFY-AND-REFLECT", OWNER);
  const step5 = await step((text) => text.startsWith("5. "));
  for (const literal of ["verifiedItems", "upsert-checkpoint-verdict.mjs", "--findings-ledger", "draft_gate"]) {
    assert.ok(step5.includes(`\`${literal}\``), `step 5 missing automatic-tick handoff: ${literal}`);
  }
  assert.match(step5, /inline_single_agent/);
  assert.match(step5, /operator runs `tick-verified-checkboxes\.mjs`/);
  // Approval rule: one check of the literal prohibition.
  assert.match(step5, /Agents must never check items/);
});

test("acceptance owner names both completeness fields and their verdict writer", async () => {
  const completeness = await step((text) => text.includes("`prBodyUncheckedAcItems`"));
  for (const literal of ["prBodyUncheckedAcItems", "prBodyUncheckedDodItems", "upsert-checkpoint-verdict.mjs", "pre_approval_gate", "pr-checklist"]) {
    assert.ok(completeness.includes(`\`${literal}\``), `missing completeness handoff: ${literal}`);
  }
});

test("step 8 maps each review outcome to its verdict value (#2389)", async () => {
  const step8 = await step((text) => text.startsWith("8. "));
  for (const row of [
    /review ledger clean and all gate prerequisites satisfied \| `clean`/,
    /blocking-severity review finding, no independent gate blocker \| `findings_present`/,
    /unmet AC\/DoD or another deterministic gate blocker \| `blocked`/,
    /review\/fan-in itself unable to complete \| `blocked`/,
  ]) {
    assert.match(step8, row);
  }
  assert.match(step8, /`missing_refinement_artifact`[^\n]*`REPORT_BLOCKED`/);
  const doc = await readRepo(OWNER);
  assert.match(doc, /`missing_acceptance_criteria`/);
});

function exitRow(doc, conditionToken) {
  const section = doc.slice(doc.indexOf("## Exit conditions")).split("\n## ")[0];
  const row = section.split("\n").find((line) => line.startsWith("|") && line.includes(conditionToken));
  assert.ok(row, `missing exit row: ${conditionToken}`);
  const cells = row.split("|").slice(1, -1).map((cell) => cell.trim());
  return { condition: cells[0], result: cells[1] };
}

test("gate-chain exit table routes a composed AC/DoD blocked to rerun, fan-in blocked to escalation (#2389)", async () => {
  const doc = await readRepo("skills/docs/gate-review-sub-loop-contract.md");
  const composed = exitRow(doc, "composed from a deterministic AC/DoD blocker");
  for (const literal of ["`pre_approval_gate`", "`blocked`"]) assert.ok(composed.condition.includes(literal), `composed row names ${literal}`);
  assert.match(composed.result, /rerun/i, "a composed AC/DoD blocked routes to a gate rerun");
  assert.doesNotMatch(composed.result, /escalate/i, "a composed AC/DoD blocked is not an escalation");
  const failed = exitRow(doc, "from the review/fan-in itself");
  assert.ok(failed.condition.includes("`blocked`"), "fan-in row names `blocked`");
  assert.match(failed.result, /escalate/i, "a fan-in blocked routes to operator escalation");
  assert.doesNotMatch(failed.result, /rerun/i, "a fan-in blocked is not a gate rerun");
});
