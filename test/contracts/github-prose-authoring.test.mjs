import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";
import { renderPiAgent } from "../../extension/pi-agent-render.mjs";
import { buildAngleNamingSuffix } from "../../scripts/github/emit-fanout-dispatch.mjs";

const root = new URL("../../", import.meta.url);
const read = (file) => readFileSync(new URL(file, root), "utf8");
const guide = "skills/docs/github-prose.md";

test("the repository author and orchestrator can resolve the shared contract", () => {
  for (const file of [".github/copilot-instructions.md", "skills/docs/main-agent-contract.md"]) {
    const link = read(file).match(/Before drafting or revising[^\n]*?\]\(([^)]+github-prose\.md)\)/);
    assert.ok(link, file);
    assert.equal(new URL(link[1], new URL(file, root)).href, new URL(guide, root).href);
  }
});

test("standalone GitHub authors read the packaged contract before composing or revising", () => {
  for (const skill of ["dev-loop", "loop-grill", "review", "local-implementation", "copilot-pr-followup", "ui-review"]) {
    for (const prefix of ["", ".claude/"]) {
      const file = prefix + "skills/" + skill + "/SKILL.md";
      const link = read(file).match(/Before drafting or revising[^\n]*?\]\((\.\.\/docs\/github-prose\.md)\)/);
      assert.ok(link, file);
      assert.ok(readFileSync(new URL(link[1], new URL(file, root)), "utf8").includes("exact outgoing text"), file);
    }
  }
});

test("delegated authors in Pi and Claude can open the contract in their own instructions", () => {
  for (const name of ["dev-loop", "gate-coordinator", "developer", "quality", "docs", "refiner", "review", "judge", "fixer"]) {
    const raw = read("agents/" + name + ".agent.md");
    const pi = renderPiAgent(raw);
    assert.ok(pi.includes(fileURLToPath(new URL(guide, root))), name);
    const file = ".claude/agents/" + name + ".md";
    const link = read(file).match(/Before drafting or revising[^\n]*?\]\((\.\.\/skills\/docs\/github-prose\.md)\)/);
    assert.ok(link, file);
    assert.ok(readFileSync(new URL(link[1], new URL(file, root)), "utf8").includes("exact outgoing text"));
  }
});

test("a reviewer with a pulled work order receives the emitting package's authoring contract", () => {
  const prompt = buildAngleNamingSuffix({ angles: ["correctness"] }, "correctness", []);
  assert.ok(prompt.includes(fileURLToPath(new URL(guide, root))));
});
