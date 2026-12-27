import { access } from "node:fs/promises";
import { extractRelativeMarkdownLinks } from "../../scripts/docs/validate-links.mjs";
import { GATE_DOCS } from "../../scripts/loop/gate-runbook.mjs";
import { parseMarkdownSections } from "../../packages/core/src/loop/issue-refinement-artifact.mjs";
import { assertRuleOwned } from "./_rule-helpers.mjs";

import {
  assert,
  assertMatchesAll,
  fromRepoRoot,
  readRepo,
  test,
} from "../imported-assets-helpers.mjs";

// ---------------------------------------------------------------------------
// Angle carry-forward is a fail-closed decision seam with a CLI, a surface map,
// and a provenance shape — all of it inert unless an operational procedure step
// actually routes to it. Before this guard, the rule lived only in the contract
// doc, so every gate round re-dispatched every angle and the seam was never
// invoked once.
//
// These assertions pin the ROUTING in place: the skill that drives the fan-out
// must name the CLI, dispatch only the angles it leaves to re-run, record the
// carried ones with their carried provenance, and treat a CLI refusal as
// "re-run everything" rather than "re-run nothing". Each pattern group is
// matched against the SPECIFIC numbered step it governs (extracted by its
// heading), not the whole file — a bare header/Phase-3 mention of a token like
// `carriedFromHead` must not satisfy a check that exists to pin Phase 1.2.
// ---------------------------------------------------------------------------

const SKILL = "skills/copilot-pr-followup/SKILL.md";
// The round steps (context to durable log) live in the gate-coordinator template; the skill keeps only the verdict and triage steps.
const TEMPLATE = "agents/templates/gate-coordinator.md";
const SUB_LOOP_CONTRACT = "skills/docs/gate-review-sub-loop-contract.md";
const FANOUT_RULES = "skills/docs/gate-coordinator-fanout-contract.md";
const JUDGE_RULES = "skills/docs/gate-judge-contract.md";
const FIXER_RULES = "skills/docs/gate-fixer-contract.md";

