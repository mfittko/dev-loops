import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";

const repoRoot = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const read = (rel) => readFileSync(path.join(repoRoot, rel), "utf8");

function ruleRow() {
  const row = read("skills/docs/decision-record-contract.md")
    .split("\n")
    .find((line) => line.includes("<!-- rule: ADR-TRIPWIRE-STANDING-WAIVER -->"));
  assert.ok(row, "ADR-TRIPWIRE-STANDING-WAIVER row is missing from the decision record contract");
  return row;
}

test("ADR-TRIPWIRE-STANDING-WAIVER is registered once and owned by the decision record contract", () => {
  const rules = JSON.parse(read("skills/docs/required-rules.json")).requiredRules;
  assert.equal(rules.filter((r) => r.id === "ADR-TRIPWIRE-STANDING-WAIVER").length, 1);
  assert.equal(read("skills/docs/decision-record-contract.md").split("<!-- rule: ADR-TRIPWIRE-STANDING-WAIVER -->").length, 2);
});

test("the rule names the refusing wrappers and offers no waiver command", () => {
  const row = ruleRow();
  for (const token of ["edit-pr.mjs", "create-pr.mjs", "comment-issue.mjs", "edit-comment.mjs", "OPERATOR-OWNED-LINE"]) {
    assert.ok(row.includes(token), `rule row names ${token}`);
  }
  assert.doesNotMatch(row, /pr waive-/u);
});

test("the decision record contract lists five trigger bullets and drops the contract-doc trigger and the standing-waiver section", () => {
  const doc = read("skills/docs/decision-record-contract.md");
  const [, afterLead] = doc.split("The trigger classes are:\n");
  assert.ok(afterLead, "lead-in is missing");
  const bullets = afterLead.split("\n\n")[0].split("\n").filter((l) => l.startsWith("- "));
  assert.equal(bullets.length, 5);
  assert.doesNotMatch(doc, /Standing waiver for contract-doc triggers/u);
  assert.doesNotMatch(doc, /pr waive-/u);
  assert.match(doc, /`adrTripwireWaiver`/u);
});

test("adr_tripwire is listed in the merge preconditions, the sanctioned-wrapper section and the merge-pr usage text", () => {
  const doc = read("skills/docs/merge-preconditions.md");
  assert.match(doc, /^12\. ✅ ADR tripwire \(`adr_tripwire`\)/mu);
  assert.match(doc, /^- The wrapper includes the `adr_tripwire` precondition/mu);
  assert.match(read("scripts/github/merge-pr.mts"), /merge_approval, adr_tripwire,/u);
});
