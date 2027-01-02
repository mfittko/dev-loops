import { USABILITY_RULES } from "../../packages/core/src/loop/usability-rule-catalog.mts";
import { assert, readRepo, test } from "../imported-assets-helpers.mjs";

test("gate coordination reads no usability study output, so the study blocks no transition", async () => {
  for (const file of [
    "packages/core/src/loop/pr-gate-coordination.mts",
    "scripts/loop/detect-pr-gate-coordination-state.mts",
    "scripts/github/detect-checkpoint-evidence.mts",
    "scripts/github/_merge-evidence.mts",
    "scripts/github/ready-for-review.mts",
  ]) assert.doesNotMatch(await readRepo(file), /usability|design spike/iu, file);
});

test("the usability study contract has one rule-ID anchor per rule section, in catalog order", async () => {
  const content = await readRepo("skills/docs/usability-study-contract.md");
  const sections = content.split(/^### /m).slice(1).map((section) => section.split("\n"));
  assert.deepEqual(sections.map(([heading]) => heading), USABILITY_RULES.map((r) => r.id));
  for (const [heading, ...body] of sections) assert.ok(body.join("").trim(), `${heading} has no prose`);
});