// Include wrapped paragraphs, but never borrow a command from a sibling step
// or the following section. Heading wording is not used to find the boundary.
function extractStep(content, phase, file) {
  const lines = content.split("\n");
  const start = lines.findIndex((line) => /^\d+\. /.test(line) && line.match(/^\d+\. \*\*[^*]+\(Phase ([\d.]+)\):\*\*/)?.[1] === phase);
  assert.ok(start >= 0, `${file}: expected to find the ${JSON.stringify(phase)} step`);
  const end = lines.findIndex((line, index) => index > start && /^(?:\d+\. |#{1,6} )/.test(line));
  return lines.slice(start, end < 0 ? undefined : end).join("\n");
}

// A template step runs from its `N. ` line to the next numbered step; the indented command lines belong to it.
function extractTemplateStep(content, number, file) {
  const lines = content.split("\n");
  const start = lines.findIndex((line) => line.startsWith(`${number}. `));
  assert.ok(start >= 0, `${file}: expected to find step ${number}`);
  const end = lines.findIndex((line, index) => index > start && /^(?:\d+[a-z]?\. |#{1,6} )/.test(line));
  return lines.slice(start, end < 0 ? undefined : end).join("\n");
}
const literal = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Phase 1.2 must invoke the real resolver with bound head/spec identities and
// load its owner. Eligibility, refusal, subtraction and provenance behavior
// are covered by resolver/emitter/fan-in tests; prose preservation needs
// independent semantic review, not an exact sentence masquerading as proof.
const PHASE_1_2_ROUTING = [
  // Keep both identities bound to the resolver invocation, not a sibling
  // command. Full-SHA acceptance/refusal is tested against its actual parser
  // in resolve-angle-carry-forward.test.mjs, not an incidental prose phrase.
  /`[^`]*resolve-angle-carry-forward\.mjs[^`]*--prev-head\s+"\$PREV"[^`]*--head-sha\s+"\$H"[^`]*--spec-authority\s+"[^"`]+"[^`]*`/,
  // The rule itself stays owned by the contract doc.
  /GATE-EXEC-ANGLE-CARRY-FORWARD/,
];

// Phase 2 routes carry-forward through the pending emitter API. The actual
// subtraction is exercised end-to-end in emit-fanout-dispatch.test.mjs;
// prose meaning is reviewed in the linked owner, not inferred from keywords.
const PHASE_2_ROUTING = [
  /`--pending`/,
  /`--carry-forward-plan-file "\$PLAN"`/,
  /`--carried-angles "\$CARRIED"`/,
];
// The context rebuild discovers prior rounds itself; write-gate-context.mjs
// has no --prev-head (issue 2528, ADR 0109).
const PHASE_2_REBUILD_NO_PREV_HEAD = /`[^`]*--carried-angles[^`]*--prev-head[^`]*`/;

// Phase 3 (Fan-in): the writer derives mode and provenance from the keyed
// artifacts, so neither the writer nor the comment post carries --provenance,
// --emit-plan or --verdict. Anchor inside the backtick-delimited code span
// (`[^`]*`), which stops at the first closing backtick and so cannot reach past
// the command into a later, separately-quoted mention.
const WRITER_FORBIDDEN_FLAGS = /write-(?:gate-)?findings-log(?:\.mjs)?[^`]*--(provenance|emit-plan|verdict)\b/;
const PHASE_3_ROUTING = [
  /write-(?:gate-)?findings-log(?:\.mjs)?[^`]*--judge-verdict/,
  /keyed fan-in ledger supplies/,
];
// --provenance must NOT be reachable, within one code span, from the comment-post
// command — this is the exact defect round 3 fixed and pins it from reintroduction.
const PHASE_3_PROVENANCE_NOT_ON_COMMENT_POST = /post-gate-findings\.mjs[^`]*--provenance/;

test("gate-coordinator template's Phase 1.2 step routes the fan-out through resolve-angle-carry-forward", async () => {
  const step = extractTemplateStep(await readRepo(TEMPLATE), 5, TEMPLATE);
  assert.ok(step.includes("(Phase 1.2)"));
  assertMatchesAll(step, PHASE_1_2_ROUTING, `${TEMPLATE} Phase 1.2 step`);
  assertRuleOwned("GATE-EXEC-ANGLE-CARRY-FORWARD", SUB_LOOP_CONTRACT);
});

test("carry routing binds both head arguments to the resolver through prose rewrites", async () => {
  const step = extractTemplateStep(await readRepo(TEMPLATE), 5, TEMPLATE);
  const reworded = step
    .replace("Skip on `review`", "A review round has no carry-forward step")
    .replace("a re-gate never skips it", "every re-gate runs it");
  for (const rewritten of [step, reworded, reworded.replace(/\. /g, ".\n   ")]) {
    assertMatchesAll(rewritten, PHASE_1_2_ROUTING);
  }
  for (const changed of [
    step.replace('--prev-head "$PREV"', () => '--prev-head "$H"'),
    step.replace('--head-sha "$H"', () => "") + '\n`other-command --head-sha "$H"`',
    step.replace(/--spec-authority "[^"]+"/, () => "") + '\n`other-command --spec-authority "x"`',
  ]) assert.throws(() => assertMatchesAll(changed, PHASE_1_2_ROUTING));
});

test("gate-coordinator template's Phase 2 routes to the owned fan-out rules and the pending emitter", async () => {
  const template = await readRepo(TEMPLATE);
  const text = [3, 7, 9].map((number) => extractTemplateStep(template, number, TEMPLATE)).join("\n");
  assert.ok(text.includes("GATE-EXEC-FANOUT-DISPATCH-EMIT"));
  assertRuleOwned("GATE-EXEC-ANGLE-CARRY-FORWARD", SUB_LOOP_CONTRACT);
  assertRuleOwned("GATE-EXEC-FANOUT-DISPATCH-EMIT", FANOUT_RULES);
  assertMatchesAll(text, PHASE_2_ROUTING, `${TEMPLATE} Phase 2 steps`);
  assert.doesNotMatch(text, PHASE_2_REBUILD_NO_PREV_HEAD);
});

test("gate-coordinator template's Phase 3 step's writer invocation derives provenance (no --provenance on the writer or the comment post)", async () => {
  const template = await readRepo(TEMPLATE);
  const line = extractTemplateStep(template, 14, TEMPLATE);
  assertMatchesAll(line, PHASE_3_ROUTING, `${TEMPLATE} Phase 3 step`);
  assert.doesNotMatch(
    line,
    PHASE_3_PROVENANCE_NOT_ON_COMMENT_POST,
    `${TEMPLATE} Phase 3 step must not attach --provenance to the post-gate-findings.mjs comment post`,
  );
  assert.doesNotMatch(line, WRITER_FORBIDDEN_FLAGS, `${TEMPLATE} Phase 3 writer must pass no --provenance, --emit-plan or --verdict`);
  assert.match(line, /write-findings-log[^`]*--findings-file "<F>\/enriched-ledger\.json"/, `${TEMPLATE} Phase 3 writer must read the judge-pass --ledger-out file`);
  const sanctioned = (await readRepo(FIXER_RULES)).split("`GATE-EXEC-DISPOSITION-LEDGER`: Every gate pass")[1].match(/```sh\n([\s\S]*?)```/)[1];
  assert.match(sanctioned, /write-gate-findings-log\.mjs/);
  assert.match(sanctioned, /--judge-verdict <verdict-path>/);
  assert.doesNotMatch(sanctioned, /--execution-mode/);
  assert.doesNotMatch(sanctioned.replace(/\\\n/g, " ").replace(/#.*$/gm, ""), /--(provenance|emit-plan|verdict)\b/);
});

