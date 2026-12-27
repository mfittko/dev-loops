import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "bun:test";
import { fileURLToPath } from "node:url";

import { detectIssueRefinementArtifact } from "@dev-loops/core/loop/issue-refinement-artifact";

const skill = readFileSync(fileURLToPath(new URL("../../skills/loop-grill/SKILL.md", import.meta.url)), "utf8");
const commandDoc = readFileSync(fileURLToPath(new URL("../../commands/loop-grill.command.md", import.meta.url)), "utf8");
const stateGraphDoc = readFileSync(
  fileURLToPath(new URL("../../docs/refinement-grill-state-graph.md", import.meta.url)),
  "utf8",
);
const section = (from, to) => skill.split(from)[1]?.split(to)[0] ?? "";
const step1 = () => section("## Step 1 — Load the target", "## Step 1b");
const step2 = () => section("## Step 2 — Detect gaps", "## Step 3");
const step4 = () => section("## Step 4 — Write back", "## Output artifact format");
const step5 = () => section("## Step 5 — Emit verdict", "## Idempotency");

test("SKILL.md write-back contract names the rule IDs, the results header and the comment write guard", () => {
  assert.match(skill, /GRILL-SUBLOOP-FULL-REWRITE/);
  assert.match(skill, /GRILL-SUBLOOP-RATIONALE-COMMENT/);
  assert.match(skill, /GRILL-SUBLOOP-NO-BARE-HASH/);
  assert.match(skill, /🔬 Grill \/ refinement results/);
  assert.match(skill, /never `gh issue comment` directly/i);
});

test("SKILL.md verdict step fails closed and names the results header", () => {
  assert.match(step5(), /fail closed if any check fails/i);
  assert.match(step5(), /🔬 Grill \/ refinement results/);
});

test("command doc names the edit and comment commands and fails closed", () => {
  assert.match(commandDoc, /node <dev-loops-package-root>\/cli\/index\.mjs issue edit --repo <owner\/repo> --issue <n> --body-file <tmp-body-path>/);
  assert.match(commandDoc, /node <dev-loops-package-root>\/scripts\/github\/comment-issue\.mjs --repo <owner\/repo> --issue <n> --body-file <tmp-rationale-path>/);
  assert.match(commandDoc, /🔬 Grill \/ refinement results/);
  assert.match(commandDoc, /fails closed/i);
});

test("the three new rule IDs are defined exactly once, in the state graph doc", () => {
  for (const id of ["GRILL-SUBLOOP-FULL-REWRITE", "GRILL-SUBLOOP-RATIONALE-COMMENT", "GRILL-SUBLOOP-NO-BARE-HASH"]) {
    const markerCount = (stateGraphDoc.match(new RegExp(`<!--\\s*rule:\\s*${id}\\s*-->`, "g")) ?? []).length;
    assert.equal(markerCount, 1, `${id} must be defined exactly once in docs/refinement-grill-state-graph.md`);
  }
});

test("a fully-rewritten post-grill description passes the write-back hygiene checks and still trips detectIssueRefinementArtifact", () => {
  const rewrittenBody = [
    "## Problem",
    "",
    "The gate comment truncates long failure reasons without a documented limit.",
    "",
    "## Proposed change",
    "",
    "Cap the reason with `MAX_GATE_COMMENT_TEXT_LENGTH`; reasons longer than that are truncated with a trailing ellipsis.",
    "",
    "## Acceptance criteria",
    "",
    "- [ ] Reasons longer than `MAX_GATE_COMMENT_TEXT_LENGTH` are truncated with a trailing ellipsis",
    "- [ ] Reasons at or under the limit are left untouched",
    "",
    "## Definition of done",
    "",
    "- [ ] `npm run verify` green",
    "",
    "## AC / DoD matrix",
    "",
    "| Criterion outcome | Required completion evidence |",
    "|---|---|",
    "| long reasons are truncated with an ellipsis | a focused test proves over-limit reasons are truncated |",
    "| short reasons are left untouched | a test proves at-or-under-limit reasons are unchanged |",
    "",
    "## Non-goals",
    "",
    "- Changing the limit value itself — only enforcing it",
  ].join("\n");

  const artifact = detectIssueRefinementArtifact({ body: rewrittenBody });
  assert.equal(artifact.hasACs, true);
  assert.equal(artifact.finding, null);
});

