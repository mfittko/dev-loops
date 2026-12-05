import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";

const repoRoot = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const read = (rel) => readFileSync(path.join(repoRoot, rel), "utf8");
const ID = "RETRO-COPILOT-ONLY-FINDINGS";
const OWNER = "skills/docs/retrospective-checkpoint-contract.md";

test("the rule is registered once as a doc rule", () => {
  const entries = JSON.parse(read("skills/docs/required-rules.json")).requiredRules.filter((r) => r.id === ID);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].enforcement, "doc");
});

for (const file of [OWNER, `.claude/${OWNER}`]) {
  test(`${file} defines the rule once and pins the matcher, the hand check and the none record`, () => {
    const text = read(file);
    assert.equal(text.split(`<!-- rule: ${ID} -->`).length, 2);
    const start = text.indexOf(`<!-- rule: ${ID} -->`);
    const end = text.indexOf("\n## ", start);
    const rule = text.slice(start, end === -1 ? undefined : end);
    assert.match(rule, /shouldHaveCaughtAngles/u);
    assert.match(rule, /at least one Copilot round/u);
    assert.match(read("scripts/loop/match-copilot-threads-to-gate-findings.mjs"), /shouldHaveCaughtAngles/u);
    assert.match(rule, /scripts\/loop\/match-copilot-threads-to-gate-findings\.mjs/u);
    assert.match(rule, /pre_approval_gate findings by hand/u);
    assert.match(rule, /record "none"/u);
    assert.match(rule, /RETRO-ADVISORY-NEVER-GATE/u);
  });
}
