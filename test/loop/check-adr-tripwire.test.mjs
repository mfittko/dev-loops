import assert from "node:assert/strict";
import { test } from "bun:test";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
import { execSync as execSyncInherited } from "node:child_process";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";

import {
  ADR_PATH_RE,
  DEVLOOPS_CONFIG_PATH,
  computeAdrTripwire,
  extractRuleModalities,
  evaluateAdrTripwire,
  runCli,
  unquoteGitPath,
  parseCheckAdrTripwireCliArgs,
  parseNameStatus,
} from "../../scripts/loop/check-adr-tripwire.mjs";
import { gitEnvNoDirOverrides } from "../../scripts/loop/_repo-root-resolver.mjs";

// Fixture git ignores ambient repo-redirecting variables (GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE).
const execSync = (command, options) => execSyncInherited(command, { ...options, env: { ...gitEnvNoDirOverrides(), GIT_INDEX_FILE: undefined } });

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const CONTRACT_DOC = "skills/docs/decision-record-contract.md";
const GATE_CONFIG = "packages/core/src/config/extension-defaults.yaml";
const ADR_FILE = "docs/decisions/0052-adr-tripwire-fail-closed.md";

const BASE_CONTRACT = `# Decision record contract

| Rule ID | Rule |
|---|---|
| <!-- rule: ADR-WORTHY-PERSIST --> \`ADR-WORTHY-PERSIST\` | An accepted policy-level choice MUST be persisted as an ADR. |
| <!-- rule: ADR-SOFT-HINT --> \`ADR-SOFT-HINT\` | A routine choice SHOULD be recorded when convenient. |

The practice is advisory-first.
`;

const HEAD_CONTRACT_REVERSED = BASE_CONTRACT.replace(
  "A routine choice SHOULD be recorded when convenient.",
  "A routine choice MUST be recorded.",
);

// A contract doc edit that touches no rule line at all.
const HEAD_CONTRACT_PROSE_ONLY = BASE_CONTRACT + "\nExtra prose paragraph.\n";

