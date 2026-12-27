// Prose drift guards for issue 2438: runner rules learned in the v1.0.4 drain
// and the 1.0.4-pre.3 consumer soak live in the canonical contracts, cite
// rules by ID, and match ADR 0089 and the request tool.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WORKER_CONTEXT_ROLES } from "@dev-loops/core/claude/hook-decisions";

import { collectContractMarkdownFiles, extractRuleDefinitions, findEmbeddedRuleBodies } from "../../scripts/docs/validate-rule-ownership.mjs";
import { assert, fromRepoRoot, readRepo, test } from "../imported-assets-helpers.mjs";
import { GATE_DOCS } from "../../scripts/loop/gate-runbook.mjs";
import { assertRuleOwned, assertRulePresent } from "./_rule-helpers.mjs";

const GATE_DOC = "skills/docs/gate-coordinator-contract.md";
const FANOUT_DOC = "skills/docs/gate-coordinator-fanout-contract.md";
const GATE_DOC_PATHS = GATE_DOCS.map((name) => `skills/docs/${name}`);
const COPILOT_SKILL = "skills/copilot-pr-followup/SKILL.md";

// From a rule marker to the next `### ` heading.
function sectionFrom(content, marker, endMarker = "\n### ") {
  const start = content.indexOf(marker);
  assert.ok(start !== -1, `expected ${marker}`);
  const end = content.indexOf(endMarker, start + marker.length);
  return content.slice(start, end === -1 ? content.length : end);
}

// One paragraph, bullet, or table row that contains `needle`.
function passageWith(content, needle) {
  const idx = content.indexOf(needle);
  assert.ok(idx !== -1, `expected passage containing ${needle}`);
  const before = content.lastIndexOf("\n\n", idx);
  const after = content.indexOf("\n\n", idx);
  return content.slice(before === -1 ? 0 : before, after === -1 ? content.length : after);
}

test("GATE-EXEC-BASE-REFRESH is registered and owned by the gate-review sub-loop contract", async () => {
  assertRulePresent("GATE-EXEC-BASE-REFRESH");
  assertRuleOwned("GATE-EXEC-BASE-REFRESH", GATE_DOC);
  const manifest = JSON.parse(await readRepo("skills/docs/required-rules.json"));
  assert.ok(manifest.requiredRules.some((rule) => rule.id === "GATE-EXEC-BASE-REFRESH"));
});

test("GATE-EXEC-BASE-REFRESH integrates the base through the sanctioned tool before the round", async () => {
  const section = sectionFrom(await readRepo(GATE_DOC), "<!-- rule: GATE-EXEC-BASE-REFRESH -->");
  assert.match(section, /resolve-pr-conflicts\.mjs/);
  assert.match(section, /`git merge --no-edit origin\/<base>`/);
  assert.match(section, /`GATE-EXEC-REGATE-MANDATORY`/);
});

test("COPILOT-FOLLOWUP-REQUEST-BRANCHING names unchanged-head branches without a bypass", async () => {
  const section = sectionFrom(await readRepo(COPILOT_SKILL), "<!-- rule: COPILOT-FOLLOWUP-REQUEST-BRANCHING -->", "\n\n");
  const branch = (status) => {
    const line = section.split("\n").find((l) => l.startsWith(`- \`${status}\`:`));
    assert.ok(line, `expected a ${status} branch`);
    return line;
  };
  branch("no_changes_since_last_review");
  const sameHead = branch("suppressed_same_head_clean");
  assert.doesNotMatch(sameHead, /--force-rerequest-review/);
});

// A chunk (paragraph, bullet or table row) that defines `clean` through the blocking severity set must also
// name the judge act list (ADR 0089). Chunks are found by their literals, not by named opening phrases.
const chunksOf = (content) => content.split(/\n(?=\s*- |\| )|\n\n/);
// A flag-requirement statement (`--findings-severity-counts`) mentions `clean` without defining it.
const definesCleanBySeverity = (chunk) => /`clean`|\bclean pass\b/.test(chunk) && /blockCleanOnFindingSeverities|blocking severity/.test(chunk) && !chunk.includes("--findings-severity-counts");
const severityOnlyCleanChunks = (content) => chunksOf(content).filter((chunk) => definesCleanBySeverity(chunk) && !/act list/.test(chunk));

