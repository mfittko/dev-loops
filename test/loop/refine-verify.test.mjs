import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";

import { runNode, writeGhStub } from "../_helpers.mjs";
import { parseRefineVerifyCliArgs } from "../../scripts/refine/verify.mjs";
import { normalizeTreePayload } from "../../scripts/refine/_refine-helpers.mjs";
import { runProseLinkageDetector } from "../../scripts/refine/prose-linkage-detector.mjs";
import { runScopeBoundaryCrossChecker } from "../../scripts/refine/scope-boundary-cross-checker.mjs";
import { runRefinementCompletenessChecker } from "../../scripts/refine/refinement-completeness-checker.mjs";
import { runTreeIntegrityValidator } from "../../scripts/refine/tree-integrity-validator.mjs";
import { runCli as completenessCli } from "../../scripts/refine/refinement-completeness-checker.mjs";
import { runCli as scopeBoundaryCli } from "../../scripts/refine/scope-boundary-cross-checker.mjs";
import { runCli as treeIntegrityCli } from "../../scripts/refine/tree-integrity-validator.mjs";
import { runCli as proseLinkageCli } from "../../scripts/refine/prose-linkage-detector.mjs";
import { runCli as planFileCli } from "../../scripts/refine/validate-plan-file.mjs";
import { runCli as spikeFileCli } from "../../scripts/refine/validate-spike-file.mjs";

const verifyScriptPath = path.resolve("scripts/refine/verify.mjs");
const cliPath = path.resolve("cli/index.mjs");

for (const [name, checkerCli] of [
  ["refinement-completeness-checker", completenessCli],
  ["scope-boundary-cross-checker", scopeBoundaryCli],
  ["tree-integrity-validator", treeIntegrityCli],
  ["prose-linkage-detector", proseLinkageCli],
  ["validate-plan-file", planFileCli],
  ["validate-spike-file", spikeFileCli],
]) {
  test(`${name} runCli without --input names the checker`, async () => {
    await assert.rejects(checkerCli([]), (error) => error.message.includes(`${name} requires --input <path>`));
  });
}

const runVerify = (args = [], options = {}) => runNode(verifyScriptPath, args, options);
const runCli = (args = [], options = {}) => runNode(cliPath, args, options);

function buildBody({ scope, nonGoals = "", includeSections = true, boundary }) {
  if (!includeSections) {
    return "## Scope\n- owns incomplete\n";
  }
  const scopeLine = boundary ? `- ${boundary}` : `- ${scope}`;
  return [
    "## Scope",
    scopeLine,
    "",
    "## Acceptance criteria",
    "- [ ] has acceptance checkbox",
    "",
    "## Definition of done",
    "- [ ] has done checklist",
    "",
    "## Non-goals",
    nonGoals || "- not needed",
    "",
    "## AC / DoD matrix",
    "| Criterion outcome | Required completion evidence |",
    "|---|---|",
    "| the feature works end to end | a focused test proves the feature works |",
    "",
  ].join("\n");
}

function buildPassingTreePayload() {
  return {
    root: 1,
    issues: [
      { number: 1, parentNumber: null, children: [2, 3], body: buildBody({ scope: "owns orchestration", boundary: "This issue owns orchestration. It does NOT own api (#2) or ui (#3)." }) },
      { number: 2, parentNumber: 1, children: [], body: buildBody({ scope: "owns api", nonGoals: "- not ui -> #3", boundary: "This issue owns api. It does NOT own ui (#3)." }) },
      { number: 3, parentNumber: 1, children: [], body: buildBody({ scope: "owns ui", boundary: "This issue owns ui. It does NOT own api (#2)." }) },
    ],
  };
}

async function writeFixture(tempDir, name, value) {
  const filePath = path.join(tempDir, name);
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  return filePath;
}

test("parseRefineVerifyCliArgs enforces exactly one mode", () => {
  assert.throws(
    () => parseRefineVerifyCliArgs(["--issue", "7", "--input", "tree.json"]),
    /exactly one of --issue <number> or --input <path>/i,
  );
  assert.throws(
    () => parseRefineVerifyCliArgs([]),
    /exactly one of --issue <number> or --input <path>/i,
  );
});

