// Doc-drift guard for issue 2370: every draft_gate / pre_approval_gate review
// round must run in a dedicated, fresh-context gate coordinator agent. This
// is the only sanctioned round shape (GATE-EXEC-GATE-COORDINATOR). Fails if
// the rule text, its registration, or its cross-harness mirrors regress.
import { FANOUT_UNAVAILABLE_MESSAGE } from "@dev-loops/core/loop/gate-fanin";

import { renderPiAgent } from "../../extension/sync-packaged-agents.ts";
import { assert, readRepo, test } from "../imported-assets-helpers.mjs";
import { assertRuleOwned, assertRulePresent } from "./_rule-helpers.mjs";

const CONTRACT_DOC = "skills/docs/gate-coordinator-contract.md";
const FANOUT_DOC = "skills/docs/gate-coordinator-fanout-contract.md";
const MARKER = "<!-- rule: GATE-EXEC-GATE-COORDINATOR -->";

// The rule's own section: from its marker to the next `### ` heading, so the
// slice tracks the prose instead of a fixed, wrap-dependent character count.
function ruleSection(content) {
  const idx = content.indexOf(MARKER);
  assert.ok(idx !== -1, "expected the GATE-EXEC-GATE-COORDINATOR marker in the contract doc");
  const nextHeadingIdx = content.indexOf("\n### ", idx);
  const end = nextHeadingIdx === -1 ? content.length : nextHeadingIdx;
  return content.slice(idx, end);
}

test("GATE-EXEC-GATE-COORDINATOR is defined once, owned by the gate-review sub-loop contract", () => {
  assertRulePresent("GATE-EXEC-GATE-COORDINATOR");
  assertRuleOwned("GATE-EXEC-GATE-COORDINATOR", CONTRACT_DOC);
});

