import assert from "node:assert/strict";
import { test } from "bun:test";

import { assertRuleOwned, assertRulePresent, extractOwnedText } from "./_rule-helpers.mjs";
import { readRepo } from "../imported-assets-helpers.mjs";

// Guardrails added by the rc.5 agent-instruction-guardrails docs bundle
// (#1637, #1650, #1660, #1649). These contract checks pin the presence of the
// guidance at its canonical surface so a doc reword cannot silently drop it.

test("dev-loop SKILL inlines the sanctioned consolidate-fanin fan-out dispatch imperative (#1637)", async () => {
  const skill = await readRepo("skills/dev-loop/SKILL.md");
  // The gate fan-out dispatch guardrail names the CLI inline (not only via cross-ref).
  assert.match(
    skill,
    /node <dev-loops-package-root>\/cli\/index\.mjs gate consolidate-fanin --findings-dir <dir> --head-sha <current_head_sha> --gate <gate>/,
    "the dev-loop SKILL should inline the consolidate-fanin invocation at the dispatch guardrail",
  );
  // Fan-in refuses a fan-out round without --emit-plan (ADR 0106), so the sanctioned calls pass it.
  assert.match(skill, /--ledger-out <ledger-path> \\\n  --emit-plan <emit-plan-path>/);
  assert.match(await readRepo("skills/copilot-pr-followup/SKILL.md"), /SAME single sanctioned call\.[^:]*: `node <dev-loops-package-root>\/cli\/index\.mjs gate consolidate-fanin [^`]*--emit-plan <emit-plan-path>/);
  // The never-hand-roll rule is visible at the dispatch guardrail.
  assert.match(
    skill,
    /Never hand-roll reviewer dispatch via `Promise\.all\(runs\.run\)` \+ transcript-tailing/i,
    "the dev-loop SKILL should state the never-hand-roll rule at the dispatch guardrail",
  );
  assert.match(
    skill,
    /await each reviewer's findings artifact at its deterministic output path/i,
    "the dev-loop SKILL should require awaiting the findings artifact at its deterministic path",
  );
});

test("dev-loop SKILL conditions the pr_draft pre-flight exception on draftStart (#2456)", async () => {
  const skill = await readRepo("skills/dev-loop/SKILL.md");
  assert.match(skill, /`state: "pr_draft"` and the startup output for this PR carries `draftStart`/);
  assert.match(skill, /Without `draftStart`, the `pr_draft` stop still aborts/);
});

test("dev-loop SKILL enforces bounded-timeout test runs (#1650)", async () => {
  const skill = await readRepo("skills/dev-loop/SKILL.md");
  assert.match(
    skill,
    /bun test --timeout <ms> <file>/,
    "the dev-loop SKILL should bound test runs with bun's own --timeout flag",
  );

});

test("dev-loop SKILL enforces bounded Copilot/CI watch (#1660)", async () => {
  const skill = await readRepo("skills/dev-loop/SKILL.md");
  assert.match(
    skill,
    /node <dev-loops-package-root>\/cli\/index\.mjs gate probe-copilot --timeout 300/,
    "the bounded-watch guardrail should name the bounded probe invocation",
  );
  assert.doesNotMatch(skill, /timeout 540 <cmd>/);
  // Prior-stall anecdotes and wording cannot prove the timeout policy.
  // probe-copilot-review/run-watch-cycle tests cover executable timeout behavior.

});

