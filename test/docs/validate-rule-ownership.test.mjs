import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";

import {
  collectRuntimeCitations,
  detectDeadAllowlistEntries,
  detectDuplicateImperativeSentences,
  detectModalityConflicts,
  detectNearDuplicates,
  extractImperativeSentences,
  extractTermDefinitions,
  extractTermUses,
  isImperativeSentence,
  isRefusalPathCitation,
  isRuntimeSourceFile,
  validateRuleOwnership,
} from "../../scripts/docs/validate-rule-ownership.mts";
import {
  extractRuleDefinitions,
  extractRuleReferences,
  findEmbeddedRuleBodies,
  FORWARD_RULE_REFERENCES,
  normalizeRuleEntry,
  ruleOwnerIndex,
} from "../../scripts/lib/rule-text.mts";

async function fixture(files, requiredRules = [], optOutRules = []) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-rule-ownership-"));
  await mkdir(path.join(dir, "skills", "docs"), { recursive: true });
  await writeFile(path.join(dir, "skills", "docs", "required-rules.json"), JSON.stringify({ requiredRules, optOutRules }, null, 2), "utf8");
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, `${content}\n`, "utf8");
  }
  return dir;
}

test("extractRuleDefinitions skips heading and HTML comment lines when taking the rule text (issue 3092)", () => {
  const [def] = extractRuleDefinitions("<!-- rule: TEST-RULE-002 -->\n<!-- note -->\n## Heading\n\nThe tool MUST pass.\n", "doc.md");
  assert.equal(def.body, "The tool MUST pass.");
});

test("extractRuleDefinitions drops a multi-line HTML comment and a table-row closing pipe (issue 3092)", () => {
  const [a] = extractRuleDefinitions("<!-- rule: TEST-RULE-003 -->\n<!-- first line\nsecond line -->\nThe tool MUST pass.\n", "doc.md");
  assert.equal(a.body, "The tool MUST pass.");
  const [b] = extractRuleDefinitions("| <!-- rule: TEST-RULE-004 --> `TEST-RULE-004` | The tool MUST pass. |", "doc.md");
  assert.equal(b.body, "The tool MUST pass.");
});

test("extractRuleDefinitions reads rule markers", () => {
  const defs = extractRuleDefinitions("| <!-- rule: TEST-RULE-001 --> `TEST-RULE-001` | The tool MUST pass. |", "doc.md");
  assert.deepEqual(defs.map((d) => d.id), ["TEST-RULE-001"]);
  assert.match(defs[0].body, /MUST pass/);
});

test("GATE-EXEC-ROUND-CAP-NO-DECLINE-RESOLVE is defined exactly once in the gate contract", async () => {
  const doc = path.join(import.meta.dir, "..", "..", "skills", "docs", "gate-review-sub-loop-contract.md");
  const defs = extractRuleDefinitions(await readFile(doc, "utf8"), doc);
  assert.equal(defs.filter((d) => d.id === "GATE-EXEC-ROUND-CAP-NO-DECLINE-RESOLVE").length, 1);
});

test("extractRuleReferences reads comment refs and markdown ID links", () => {
  const refs = extractRuleReferences("<!-- rule-ref: TEST-RULE-001 --> see [TEST-RULE-002](x.md)", "doc.md");
  assert.deepEqual(refs.map((r) => r.id), ["TEST-RULE-001", "TEST-RULE-002"]);
});

test("term definitions and uses are detected in annotated docs", () => {
  const content = "<!-- term: state:blocked --> `blocked` means blocked.\n<!-- rule: TEST-RULE-001 --> `TEST-RULE-001` | The loop MUST stop at `waiting_for_review`. |";
  assert.deepEqual(extractTermDefinitions(content, "doc.md").map((t) => t.key), ["state:blocked"]);
  assert.deepEqual(extractTermUses(content, "doc.md").map((u) => u.token), ["waiting_for_review"]);
});

