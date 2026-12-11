import assert from "node:assert/strict";
import { test } from "bun:test";

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ANGLE_LINE_MAX, condenseAnglePrompt, resolveChecklistItems, resolveSelfCheckAngles } from "../../scripts/loop/_self-check-items.mjs";

test("condenseAnglePrompt keeps the first sentence, caps it, and falls back for an empty prompt", () => {
  assert.equal(condenseAnglePrompt("Check tests.  Then more\ntext.", "a"), "Check tests.");
  assert.equal(condenseAnglePrompt("x".repeat(500), "a").length, ANGLE_LINE_MAX);
  assert.equal(condenseAnglePrompt("", "coverage"), "Apply the coverage review angle while writing.");
  assert.equal(condenseAnglePrompt(undefined, "coverage"), "Apply the coverage review angle while writing.");
});

test("condenseAnglePrompt does not end the sentence at e.g., i.e. or etc.", () => {
  assert.equal(condenseAnglePrompt("Flag modules that mix concerns (e.g. I/O + logic). More.", "a"), "Flag modules that mix concerns (e.g. I/O + logic).");
  assert.equal(condenseAnglePrompt("Use tools, i.e. the linter. More.", "a"), "Use tools, i.e. the linter.");
});

test("resolveSelfCheckAngles falls back to the shipped defaults, capped at 8 lines, for a root without config", async () => {
  const angles = await resolveSelfCheckAngles("/nonexistent-issue-3395-root", ["a.mjs"]);
  assert.ok(angles.length > 0 && angles.length <= 8);
  assert.ok(angles.every((a) => a.id === `angle:${a.angle}` && a.constraint.length <= ANGLE_LINE_MAX));
});

test("a prompt-less angle entry with a developer-checklist yields the fallback constraint, not the checklist text", async () => {
  const config = { gates: { draft: { angles: [{ name: "x", persona: "review", "developer-checklist": ["X1: Check the thing"] }] } } };
  const [angle] = await resolveSelfCheckAngles("/nonexistent-issue-3396-root", ["a.mjs"], { config });
  assert.equal(angle.constraint, "Apply the x review angle while writing.");
});

test("a duplicate developer-checklist id across angles yields no items", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "issue-3395-dup-"));
  try {
    writeFileSync(path.join(dir, ".devloops"), JSON.stringify({ version: 1, gates: { draft: { angles: [{ name: "coverage", "developer-checklist": ["C1: reuse"] }, { name: "correctness", "developer-checklist": ["C1: clash"] }] } } }));
    assert.deepEqual(await resolveChecklistItems(dir, ["a.mjs"]), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("resolveChecklistItems skips the checklist of an angle a consumer layer disables with enabled: false", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "issue-3395-disabled-"));
  try {
    writeFileSync(path.join(dir, ".devloops"), JSON.stringify({ version: 1, gates: { draft: { angles: [{ name: "threat-model", enabled: false }] } } }));
    assert.ok(!(await resolveChecklistItems(dir, ["a.mjs"])).some((i) => i.id === "T1"));
    assert.ok((await resolveChecklistItems(dir, ["a.mjs"])).some((i) => i.id === "C1"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