test("runProseLinkageDetector fails on forbidden prose linkage", () => {
  const tree = normalizeTreePayload({
    root: 1,
    issues: [
      { number: 1, children: [], body: `${buildBody({ scope: "owns root" })}\nChild of #99` },
    ],
  });
  const result = runProseLinkageDetector(tree);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((entry) => entry.code === "forbidden_prose_linkage"));
});

test("runProseLinkageDetector quotes the matched line and ignores mid-sentence 'child of #'", () => {
  const run = (line) => runProseLinkageDetector(normalizeTreePayload({
    root: 1,
    issues: [{ number: 1, children: [], body: `${buildBody({ scope: "owns root" })}\n${line}` }],
  }));
  assert.equal(run("Runs after every other child of #12 has merged.").ok, true);
  assert.equal(run("Runs after every other\nchild of #12 has merged.").ok, true);
  assert.equal(run("| Phase | Runs after every other child of #12 |").ok, true);
  assert.equal(run("Owner: Parent:\n## Scope").ok, true);
  assert.equal(run("Depends on:\n## Non-goals").ok, true);
  assert.equal(run("**Depends on:**\n## Scope").ok, true);
  assert.equal(run("Parent: #12").ok, false);
  assert.equal(run("**Depends on:** #12").ok, false);
  assert.match(run("Child of #99").errors[0].message, /"Child of #99"/);
});

