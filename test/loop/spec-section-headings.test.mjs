// One table over every accepted section heading: the floor, the spec extraction and `refine verify` answer alike.
import assert from "node:assert/strict";
import { test } from "bun:test";

import { detectIssueRefinementArtifact } from "@dev-loops/core/loop/issue-refinement-artifact";
import { validatePrBodySpec } from "@dev-loops/core/loop/pr-body-spec";
import { extractSpecFromBody, resolvePrDescriptionSpec } from "@dev-loops/core/loop/spec-authority";
import { normalizeTreePayload } from "../../scripts/refine/_refine-helpers.mts";
import { runRefinementCompletenessChecker } from "../../scripts/refine/_refinement-completeness.mts";
import { runScopeBoundaryCrossChecker } from "../../scripts/refine/_scope-boundary.mts";

const ACCEPTED_HEADINGS = {
  acceptanceCriteria: ["Acceptance criteria", "acceptance criteria:", "**Acceptance criteria**", "Acceptance criteria (v2)", "AC", "AC (v2)"],
  definitionOfDone: ["Definition of done", "DoD", "Definition of done (v2)", "Done", "DoD (v2)"],
  nonGoals: ["Non-goals", "Non goals", "Nongoals", "Non-goals (v2)", "Explicit non-goals", "Explicit non goals", "Out of scope"],
};
const EXACT = { acceptanceCriteria: "Acceptance criteria", definitionOfDone: "Definition of done", nonGoals: "Non-goals" };
const ITEMS = { acceptanceCriteria: "the feature works", definitionOfDone: "a test proves it", nonGoals: "not UI -> #3" };

const headingBody = (headings, level = "##") => [
  ...Object.entries(headings).flatMap(([key, heading]) => [`${level} ${heading}`, `- [ ] ${ITEMS[key]}`, ""]),
  "Closes #1",
].join("\n");

const treeOf = (body) => normalizeTreePayload({ root: 1, issues: [
  { number: 1, children: [2, 3], body: "" },
  { number: 2, parentNumber: 1, children: [], body },
  { number: 3, parentNumber: 1, children: [], body: "" },
] });
const missingNonGoals = (body) =>
  runRefinementCompletenessChecker(treeOf(body)).errors.some((e) => e.issue === 2 && e.code === "missing_non_goals");
const prBodyRefusesNonGoals = (body) =>
  validatePrBodySpec({ body }).errors.some((e) => e.code === "missing_explicit_non_goals");
const MATRIX = "| Criterion | Evidence |\n|---|---|\n| the feature works | a test proves it |";

function assertOneAnswer(body, label) {
  const floor = detectIssueRefinementArtifact({ body });
  assert.deepEqual(
    { ac: floor.acItems, dod: floor.dodItems, nonGoals: floor.hasNonGoals },
    { ac: [ITEMS.acceptanceCriteria], dod: [ITEMS.definitionOfDone], nonGoals: true },
    `floor: ${label}`,
  );
  assert.deepEqual(
    extractSpecFromBody(body),
    Object.fromEntries(Object.entries(ITEMS).map(([key, item]) => [key, [item]])),
    `extraction: ${label}`,
  );
  // A light-track PR body keeps its formal spec.
  assert.equal(resolvePrDescriptionSpec(body).specSource, "pr_body", `pr body: ${label}`);
  assert.equal(missingNonGoals(body), false, `completeness checker: ${label}`);
  assert.equal(prBodyRefusesNonGoals(body), false, `pr body check: ${label}`);
  // The delegation under the heading is read: the sibling does not claim the delegated scope.
  const gaps = runScopeBoundaryCrossChecker(treeOf(body)).errors.filter((e) => e.code === "mutual_exclusion_gap");
  assert.equal(gaps.length, 1, `scope checker: ${label}`);
}

test("every accepted section heading gives one answer in the floor, the extraction and refine verify", () => {
  for (const [key, headings] of Object.entries(ACCEPTED_HEADINGS)) {
    for (const heading of headings) {
      for (const level of ["##", "###"]) assertOneAnswer(headingBody({ ...EXACT, [key]: heading }, level), `${level} ${heading}`);
    }
  }
});

test("the exact section heading wins over another accepted form", () => {
  const exact = { acceptanceCriteria: "Acceptance criteria", definitionOfDone: "DoD", nonGoals: "Non goals" };
  // The other forms come first and sit at a better heading level than the exact names.
  const others = ["## AC", "- [ ] other ac", "## Done", "- [ ] other dod", "## Explicit non-goals", "- other non-goal"];
  assertOneAnswer([...others, headingBody(exact, "###")].join("\n"), "exact after others");
});