// Structural claim check. A claim is a list of literal tokens (rule IDs, flags, fields, RFC-2119 modalities)
// that must co-occur in ONE sentence of the located block, so rewording keeps passing and a dropped literal
// or modality fails. `assertClaims` also proves both directions on the real block: a reworded copy (filler clause between tokens, sentence order reversed) passes,
// and removing a claim's last token makes exactly that claim fail.
const collapse = (text) => text.replace(/\s+/g, " ");
const sentences = (text) => collapse(text).split(/(?<=[.!?:])\s+(?=[A-Z`*(|-])/);
// Polarity-safe literals: MUST must not match MUST NOT, compliant must not match non-compliant.
const POLARITY = { MUST: /\bMUST\b(?! NOT)/, compliant: /(?<!non-)\bcompliant\b/ };
const has = (s, t) => (POLARITY[t] ? POLARITY[t].test(s) : s.includes(t));
const missingClaims = (block, claims) => claims.filter((tokens) => !sentences(block).some((s) => tokens.every((t) => has(s, t))));
const reword = (block, claims) => sentences(block).map((s) => (claims.find((tokens) => tokens.every((t) => has(s, t)))?.slice(0, -1) ?? []).reduce((acc, t) => acc.replace(t, `${t} (as the contract records, without exception)`), s)).reverse().join(" ");
function assertClaims(block, claims, label) {
  assert.deepEqual(missingClaims(block, claims), [], `${label}: missing claim`);
  assert.deepEqual(missingClaims(reword(block, claims), claims), [], `${label}: a reworded copy must pass`);
  const swapped = collapse(block).replace(/\bMUST\b(?! NOT)/g, "MUST NOT");
  for (const tokens of claims.filter((c) => c.includes("MUST"))) assert.ok(missingClaims(swapped, claims).includes(tokens), `${label}: MUST to MUST NOT must fail ${tokens.join(" + ")}`);
  for (const tokens of claims) {
    const broken = collapse(block).split(tokens.at(-1)).join("");
    assert.ok(missingClaims(broken, claims).includes(tokens), `${label}: dropping ${tokens.at(-1)} must fail ${tokens.join(" + ")}`);
  }
}

test("the rule states it is the only sanctioned round shape", async () => {
  const content = await readRepo(CONTRACT_DOC);
  const section = ruleSection(content);
  assert.match(section, /GATE-EXEC-GATE-COORDINATOR/, "expected the rule id restated in its own prose");
  assertClaims(section, [["only sanctioned", "shape"]], "round shape");
});

test("the rule scopes to draft_gate and pre_approval_gate lifecycle rounds", async () => {
  const content = await readRepo(CONTRACT_DOC);
  assertClaims(ruleSection(content), [["`draft_gate`", "`pre_approval_gate`", "MUST", "gate coordinator"]], "lifecycle scope");
});

test("the rule covers the light-mode inline_single_agent round", async () => {
  const content = await readRepo(CONTRACT_DOC);
  assertClaims(ruleSection(content), [["light-mode", "`inline_single_agent`", "gate coordinator"]], "light-mode round");
});

test("skills/docs/required-rules.json registers GATE-EXEC-GATE-COORDINATOR", async () => {
  const parsed = JSON.parse(await readRepo("skills/docs/required-rules.json"));
  const entry = parsed.requiredRules.find((rule) =>
    (typeof rule === "string" ? rule : rule.id) === "GATE-EXEC-GATE-COORDINATOR");
  assert.ok(entry, "expected GATE-EXEC-GATE-COORDINATOR registered in required-rules.json's requiredRules");
});

test("the rule lists the returned fields and keeps reviewer/judge output in the gate coordinator's context", async () => {
  const content = await readRepo(CONTRACT_DOC);
  const section = ruleSection(content);
  // One claim per returned field, all anchored to the typed-result sentence.
  const fields = [
    "verdict", "execution mode", "inline reason", "findings summary", "severity counts", "fan-in output path",
    "durable findings-log path", "act-list path", "spec-authority identity path", "judge summary",
  ];
  assertClaims(section, [
    ...fields.map((field) => ["returns only", "typed result", field]),
    ["Reviewer", "judge outputs", "never propagate"],
  ], "returned fields");
  // Negative case: dropping fields from the field-list sentence alone must fail their claims,
  // even though the review-route sentence also names three of the fields.
  const broken = collapse(section).replace("the act-list path, the spec-authority identity path, and the judge summary", "");
  const claims = fields.map((field) => ["returns only", "typed result", field]);
  assert.equal(missingClaims(broken, claims).length, 3, "dropping three fields from the field-list sentence must fail exactly those claims");
});

test("the rule pins the reserved-lifecycle-writes sentence", async () => {
  const content = await readRepo(CONTRACT_DOC);
  assertClaims(ruleSection(content), [["never posts", "verdict comment", "flips ready", "pushes", "merges"]], "reserved lifecycle writes");
});

test("the rule states the typed-observation stop on head change, unrecovered dispatch failure, fan-in failure, or a failed Phase 3.5 judge rerun", async () => {
  const content = await readRepo(CONTRACT_DOC);
  assertClaims(ruleSection(content), [
    ["head change", "`GATE-EXEC-DISPATCH-RETRY-BACKOFF`", "fan-in", "typed observation"],
    ["Phase 3.5", "judge rerun", "typed observation"],
  ], "typed-observation stops");
});

test("the rule states the fail-closed fan-out-unavailable path and never degrading to inline review", async () => {
  const section = ruleSection(await readRepo(CONTRACT_DOC));
  const content = await readRepo(FANOUT_DOC);
  assertClaims(section, [["`FANOUT_UNAVAILABLE_MESSAGE`", "fails closed", "never degrades", "inline"]], "fail-closed signal");

  const failClosedIdx = content.indexOf("### Fail-closed: fan-out unavailable");
  assert.ok(failClosedIdx !== -1, "expected the fail-closed fan-out-unavailable section");
  const nextSubheadingIdx = content.indexOf("\n### ", failClosedIdx + 1);
  const nextHeadingIdx = content.indexOf("\n## ", failClosedIdx + 1);
  const candidates = [nextSubheadingIdx, nextHeadingIdx].filter((idx) => idx !== -1);
  const failClosedEnd = candidates.length === 0 ? content.length : Math.min(...candidates);
  const failClosedSection = content.slice(failClosedIdx, failClosedEnd);
  const quoted = failClosedSection.match(/> \*\*(.+)\*\*/);
  assert.ok(quoted, "expected the fail-closed section to quote FANOUT_UNAVAILABLE_MESSAGE");
  assert.equal(
    quoted[1],
    FANOUT_UNAVAILABLE_MESSAGE,
    "the contract's quoted fail-closed string must equal the exported FANOUT_UNAVAILABLE_MESSAGE",
  );
  assertClaims(failClosedSection, [["`GATE-EXEC-GATE-COORDINATOR`", "returns this signal", "dev-loop coordinator"]], "fail-closed routing");
});

test("the coordinator template's sub-loop bullet names the gate coordinator and the rule, and drops the ambiguous phrase", async () => {
  const content = await readRepo("agents/templates/coordinator.md");
  // Scope to the sub-loop bullet line itself (not the whole file): the join
  // bullet a few lines down also says "gate coordinator", so a whole-file
  // match would still pass if the sub-loop bullet stopped naming it (AC2).
  const lines = content.split("\n");
  const subLoopLine = lines.find((line) => line.trimStart().startsWith("- Every sub-loop"));
  assert.ok(subLoopLine, "expected a bullet line starting with '- Every sub-loop'");
  assert.match(
    subLoopLine,
    /Every sub-loop[\s\S]{0,120}runs in its own dedicated fresh-context agent/i,
    "expected the sub-loop bullet's opening clause to survive",
  );
  assert.match(subLoopLine, /gate coordinator/, "expected the sub-loop bullet to name the gate coordinator");
  assert.match(subLoopLine, /GATE-EXEC-GATE-COORDINATOR/, "expected the sub-loop bullet to link the new rule");
  assert.equal(
    content.includes("review fan-out, judge"),
    false,
    "expected the ambiguous 'review fan-out, judge' phrase to be gone",
  );
  assert.equal(
    content.includes("(refine, implement, review fan-out"),
    false,
    "expected the ambiguous '(refine, implement, review fan-out' phrase to be gone",
  );
});

// Cross-harness non-regression (#1086): a Claude-Code-only or Pi-only doc
// edit here would leave the other harness's read surface stale. Both
// surfaces must carry the rule id and gate-coordinator wording.
test("the Claude surfaces mirror the rule id and gate-coordinator wording", async () => {
  const claudeContract = await readRepo(".claude/skills/docs/gate-coordinator-contract.md");
  assert.match(
    claudeContract,
    /GATE-EXEC-GATE-COORDINATOR/,
    "expected .claude/skills/docs/gate-coordinator-contract.md to carry the rule id",
  );
});

// Pi's actual read path does not depend on `.pi/agents`/`.pi/skills` checkout
// state: extension/sync-packaged-agents.ts's syncPackagedAgents (#1606) can
// replace a `.pi/agents` symlink with a real directory of Pi-rendered copies
// after any Pi session, so asserting on the symlink is checkout-state-dependent
// and does not model what Pi actually reads. Assert on the two deterministic,
// checkout-independent seams instead:
//   1. package.json's `pi` manifest names "agents" and "skills" as the
//      packaged source roots Pi loads from.
//   2. Pi's agent read path renders the source through renderPiAgent (the
//      same function syncPackagedAgents calls); the skills read path has no
//      render step, so the source file is read as-is.
test("the Pi surface (package.json's pi manifest and the rendered agent) carries the same rule id", async () => {
  const pkg = JSON.parse(await readRepo("package.json"));
  assert.deepEqual(pkg.pi?.agents, ["agents"], "expected package.json's pi.agents manifest to name the agents/ source root");
  assert.deepEqual(pkg.pi?.skills, ["skills"], "expected package.json's pi.skills manifest to name the skills/ source root");

  // The dev-loop procedure lives in the coordinator template (ADR 2482), which no harness renders: Pi pulls it by role.
  assert.match(
    await readRepo("agents/templates/coordinator.md"),
    /GATE-EXEC-GATE-COORDINATOR/,
    "expected agents/templates/coordinator.md to link the rule",
  );

  const piContractContent = await readRepo(CONTRACT_DOC);
  assert.match(
    piContractContent,
    /GATE-EXEC-GATE-COORDINATOR/,
    "expected the contract doc under the pi.skills manifest root to carry the rule id",
  );
});

// ADR 0112: the gate coordinator is a dedicated agent definition.
const GATE_COORDINATOR_AGENT = "agents/gate-coordinator.agent.md";

const GATE_COORDINATOR_TEMPLATE = "agents/templates/gate-coordinator.md";

test("the gate-coordinator agent pulls its brief, and its role template names the rule, the verbatim relay and defers the typed round result to the rule", async () => {
  const agent = await readRepo(GATE_COORDINATOR_AGENT);
  assert.match(agent, /^name: "gate-coordinator"$/m);
  assert.match(agent, /pull-work-order\.mjs --role gate-coordinator <executionIdentity>/);
  const body = await readRepo(GATE_COORDINATOR_TEMPLATE);
  assert.match(body, /GATE-EXEC-GATE-COORDINATOR/);
  // The template cites the rule for the typed result; the contract owns the field list (asserted against the rule above).
  assertClaims(body, [
    ["`dispatchPrompt`", "byte for byte"],
    ["typed round result", "`GATE-EXEC-GATE-COORDINATOR`"],
  ], "gate-coordinator template");
  const boundary = body.slice(body.indexOf("## Boundary"));
  assertClaims(boundary, [["tracked-file edits", "verdict comment", "ready flip", "push", "merge", "fixer dispatch"]], "template boundary");
});

test("renderPiAgent maps the gate-coordinator subagent tool to the Pi subagent, subagent_supervisor and bg_wait tools", async () => {
  const rendered = renderPiAgent(await readRepo(GATE_COORDINATOR_AGENT));
  const toolsLine = rendered.split("\n").find((line) => line.startsWith("tools:"));
  assert.deepEqual(toolsLine.slice("tools:".length).split(",").map((t) => t.trim()), ["read", "grep", "find", "ls", "bash", "write", "subagent", "subagent_supervisor", "bg_wait"]);
});

test("every gate-coordinator dispatch site names the gate-coordinator agent", async () => {
  for (const file of ["agents/templates/coordinator.md"]) {
    const lines = (await readRepo(file)).split("\n");
    const subLoop = lines.find((line) => line.trimStart().startsWith("- Every sub-loop"));
    const childSpawn = lines.find((line) => line.trimStart().startsWith("- No child subagent spawning"));
    assert.match(subLoop, /`gate-coordinator` agent/, `${file}: sub-loop bullet`);
    assert.match(childSpawn, /`gate-coordinator` agent/, `${file}: child-spawning bullet`);
  }
  for (const file of [CONTRACT_DOC, ".claude/skills/docs/gate-coordinator-contract.md"]) {
    assert.match(ruleSection(await readRepo(file)), /`gate-coordinator` agent/, `${file}: rule section`);
  }
  for (const file of ["skills/copilot-pr-followup/SKILL.md", ".claude/skills/copilot-pr-followup/SKILL.md"]) {
    assert.match(await readRepo(file), /dedicated `gate-coordinator` agent \(`GATE-EXEC-GATE-COORDINATOR`\) drives the fan-out/, file);
  }
});

test("the review skill's dev-loop route dispatches a gate-coordinator agent for the round", async () => {
  const content = (await readRepo("skills/review/SKILL.md")).replace(/\s+/g, " ");
  assert.ok(content.includes(
    "When the `review` route runs inside a `dev-loop` agent (`loop startup --pr <n> --review`), that agent dispatches one `gate-coordinator` agent for the round.",
  ));
  assert.ok(content.includes("In the main session this skill runs no context build, fan-out, fan-in, judge or verdict post."));
  assert.ok(content.includes("emit-coordinator-work-order.mjs --entry fresh --harness <claude|pi|codex> --repo <owner/name> --pr <n> --review` (plus `--auto` when the operator gave it), dispatches the printed `dispatchPayload` unchanged"));
  assert.ok(!content.includes("In the main session this skill dispatches the `review` agents directly."));
  assert.ok(content.includes("hands back `commentUrl`, `openerPath` and `submitCommand` with `nextAction: phase4_submit_choice`"));
  assert.ok(!content.includes("scope `operator_owned_line`"));
});

test("the review skill's coordinator rewrites the pending draft with the opener before it hands back (issue 3934)", async () => {
  const content = (await readRepo("skills/review/SKILL.md")).replace(/\s+/g, " ");
  const start = content.indexOf("**Coordinator hand-back:**");
  assert.ok(start !== -1);
  const end = content.indexOf("- **`--auto`/headless:**", start);
  assert.ok(end > start);
  const bullet = content.slice(start, end);
  assert.ok(bullet.includes("reruns the first post's command with `--human-opener-file <openerPath>` added"));
  assert.ok(bullet.includes("`<openerPath>` is the first result's `openerPath` word for word"));
  assert.ok(bullet.includes("hands back after that call succeeds"));
  assert.ok(bullet.includes("When the recovery names `--interactive-confirm` or the interactive submit choice, the coordinator runs no part of it and hands back the refusal text word for word."));
  assert.ok(bullet.includes("A failed rewrite hand-back omits the line \"The pending draft carries the opener.\""));
  assert.ok(bullet.includes("The hand-back states: \"The pending draft carries the opener.\""));
  assert.ok(bullet.includes("follows the refusal's `recovery`, reruns the call once, and on a second refusal hands back the refusal text word for word"));
  assert.ok(bullet.includes("A result without `openerPath` gets no opener and no rewrite."));
  assert.ok(!content.includes("To show the draft on GitHub before the choice"));
  assert.ok(!content.includes("it also runs the Discard and the direct post described next"));
  assert.ok(!content.includes("after the Discard that the next sentence names"));
  assert.ok(content.includes("names `commentUrl` in the submit question as the draft that will be posted"));
  assert.ok(content.includes("Otherwise the main session shows the handed-back refusal or error text and `previewBody` is the text that will be posted."));
  assert.ok(content.includes("After an edit of the opener file, `previewBody` is the text that will be posted."));
  const mechanical = "For a mechanical mode on a draft that carries the opener, the main session first runs Discard (preview, then confirm with the returned preview sha256), then creates the review directly through the selected non-pending mode, built from `submitCommand` without `--human-opener-file <openerPath>` or `--require-pending`, keeping that mode's preview and confirmation safeguards.";
  assert.ok(bullet.includes(mechanical));
  assert.equal(content.split(mechanical).length, 4);
  const rewrite = "reruns the first post's command with `--human-opener-file <openerPath>` added";
  const summaries = content.slice(0, content.indexOf("Every command of this route runs"));
  assert.equal(summaries.split(rewrite).length, 3);
  for (const anchor of ["The `dev-loop` agent posts `--submit comment --auto`", "The coordinator posts `--submit comment --auto` on an `--auto` run"]) {
    const from = summaries.indexOf(anchor);
    assert.ok(from !== -1, anchor);
    const paragraph = summaries.slice(from);
    assert.ok(paragraph.indexOf(rewrite) !== -1 && paragraph.indexOf(rewrite) < paragraph.indexOf("hands back `commentUrl`"), anchor);
  }
});

test("the coordinator template reads only the gate coordinator's typed round result", async () => {
  const content = await readRepo("agents/templates/coordinator.md");
  assert.match(content, /The coordinator reads only the gate coordinator's typed round result, as `GATE-EXEC-GATE-COORDINATOR` lists it\./);
});

test("the gate-coordinator step 9 model rule resolves per angle and per harness in the role template", async () => {
  const rendered = await readRepo(GATE_COORDINATOR_TEMPLATE);
  const rule = rendered.split("\n").filter((line) => line.startsWith("   Models (MAIN-CLAUDE-DISPATCH-MODEL)"));
  assert.equal(rule.length, 1);
  assert.match(rule[0], /`dev-loops-run --repo-root "\$W" cli\/index\.mjs gate resolve-role --gate "\$GATE" --angle <angle> --harness "\$HARNESS"` per angle of the unit/);
  assert.match(rule[0], /Use the common model, else the `review` role model \(`gate resolve-role --role review --harness "\$HARNESS"`\)/);
  assert.match(rule[0], /On Pi use `resolveRoleModel`, non-null/);
});

// Issue 2505: the gate coordinator checks its own dispatch tool before any round work.
const STEP0 = /step 0/i;

test("the gate chain runs the step 0 dispatch-tool check before validation, context, carry-forward and emit", async () => {
  // The round steps live in the gate-coordinator template; the follow-up skill keeps no copy.
  const content = await readRepo("agents/templates/gate-coordinator.md");
  const chainStart = content.indexOf("## Steps");
  const check = content.indexOf("0. Recheck tools after preflight");
  assert.ok(chainStart !== -1 && check > chainStart, "expected the step 0 capability check inside the gate round steps");
  for (const later of ["gate resolve-validation", "write-gate-context.mjs", "resolve-angle-carry-forward.mjs", "emit-fanout-dispatch.mjs"]) {
    assert.ok(check < content.indexOf(later, chainStart), `step 0 must precede ${later}`);
  }
  assert.match(collapse(content.slice(check, content.indexOf("1. Head check"))), /`Agent` \(Claude\), `subagent` \(Pi\)/);
});

test("the rule states the step 0 check, the no-emitter wording and the detail format", async () => {
  const section = collapse(ruleSection(await readRepo(CONTRACT_DOC)));
  assert.match(section, STEP0);
  assert.match(section, /before `gate resolve-validation`, `write-gate-context\.mjs`, the carry-forward resolver and `emit-fanout-dispatch\.mjs`/);
  assert.match(section, /no emitter call, no round id/);
  const failClosed = collapse((await readRepo(FANOUT_DOC)).split("### Fail-closed: fan-out unavailable")[1].split("\n## ")[0]);
  assert.match(failClosed, /`Agent`/);
  assert.match(failClosed, /`subagent`/);
  assert.match(failClosed, /only when the harness exposes the depth/);
  assert.ok(failClosed.includes(`${FANOUT_UNAVAILABLE_MESSAGE} (<detail>)`));
});

test("the contract rule and the dev-loop agent pin the Claude Code gate topology", async () => {
  const wording = /depth that keeps the `Agent` tool/;
  const rule = collapse(ruleSection(await readRepo(CONTRACT_DOC)));
  assert.match(rule, wording);
  assert.match(rule, /direct child/);
  assert.match(rule, /never routes the round through a further nested driver/);
  for (const file of ["agents/templates/coordinator.md"]) {
    const content = collapse(await readRepo(file));
    assert.match(content, wording, file);
    assert.match(content, /direct child/, file);
    assert.match(content, /never routes the round through a further nested driver/, file);
  }
});

test("the gate-coordinator role template states the step 0 check", async () => {
  for (const file of [GATE_COORDINATOR_TEMPLATE]) {
    const text = collapse(await readRepo(file));
    const step0 = text.split("0. Recheck tools after preflight: ")[1].split(" 1. Head check.")[0];
    assert.match(step0, /`Agent` \(Claude\), `subagent` \(Pi\), `collaboration\.spawn_agent` \(Codex\)/, file);
    assert.match(step0, /Absent: return `FANOUT_UNAVAILABLE_MESSAGE` \(`FANOUT_UNAVAILABLE`\) naming the tool; stop\./, file);
    assert.match(text.split("## Stop conditions")[1].split("## ")[0], new RegExp(`${STEP0.source}.*finds no dispatch tool \\(\`FANOUT_UNAVAILABLE\`\\)`, "i"), file);
  }
});

test("issue 3414 ac:2 the rule re-checks settled green CI immediately before fan-out and stops with the CI route", async () => {
  const content = await readRepo(CONTRACT_DOC);
  assertClaims(ruleSection(content), [
    ["Immediately before", "Phase 2 fan-out", "MUST", "re-read current-head CI", "`wait-pr-checks.mjs --timeout 0`"],
    ["MUST", "emit-fanout-dispatch.mjs --ci-file", "typed observation", "`ci_not_green`"],
    ["`draft_gate`", "emitter reads current-head CI itself", "`--ci-file`", "optional override"],
    ["`wait_for_ci` for pending CI","`fix_ci_failure` for red CI"],
  ], "pre-fan-out CI re-check");
});