test("no clean definition in the gate contract is severity-only (ADR 0089)", async () => {
  const content = (await Promise.all(GATE_DOC_PATHS.map((doc) => readRepo(doc)))).join("\n\n");
  assert.deepEqual(severityOnlyCleanChunks(content), []);
  // Presence floor: the verdict bullet, the clean-pass bullets/rule and the exit-table row all define clean by severity.
  assert.ok(chunksOf(content).filter(definesCleanBySeverity).length >= 3, "expected the clean definitions to be found");
  // Reworded positive: any phrasing that names the act list passes.
  assert.deepEqual(severityOnlyCleanChunks("- `clean`: nothing at a blocking severity remains and the judge act list is empty."), []);
  // Broken negative: a severity-only definition is reported.
  assert.equal(severityOnlyCleanChunks("- `clean`: no finding at a blocking severity remains.").length, 1);
});

test("GATE-EXEC-VALIDATION-RESOLUTION names the verdict writer as its enforcement point", async () => {
  const section = passageWith(await readRepo(GATE_DOC), "<!-- rule: GATE-EXEC-VALIDATION-RESOLUTION -->");
  for (const token of ["`run-gate-validation.mjs`", "`upsert-checkpoint-verdict.mjs`", "`fanout_fanin`", "`status: \"incomplete\"`", "`allPassed: false`", "`upsert-checkpoint-verdict.mjs --context-tmp-root <path>`"]) {
    assert.ok(section.includes(token), `expected ${token}`);
  }
});

test("GATE-EXEC-NO-CWD-DEPENDENCE cites WORKTREE-SCRIPT-LAUNCHER-CWD by ID", async () => {
  const section = passageWith(await readRepo(FANOUT_DOC), "<!-- rule: GATE-EXEC-NO-CWD-DEPENDENCE -->");
  assert.match(section, /`WORKTREE-SCRIPT-LAUNCHER-CWD`/);
});

// The rule-citation guidance is the paragraph of GATE-EXEC-GATE-COORDINATOR-ROUND that names the role bullet list, plus that list.
// The worker, fixer, reviewer and judge dispatch text lives once, in the coordinator template's Subagent delegation section.
function dispatchGuidance(content) {
  const paragraphs = sectionFrom(content, "<!-- rule: GATE-EXEC-GATE-COORDINATOR-ROUND -->").split("\n\n");
  const start = paragraphs.findIndex((p) => p.includes("cites each rule only to the roles that"));
  assert.notEqual(start, -1, "expected the rule-citation paragraph");
  const bullets = paragraphs.findIndex((p, i) => i > start && p.startsWith("- "));
  assert.notEqual(bullets, -1, "expected the role bullet list");
  return paragraphs.slice(start, bullets + 1).join("\n\n");
}

test("GATE-EXEC-GATE-COORDINATOR-ROUND cites rules by role and holds no worker dispatch text", async () => {
  const content = await readRepo(GATE_DOC);
  const guidance = dispatchGuidance(content);
  assert.doesNotMatch(sectionFrom(content, "<!-- rule: GATE-EXEC-GATE-COORDINATOR -->"), /emit-worker-work-order|verify-worker-handback|emit-fixer-work-order/);
  const bulletWith = (id) => {
    const found = guidance.split("\n- ").filter((b) => b.includes(`\`${id}\``));
    assert.equal(found.length, 1, `expected exactly one role bullet citing ${id}`);
    return found[0];
  };
  assert.doesNotMatch(bulletWith("GATE-EXEC-HARNESS-JOIN"), /WORKTREE-/);
  const editing = bulletWith("WORKTREE-NONINTERACTIVE-FILE-OPS");
  assert.match(editing, /`OPS-NO-INLINE-INTERPRETER`/);
  assert.doesNotMatch(guidance.replace(/\s+/g, " "), /editing workers \(developer, fixer, docs\)/);
  assert.doesNotMatch(editing, /HARNESS-JOIN/);
  assert.doesNotMatch(bulletWith("WORKTREE-SCRIPT-LAUNCHER-CWD"), /HARNESS-JOIN/);
});

