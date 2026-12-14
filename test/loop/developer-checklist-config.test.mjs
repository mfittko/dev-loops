// PRE-PR-DEVELOPER-SELF-CHECK: the developer-checklist key on gates.draft.angles is the single source of the self-check items.
import assert from "node:assert/strict";
import { test } from "bun:test";
import { FileConfigSchema, loadDevLoopConfig } from "@dev-loops/core/config";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// A temp dir with no .devloops: only the shipped defaults load (os.tmpdir is not rm'd: an empty dir).
const emptyRoot = () => mkdtempSync(path.join(os.tmpdir(), "issue-3395-defaults-"));
const withChecklist = (lines) => ({ version: 1, gates: { draft: { angles: [{ name: "coverage", "developer-checklist": lines }] } } });

test("the config schema accepts a valid developer-checklist", () => {
  assert.equal(FileConfigSchema.safeParse(withChecklist(["C1: Add a test."])).success, true);
});

test("the config schema rejects a malformed, blank or empty developer-checklist", () => {
  for (const bad of [["no id here"], ["c1: lower case id"], ["C1:"], ["C1: "], []]) {
    assert.equal(FileConfigSchema.safeParse(withChecklist(bad)).success, false, JSON.stringify(bad));
  }
});

test("the shipped defaults carry the checklist ids under the mapped angles", async () => {
  const { config } = await loadDevLoopConfig({ repoRoot: emptyRoot() });
  const byAngle = Object.fromEntries(config.gates.draft.angles.filter((a) => a["developer-checklist"]).map((a) => [a.name, a["developer-checklist"].map((l) => l.split(":")[0])]));
  assert.deepEqual(byAngle, {
    coverage: ["C1", "C2", "C3", "C4"],
    correctness: ["K1"],
    determinism: ["A6"],
    "contradiction-lens": ["A8"],
    "contract-surface": ["CS1", "CS2", "A4"],
    "input-validation": ["I1", "I2"],
    "threat-model": ["T1"],
    "packaging-runtime": ["PK1"],
    "state-concurrency": ["S1", "A3"],
    "pr-description": ["P1", "P2"],
    holistic: ["K2"],
  });
});

test("the shipped draft_gate pr-description prompt asks whether each AC and DoD row can be met and whether the names it cites exist", async () => {
  const { config } = await loadDevLoopConfig({ repoRoot: emptyRoot() });
  const prompt = config.gates.draft.angles.find((a) => a.name === "pr-description").prompt;
  assert.match(prompt, /whether recorded evidence can meet it before the gate verdict/);
  assert.match(prompt, /whether every command, script or file the row names exists in the target repo/);
});

test("checklist line P2 names the changelog validator, keeps its id and stays within 200 characters", async () => {
  const { config } = await loadDevLoopConfig({ repoRoot: emptyRoot() });
  const line = config.gates.draft.angles.find((a) => a.name === "pr-description")["developer-checklist"].find((l) => l.startsWith("P2:"));
  assert.match(line, /validate-changelog-completeness\.mjs/u);
  assert.ok(line.length <= 200, `${line.length}`);
});
