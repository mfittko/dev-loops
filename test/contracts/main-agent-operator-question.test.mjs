import { assert, readRepo, test } from "../imported-assets-helpers.mjs";

// Approval rule: one literal check.
test("the main-agent contract keeps the question rule and accepts only the exact Yes approval", async () => {
  const main = await readRepo("skills/docs/main-agent-contract.md");
  assert.ok(main.includes("<!-- rule: MAIN-AGENT-ASK-NOT-BLOCK-LANES -->"));
  assert.match(main, /Only the answer exactly `Yes` counts/);
});