test("GATE-EXEC-GATE-COORDINATOR dispatch guidance embeds no rule body defined in another doc", async () => {
  const guidance = dispatchGuidance(await readRepo(GATE_DOC));
  const gateDocAbs = fileURLToPath(fromRepoRoot(GATE_DOC));
  const sources = (await collectContractMarkdownFiles())
    .filter((file) => path.resolve(file) !== gateDocAbs)
    .map((file) => ({ file, content: fs.readFileSync(file, "utf8") }));
  assert.ok(sources.length > 0);
  assert.deepEqual(findEmbeddedRuleBodies(guidance, sources).map((def) => def.id), []);
  // Negative fixture: pasting one cited rule's body into the guidance is detected.
  const [inlineRule] = extractRuleDefinitions(
    sources.find(({ content }) => content.includes("<!-- rule: OPS-NO-INLINE-INTERPRETER -->")).content,
    "copilot-loop-operations.md",
  ).filter((def) => def.id === "OPS-NO-INLINE-INTERPRETER");
  const pasted = findEmbeddedRuleBodies(`${guidance}\n${inlineRule.body}`, sources).map((def) => def.id);
  assert.ok(pasted.includes("OPS-NO-INLINE-INTERPRETER"));
});

const DEV_LOOP_SKILL = "skills/dev-loop/SKILL.md";
const WORKTREE_DOC = "skills/docs/worktree-guidance.md";

const collapse = (text) => text.replace(/\s+/g, " ");

test("the slice-3 runner rules are registered and have one canonical home", async () => {
  const owners = {
    "DEV-LOOP-PROBE-TIMEOUT-CEILING": DEV_LOOP_SKILL,
    "DEV-LOOP-RUNNER-STOP-CONDITIONS": DEV_LOOP_SKILL,
    "WORKTREE-NONINTERACTIVE-FILE-OPS": WORKTREE_DOC,
    "WORKTREE-SCRIPT-LAUNCHER-CWD": WORKTREE_DOC,
    "LIFECYCLE-NO-PRIVATE-REPO-NAMES": "skills/docs/pr-lifecycle-contract.md",
    "MERGE-POSTMERGE-FULL-SHA-REPORT": "skills/docs/merge-preconditions.md",
  };
  const manifest = JSON.parse(await readRepo("skills/docs/required-rules.json"));
  for (const [id, owner] of Object.entries(owners)) {
    assertRulePresent(id);
    assertRuleOwned(id, owner);
    assert.ok(manifest.requiredRules.some((rule) => rule.id === id), `expected ${id} in required-rules.json`);
  }
});

test("DEV-LOOP-PROBE-TIMEOUT-CEILING pins the explicit timeout and the 170 s cap in the bounded watch rule", async () => {
  const skill = await readRepo(DEV_LOOP_SKILL);
  const watch = skill.indexOf("**Bounded Copilot/CI watch");
  const marker = skill.indexOf("<!-- rule: DEV-LOOP-PROBE-TIMEOUT-CEILING -->");
  assert.ok(watch !== -1 && marker > watch && skill.indexOf("\n**", watch + 1) > marker, "expected the rule inside the bounded watch rule");
  const rule = collapse(passageWith(skill, "<!-- rule: DEV-LOOP-PROBE-TIMEOUT-CEILING -->"));
  assert.match(rule, /MUST pass an explicit `--timeout`/);
  for (const token of ["probe-copilot-review.mjs", "wait-pr-checks.mjs", "probe-ci-status.mjs", "GATE-EXEC-BOUNDED-WAIT-CAP", "170 seconds"]) {
    assert.ok(rule.includes(token), `expected ${token}`);
  }
  // The owner rule's watch-ci example carries an explicit timeout below the limit.
  const followup = await readRepo("skills/copilot-pr-followup/SKILL.md");
  const waitTools = collapse(passageWith(followup, "<!-- rule: COPILOT-FOLLOWUP-WAIT-TOOLS -->"));
  assert.match(waitTools, /`node <dev-loops-package-root>\/cli\/index\.mjs loop watch-ci --repo <owner\/name> --pr <number> --timeout 540`/);
  assert.match(rule, /`reissue`/);
  // Every explicit `--timeout <seconds>` in the watch rule stays below the 600 s limit.
  const watchLine = skill.slice(watch, skill.indexOf("\n", watch));
  const seconds = [...watchLine.matchAll(/--timeout (\d+)/g)].map((m) => Number(m[1]));
  assert.ok(seconds.length > 0, "expected an explicit --timeout in the bounded watch rule");
  for (const value of seconds) assert.ok(value < 600, `--timeout ${value} must stay below the 600 s tool-call limit`);
});

