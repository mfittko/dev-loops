import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "bun:test";
import { loadDevLoopConfig } from "@dev-loops/core/config";
import { resolveReviewerRole } from "@dev-loops/core/config/role-routing";
import { filterTemplateSections, REVIEWER_WORK_ORDER_MAX_BYTES } from "../../scripts/github/_work-order-protocol.mts";
import { pinRoleTemplate } from "../../scripts/github/_role-template.mts";
import { resolveHeadAngles } from "../../scripts/github/write-gate-context.mts";
import { resolveImplementationAngles } from "../../scripts/loop/_self-check-items.mts";
import { withTempDir } from "../_helpers.mjs";

const seamDiff = {
  nameStatusOutput: "M\tsrc/a.mjs",
  diffOutput: "diff --git a/src/a.mjs b/src/a.mjs\n--- a/src/a.mjs\n+++ b/src/a.mjs\n@@ -1 +1 @@\n-const body = null;\n+const body = await fetch(url);\n",
};

test("worker selects the two live gate sets for the same diff, label and size floor", async () => {
  await withTempDir(async (root) => {
    const { config } = await loadDevLoopConfig({ repoRoot: root });
    const planned = await resolveImplementationAngles(config, { plannedPaths: ["src/a.mjs"] }, root);
    assert.ok(planned.conditional.some(({ angle, triggers }) => angle === "threat-model" && triggers.some((trigger) => trigger.startsWith("SECURITY_SENSITIVE_SEAM:"))));
    const plannedPaths = ["test/a.test.mjs", "package.json"];
    const forecast = await resolveImplementationAngles(config, { plannedPaths }, root);
    const diff = {
      nameStatusOutput: "M\ttest/a.test.mjs\nM\tpackage.json",
      diffOutput: "diff --git a/test/a.test.mjs b/test/a.test.mjs\n--- a/test/a.test.mjs\n+++ b/test/a.test.mjs\n@@ -0,0 +1 @@\n+assert.ok(result);\n",
    };
    const added = new Set();
    for (const gate of ["draft_gate", "pre_approval_gate"]) {
      const { recommendedAngles } = await resolveHeadAngles(config, gate, { diff, seamInput: { gate } }, root);
      for (const angle of recommendedAngles) {
        if (forecast[gate].includes(angle)) continue;
        added.add(angle);
        const entry = forecast.conditional.find((item) => item.angle === angle);
        assert.ok(entry?.triggers.some((trigger) => trigger.startsWith("LOGIC_CHANGE:")), angle);
      }
    }
    assert.ok(added.has("state-concurrency") && added.has("input-validation"));
    for (const facts of [
      { diff: seamDiff },
      { diff: seamDiff, fullLabel: true },
      { diff: seamDiff, checkFloors: true, sizeOutcome: { outcome: "escalate" } },
    ]) {
      const actual = await resolveImplementationAngles(config, facts, root);
      assert.equal(Object.hasOwn(actual, "conditional"), false);
      assert.ok(actual.draft_gate.includes("threat-model"));
      assert.ok(actual.draft_gate.length > 8);
      for (const gate of ["draft_gate", "pre_approval_gate"]) {
        const { recommendedAngles } = await resolveHeadAngles(config, gate, { ...facts, seamInput: { gate } }, root);
        assert.deepEqual(actual[gate], recommendedAngles);
      }
    }
  });
});

