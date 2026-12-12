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

test("the rule pins the refusal surfaces and names the decision record and the operator's GitHub UI edit as the remedy", () => {
  const row = ruleRow();
  assert.match(row, /edit-pr\.mjs[\s\S]*refuse a body whose set of marker lines differs/u);
  assert.match(row, /create-pr\.mjs[\s\S]*refuse any marker line/u);
  assert.match(row, /comment-issue\.mjs[\s\S]*edit-comment\.mjs[\s\S]*OPERATOR-OWNED-LINE/u);
  assert.match(row, /decision record[\s\S]*GitHub UI/u);
  assert.doesNotMatch(row, /pr waive-/u);
});

test("the decision record contract lists four trigger classes and drops the contract-doc trigger and the standing-waiver section", () => {
  const doc = read("skills/docs/decision-record-contract.md");
  const [, afterLead] = doc.split("The four trigger classes are:\n");
  assert.ok(afterLead, "lead-in is missing");
  const bullets = afterLead.split("\n\n")[0].split("\n").filter((l) => l.startsWith("- "));
  assert.equal(bullets.length, 4);
  assert.doesNotMatch(doc, /Standing waiver for contract-doc triggers/u);
  assert.doesNotMatch(doc, /pr waive-/u);
  assert.match(doc, /`adrTripwireWaiver` key is a hard cut/u);
});

test("ADR 0119 amends ADR 0052 and leaves it unedited", () => {
  const adr = read("docs/decisions/0119-standing-authorization-for-adr-tripwire-waivers.md");
  assert.match(adr, /Amends \[0052\]\(\.\/0052-adr-tripwire-fail-closed\.md\)/u);
});

test("adr_tripwire is listed in the merge preconditions, the sanctioned-wrapper section and the merge-pr usage text", () => {
  const doc = read("skills/docs/merge-preconditions.md");
  assert.match(doc, /^12\. ✅ ADR tripwire \(`adr_tripwire`\)/mu);
  assert.match(doc, /^- The wrapper includes the `adr_tripwire` precondition/mu);
  assert.match(read("scripts/github/merge-pr.mjs"), /merge_approval, adr_tripwire,/u);
});

test("ADR 0132 amends ADR 0119", () => {
  assert.match(read("docs/decisions/0132-merge-pr-enforces-adr-tripwire-and-reissues-stale-waivers.md"), /Amends \[0119\]\(\.\/0119-standing-authorization-for-adr-tripwire-waivers\.md\)/u);
});

test("ADR 3782 records the drop and carries the supersede and amend status lines", () => {
  const record = read("docs/decisions/3782-tripwire-drops-contract-doc-trigger-and-standing-waiver.md");
  assert.match(record, /forced 0 decision records/u);
  assert.match(record, /5 of the 30 add a rule/u);
  for (const [id, file] of [["0121", "0121-standing-adr-tripwire-waiver-authorization-2026-10.md"], ["0252", "0252-waiver-reads-the-converged-source-ledger.md"], ["0301", "0301-matrix-path-only-spec-change-keeps-waiver-proof.md"], ["3828", "3828-amend-0252-carried-pre-approval-gate-waiver-source.md"]]) {
    assert.match(read(`docs/decisions/${file}`), /Superseded by \[3782\]/u, `ADR ${id}`);
  }
  for (const file of ["0052-adr-tripwire-fail-closed.md", "0119-standing-authorization-for-adr-tripwire-waivers.md", "0132-merge-pr-enforces-adr-tripwire-and-reissues-stale-waivers.md", "3843-amend-0123-stale-draft-gate-spec-digest-reroutes-draft-path.md"]) {
    assert.match(read(`docs/decisions/${file}`), /Amended by \[3782\]/u, file);
  }
});
