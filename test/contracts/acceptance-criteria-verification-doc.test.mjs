import { assert, readRepo, test } from "../imported-assets-helpers.mjs";
import { assertRuleOwned } from "./_rule-helpers.mjs";
import { parseTickVerifiedCliArgs } from "../../scripts/github/tick-verified-checkboxes.mjs";

const OWNER = "skills/docs/acceptance-criteria-verification.md";

test("acceptance owner describes the automatic ledger tick and keeps a parseable manual tick command", async () => {
  assertRuleOwned("ACCEPT-CRITERIA-VERIFY-AND-REFLECT", OWNER);
  const doc = await readRepo(OWNER);
  const step5 = doc.split(/\n(?=\d+\. )/).find((text) => text.startsWith("5. "));
  assert.ok(step5, "missing step 5");
  for (const literal of ["verifiedItems", "upsert-checkpoint-verdict.mjs", "--findings-ledger", "draft_gate"]) {
    assert.ok(step5.includes(`\`${literal}\``), `step 5 missing automatic-tick handoff: ${literal}`);
  }
  assert.match(step5, /No reviewer finding, judge remedy or gate step asks to untick/);
  assert.match(step5, /the remedy is to do the missing work/);
  const command = [...doc.matchAll(/`([^`]+)`/g)].map((match) => match[1])
    .find((text) => text.startsWith("node scripts/github/tick-verified-checkboxes.mjs "));
  assert.ok(command, "missing combined verification handoff");
  // Instantiate the documented placeholders and exercise the actual argument
  // parser. Split only this bounded example; this is not a general shell parser.
  const args = command.replace("<owner/name>", "owner/repo").replace("<issue-number>", "42")
    .replace("<pr-number>", "17").replace("<exact label>...", "Verified-criterion")
    .split(/\s+/).slice(2);
  const parsed = parseTickVerifiedCliArgs(args);
  assert.equal(parsed.repo, "owner/repo");
  assert.equal(parsed.issue, 42);
  assert.equal(parsed.pr, 17);
  assert.deepEqual(parsed.verified, ["Verified-criterion"]);
});

test("step 5 consumers describe the dry-run then write-before-post tick and name the deferred-write refusal (#2898)", async () => {
  const doc = await readRepo(OWNER);
  const step5 = doc.split(/\n(?=\d+\. )/).find((text) => text.startsWith("5. "));
  assert.ok(step5.includes("The checklist of PR N (or issue N) changed after the gate read it"));
  for (const file of ["agents/templates/review.md", "skills/copilot-pr-followup/SKILL.md"]) {
    const text = await readRepo(file);
    assert.ok(!text.includes("ticks exactly these labels before it composes"), `${file}: stale phrase`);
    assert.ok(!text.includes("before it composes the verdict (step 5"), `${file}: stale phrase`);
    assert.ok(!/ticks the ledger's `verifiedItems` before it composes the verdict/.test(text), `${file}: stale phrase`);
  }
  const adr = await readRepo("docs/decisions/0230-poster-ticks-after-refusal-checks.md");
  assert.ok(adr.includes("0100"));
  const adr0100 = await readRepo("docs/decisions/0100-reviewer-verified-items-drive-the-pre-approval-tick.md");
  assert.ok(adr0100.includes("0230-poster-ticks-after-refusal-checks.md"));
});

test("acceptance owner names both completeness fields and their verdict writer", async () => {
  const doc = await readRepo(OWNER);
  const step = doc.split(/\n(?=\d+\. )/).find((text) => text.includes('`prBodyUncheckedAcItems`'));
  assert.ok(step);
  for (const literal of ["prBodyUncheckedAcItems", "prBodyUncheckedDodItems", "upsert-checkpoint-verdict.mjs", "pre_approval_gate", "pr-checklist"]) {
    assert.ok(step.includes(`\`${literal}\``), `missing completeness handoff: ${literal}`);
  }
  // Exact-label/no-uncheck behavior and checked/unchecked gate outcomes are
  // exercised by tick-verified-checkboxes and coordination/verdict suites.
  // The linked-issue scope and reviewer/judge truthfulness duty are semantic
  // review obligations, not proved by matching a sentence about completeness.
});