test("runProseLinkageDetector matches each marked line form and gives a per-pattern hint", () => {
  const run = (line) => runProseLinkageDetector(normalizeTreePayload({
    root: 1,
    issues: [{ number: 1, children: [], body: `${buildBody({ scope: "owns root" })}\n${line}` }],
  }));
  for (const line of ["> Child of #4", ">> Child of #4", "## Parent: #4", "- [ ] Parent: #4", "- [x] Parent: #4", "+ sub-issue of #4", "1. Child of #4", "2) Child of #4", "| Child of #4 |", "| Phase | Child of #4 |", "**Parent:** #4", "- Child of #4", "* Child of #4", "- [ ] Child of #4", "## Child of #4", "**Child of #4**"]) {
    assert.equal(run(line).ok, false, line);
  }
  assert.match(run("Depends on: #4").errors[0].message, /sub-issue tree order/);
  assert.match(run("Parent: #4").errors[0].message, /sub-issue API/);
  assert.match(run(`Child of #4 ${"x".repeat(200)}`).errors[0].message, /\.\.\."/);
});

test("runScopeBoundaryCrossChecker flags a shared token when one sibling's line differs", () => {
  const make = (lines) => normalizeTreePayload({
    root: 1,
    issues: [
      { number: 1, children: [2, 3, 4], body: buildBody({ scope: "owns parent" }) },
      ...[2, 3, 4].map((n, i) => ({ number: n, parentNumber: 1, children: [], body: buildBody({ scope: `owns own${n}`, boundary: `owns own${n}\n${lines[i]}` }) })),
    ],
  });
  const dup = (tree) => runScopeBoundaryCrossChecker(tree).errors.filter((e) => e.code === "duplicate_ownership");
  assert.equal(dup(make(Array(3).fill("- This issue owns the API"))).length, 0);
  assert.ok(dup(make(["- This issue owns the API", "- This issue owns the API", "- Only this issue owns the API"])).some((e) => e.message.includes("'the api'")));
  assert.ok(dup(make(["- This issue owns the API", "- Also this issue owns the API", "- Now this issue owns the API"])).some((e) => e.message.includes("'the api'")));
});

test("runScopeBoundaryCrossChecker ignores a negated ownership claim in either apostrophe form and still counts a plain claim", () => {
  const dup = (boundary) => runScopeBoundaryCrossChecker(normalizeTreePayload({
    root: 1,
    issues: [
      { number: 1, children: [2, 3], body: buildBody({ scope: "owns parent" }) },
      { number: 2, parentNumber: 1, children: [], body: buildBody({ scope: "owns api" }) },
      { number: 3, parentNumber: 1, children: [], body: buildBody({ scope: "owns ui", boundary }) },
    ],
  })).errors.filter((e) => e.code === "duplicate_ownership");
  assert.equal(dup("It doesn't own api (#2).").length, 0);
  assert.equal(dup("It doesn’t own api (#2).").length, 0);
  assert.ok(dup("It owns api.").some((e) => e.message.includes("'api'")));
});

test("runScopeBoundaryCrossChecker flags a line that three of four siblings repeat", () => {
  const tree = normalizeTreePayload({
    root: 1,
    issues: [
      { number: 1, children: [2, 3, 4, 5], body: buildBody({ scope: "owns parent" }) },
      ...[2, 3, 4, 5].map((n) => ({ number: n, parentNumber: 1, children: [], body: buildBody({ scope: `owns own${n}`, boundary: `owns own${n}${n === 5 ? "" : "\n- This issue owns the API"}` }) })),
    ],
  });
  const dup = runScopeBoundaryCrossChecker(tree).errors.filter((e) => e.code === "duplicate_ownership");
  assert.ok(dup.some((e) => e.message.includes("'the api'")));
});

test("runProseLinkageDetector flags mid-line sub-issue, Parent and Depends on forms", () => {
  const run = (line) => runProseLinkageDetector(normalizeTreePayload({
    root: 1,
    issues: [{ number: 1, children: [], body: `${buildBody({ scope: "owns root" })}\n${line}` }],
  }));
  for (const line of ["This issue is a sub-issue of #5.", "Status: blocked. Depends on: #12", "Tracking (Parent: #12)"]) {
    assert.equal(run(line).ok, false, line);
  }
});

test("runScopeBoundaryCrossChecker ignores a claim repeated by all three siblings", () => {
  const tree = normalizeTreePayload({
    root: 1,
    issues: [
      { number: 1, children: [2, 3, 4], body: buildBody({ scope: "owns parent" }) },
      ...[2, 3, 4].map((n) => ({ number: n, parentNumber: 1, children: [], body: buildBody({ scope: `owns own${n}`, boundary: "owns own" + n + "\n- owns shared rule" }) })),
    ],
  });
  assert.equal(runScopeBoundaryCrossChecker(tree).errors.filter((e) => e.code === "duplicate_ownership").length, 0);
});

test("runScopeBoundaryCrossChecker detects scope gaps and duplicate ownership", () => {
  const tree = normalizeTreePayload({
    root: 1,
    issues: [
      { number: 1, children: [2, 3], body: buildBody({ scope: "owns parent" }) },
      { number: 2, parentNumber: 1, children: [], body: buildBody({ scope: "owns shared", nonGoals: "- not backend -> #3" }) },
      { number: 3, parentNumber: 1, children: [], body: buildBody({ scope: "owns shared" }) },
    ],
  });

  const result = runScopeBoundaryCrossChecker(tree);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((entry) => entry.code === "mutual_exclusion_gap"));
  assert.ok(result.errors.some((entry) => entry.code === "duplicate_ownership"));
  assert.ok(result.errors.some((entry) => entry.code === "unowned_scope_gap"));
});

test("runRefinementCompletenessChecker flags missing sections", () => {
  const tree = normalizeTreePayload({
    root: 1,
    issues: [
      { number: 1, children: [], body: buildBody({ scope: "owns root", includeSections: false }) },
    ],
  });

  const result = runRefinementCompletenessChecker(tree);
  assert.equal(result.ok, false);
  // #1951: the matrix + Non-goals are the required artifacts; issue-side AC/DoD
  // checklists are no longer required (the matrix is the AC→DoD authority).
  assert.ok(result.errors.some((entry) => entry.code === "missing_non_goals"));
  assert.ok(result.errors.some((entry) => entry.code === "missing_ac_dod_matrix"));
  assert.ok(!result.errors.some((entry) => entry.code === "missing_acceptance_criteria"));
  assert.ok(!result.errors.some((entry) => entry.code === "missing_definition_of_done"));
});


