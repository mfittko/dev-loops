import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "bun:test";

import { OPERATOR_OWNED_LINES } from "../../packages/core/src/github/operator-owned-lines.mts";

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const ruleRow = (doc, id) => doc.split("\n").find((line) => line.includes(`<!-- rule: ${id} -->`)) ?? "";

test("OPERATOR-OWNED-LINE row names every registry entry label, the shared guard and the authorization names", () => {
  const row = ruleRow(read("skills/docs/decision-record-contract.md"), "OPERATOR-OWNED-LINE");
  assert.ok(row.length > 0);
  for (const entry of OPERATOR_OWNED_LINES) assert.ok(row.includes(entry.label), `row lacks ${entry.id}`);
  for (const text of ["guardCommentBodyNoIssuePrIds", "--standing-authorization", "standingAuthorization"]) {
    assert.ok(row.includes(text), text);
  }
});

test("the Copilot operator-form actor policy bars subagents and names the wrappers and the flag", () => {
  const doc = read("skills/docs/copilot-loop-state-graph.md");
  const rule = doc.slice(doc.indexOf("`COPILOT-STATE-BODY-DISPOSITION-RECORD`:"));
  const policy = rule.slice(0, rule.indexOf("\n\n###"));
  for (const text of ["never post it", "`comment-issue.mjs`", "`edit-comment.mjs`", "`--standing-authorization`"]) {
    assert.ok(policy.includes(text), text);
  }
  const merge = read("skills/docs/merge-preconditions.md").replace(/\s+/g, " ");
  assert.match(merge, /subagents never post it,[^.]*`--standing-authorization`/);
});

test("OPERATOR-OWNED-LINE row records the gate-surface wrap", () => {
  const row = ruleRow(read("skills/docs/decision-record-contract.md"), "OPERATOR-OWNED-LINE");
  for (const text of ["wrapOperatorOwnedPhrases", "post-gate-verdict-fallback.mjs"]) {
    assert.ok(row.includes(text), text);
  }
});
