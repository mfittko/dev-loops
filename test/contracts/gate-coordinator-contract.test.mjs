// Doc-drift guard: every draft_gate / pre_approval_gate review round runs in a dedicated, fresh-context
// gate coordinator agent (GATE-EXEC-GATE-COORDINATOR).
import { FANOUT_UNAVAILABLE_MESSAGE } from "@dev-loops/core/loop/gate-fanin";

import { renderPiAgent } from "../../extension/sync-packaged-agents.ts";
import { assert, readRepo, test } from "../imported-assets-helpers.mjs";
import { assertRuleOwned, assertRulePresent } from "./_rule-helpers.mjs";

const CONTRACT_DOC = "skills/docs/gate-coordinator-contract.md";
const FANOUT_DOC = "skills/docs/gate-coordinator-fanout-contract.md";
const MARKER = "<!-- rule: GATE-EXEC-GATE-COORDINATOR -->";
const GATE_COORDINATOR_AGENT = "agents/gate-coordinator.agent.md";
const GATE_COORDINATOR_TEMPLATE = "agents/templates/gate-coordinator.md";

// The text from the rule marker to the next "### " heading, so assertions stay
// scoped to this rule's own section rather than anywhere in the whole doc.
function ruleSection(content) {
  const idx = content.indexOf(MARKER);
  assert.ok(idx !== -1, "expected the GATE-EXEC-GATE-COORDINATOR marker in the contract doc");
  const nextHeadingIdx = content.indexOf("\n### ", idx);
  const end = nextHeadingIdx === -1 ? content.length : nextHeadingIdx;
  return content.slice(idx, end);
}

const collapse = (text) => text.replace(/\s+/g, " ");

test("GATE-EXEC-GATE-COORDINATOR is defined once and registered", async () => {
  assertRulePresent("GATE-EXEC-GATE-COORDINATOR");
  assertRuleOwned("GATE-EXEC-GATE-COORDINATOR", CONTRACT_DOC);
  const parsed = JSON.parse(await readRepo("skills/docs/required-rules.json"));
  assert.ok(parsed.requiredRules.some((rule) => (typeof rule === "string" ? rule : rule.id) === "GATE-EXEC-GATE-COORDINATOR"));
});

test("the rule names the gates, the execution mode, the retry rule and the CI re-check commands", async () => {
  const section = ruleSection(await readRepo(CONTRACT_DOC));
  for (const token of ["`draft_gate`", "`pre_approval_gate`", "`inline_single_agent`", "`GATE-EXEC-DISPATCH-RETRY-BACKOFF`", "`FANOUT_UNAVAILABLE_MESSAGE`", "`wait-pr-checks.mjs --timeout 0`", "emit-fanout-dispatch.mjs --ci-file", "`ci_not_green`", "`wait_for_ci`", "`fix_ci_failure`", "`gate-coordinator` agent"]) {
    assert.ok(section.includes(token), `rule names ${token}`);
  }
  assert.match(section, /never posts[^.]*merges/, "reserved lifecycle writes stay forbidden");
});

test("the fail-closed section quotes FANOUT_UNAVAILABLE_MESSAGE verbatim", async () => {
  const content = await readRepo(FANOUT_DOC);
  const failClosedIdx = content.indexOf("### Fail-closed: fan-out unavailable");
  assert.ok(failClosedIdx !== -1, "expected the fail-closed fan-out-unavailable section");
  const candidates = ["\n### ", "\n## "].map((m) => content.indexOf(m, failClosedIdx + 1)).filter((idx) => idx !== -1);
  const failClosedSection = content.slice(failClosedIdx, candidates.length === 0 ? content.length : Math.min(...candidates));
  const quoted = failClosedSection.match(/> \*\*(.+)\*\*/);
  assert.ok(quoted, "expected the fail-closed section to quote FANOUT_UNAVAILABLE_MESSAGE");
  assert.equal(quoted[1], FANOUT_UNAVAILABLE_MESSAGE);
  for (const token of ["`GATE-EXEC-GATE-COORDINATOR`", "`Agent`", "`subagent`"]) assert.ok(failClosedSection.includes(token), token);
  assert.ok(failClosedSection.includes(`${FANOUT_UNAVAILABLE_MESSAGE} (<detail>)`));
});

test("the coordinator template's sub-loop bullets name the gate coordinator and the rule", async () => {
  const lines = (await readRepo("agents/templates/coordinator.md")).split("\n");
  const subLoop = lines.find((line) => line.trimStart().startsWith("- Every sub-loop"));
  const childSpawn = lines.find((line) => line.trimStart().startsWith("- No child subagent spawning"));
  assert.match(subLoop, /GATE-EXEC-GATE-COORDINATOR/);
  assert.match(subLoop, /`gate-coordinator` agent/);
  assert.match(childSpawn, /`gate-coordinator` agent/);
});