test("dev-loop contract pins a bounded FOREGROUND inline probe for the Copilot/CI wait and forbids the backgrounded sleep-poll (#2065)", async () => {
  const skill = await readRepo("skills/dev-loop/SKILL.md");
  const agent = await readRepo("agents/templates/coordinator.md");
  for (const [name, doc] of [["SKILL", skill], ["agent", agent]]) {
    // the sanctioned wait names the bounded foreground inline probe scripts
    assert.match(doc, /probe-copilot-review\.mjs/, `${name} should name the bounded foreground probe script`);
    assert.match(doc, /wait-pr-checks\.mjs/, `${name} should name the CI wait probe script`);
    // Assert the sentence SEMANTICS, not just isolated words (Copilot review, #2065): each doc must
    // (a) tie a FOREGROUND probe to an explicit --timeout bound, and (b) explicitly
    // FORBID/ban the backgrounded wait — a doc that merely mentioned "background" while permitting
    // it must fail. The two assertions below each require a foreground+bounded phrase and a
    // prohibition phrase in proximity to the wait subject.
    assert.match(
      doc,
      /foreground[\s\S]{0,160}--timeout\b(?!-ms)|--timeout\b(?!-ms)[\s\S]{0,160}foreground/i,
      `${name} should tie the FOREGROUND probe to an explicit --timeout bound`,
    );
    assert.match(
      doc,
      /(?:forbidden|never|must not|banned|barred)[\s\S]{0,80}background|background[\s\S]{0,120}(?:forbidden|never|must not|banned|barred|orphan)/i,
      `${name} should explicitly forbid the backgrounded wait, not merely mention "background"`,
    );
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
  // Owner/token checks do not prove both-mode validation: that agent duty is
  // reviewed semantically; historical incident numbers are not its contract.

});

test("loop-grill owns GRILL-UX-PERSONA-STUDY and the registry marks it an agent rule", async () => {
  assertRulePresent("GRILL-UX-PERSONA-STUDY");
  assertRuleOwned("GRILL-UX-PERSONA-STUDY", "skills/loop-grill/SKILL.md");
  const registry = JSON.parse(await readRepo("skills/docs/required-rules.json"));
  const entry = registry.requiredRules.find((rule) => rule.id === "GRILL-UX-PERSONA-STUDY");
  assert.equal(entry?.enforcement, "agent");
  assert.ok(entry.enforcementNote);
});

test("loop-grill owns GRILL-SECOND-REFINER and the registry marks it an agent rule", async () => {
  assertRulePresent("GRILL-SECOND-REFINER");
  assertRuleOwned("GRILL-SECOND-REFINER", "skills/loop-grill/SKILL.md");
  const registry = JSON.parse(await readRepo("skills/docs/required-rules.json"));
  assert.equal(registry.requiredRules.find((rule) => rule.id === "GRILL-SECOND-REFINER")?.enforcement, "agent");
});

test("loop-grill owns GRILL-UX-DESIGN-STAGE and the registry marks it an agent rule", async () => {
  assertRulePresent("GRILL-UX-DESIGN-STAGE");
  assertRuleOwned("GRILL-UX-DESIGN-STAGE", "skills/loop-grill/SKILL.md");
  const registry = JSON.parse(await readRepo("skills/docs/required-rules.json"));
  const entry = registry.requiredRules.find((rule) => rule.id === "GRILL-UX-DESIGN-STAGE");
  assert.equal(entry?.enforcement, "agent");
  assert.ok(entry.enforcementNote);
});

test("dev-loop agent contract broadens the blocking-wait invariant to CI/Copilot waits and states orchestrator-owned + fresh-context invariants (#2176)", async () => {
  const agent = await readRepo("agents/templates/coordinator.md");
  // AC1: the blocking-wait invariant enumerates CI-green and Copilot-review alongside judge/fixer/reviewer,
  // and forbids the turn-ending detached background wait.
  assert.match(
    agent,
    /Awaiting any wait the run depends on[\s\S]{0,200}CI-green wait[\s\S]{0,80}Copilot-review wait/i,
    "the wait invariant should enumerate CI-green and Copilot-review waits alongside judge/fixer/reviewer",
  );
  assert.match(
    agent,
    /detached background wait that ends the turn/i,
    "the wait invariant should forbid the detached background wait that ends the turn",
  );
  // AC1 routing: the invariant routes each wait kind to its correct mechanism (integration with #2065).
  assert.match(
    agent,
    /join a CI-green or Copilot-review wait with the bounded foreground probe/i,
    "CI-green/Copilot-review waits should route to the bounded foreground probe",
  );
  assert.match(
    agent,
    /blocking dispatch \(`async: false`\) or one `bg_wait` nonBlocking subscription/,
    "subagent children should route to a blocking dispatch or bg_wait subscription",
  );
  // AC2: merge + retrospective + issue creation stated as orchestrator-owned; child emits findings and stops at approval.
  assert.match(
    agent,
    /Merge, retrospective, and issue creation are orchestrator-owned/,
    "the Operating contract should state merge + retrospective + issue creation are orchestrator-owned",
  );
  assert.match(
    agent,
    /never merges, never runs a retrospective, and never files issues/,
    "the child must never merge, run a retro, or file issues",
  );
  assert.match(
    agent,
    /stops at the human-approval checkpoint/i,
    "the child stops at the human-approval checkpoint",
  );
  // AC3: fresh-context-per-sub-loop invariant.
  assert.match(
    agent,
    /Every sub-loop[\s\S]{0,120}runs in its own dedicated fresh-context agent/i,
    "the delegation section should state the fresh-context-per-sub-loop invariant",
  );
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
