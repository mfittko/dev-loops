import assert from "node:assert/strict";
import { test } from "bun:test";
import { parse as parseYaml } from "yaml";
import { readRepo } from "../imported-assets-helpers.mjs";

// Every input below is PARSED out of the real .github/workflows/gate-evidence.yml
// (docs/decisions/0076): a concurrency flip or a reuse/recompute head-selection
// swap in the workflow changes what this derives, which flips the assertions.
async function deriveWorkflowFacts() {
  const content = await readRepo(".github/workflows/gate-evidence.yml");
  const workflow = parseYaml(content);
  const detectorJob = workflow.jobs["gate-evidence-runner"];
  const reporterJob = workflow.jobs["gate-evidence-reporter"];
  const detectorCancels = detectorJob.concurrency["cancel-in-progress"] === true;
  const reporterCancels = reporterJob.concurrency["cancel-in-progress"] === true;

  const postStep = reporterJob.steps.find((step) => step.id === "post");
  assert.ok(postStep, "expected the reporter's post step");
  const run = postStep.run;
  const env = postStep.env ?? {};

  // Classify an env var by which PR-state it ultimately reads, so the model
  // reasons in roles ("detector's own evaluated head", "this run's own
  // recompute evaluated head", "the reporter's independently-resolved own
  // head") rather than in var names — a rename survives, a role SWAP does not.
  const roleOf = (varName) => {
    const expr = env[varName];
    if (typeof expr === "string" && expr.includes("gate-evidence-runner.outputs.evaluated_head_sha")) return "detector";
    if (typeof expr === "string" && expr.includes("recompute_check.outputs.evaluated_head_sha")) return "recompute";
    if (typeof expr === "string" && expr.includes("steps.pr.outputs.head_sha")) return "reporterOwn";
    throw new Error(`unrecognized head-selection env var: ${varName} -> ${expr}`);
  };

  const recomputeIfElse = run.match(/if \[ "\$RECOMPUTE" = "true" \]; then([\s\S]*?)else([\s\S]*?)fi/);
  assert.ok(recomputeIfElse, "expected an if $RECOMPUTE = true / else / fi block in the post step");
  const recomputeVar = recomputeIfElse[1].match(/evaluated_head_sha="\$(\w+)"/)?.[1];
  const reuseVar = recomputeIfElse[2].match(/evaluated_head_sha="\$(\w+)"/)?.[1];
  assert.ok(recomputeVar && reuseVar, "expected evaluated_head_sha assigned in both RECOMPUTE branches");

  const fallbackIfElse = run.match(/if \[ -n "\$evaluated_head_sha" \]; then([\s\S]*?)else([\s\S]*?)fi/);
  assert.ok(fallbackIfElse, "expected an empty-evaluated-head fallback if/else/fi block in the post step");
  const fallbackVar = fallbackIfElse[2].match(/head_sha="\$(\w+)"/)?.[1];
  assert.ok(fallbackVar, "expected a fallback head_sha assignment");

  return {
    detectorCancels,
    reporterCancels,
    recomputeRole: roleOf(recomputeVar),
    reuseRole: roleOf(reuseVar),
    fallbackRole: roleOf(fallbackVar),
  };
}

test("derived workflow facts: detector cancels, reporter does not, and head-selection roles are correctly paired", async () => {
  const facts = await deriveWorkflowFacts();
  assert.equal(facts.detectorCancels, true);
  assert.equal(facts.reporterCancels, false);
  assert.equal(facts.recomputeRole, "recompute", "the RECOMPUTE branch must post to this run's OWN recompute-evaluated head");
  assert.equal(facts.reuseRole, "detector", "the REUSE branch must post to the detector's OWN evaluated head");
  assert.equal(facts.fallbackRole, "reporterOwn", "an empty evaluated head must fall back to the reporter's own resolved head");
});