test("DEV-LOOP-RUNNER-STOP-CONDITIONS names all three conditions and the quote-and-do-not-retry rule", async () => {
  const rule = sectionFrom(await readRepo(DEV_LOOP_SKILL), "<!-- rule: DEV-LOOP-RUNNER-STOP-CONDITIONS -->", "\n## ");
  assert.match(rule, /never self-waives/);
  assert.match(rule, /- a size-budget `block` outcome;/);
  assert.doesNotMatch(rule, /- a size-budget `escalate`/);
  assert.match(rule, /`check-adr-tripwire\.mjs`/);
  assert.match(rule, /permission or classifier denial/);
});

test("WORKTREE-NONINTERACTIVE-FILE-OPS names the three non-interactive commands", async () => {
  const rule = sectionFrom(await readRepo(WORKTREE_DOC), "<!-- rule: WORKTREE-NONINTERACTIVE-FILE-OPS -->", "<!-- rule:");
  for (const cmd of ["command cp -f", "command mv -f", "command rm -f"]) assert.ok(rule.includes(`\`${cmd}\``), `expected ${cmd}`);
});

function frontmatterTools(content) {
  const fm = content.match(/^---\n([\s\S]*?)\n---/);
  const line = fm?.[1].split("\n").find((l) => l.startsWith("tools:"));
  return line ? line.slice("tools:".length).split(",").map((t) => t.trim()) : [];
}

test("every agent definition that grants Bash points to WORKTREE-NONINTERACTIVE-FILE-OPS", async () => {
  const dir = fromRepoRoot("agents");
  const bashAgents = fs.readdirSync(dir).filter((name) => name.endsWith(".agent.md"))
    .filter((name) => frontmatterTools(fs.readFileSync(path.join(fileURLToPath(dir), name), "utf8")).includes("bash"));
  // Sanity floor: the tools parse still finds the core editing agents, so an empty set cannot pass vacuously.
  for (const n of ["developer", "fixer", "docs"]) assert.ok(bashAgents.includes(`${n}.agent.md`), `expected ${n}.agent.md to grant bash`);
  for (const name of bashAgents) {
    let content = await readRepo(`agents/${name}`);
    // A pull-line agent holds no procedure: its role template carries the pointer (ADR 2482).
    const worker = name.replace(".agent.md", "");
    const role = WORKER_CONTEXT_ROLES.includes(worker) ? worker : content.match(/pull-work-order\.mjs --role ([\w-]+) <executionIdentity>/)?.[1];
    if (role) content = await readRepo(`agents/templates/${role}.md`);
    const namesCommands = ["command cp -f", "command mv -f", "command rm -f"].every((cmd) => content.includes(cmd));
    assert.ok(namesCommands || content.includes("`WORKTREE-NONINTERACTIVE-FILE-OPS`"), `expected ${name} to carry the file-ops pointer`);
  }
});