test("runRefinementCompletenessChecker flags a heading-but-no-table matrix as missing; issue-side checklists are not required (#1951)", () => {
  const body = [
    "## Scope",
    "- owns root",
    "This issue owns root. It does NOT own api (#2).",
    "",
    "## Non-goals",
    "- not needed",
    "",
    "## AC / DoD matrix",
    "no table here",
  ].join("\n");

  const tree = normalizeTreePayload({
    root: 1,
    issues: [
      { number: 1, children: [], body },
    ],
  });

  const result = runRefinementCompletenessChecker(tree);
  assert.equal(result.ok, false);
  // #1951/Copilot: presence is resolved via the shared detector, so a heading
  // with no table is "missing" (no matrix), not "invalid".
  assert.ok(result.errors.some((entry) => entry.code === "missing_ac_dod_matrix"));
  // #1951: no AC checklist / checkbox / DoD section is present, and that is fine.
  assert.ok(!result.errors.some((entry) => entry.code === "missing_acceptance_checkbox"));
  assert.ok(!result.errors.some((entry) => entry.code === "missing_definition_of_done"));
});

test("#1951/Copilot runRefinementCompletenessChecker accepts a valid matrix under an ALTERNATE heading (not the literal '## AC / DoD matrix')", () => {
  const body = [
    "## Scope",
    "- owns root",
    "This issue owns root. It does NOT own api (#2).",
    "",
    "## AC → DoD mapping",
    "| Criterion outcome | Required completion evidence |",
    "|---|---|",
    "| the feature works end to end | a focused test proves the feature works |",
    "",
    "## Non-goals",
    "- not needed",
  ].join("\n");
  const tree = normalizeTreePayload({ root: 1, issues: [{ number: 1, children: [], body }] });
  const result = runRefinementCompletenessChecker(tree);
  assert.equal(result.ok, true, result.errors.map((e) => e.message).join("\n"));
});

test("#1951 runRefinementCompletenessChecker passes a matrix-only node (no issue-side AC/DoD checklists)", () => {
  const body = [
    "## Scope",
    "- owns root",
    "This issue owns root. It does NOT own api (#2).",
    "",
    "## AC / DoD matrix",
    "| Criterion outcome | Required completion evidence |",
    "|---|---|",
    "| the feature works end to end | a focused test proves the feature works |",
    "",
    "## Non-goals",
    "- not needed",
  ].join("\n");
  const tree = normalizeTreePayload({ root: 1, issues: [{ number: 1, children: [], body }] });
  const result = runRefinementCompletenessChecker(tree);
  assert.equal(result.ok, true, result.errors.map((e) => e.message).join("\n"));
});

test("#1951 runRefinementCompletenessChecker flags an identifier-only/tautological matrix as invalid", () => {
  const body = [
    "## Scope",
    "- owns root",
    "This issue owns root. It does NOT own api (#2).",
    "",
    "## Acceptance criteria",
    "- [ ] has acceptance checkbox",
    "",
    "## Definition of done",
    "- [ ] has done checklist",
    "",
    "## Non-goals",
    "- not needed",
    "",
    "## AC / DoD matrix",
    "| AC | DoD |",
    "|---|---|",
    "| AC1 | D1 |",
  ].join("\n");
  const tree = normalizeTreePayload({ root: 1, issues: [{ number: 1, children: [], body }] });
  const result = runRefinementCompletenessChecker(tree);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((entry) => entry.code === "invalid_ac_dod_matrix"));
});

function buildNoOwnershipBody() {
  return [
    "## Scope",
    "- no ownership text here",
    "",
    "## Acceptance criteria",
    "- [ ] has acceptance checkbox",
    "",
    "## Definition of done",
    "- [ ] has done checklist",
    "",
    "## Non-goals",
    "- not needed",
    "",
    "## AC / DoD matrix",
    "| Criterion outcome | Required completion evidence |",
    "|---|---|",
    "| the feature works end to end | a focused test proves the feature works |",
  ].join("\n");
}

test("runRefinementCompletenessChecker flags missing_scope_boundary when ownership prose is absent (AC1)", () => {
  const tree = normalizeTreePayload({
    root: 1,
    issues: [
      { number: 1, children: [], body: buildNoOwnershipBody() },
    ],
  });
  const result = runRefinementCompletenessChecker(tree);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((entry) => entry.code === "missing_scope_boundary"));
});

