import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "bun:test";

import {
  TOOL_NAME_MAP,
  mapTool,
  mapTools,
  splitFrontmatter,
  stripPiOnlyBlocks,
  rewriteCliInvocation,
  transformAgent,
  transformSkill,
  transformCommand,
  isSkillExcludedFromClaude,
} from "../src/claude/asset-generation.mjs";

test("rewriteCliInvocation renders the package-local CLI as the launcher form", () => {
  const body = "Run `node <dev-loops-package-root>/cli/index.mjs loop info` and `node <dev-loops-package-root>/cli/index.mjs loop startup`.";
  const out = rewriteCliInvocation(body);
  assert.equal(out.includes("node <dev-loops-package-root>/cli/index.mjs"), false);
  assert.equal((out.match(/dev-loops-run cli\/index\.mjs loop /g) ?? []).length, 2, "every token is rewritten");
  assert.equal(out.includes("npx"), false);
});

test("rewriteCliInvocation maps an agent source link to the generated agent file and leaves code spans alone", () => {
  const out = rewriteCliInvocation("See [agent](../../agents/dev-loop.agent.md#subagent-delegation), [refiner](../../agents/refiner.agent.md) and `agents/review.agent.md`.");
  assert.equal(out, "See [agent](../../agents/dev-loop.md#subagent-delegation), [refiner](../../agents/refiner.md) and `agents/review.agent.md`.");
});

test("rewriteCliInvocation renders node <resolved-skill-scripts>/ as the dev-loops-run scripts/ launcher form", () => {
  const out = rewriteCliInvocation("Run `node <resolved-skill-scripts>/github/manage-sub-issues.mjs add --repo r` then `node <resolved-skill-scripts>/loop/x.mjs`.");
  assert.equal(out.includes("<resolved-skill-scripts>"), false);
  assert.ok(out.includes("dev-loops-run scripts/github/manage-sub-issues.mjs add --repo r"));
  assert.ok(out.includes("dev-loops-run scripts/loop/x.mjs"));
});

test("rewriteCliInvocation renders node <dev-loops-package-root>/scripts/ as the dev-loops-run scripts/ launcher form", () => {
  const out = rewriteCliInvocation("Run `node <dev-loops-package-root>/scripts/loop/emit-coordinator-work-order.mjs --entry fresh`.");
  assert.equal(out, "Run `dev-loops-run scripts/loop/emit-coordinator-work-order.mjs --entry fresh`.");
});

test("rewriteCliInvocation renders node <dev-loops-package-root>/skills/ as the launcher form with the path unchanged", () => {
  const out = rewriteCliInvocation("Run `node <dev-loops-package-root>/skills/dev-loop/scripts/init-phase.mjs --phase <phase>`.");
  assert.equal(out, "Run `dev-loops-run skills/dev-loop/scripts/init-phase.mjs --phase <phase>`.");
});

test("rewriteCliInvocation keeps a top-level skill-local <resolved-skill-scripts>/ script unrewritten", () => {
  const body = "Run `node <resolved-skill-scripts>/post-gate-verdict-fallback.mjs --pr 1`.";
  assert.equal(rewriteCliInvocation(body), body);
});

test("transformAgent and transformSkill rewrite the package-local CLI form to the launcher form", () => {
  const agentRaw = `---\nname: a\ndescription: d\ntools: [read]\n---\nRun \`node <dev-loops-package-root>/cli/index.mjs loop startup\`.\n`;
  const agent = transformAgent({ source: "agents/a.agent.md", raw: agentRaw });
  assert.ok(agent.includes("dev-loops-run cli/index.mjs loop startup"));
  assert.equal(agent.includes("<dev-loops-package-root>"), false);

  const skillRaw = `---\nname: s\ndescription: d\nallowed-tools: read\n---\nRun \`node <dev-loops-package-root>/cli/index.mjs loop info\`.\n`;
  const skill = transformSkill({ source: "skills/s/SKILL.md", raw: skillRaw });
  assert.ok(skill.includes("dev-loops-run cli/index.mjs loop info"));
  assert.equal(skill.includes("<dev-loops-package-root>"), false);
});