function ns(entries) {
  return entries.map((e) => (Array.isArray(e) ? e.join("\t") : e)).join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// Path matchers
// ---------------------------------------------------------------------------

test("gate-config ignores only angle prose and comments, and fails closed on invalid YAML", () => {
  const base = `workflow: {labelAllowlist: [bug]}
gates:
  size: {deletionDiscount: 0.5}
  draft:
    angles:
      - {name: coverage, prompt: check, developer-checklist: [C1]}`;
  const check = (head, before = base) => computeAdrTripwire({
    nameStatusOutput: ns([["M", GATE_CONFIG]]),
    baseContents: { [GATE_CONFIG]: before },
    headContents: { [GATE_CONFIG]: head },
  });
  for (const head of [base.replace("[C1]", "[C1, C2]"), base.replace(": check", ": inspect"), base + "\n# comment"]) {
    assert.equal(check(head).ok, true);
  }
  const alias = "gates: {draft: &gate {angles: [{prompt: check}]}}\nother: *gate";
  assert.equal(check(alias.replace("check", "inspect"), alias).ok, false);
  assert.equal(check("gates: {draft: {angles: [scope]}}", "gates: {draft: {angles: [review]}}").ok, false);
  for (const result of [check(base.replace("bug", "feature")), check(base + "\n      - name: scope"),
    check(base.replace("0.5", "0.7")), check(base + "\nprompt: outside"), check("["), check(base, "[")]) {
    assert.equal(result.ok, false);
    assert.deepEqual(result.triggers, [{ type: "gate-config", path: GATE_CONFIG }]);
  }
});

test("moving a shadowed config between layers removes and adds its proportionality fields", () => {
  const root = ".devloops.yaml";
  const pi = ".pi/dev-loop/defaults.yaml";
  const cap = "localImplementation: {lightMode: {maxFiles: 7}}";
  for (const [from, to] of [[root, pi], [pi, root]]) {
    const result = computeAdrTripwire({
      nameStatusOutput: ns([["R100", from, to]]),
      baseContents: { ".devloops": "{}", [from]: cap },
      headContents: { ".devloops": "{}", [to]: cap },
    });
    assert.equal(result.outcome, "block");
    assert.deepEqual(result.triggers, [from, to].map((path) => ({
      type: "devloops-proportionality", path, fields: ["localImplementation.lightMode.maxFiles"],
    })));
  }
});

test("Pi defaults trigger proportionality across formats but ignore standing authorizations", () => {
  for (const ext of ["yaml", "yml", "json"]) {
    const file = `.pi/dev-loop/defaults.${ext}`;
    const check = (head) => computeAdrTripwire({
      nameStatusOutput: ns([["M", file]]),
      baseContents: { [file]: "{}" },
      headContents: { [file]: JSON.stringify(head) },
    });
    const result = check({ localImplementation: { lightMode: { maxFiles: 5 } } });
    assert.equal(result.ok, false);
    assert.equal(result.triggers[0].type, "devloops-proportionality");
    assert.equal(check({ standingAuthorizations: { other: true } }).ok, true);
  }
});

test("ADR_PATH_RE matches numbered decision records", () => {
  assert.equal(ADR_PATH_RE.test("docs/decisions/0052-adr-tripwire-fail-closed.md"), true);
  assert.equal(ADR_PATH_RE.test("docs/decisions/0000-template.md"), true);
  assert.equal(ADR_PATH_RE.test("docs/decisions/52-adr.md"), false);
  assert.equal(ADR_PATH_RE.test("docs/decisions/not-a-record.md"), false);
});

// ---------------------------------------------------------------------------
// parseNameStatus
// ---------------------------------------------------------------------------

test("parseNameStatus: plain add/modify and rename rows", () => {
  const files = parseNameStatus(ns(["M\tskills/docs/x-contract.md", "A\tdocs/decisions/0052-a.md", "R087\told-contract.md\tskills/docs/new-contract.md"]));
  assert.deepEqual(files, [
    { status: "M", path: "skills/docs/x-contract.md", origPath: null },
    { status: "A", path: "docs/decisions/0052-a.md", origPath: null },
    { status: "R087", path: "skills/docs/new-contract.md", origPath: "old-contract.md" },
  ]);
});

// ---------------------------------------------------------------------------
// extractRuleModalities
// ---------------------------------------------------------------------------

test("extractRuleModalities: inline-table and own-line markers", () => {
  const content = `| <!-- rule: R-INLINE --> \`R-INLINE\` | Work MUST happen now. |

<!-- rule: R-OWNLINE -->
This rule SHOULD wait until later, and MAY never run.
`;
  const m = extractRuleModalities(content);
  assert.equal(m.get("R-INLINE"), "must");
  assert.equal(m.get("R-OWNLINE"), "should");
});

test("extractRuleModalities: MUST NOT stays must-family, no keyword yields null", () => {
  const content = `<!-- rule: R-NEG -->
You MUST NOT do this.

<!-- rule: R-EMPTY -->
No modality keyword on this line.
`;
  const m = extractRuleModalities(content);
  assert.equal(m.get("R-NEG"), "must");
  assert.equal(m.get("R-EMPTY"), null);
});

// ---------------------------------------------------------------------------
// computeAdrTripwire — fail-closed paths (issue AC 1)
// ---------------------------------------------------------------------------

const STANDING_LINE = `adr-tripwire:allow standing-authorization head=${"a".repeat(40)} issue=7 granted-by=operator expires=2099-12-01 paths=${CONTRACT_DOC}`;

test("a contract-doc edit passes with no waiver and no decision record (issue 3782)", () => {
  for (const prBody of ["", `Body\n\n${STANDING_LINE}\n`]) {
    const r = computeAdrTripwire({
      nameStatusOutput: ns(["M\t" + CONTRACT_DOC]),
      baseContents: { [CONTRACT_DOC]: BASE_CONTRACT },
      headContents: { [CONTRACT_DOC]: HEAD_CONTRACT_PROSE_ONLY },
      prBody,
    });
    assert.equal(r.outcome, "pass");
    assert.deepEqual(r.triggers, []);
  }
});

test("a leftover standing-authorization line never waives and the block reason names the recovery", () => {
  const r = computeAdrTripwire({
    nameStatusOutput: ns(["M\t" + GATE_CONFIG]),
    baseContents: {},
    headContents: {},
    prBody: `${STANDING_LINE}\n`,
  });
  assert.equal(r.outcome, "block");
  assert.equal(r.waiver.valid, false);
  const reasons = r.reasons.join("\n");
  assert.match(reasons, /Add a decision record/u);
  assert.match(reasons, /deletes the line in the GitHub UI/u);
  assert.doesNotMatch(reasons, /pr waive-/u);
});

test("a leftover standing-authorization line is first-marker-wins like a bare marker", () => {
  const r = computeAdrTripwire({
    nameStatusOutput: ns(["M\t" + GATE_CONFIG]),
    baseContents: {},
    headContents: {},
    prBody: `${STANDING_LINE}\nadr-tripwire:allow real reason here\n`,
  });
  assert.equal(r.outcome, "block");
});

test("gate-config touch without ADR or waiver blocks", () => {
  const r = computeAdrTripwire({
    nameStatusOutput: ns(["M\t" + GATE_CONFIG]),
    baseContents: {},
    headContents: {},
    prBody: "",
  });
  assert.equal(r.outcome, "block");
  assert.deepEqual(r.triggers, [{ type: "gate-config", path: GATE_CONFIG }]);
});

// ── devloops-proportionality (#1984) ──────────────────────────────────────

const BASE_DEVLOOPS = "version: 1\nlocalImplementation:\n  lightMode:\n    enabled: true\n    maxFiles: 2\n    maxLines: 20\n";
const HEAD_DEVLOOPS_LOOSENED = "version: 1\nlocalImplementation:\n  lightMode:\n    enabled: true\n    maxFiles: 10\n    maxLines: 500\n";
const HEAD_DEVLOOPS_UNCHANGED = BASE_DEVLOOPS;

test("a .devloops maxFiles/maxLines change without ADR or waiver blocks (add direction)", () => {
  const r = computeAdrTripwire({
    nameStatusOutput: ns(["A\t" + DEVLOOPS_CONFIG_PATH]),
    baseContents: {},
    headContents: { [DEVLOOPS_CONFIG_PATH]: HEAD_DEVLOOPS_LOOSENED },
    prBody: "",
  });
  assert.equal(r.outcome, "block");
  assert.ok(r.triggers.some((t) => t.type === "devloops-proportionality" && t.path === DEVLOOPS_CONFIG_PATH));
});

test("a .devloops maxFiles/maxLines change without ADR or waiver blocks (modify direction)", () => {
  const r = computeAdrTripwire({
    nameStatusOutput: ns(["M\t" + DEVLOOPS_CONFIG_PATH]),
    baseContents: { [DEVLOOPS_CONFIG_PATH]: BASE_DEVLOOPS },
    headContents: { [DEVLOOPS_CONFIG_PATH]: HEAD_DEVLOOPS_LOOSENED },
    prBody: "",
  });
  assert.equal(r.outcome, "block");
  const trigger = r.triggers.find((t) => t.type === "devloops-proportionality");
  assert.ok(trigger, JSON.stringify(r.triggers));
  assert.ok(trigger.fields.includes("localImplementation.lightMode.maxFiles"));
  assert.ok(trigger.fields.includes("localImplementation.lightMode.maxLines"));
});

test("a .devloops riskPaths addition without ADR or waiver blocks", () => {
  const r = computeAdrTripwire({
    nameStatusOutput: ns(["M\t" + DEVLOOPS_CONFIG_PATH]),
    baseContents: { [DEVLOOPS_CONFIG_PATH]: BASE_DEVLOOPS },
    headContents: { [DEVLOOPS_CONFIG_PATH]: "version: 1\nlocalImplementation:\n  lightMode:\n    enabled: true\n    maxFiles: 2\n    maxLines: 20\n    riskPaths: [\"my-app/**\"]\n" },
    prBody: "",
  });
  assert.equal(r.outcome, "block");
  const trigger = r.triggers.find((t) => t.type === "devloops-proportionality");
  assert.deepEqual(trigger.fields, ["localImplementation.lightMode.riskPaths"]);
});

test("a .devloops gates.fanout.sizeTiers add, change and removal each trip the proportionality tripwire (issue 3166)", () => {
  const tiers = (loc) => `version: 1\ngates:\n  fanout:\n    sizeTiers:\n      - maxWholeLogicLoc: ${loc}\n        maxAnglesPerUnit: 10\n`;
  const trip = (base, head) => computeAdrTripwire({
    nameStatusOutput: ns(["M\t" + DEVLOOPS_CONFIG_PATH]),
    baseContents: { [DEVLOOPS_CONFIG_PATH]: base },
    headContents: { [DEVLOOPS_CONFIG_PATH]: head },
    prBody: "",
  });
  for (const [label, base, head] of [["add", "version: 1\n", tiers(40)], ["change", tiers(40), tiers(80)], ["remove", tiers(40), "version: 1\n"]]) {
    const r = trip(base, head);
    assert.equal(r.outcome, "block", label);
    assert.deepEqual(r.triggers.find((t) => t.type === "devloops-proportionality").fields, ["gates.fanout.sizeTiers"], label);
  }
});

test("a .devloops change to gates.size.tiers.t3, gates.draft.tiers or gates.preApproval.tiers trips the proportionality tripwire", () => {
  const cases = [
    ["gates.size.tiers.t3", "gates:\n  size:\n    tiers:\n      t3:\n        softLoc: 1000\n"],
    ["gates.draft.tiers", "gates:\n  draft:\n    tiers:\n      - name: a\n        match: { paths: [\"x/**\"] }\n        angles: [docs]\n"],
    ["gates.preApproval.tiers", "gates:\n  preApproval:\n    tiers:\n      - name: a\n        match: { paths: [\"x/**\"] }\n        angles: [docs]\n"],
  ];
  for (const [field, body] of cases) {
    const r = computeAdrTripwire({
      nameStatusOutput: ns(["M\t" + DEVLOOPS_CONFIG_PATH]),
      baseContents: { [DEVLOOPS_CONFIG_PATH]: "version: 1\n" },
      headContents: { [DEVLOOPS_CONFIG_PATH]: "version: 1\n" + body },
      prBody: "",
    });
    assert.equal(r.outcome, "block", field);
    assert.deepEqual(r.triggers.find((t) => t.type === "devloops-proportionality").fields, [field], field);
  }
});

test("an ADR record satisfies a .devloops proportionality-field change", () => {
  const r = computeAdrTripwire({
    nameStatusOutput: ns(["M\t" + DEVLOOPS_CONFIG_PATH, "A\t" + ADR_FILE]),
    baseContents: { [DEVLOOPS_CONFIG_PATH]: BASE_DEVLOOPS },
    headContents: { [DEVLOOPS_CONFIG_PATH]: HEAD_DEVLOOPS_LOOSENED },
    prBody: "",
  });
  assert.equal(r.outcome, "pass");
  assert.equal(r.satisfiedBy, "adr");
});

test("a waiver marker with a reason satisfies a .devloops proportionality-field change", () => {
  const r = computeAdrTripwire({
    nameStatusOutput: ns(["M\t" + DEVLOOPS_CONFIG_PATH]),
    baseContents: { [DEVLOOPS_CONFIG_PATH]: BASE_DEVLOOPS },
    headContents: { [DEVLOOPS_CONFIG_PATH]: HEAD_DEVLOOPS_LOOSENED },
    prBody: "adr-tripwire:allow deliberately widening the micro-PR cap for this repo",
  });
  assert.equal(r.outcome, "pass");
  assert.equal(r.satisfiedBy, "waiver");
});

// loadDevLoopConfig also honors the .devloops.yaml/.yml/.json variants
// (config.mjs's own probe order) — a proportionality-field change authored in
// one of those must trip the SAME trigger as the bare `.devloops` filename,
// or a repo could bypass the ADR requirement just by picking a different
// extension.
for (const variant of [".devloops.yaml", ".devloops.yml", ".devloops.json"]) {
  test(`a ${variant} maxFiles/maxLines change without ADR or waiver blocks (config-source family)`, () => {
    const r = computeAdrTripwire({
      nameStatusOutput: ns(["M\t" + variant]),
      baseContents: { [variant]: BASE_DEVLOOPS },
      headContents: { [variant]: HEAD_DEVLOOPS_LOOSENED },
      prBody: "",
    });
    assert.equal(r.outcome, "block");
    const trigger = r.triggers.find((t) => t.type === "devloops-proportionality");
    assert.ok(trigger, JSON.stringify(r.triggers));
    assert.equal(trigger.path, variant);
  });
}

test("a .devloops touch with NO proportionality-field change does not trip the tripwire", () => {
  const r = computeAdrTripwire({
    nameStatusOutput: ns(["M\t" + DEVLOOPS_CONFIG_PATH]),
    baseContents: { [DEVLOOPS_CONFIG_PATH]: BASE_DEVLOOPS },
    headContents: { [DEVLOOPS_CONFIG_PATH]: HEAD_DEVLOOPS_UNCHANGED + "\nqueue:\n  maxParallel: 5\n" },
    prBody: "",
  });
  assert.equal(r.outcome, "pass");
  assert.deepEqual(r.triggers, []);
});

test("a .devloops deletion that drops a configured cap is a proportionality change (removal direction)", () => {
  const r = computeAdrTripwire({
    nameStatusOutput: ns(["D\t" + DEVLOOPS_CONFIG_PATH]),
    baseContents: { [DEVLOOPS_CONFIG_PATH]: BASE_DEVLOOPS },
    headContents: {},
    prBody: "",
  });
  assert.equal(r.outcome, "block");
  assert.ok(r.triggers.some((t) => t.type === "devloops-proportionality"));
});

test("a changed .devloops with unparsable YAML fails closed (unresolvable-devloops-scan)", () => {
  const r = computeAdrTripwire({
    nameStatusOutput: ns(["M\t" + DEVLOOPS_CONFIG_PATH]),
    baseContents: { [DEVLOOPS_CONFIG_PATH]: BASE_DEVLOOPS },
    headContents: { [DEVLOOPS_CONFIG_PATH]: "version: 1\n  : this is not valid yaml: [" },
    prBody: "",
  });
  assert.equal(r.outcome, "block");
  assert.ok(r.triggers.some((t) => t.type === "unresolvable-devloops-scan"));
});

test("rule-modality reversal MUST→SHOULD and SHOULD→MUST both block (AC 1)", () => {
  const reversed = computeAdrTripwire({
    nameStatusOutput: ns(["M\t" + CONTRACT_DOC]),
    baseContents: { [CONTRACT_DOC]: BASE_CONTRACT },
    headContents: { [CONTRACT_DOC]: HEAD_CONTRACT_REVERSED },
    prBody: "",
  });
  assert.equal(reversed.outcome, "block");
  assert.ok(reversed.triggers.some((t) => t.type === "rule-modality-reversal" && t.ruleId === "ADR-SOFT-HINT" && t.from === "should" && t.to === "must"));

  const loosened = computeAdrTripwire({
    nameStatusOutput: ns(["M\t" + CONTRACT_DOC]),
    baseContents: { [CONTRACT_DOC]: HEAD_CONTRACT_REVERSED },
    headContents: { [CONTRACT_DOC]: BASE_CONTRACT },
    prBody: "",
  });
  assert.equal(loosened.outcome, "block");
  assert.ok(loosened.triggers.some((t) => t.type === "rule-modality-reversal" && t.ruleId === "ADR-SOFT-HINT" && t.from === "must" && t.to === "should"));
});

test("changed rule-bearing doc with unresolvable base+head content fails closed", () => {
  const r = computeAdrTripwire({
    nameStatusOutput: ns(["M\t" + CONTRACT_DOC]),
    baseContents: {},
    headContents: {},
    prBody: "",
  });
  assert.equal(r.outcome, "block");
  assert.ok(r.triggers.some((t) => t.type === "unresolvable-rule-scan" && t.path === CONTRACT_DOC));
});

test("waiver marker without a reason is invalid — still blocks", () => {
  const r = computeAdrTripwire({
    nameStatusOutput: ns(["M\t" + GATE_CONFIG]),
    baseContents: {},
    headContents: {},
    prBody: "Some body\nadr-tripwire:allow\nmore",
  });
  assert.equal(r.outcome, "block");
  assert.equal(r.waiver.valid, false);
});

// ---------------------------------------------------------------------------
// Satisfaction paths (issue AC 2)
// ---------------------------------------------------------------------------

test("waiver marker with a reason passes a gate-config touch and records the reason", () => {
  const r = computeAdrTripwire({
    nameStatusOutput: ns(["M\t" + GATE_CONFIG]),
    baseContents: {},
    headContents: {},
    prBody: "Body text.\nadr-tripwire:allow deliberate advisory-only tweak\nEnd.",
  });
  assert.equal(r.outcome, "pass");
  assert.equal(r.satisfiedBy, "waiver");
  assert.equal(r.waiver.reason, "deliberate advisory-only tweak");
});

test("waiver with reason passes a gate-config touch", () => {
  const r = computeAdrTripwire({
    nameStatusOutput: ns(["M\t" + GATE_CONFIG]),
    baseContents: {},
    headContents: {},
    prBody: "adr-tripwire:allow gate threshold re-tune recorded in issue #1867",
  });
  assert.equal(r.outcome, "pass");
  assert.equal(r.satisfiedBy, "waiver");
});

test("adding an ADR file satisfies a decision-shaped touch", () => {
  const r = computeAdrTripwire({
    nameStatusOutput: ns(["M\t" + GATE_CONFIG, "A\t" + ADR_FILE]),
    baseContents: {},
    headContents: {},
    prBody: "",
  });
  assert.equal(r.outcome, "pass");
  assert.equal(r.satisfiedBy, "adr");
  assert.deepEqual(r.adrFiles, [ADR_FILE]);
});

test("updating an existing ADR file also satisfies", () => {
  const r = computeAdrTripwire({
    nameStatusOutput: ns(["M\t" + GATE_CONFIG, "M\tdocs/decisions/0051-net-reduction-disposition-policy.md"]),
    baseContents: {},
    headContents: {},
    prBody: "",
  });
  assert.equal(r.outcome, "pass");
  assert.equal(r.satisfiedBy, "adr");
});

// ---------------------------------------------------------------------------
// No false-fail (issue AC 3)
// ---------------------------------------------------------------------------

test("code-only diff passes without ADR or waiver", () => {
  const r = computeAdrTripwire({
    nameStatusOutput: ns(["M\tsrc/foo.mjs", "A\ttest/foo.test.mjs"]),
    baseContents: {},
    headContents: {},
    prBody: "",
  });
  assert.equal(r.outcome, "pass");
  assert.equal(r.satisfiedBy, null);
  assert.deepEqual(r.triggers, []);
});

test("non-contract docs and the .claude mirror pass without ADR", () => {
  const r = computeAdrTripwire({
    nameStatusOutput: ns([
      "M\tskills/docs/decision-record-contract.md.bak",
      "M\tskills/docs/required-rules.json",
      "M\t.claude/skills/docs/decision-record-contract.md",
      "A\tdocs/phases/phase-x.md",
    ]),
    baseContents: {},
    headContents: {},
    prBody: "",
  });
  assert.equal(r.outcome, "pass");
  assert.deepEqual(r.triggers, []);
});

test("rule modality unchanged between base and head — no reversal trigger", () => {
  const DOC = "skills/docs/planning.md";
  const r = computeAdrTripwire({
    nameStatusOutput: ns(["M\t" + DOC]),
    baseContents: { [DOC]: BASE_CONTRACT },
    headContents: { [DOC]: BASE_CONTRACT.replace("advisory-first", "advisory-first (still)") },
    prBody: "",
  });
  assert.equal(r.outcome, "pass");
  assert.deepEqual(r.triggers, []);
});

test("new rule with a modality is not a reversal (no prior base modality)", () => {
  const DOC = "skills/docs/planning.md";
  const r = computeAdrTripwire({
    nameStatusOutput: ns(["M\t" + DOC]),
    baseContents: { [DOC]: BASE_CONTRACT },
    headContents: { [DOC]: BASE_CONTRACT + "\n<!-- rule: ADR-NEW-RULE -->\nNew rule MUST apply.\n" },
    prBody: "",
  });
  assert.equal(r.outcome, "pass");
  assert.deepEqual(r.triggers, []);
});

test("rules removed from a still-present rule-bearing doc is a modality reversal (round-2 medium fix)", () => {
  const DOC = "skills/docs/planning.md";
  const r = computeAdrTripwire({
    nameStatusOutput: ns(["M\t" + DOC]),
    baseContents: { [DOC]: BASE_CONTRACT },
    headContents: { [DOC]: "Rules removed entirely.\n" },
    prBody: "",
  });
  assert.equal(r.outcome, "block");
  assert.ok(r.triggers.some((t) => t.type === "rule-modality-reversal" && t.ruleId === "ADR-SOFT-HINT" && t.to === "none"));
});

test("keyword stripped from a rule (marker stays, modality gone) is a reversal (round-2 medium fix)", () => {
  const DOC = "skills/docs/planning.md";
  const head = BASE_CONTRACT.replace("| <!-- rule: ADR-SOFT-HINT --> `ADR-SOFT-HINT` | A routine choice SHOULD be recorded when convenient. |", "| <!-- rule: ADR-SOFT-HINT --> `ADR-SOFT-HINT` | A routine choice is recorded when convenient. |");
  const r = computeAdrTripwire({
    nameStatusOutput: ns(["M\t" + DOC]),
    baseContents: { [DOC]: BASE_CONTRACT },
    headContents: { [DOC]: head },
    prBody: "",
  });
  assert.equal(r.outcome, "block");
  assert.ok(r.triggers.some((t) => t.type === "rule-modality-reversal" && t.ruleId === "ADR-SOFT-HINT" && t.to === "none"));
});

test("a deleted ADR record row never satisfies the tripwire (round-2 medium fix)", () => {
  const r = computeAdrTripwire({
    nameStatusOutput: ns(["M\t" + GATE_CONFIG, "D\tdocs/decisions/0051-net-reduction-disposition-policy.md"]),
    baseContents: {},
    headContents: {},
    prBody: "",
  });
  assert.equal(r.outcome, "block");
  assert.deepEqual(r.adrFiles, []);
  assert.ok(r.reasons.length > 0);
});

test("waiver marker buried mid-sentence does not waive (round-2 medium fix — line-anchored)", () => {
  const r = computeAdrTripwire({
    nameStatusOutput: ns(["M\t" + GATE_CONFIG]),
    baseContents: {},
    headContents: {},
    prBody: "This PR does not need adr-tripwire:allow because the change is minor.",
  });
  assert.equal(r.outcome, "block");
  assert.equal(r.waiver.valid, false);
});

test("gate-config rename-out trips via origPath (round-2 low fix)", () => {
  const r = computeAdrTripwire({
    nameStatusOutput: ns(["R100\tpackages/core/src/config/extension-defaults.yaml\tpackages/core/src/config/gate-defaults.yaml"]),
    baseContents: {},
    headContents: {},
    prBody: "",
  });
  assert.equal(r.outcome, "block");
  assert.ok(r.triggers.some((t) => t.type === "gate-config"));
});

test("parseNameStatus: C-quoted tab path is unquoted, not truncated", () => {
  const files = parseNameStatus('M\t"skills/docs/we\\tird-contract.md"\n');
  assert.deepEqual(files, [{ status: "M", path: "skills/docs/we\tird-contract.md", origPath: null }]);
});

test("unquoteGitPath: plain paths pass through, octal and quote escapes decode", () => {
  assert.equal(unquoteGitPath("skills/docs/plain-contract.md"), "skills/docs/plain-contract.md");
  assert.equal(unquoteGitPath(String.raw`"skills/docs/\303\251-contract.md"`), "skills/docs/\u00e9-contract.md");
  assert.equal(unquoteGitPath('"skills/docs/a\\"b-contract.md"'), 'skills/docs/a"b-contract.md');
});

test("a rename out of the contract surface yields no trigger (issue 3782)", () => {
  const r = computeAdrTripwire({
    nameStatusOutput: ns(["R100\tskills/docs/old-contract.md\tskills/docs/old.md"]),
    baseContents: { "skills/docs/old-contract.md": "# Prose only\n" },
    headContents: { "skills/docs/old.md": "# Prose only\n" },
    prBody: "",
  });
  assert.equal(r.outcome, "pass");
  assert.deepEqual(r.triggers, []);
});

test("extractRuleModalities: adjacent markers without blank line do not cross-inherit modality (gate-review finding L2)", () => {
  const content = "<!-- rule: R-ONE -->\n<!-- rule: R-TWO -->\nYou MUST wait.\n";
  const m = extractRuleModalities(content);
  assert.equal(m.get("R-ONE"), null);
  assert.equal(m.get("R-TWO"), "must");
});

test("one-side-unreadable rule-bearing doc fails closed (base readable, head absent)", () => {
  const r = computeAdrTripwire({
    nameStatusOutput: ns(["M\tskills/docs/planning.md"]),
    baseContents: { "skills/docs/planning.md": BASE_CONTRACT },
    headContents: {},
    prBody: "",
  });
  assert.equal(r.outcome, "block");
  assert.ok(r.triggers.some((t) => t.type === "unresolvable-rule-scan"));
});

// ---------------------------------------------------------------------------
// Renamed contract docs
// ---------------------------------------------------------------------------

test("a renamed contract doc with unchanged rule modalities yields no trigger", () => {
  const r = computeAdrTripwire({
    nameStatusOutput: ns(["R100\told-name.md\tskills/docs/renamed-contract.md"]),
    baseContents: { "old-name.md": BASE_CONTRACT },
    headContents: { "skills/docs/renamed-contract.md": HEAD_CONTRACT_PROSE_ONLY },
    prBody: "",
  });
  assert.equal(r.outcome, "pass");
  assert.deepEqual(r.triggers, []);
});

// ---------------------------------------------------------------------------
// CLI args
// ---------------------------------------------------------------------------

test("parseCheckAdrTripwireCliArgs: requires --base, accepts --head/--pr-body-file", () => {
  const opts = parseCheckAdrTripwireCliArgs(["--base", "origin/main", "--head", "abc123", "--pr-body-file", "/tmp/body.md"]);
  assert.equal(opts.base, "origin/main");
  assert.equal(opts.head, "abc123");
  assert.equal(opts.prBodyFile, "/tmp/body.md");
  assert.throws(() => parseCheckAdrTripwireCliArgs([]));
});

// ---------------------------------------------------------------------------
// runCli: a block exits non-zero (gate-review finding M1) — fail-closed at
// the tool's own CLI surface, not just the programmatic API.
// ---------------------------------------------------------------------------

test("runCli: block outcome exits 1 and reports ok:false", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "adr-cli-block-"));
  const priorExitCode = process.exitCode;
  try {
    const fixture = path.join(tmp, "repo");
    await mkdir(path.join(fixture, "packages/core/src/config"), { recursive: true });
    execSync("git init -q -b main && git config user.email t@t && git config user.name t && echo base > base.md && git add . && git commit -qm base && git branch base", { cwd: fixture, stdio: "ignore" });
    await writeFile(path.join(fixture, "packages/core/src/config/extension-defaults.yaml"), "version: 1\n");
    execSync("git add . && git commit -qm head", { cwd: fixture, stdio: "ignore" });
    const chunks = [];
    const stdout = new Writable({ write(c, _e, cb) { chunks.push(c); cb(); } });
    const stderr = new Writable({ write(c, _e, cb) { chunks.push(c); cb(); } });
    await runCli(["--base", "base", "--head", "HEAD"], { stdout, stderr, repoRoot: fixture });
    assert.equal(process.exitCode, 1);
    const payload = JSON.parse(Buffer.concat(chunks).toString());
    assert.equal(payload.ok, false);
    assert.equal(payload.outcome, "block");
    assert.equal(payload.error, "adr_tripwire_block");
  } finally {
    process.exitCode = priorExitCode ?? 0;
    await rm(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// evaluateAdrTripwire: real git fixture, end-to-end (#1984) — proves the
// git-side wrapper actually captures .devloops content at both refs, not
// just the pure computeAdrTripwire unit tests above.
// ---------------------------------------------------------------------------

test("evaluateAdrTripwire checks the active Pi cap across sibling selection changes", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "adr-pi-"));
  const git = (command) => execSync(command, { cwd: repoRoot, timeout: 10000 });
  const defaults = ".pi/dev-loop/defaults";
  try {
    git("git init -q -b main && git config user.email t@t && git config user.name t");
    await mkdir(path.join(repoRoot, path.dirname(defaults)), { recursive: true });
    await writeFile(path.join(repoRoot, defaults + ".yaml"), '{"localImplementation":{"lightMode":{"maxFiles":3}}}');
    await writeFile(path.join(repoRoot, defaults + ".yml"), "localImplementation: {lightMode: {maxFiles: 7}}");
    git("git add . && git commit -qm base");
    for (const [from, to, changed] of [["yaml", "json", true], ["json", "yaml", true], ["yaml", "json", false]]) {
      if (!changed) {
        git("git config diff.renames false");
        await writeFile(path.join(repoRoot, defaults + ".yml"), "localImplementation: {lightMode: {maxFiles: 3}}");
        git("git commit -qam equal");
      }
      git(`git mv ${defaults}.${from} ${defaults}.${to} && git commit -qm rename`);
      const result = await evaluateAdrTripwire({ base: "HEAD^", repoRoot });
      assert.deepEqual(result.triggers.map((t) => t.fields), changed ? [["localImplementation.lightMode.maxFiles"]] : []);
    }
    await writeFile(path.join(repoRoot, defaults + ".yaml"), "{}");
    git("git add . && git commit -qm shadow");
    git(`git rm -q ${defaults}.yaml && git commit -qm restore`);
    for (const head of ["HEAD^", "HEAD"]) {
      const result = await evaluateAdrTripwire({ base: head + "^", head, repoRoot });
      assert.deepEqual(result.triggers.map((t) => t.fields), [["localImplementation.lightMode.maxFiles"]], head);
    }
    await writeFile(path.join(repoRoot, defaults + ".txt"), BASE_DEVLOOPS);
    git("git add . && git commit -qm unsupported");
    assert.deepEqual((await evaluateAdrTripwire({ base: "HEAD^", repoRoot })).triggers, []);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("evaluateAdrTripwire reads both gate prose and Pi caps from git", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "adr-config-"));
  const defaults = ".pi/dev-loop/defaults.yaml";
  try {
    execSync("git init -q -b main && git config user.email t@t && git config user.name t", { cwd: repoRoot });
    for (const file of [GATE_CONFIG, defaults]) await mkdir(path.dirname(path.join(repoRoot, file)), { recursive: true });
    await writeFile(path.join(repoRoot, GATE_CONFIG), "gates: {}");
    await writeFile(path.join(repoRoot, defaults), BASE_DEVLOOPS);
    execSync("git add . && git commit -qm base && git branch base", { cwd: repoRoot });
    await writeFile(path.join(repoRoot, GATE_CONFIG), "gates: {} # comment");
    await writeFile(path.join(repoRoot, defaults), HEAD_DEVLOOPS_LOOSENED);
    execSync("git add . && git commit -qm head", { cwd: repoRoot });
    const result = await evaluateAdrTripwire({ base: "base", repoRoot });
    assert.deepEqual(result.triggers.map((t) => t.type), ["devloops-proportionality"]);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("evaluateAdrTripwire (#1984): a real .devloops cap change blocks without an ADR/waiver", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "adr-devloops-"));
  try {
    const fixture = path.join(tmp, "repo");
    await mkdir(fixture, { recursive: true });
    execSync("git init -q -b main && git config user.email t@t && git config user.name t", { cwd: fixture, stdio: "ignore" });
    await writeFile(path.join(fixture, DEVLOOPS_CONFIG_PATH), BASE_DEVLOOPS);
    execSync("git add . && git commit -qm base && git branch base", { cwd: fixture, stdio: "ignore" });
    await writeFile(path.join(fixture, DEVLOOPS_CONFIG_PATH), HEAD_DEVLOOPS_LOOSENED);
    execSync("git add . && git commit -qm head", { cwd: fixture, stdio: "ignore" });
    const r = await evaluateAdrTripwire({ base: "base", head: "HEAD", repoRoot: fixture });
    assert.equal(r.outcome, "block");
    assert.ok(r.triggers.some((t) => t.type === "devloops-proportionality"));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("evaluateAdrTripwire (#1984): a real .devloops.yaml cap change blocks without an ADR/waiver (config-source family)", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "adr-devloops-yaml-"));
  try {
    const fixture = path.join(tmp, "repo");
    await mkdir(fixture, { recursive: true });
    execSync("git init -q -b main && git config user.email t@t && git config user.name t", { cwd: fixture, stdio: "ignore" });
    await writeFile(path.join(fixture, ".devloops.yaml"), BASE_DEVLOOPS);
    execSync("git add . && git commit -qm base && git branch base", { cwd: fixture, stdio: "ignore" });
    await writeFile(path.join(fixture, ".devloops.yaml"), HEAD_DEVLOOPS_LOOSENED);
    execSync("git add . && git commit -qm head", { cwd: fixture, stdio: "ignore" });
    const r = await evaluateAdrTripwire({ base: "base", head: "HEAD", repoRoot: fixture });
    assert.equal(r.outcome, "block");
    assert.ok(r.triggers.some((t) => t.type === "devloops-proportionality" && t.path === ".devloops.yaml"));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// evaluateAdrTripwire: the env argument reaches git subprocesses.
// GIT_DIR/GIT_WORK_TREE dir overrides are stripped, so a poisoned
// inherited env cannot redirect the scan.
// ---------------------------------------------------------------------------

test("evaluateAdrTripwire honors env injection and strips GIT_DIR/GIT_WORK_TREE", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "adr-env-"));
  try {
    const fixture = path.join(tmp, "repo");
    await mkdir(path.join(fixture, "skills/docs"), { recursive: true });
    execSync("git init -q -b main && git config user.email t@t && git config user.name t && echo base > base.md && git add . && git commit -qm base && git branch base", { cwd: fixture, stdio: "ignore" });
    await writeFile(path.join(fixture, "skills/docs/plain.md"), "# Plain doc\n\nNo rules.\n");
    execSync("git add . && git commit -qm head", { cwd: fixture, stdio: "ignore" });
    const poisoned = { ...process.env, GIT_DIR: "/nonexistent", GIT_WORK_TREE: "/nonexistent" };
    const r = await evaluateAdrTripwire({ base: "base", head: "HEAD", repoRoot: fixture, env: poisoned });
    assert.equal(r.ok, true);
    assert.equal(r.outcome, "pass");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("round-3 fixes: rule-bearing doc renamed OUT of skills/docs still scans (origPath guard)", () => {
  const r = computeAdrTripwire({
    nameStatusOutput: ns(["R100\tskills/docs/planning.md\tdocs/planning.md"]),
    baseContents: { "skills/docs/planning.md": BASE_CONTRACT },
    headContents: { "docs/planning.md": BASE_CONTRACT.replace("MUST be persisted", "SHOULD be persisted") },
    prBody: "",
  });
  assert.equal(r.outcome, "block");
  assert.ok(r.triggers.some((t) => t.type === "rule-modality-reversal" && t.ruleId === "ADR-WORTHY-PERSIST"));
});

test("round-3 low fix: the reserved 0000-template row never satisfies the tripwire", () => {
  const r = computeAdrTripwire({
    nameStatusOutput: ns(["M\t" + GATE_CONFIG, "A\tdocs/decisions/0000-template.md"]),
    baseContents: {},
    headContents: {},
    prBody: "",
  });
  assert.equal(r.outcome, "block");
  assert.deepEqual(r.adrFiles, []);
});

// ---------------------------------------------------------------------------
// decisions.triggerPaths
// ---------------------------------------------------------------------------

const triggerConfig = (...globs) => `version: 1\ndecisions:\n  triggerPaths: ${JSON.stringify(globs)}\n`;
const runTriggerPaths = ({ rows, base, head = triggerConfig("infra/**"), prBody }) => computeAdrTripwire({
  nameStatusOutput: ns(rows),
  baseContents: base === undefined ? {} : { [DEVLOOPS_CONFIG_PATH]: base },
  headContents: { [DEVLOOPS_CONFIG_PATH]: head },
  prBody,
});

test("a path matching decisions.triggerPaths blocks; a record or a waiver clears it; other paths pass", () => {
  const rows = [["M", "infra/main.tf"]];
  const blocked = runTriggerPaths({ rows });
  assert.equal(blocked.outcome, "block");
  assert.deepEqual(blocked.triggers, [{ type: "adr-trigger-path", path: "infra/main.tf", glob: "infra/**" }]);
  assert.match(blocked.reasons[0], /infra\/main\.tf: matches decisions\.triggerPaths glob infra\/\*\*/u);
  assert.equal(runTriggerPaths({ rows: [...rows, ["A", "docs/decisions/0042-infra.md"]] }).satisfiedBy, "adr");
  assert.equal(runTriggerPaths({ rows, prBody: "adr-tripwire:allow infra rename only" }).satisfiedBy, "waiver");
  assert.deepEqual(runTriggerPaths({ rows: [["M", "src/app.js"]] }).triggers, []);
});

test("a renamed-away or deleted file counts by its old path, and a renamed-in file by its new path", () => {
  for (const [row, matched] of [
    [["R100", "infra/a.tf", "legacy/a.tf"], "infra/a.tf"],
    [["R100", "legacy/a.tf", "infra/a.tf"], "infra/a.tf"],
    [["D", "infra/b.tf"], "infra/b.tf"],
  ]) {
    assert.deepEqual(runTriggerPaths({ rows: [row] }).triggers, [{ type: "adr-trigger-path", path: matched, glob: "infra/**" }]);
  }
});

test("a glob added by the PR trips on the PR's own matching path and is no removal", () => {
  const r = runTriggerPaths({ rows: [["M", ".devloops"], ["M", "infra/main.tf"]], base: "version: 1\n" });
  assert.deepEqual(r.triggers.map((t) => t.type), ["adr-trigger-path"]);
  const widened = runTriggerPaths({ rows: [["M", ".devloops"]], base: triggerConfig("infra/**"), head: triggerConfig("infra/**", "api/**") });
  assert.deepEqual(widened.triggers, []);
});

test("a removed glob trips adr-trigger-paths-removed, including a dropped key, a wrong-shape list and an unparseable head", () => {
  const rows = [["M", ".devloops"], ["M", "infra/main.tf"]];
  const removed = (head) => runTriggerPaths({ rows, base: triggerConfig("infra/**", "api/**"), head }).triggers
    .filter((t) => t.type === "adr-trigger-paths-removed");
  assert.deepEqual(removed(triggerConfig("infra/**")), [{ type: "adr-trigger-paths-removed", path: ".devloops", globs: ["api/**"] }]);
  const dropped = runTriggerPaths({ rows, base: triggerConfig("infra/**"), head: "version: 1\n" });
  assert.deepEqual(dropped.triggers, [{ type: "adr-trigger-paths-removed", path: ".devloops", globs: ["infra/**"] }]);
  assert.match(dropped.reasons[0], /glob\(s\) removed \(infra\/\*\*\)/u);
  for (const head of ["version: 1\ndecisions:\n  triggerPaths: infra/**\n", "version: 1\ndecisions:\n  triggerPaths: [\"infra/**\", 3]\n", "["]) {
    assert.deepEqual(removed(head)[0].globs, ["infra/**", "api/**"]);
  }
});

test("without a readable decisions.triggerPaths list no path trips", () => {
  for (const head of ["version: 1\n", "version: 1\ndecisions:\n  triggerPaths: []\n", "version: 1\ndecisions:\n  triggerPaths: [\"\"]\n", "["]) {
    assert.deepEqual(runTriggerPaths({ rows: [["M", "infra/main.tf"]], head }).triggers, []);
  }
});

test("evaluateAdrTripwire reads triggerPaths from the head family file when the diff leaves it unchanged", async () => {
  for (const name of [".devloops", ".devloops.yaml"]) {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "adr-triggerpaths-"));
    try {
      const run = (c) => execSync(c, { cwd: tmp, stdio: "ignore" });
      run("git init -q -b main && git config user.email t@t && git config user.name t");
      await writeFile(path.join(tmp, name), triggerConfig("infra/**"));
      run("git add . && git commit -qm base && git branch base");
      await mkdir(path.join(tmp, "infra"));
      await writeFile(path.join(tmp, "infra/main.tf"), "x\n");
      run("git add . && git commit -qm head");
      const r = await evaluateAdrTripwire({ base: "base", repoRoot: tmp });
      assert.equal(r.outcome, "block");
      assert.deepEqual(r.triggers, [{ type: "adr-trigger-path", path: "infra/main.tf", glob: "infra/**" }]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }
});

test("a .devloops directory at head does not hide the .devloops.yaml trigger list", async () => {
  // The edited variant also runs the sibling loop, which reads every family name.
  for (const edit of [null, `${triggerConfig("infra/**")}# note\n`]) {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "adr-triggerdir-"));
    try {
      const run = (c) => execSync(c, { cwd: tmp, stdio: "ignore" });
      run("git init -q -b main && git config user.email t@t && git config user.name t");
      await writeFile(path.join(tmp, ".devloops.yaml"), triggerConfig("infra/**"));
      run("git add . && git commit -qm base && git branch base");
      await mkdir(path.join(tmp, ".devloops"));
      await writeFile(path.join(tmp, ".devloops/README"), "x\n");
      if (edit) await writeFile(path.join(tmp, ".devloops.yaml"), edit);
      await mkdir(path.join(tmp, "infra"));
      await writeFile(path.join(tmp, "infra/main.tf"), "x\n");
      run("git add . && git commit -qm head");
      const r = await evaluateAdrTripwire({ base: "base", repoRoot: tmp });
      assert.equal(r.outcome, "block");
      assert.deepEqual(r.triggers, [{ type: "adr-trigger-path", path: "infra/main.tf", glob: "infra/**" }]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }
});

test("round-3 medium fix: CLI usage error exits 2", () => {
  const { execFileSync } = require("node:child_process");
  let code = null;
  try {
    execFileSync((Bun.which("node") ?? "node"), [path.resolve("scripts/loop/check-adr-tripwire.mjs"), "--bogus"], { stdio: "ignore", env: { ...process.env } });
  } catch (e) {
    code = e.status;
  }
  assert.equal(code, 2);
});

test("round-4 low fix: a bare marker earlier in the body invalidates a later valid marker", () => {
  const r = computeAdrTripwire({
    nameStatusOutput: ns(["M\t" + GATE_CONFIG]),
    baseContents: {},
    headContents: {},
    prBody: "adr-tripwire:allow\nadr-tripwire:allow real reason here",
  });
  assert.equal(r.outcome, "block");
  assert.equal(r.waiver.requested, true);
  assert.equal(r.waiver.valid, false);
});

test("round-5 fix pinned: same-line following marker bounds the modality window", () => {
  // First rule lost its keyword; a same-line later marker carries MUST. The
  // window bound must stop R-ONE's scan at the next marker so R-ONE stays
  // null (no reversal) instead of inheriting R-TWO's must.
  const content = "| <!-- rule: R-ONE --> `R-ONE` | Obligation text removed entirely. | <!-- rule: R-TWO --> `R-TWO` | You MUST comply. |\n";
  const m = extractRuleModalities(content);
  assert.equal(m.get("R-ONE"), null);
  assert.equal(m.get("R-TWO"), "must");
});

// ---------------------------------------------------------------------------
// ADR-TRIPWIRE-STANDING-WAIVER: head-pinned standing lines and the
// standingAuthorizations policy trigger
// ---------------------------------------------------------------------------

const HEAD_A = "a".repeat(40);
const standingLine = (head) => `adr-tripwire:allow standing-authorization head=${head} issue=7 granted-by=operator expires=2026-12-01 paths=${CONTRACT_DOC}`;

test("a hand-written adr-tripwire:allow <reason> line waives a gate-config touch", () => {
  const r = computeAdrTripwire({
    nameStatusOutput: ns(["M\t" + GATE_CONFIG]),
    baseContents: {},
    headContents: {},
    prBody: "adr-tripwire:allow operator reviewed this gate edit\n",
  });
  assert.equal(r.outcome, "pass");
  assert.equal(r.satisfiedBy, "waiver");
  assert.deepEqual(r.waiver, { requested: true, valid: true, reason: "operator reviewed this gate edit" });
});

const POLICY_HEAD = "version: 1\nstandingAuthorizations:\n  adrTripwireWaiver:\n    grantedBy: operator\n    grantedAt: '2026-10-01'\n    expires: '2026-12-01'\n    reason: contract edits\n";
const policyChange = (prBody, adr) => computeAdrTripwire({
  nameStatusOutput: ns(["M\t" + DEVLOOPS_CONFIG_PATH, ...(adr ? ["A\t" + ADR_FILE] : [])]),
  baseContents: { [DEVLOOPS_CONFIG_PATH]: "version: 1\n" },
  headContents: { [DEVLOOPS_CONFIG_PATH]: POLICY_HEAD },
  prBody,
});

test("a standingAuthorizations change is a trigger only a decision record satisfies", () => {
  const blocked = policyChange("adr-tripwire:allow operator waiver\n", false);
  assert.equal(blocked.outcome, "block");
  assert.ok(blocked.triggers.some((t) => t.type === "standing-authorizations-change"));
  assert.equal(policyChange(`${standingLine(HEAD_A)}\n`, false).outcome, "block");
  const satisfied = policyChange("", true);
  assert.equal(satisfied.outcome, "pass");
  assert.equal(satisfied.satisfiedBy, "adr");
});

test("a .devloops change that leaves the standingAuthorizations block untouched does not trigger the policy gate", () => {
  const r = computeAdrTripwire({
    nameStatusOutput: ns(["M\t" + DEVLOOPS_CONFIG_PATH]),
    baseContents: { [DEVLOOPS_CONFIG_PATH]: POLICY_HEAD },
    headContents: { [DEVLOOPS_CONFIG_PATH]: POLICY_HEAD + "autonomy:\n  humanMergeOnly: true\n" },
    prBody: "",
  });
  assert.equal(r.outcome, "pass");
  assert.deepEqual(r.triggers, []);
});

test("deleting a shadowing .devloops that exposes a shadowed standingAuthorizations record is a policy trigger", () => {
  const r = computeAdrTripwire({
    nameStatusOutput: ns(["D\t" + DEVLOOPS_CONFIG_PATH]),
    baseContents: { [DEVLOOPS_CONFIG_PATH]: "version: 1\n", ".devloops.yaml": POLICY_HEAD },
    headContents: { ".devloops.yaml": POLICY_HEAD },
    prBody: "",
  });
  assert.equal(r.outcome, "block");
  assert.ok(r.triggers.some((t) => t.type === "standing-authorizations-change"));
});

test("evaluateAdrTripwire: a real key-less .devloops shadowing an unchanged .devloops.yaml with a standingAuthorizations block is a policy trigger", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "adr-policy-shadow-"));
  try {
    const fixture = path.join(tmp, "repo");
    await mkdir(fixture, { recursive: true });
    execSync("git init -q -b main && git config user.email t@t && git config user.name t", { cwd: fixture, stdio: "ignore" });
    await writeFile(path.join(fixture, ".devloops.yaml"), POLICY_HEAD);
    execSync("git add . && git commit -qm base && git branch base", { cwd: fixture, stdio: "ignore" });
    await writeFile(path.join(fixture, DEVLOOPS_CONFIG_PATH), "version: 1\n");
    execSync("git add . && git commit -qm head", { cwd: fixture, stdio: "ignore" });
    const r = await evaluateAdrTripwire({ base: "base", head: "HEAD", repoRoot: fixture });
    assert.equal(r.outcome, "block");
    assert.ok(r.triggers.some((t) => t.type === "standing-authorizations-change"));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("evaluateAdrTripwire: base contents are read at the merge base, not the base tip", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "adr-mergebase-"));
  try {
    const run = (c) => execSync(c, { cwd: tmp, stdio: "ignore" });
    run("git init -q -b main && git config user.email t@t && git config user.name t");
    await writeFile(path.join(tmp, DEVLOOPS_CONFIG_PATH), "version: 1\n");
    run("git add . && git commit -qm base && git checkout -qb feature");
    await writeFile(path.join(tmp, DEVLOOPS_CONFIG_PATH), "version: 1\nautonomy: x\n");
    run("git add . && git commit -qm head && git checkout -q main");
    await writeFile(path.join(tmp, DEVLOOPS_CONFIG_PATH), POLICY_HEAD);
    run("git add . && git commit -qm grant && git checkout -q feature");
    const r = await evaluateAdrTripwire({ base: "main", head: "feature", repoRoot: tmp });
    // Read at the base tip, the head would drop the granted record and trip the policy trigger.
    assert.equal(r.outcome, "pass");
    assert.deepEqual(r.triggers, []);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