test("WORKTREE-COMMIT-MSG-GUARD lists every merge subject the guard exempts", async () => {
  const guard = await readRepo("packages/core/src/loop/commit-msg-guard.mjs");
  const alternation = guard.match(/\/\^Merge \(([^)]+)\) \/u/);
  assert.ok(alternation, "expected the Merge exemption pattern in the guard");
  const subjects = alternation[1].split("|");
  assert.ok(subjects.includes("remote-tracking branch"));
  const rule = collapse(sectionFrom(await readRepo(WORKTREE_DOC), "<!-- rule: WORKTREE-COMMIT-MSG-GUARD -->"));
  for (const subject of subjects) assert.ok(rule.includes(`\`Merge ${subject} `), `expected Merge ${subject} in the exempt list`);
  assert.match(guard, /\/\^Revert "\/u/);
  assert.ok(rule.includes('`Revert "..."`'));
  assert.match(guard, /\/\^\(fixup\|squash\)! \/u/);
  assert.ok(rule.includes("`fixup! ...`") && rule.includes("`squash! ...`"));
  assert.match(rule, /an agent-authored commit never carries the waiver line/);
});

test("WORKTREE-SCRIPT-LAUNCHER-CWD pins the --repo-root launcher form", async () => {
  const rule = sectionFrom(await readRepo(WORKTREE_DOC), "<!-- rule: WORKTREE-SCRIPT-LAUNCHER-CWD -->", "\n## ");
  assert.ok(rule.includes("`dev-loops-run --repo-root <checkout> scripts/<path>`"));
  assert.ok(!rule.includes("`cd <checkout> && dev-loops-run"));
  assert.match(rule, /`GATE-EXEC-NO-CWD-DEPENDENCE`/);
});

test("LIFECYCLE-NO-PRIVATE-REPO-NAMES covers every public artifact and the generic wording", async () => {
  const rule = passageWith(await readRepo("skills/docs/pr-lifecycle-contract.md"), "<!-- rule: LIFECYCLE-NO-PRIVATE-REPO-NAMES -->");
  assert.match(rule, /MUST NOT name a private consumer repo/);
});

test("MERGE-POSTMERGE-FULL-SHA-REPORT is a post-merge duty naming the full 40-hex SHA", async () => {
  const doc = await readRepo("skills/docs/merge-preconditions.md");
  const postMerge = sectionFrom(doc, "## Post-merge", "\n## ");
  assert.ok(postMerge.includes("<!-- rule: MERGE-POSTMERGE-FULL-SHA-REPORT -->"));
  assert.match(postMerge, /the merge report MUST name the full 40-hex merge commit SHA/);
});

test("README Claude Code plugin section names the permission rule for both verdict-post forms", async () => {
  const section = sectionFrom(await readRepo("README.md"), "### Claude Code plugin", "\n### ");
  assert.ok(section.includes("`Bash(dev-loops gate upsert-verdict:*)`"));
  assert.ok(section.includes("`Bash(node scripts/github/upsert-checkpoint-verdict.mjs:*)`"));
  assert.ok(section.includes("`Bash(node scripts/github/ready-for-review.mjs:*)`"));
  assert.ok(section.includes("`Bash(dev-loops-run:*)`"));
  assert.ok(section.includes("`Bash(dev-loops-run scripts/github/merge-pr.mjs:*)`"));
});

// The role procedure lives in the role templates (ADR 2482); no mirror ships them.
const DEV_LOOP_AGENT_SURFACES = ["agents/templates/coordinator.md"];

test("reviewer and judge role templates deliver WORKTREE-SCRIPT-LAUNCHER-CWD", async () => {
  for (const agent of ["agents/templates/review.md", "agents/templates/judge.md"]) {
    assert.match(await readRepo(agent), /`WORKTREE-SCRIPT-LAUNCHER-CWD`/, agent);
  }
});

test("the fixer role template cites the editing and launcher rules", async () => {
  for (const agent of ["agents/templates/fixer.md"]) {
    const content = await readRepo(agent);
    for (const rule of ["WORKTREE-NONINTERACTIVE-FILE-OPS", "OPS-NO-INLINE-INTERPRETER", "WORKTREE-SCRIPT-LAUNCHER-CWD"]) assert.match(content, new RegExp(`\`${rule}\``), `${agent} ${rule}`);
  }
});