test("stripPiOnlyBlocks removes <!-- pi-only --> blocks and collapses blank runs; keeps other prose", () => {
  const body = "Keep A.\n\n<!-- pi-only -->\nPi-only line about contact_supervisor.\n<!-- /pi-only -->\n\nKeep B.\n";
  const out = stripPiOnlyBlocks(body);
  assert.equal(out, "Keep A.\n\nKeep B.\n");
});

test("stripPiOnlyBlocks is a byte-exact no-op without markers, even with pre-existing blank runs", () => {
  // Must NOT collapse intentional double-blank runs in marker-free bodies (drift guard).
  const body = "Para one.\n\n\nPara two (after a double blank).\n\nPara three.\n";
  assert.equal(stripPiOnlyBlocks(body), body);
});

test("stripPiOnlyBlocks removes multiple blocks non-greedily (no over-strip between them)", () => {
  const body = "A\n\n<!-- pi-only -->\nfirst\n<!-- /pi-only -->\n\nKEEP MIDDLE\n\n<!-- pi-only -->\nsecond\n<!-- /pi-only -->\n\nB\n";
  const out = stripPiOnlyBlocks(body);
  assert.equal(out, "A\n\nKEEP MIDDLE\n\nB\n");
});

test("transformAgent strips pi-only blocks from the body", () => {
  const raw = `---\nname: x\ndescription: d\ntools: [read]\n---\nIntro.\n<!-- pi-only -->\nmaxSubagentDepth: 3 lives here.\n<!-- /pi-only -->\nOutro.\n`;
  const out = transformAgent({ source: "agents/x.agent.md", raw });
  assert.equal(out.includes("maxSubagentDepth"), false);
  assert.match(out, /Intro\./);
  assert.match(out, /Outro\./);
});

test("transformSkill strips pi-only blocks from the body too", () => {
  // Fixtures vary wording and wrapping; only markers determine harness scope.
  for (const [shared, piOnly] of [
    ["Keep this.", "contact_supervisor guidance here."],
    ["Retain this shared\nguidance.", "Pi guidance uses\ncontact_supervisor."],
  ]) {
    const raw = `---\nname: s\ndescription: d\nallowed-tools: read bash\n---\n${shared}\n<!-- pi-only -->\n${piOnly}\n<!-- /pi-only -->\nAnd keep this.\n`;
    const out = transformSkill({ source: "skills/s/SKILL.md", raw });
    const { frontmatter, body } = splitFrontmatter(out);
    assert.deepEqual(frontmatter, { name: "s", description: "d", "allowed-tools": "Read Bash" });
    assert.equal(body, `<!-- GENERATED from skills/s/SKILL.md by scripts/claude/generate-claude-assets.mjs — do not edit; edit the source and regenerate. -->\n\n${shared}\nAnd keep this.\n`);
  }
});

test("mapTool expands search to Grep+Glob and maps subagent/review_loop to Agent", () => {
  assert.deepEqual(mapTool("read"), ["Read"]);
  assert.deepEqual(mapTool("search"), ["Grep", "Glob"]);
  assert.deepEqual(mapTool("subagent"), ["Agent"]);
  assert.deepEqual(mapTool("review_loop"), ["Agent"]);
  assert.deepEqual(mapTool("todo"), ["TodoWrite"]);
  assert.deepEqual(mapTool("unknown-tool"), []);
});

test("mapTools dedupes and preserves first-seen order", () => {
  // execute+bash both → Bash; subagent+review_loop both → Agent.
  assert.deepEqual(
    mapTools(["read", "search", "execute", "bash", "edit", "write"]),
    ["Read", "Grep", "Glob", "Bash", "Edit", "Write"],
  );
  assert.deepEqual(
    mapTools(["read", "bash", "edit", "write", "subagent", "review_loop"]),
    ["Read", "Bash", "Edit", "Write", "Agent"],
  );
  assert.deepEqual(mapTools(["agent", "subagent"]), ["Agent"]);
});