test("the Claude, Pi and follow-up surfaces carry the rule id and agent name", async () => {
  assert.match(await readRepo(".claude/skills/docs/gate-coordinator-contract.md"), /GATE-EXEC-GATE-COORDINATOR/);
  assert.match(ruleSection(await readRepo(".claude/skills/docs/gate-coordinator-contract.md")), /`gate-coordinator` agent/);
  const pkg = JSON.parse(await readRepo("package.json"));
  assert.deepEqual(pkg.pi?.agents, ["agents"], "expected package.json's pi.agents manifest to name the agents/ source root");
  assert.deepEqual(pkg.pi?.skills, ["skills"], "expected package.json's pi.skills manifest to name the skills/ source root");
  for (const file of ["skills/copilot-pr-followup/SKILL.md", ".claude/skills/copilot-pr-followup/SKILL.md"]) {
    assert.match(await readRepo(file), /`gate-coordinator` agent \(`GATE-EXEC-GATE-COORDINATOR`\)/, file);
  }
});

test("the gate-coordinator agent pulls its brief, and its role template names the rule and the relay field", async () => {
  const agent = await readRepo(GATE_COORDINATOR_AGENT);
  assert.match(agent, /^name: "gate-coordinator"$/m);
  assert.match(agent, /pull-work-order\.mjs --role gate-coordinator <executionIdentity>/);
  const body = await readRepo(GATE_COORDINATOR_TEMPLATE);
  assert.match(body, /GATE-EXEC-GATE-COORDINATOR/);
  assert.match(body, /`dispatchPrompt`/);
});

test("renderPiAgent maps the gate-coordinator subagent tool to the Pi subagent and subagent_reply tools", async () => {
  const rendered = renderPiAgent(await readRepo(GATE_COORDINATOR_AGENT));
  const toolsLine = rendered.split("\n").find((line) => line.startsWith("tools:"));
  assert.deepEqual(toolsLine.slice("tools:".length).split(",").map((t) => t.trim()), ["read", "grep", "find", "ls", "bash", "write", "subagent", "subagent_reply"]);
});

test("the review skill's dev-loop route names the coordinator commands and hand-back fields (issue 3934)", async () => {
  const content = collapse(await readRepo("skills/review/SKILL.md"));
  for (const token of ["emit-coordinator-work-order.mjs --entry fresh --harness <claude|pi|codex> --repo <owner/name> --pr <n> --review", "`gate-coordinator` agent", "`commentUrl`", "`openerPath`", "`submitCommand`", "`nextAction: phase4_submit_choice`", "--human-opener-file <openerPath>", "`previewBody`", "`--interactive-confirm`"]) {
    assert.ok(content.includes(token), `review skill names ${token}`);
  }
  assert.ok(!content.includes("scope `operator_owned_line`"));
});

test("the gate-coordinator step 9 model rule resolves per angle and per harness in the role template", async () => {
  const rendered = await readRepo(GATE_COORDINATOR_TEMPLATE);
  const rule = rendered.split("\n").filter((line) => line.startsWith("   Models (MAIN-CLAUDE-DISPATCH-MODEL)"));
  assert.equal(rule.length, 1);
  assert.match(rule[0], /`dev-loops-run --repo-root "\$W" cli\/index\.mjs gate resolve-role --gate "\$GATE" --angle <angle> --harness "\$HARNESS"`/);
  assert.match(rule[0], /`gate resolve-role --role review --harness "\$HARNESS"`/);
});

test("the gate chain runs the step 0 dispatch-tool check before validation, context, carry-forward and emit", async () => {
  const content = await readRepo(GATE_COORDINATOR_TEMPLATE);
  const chainStart = content.indexOf("## Steps");
  const check = content.indexOf("0. Recheck tools after preflight");
  assert.ok(chainStart !== -1 && check > chainStart, "expected the step 0 capability check inside the gate round steps");
  for (const later of ["gate resolve-validation", "write-gate-context.mjs", "resolve-angle-carry-forward.mjs", "emit-fanout-dispatch.mjs"]) {
    assert.ok(check < content.indexOf(later, chainStart), `step 0 must precede ${later}`);
  }
  const step0 = collapse(content).split("0. Recheck tools after preflight: ")[1].split(" 1. Head check.")[0];
  assert.match(step0, /`Agent` \(Claude\), `subagent` \(Pi\), `collaboration\.spawn_agent` \(Codex\)/);
  assert.match(step0, /`FANOUT_UNAVAILABLE_MESSAGE` \(`FANOUT_UNAVAILABLE`\)/);
});