test("interactive answer attribution names the handle lookup, the handle shape and the source tokens", () => {
  assert.match(skill, /gh api user --jq \.login/);
  assert.match(skill, /\^\[A-Za-z0-9-\]\{1,39\}\$/);
  assert.match(skill, /source: <handle> answers via operator Q&A/);
  assert.match(skill, /source: human answers via operator Q&A/);
  assert.match(skill, /codebase \\\| docs \\\| context \\\| inferred/);
  assert.match(skill, /1\. \*\*`codebase`\*\*[\s\S]*2\. \*\*`docs`\*\*[\s\S]*3\. \*\*`context`\*\*[\s\S]*4\. \*\*`inferred`\*\*/);
  assert.match(skill, /\*\*`unresolved`\*\*/);
});

test("Step 1 names recorded provenance and the size forecast finding for the zero-iteration grill_clean exit", () => {
  assert.match(step1(), /recorded provenance/);
  assert.match(step1(), /`size_forecast_\*`/);
});

test("Step 4 and the Output artifact format pin the results comment's exact required first line", () => {
  for (const text of [step4(), section("## Output artifact format", "## Step 5")]) {
    assert.match(text, /FIRST LINE MUST be exactly `## 🔬 Grill \/ refinement results`/);
  }
});

test("Step 1 names the comments fetch, the detector invocation and the state == grill_clean gate", () => {
  assert.match(step1(), /view-issue\.mjs --repo <owner\/repo> --issue <n> --json comments --jq '\.issue\.comments'/);
  assert.match(step1(), /view-pr\.mjs.*--jq '\.pr\.comments'/);
  assert.match(step1(), /view-issue\.mjs --repo <owner\/repo> --issue <n> --json body --jq '\.issue\.body' > <body-path>/);
  assert.match(step1(), /view-pr\.mjs --repo <owner\/repo> --pr <n> --json body --jq '\.pr\.body' > <body-path>/);
  assert.match(step1(), /node <dev-loops-package-root>\/scripts\/loop\/detect-refinement-grill-state\.mjs --body-file <body-path> --surface <issue\|pr>/);
  assert.match(step1(), /`state == grill_clean`/);
});

test("Step 1 and Step 4 name the operator-authorized bypass line", () => {
  assert.match(step1(), /bypass: operator-authorized by <handle>/);
  assert.match(step4(), /`bypass: operator-authorized by <handle>`/);
});

test("Step 1 states the grill_clean exit writes neither a body nor a results comment", () => {
  assert.match(step1(), /does not rewrite the body/);
  assert.match(step1(), /posts no new results comment/);
});

test("Step 4 requires the results comment after a semantic pass", () => {
  assert.match(step4(), /MUST post this results comment/);
});

test("GRILL-SPEC-LINT: Step 2 names the spec-lint command and Step 5 refuses grill-clean", () => {
  assert.match(step2(), /<!-- rule: GRILL-SPEC-LINT -->/);
  assert.match(step2(), /`node <dev-loops-package-root>\/cli\/index\.mjs loop spec-lint --issue <n>`/);
  assert.match(step2(), /`--body-file <path>`/);
  assert.match(step5(), /refuses `grill-clean`/);
  const registry = JSON.parse(readFileSync(fileURLToPath(new URL("../../skills/docs/required-rules.json", import.meta.url)), "utf8"));
  assert.ok(registry.requiredRules.some((entry) => (entry.id ?? entry) === "GRILL-SPEC-LINT"));
});

test("GRILL-SPEC-LINT: an undisposed adr_required_read finding blocks grill-clean", () => {
  for (const text of [step1(), step2()]) {
    assert.match(text, /`adr_required_read`/);
    assert.match(text, /`ADR NNNN`/);
  }
  assert.match(step1(), /--json comments/);
  assert.match(step5(), /`adr_required_read` finding also blocks `grill-clean`/);
});

test("GRILL-SPEC-LINT: a matrix-less issue is re-linted on the synthesized body", () => {
  assert.match(step2(), /## AC \/ DoD matrix/);
  assert.match(step2(), /MUST run the lint again/);
  assert.match(step5(), /run spec-lint on the synthesized Step 4 body/);
});