test("TOOL_NAME_MAP is frozen and complete for the Pi tool vocabulary", () => {
  assert.throws(() => { TOOL_NAME_MAP.read = ["x"]; }, TypeError);
  for (const pi of ["read", "search", "execute", "bash", "edit", "write", "agent", "subagent", "todo", "review_loop"]) {
    assert.ok(Array.isArray(TOOL_NAME_MAP[pi]), `expected mapping for ${pi}`);
  }
});

test("splitFrontmatter throws on a file without frontmatter", () => {
  assert.throws(() => splitFrontmatter("no frontmatter here"), /missing a leading YAML frontmatter/);
});

const AGENT_SRC = `---
name: "developer"
description: "Implements code."
tools: [read, search, execute, bash, edit, write]
argument-hint: "task"
systemPromptMode: append
inheritProjectContext: true
user-invocable: false
maxSubagentDepth: 3
---
You are a focused implementation agent.
- bullet one
`;

test("transformAgent maps tools (comma), drops Pi-only fields, keeps the body and writes no generated-file banner", () => {
  const out = transformAgent({ source: "agents/developer.agent.md", raw: AGENT_SRC });
  // `developer` is a low-tier role, so `model: "opus"` is stamped after tools (#1134).
  assert.match(out, /^---\nname: "developer"\ndescription: "Implements code\."\ntools: Read, Grep, Glob, Bash, Edit, Write\nmodel: "opus"\n---\n/);
  // Pi-only fields must be gone.
  for (const dropped of ["argument-hint", "systemPromptMode", "inheritProjectContext", "user-invocable", "maxSubagentDepth"]) {
    assert.equal(out.includes(`${dropped}:`), false, `${dropped} should be dropped`);
  }
  assert.doesNotMatch(out, /GENERATED from/);
  assert.match(out, /You are a focused implementation agent\.\n- bullet one/);
});

const SKILL_SRC = `---
name: local-implementation
description: "Internal routed strategy."
compatibility: Pi skill for git-based repositories.
allowed-tools: read bash edit write subagent review_loop
user-invocable: false
---
# Local Implementation
body text
`;