test("runRefinementCompletenessChecker passes with a scope boundary and cross-checker runs against a non-empty claim set (AC2)", () => {
  const tree = normalizeTreePayload({
    root: 1,
    issues: [
      { number: 1, children: [2, 3], body: buildBody({ scope: "owns parent", boundary: "This issue owns parent. It does NOT own shared (#2) or shared (#3)." }) },
      { number: 2, parentNumber: 1, children: [], body: buildBody({ scope: "owns shared", boundary: "This issue owns shared. It does NOT own parent (#1)." }) },
      { number: 3, parentNumber: 1, children: [], body: buildBody({ scope: "owns shared", boundary: "This issue owns shared. It does NOT own parent (#1)." }) },
    ],
  });
  const completeness = runRefinementCompletenessChecker(tree);
  assert.equal(completeness.ok, true, completeness.errors.map((e) => e.message).join("\n"));

  const cross = runScopeBoundaryCrossChecker(tree);
  assert.equal(cross.ok, false);
  assert.ok(cross.errors.some((entry) => entry.code === "duplicate_ownership"));
});

test("runProseLinkageDetector flags duplicate_child_checklist when parent duplicates child checklists (AC3)", () => {
  const body = [
    ...buildBody({ scope: "owns parent", boundary: "This issue owns parent. It does NOT own api (#2) or ui (#3)." }).split("\n"),
    "",
    "## Acceptance criteria",
    "- [ ] #2 implement api",
    "- [ ] #3 implement ui",
  ].join("\n");
  const tree = normalizeTreePayload({
    root: 1,
    issues: [
      { number: 1, children: [2, 3], body },
    ],
  });
  const result = runProseLinkageDetector(tree);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((entry) => entry.code === "duplicate_child_checklist"));
});

test("runProseLinkageDetector passes a parent that merely links its children (AC4)", () => {
  const tree = normalizeTreePayload({
    root: 1,
    issues: [
      { number: 1, children: [2, 3], body: buildBody({ scope: "owns parent", boundary: "This issue owns parent. It does NOT own api (#2) or ui (#3)." }) },
    ],
  });
  const result = runProseLinkageDetector(tree);
  assert.ok(!result.errors.some((entry) => entry.code === "duplicate_child_checklist"), result.errors.map((e) => e.message).join("\n"));
});

test("duplicate_child_checklist also fires on a checked child item", () => {
  const body = [
    "## Scope",
    "- This issue owns parent. It does NOT own api (#2).",
    "",
    "## Done",
    "- [x] #2 api complete",
  ].join("\n");
  const tree = normalizeTreePayload({
    root: 1,
    issues: [
      { number: 1, children: [2], body },
    ],
  });
  const result = runProseLinkageDetector(tree);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((entry) => entry.code === "duplicate_child_checklist"));
});

test("duplicate_child_checklist does not fire on a single child reference (coverage boundary)", () => {
  const body = [
    "## Scope",
    "- This issue owns parent. It does NOT own api (#2) or ui (#3).",
    "",
    "## Notes",
    "- see #2 for api details",
  ].join("\n");
  const tree = normalizeTreePayload({ root: 1, issues: [{ number: 1, children: [2, 3], body }] });
  const result = runProseLinkageDetector(tree);
  assert.ok(!result.errors.some((entry) => entry.code === "duplicate_child_checklist"), result.errors.map((e) => e.message).join("\n"));
});

test("duplicate_child_checklist does not fire on a boundary bullet with mixed paren/bare child refs", () => {
  const body = [
    "## Scope",
    "- This issue owns parent. It does NOT own api (#2) or ui #3.",
  ].join("\n");
  const tree = normalizeTreePayload({ root: 1, issues: [{ number: 1, children: [2, 3], body }] });
  const result = runProseLinkageDetector(tree);
  assert.ok(!result.errors.some((entry) => entry.code === "duplicate_child_checklist"), result.errors.map((e) => e.message).join("\n"));
});

