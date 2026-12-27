import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";

const repoRoot = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");
const collapse = (text) => text.replace(/\s+/g, " ");

// A rule block runs from its marker to the next rule marker.
function ruleBlock(content, id) {
  const start = content.indexOf(`<!-- rule: ${id} -->`);
  assert.ok(start !== -1, `${id} marker present`);
  const rest = content.slice(start + 1);
  const end = rest.indexOf("<!-- rule:");
  return collapse(end === -1 ? rest : rest.slice(0, end));
}

test("reviewer style rule links the deslop step and the reviewer agent points at the rule", () => {
  const block = ruleBlock(read("skills/docs/gate-review-comment-contract.md"), "GATE-COMMENT-REVIEWER-STYLE");
  assert.ok(block.includes("(./ab-contrast-deslop-step.md)"));
  assert.ok(fs.existsSync(path.join(repoRoot, "skills/docs/ab-contrast-deslop-step.md")));
  assert.match(read("agents/templates/review.md"), /GATE-COMMENT-REVIEWER-STYLE/);
});

test("the inline layout rule names the layout fields, the details block and the defectKey merge labels", () => {
  const block = ruleBlock(read("skills/docs/gate-review-comment-contract.md"), "GATE-COMMENT-INLINE-LAYOUT");
  for (const token of ["**Problem:**", "**Failing case:**", "**Fix:**", "<details><summary>Details</summary>", "`defectKey`", "`**Problem (<angle>):**`", "`**Fix (<angle>):**`"]) {
    assert.ok(block.includes(token), `missing: ${token}`);
  }
});

test("the reviewer agent's findings shape carries the defectKey field and its pattern", () => {
  const agent = collapse(read("agents/templates/review.md"));
  assert.match(agent, /"defectKey": "<rule ID or AC row label>"/);
  assert.match(agent, /\^\[A-Za-z0-9\._:-\]\{1,64\}\$/);
});