test("Phase 3 writer-flag matcher accepts sanctioned forms and rejects --provenance, --emit-plan and --verdict", () => {
  for (const ok of [
    "`write-gate-findings-log.mjs --findings-file <ledger-path> --judge-verdict <judge-verdict-path>`",
    "`write-gate-findings-log.mjs --findings-file <ledger-path> --judge-verdict <judge-verdict-path> --context-tmp-root <path> --full-label`",
  ]) assert.doesNotMatch(ok, WRITER_FORBIDDEN_FLAGS);
  for (const bad of [
    "`write-gate-findings-log.mjs --findings-file <p> --provenance '<json>'`",
    "`write-gate-findings-log.mjs --findings-file <p> --emit-plan <path>`",
    "`write-gate-findings-log.mjs --findings-file <p> --verdict clean`",
    "`cli/index.mjs gate write-findings-log --findings-file <p> --provenance '<json>'`",
  ]) assert.match(bad, WRITER_FORBIDDEN_FLAGS);
});

const ACT_LIST_OUT = '"$A/act-list.json"';

function assertJudgeBridge(step) {
  const commands = [...step.matchAll(/`([^`]+)`/g)].map((match) => match[1]);
  const writer = commands.find((command) => command.includes("gate write-findings-log ") && command.includes("--judge-verdict"));
  const bridge = commands.find((command) => command.includes("cli/index.mjs gate judge-pass "));
  assert.ok(writer && bridge, "the round must write judged findings and run the judge bridge");
  assert.match(writer, /--judge-verdict\s+"\$J\/judge-verdict\.json"/);
  for (const [flag, value] of [
    ["head-sha", '"$H"'], ["findings-file", '"<F>/ledger.json"'],
    ["judge-verdict", '"$J/judge-verdict.json"'], ["out", ACT_LIST_OUT],
    ["ledger-out", '"<F>/enriched-ledger.json"'], ["spec-file", '"$G/$GATE-$H.spec.json"'],
    ["content-digest", '"$DIGEST"'], ["spec-authority-verdict", '"$J/spec-authority-verdict.json"'],
  ]) assert.match(bridge, new RegExp(`--${flag}\\s+${literal(value)}`));
  assert.ok(step.indexOf(bridge) < step.indexOf(writer), "durable judged write follows the bridge");
}

test("the round routes judged findings through the spec-bound act-list bridge", async () => {
  const template = await readRepo(TEMPLATE);
  const step = [11, 13, 14].map((number) => extractTemplateStep(template, number, TEMPLATE)).join("\n");
  assertJudgeBridge(step);
  assert.ok(step.includes("GATE-EXEC-JUDGE-PHASE"));
  assertRuleOwned("GATE-EXEC-JUDGE-AUTHORITY-SPLIT", JUDGE_RULES);
  assertJudgeBridge(step.replace(/\. /g, ".\n   "));
  for (const changed of [
    step.replace(`--out ${ACT_LIST_OUT}`, () => '--out "<F>/ledger.json"'),
    step.replaceAll('--judge-verdict "$J/judge-verdict.json"', () => ""),
    step.replace('--spec-authority-verdict "$J/spec-authority-verdict.json"', () => "") + '\n`other-command --spec-authority-verdict "$J/spec-authority-verdict.json"`',
  ]) assert.throws(() => assertJudgeBridge(changed));
});

test("the fixer persona derives no disposition from severity without a judge verdict", async () => {
  const persona = (await readRepo("agents/templates/fixer.md")).replace(/\s+/g, " ");
  assert.match(persona, /When no judge verdict is present, the findings stay unjudged\. You derive no disposition from severity/);
  assert.doesNotMatch(persona, /severity-based disposition/);
  const contract = (await Promise.all(GATE_DOCS.map((name) => readRepo(`skills/docs/${name}`)))).join(" ").replace(/\s+/g, " ");
  assert.doesNotMatch(contract, /falls back to the severity-based/);
});

test("phase routing checks accept wrapped prose but cannot borrow a sibling's command", () => {
  const heading = "**Fan-in (Phase 3):**";
  const command = "`write-gate-findings-log.mjs --judge-verdict <path>`";
  for (const prose of ["Record the carry.", "Preserve the prior\n   review identity."]) {
    const content = `5. ${heading} ${prose}\n\n   ${command} with the keyed fan-in ledger supplies mode and provenance.\n6. **Verdict:** Next step.\n`;
    assertMatchesAll(extractStep(content.replace("Fan-in", "Consolidation"), "3", "fixture"), PHASE_3_ROUTING);
  }
  for (const boundary of ["6. **Verdict:**", "## Next section"]) {
    const content = `5. ${heading} the keyed fan-in ledger supplies mode and provenance.\n${boundary}\n${command}`;
    assert.throws(() => assertMatchesAll(extractStep(content, "3", "fixture"), PHASE_3_ROUTING));
  }
  assert.throws(() => extractStep(`6. **Verdict:** Mentions ${heading}`, "3", "fixture"));
  assert.throws(() => assert.doesNotMatch(
    "`post-gate-findings.mjs --provenance '<json>'`",
    PHASE_3_PROVENANCE_NOT_ON_COMMENT_POST,
  ));
});

test("the carry-forward CLI the SKILL routes to exists", async () => {
  await access(fromRepoRoot("scripts/github/resolve-angle-carry-forward.mjs"));
});

test("copilot-pr-followup SKILL defers retry scoping to Phase 1.2 at both retry entry points", async () => {
  // The internal fan-out retry (Phase 5) and the pre-approval gate's retry rule
  // are the two places a bare "only re-run what had findings" rule could sneak
  // back in as an "obvious" restatement; both must point at Phase 1.2 instead.
  const skill = await readRepo(SKILL);
  const preApproval = parseMarkdownSections(skill).find(({ level, bodyLines }) => level === 3
    && bodyLines.includes("- **Gate name:** Pre-approval gate"))?.bodyLines.join("\n");
  assert.ok(preApproval, "public pre-approval section must exist");
  const assertOwner = (section) => assert.ok(extractRelativeMarkdownLinks(section).some(({ rawTarget }) =>
    rawTarget === "../docs/gate-review-sub-loop-contract.md#angle-carry-forward-fail-closed"));
  for (const section of [extractStep(skill, "5", SKILL), preApproval]) {
    assertOwner(section);
    assertOwner(section.replace("decides what re-runs", "governs retry selection"));
    assert.throws(() => assertOwner(section.replaceAll("#angle-carry-forward-fail-closed", "#phase-2")));
  }
});

test("local-implementation developer loop prescribes no gate angle retry scoping", async () => {
  // The developer implementation loop runs one self-check, not a gate angle
  // fan-out, so it no longer carries the fan-out retry rule. Angle carry-forward
  // (GATE-EXEC-ANGLE-CARRY-FORWARD) is a pull-request gate concern owned by the
  // gate-executing surfaces, per LOCAL-DEV-SELF-CHECK-NO-FANOUT.
  const file = "skills/local-implementation/SKILL.md";
  const skill = await readRepo(file);
  const loopMatch = skill.match(/## Implementation loop for the phase[\s\S]*?(?=\n## )/);
  assert.ok(loopMatch, `${file} must contain an 'Implementation loop for the phase' section`);
  assert.doesNotMatch(
    loopMatch[0],
    /GATE-EXEC-ANGLE-CARRY-FORWARD/,
    `${file} developer loop must not prescribe gate angle retry scoping`,
  );
});

// The known-findings delivery is Phase 2 prose of the fan-out contract, right after the adversarial-briefing rule block.
async function knownFindingsParagraph() {
  const doc = await readRepo(FANOUT_RULES);
  return doc.split("<!-- rule: COPILOT-FOLLOWUP-ADVERSARIAL-BRIEFING -->\n")[1].split("\n\n")[1];
}

test("Phase 2 routes known-findings reads to the full-body helper and disposition owner", async () => {
  const step = await knownFindingsParagraph();
  const owner = "gate-fixer-contract.md#finding-threads-and-disposition";
  const command = "node <dev-loops-package-root>/scripts/github/capture-review-threads.mjs --repo <owner/name> --pr <number>";
  const assertRead = (text) => {
    assert.ok([...text.matchAll(/`([^`]+)`/g)].some((match) => match[1] === command));
    assert.ok(extractRelativeMarkdownLinks(text).some(({ rawTarget }) => rawTarget === owner));
  };
  assertRuleOwned("GATE-EXEC-FINDING-THREADS", FIXER_RULES);
  assertRead(step);
  assertRead(`Read the threads with \`${command}\`.\nFollow [their disposition contract](${owner}).`);
  assert.throws(() => assertRead(step.replace(command, "list-review-threads.mjs --unresolved-only")));
  assert.throws(() => assertRead(step.replace(owner, "../docs/other.md")));
  // Routing is structural. Carry defaults and known-findings placement require
  // semantic scenarios (docs/skills-prose-coverage.md); runtime carry/prompt tests
  // prove helper behavior, not the conductor's decision to invoke it correctly.
});

test("Phase 2 delivers known findings by reference and never appends to the compact dispatchPrompt", async () => {
  const step = (await knownFindingsParagraph()).replace(/\s+/g, " ");
  assert.ok(step.includes("`--known-findings <path>`"), "known findings route through the context builder flag");
  assert.ok(step.includes("never appends anything to the compact `dispatchPrompt`"), "the conductor relays the compact reference unchanged");
  assert.doesNotMatch(step, /appended AFTER/i, "no instruction to append evidence after the angle prompt");
});

test("detect-checkpoint-evidence.mjs has no gate-thread-specific second unresolved-thread counter", async () => {
  // Anti-double-enforcement pin: gate-authored finding threads must route
  // through the SAME unresolvedThreadCount check as every other review
  // thread, never a second, gate-scoped counter alongside it.
  const content = await readRepo("scripts/github/detect-checkpoint-evidence.mjs");
  assert.doesNotMatch(
    content,
    /gate[A-Za-z]*Thread[A-Za-z]*Count/,
    "detect-checkpoint-evidence.mjs must reconcile gate-authored threads through the single unresolvedThreadCount check, not a second gate-specific counter",
  );
});