test("a decorated spelled-out name wins over an alias at a better heading level", () => {
  const body = [
    "## AC / DoD matrix", "| Criterion | Evidence |", "|---|---|", "| the feature works | a test proves it |",
    "### Acceptance criteria (v2)", "- [ ] real", "## Non-goals", "- n1",
  ].join("\n");
  assert.deepEqual(detectIssueRefinementArtifact({ body }).uncheckedAcItems, ["real"]);
});

test("a decorated DoD heading wins over a Done heading", () => {
  const body = "## DoD (v2)\n- [ ] real\n## Done so far\n- [x] progress\n";
  assert.deepEqual(detectIssueRefinementArtifact({ body }).dodItems, ["real"]);
});

test("with a valid matrix a Done sub-section stays in the Non-goals text", () => {
  const body = [
    "| Criterion | Evidence |", "|---|---|", "| the feature works | a test proves it |",
    "## Non-goals", "- n1", "### Done elsewhere", "- n2",
  ].join("\n");
  assert.deepEqual(extractSpecFromBody(body).nonGoals, ["n1", "n2"]);
});

test("an empty or fenced-only Non-goals section is missing for the floor and refine verify", () => {
  for (const content of ["", "```\n- x\n```", "### Later"]) {
    const body = `## Out of scope\n${content}\n`;
    assert.equal(detectIssueRefinementArtifact({ body }).hasNonGoals, false, content);
    assert.equal(missingNonGoals(body), true, content);
  }
});

test("Non-goals items under a sub-heading count for the floor and refine verify", () => {
  const body = "## Non-goals\n### Later\n- x\n";
  assert.equal(detectIssueRefinementArtifact({ body }).hasNonGoals, true);
  assert.equal(missingNonGoals(body), false);
  assert.equal(prBodyRefusesNonGoals(body), false);
});

test("an AC section wins over a matrix heading that matches the AC alias", () => {
  for (const matrixHeading of ["## AC / DoD matrix", "## AC/DoD matrix"]) {
    for (const ac of ["### AC", "## AC"]) {
      const real = `${ac}\n- [ ] real\n`;
      const matrix = `${matrixHeading}\n${MATRIX}\n`;
      for (const body of [real + matrix, matrix + real]) {
        assert.deepEqual(detectIssueRefinementArtifact({ body }).uncheckedAcItems, ["real"], body);
      }
    }
  }
});

test("a lone matrix-named checklist section is still read as acceptance criteria", () => {
  const body = "## AC / DoD\n- [ ] real\n";
  assert.deepEqual(detectIssueRefinementArtifact({ body }).uncheckedAcItems, ["real"]);
});

test("a decorated Non-goals heading wins over a deeper Explicit non-goals heading", () => {
  const body = "## Non-goals (v2)\n- first\n## Context\n### Explicit non-goals\n- second\n";
  assert.deepEqual(extractSpecFromBody(body).nonGoals, ["first"]);
});

test("a matrix nested under an empty Non-goals section does not count as Non-goals text", () => {
  for (const table of [MATRIX, "| Criterion | Evidence |\n|---|---|\n| AC1 | D1 |"]) {
    const empty = `## Non-goals\n### AC / DoD matrix\n${table}\n`;
    assert.equal(detectIssueRefinementArtifact({ body: empty }).hasNonGoals, false, table);
    assert.equal(missingNonGoals(empty), true, table);
    const filled = `## Non-goals\n- n1\n### AC / DoD matrix\n${table}\n`;
    assert.equal(detectIssueRefinementArtifact({ body: filled }).hasNonGoals, true, table);
    assert.equal(missingNonGoals(filled), false, table);
  }
});

test("a matrix table directly under the Non-goals heading does not count as Non-goals text", () => {
  const body = `## Non-goals\n\n${MATRIX}\n`;
  assert.equal(detectIssueRefinementArtifact({ body }).hasNonGoals, false);
  assert.equal(missingNonGoals(body), true);
  assert.equal(prBodyRefusesNonGoals(body), true);
  assert.deepEqual(extractSpecFromBody(body).nonGoals, []);
});

test("a bullet below a matrix table nested under Non-goals stays in the Non-goals text", () => {
  const body = `## Non-goals\n### AC / DoD matrix\n${MATRIX}\n- no UI\n`;
  assert.deepEqual(extractSpecFromBody(body).nonGoals, ["no UI"]);
  assert.equal(detectIssueRefinementArtifact({ body }).hasNonGoals, true);
  assert.equal(missingNonGoals(body), false);
});