test("duplicate_child_checklist fires on parenthesized-form child checklist items", () => {
  const body = [
    "## Scope",
    "- This issue owns parent. It does NOT own api (#2) or ui (#3).",
    "",
    "## Acceptance criteria",
    "- [ ] implement api (#2)",
    "- [ ] implement ui (#3)",
  ].join("\n");
  const tree = normalizeTreePayload({ root: 1, issues: [{ number: 1, children: [2, 3], body }] });
  const result = runProseLinkageDetector(tree);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((entry) => entry.code === "duplicate_child_checklist"));
});

test("each refusal names the rule it upholds (AC5)", () => {
  const noBoundaryTree = normalizeTreePayload({
    root: 1,
    issues: [{ number: 1, children: [], body: buildNoOwnershipBody() }],
  });
  const completeness = runRefinementCompletenessChecker(noBoundaryTree);
  const missingBoundary = completeness.errors.find((entry) => entry.code === "missing_scope_boundary");
  assert.ok(missingBoundary);
  assert.match(missingBoundary.message, /EPIC-REFINEMENT-REQUIRED-CONTRACTS/);

  const dupBody = [
    "## Scope",
    "- This issue owns parent. It does NOT own api (#2) or ui (#3).",
    "",
    "## Acceptance criteria",
    "- [ ] #2 implement api",
    "- [ ] #3 implement ui",
  ].join("\n");
  const dupTree = normalizeTreePayload({
    root: 1,
    issues: [{ number: 1, children: [2, 3], body: dupBody }],
  });
  const linkage = runProseLinkageDetector(dupTree);
  const dupChecklist = linkage.errors.find((entry) => entry.code === "duplicate_child_checklist");
  assert.ok(dupChecklist);
  assert.match(dupChecklist.message, /SUBISSUE-LEAN-BODY-NO-DUPLICATE/);
});

test("checker USAGE strings mention the new validation categories (AC1)", async () => {
  const completeness = await runNode(path.resolve("scripts/refine/refinement-completeness-checker.mjs"), ["--help"]);
  assert.equal(completeness.code, 0, completeness.stderr);
  assert.match(completeness.stdout, /scope-boundary ownership prose \(missing_scope_boundary\)/);

  const linkage = await runNode(path.resolve("scripts/refine/prose-linkage-detector.mjs"), ["--help"]);
  assert.equal(linkage.code, 0, linkage.stderr);
  assert.match(linkage.stdout, /duplicate a child checklist \(duplicate_child_checklist\)/);
});

test("hasScopeBoundary: partial boundary without issue ref fires missing_scope_boundary (AC2 negative)", () => {
  // "owns X" + "does NOT own Y" but no "(#NNN)" must NOT satisfy the scope-boundary
  // requirement: the full sentence regex requires the issue reference to close it.
  const tree = normalizeTreePayload({
    root: 1,
    issues: [
      { number: 1, children: [], body: buildBody({ scope: "owns orchestration", boundary: "This issue owns orchestration. It does NOT own api." }) },
    ],
  });
  const result = runRefinementCompletenessChecker(tree);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((entry) => entry.code === "missing_scope_boundary"));
});

test("hasScopeBoundary: complete boundary with issue ref satisfies requirement (AC2 positive control)", () => {
  const tree = normalizeTreePayload({
    root: 1,
    issues: [
      { number: 1, children: [], body: buildBody({ scope: "owns orchestration", boundary: "This issue owns orchestration. It does NOT own api (#2)." }) },
    ],
  });
  const result = runRefinementCompletenessChecker(tree);
  assert.ok(!result.errors.some((entry) => entry.code === "missing_scope_boundary"), result.errors.map((e) => e.message).join("\n"));
});

test("duplicate_child_checklist fires on numbered list child checklist items (AC3)", () => {
  const body = [
    "## Scope",
    "- This issue owns parent. It does NOT own api (#2) or ui (#3).",
    "",
    "## Acceptance criteria",
    "1. implement api (#2)",
    "2. implement ui (#3)",
  ].join("\n");
  const tree = normalizeTreePayload({
    root: 1,
    issues: [{ number: 1, children: [2, 3], body }],
  });
  const result = runProseLinkageDetector(tree);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((entry) => entry.code === "duplicate_child_checklist"));
});

