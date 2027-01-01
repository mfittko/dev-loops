import { assert, readRepo, test } from "../imported-assets-helpers.mjs";

// Approval rule: one literal check.
test("the main-agent contract keeps the question rule and accepts only the exact Yes approval", async () => {
  const main = await readRepo("skills/docs/main-agent-contract.md");
  assert.ok(main.includes("<!-- rule: MAIN-AGENT-ASK-NOT-BLOCK-LANES -->"));
  const rule = main.split("<!-- rule: MAIN-AGENT-ASK-NOT-BLOCK-LANES -->")[1].split("\n### ")[0];
  assert.match(rule, /invalidates head-bound approval/);
  assert.match(main, /Only the answer exactly `Yes` counts/);
});

// The mirror strips pi-only blocks, so the link must sit outside them.
test("the source and the Claude mirror both link the fresh reader check", async () => {
  for (const file of ["skills/docs/main-agent-contract.md", ".claude/skills/docs/main-agent-contract.md"]) {
    assert.match(await readRepo(file), /Before the first coordinator dispatch for a slice of a multi-slice issue[^\n]*--entry fresh[^\n]*#fresh-reader-before-a-slice-starts\)/, file);
  }
});