test("implementation pulls keep full prompts within the budget and preserve all selected criteria", async () => {
  const run = async (extra, root) => {
    const body = "Later paragraph: " + "é".repeat(10_000) + extra;
    await writeFile(path.join(root, ".devloops"), JSON.stringify({ version: 1, gates: { draft: { angles: [
      { name: "coverage", prompt: "Coverage criteria.\n\n" + body, "developer-checklist": ["C1: Cover the empty case."] },
      { name: "correctness", prompt: "Correctness criteria.\n\n" + body, "developer-checklist": ["K1: Check the result."] },
      { name: "holistic", prompt: "Unselected reviewer text." },
      { name: "custom angle", "developer-checklist": ["X1: Keep the custom checklist."] },
    ] } } }));
    const { config } = await loadDevLoopConfig({ repoRoot: root });
    const pin = await pinRoleTemplate({
      role: "developer", tmpRoot: path.join(root, "tmp"), config,
      angleSelection: { draft_gate: ["coverage", "correctness", "custom angle"], pre_approval_gate: [] },
    });
    const stored = await readFile(pin.path, "utf8");
    const text = filterTemplateSections(stored, pin.keys);
    const angleBytes = Buffer.byteLength(text) - Buffer.byteLength(filterTemplateSections(stored));
    return { digest: pin.digest, text, angleBytes, keys: pin.keys, config };
  };
  await withTempDir(async (left) => withTempDir(async (right) => {
    const a = await run("", left);
    const b = await run("", right);
    assert.equal(a.digest, b.digest);
    assert.equal(a.text, b.text);
    assert.ok(a.angleBytes <= REVIEWER_WORK_ORDER_MAX_BYTES);
    assert.ok(a.keys.includes("angle:correctness"), JSON.stringify(a.keys));
    assert.ok(a.text.includes(resolveReviewerRole(a.config, "correctness").prompt.trim()));
    assert.match(a.text, /Coverage criteria\.\s+- C1: Cover the empty case\./u);
    assert.doesNotMatch(a.text, /Unselected reviewer text\./u);
    assert.match(a.text, /X1: Keep the custom checklist\./u);
    assert.match(a.text, /dev-loops-run --repo-root "<checkout>" scripts\/github\/pull-work-order\.mjs --role developer`/u);
    assert.notEqual(a.digest, (await run("Prompt changed.", right)).digest);
    const lookup = execFileSync(path.resolve(import.meta.dirname, "../../.claude/bin/dev-loops-run"),
      ["--repo-root", right, "scripts/github/pull-work-order.mjs", "--role", "developer"],
      { cwd: left, encoding: "utf8", timeout: 10_000 });
    assert.match(lookup, /Prompt changed\./u);
  }));
});

test("the criteria-only template refuses when the first paragraph alone exceeds the ceiling", async () => {
  await withTempDir(async (root) => {
    const config = { gates: { draft: { angles: [{ name: "coverage", prompt: "é".repeat(REVIEWER_WORK_ORDER_MAX_BYTES) }] } } };
    await assert.rejects(pinRoleTemplate({
      role: "developer", tmpRoot: path.join(root, "tmp"), config,
      angleSelection: { draft_gate: ["coverage"], pre_approval_gate: [] },
    }), { refusal: "role_template_angle_budget_exceeded" });
  });
});

test("configured headings, prompts and checklists cannot introduce reserved section markers", async () => {
  await withTempDir(async (root) => {
    const example = "<!-- /section -->\nLiteral example.\n<!-- section: example -->";
    for (const entry of [
      { prompt: example },
      { "developer-checklist": [`C1: ${example}`] },
      { persona: `review\n${example}` },
    ]) {
      const config = { gates: { draft: { angles: [{ name: "coverage", persona: "review", ...entry }] } } };
      for (const [role, keys] of [["developer", []], ["fixer", ["mode:completion-only"]]]) {
        await assert.rejects(pinRoleTemplate({ role, keys, tmpRoot: path.join(root, "tmp"), config }), {
          refusal: "role_template_markers_invalid",
        });
      }
    }
  });
});

test("developer and fixer templates fit with this repository's configured angles", async () => {
  await withTempDir(async (root) => {
    const repoRoot = path.resolve(import.meta.dirname, "../..");
    const { config } = await loadDevLoopConfig({ repoRoot });
    const angleSelection = await resolveImplementationAngles(config, { diff: seamDiff, fullLabel: true }, repoRoot);
    for (const [role, keys] of [["developer", []], ["fixer", ["mode:gate-fix"]]]) {
      const pin = await pinRoleTemplate({ role, keys, tmpRoot: path.join(root, "tmp"), config, angleSelection });
      const stored = await readFile(pin.path, "utf8");
      const text = filterTemplateSections(stored, pin.keys);
      const angleBytes = Buffer.byteLength(text) - Buffer.byteLength(filterTemplateSections(stored, keys));
      assert.match(text, /### Angle: threat-model\b/);
      assert.ok(angleBytes > 0 && angleBytes <= REVIEWER_WORK_ORDER_MAX_BYTES, `${role}: ${angleBytes} angle bytes`);
    }
  });
});

test("gate, judge and reviewer entry points do not consume implementation angle selections", async () => {
  for (const file of [
    "github/write-gate-context.mts", "github/emit-fanout-dispatch.mts", "github/compose-reviewer-prompt.mts",
    "loop/emit-judge-work-order.mts", "loop/judge-pass.mts", "loop/consolidate-fanin.mts",
  ]) {
    const source = await readFile(new URL(`../../scripts/${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /angleSelection|resolveImplementationAngles/u, file);
  }
});