test("validateRuleOwnership fails duplicate rule definition", async () => {
  const dir = await fixture({
    "skills/docs/a.md": "<!-- rule: TEST-RULE-001 --> The loop MUST pass.",
    "skills/docs/b.md": "<!-- rule: TEST-RULE-001 --> The loop MUST pass again.",
  }, ["TEST-RULE-001"]);
  try {
    const result = await validateRuleOwnership(dir);
    assert.equal(result.ok, false);
    assert.equal(result.errors[0].kind, "duplicate_rule_definition");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("validateRuleOwnership fails unresolved reference", async () => {
  const dir = await fixture({
    "skills/docs/a.md": "<!-- rule-ref: MISSING-RULE-001 -->",
  });
  try {
    const result = await validateRuleOwnership(dir);
    assert.equal(result.ok, false);
    assert.equal(result.errors[0].kind, "unresolved_rule_reference");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("FORWARD_RULE_REFERENCES is empty", () => {
  assert.deepEqual([...FORWARD_RULE_REFERENCES], []);
});

test("validateRuleOwnership fails every undefined cited ID", async () => {
  const dir = await fixture({
    "skills/docs/a.md": "Cite <!-- rule-ref: GATE-EXEC-HARNESS-JOIN --> and [OTHER-UNDEFINED-RULE](x.md).",
  });
  try {
    const result = await validateRuleOwnership(dir);
    assert.equal(result.ok, false);
    assert.deepEqual(
      result.errors.filter((e) => e.kind !== "dead_allowlist_entry").map((e) => `${e.kind}:${e.id}`),
      ["unresolved_rule_reference:GATE-EXEC-HARNESS-JOIN", "unresolved_rule_reference:OTHER-UNDEFINED-RULE"],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("findEmbeddedRuleBodies finds a pasted rule body and ignores an ID-only citation", () => {
  const sources = [{
    file: "skills/docs/worktree-guidance.md",
    content: "| <!-- rule: TEST-FILE-OPS --> `TEST-FILE-OPS` | Agents MUST copy, move and delete with non-interactive forced commands so aliased shells never hang. |",
  }];
  const citing = "Editing workers: see `TEST-FILE-OPS`.";
  assert.deepEqual(findEmbeddedRuleBodies(citing, sources), []);
  // Negative fixture: one pasted rule body, re-punctuated and with a softened modal.
  const pasted = "Editing workers: agents should copy, move, and delete with non-interactive forced commands, so aliased shells never hang.";
  const found = findEmbeddedRuleBodies(pasted, sources);
  assert.deepEqual(found.map((d) => [d.id, d.file]), [["TEST-FILE-OPS", "skills/docs/worktree-guidance.md"]]);
});

test("validateRuleOwnership fails missing manifest rule", async () => {
  const dir = await fixture({}, ["TEST-RULE-001"]);
  try {
    const result = await validateRuleOwnership(dir);
    assert.equal(result.ok, false);
    assert.equal(result.errors[0].kind, "required_rule_missing");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("validateRuleOwnership fails unregistered_rule for a rule defined but absent from the manifest", async () => {
  const dir = await fixture({
    "skills/docs/a.md": "<!-- rule: TEST-RULE-001 --> `TEST-RULE-001` | The loop MUST pass. |",
  }, []);
  try {
    const result = await validateRuleOwnership(dir);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.kind === "unregistered_rule" && e.id === "TEST-RULE-001"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("validateRuleOwnership does not flag unregistered_rule once the rule is registered", async () => {
  const dir = await fixture({
    "skills/docs/a.md": "<!-- rule: TEST-RULE-001 --> `TEST-RULE-001` | The loop MUST pass. |",
  }, ["TEST-RULE-001"]);
  try {
    const result = await validateRuleOwnership(dir);
    assert.ok(!result.errors.some((e) => e.kind === "unregistered_rule"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("validateRuleOwnership exempts a defined-but-unregistered rule listed in optOutRules", async () => {
  const dir = await fixture({
    "skills/docs/a.md": "<!-- rule: TEST-RULE-001 --> `TEST-RULE-001` | The loop MUST pass. |",
  }, [], ["TEST-RULE-001"]);
  try {
    const result = await validateRuleOwnership(dir);
    assert.ok(!result.errors.some((e) => e.kind === "unregistered_rule"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("validateRuleOwnership gates conflicting_manifest_entry when an ID is both required and opted out", async () => {
  const dir = await fixture({
    "skills/docs/a.md": "<!-- rule: TEST-RULE-001 --> `TEST-RULE-001` | The loop MUST pass. |",
  }, ["TEST-RULE-001"], ["TEST-RULE-001"]);
  try {
    const result = await validateRuleOwnership(dir);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.kind === "conflicting_manifest_entry" && e.id === "TEST-RULE-001"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("validateRuleOwnership gates dead_opt_out_entry when an opt-out names an undefined rule", async () => {
  const dir = await fixture({}, [], ["TEST-RULE-999"]);
  try {
    const result = await validateRuleOwnership(dir);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.kind === "dead_opt_out_entry" && e.id === "TEST-RULE-999"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("validateRuleOwnership fails duplicate and undefined terms", async () => {
  const dir = await fixture({
    "skills/docs/a.md": "<!-- term: state:blocked --> `blocked` means blocked.\n<!-- term: state:blocked --> duplicate.\n<!-- rule: TEST-RULE-001 --> The loop MUST stop at `waiting_for_review`.",
  }, ["TEST-RULE-001"]);
  try {
    const result = await validateRuleOwnership(dir);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.kind === "duplicate_term_definition"));
    assert.ok(result.errors.some((e) => e.kind === "undefined_term_use"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("near-duplicate and modality conflict scan helpers detect findings", () => {
  const defs = [
    { id: "A-001", body: "The agent MUST stop before merge." },
    { id: "A-002", body: "The agent MUST NOT stop before merge." },
  ];
  assert.equal(detectModalityConflicts(defs).length, 1);
  assert.equal(detectNearDuplicates([
    { id: "A-001", body: "The agent MUST stop before merge and report the gate." },
    { id: "A-002", body: "The agent SHOULD stop before merge and report the gate." },
  ]).length, 1);
});

test("modality conflict scan is order-insensitive (gating must not depend on file-walk order)", () => {
  const mustFirst = [
    { id: "A-001", body: "The agent MUST stop before merge." },
    { id: "A-002", body: "The agent SHOULD stop before merge." },
  ];
  const shouldFirst = [...mustFirst].reverse();
  assert.equal(detectModalityConflicts(mustFirst).length, 1, "MUST-then-SHOULD downgrade must be flagged");
  assert.equal(detectModalityConflicts(shouldFirst).length, 1, "SHOULD-then-MUST (reverse order) must be flagged identically");
  const threeWay = [
    { id: "B-001", body: "The loop MAY retry the request." },
    { id: "B-002", body: "The loop MUST retry the request." },
    { id: "B-003", body: "The loop MUST NOT retry the request." },
  ];
  assert.ok(detectModalityConflicts(threeWay).length >= 2, "all conflicting pairs in a subject group are reported");
});

test("modality conflict scan catches MUST NOT vs SHOULD NOT negative-pair downgrade (both orders)", () => {
  const mustNotFirst = [
    { id: "C-001", body: "The agent MUST NOT merge without a clean gate." },
    { id: "C-002", body: "The agent SHOULD NOT merge without a clean gate." },
  ];
  const shouldNotFirst = [...mustNotFirst].reverse();
  assert.equal(detectModalityConflicts(mustNotFirst).length, 1, "MUST NOT-then-SHOULD NOT downgrade must be flagged");
  assert.equal(detectModalityConflicts(shouldNotFirst).length, 1, "SHOULD NOT-then-MUST NOT (reverse order) must be flagged identically");
});

test("modality conflict scan treats SHALL/SHALL NOT as strong forms (RFC 2119 equivalence)", () => {
  assert.equal(detectModalityConflicts([
    { id: "D-001", body: "The agent SHALL stop before merge." },
    { id: "D-002", body: "The agent SHOULD stop before merge." },
  ]).length, 1, "SHALL vs SHOULD downgrade must be flagged");
  assert.equal(detectModalityConflicts([
    { id: "E-001", body: "The agent SHALL NOT merge without a clean gate." },
    { id: "E-002", body: "The agent SHOULD NOT merge without a clean gate." },
  ]).length, 1, "SHALL NOT vs SHOULD NOT downgrade must be flagged");
  assert.equal(detectModalityConflicts([
    { id: "F-001", body: "The agent SHALL stop before merge." },
    { id: "F-002", body: "The agent MUST stop before merge." },
  ]).length, 0, "two strong positive forms are not a conflict");
});

test("validateRuleOwnership gates on a modality conflict (no longer advisory)", async () => {
  const dir = await fixture({
    "skills/docs/a.md": "<!-- rule: TEST-RULE-001 --> `TEST-RULE-001` | The agent MUST stop before merge and report the gate. |",
    "skills/docs/b.md": "<!-- rule: TEST-RULE-002 --> `TEST-RULE-002` | The agent SHOULD stop before merge and report the gate. |",
  }, ["TEST-RULE-001", "TEST-RULE-002"]);
  try {
    const result = await validateRuleOwnership(dir);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.kind === "modality_conflict"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("isImperativeSentence detects must/never/do not/require", () => {
  assert.ok(isImperativeSentence("You must always run tests before every push."));
  assert.ok(isImperativeSentence("Never push directly to the main branch."));
  assert.ok(isImperativeSentence("Do not bypass the gate check mechanism."));
  assert.ok(isImperativeSentence("This step requires explicit verification."));
  assert.ok(!isImperativeSentence("This is a simple statement."));
});

test("extractImperativeSentences skips fenced code and headings", () => {
  const content = ["# Required Startup Reads", "You must read the documentation before starting.", "```", "You must also check this inside code block.", "```"].join("\n");
  const result = extractImperativeSentences(content);
  assert.equal(result.length, 1);
  assert.ok(result[0].text.includes("read the documentation"));
});

test("detectDuplicateImperativeSentences flags cross-file duplicates", () => {
  const findings = detectDuplicateImperativeSentences([
    { file: "skills/doc-a/SKILL.md", content: "You must always run tests before pushing changes to main." },
    { file: "skills/doc-b/SKILL.md", content: "You must always run tests before pushing changes to main." },
  ]);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].kind, "duplicate_imperative_sentence");
});

test("detectDuplicateImperativeSentences ignores known intentional duplicates", () => {
  const findings = detectDuplicateImperativeSentences([
    { file: "commands/loop-auto.command.md", content: "Do not pick an internal strategy name yourself." },
    { file: "commands/loop-start.command.md", content: "Do not pick an internal strategy name yourself." },
  ]);
  assert.equal(findings.length, 0);
});

test("validateRuleOwnership gates on a duplicated imperative sentence", async () => {
  const dir = await fixture({
    "skills/docs/a.md": "You must always run tests before pushing changes to main.",
    "agents/b.agent.md": "You must always run tests before pushing changes to main.",
  });
  try {
    const result = await validateRuleOwnership(dir);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.kind === "duplicate_imperative_sentence"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("detectDeadAllowlistEntries flags an allowlisted sentence absent from every file", () => {
  const allowlist = new Set(["You must never skip the required verification step here."]);
  const dead = detectDeadAllowlistEntries([
    { file: "skills/doc-a/SKILL.md", content: "Something unrelated entirely." },
  ], allowlist);
  assert.deepEqual(dead, ["You must never skip the required verification step here."]);
});

test("detectDeadAllowlistEntries flags an allowlisted sentence present in exactly one file", () => {
  const sentence = "You must never skip the required verification step here.";
  const allowlist = new Set([sentence]);
  const dead = detectDeadAllowlistEntries([
    { file: "skills/doc-a/SKILL.md", content: sentence },
  ], allowlist);
  assert.deepEqual(dead, [sentence]);
});

test("detectDeadAllowlistEntries flags an allowlisted sentence duplicated only across canonical mirror docs", () => {
  const sentence = "You must never skip the required verification step here.";
  const allowlist = new Set([sentence]);
  const dead = detectDeadAllowlistEntries([
    { file: "skills/docs/copilot-loop-operations.md", content: sentence },
    { file: "skills/docs/public-dev-loop-contract.md", content: sentence },
  ], allowlist);
  assert.deepEqual(dead, [sentence]);
});

test("detectDeadAllowlistEntries does not flag a sentence duplicated across two or more non-mirror files", () => {
  const sentence = "You must never skip the required verification step here.";
  const allowlist = new Set([sentence]);
  const dead = detectDeadAllowlistEntries([
    { file: "skills/doc-a/SKILL.md", content: sentence },
    { file: "skills/doc-b/SKILL.md", content: sentence },
  ], allowlist);
  assert.deepEqual(dead, []);
});

test("repository rule ownership fixture is valid", async () => {
  const result = await validateRuleOwnership();
  assert.equal(result.ok, true, JSON.stringify(result.errors, null, 2));
});

// --- enforcement classification + runtime-source traceability ---

// Current repo ratchet baseline: runtime-classed rules with no enforcement
// citation. Declaring a NEW runtime rule without enforcement raises this, so it
// must stay non-increasing and is pinned by this test.
//
// Enforcement credit now requires the rule ID in executable code (comments and
// .json string values are excluded) per the structural-quality.md code-comment
// convention, so the baseline reflects honest enforcement only — the round-2
// draft-gate findings (2502f95c contract-surface, 70dd2edd correctness) removed
// the previous comment-only false credits.
const UNENFORCED_RUNTIME_CEILING = 156;

test("normalizeRuleEntry defaults a legacy flat-string entry to runtime", () => {
  const flat = normalizeRuleEntry("TEST-RULE-001");
  assert.equal(flat.id, "TEST-RULE-001");
  assert.equal(flat.enforcement, "runtime");
  const obj = normalizeRuleEntry({ id: "TEST-RULE-001" });
  assert.equal(obj.id, "TEST-RULE-001");
  assert.equal(obj.enforcement, "runtime");
  assert.equal(normalizeRuleEntry({ id: "TEST-RULE-001", enforcement: "doc" }).enforcement, "doc");
  assert.equal(normalizeRuleEntry({ id: "TEST-RULE-001", enforcement: "agent", enforcementNote: "behavioral" }).enforcementNote, "behavioral");
});

test("validateRuleOwnership fails an invalid enforcement classification", async () => {
  const dir = await fixture({}, [{ id: "TEST-RULE-001", enforcement: "banana" }]);
  try {
    const result = await validateRuleOwnership(dir);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.kind === "invalid_enforcement_classification" && e.id === "TEST-RULE-001"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("validateRuleOwnership fails an agent rule with no justification", async () => {
  const dir = await fixture({
    "skills/docs/a.md": "<!-- rule: TEST-RULE-001 --> `TEST-RULE-001` | The agent MUST defer. |",
  }, [{ id: "TEST-RULE-001", enforcement: "agent" }]);
  try {
    const result = await validateRuleOwnership(dir);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.kind === "agent_enforcement_missing_justification" && e.id === "TEST-RULE-001"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("validateRuleOwnership accepts an agent rule with a justification", async () => {
  const dir = await fixture({
    "skills/docs/a.md": "<!-- rule: TEST-RULE-001 --> `TEST-RULE-001` | The agent MUST defer. |",
  }, [{ id: "TEST-RULE-001", enforcement: "agent", enforcementNote: "purely behavioral guidance" }]);
  try {
    const result = await validateRuleOwnership(dir);
    assert.ok(!result.errors.some((e) => e.kind === "agent_enforcement_missing_justification"));
    assert.ok(!result.errors.some((e) => e.kind === "invalid_enforcement_classification"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("validateRuleOwnership fails a phantom rule citation in runtime source", async () => {
  const dir = await fixture({
    "scripts/tool.mjs": "const SIGNAL = 'PHANTOM-RULE-999';",
  });
  try {
    const result = await validateRuleOwnership(dir);
    assert.equal(result.ok, false);
    const err = result.errors.find((e) => e.kind === "phantom_rule_citation" && e.id === "PHANTOM-RULE-999");
    assert.ok(err, "phantom_rule_citation must be reported");
    assert.ok(err.location.includes("scripts/tool.mjs"), `phantom location should name an example file: ${err.location}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runtime citations with 3-letter prefixes (OPS-/ADR-) are detected and credited", async () => {
  const dir = await fixture({
    "skills/docs/a.md": "<!-- rule: OPS-DRAFT-FIRST-PR --> `OPS-DRAFT-FIRST-PR` | The tool MUST ensure. |",
    "scripts/tool.mjs": "throw new Error('refusing: OPS-DRAFT-FIRST-PR')",
  }, ["OPS-DRAFT-FIRST-PR"]);
  try {
    const result = await validateRuleOwnership(dir);
    assert.deepEqual(result.enforcement, { runtimeTotal: 1, runtimeEnforced: 1, runtimeUnenforced: 0 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("shared executable test helper refusals count, while test cases and fixtures do not", async () => {
  const dir = await fixture({
    "skills/docs/a.md": "<!-- rule: TEST-RULE-001 --> The tool MUST refuse.",
    "skills/docs/b.md": "<!-- rule: TEST-RULE-002 --> The tool MUST refuse.",
    "test/_helpers.mjs": "throw new Error('TEST-RULE-001: setup failed')",
    "test/helper.test.mjs": "throw new Error('TEST-RULE-002: fixture failure')",
    "test/fixtures/_helpers.mjs": "throw new Error('TEST-RULE-002: fixture failure')",
  }, ["TEST-RULE-001", "TEST-RULE-002"]);
  try {
    const result = await validateRuleOwnership(dir);
    assert.deepEqual(result.enforcement, { runtimeTotal: 2, runtimeEnforced: 1, runtimeUnenforced: 1 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("validateRuleOwnership does not flag allowlisted non-rule tokens in runtime source", async () => {
  const dir = await fixture({
    "skills/docs/a.md": "<!-- rule: TEST-RULE-001 --> `TEST-RULE-001` | The tool MUST fail closed. |",
    "scripts/tool.mjs": "const mode = 'FAIL-CLOSED';",
  }, ["TEST-RULE-001"]);
  try {
    const result = await validateRuleOwnership(dir);
    assert.ok(!result.errors.some((e) => e.kind === "phantom_rule_citation"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("validateRuleOwnership reports runtime enforcement counts", async () => {
  // One runtime rule cited in a refusal/error string (enforced), one runtime rule not cited (unenforced).
  const dir = await fixture({
    "skills/docs/a.md": "<!-- rule: TEST-RULE-001 --> `TEST-RULE-001` | The tool MUST fail closed. |",
    "skills/docs/b.md": "<!-- rule: TEST-RULE-002 --> `TEST-RULE-002` | The tool MUST report. |",
    "scripts/tool.mjs": "throw new Error('refusing TEST-RULE-001')",
  }, ["TEST-RULE-001", "TEST-RULE-002"]);
  try {
    const result = await validateRuleOwnership(dir);
    assert.deepEqual(result.enforcement, { runtimeTotal: 2, runtimeEnforced: 1, runtimeUnenforced: 1 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the unenforced runtime count is a non-increasing ratchet pinned by test", async () => {
  const result = await validateRuleOwnership();
  assert.ok(result.enforcement.runtimeUnenforced <= UNENFORCED_RUNTIME_CEILING,
    `runtime unenforced rose above ceiling ${UNENFORCED_RUNTIME_CEILING}: ${result.enforcement.runtimeUnenforced}`);
});

test("known existing enforcement is credited (WORKTREE-DEFAULT-BRANCH-GUARD and BASE-JQ-OUTPUT-GUARANTEE)", async () => {
  const citations = await collectRuntimeCitations();
  const ids = new Set(citations.map((c) => c.id));
  assert.ok(ids.has("WORKTREE-DEFAULT-BRANCH-GUARD"), "default-branch-guard refusal must cite the rule ID");
  assert.ok(ids.has("BASE-JQ-OUTPUT-GUARANTEE"), "jq-output shared emit path must cite the rule ID");
});

test("enforcement credit is refusal-path-based: a data/log string does NOT credit a runtime rule", async () => {
  // An ID inside a non-enforcing string (here a log/data string) must not grant
  // enforcement credit — #1617: presence in source does not mean behavior is checked.
  const dir = await fixture({
    "skills/docs/a.md": "<!-- rule: TEST-RULE-001 --> `TEST-RULE-001` | The tool MUST fail closed. |",
    "scripts/tool.mjs": "const isActive = /TEST-RULE-001/.test(request.id); // a mere string, no enforcement",
  }, ["TEST-RULE-001"]);
  try {
    const result = await validateRuleOwnership(dir);
    assert.deepEqual(result.enforcement, { runtimeTotal: 1, runtimeEnforced: 0, runtimeUnenforced: 1 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("isRefusalPathCitation distinguishes refusal strings from bare presence and data strings", async () => {
  assert.equal(isRefusalPathCitation('throw new Error("refusing TEST-RULE-001")', 25), true, "error-string citation credits");
  assert.equal(isRefusalPathCitation('const isActive = "mode TEST-RULE-001"', 23), false, "data-string occurrence does not credit");
  assert.equal(isRefusalPathCitation("TEST-RULE-001", 0), false, "bare identifier does not credit");
  assert.equal(isRefusalPathCitation("validate(TEST-RULE-002)", 9), false, "bare argument does not credit");
});

test("isRefusalPathCitation does not credit a data string even when it contains a refusal prose keyword", async () => {
  // #1617 finding 2: an ID in a data/log string earns no credit even if the
  // string happens to contain a prose keyword (e.g. 'cannot', 'invalid').
  assert.equal(isRefusalPathCitation('const isActive = "TEST-RULE-001 cannot be nil"', 18), false, "keyword-bearing data assignment does not credit");
  assert.equal(isRefusalPathCitation('const isActive = "TEST-RULE-001 invalid mode"', 18), false, "keyword-bearing data assignment does not credit");
  assert.equal(isRefusalPathCitation('const isActive = "mode is \"TEST-RULE-001\""', 27), false, "nested-quoted data does not credit");
});


test("normalizeRuleEntry guards malformed manifest entries (no crash, no silent undefined)", () => {
  assert.equal(normalizeRuleEntry(null).invalid, true, "null entry must be flagged, not crash");
  assert.equal(normalizeRuleEntry(42).invalid, true, "numeric entry must be flagged, not yield id=undefined");
  assert.equal(normalizeRuleEntry({ id: 123 }).invalid, true, "non-string id must be flagged");
  assert.equal(normalizeRuleEntry("TEST-RULE-001").invalid, undefined, "valid flat entry is not flagged");
});

test("isRuntimeSourceFile classifies runtime files and its exclusions", () => {
  assert.equal(isRuntimeSourceFile("tool.mjs", "scripts/tool.mjs"), true);
  assert.equal(isRuntimeSourceFile("tool.ts", "packages/core/src/tool.ts"), true);
  assert.equal(isRuntimeSourceFile("tool.sh", "scripts/tool.sh"), true);
  assert.equal(isRuntimeSourceFile("tool.json", "scripts/tool.json"), true);
  assert.equal(isRuntimeSourceFile("tool.mjs", "scripts/test/tool.mjs"), false, "test/ dir excluded");
  assert.equal(isRuntimeSourceFile("tool.test.mjs", "scripts/tool.test.mjs"), false, ".test. basename excluded");
  assert.equal(isRuntimeSourceFile("tool.mjs", "scripts/node_modules/x/tool.mjs"), false, "node_modules excluded");
  assert.equal(isRuntimeSourceFile("tool.mjs", "scripts/tmp/tool.mjs"), false, "tmp excluded");
  assert.equal(isRuntimeSourceFile("README.md", "scripts/README.md"), false, "non-runtime extension excluded");
});

test("collectRuntimeCitations strips comments and .json so only real refusal-string citations credit enforcement", async () => {
  const dir = await fixture({
    "skills/docs/a.md": "<!-- rule: TEST-RULE-001 --> `TEST-RULE-001` | The tool MUST fail closed. |",
    "skills/docs/b.md": "<!-- rule: TEST-RULE-002 --> `TEST-RULE-002` | The tool MUST report. |",
    "scripts/comment.mjs": "// TEST-RULE-001  (comment-only: must NOT credit)",
    "scripts/code.mjs": "throw new Error('refusing TEST-RULE-002')",
    "scripts/data.json": "{\"hint\": \"TEST-RULE-002\"}",
  }, ["TEST-RULE-001", "TEST-RULE-002"]);
  try {
    const result = await validateRuleOwnership(dir);
    assert.deepEqual(result.enforcement, { runtimeTotal: 2, runtimeEnforced: 1, runtimeUnenforced: 1 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("agent enforcementNote that is a non-string value is a clean gating error (defensive typeof guard)", async () => {
  const dir = await fixture({
    "skills/docs/a.md": "<!-- rule: TEST-RULE-001 --> `TEST-RULE-001` | The agent MUST behave. |",
  }, [{ id: "TEST-RULE-001", enforcement: "agent", enforcementNote: true }]);
  try {
    const result = await validateRuleOwnership(dir);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.kind === "agent_enforcement_missing_justification" && e.id === "TEST-RULE-001"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("agent enforcementNote must be one line (multiline is a gating contract-drift error)", async () => {
  const dir = await fixture({
    "skills/docs/a.md": "<!-- rule: TEST-RULE-001 --> `TEST-RULE-001` | The agent MUST behave. |",
  }, [{ id: "TEST-RULE-001", enforcement: "agent", enforcementNote: "first line\nsecond line" }]);
  try {
    const result = await validateRuleOwnership(dir);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.kind === "agent_enforcement_multiline_justification" && e.id === "TEST-RULE-001"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a null required-rules.json entry is a clean invalid_manifest_entry, not a crash", async () => {
  const dir = await fixture({
    "skills/docs/a.md": "<!-- rule: TEST-RULE-001 --> `TEST-RULE-001` | The tool MUST pass. |",
  }, [null, "TEST-RULE-001"]);
  try {
    const result = await validateRuleOwnership(dir);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.kind === "invalid_manifest_entry"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ruleOwnerIndex maps a rule ID to its owning doc and text, and the first marker in sorted order wins (issue 3093)", async () => {
  const dir = await fixture({
    "skills/docs/b-doc.md": "<!-- rule: TEST-RULE-OWN -->\nThe later doc MUST lose.\n",
    "skills/docs/a-doc.md": "<!-- rule: TEST-RULE-OWN -->\nThe first doc MUST win.\n\n<!-- rule: TEST-RULE-ONLY -->\nOnly here.\n",
  });
  try {
    const owners = await ruleOwnerIndex(dir);
    assert.deepEqual(owners.get("TEST-RULE-OWN"), { doc: "skills/docs/a-doc.md", text: "The first doc MUST win." });
    assert.deepEqual(owners.get("TEST-RULE-ONLY"), { doc: "skills/docs/a-doc.md", text: "Only here." });
    assert.equal(owners.has("TEST-RULE-MISSING"), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