test("duplicate_child_checklist does not fire on a numbered boundary bullet (AC3 boundary skip)", () => {
  const body = [
    "## Scope",
    "1. This issue owns parent. It does NOT own api (#2) or ui (#3).",
  ].join("\n");
  const tree = normalizeTreePayload({ root: 1, issues: [{ number: 1, children: [2, 3], body }] });
  const result = runProseLinkageDetector(tree);
  assert.ok(!result.errors.some((entry) => entry.code === "duplicate_child_checklist"), result.errors.map((e) => e.message).join("\n"));
});

test("verify FAILS (no vacuous PASS) when ownership prose is absent (DoD regression)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-refine-vacuous-"));
  try {
    const inputPath = await writeFixture(tempDir, "tree.json", {
      root: 1,
      issues: [
        { number: 1, children: [2, 3], body: buildNoOwnershipBody() },
        { number: 2, parentNumber: 1, children: [], body: buildNoOwnershipBody() },
        { number: 3, parentNumber: 1, children: [], body: buildNoOwnershipBody() },
      ],
    });
    const result = await runVerify(["--input", inputPath, "--json"]);
    assert.equal(result.code, 1, result.stderr);
    const parsed = JSON.parse(result.stdout.trim());
    assert.equal(parsed.ok, false);
    assert.ok(parsed.errors.some((entry) => entry.code === "missing_scope_boundary"));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("runTreeIntegrityValidator detects orphans, cycles, and depth violations", () => {
  const tree = normalizeTreePayload({
    root: 1,
    issues: [
      { number: 1, children: [2], body: buildBody({ scope: "owns root" }) },
      { number: 2, parentNumber: 1, children: [3], body: buildBody({ scope: "owns a" }) },
      { number: 3, parentNumber: 2, children: [4], body: buildBody({ scope: "owns b" }) },
      { number: 4, parentNumber: 3, children: [2], body: buildBody({ scope: "owns c" }) },
      { number: 9, parentNumber: 88, children: [], body: buildBody({ scope: "owns orphan" }) },
    ],
  });

  const result = runTreeIntegrityValidator(tree);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((entry) => entry.code === "orphaned_issue"));
  assert.ok(result.errors.some((entry) => entry.code === "cycle_detected"));
  assert.ok(result.errors.some((entry) => entry.code === "depth_limit_exceeded"));
});