const assertHasNonGoals = (body) => {
  assert.equal(detectIssueRefinementArtifact({ body }).hasNonGoals, true);
  assert.equal(missingNonGoals(body), false);
  assert.equal(prBodyRefusesNonGoals(body), false);
};

test("prose with a pipe above a matrix table stays in the Non-goals text", () => {
  assertHasNonGoals(`## Non-goals\nNo change to the \`foo | bar\` syntax.\n\n${MATRIX}\n`);
});

test("a second table that is no matrix stays in the Non-goals text beside a matrix", () => {
  assertHasNonGoals(`## Non-goals\n${MATRIX}\n\n| Option | Reason |\n|---|---|\n| a new shell | another slice owns it |\n`);
});

test("a bullet with a pipe directly below a matrix table stays in the Non-goals items", () => {
  const body = `## Non-goals\n### AC / DoD matrix\n${MATRIX}\n- no \`a | b\` syntax\n`;
  assert.deepEqual(extractSpecFromBody(body).nonGoals, ["no `a | b` syntax"]);
  assertHasNonGoals(body);
});

test("a table that is no matrix counts as Non-goals text", () => {
  const body = "## Non-goals\n| Option | Reason |\n|---|---|\n| a new shell | another slice owns it |\n";
  assert.equal(detectIssueRefinementArtifact({ body }).hasNonGoals, true);
  assert.equal(missingNonGoals(body), false);
});

test("a document title that starts with an alias does not read the document as Non-goals", () => {
  const body = `# Out of scope label handling\n## Problem\ntext\n## AC / DoD matrix\n${MATRIX}\n`;
  assert.equal(detectIssueRefinementArtifact({ body }).hasNonGoals, false);
  assert.equal(missingNonGoals(body), true);
  assert.equal(prBodyRefusesNonGoals(body), true);
  assert.deepEqual(extractSpecFromBody(body).nonGoals, []);
});

test("a document title that starts with an alias does not read the document as Definition of done", () => {
  const body = "# Done badge for queue cards\n## Acceptance criteria\n- [ ] the feature works\n## Tasks\n- [ ] draw the badge\n";
  assert.deepEqual(detectIssueRefinementArtifact({ body }).dodItems, []);
  assert.deepEqual(extractSpecFromBody(body).definitionOfDone, []);
});

for (const heading of ["Explicit non-goals", "Out of scope"]) {
  test(`a document title that starts with Non-goals does not hide ## ${heading}`, () => {
    const body = `# Non-goals check reads the wrong heading\n## AC / DoD matrix\n${MATRIX}\n## ${heading}\n- no UI\n`;
    assertHasNonGoals(body);
    assert.equal(prBodyRefusesNonGoals(body), false);
    assert.deepEqual(extractSpecFromBody(body).nonGoals, ["no UI"]);
  });
}

test("a document title that starts with Non-goals does not count without a filled Non-goals section", () => {
  for (const section of ["## Problem\ntext", "## Explicit non-goals\n"]) {
    const body = `# Non-goals check reads the wrong heading\n${section}`;
    assert.equal(detectIssueRefinementArtifact({ body }).hasNonGoals, false, section);
    assert.equal(missingNonGoals(body), true, section);
    assert.equal(prBodyRefusesNonGoals(body), true, section);
  }
});

test("a document title that starts with Acceptance criteria does not hide ## AC", () => {
  const body = "# Acceptance criteria parser\n## AC\n- [ ] the feature works\n";
  assert.deepEqual(detectIssueRefinementArtifact({ body }).acItems, ["the feature works"]);
  assert.deepEqual(extractSpecFromBody(body).acceptanceCriteria, ["the feature works"]);
});

test("a decorated level-1 Non-goals heading is read when no deeper heading matches", () => {
  const body = "# Non-goals (v2)\n- no UI";
  assertHasNonGoals(body);
  assert.deepEqual(extractSpecFromBody(body).nonGoals, ["no UI"]);
});

test("a level-1 section keeps its direct lines, and an exact or deeper name keeps its sub-headings", () => {
  for (const body of ["# Out of scope\n- no UI", "# Non-goals\n## Later\n- no UI", "## Out of scope\n### Later\n- no UI"]) {
    assert.deepEqual(extractSpecFromBody(body).nonGoals, ["no UI"], body);
    assertHasNonGoals(body);
  }
});