test("transformSkill maps allowed-tools (space), preserves user-invocable, drops compatibility", () => {
  const out = transformSkill({ source: "skills/local-implementation/SKILL.md", raw: SKILL_SRC });
  assert.match(out, /^---\nname: "local-implementation"\ndescription: "Internal routed strategy\."\nallowed-tools: Read Bash Edit Write Agent\nuser-invocable: false\n---\n/);
  assert.equal(out.includes("compatibility:"), false, "Pi-specific compatibility should be dropped");
  assert.match(out, /<!-- GENERATED from skills\/local-implementation\/SKILL\.md by/);
  assert.match(out, /# Local Implementation\nbody text/);
});

test("isSkillExcludedFromClaude detects exclusion flags", () => {
  assert.equal(isSkillExcludedFromClaude({ "claude-sync": false }), true);
  assert.equal(isSkillExcludedFromClaude({ "claude-sync": "false" }), true);
  assert.equal(isSkillExcludedFromClaude({ "claude-sync": "False" }), true);
  assert.equal(isSkillExcludedFromClaude({ "claude-sync": " false " }), true);
  assert.equal(isSkillExcludedFromClaude({ "pi-only": true }), true);
  assert.equal(isSkillExcludedFromClaude({ "pi-only": "true" }), true);
  assert.equal(isSkillExcludedFromClaude({ "pi-only": "TRUE" }), true);
  assert.equal(isSkillExcludedFromClaude({ "pi-only": " true " }), true);
  assert.equal(isSkillExcludedFromClaude({ harness: "pi" }), true);
  assert.equal(isSkillExcludedFromClaude({ harness: ["pi"] }), true);

  assert.equal(isSkillExcludedFromClaude({ "claude-sync": true }), false);
  assert.equal(isSkillExcludedFromClaude({ "pi-only": false }), false);
  assert.equal(isSkillExcludedFromClaude({ harness: "claude" }), false);
  assert.equal(isSkillExcludedFromClaude({ harness: ["pi", "claude"] }), false);
  assert.equal(isSkillExcludedFromClaude({}), false);
  assert.equal(isSkillExcludedFromClaude(null), false);
  assert.equal(isSkillExcludedFromClaude(undefined), false);
});

test("transformCommand keeps description+argument-hint, rewrites CLI, adds banner (#972)", () => {
  const raw = `---\ndescription: "Show state."\nargument-hint: "<issue|pr>"\n---\nRun \`node <dev-loops-package-root>/cli/index.mjs loop info --issue $ARGUMENTS\`.\n`;
  const out = transformCommand({ source: "commands/info.command.md", raw });
  assert.match(out, /^---\ndescription: "Show state\."\nargument-hint: "<issue\|pr>"\n---\n/);
  assert.match(out, /<!-- GENERATED from commands\/info\.command\.md by/);
  assert.ok(out.includes("dev-loops-run cli/index.mjs loop info --issue $ARGUMENTS"));
  assert.equal(out.includes("<dev-loops-package-root>"), false);
});

test("transformCommand shifts repo-root ../docs links (not bundled ../skills links) for the deeper .claude/commands/ location", () => {
  const raw = `---\ndescription: "Review UI."\n---\nSee the [Recipe Contract](../docs/ui-review-recipe-contract.md) and [Intake](../skills/docs/issue-intake-procedure.md).\n`;
  const out = transformCommand({ source: "commands/loop-review-ui.command.md", raw });
  // Repo-root docs/ is not mirrored into .claude/, so it shifts one level.
  assert.ok(out.includes("(../../docs/ui-review-recipe-contract.md)"));
  assert.equal(out.includes("(../docs/ui-review-recipe-contract.md)"), false);
  // ../skills/docs is bundled to .claude/skills/docs — the relative path is preserved verbatim.
  assert.ok(out.includes("(../skills/docs/issue-intake-procedure.md)"));
});

test("transformAgent shifts repo-root ../docs links (not bundled ../skills links) for the deeper .claude/agents/ location", () => {
  const raw = `---\nname: review\ndescription: "Gate reviewer."\ntools: [read]\n---\nSee the [Steering Contract](../docs/steering-contract.md) and [Intake](../skills/docs/issue-intake-procedure.md).\n`;
  const out = transformAgent({ source: "agents/review.agent.md", raw });
  // Repo-root docs/ is not mirrored into .claude/, so it shifts one level.
  assert.ok(out.includes("(../../docs/steering-contract.md)"));
  assert.equal(out.includes("(../docs/steering-contract.md)"), false);
  // ../skills/docs is bundled to .claude/skills/docs — the relative path is preserved verbatim.
  assert.ok(out.includes("(../skills/docs/issue-intake-procedure.md)"));
});

test("transformSkill preserves user-invocable: true for the public entry skill", () => {
  const out = transformSkill({
    source: "skills/dev-loop/SKILL.md",
    raw: SKILL_SRC.replace("user-invocable: false", "user-invocable: true"),
  });
  assert.match(out, /\nuser-invocable: true\n/);
});

// Model-tier frontmatter policy (#1134): transformAgent stamps `model:` from
// resolveRoleModel(..., { harness: "claude" }); inherit omits the field.
const agentSrcFor = (name) =>
  `---\nname: "${name}"\ndescription: "d"\ntools: [read]\n---\nBody.\n`;

test("transformAgent stamps the default model on every non-inherit role", () => {
  for (const role of ["developer", "docs", "fixer", "quality", "refiner", "review"]) {
    const out = transformAgent({ source: `agents/${role}.agent.md`, raw: agentSrcFor(role) });
    assert.match(out, /\nmodel: "opus"\n/, `${role} should carry model: "opus"`);
  }
});

test("transformAgent omits model: for the inherit role (dev-loop)", () => {
  const out = transformAgent({ source: "agents/dev-loop.agent.md", raw: agentSrcFor("dev-loop") });
  assert.equal(out.includes("model:"), false, "dev-loop must not carry a model field");
});

test("transformAgent honors a config override for the generated model frontmatter", () => {
  const config = { models: { roles: { developer: "gpt-5" }, roleTiers: { review: "inherit" } } };
  const dev = transformAgent({ source: "agents/developer.agent.md", raw: agentSrcFor("developer"), config });
  assert.match(dev, /\nmodel: "gpt-5"\n/);
  const review = transformAgent({ source: "agents/review.agent.md", raw: agentSrcFor("review"), config });
  assert.equal(review.includes("model:"), false, "review demoted to inherit omits the field");
});

test("transformAgent passes the nested experimental map through to Claude frontmatter", () => {
  const raw = `---\nname: "dev-loop"\ntools: read\nexperimental:\n  cacheTtl: 1h\n---\n\nbody\n`;
  const out = transformAgent({ source: "agents/dev-loop.agent.md", raw });
  assert.match(out, /\nexperimental:\n  "cacheTtl": "1h"\n---\n/);
  assert.deepEqual(splitFrontmatter(out).frontmatter.experimental, { cacheTtl: "1h" });
  const plain = transformAgent({ source: "agents/developer.agent.md", raw: agentSrcFor("developer") });
  assert.equal(plain.includes("experimental:"), false, "agents without the map emit no experimental key");
  const nestedRaw = `---\nname: "dev-loop"\ntools: read\nexperimental:\n  cacheTtl: 1h\n  nested:\n    a: 1\n---\n\nbody\n`;
  const nested = transformAgent({ source: "agents/dev-loop.agent.md", raw: nestedRaw });
  assert.deepEqual(splitFrontmatter(nested).frontmatter.experimental, { cacheTtl: "1h" }, "nested values are dropped");
  const listRaw = `---\nname: "dev-loop"\ntools: read\nexperimental: [1]\n---\n\nbody\n`;
  const list = transformAgent({ source: "agents/dev-loop.agent.md", raw: listRaw });
  assert.equal(list.includes("experimental:"), false, "a non-map experimental value emits no experimental key");
});

test("transformAgent pins the judge to opus via claudeModel", () => {
  const raw = readFileSync(new URL("../../../agents/judge.agent.md", import.meta.url), "utf8");
  assert.match(transformAgent({ source: "agents/judge.agent.md", raw }), /\nmodel: "opus"\n/);
  const unpinned = transformAgent({ source: "agents/judge.agent.md", raw: raw.replace("claudeModel: opus\n", "") });
  assert.equal(unpinned.split("\n---\n")[0].includes("\nmodel:"), false, "the pin is what sets the model");
});

test("committed .claude/agents/judge.md carries model opus", () => {
  const generated = readFileSync(new URL("../../../.claude/agents/judge.md", import.meta.url), "utf8");
  assert.match(generated.split("\n---\n")[0], /\nmodel: "opus"/);
});

// #3133: the Claude dispatch-model instruction must survive pi-only stripping in the Claude mirrors.
test("Claude mirrors keep the resolved-model dispatch instruction outside pi-only blocks", () => {
  const read = (rel) => readFileSync(new URL(`../../../${rel}`, import.meta.url), "utf8");
  // The owner paragraph carries the full rule text.
  const owner = stripPiOnlyBlocks(read("skills/docs/main-agent-contract.md"));
  assert.match(owner, /MAIN-CLAUDE-DISPATCH-MODEL/);
  assert.match(owner, /gate resolve-role --role <name> --harness claude/);
  assert.match(owner, /Agent `model` parameter/);
  // Other surfaces reference the owner rule ID and keep the resolve-role command.
  for (const rel of ["skills/local-implementation/SKILL.md", "agents/templates/coordinator.md", "agents/templates/gate-coordinator.md"]) {
    const mirrored = stripPiOnlyBlocks(read(rel));
    assert.match(mirrored, /MAIN-CLAUDE-DISPATCH-MODEL/, rel);
    // The gate-coordinator step 9 resolves with its own harness variable.
    assert.match(mirrored, rel.endsWith("gate-coordinator.md") ? /gate resolve-role --role [^\n]*--harness "\$HARNESS"/ : /gate resolve-role --role [^\n]*--harness claude/, rel);
  }
});