test("verify script returns exit 0 and checker payload in offline JSON mode", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-refine-verify-pass-"));
  try {
    const inputPath = await writeFixture(tempDir, "tree.json", buildPassingTreePayload());
    const result = await runVerify(["--input", inputPath, "--json"]);
    assert.equal(result.code, 0, result.stderr);

    const parsed = JSON.parse(result.stdout.trim());
    assert.equal(parsed.ok, true);
    assert.equal(parsed.mode, "offline");
    assert.equal(parsed.checkers.length, 4);
    assert.equal(parsed.errors.length, 0);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("verify script returns human-readable failures and exit 1", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-refine-verify-fail-"));
  try {
    const failingTree = buildPassingTreePayload();
    failingTree.issues[2].body = `${failingTree.issues[2].body}\nParent: #1`;
    const inputPath = await writeFixture(tempDir, "tree.json", failingTree);

    const result = await runVerify(["--input", inputPath]);
    assert.equal(result.code, 1);
    assert.match(result.stdout, /refine verify: FAIL/);
    assert.match(result.stdout, /prose-linkage-detector: FAIL/);
    assert.equal(result.stderr, "");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("dev-loops refine verify routes through CLI", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-cli-refine-"));
  try {
    const inputPath = await writeFixture(tempDir, "tree.json", buildPassingTreePayload());
    const result = await runCli(["refine", "verify", "--input", inputPath, "--json"]);
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout.trim());
    assert.equal(parsed.ok, true);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("verify script online mode fetches tree via GitHub API", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-refine-verify-online-"));
  try {
    const { env } = await writeGhStub(tempDir, [
      {
        assertArgs: ["api", "repos/owner/repo/issues/1"],
        stdout: `${JSON.stringify({ number: 1, title: "root", body: buildBody({ scope: "owns orchestration", boundary: "This issue owns orchestration. It does NOT own api (#2)." }), state: "open" })}\n`,
      },
      {
        assertArgs: ["api", "repos/owner/repo/issues/1/sub_issues"],
        stdout: `${JSON.stringify([{ number: 2 }])}\n`,
      },
      {
        assertArgs: ["api", "repos/owner/repo/issues/2"],
        stdout: `${JSON.stringify({ number: 2, title: "child", body: buildBody({ scope: "owns api", boundary: "This issue owns api. It does NOT own orchestration (#1)." }), state: "open" })}\n`,
      },
      {
        assertArgs: ["api", "repos/owner/repo/issues/2/sub_issues"],
        stdout: "[]\n",
      },
    ]);

    const result = await runVerify(["--issue", "1", "--repo", "owner/repo", "--json"], { env });
    assert.equal(result.code, 0, result.stderr);

    const parsed = JSON.parse(result.stdout.trim());
    assert.equal(parsed.mode, "online");
    assert.equal(parsed.repo, "owner/repo");
    assert.equal(parsed.ok, true);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("all refine scripts have shebangs", async () => {
  const scripts = [
    "scripts/refine/prose-linkage-detector.mjs",
    "scripts/refine/scope-boundary-cross-checker.mjs",
    "scripts/refine/refinement-completeness-checker.mjs",
    "scripts/refine/tree-integrity-validator.mjs",
    "scripts/refine/verify.mjs",
  ];

  for (const relativePath of scripts) {
    const scriptPath = path.resolve(relativePath);
    const stat = await readFile(scriptPath, "utf8");
    assert.match(stat, /^#!\/usr\/bin\/env node/);
  }
});

test("runProseLinkageDetector flags lowercase and uppercase 'child of #' lines", () => {
  const run = (line) => runProseLinkageDetector(normalizeTreePayload({
    root: 1,
    issues: [{ number: 1, children: [], body: `${buildBody({ scope: "owns root" })}\n${line}` }],
  }));
  for (const line of ["child of #12", "- CHILD OF #12", "Child Of #12", "child Of #12"]) assert.equal(run(line).ok, false, line);
});

test("runScopeBoundaryCrossChecker ignores a negated 'does not own' or 'doesn't own' line", () => {
  const make = (negated) => normalizeTreePayload({
    root: 1,
    issues: [
      { number: 1, children: [2, 3], body: buildBody({ scope: "owns parent" }) },
      ...[2, 3].map((n) => ({ number: n, parentNumber: 1, children: [], body: buildBody({ scope: `owns own${n}`, boundary: `owns own${n}\n${n === 2 ? negated : "- Also this issue owns API"}` }) })),
    ],
  });
  const dup = (tree) => runScopeBoundaryCrossChecker(tree).errors.filter((e) => e.code === "duplicate_ownership");
  assert.equal(dup(make("- This issue does not own API")).length, 0);
  assert.equal(dup(make("- This issue doesn't own API")).length, 0);
  assert.ok(dup(make("- This issue owns API")).some((e) => e.message.includes("'api'")));
});

test("runScopeBoundaryCrossChecker counts an ownership claim wrapped across lines", () => {
  const make = (wrapped) => normalizeTreePayload({
    root: 1,
    issues: [
      { number: 1, children: [2, 3], body: buildBody({ scope: "owns parent" }) },
      ...[2, 3].map((n) => ({ number: n, parentNumber: 1, children: [], body: buildBody({ scope: `owns own${n}`, boundary: `owns own${n}\n${n === 2 ? wrapped : "- Also this issue owns API"}` }) })),
    ],
  });
  const dup = runScopeBoundaryCrossChecker(make("This issue owns\nAPI. It does NOT own UI (#5).")).errors.filter((e) => e.code === "duplicate_ownership");
  assert.ok(dup.some((e) => e.message.includes("'api'")));
});
