import assert from "node:assert/strict";
import { test } from "bun:test";

import { assertRuleOwned, assertRulePresent, extractOwnedText } from "./_rule-helpers.mjs";
import { readRepo } from "../imported-assets-helpers.mjs";

test("dev-loop SKILL inlines the sanctioned consolidate-fanin fan-out dispatch command (#1637)", async () => {
  const skill = await readRepo("skills/dev-loop/SKILL.md");
  assert.match(skill, /node <dev-loops-package-root>\/cli\/index\.mjs gate consolidate-fanin --findings-dir <dir> --head-sha <current_head_sha> --gate <gate>/);
  assert.match(skill, /--ledger-out <ledger-path> \\\n  --emit-plan <emit-plan-path>/);
  assert.match(await readRepo("skills/copilot-pr-followup/SKILL.md"), /node <dev-loops-package-root>\/cli\/index\.mjs gate consolidate-fanin [^`]*--emit-plan <emit-plan-path>/);
});

test("dev-loop SKILL conditions the pr_draft pre-flight exception on draftStart (#2456)", async () => {
  const skill = await readRepo("skills/dev-loop/SKILL.md");
  assert.match(skill, /`state: "pr_draft"`[^\n]*`draftStart`/);
});

test("dev-loop SKILL enforces bounded-timeout test runs and a bounded Copilot probe", async () => {
  const skill = await readRepo("skills/dev-loop/SKILL.md");
  assert.match(skill, /bun test --timeout <ms> <file>/);
  assert.match(skill, /node <dev-loops-package-root>\/cli\/index\.mjs gate probe-copilot --timeout 300/);
  assert.doesNotMatch(skill, /timeout 540 <cmd>/);
});

test("dev-loop surfaces name the bounded foreground probe scripts", async () => {
  for (const file of ["skills/dev-loop/SKILL.md", "agents/templates/coordinator.md"]) {
    const doc = await readRepo(file);
    assert.match(doc, /probe-copilot-review\.mjs/, file);
    assert.match(doc, /wait-pr-checks\.mjs/, file);
    assert.match(doc, /--timeout\b(?!-ms)/, file);
  }
});

test("loop-grill skill enforces the count-based AC unit + dispatch-mode guardrail (#1649)", async () => {
  const skill = await readRepo("skills/loop-grill/SKILL.md");
  assertRulePresent("GRILL-COUNT-AC-UNIT-DISPATCH-MODE");
  assertRuleOwned("GRILL-COUNT-AC-UNIT-DISPATCH-MODE", "skills/loop-grill/SKILL.md");
  const owned = extractOwnedText(skill, "GRILL-COUNT-AC-UNIT-DISPATCH-MODE");
  for (const unit of ["sentinel", "angle", "dispatch-unit"]) {
    assert.ok(owned.includes("`" + unit + "`"), `missing count unit: ${unit}`);
  }
});

test("loop-grill owns its agent rules and the registry marks them as agent rules", async () => {
  const { requiredRules } = JSON.parse(await readRepo("skills/docs/required-rules.json"));
  for (const id of ["GRILL-UX-PERSONA-STUDY", "GRILL-SECOND-REFINER", "GRILL-UX-DESIGN-STAGE"]) {
    assertRulePresent(id);
    assertRuleOwned(id, "skills/loop-grill/SKILL.md");
    assert.equal(requiredRules.find((rule) => rule.id === id)?.enforcement, "agent", id);
  }
});

test("dev-loop agent contract names the blocking join forms (#2176)", async () => {
  const agent = await readRepo("agents/templates/coordinator.md");
  assert.match(agent, /`async: false`/);
  assert.match(agent, /`subagent_wait`/);
});

test("no skill, agent, or generated Claude asset prescribes a `timeout N` shell wrapper (issue 2755)", async () => {
  const { readdirSync, readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const { join } = await import("node:path");
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const markdownIn = (dir) => readdirSync(join(root, dir), { recursive: true })
    .filter((p) => p.endsWith(".md") && !p.split("/").some((s) => s === "node_modules" || s === "worktrees"))
    .map((p) => join(dir, p));
  const wrapper = /(?:^|[`\s])g?timeout (?:-\S+ )*\d+[smhd]?\s/m;
  assert.ok(wrapper.test("\`timeout 90 bun test x\` "), "the wrapper regex must match a known wrapper line");

  const scanned = ["skills", "agents", ".claude"].flatMap(markdownIn);
  assert.ok(scanned.length > 0, "the scan must visit markdown files");
  const offenders = scanned
    .filter((file) => wrapper.test(readFileSync(join(root, file), "utf8")));
  assert.deepEqual(offenders, []);
});