function subagentDelegation(content) {
  return sectionFrom(content, "## Subagent delegation", "\n## ");
}

for (const surface of DEV_LOOP_AGENT_SURFACES) {
  test(`${surface} Subagent delegation emits worker scope and verifies its receipt pair`, async () => {
    const section = subagentDelegation(await readRepo(surface));
    assert.match(section, /`dispatchPrompt`/);
    assert.match(section, /scripts\/loop\/emit-worker-work-order\.mjs --role <developer\|docs\|quality>/);
    assert.match(section, /scripts\/loop\/emit-fixer-work-order\.mjs/);
    assert.match(section, /`dispatchPayload`/);
    assert.match(section, /scripts\/loop\/verify-worker-handback\.mjs --role <role> <executionIdentity>/);
    const bullet = (label) => section.split("\n").find((line) => line.startsWith(`- ${label}`)) ?? assert.fail(`expected a ${label} bullet`);
    const lines = section.split("\n");
    const edges = lines.slice(lines.indexOf(bullet("Awaiting any wait the run depends on")) + 1).filter((line) => line.startsWith("  - ")).slice(0, 4);
    // Each join edge is one line that names its own rule ID, and the dev-loop coordinator never names the gate coordinator's wave-join rule.
    for (const [index, id] of ["GATE-EXEC-HARNESS-JOIN", "GATE-EXEC-HARNESS-JOIN", "GATE-EXEC-HARNESS-JOIN", "COORDINATOR-SINGLE-CHILD-JOIN"].entries()) {
      assert.ok(edges[index]?.includes(`\`${id}\``), `join edge ${index + 1} names ${id}`);
    }
    assert.doesNotMatch(section, /GATE-EXEC-WAVE-JOIN/);
  });

  test(`${surface} Subagent delegation embeds no rule body defined in another doc`, async () => {
    const section = subagentDelegation(await readRepo(surface));
    const sources = (await collectContractMarkdownFiles()).map((file) => ({ file, content: fs.readFileSync(file, "utf8") }));
    assert.deepEqual(findEmbeddedRuleBodies(section, sources).map((def) => def.id), []);
    // Negative fixture: one pasted rule body is detected.
    const [fileOps] = extractRuleDefinitions(await readRepo(WORKTREE_DOC), WORKTREE_DOC)
      .filter((def) => def.id === "WORKTREE-NONINTERACTIVE-FILE-OPS");
    const pasted = findEmbeddedRuleBodies(`${section}\n- ${fileOps.body}`, sources).map((def) => def.id);
    assert.ok(pasted.includes("WORKTREE-NONINTERACTIVE-FILE-OPS"));
  });
}

const FOLLOW_UP_PASSAGES = [
  ["skills/docs/issue-intake-procedure.md", (doc) => doc.split("\n").find((line) => line.startsWith("- follow-up-capture rule:"))],
  ["skills/docs/sub-issue-tree-contract.md", (doc) => doc.split("\n").find((line) => line.startsWith("| A follow-up is discovered while working a PR/loop |"))],
  ["skills/docs/sub-issue-tree-contract.md", (doc) => passageWith(doc, "**Conservatism clause:**")],
];

test("the follow-up capture passages defer standalone filing to MAIN-AGENT-FILING-BLOCKER-ONLY", async () => {
  for (const [file, pick] of FOLLOW_UP_PASSAGES) {
    const passage = pick(await readRepo(file));
    assert.ok(passage, `expected the follow-up passage in ${file}`);
    assert.ok(passage.includes("`MAIN-AGENT-FILING-BLOCKER-ONLY`"), `missing MAIN-AGENT-FILING-BLOCKER-ONLY citation in ${file}`);
  }
});

test("spec-authority-contract names the missing-spec refusal symbols", async () => {
  const fallback = passageWith(await readRepo("skills/docs/spec-authority-contract.md"), "Fail-closed default:");
  assert.match(fallback, /`requireSpecFromBody`/);
  assert.match(fallback, /`EXPECTED_SPEC_SHAPE`/);
});