test("step 8 composes the review verdict with deterministic gate blockers (#2389)", async () => {
  const doc = await readRepo(OWNER);
  const step = doc.split(/\n(?=\d+\. )/).find((text) => text.startsWith("8. "));
  assert.ok(step, "missing step 8");
  // The always-post rule is scoped so it cannot contradict the refusal paragraphs.
  assert.match(step, /always post a `pre_approval_gate` comment for every completed gate attempt; the precondition refusals described below post none/);
  // The retired instruction mapped an unmet AC to findings_present.
  assert.doesNotMatch(step, /findings_present` when any AC item is not satisfied/);
  for (const row of [
    /review ledger clean and all gate prerequisites satisfied \| `clean`/,
    /blocking-severity review finding, no independent gate blocker \| `findings_present`/,
    /unmet AC\/DoD or another deterministic gate blocker \| `blocked`/,
    /review\/fan-in itself unable to complete \| `blocked`/,
  ]) {
    assert.match(step, row);
  }
  // Linkage cases are draft-boundary precondition refusals, never a composed
  // blocked the writer would refuse over a completed ledger.
  assert.doesNotMatch(step, /unable to complete \(for example no linked issue/);
  assert.match(step, /Precondition refusals stay refusals/);
  assert.match(step, /`missing_refinement_artifact`[^\n]*`REPORT_BLOCKED`/);
  // No AC source fails closed as blocked, never findings_present or clean.
  const noAc = doc.split("\n").find((line) => line.startsWith("When the spec-of-record surface carries no acceptance-criteria items"));
  assert.ok(noAc, "missing no-AC rule");
  assert.doesNotMatch(noAc, /findings_present/);
  assert.match(noAc, /the outcome is `blocked`, never `clean`/);
  assert.match(noAc, /`missing_acceptance_criteria`/);
});

// The exit table is parsed into cells: the routing is asserted on each row's result cell (keyed by the
// verdict literals in its condition cell), never on whole-row text.
function exitRow(doc, conditionToken) {
  const section = doc.slice(doc.indexOf("## Exit conditions")).split("\n## ").find((_, i) => i === 0);
  const row = section.split("\n").find((line) => line.startsWith("|") && line.includes(conditionToken));
  assert.ok(row, `missing exit row: ${conditionToken}`);
  const cells = row.split("|").slice(1, -1).map((cell) => cell.trim());
  return { condition: cells[0], result: cells[1] };
}

function assertExitRouting(doc) {
  const composed = exitRow(doc, "composed from a deterministic AC/DoD blocker");
  for (const literal of ["`pre_approval_gate`", "`blocked`"]) assert.ok(composed.condition.includes(literal), `composed row names ${literal}`);
  assert.match(composed.result, /rerun/i, "a composed AC/DoD blocked routes to a gate rerun");
  assert.doesNotMatch(composed.result, /escalate/i, "a composed AC/DoD blocked is not an escalation");
  const failed = exitRow(doc, "from the review/fan-in itself");
  assert.ok(failed.condition.includes("`blocked`"), "fan-in row names `blocked`");
  assert.match(failed.result, /escalate/i, "a fan-in blocked routes to operator escalation");
  assert.doesNotMatch(failed.result, /rerun/i, "a fan-in blocked is not a gate rerun");
}

test("gate-chain exit table routes a composed AC/DoD blocked to rerun, fan-in blocked to escalation (#2389)", async () => {
  const doc = await readRepo("skills/docs/gate-review-sub-loop-contract.md");
  assertExitRouting(doc);
  // Reworded positive: different wording, same literals and routing.
  assertExitRouting([
    "## Exit conditions",
    "| Condition | Result |",
    "|---|---|",
    "| A `pre_approval_gate` checkpoint `blocked`, composed from a deterministic AC/DoD blocker | Fix the blockers, then rerun the gate |",
    "| A `blocked` verdict from the review/fan-in itself | Escalate to the operator |",
  ].join("\n"));
  // Broken negatives: swapped routing.
  assert.throws(() => assertExitRouting([
    "## Exit conditions",
    "| `pre_approval_gate` checkpoint `blocked` composed from a deterministic AC/DoD blocker | Stop; escalate to operator |",
    "| `blocked` verdict from the review/fan-in itself | rerun the gate |",
  ].join("\n")));
});
