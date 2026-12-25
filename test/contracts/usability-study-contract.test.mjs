import { USABILITY_RULES } from "../../packages/core/src/loop/usability-rule-catalog.mjs";
import { assert, readRepo, test } from "../imported-assets-helpers.mjs";

test("the usability study contract has one rule-ID anchor per rule section, in catalog order", async () => {
  const content = await readRepo("skills/docs/usability-study-contract.md");
  const sections = content.split(/^### /m).slice(1).map((section) => section.split("\n"));
  assert.deepEqual(sections.map(([heading]) => heading), USABILITY_RULES.map((r) => r.id));
  for (const [heading, ...body] of sections) assert.ok(body.join("").trim(), `${heading} has no prose`);
});
