import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";
import { renderPiAgent } from "../../scripts/lib/pi-agent-render.mts";
import { buildAngleNamingSuffix } from "../../scripts/github/emit-fanout-dispatch.mjs";
import { TEMPLATE_WORKER_RULES } from "../../scripts/github/_work-order-protocol.mjs";
import { roleTemplateBuilder } from "../../scripts/github/_role-template.mjs";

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
  for (const skill of ["loop-grill", "review", "ui-review"]) {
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
    const file = ".claude/agents/" + name + ".md";
    if (["developer", "quality", "docs", "refiner", "gate-coordinator"].includes(name)) {
      for (const instructions of [pi, read(file)]) {
        assert.match(instructions, /scripts\/github\/pull-work-order\.mjs <executionIdentity>/);
        assert.match(instructions, new RegExp(`pull-work-order\\.mjs --role ${name} <executionIdentity>`));
      }
      const template = new URL(`agents/templates/${name}.md`, root);
      const text = readFileSync(template, "utf8");
      if (name !== "gate-coordinator") {
        // The worker-rules bullet reaches every other template role once (the test below pins it).
        assert.doesNotMatch(text, /Before drafting or revising GitHub prose/, template.pathname);
        continue;
      }
      const link = text.match(/Before drafting or revising[^\n]*?\]\(([^)]+github-prose\.md)\)/);
      assert.ok(link, template.pathname);
      assert.equal(new URL(link[1], template).href, new URL(guide, root).href);
      assert.ok(readFileSync(new URL(link[1], template), "utf8").includes("exact outgoing text"), template.pathname);
      continue;
    }
    if (name !== "dev-loop") {
      for (const instructions of [pi, read(file), raw]) assert.doesNotMatch(instructions, /Before drafting or revising GitHub prose/, name);
      continue;
    }
    assert.ok(pi.includes(fileURLToPath(new URL(guide, root))), name);
    const link = read(file).match(/Before drafting or revising[^\n]*?\]\((\.\.\/skills\/docs\/github-prose\.md)\)/);
    assert.ok(link, file);
    assert.ok(readFileSync(new URL(link[1], new URL(file, root)), "utf8").includes("exact outgoing text"));
  }
});

test("a reviewer with a pulled role template receives the authoring contract resolved against the toolchain root of its context; the unit context holds no procedure", () => {
  assert.ok(TEMPLATE_WORKER_RULES.includes(`GitHub prose contract at \`<toolchainRoot>/${guide}\``));
  const prompt = buildAngleNamingSuffix({ angles: ["correctness"] }, "correctness");
  assert.equal(prompt.includes("GitHub prose contract"), false);
});

test("each worker template role pulls the authoring contract once, through the worker-rules bullet", () => {
  for (const role of ["developer", "docs", "quality", "refiner", "fixer"]) {
    const { text } = roleTemplateBuilder(role)();
    assert.equal(text.split("Before drafting or revising GitHub prose").length - 1, 1, role);
  }
});
