import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "bun:test";

import {
  MALFORMED_AC_DOD_MATRIX_FINDING,
  MISSING_AC_DOD_MATRIX_FINDING,
  MISSING_EXPLICIT_NON_GOALS_FINDING,
  REFINEMENT_SOURCE,
  decideEnqueueRefinementGate,
  detectAcDodMatrix,
  detectIssueRefinementArtifact,
  detectGrillEmbedHeading,
  derivePrChecklistsFromIssueMatrix,
  diffPrBodyAgainstIssue,
  extractChecklistItems,
  extractPrBodyChecklistLabels,
  extractPrBodyUncheckedChecklistItems,
  findUnknownVerifiedItems,
  extractUncheckedChecklistItems,
  isGateOutcomeItem,
  parseMarkdownSections,
  renderPrChecklistSections,
  validatePrBodySpec,
} from "../src/loop/issue-refinement-artifact.mjs";

// #1866: a refined tracker-backed issue body carries an explicit Non-goals
// section (loop-grill / artifact-authority contract). Fixture suffix shared by
// every "artifact present" fixture below.
const NGOALS = "\n\n## Non-goals\n\n- None beyond the stated scope.\n";
// #1951: the refinement floor is the authoritative AC→DoD mapping MATRIX (a
// two-column semantic table), not duplicate issue-side checklists. Every
// "matrix present" fixture pairs the matrix with Non-goals.
const MATRIX = [
  "",
  "## AC / DoD matrix",
  "",
  "| Criterion outcome | Required completion evidence |",
  "|---|---|",
  "| AC1 — the feature works end to end | D1 — a focused test proves the feature works |",
  "| AC2 — the edge case is handled | D2 — a regression test pins the edge case |",
  "",
].join("\n");

test("parseMarkdownSections returns heading boundaries", () => {
  const sections = parseMarkdownSections("## Problem\n\nText.\n\n## Acceptance criteria\n\n- [ ] AC1\n");
  assert.deepEqual(
    sections.map((s) => ({ name: s.name, level: s.level, itemCount: extractChecklistItems(s.bodyLines.join("\n")).length })),
    [
      { name: "Problem", level: 2, itemCount: 0 },
      { name: "Acceptance criteria", level: 2, itemCount: 1 },
    ],
  );
});

// ---------------------------------------------------------------------------
// #1951: AC→DoD mapping-matrix detection (detectAcDodMatrix)
// ---------------------------------------------------------------------------

test("detectAcDodMatrix finds a valid semantic mapping table under a matrix heading", () => {
  const m = detectAcDodMatrix("## Problem\n\nX\n" + MATRIX);
  assert.equal(m.found, true);
  assert.equal(m.valid, true);
  assert.equal(m.rowCount, 2);
  assert.deepEqual(m.rows.map((r) => r.criterion), [
    "AC1 — the feature works end to end",
    "AC2 — the edge case is handled",
  ]);
});

test("detectAcDodMatrix recognizes a criterion/evidence table with no matrix heading", () => {
  const body = [
    "## Details", "",
    "| Acceptance criterion | Completion evidence |",
    "|---|---|",
    "| the parser rejects bad input | a negative test covers the bad input |",
    "",
  ].join("\n");
  const m = detectAcDodMatrix(body);
  assert.equal(m.found, true);
  assert.equal(m.valid, true);
});

test("detectAcDodMatrix reports found+invalid for an identifier-only/tautological table", () => {
  const body = [
    "## AC / DoD matrix", "",
    "| AC | DoD |",
    "|---|---|",
    "| AC1 | D1 |",
    "| AC2 | D2 |",
    "",
  ].join("\n");
  const m = detectAcDodMatrix(body);
  assert.equal(m.found, true);
  assert.equal(m.valid, false);
  assert.match(m.reason, /identifier-only|tautological/);
});

test("#1951/Copilot detectAcDodMatrix accepts a terse-but-real row (>=1 prose word per cell), rejects only identifier-only cells", () => {
  const body = [
    "## AC / DoD matrix", "",
    "| Criterion | Evidence |",
    "|---|---|",
    "| Feature works | Tested |",
    "",
  ].join("\n");
  const m = detectAcDodMatrix(body);
  assert.equal(m.found, true);
  assert.equal(m.valid, true, "a terse mapping (one prose word per cell) is a real mapping, not identifier-only");
  // But a bare-identifier cell (0 prose words) is still rejected.
  const idOnly = detectAcDodMatrix("## AC / DoD matrix\n\n| AC | DoD |\n|---|---|\n| AC1 | done work |\n");
  // col0 "AC1" has 0 prose words → row not semantic → invalid.
  assert.equal(idOnly.valid, false);
});

test("detectAcDodMatrix reports found+invalid for a header/separator-only (empty) table", () => {
  const body = "## AC → DoD mapping\n\n| Criterion | Evidence |\n|---|---|\n";
  const m = detectAcDodMatrix(body);
  assert.equal(m.found, true);
  assert.equal(m.valid, false);
  assert.match(m.reason, /empty/);
});

test("detectAcDodMatrix reports not-found when no qualifying table exists", () => {
  const m = detectAcDodMatrix("## Problem\n\nprose only, no table\n");
  assert.equal(m.found, false);
  assert.equal(m.valid, false);
});

test("detectAcDodMatrix ignores an unrelated (non-criterion/evidence) table", () => {
  const body = [
    "## Config", "",
    "| Old key | New key |",
    "|---|---|",
    "| queue.board | tracker.board |",
    "",
  ].join("\n");
  const m = detectAcDodMatrix(body);
  assert.equal(m.found, false);
});

test("#1951 detectAcDodMatrix does not mistake a generic status table (Outcome/Done) for the matrix without a matrix heading", () => {
  const body = [
    "## Progress", "",
    "| Outcome | Done |",
    "|---|---|",
    "| the parser handles input | yes it is finished |",
    "",
  ].join("\n");
  assert.equal(detectAcDodMatrix(body).found, false);
  // The same rows DO qualify once placed under an explicit matrix heading.
  const withHeading = "## AC / DoD matrix\n\n" + body.split("\n").slice(2).join("\n");
  assert.equal(detectAcDodMatrix(withHeading).valid, true);
});

test("detectAcDodMatrix skips a fenced table (anti-spoof)", () => {
  const body = [
    "## AC / DoD matrix", "",
    "```",
    "| Criterion outcome | Required completion evidence |",
    "|---|---|",
    "| AC1 — real work | D1 — a test |",
    "```",
    "",
  ].join("\n");
  const m = detectAcDodMatrix(body);
  assert.equal(m.found, false);
});

// A 3-column matrix with a leading index column: the criterion and evidence
// columns must resolve BY HEADER NAME, so the index column shifts them to
// positions 1 and 2. The `## Acceptance criteria / Definition of Done` heading
// matches no matrix-section pattern, so detection here comes from the named
// columns alone.
test("detectAcDodMatrix accepts a 3-column matrix with a leading index column, resolving columns by header name", () => {
  const body = [
    "## Acceptance criteria / Definition of Done", "",
    "| # | Acceptance criterion | Definition of Done |",
    "|---|----------------------|--------------------|",
    "| AC1 | The schema accepts the documented config. | QueueConfig accepts statusColumns and stateColumnMap. |",
    "| AC2 | A consumer config loads. | Config load reports no validation error. |",
    "",
  ].join("\n");
  const m = detectAcDodMatrix(body);
  assert.equal(m.found, true);
  assert.equal(m.valid, true);
  assert.equal(m.rowCount, 2);
  // criterion/evidence read from the NAMED columns, never the index cell.
  assert.deepEqual(m.rows, [
    { criterion: "The schema accepts the documented config.", evidence: "QueueConfig accepts statusColumns and stateColumnMap.", rowNumber: 1 },
    { criterion: "A consumer config loads.", evidence: "Config load reports no validation error.", rowNumber: 2 },
  ]);
});

test("detectAcDodMatrix accepts a 3-column matrix with an empty leading header column", () => {
  const body = [
    "## Acceptance criteria / Definition of Done", "",
    "|  | Acceptance criterion | Definition of Done |",
    "|---|---|---|",
    "| 1 | The parser accepts indexed rows. | A unit test covers the indexed shape. |",
    "",
  ].join("\n");
  const m = detectAcDodMatrix(body);
  assert.equal(m.found, true);
  assert.equal(m.valid, true);
  assert.equal(m.rowCount, 1);
  assert.deepEqual(m.rows, [
    { criterion: "The parser accepts indexed rows.", evidence: "A unit test covers the indexed shape.", rowNumber: 1 },
  ]);
});

test("detectAcDodMatrix still fails closed on an identifier-only indexed matrix (rowIsSemantic unrelaxed)", () => {
  const body = [
    "## Acceptance criteria / Definition of Done", "",
    "| No | Acceptance criterion | Definition of Done |",
    "|---|---|---|",
    "| 1 | AC1 | D1 |",
    "| 2 | AC2 | D2 |",
    "",
  ].join("\n");
  const m = detectAcDodMatrix(body);
  assert.equal(m.found, true);
  assert.equal(m.valid, false);
  assert.match(m.reason, /identifier-only|tautological/);
});

test("detectAcDodMatrix still fails closed on an empty (header-only) indexed matrix", () => {
  const body = [
    "## Acceptance criteria / Definition of Done", "",
    "| # | Acceptance criterion | Definition of Done |",
    "|---|---|---|",
    "",
  ].join("\n");
  const m = detectAcDodMatrix(body);
  assert.equal(m.found, true);
  assert.equal(m.valid, false);
  assert.match(m.reason, /empty/);
});

test("detectAcDodMatrix keeps an escaped pipe inside a cell and drops the backslash", () => {
  const body = [
    "## Acceptance criteria / Definition of Done", "",
    "| Acceptance criterion | Definition of Done |",
    "|---|---|",
    "| AC1 the grep alternation finds both words | D1 a test greps for `foo\\|bar` and passes |",
    "| AC2 a path like C:\\dir is kept as is | D2 the cell ends with \\| |",
    "",
  ].join("\n");
  const m = detectAcDodMatrix(body);
  assert.equal(m.valid, true);
  assert.equal(m.rowCount, 2);
  assert.equal(m.rows.length, 2);
  assert.equal(m.rows[1].criterion, "AC2 a path like C:\\dir is kept as is");
  assert.equal(m.rows[1].evidence, "D2 the cell ends with |");
  assert.equal(m.rows[0].criterion, "AC1 the grep alternation finds both words");
  assert.equal(m.rows[0].evidence, "D1 a test greps for `foo|bar` and passes");
});

// ---------------------------------------------------------------------------
// #1951: derivePrChecklistsFromIssueMatrix (PR projection)
// ---------------------------------------------------------------------------

test("derivePrChecklistsFromIssueMatrix projects list-form AC/DoD checklists from the matrix (no table, no cell checkboxes)", () => {
  const { acChecklist, dodChecklist, markdown } = derivePrChecklistsFromIssueMatrix({
    body: "## Problem\n\nX\n" + MATRIX,
  });
  assert.deepEqual(acChecklist, [
    "AC1 — the feature works end to end",
    "AC2 — the edge case is handled",
  ]);
  assert.deepEqual(dodChecklist, [
    "D1 — a focused test proves the feature works",
    "D2 — a regression test pins the edge case",
  ]);
  // List-form checkboxes, never a table, never a checkbox inside a table cell.
  assert.match(markdown, /## Acceptance criteria\n\n- \[ \] AC1 —/);
  assert.match(markdown, /## Definition of done\n\n- \[ \] D1 —/);
  assert.doesNotMatch(markdown, /\|/);
});

test("derivePrChecklistsFromIssueMatrix accepts a pre-parsed matrix", () => {
  const matrix = detectAcDodMatrix("## Problem\n\nX\n" + MATRIX);
  const { acChecklist } = derivePrChecklistsFromIssueMatrix({ matrix });
  assert.equal(acChecklist.length, 2);
});

test("#1951 derivePrChecklistsFromIssueMatrix dedupes repeated criterion/evidence rows", () => {
  const body = [
    "## AC / DoD matrix", "",
    "| Criterion outcome | Required completion evidence |",
    "|---|---|",
    "| the feature works end to end | a focused test proves the feature works |",
    "| the feature works end to end | a focused test proves the feature works |",
    "",
  ].join("\n");
  const { acChecklist, dodChecklist } = derivePrChecklistsFromIssueMatrix({ body });
  assert.deepEqual(acChecklist, ["the feature works end to end"]);
  assert.deepEqual(dodChecklist, ["a focused test proves the feature works"]);
});

test("derivePrChecklistsFromIssueMatrix renders gate and merge outcomes as prose, never as a checkbox", () => {
  const gateRow = "draft_gate and pre_approval_gate pass on the final head; merge only on a full gate pass";
  const body = [
    "## AC / DoD matrix", "",
    "| Criterion outcome | Required completion evidence |",
    "|---|---|",
    "| the feature works end to end | a focused test proves the feature works |",
    `| the change is reviewed | ${gateRow} |`,
    "| the `pre_approval_gate` next-action row in the contract describes the automatic tick | a contract test pins the row wording |",
    "",
  ].join("\n");
  const { acChecklist, dodChecklist, gateOutcomes, markdown } = derivePrChecklistsFromIssueMatrix({ body });
  assert.deepEqual(gateOutcomes, ["the change is reviewed", gateRow], "the whole row moves to the prose");
  assert.equal(dodChecklist.includes(gateRow), false);
  assert.ok(acChecklist.includes("the `pre_approval_gate` next-action row in the contract describes the automatic tick"));
  // No generated checkbox depends on a gate being evaluated.
  const checkboxes = markdown.split("\n").filter((line) => /^- \[ \] /.test(line));
  assert.ok(checkboxes.length > 0);
  for (const line of checkboxes) assert.equal(isGateOutcomeItem(line.slice(6)), false, line);
  assert.match(markdown, /\nGate and merge outcomes are not checkboxes; the gates and merge-pr enforce them: the change is reviewed; draft_gate and pre_approval_gate pass on the final head; merge only on a full gate pass\.\n/);
});

test("isGateOutcomeItem stays narrow: no row of a real tool-behavior matrix is a gate outcome", async () => {
  const body = await readFile(new URL("./fixtures/refinement/gate-tick-issue-matrix.md", import.meta.url), "utf8");
  const matrix = detectAcDodMatrix(body);
  assert.equal(matrix.rows.length, 11);
  for (const row of matrix.rows) {
    assert.equal(isGateOutcomeItem(row.criterion), false, row.criterion);
    assert.equal(isGateOutcomeItem(row.evidence), false, row.evidence);
  }
  assert.deepEqual(derivePrChecklistsFromIssueMatrix({ matrix }).gateOutcomes, []);
  for (const outcome of [
    "draft_gate and pre_approval_gate pass on the final head; merge only on a full gate pass",
    "`draft_gate` and `pre_approval_gate` pass on the final head",
    "the pre_approval_gate is clean at the final head",
    "merge only on a full gate pass",
    "the merge happens only on a full gate pass",
    "Merge happens only after a clean pre_approval_gate",
    "the PR is merged only after a full gate pass",
    "draft_gate and pre_approval_gate both pass",
  ]) {
    assert.equal(isGateOutcomeItem(outcome), true, outcome);
  }
});

test("isGateOutcomeItem needs an explicit gate subject and lifecycle merge phrasing", () => {
  for (const item of [
    "The gate passes a --head-sha flag to the consolidator",
    "the gate stays clean when no finding remains",
    "CI gates pass",
    "The gate succeeds when the ledger is clean",
    "A test asserts a branch that was merged is skipped",
    "merge queue merges only green PRs",
    "a draft PR is merged into main by merge-pr when checks pass",
    "The pre_approval_gate passes only when every AC box is ticked",
    "upsert-checkpoint-verdict refuses clean unless pre_approval_gate is clean on the head",
    "A draft_gate fan-out on a ready PR whose draft_gate passed is refused",
    "auto-merge merges only on an APPROVED review",
    "Merge only after the data backfill has run in staging",
    "merge only on green CI is enforced by merge-pr refusing a red head",
    "merge only on a full gate pass is enforced by merge-pr",
    "draft_gate passes on the final head and the release notes are published",
    "pre_approval_gate is clean on the head that also bumps the version",
    "pre_approval_gate passes on a head where the data backfill has run in staging",
  ]) {
    assert.equal(isGateOutcomeItem(item), false, item);
  }
});

test("derivePrChecklistsFromIssueMatrix fails closed on a missing/malformed matrix", () => {
  assert.throws(
    () => derivePrChecklistsFromIssueMatrix({ body: "## Problem\n\nno table\n" }),
    (err) => err.code === "MALFORMED_MATRIX_SOURCE",
  );
  assert.throws(
    () => derivePrChecklistsFromIssueMatrix({ body: "## AC / DoD matrix\n\n| AC | DoD |\n|---|---|\n| AC1 | D1 |\n" }),
    (err) => err.code === "MALFORMED_MATRIX_SOURCE",
  );
});

test("derivePrChecklistsFromIssueMatrix fails closed when a checklist would hold only gate outcomes", () => {
  const matrixBody = (rows) => [
    "## AC / DoD matrix", "",
    "| Criterion outcome | Required completion evidence |",
    "|---|---|",
    ...rows,
    "",
  ].join("\n");
  for (const body of [
    matrixBody(["| the feature works end to end | merge only on a full gate pass |"]),
    matrixBody(["| draft_gate and pre_approval_gate pass on the final head | a focused test proves the feature works |"]),
  ]) {
    assert.throws(
      () => derivePrChecklistsFromIssueMatrix({ body }),
      (err) => err.code === "MALFORMED_MATRIX_SOURCE" && /would be empty/.test(err.message),
    );
  }
});

// A multi-slice matrix shaped like the issue 3783 and issue 3784 matrices: a Slice column, one row of the whole issue (empty cell) and a Merge conditions line.
const SLICE_MATRIX = [
  "## AC / DoD matrix", "",
  "| Slice | Acceptance criterion | Completion evidence |",
  "|---|---|---|",
  "| pack | the pack slice packs the units | a pack test proves the units |",
  "| judge | the judge slice drops the track | a judge test proves the drop |",
  "|  | each slice PR carries its source and tests | the slice PR diff shows source and tests |",
  "",
  "Merge conditions, outside the checklist: draft_gate and pre_approval_gate pass on each slice PR's final head.",
  "",
].join("\n");

test("detectAcDodMatrix returns each row's Slice cell only when the matrix has a Slice column", () => {
  assert.deepEqual(detectAcDodMatrix(SLICE_MATRIX).rows.map((r) => r.slice), ["pack", "judge", ""]);
  assert.ok(detectAcDodMatrix(MATRIX).rows.every((r) => !("slice" in r)));
});

test("derivePrChecklistsFromIssueMatrix selects the rows of the PR's slice", () => {
  const acOf = (slice) => derivePrChecklistsFromIssueMatrix({ body: SLICE_MATRIX, slice }).acChecklist;
  assert.equal(acOf(null).length, 3, "a PR without a slice line renders every row");
  assert.deepEqual(acOf({ keyword: "Refs", sliceId: "pack" }), ["the pack slice packs the units"]);
  assert.deepEqual(acOf({ keyword: "Closes", sliceId: "pack" }), ["the pack slice packs the units", "each slice PR carries its source and tests"]);
  assert.equal(derivePrChecklistsFromIssueMatrix({ body: "## Problem\n\nX\n" + MATRIX, slice: { keyword: "Closes", sliceId: "pack" } }).acChecklist.length, 2, "no Slice column renders every row");
});

test("derivePrChecklistsFromIssueMatrix refuses a Refs slice PR the matrix cannot place", () => {
  const refused = (body, slice) => assert.throws(() => derivePrChecklistsFromIssueMatrix({ body, slice }), (err) => err.code === "SLICE_UNRESOLVED");
  refused("## Problem\n\nX\n" + MATRIX, { keyword: "Refs", sliceId: "pack" });
  refused(SLICE_MATRIX, { keyword: "Refs", sliceId: "nobody" });
  refused(SLICE_MATRIX, { keyword: "Closes", sliceId: "nobody" });
});

test("derivePrChecklistsFromIssueMatrix moves a whole row to the outcome prose when either cell is a merge condition", () => {
  const body = [
    "## AC / DoD matrix", "",
    "| Criterion outcome | Required completion evidence |",
    "|---|---|",
    "| the feature works end to end | a focused test proves the feature works |",
    "| DoD: Gate evidence at the final head. | Clean draft_gate and pre_approval_gate verdicts. |",
    "| Operator's size approval is recorded. | The approve-merge marker names the head. |",
    "",
  ].join("\n");
  const { acChecklist, dodChecklist, gateOutcomes, markdown } = derivePrChecklistsFromIssueMatrix({ body });
  assert.deepEqual(acChecklist, ["the feature works end to end"]);
  assert.deepEqual(dodChecklist, ["a focused test proves the feature works"]);
  assert.equal(gateOutcomes.length, 4);
  assert.equal(markdown.split("\n").filter((line) => line.startsWith("- [ ] ")).length, 2);
  assert.equal(isGateOutcomeItem("the operator’s size approval is recorded"), true);
});

test("derivePrChecklistsFromIssueMatrix renders a merge-condition phrase in one of several clauses as outcome prose", () => {
  const body = [
    "## AC / DoD matrix", "",
    "| Criterion outcome | Required completion evidence |",
    "|---|---|",
    "| the feature works end to end | a focused test proves it |",
    "| the tool refuses a bad flag | a refusal test; gate evidence at the final head |",
    "| the tool refuses a bad value; the operator's size approval is recorded | a value test |",
    "",
  ].join("\n");
  const { acChecklist, dodChecklist, gateOutcomes, markdown } = derivePrChecklistsFromIssueMatrix({ body });
  assert.deepEqual(acChecklist, ["the feature works end to end"]);
  assert.deepEqual(dodChecklist, ["a focused test proves it"]);
  assert.equal(gateOutcomes.length, 4);
  assert.equal(markdown.split("\n").filter((line) => line.startsWith("- [ ] ")).length, 2);
});

const TYPED_MATRIX = [
  "## AC / DoD matrix", "",
  "| Slice | Item | Type (AC/DoD/Non-goal) | Status (Met/Partial/Unmet/Unverified) | Evidence | Notes |",
  "|---|---|---|---|---|---|",
  "| S1 | the pack slice packs the units | AC | Unmet | a pack fixture test | |",
  "| S1 | the pack slice keeps its refusals | AC | Unmet | R1, R2 | |",
  "| S1 | changelog fragment recorded | DoD | Unmet | the fragment file | |",
  "| S2 | the judge slice scores the units | AC | Unmet | a judge fixture test | |",
  "|  | every slice PR carries its tests | AC | Unmet | a test in each slice diff | |",
  "|  | the docs name the slice rule | DoD | Unmet | the doc diff | |",
  "| S1 | no change to the refiner output | Non-goal | Met | none | |",
  "| | no migration of old verdicts | Non-goal | Met | none | |",
  "",
].join("\n");
// The matrix of issue 3275, which has no Slice column.
const TYPED_NO_SLICE_MATRIX = [
  "## AC / DoD matrix", "",
  "| Item | Type (AC/DoD/Non-goal) | Status (Met/Partial/Unmet/Unverified) | Evidence | Notes |",
  "|---|---|---|---|---|",
  "| Writing a gate context with a tmp root that the reviewer guard would reject fails at write time, before any reviewer dispatches. The error names the expected root. | AC | Met | Tests 1 and 2; check in `main()` before the ordering tripwire | Refined: no GitHub read, artifact write or retirement happens first |",
  "| With `--repo-root <worktree>` and no `--tmp-root`, the bundle lands where the reviewers can read it. | AC | Met | Test 3; default `tmp` resolves against `repoRoot` | Already true; pinned by test |",
  "| A regression test covers a worktree nested under the main checkout's `tmp/`. | AC | Met | Tests 1 and 3 | Fixture uses `git worktree add` under `<main>/tmp/worktrees/dev-loops/issue-N` |",
  "| The writer and the reviewer guard share one exported path-containment predicate. | DoD | Met | Simplest design | Proposed DoD |",
  "| The refusal returns a `recovery` that reruns the command without `--tmp-root` and drops the same root from the round's later gate CLIs, and a test asserts the text. | DoD | Met | Test 1 | `RECOVERY-COMMAND-REQUIRED`; this is the named recovery of the new fail-closed refusal |",
  "| The `--tmp-root` USAGE entry of `write-gate-context.mjs` states the refusal. | DoD | Met | In scope | Proposed DoD |",
  "| A changelog fragment under `changes/` describes the refusal (ADR 0077). | DoD | Met | In scope | Proposed DoD |",
  "| The targeted tests pass, and `gate resolve-validation` records the full validation. | DoD | Met | Validation | Proposed DoD |",
  "| No code comment added by this change cites an issue or PR number (`LOCAL-COMMENT-DISCIPLINE`); `pr create` passes its comment-discipline check. | DoD | Met | `pr create` | Added 2026-12-14 after `pr create` refused a comment ending in an issue number |",
  "| Changing where lane worktrees live. | Non-goal | Met | Non-goals | No worktree path change |",
  "| Relaxing the guard for paths outside the round's recorded context. | Non-goal | Met | Non-goals | The reviewer guard predicate is extracted unchanged |",
  "",
].join("\n");

test("renderPrChecklistSections renders a typed matrix: AC items as criteria, prose evidence and DoD items as done, no non-goal", () => {
  const render = (head) => renderPrChecklistSections({ prBody: `${head}\n\n## Objective\n\nShip.\n`, issueBody: TYPED_MATRIX });
  const closing = render("Closes #7 [slice: S1]");
  assert.match(closing, /## Acceptance criteria\n\n- \[ \] the pack slice packs the units\n- \[ \] the pack slice keeps its refusals\n- \[ \] every slice PR carries its tests\n/u);
  assert.match(closing, /## Definition of done\n\n- \[ \] a pack fixture test\n- \[ \] changelog fragment recorded\n- \[ \] a test in each slice diff\n/u);
  assert.doesNotMatch(closing, /Non-goal|no change to the refiner|no migration|R1|judge/u);
  const refs = render("Refs #7 [slice: S1]");
  assert.doesNotMatch(refs, /every slice PR carries its tests|a test in each slice diff|the docs name the slice rule|no change to the refiner/u);
  assert.match(refs, /- \[ \] changelog fragment recorded/u);
  assert.match(refs, /- \[ \] the pack slice packs the units\n- \[ \] the pack slice keeps its refusals\n/u);
  assert.match(closing, /- \[ \] the docs name the slice rule/u);
  const whole = renderPrChecklistSections({ prBody: "Closes #7\n\n## Objective\n\nShip.\n", issueBody: TYPED_NO_SLICE_MATRIX });
  const acSection = whole.split("## Definition of done")[0];
  const dodSection = whole.split("## Definition of done")[1];
  assert.equal(acSection.split("\n").filter((l) => l.startsWith("- [ ] ")).length, 3);
  assert.match(acSection, /- \[ \] A regression test covers a worktree nested under the main checkout's `tmp\/`\./u);
  assert.match(dodSection, /- \[ \] Tests 1 and 2; check in `main\(\)` before the ordering tripwire/u);
  assert.match(dodSection, /- \[ \] The writer and the reviewer guard share one exported path-containment predicate\./u);
  assert.equal(dodSection.split("\n").filter((l) => l.startsWith("- [ ] ")).length, 9);
  assert.doesNotMatch(whole, /lane worktrees|Relaxing the guard/u);
});

test("a typed matrix without an Evidence column renders its AC row with empty evidence and does not throw", () => {
  const body = "## AC / DoD matrix\n\n| Item | Type (AC/DoD/Non-goal) |\n|---|---|\n| the checker reports the drift | AC |\n| the docs name the rule | DoD |\n";
  assert.deepEqual(detectAcDodMatrix(body).rows.map(({ criterion, evidence }) => ({ criterion, evidence })), [
    { criterion: "the checker reports the drift", evidence: "" },
    { criterion: "", evidence: "the docs name the rule" },
  ]);
});

test("a short typed DoD row without an Evidence cell is kept", () => {
  const body = "## AC / DoD matrix\n\n| Slice | Item | Type (AC/DoD/Non-goal) | Evidence |\n|---|---|---|---|\n| S1 | the doc names the rule | DoD |\n";
  assert.deepEqual(detectAcDodMatrix(body).rows.map(({ criterion, evidence }) => ({ criterion, evidence })), [
    { criterion: "", evidence: "the doc names the rule" },
  ]);
});

test("a typed Type cell wrapped in bold or backticks is read as AC or DoD", () => {
  const body = "## AC / DoD matrix\n\n| Item | Type (AC/DoD/Non-goal) | Evidence |\n|---|---|---|\n| the checker reports the drift | **AC** | a checker unit test |\n| the docs name the rule | `DoD` | none |\n";
  assert.deepEqual(detectAcDodMatrix(body).rows.map(({ criterion, evidence }) => ({ criterion, evidence })), [
    { criterion: "the checker reports the drift", evidence: "a checker unit test" },
    { criterion: "", evidence: "the docs name the rule" },
  ]);
});

test("a second Type column does not become the Evidence column", () => {
  const body = "## AC / DoD matrix\n\n| Item | Type (AC/DoD/Non-goal) | Type of evidence | Evidence |\n|---|---|---|---|\n| the checker reports the drift | AC | unit | a checker unit test |\n";
  assert.equal(detectAcDodMatrix(body).rows[0].evidence, "a checker unit test");
});

test("a typed matrix with only identifier-only Item cells is found and invalid", () => {
  const body = "## AC / DoD matrix\n\n| Item | Type (AC/DoD/Non-goal) | Evidence |\n|---|---|---|\n| AC1 | AC | D1 |\n| D1 | DoD | AC1 |\n";
  const { found, valid } = detectAcDodMatrix(body);
  assert.deepEqual([found, valid], [true, false]);
});

test("a typed header outside a matrix heading is not read as a typed matrix", () => {
  const body = "## Notes\n\n| Item | Type (AC/DoD/Non-goal) | Evidence |\n|---|---|---|\n| the checker reports the drift | AC | a checker unit test |\n";
  assert.deepEqual([detectAcDodMatrix(body).found], [false]);
});

test("detectAcDodMatrix reads a typed matrix by header name and drops every non-AC/DoD row", () => {
  const { found, valid, rows } = detectAcDodMatrix(TYPED_MATRIX);
  assert.deepEqual([found, valid], [true, true]);
  assert.deepEqual(rows.map(({ criterion, evidence }) => ({ criterion, evidence })), [
    { criterion: "the pack slice packs the units", evidence: "a pack fixture test" },
    { criterion: "the pack slice keeps its refusals", evidence: "" },
    { criterion: "", evidence: "changelog fragment recorded" },
    { criterion: "the judge slice scores the units", evidence: "a judge fixture test" },
    { criterion: "every slice PR carries its tests", evidence: "a test in each slice diff" },
    { criterion: "", evidence: "the docs name the slice rule" },
  ]);
  const onlyNonGoals = TYPED_MATRIX.split("\n").filter((l) => !/\| (AC|DoD) \|/u.test(l)).join("\n");
  const none = detectAcDodMatrix(onlyNonGoals);
  assert.deepEqual([none.found, none.valid, none.rows.length], [true, false, 0]);
  const unknown = detectAcDodMatrix(TYPED_NO_SLICE_MATRIX.replace("| DoD |", "| Idea |"));
  assert.equal(unknown.rows.length, 8, "3 AC rows and the 5 DoD rows that keep the DoD type");
});

test("detectAcDodMatrix keeps the Item, Slice, Acceptance criterion, Required completion evidence pair shape", () => {
  const body = [
    "## AC / DoD matrix", "",
    "| Item | Slice | Acceptance criterion | Required completion evidence |",
    "|---|---|---|---|",
    "| 1 | S1 | the packer packs the units | a pack fixture test |",
    "",
  ].join("\n");
  assert.deepEqual(detectAcDodMatrix(body).rows.map(({ criterion, evidence, slice }) => ({ criterion, evidence, slice })), [
    { criterion: "the packer packs the units", evidence: "a pack fixture test", slice: "S1" },
  ]);
});

test("renderPrChecklistSections replaces the sections, keeps ticked labels the render holds and writes the Merge conditions line", () => {
  const prBody = "Refs #7 [slice: pack]\n\n## Objective\n\nShip.\n\n## Acceptance criteria\n\n- [x] the pack slice packs the units\n- [x] a label the matrix dropped\n\n## Definition of done\n\n- [ ] hand written\n\nMerge conditions, outside the checklist: stale.\n\n## Non-goals\n\n- none\n";
  const rendered = renderPrChecklistSections({ prBody, issueBody: SLICE_MATRIX });
  assert.match(rendered, /## Acceptance criteria\n\n- \[x\] the pack slice packs the units\n\n/u);
  assert.doesNotMatch(rendered, /a label the matrix dropped|hand written|stale/u);
  assert.match(rendered, /## Definition of done\n\n- \[ \] a pack test proves the units\n\nMerge conditions, outside the checklist: draft_gate and pre_approval_gate pass on each slice PR's final head\.\n\n## Non-goals\n\n- none\n/u);
  assert.equal(renderPrChecklistSections({ prBody: rendered, issueBody: SLICE_MATRIX }), rendered, "a render is idempotent");
});

test("renderPrChecklistSections ignores a slice line of another issue than the rendered one", () => {
  const prBody = "Closes #9\nRefs #10 [slice: nobody]\n\n## Acceptance criteria\n\n- [ ] old\n\n## Definition of done\n\n- [ ] old\n";
  const rendered = renderPrChecklistSections({ prBody, issueBody: SLICE_MATRIX, issue: 9 });
  assert.match(rendered, /the pack slice packs the units/u);
  assert.match(rendered, /the judge slice drops the track/u);
});

test("renderPrChecklistSections keeps a closing or slice reference line that follows the Definition of done items", () => {
  for (const [line, issueBody] of [["Closes #7", SLICE_MATRIX], ["Refs #7 [slice: pack]", SLICE_MATRIX]]) {
    const prBody = `## Acceptance criteria\n\n- [ ] old\n\n## Definition of done\n\n- [ ] old\n${line}\n`;
    const rendered = renderPrChecklistSections({ prBody, issueBody });
    assert.ok(rendered.split("\n").includes(line), line);
    assert.equal(renderPrChecklistSections({ prBody: rendered, issueBody }), rendered, "a render is idempotent");
  }
});

test("renderPrChecklistSections drops ordered and blockquote checkbox rows of the old section and keeps paragraph separation", () => {
  const prBody = "## Acceptance criteria\n\n1. [ ] old ordered\n   wrapped continuation\n2) [x] old paren\n> - [ ] old quote\n- plain old bullet\n\n## Definition of done\n\n- [ ] old\n\nfirst kept paragraph\n\nsecond kept paragraph\n\n---\n";
  const rendered = renderPrChecklistSections({ prBody, issueBody: MATRIX });
  assert.doesNotMatch(rendered, /old ordered|old paren|old quote|plain old bullet|wrapped continuation/u);
  assert.match(rendered, /first kept paragraph\n\nsecond kept paragraph\n\n---\n/u);
  assert.equal(renderPrChecklistSections({ prBody: rendered, issueBody: MATRIX }), rendered, "a render is idempotent");
});

test("detectAcDodMatrix positional fallback skips the Slice column", () => {
  const body = "## AC / DoD matrix\n\n| Slice | Outcome | Proof |\n|---|---|---|\n| pack | the units pack | a test proves it |\n|  | the whole issue holds | a doc proves it |\n";
  const { rows } = detectAcDodMatrix(body);
  assert.deepEqual(rows.map((r) => [r.slice, r.criterion, r.evidence]), [["pack", "the units pack", "a test proves it"], ["", "the whole issue holds", "a doc proves it"]]);
});

test("derivePrChecklistsFromIssueMatrix treats a pr-N slice id as no slice selection", () => {
  assert.equal(derivePrChecklistsFromIssueMatrix({ body: SLICE_MATRIX, slice: { keyword: "Refs", sliceId: "pr-12" } }).acChecklist.length, 3);
});

test("renderPrChecklistSections inserts the sections a body lacks and refuses an unplaceable slice", () => {
  const rendered = renderPrChecklistSections({ prBody: "Closes #7\n\n## Objective\n\nShip.\n", issueBody: "## Problem\n\nX\n" + MATRIX });
  assert.match(rendered, /\n## Acceptance criteria\n\n- \[ \] AC1 —[\s\S]*\n## Definition of done\n\n- \[ \] D1 —/u);
  assert.throws(() => renderPrChecklistSections({ prBody: "Refs #7 [slice: nobody]\n", issueBody: SLICE_MATRIX }), (err) => err.code === "SLICE_UNRESOLVED");
});

// ---------------------------------------------------------------------------
// #1951: detectIssueRefinementArtifact matrix floor
// ---------------------------------------------------------------------------

test("detectIssueRefinementArtifact returns missing for prose-only bodies", () => {
  const result = detectIssueRefinementArtifact({ body: "## Problem\n\nNo ACs.\n\n## Root Cause\n\nBug.\n\n## Fix\n\nCode." });
  assert.equal(result.hasACs, false);
  assert.equal(result.source, REFINEMENT_SOURCE.MISSING);
  assert.equal(result.finding, "missing_refinement_artifact");
  assert.deepEqual(result.acItems, []);
  assert.deepEqual(result.dodItems, []);
});

test("detectIssueRefinementArtifact passes a valid matrix + Non-goals (no issue-side checklists required)", () => {
  const result = detectIssueRefinementArtifact({ body: "## Problem\n\nX\n" + MATRIX + NGOALS });
  assert.equal(result.hasACs, true);
  assert.equal(result.source, REFINEMENT_SOURCE.ISSUE_BODY_MATRIX);
  assert.equal(result.finding, null);
  // acItems/dodItems are projected from the matrix rows for downstream consumers.
  assert.deepEqual(result.acItems, [
    "AC1 — the feature works end to end",
    "AC2 — the edge case is handled",
  ]);
  assert.deepEqual(result.dodItems, [
    "D1 — a focused test proves the feature works",
    "D2 — a regression test pins the edge case",
  ]);
});

test("#1951 AC2: AC content + DoD content + Non-goals but NO matrix fails closed with missing_ac_dod_matrix", () => {
  const result = detectIssueRefinementArtifact({
    body: "## Acceptance criteria\n\n- [ ] AC1\n\n## Definition of done\n\n- [ ] DoD1\n" + NGOALS,
  });
  assert.equal(result.hasACs, false);
  assert.equal(result.finding, MISSING_AC_DOD_MATRIX_FINDING);
  assert.match(result.reason, /mapping matrix/);
  // The parser still extracts the checklist content (migration: readable).
  assert.deepEqual(result.acItems, ["AC1"]);
  assert.deepEqual(result.dodItems, ["DoD1"]);
});

test("#1951 AC2: a malformed/identifier-only matrix fails closed with malformed_ac_dod_matrix", () => {
  const body = [
    "## AC / DoD matrix", "",
    "| AC | DoD |",
    "|---|---|",
    "| AC1 → D1 | |",
    "",
  ].join("\n") + NGOALS;
  const result = detectIssueRefinementArtifact({ body });
  assert.equal(result.hasACs, false);
  assert.equal(result.finding, MALFORMED_AC_DOD_MATRIX_FINDING);
  assert.equal(result.source, REFINEMENT_SOURCE.ISSUE_BODY_MATRIX);
});

test("#1951: interactive issue-side checklists alongside the matrix do not change the pass, and take precedence for acItems", () => {
  const body = [
    "## Acceptance criteria", "", "- [ ] AC1 checklist item", "",
    "## Definition of done", "", "- [ ] DoD1 checklist item", "",
  ].join("\n") + MATRIX + NGOALS;
  const result = detectIssueRefinementArtifact({ body });
  assert.equal(result.hasACs, true);
  assert.equal(result.source, REFINEMENT_SOURCE.ISSUE_BODY_MATRIX);
  assert.equal(result.finding, null);
  // Present checklists take precedence over matrix projection for acItems/dodItems.
  assert.deepEqual(result.acItems, ["AC1 checklist item"]);
  assert.deepEqual(result.dodItems, ["DoD1 checklist item"]);
});

test("detectIssueRefinementArtifact detects a linked refinement doc path (a complete artifact on its own)", () => {
  const result = detectIssueRefinementArtifact({
    body: "## Problem\n\nX\n\nSee `tmp/refinement/532-plan.md` for the matrix.\n" + NGOALS,
    issueNumber: 532,
    resolveLinkedDoc: () => true,
  });
  assert.equal(result.hasACs, true);
  assert.equal(result.source, REFINEMENT_SOURCE.LINKED_DOC);
  assert.equal(result.linkedDoc.found, true);
  assert.equal(result.linkedDoc.path, "tmp/refinement/532-plan.md");
});

test("detectIssueRefinementArtifact rejects a Refinement section without explicit path", () => {
  const result = detectIssueRefinementArtifact({
    body: "## Refinement\n\nA plan lives here.\n",
    issueNumber: 527,
  });
  assert.equal(result.hasACs, false);
  assert.equal(result.source, REFINEMENT_SOURCE.MISSING);
  assert.equal(result.linkedDoc.found, false);
  assert.equal(result.finding, "missing_refinement_artifact");
});

// ---------------------------------------------------------------------------
// decideEnqueueRefinementGate
// ---------------------------------------------------------------------------

test("decideEnqueueRefinementGate enqueues a matrix-refined issue into the pickup column", () => {
  const artifact = detectIssueRefinementArtifact({ body: "## Problem\n\nX\n" + MATRIX + NGOALS });
  const decision = decideEnqueueRefinementGate({ artifact, targetIsPickup: true, auto: false });
  assert.deepEqual(decision, { action: "enqueue" });
});

test("decideEnqueueRefinementGate separates the covers sentence from the re-grill sentence in its reason", () => {
  const artifact = detectIssueRefinementArtifact({ body: "## Problem\n\nX\n" + MATRIX + NGOALS });
  const decision = decideEnqueueRefinementGate({ artifact, targetIsPickup: true, auto: false, specChangedSinceGrill: true });
  assert.equal(decision.action, "block");
  assert.match(decision.reason, /comment covers\. Re-grill the issue/);
});

test("decideEnqueueRefinementGate enqueues a linked-doc-only refined issue into the pickup column", () => {
  const artifact = detectIssueRefinementArtifact({
    body: "## Plan\n\nSee tmp/refinement/10-plan.md for details.\n" + NGOALS,
    resolveLinkedDoc: () => true,
  });
  const decision = decideEnqueueRefinementGate({ artifact, targetIsPickup: true, auto: false });
  assert.deepEqual(decision, { action: "enqueue" });
});

test("#1951 enqueue gate: a checklist-only issue (no matrix) blocks naming the missing mapping matrix", () => {
  const artifact = detectIssueRefinementArtifact({
    body: "## Acceptance criteria\n\n- [ ] AC1\n\n## Definition of done\n\n- [ ] DoD1\n" + NGOALS,
  });
  assert.equal(artifact.finding, MISSING_AC_DOD_MATRIX_FINDING);
  const decision = decideEnqueueRefinementGate({ artifact, targetIsPickup: true, auto: false });
  assert.equal(decision.action, "block");
  assert.match(decision.reason, /mapping matrix/);
  assert.doesNotMatch(decision.reason, /no refinement artifact/);
  assert.deepEqual(decision.missing, ["AC→DoD mapping matrix"]);

  const diverted = decideEnqueueRefinementGate({ artifact, targetIsPickup: true, auto: true });
  assert.equal(diverted.action, "divert");
  assert.deepEqual(diverted.missing, ["AC→DoD mapping matrix"]);
});

test("#1951 enqueue gate: a malformed matrix blocks naming the valid mapping matrix", () => {
  const artifact = detectIssueRefinementArtifact({
    body: "## AC / DoD matrix\n\n| AC | DoD |\n|---|---|\n| AC1 | D1 |\n" + NGOALS,
  });
  assert.equal(artifact.finding, MALFORMED_AC_DOD_MATRIX_FINDING);
  const decision = decideEnqueueRefinementGate({ artifact, targetIsPickup: true, auto: false });
  assert.equal(decision.action, "block");
  assert.match(decision.reason, /malformed|identifier-only|tautological/);
  assert.deepEqual(decision.missing, ["valid AC→DoD mapping matrix"]);
});

test("decideEnqueueRefinementGate blocks an un-refined issue targeting pickup interactively", () => {
  const artifact = detectIssueRefinementArtifact({ body: "## Problem\n\nX\n" });
  const decision = decideEnqueueRefinementGate({ artifact, targetIsPickup: true, auto: false });
  assert.equal(decision.action, "block");
  assert.match(decision.reason, /loop-grill/);
  assert.deepEqual(decision.missing, [
    "AC→DoD mapping matrix (a criterion and evidence table, with a Slice column on a multi-slice issue)",
    "explicit Non-goals section",
    "linked refinement doc",
  ]);
});

test("decideEnqueueRefinementGate diverts an un-refined issue targeting pickup headlessly", () => {
  const artifact = detectIssueRefinementArtifact({ body: "## Problem\n\nX\n" });
  const decision = decideEnqueueRefinementGate({ artifact, targetIsPickup: true, auto: true });
  assert.equal(decision.action, "divert");
  assert.match(decision.reason, /loop-grill/);
  assert.ok(decision.missing.length > 0);
});

test("decideEnqueueRefinementGate enqueues an un-refined issue when the target isn't the pickup column", () => {
  const artifact = detectIssueRefinementArtifact({ body: "## Problem\n\nX\n" });
  const decision = decideEnqueueRefinementGate({ artifact, targetIsPickup: false, auto: false });
  assert.deepEqual(decision, { action: "enqueue" });
});

test("#1951 the generic no-artifact reason states the matrix floor (doc-alone alternative kept)", () => {
  const artifact = detectIssueRefinementArtifact({ body: "## Problem\n\nX\n" });
  const decision = decideEnqueueRefinementGate({ artifact, targetIsPickup: true, auto: false });
  assert.equal(decision.action, "block");
  assert.match(decision.reason, /AC→DoD mapping matrix/);
  assert.match(decision.reason, /complete artifact on its own/);
});

// ---------------------------------------------------------------------------
// #1866: Non-goals required (matrix present but Non-goals absent)
// ---------------------------------------------------------------------------

test("#1866 fails closed when a matrix-bearing issue lacks an explicit Non-goals section", () => {
  const artifact = detectIssueRefinementArtifact({ body: "## Problem\n\nX\n" + MATRIX });
  assert.equal(artifact.hasACs, false);
  assert.equal(artifact.hasNonGoals, false);
  assert.equal(artifact.source, REFINEMENT_SOURCE.ISSUE_BODY_MATRIX);
  assert.equal(artifact.finding, MISSING_EXPLICIT_NON_GOALS_FINDING);
  assert.match(artifact.reason, /Non-goals/);
});

test("#1866 fail-closed propagates: decideEnqueueRefinementGate blocks a Non-goals miss", () => {
  const artifact = detectIssueRefinementArtifact({ body: "## Problem\n\nX\n" + MATRIX });
  const decision = decideEnqueueRefinementGate({ artifact, targetIsPickup: true, auto: false });
  assert.equal(decision.action, "block");
  assert.match(decision.reason, /Non-goals/);
  assert.deepEqual(decision.missing, ["explicit Non-goals section"]);

  const diverted = decideEnqueueRefinementGate({ artifact, targetIsPickup: true, auto: true });
  assert.equal(diverted.action, "divert");
  assert.deepEqual(diverted.missing, ["explicit Non-goals section"]);
});

test("#1866 rejects an empty Non-goals section (heading only, or fenced-only body)", () => {
  const headingOnly = detectIssueRefinementArtifact({ body: "## Problem\n\nX\n" + MATRIX + "\n## Non-goals\n" });
  assert.equal(headingOnly.hasACs, false);
  assert.equal(headingOnly.finding, MISSING_EXPLICIT_NON_GOALS_FINDING);

  const fencedOnly = detectIssueRefinementArtifact({ body: "## Problem\n\nX\n" + MATRIX + "\n## Non-goals\n\n```\n- [ ] spoof\n```\n" });
  assert.equal(fencedOnly.hasACs, false);
  assert.equal(fencedOnly.finding, MISSING_EXPLICIT_NON_GOALS_FINDING);
});

test("#1866 accepts 'out of scope' as an explicit non-goals heading (shared patterns)", () => {
  const artifact = detectIssueRefinementArtifact({
    body: "## Problem\n\nX\n" + MATRIX + "\n## Out of scope\n\n- everything else\n",
  });
  assert.equal(artifact.hasACs, true);
  assert.equal(artifact.finding, null);
});

test("#1866 a linked refinement doc counts only when it resolves (resolveLinkedDoc)", () => {
  const body = "## Plan\n\nSee tmp/refinement/532-plan.md for details.\n" + NGOALS;
  const unresolved = detectIssueRefinementArtifact({
    body,
    issueNumber: 532,
    resolveLinkedDoc: () => false,
  });
  assert.equal(unresolved.hasACs, false);
  assert.equal(unresolved.source, REFINEMENT_SOURCE.MISSING);
  assert.equal(unresolved.finding, "missing_refinement_artifact");
  assert.equal(unresolved.linkedDoc.resolves, false);

  const resolved = detectIssueRefinementArtifact({
    body,
    issueNumber: 532,
    resolveLinkedDoc: (p) => p === "tmp/refinement/532-plan.md",
  });
  assert.equal(resolved.hasACs, true);
  assert.equal(resolved.source, REFINEMENT_SOURCE.LINKED_DOC);
  assert.equal(resolved.linkedDoc.resolves, true);
  assert.equal(resolved.finding, null);
});

test("#1951 a resolvable linked doc WITHOUT an explicit Non-goals section fails closed with missing_explicit_non_goals", () => {
  const artifact = detectIssueRefinementArtifact({
    body: "## Plan\n\nSee tmp/refinement/532-plan.md for the matrix.\n",
    issueNumber: 532,
    resolveLinkedDoc: () => true,
  });
  assert.equal(artifact.hasACs, false);
  assert.equal(artifact.source, REFINEMENT_SOURCE.LINKED_DOC);
  assert.equal(artifact.finding, MISSING_EXPLICIT_NON_GOALS_FINDING);
});

test("a linked doc with no resolveLinkedDoc callback does not satisfy the floor; a confirming callback does", () => {
  const body = "## Plan\n\nSee tmp/refinement/532-plan.md for details.\n" + NGOALS;
  const unconfirmed = detectIssueRefinementArtifact({ body });
  assert.equal(unconfirmed.hasACs, false);
  assert.equal(unconfirmed.linkedDoc.found, true);
  assert.equal("resolves" in unconfirmed.linkedDoc, false);

  const confirmed = detectIssueRefinementArtifact({ body, resolveLinkedDoc: () => true });
  assert.equal(confirmed.hasACs, true);
  assert.equal(confirmed.source, REFINEMENT_SOURCE.LINKED_DOC);
});

test("validatePrBodySpec accepts AC and DoD checkboxes nested under a ### sub-heading", () => {
  const body = [
    "## Objective", "", "Why.", "",
    "## In scope", "", "- thing", "",
    "## Non-goals", "", "- nothing else", "",
    "## Acceptance criteria", "", "### Behavior", "", "- [ ] nested AC", "",
    "## Definition of done", "", "### Checks", "", "- [ ] nested DoD", "",
    "## Open questions", "", "- none", "",
    "Closes #12", "",
  ].join("\n");
  const result = validatePrBodySpec({ body, expectedIssue: 12 });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.acItems, ["nested AC"]);
  assert.deepEqual(result.dodItems, ["nested DoD"]);
});

test("#1866 an unresolved linked doc falls back to the matrix artifact when present", () => {
  const artifact = detectIssueRefinementArtifact({
    body: "## Problem\n\nX\n" + MATRIX + "\n## Plan\n\nSee tmp/refinement/gone.md.\n" + NGOALS,
    resolveLinkedDoc: () => false,
  });
  assert.equal(artifact.hasACs, true);
  assert.equal(artifact.source, REFINEMENT_SOURCE.ISSUE_BODY_MATRIX);
  assert.equal(artifact.finding, null);
});

test("#1866 runPickupRefinementGate anchors linked-doc resolution to the repoRoot option, not ambient cwd", async () => {
  const { runPickupRefinementGate } = await import("../src/loop/issue-refinement-artifact.mjs");
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const pathMod = await import("node:path");

  const repoRoot = mkdtempSync(pathMod.join(tmpdir(), "refine-anchor-"));
  const docDir = pathMod.join(repoRoot, "tmp", "refinement");
  mkdirSync(docDir, { recursive: true });
  writeFileSync(pathMod.join(docDir, "anchor-plan.md"), "# plan\n");
  const body =
    "## Plan\n\nSee tmp/refinement/anchor-plan.md for details.\n" + NGOALS;
  const runChild = async () => ({
    code: 0,
    stdout: JSON.stringify({ body }),
    stderr: "",
  });

  const emptyRoot = mkdtempSync(pathMod.join(tmpdir(), "refine-empty-"));
  try {
    const decision = await runPickupRefinementGate({
      issueNumber: 532,
      repo: "o/r",
      env: {},
      runChild,
      repoRoot,
    });
    assert.equal(decision.action, "enqueue");

    await assert.rejects(
      () =>
        runPickupRefinementGate({
          issueNumber: 532,
          repo: "o/r",
          env: {},
          runChild,
          repoRoot: emptyRoot,
        }),
      (err) => err.code === "MISSING_REFINEMENT_ARTIFACT",
    );
  } finally {
    rmSync(repoRoot, { recursive: true, force: true });
    rmSync(emptyRoot, { recursive: true, force: true });
  }
});

test("startup readiness and the pickup gate agree on a linked-doc-only issue (resolveLinkedDoc)", async () => {
  const { runPickupRefinementGate, buildGrillFactsSnapshot } = await import("../src/loop/issue-refinement-artifact.mjs");
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const pathMod = await import("node:path");

  const repoRoot = mkdtempSync(pathMod.join(tmpdir(), "refine-agree-"));
  mkdirSync(pathMod.join(repoRoot, "tmp", "refinement"), { recursive: true });
  writeFileSync(pathMod.join(repoRoot, "tmp", "refinement", "agree-plan.md"), "# plan\n");
  const body = "## Plan\n\nSee tmp/refinement/agree-plan.md for details.\n" + NGOALS;
  const runChild = async () => ({ code: 0, stdout: JSON.stringify({ body }), stderr: "" });
  try {
    const decision = await runPickupRefinementGate({ issueNumber: 532, repo: "o/r", env: {}, runChild, repoRoot });
    assert.equal(decision.action, "enqueue");
    const resolveLinkedDoc = (p) => existsSync(pathMod.resolve(repoRoot, p));
    assert.equal(buildGrillFactsSnapshot({ body, resolveLinkedDoc }).openGapCount, 0);
    assert.equal(buildGrillFactsSnapshot({ body }).openGapCount, 1);
  } finally {
    rmSync(repoRoot, { recursive: true, force: true });
  }
});

test("AC5 (3127): runPickupRefinementGate blocks, or diverts under --auto, a refined issue whose spec changed after the latest grill", async () => {
  const { runPickupRefinementGate } = await import("../src/loop/issue-refinement-artifact.mjs");
  const results = { body: "## 🔬 Grill / refinement results\n\nNo gaps were found.", createdAt: "2026-11-06T10:00:00Z" };
  const node = (comments, lastEditedAt = null) => ({ body: "## Problem\n\nX\n" + MATRIX + NGOALS, lastEditedAt, comments: { nodes: comments } });
  let graphqlCalls = 0;
  const runChildFor = (payload) => async (cmd, args) => {
    graphqlCalls += 1;
    assert.equal(cmd, "gh");
    assert.deepEqual(args.slice(0, 2), ["api", "graphql"]);
    return { code: 0, stdout: JSON.stringify(payload), stderr: "" };
  };
  const gate = (payload, auto = false) => {
    graphqlCalls = 0;
    return runPickupRefinementGate({ issueNumber: 3127, repo: "o/r", env: {}, runChild: runChildFor(payload), auto });
  };

  const later = { body: "Decision: also cover the PR surface.", createdAt: "2026-11-06T11:00:00Z" };
  await assert.rejects(() => gate(node([results, later])), (err) => err.code === "MISSING_REFINEMENT_ARTIFACT" && /spec_changed_since_grill/.test(err.message));
  assert.equal(graphqlCalls, 1, "exactly one api graphql call per gate run");
  const diverted = await gate(node([results], "2026-11-06T11:00:00Z"), true);
  assert.equal(diverted.action, "divert");
  assert.match(diverted.reason, /GRILL-SUBLOOP-SPEC-CHANGED-SINCE-GRILL/);
  const earlier = { body: "Decision: also cover the PR surface.", createdAt: "2026-11-06T09:00:00Z" };
  assert.deepEqual(await gate(node([earlier, results], "2026-11-06T09:30:00Z")), { action: "enqueue" });
});

test("#1866 containment: a linked-doc path with '..' segments is rejected, never fs-probed", () => {
  const body = "## Plan\n\nSee tmp/refinement/../../docs/some-existing.md for details.\n" + NGOALS;
  const artifact = detectIssueRefinementArtifact({
    body,
    issueNumber: 532,
    resolveLinkedDoc: (p) => existsProbe(p),
  });
  assert.equal(artifact.linkedDoc.found, false, "traversal-shaped path must not count as a linked doc");
  function existsProbe() {
    throw new Error("resolveLinkedDoc must not be called for a traversal-shaped path");
  }
});

// ---- #1621: checkbox tick-state parsing (unticked AC precondition) ----

test("#1621 extractUncheckedChecklistItems returns only unticked checkbox text", () => {
  const body = [
    "## Acceptance criteria",
    "- [ ] first unticked",
    "- [x] a ticked one",
    "- [X] another ticked (capital)",
    "- [ ] second unticked",
    "- plain bullet (no checkbox)",
    "",
    "```",
    "- [ ] fenced unticked must not count",
    "```",
  ].join("\n");
  assert.deepEqual(extractUncheckedChecklistItems(body), ["first unticked", "second unticked"]);
  assert.deepEqual(extractChecklistItems(body), [
    "first unticked", "a ticked one", "another ticked (capital)", "second unticked", "plain bullet (no checkbox)",
  ]);
});

test("#1621 detectIssueRefinementArtifact surfaces uncheckedAcItems alongside acItems", () => {
  const artifact = detectIssueRefinementArtifact({
    body: [
      "## Acceptance criteria", "",
      "- [x] done AC", "- [ ] open AC one", "- [ ] open AC two", "",
      "## Definition of done", "",
      "- [ ] tests pass", "",
    ].join("\n") + MATRIX + "\n## Non-goals\n\n- none\n",
  });
  assert.equal(artifact.hasACs, true);
  assert.deepEqual(artifact.acItems, ["done AC", "open AC one", "open AC two"]);
  // Only unticked AC checkboxes (NOT the DoD item, NOT the ticked AC).
  assert.deepEqual(artifact.uncheckedAcItems, ["open AC one", "open AC two"]);
});

test("GRILL-SUBLOOP (#1628): detectGrillEmbedHeading finds grill transcript/synthesis/Q&A embed headings", () => {
  const body = [
    "## Acceptance criteria", "",
    "- [ ] ac", "",
    "## Grill findings", "",
    "- Q: what", "- A: ans",
  ].join("\n");
  assert.equal(detectGrillEmbedHeading(body), "Grill findings");
  assert.equal(
    detectGrillEmbedHeading(["## Grill transcript", "", "- q", "- a"].join("\n")),
    "Grill transcript",
  );
  assert.equal(
    detectGrillEmbedHeading(["# Overview", "", "## Grill synthesis", "", "x"].join("\n")),
    "Grill synthesis",
  );
  assert.equal(
    detectGrillEmbedHeading(["## Acceptance criteria", "", "- [ ] ac", "", "## Non-goals", "", "- none"].join("\n")),
    null,
  );
});

// ---------------------------------------------------------------------------
// PR-side deterministic block: extractPrBodyUncheckedChecklistItems (#1877).
// The PR carries list-form AC/DoD checklists (never a matrix); this read is
// unchanged by #1951.
// ---------------------------------------------------------------------------

test("extractPrBodyUncheckedChecklistItems returns unchecked AC and DoD boxes only", () => {
  const { uncheckedAcItems, uncheckedDodItems } = extractPrBodyUncheckedChecklistItems({
    body: [
      "## Summary", "", "text", "",
      "## Acceptance criteria", "", "- [ ] open AC", "- [x] done AC", "- plain bullet (not a box)", "",
      "## Definition of done", "", "- [ ] open DoD", "",
      "## Non-goals", "", "- none", "",
    ].join("\n"),
  });
  assert.deepEqual(uncheckedAcItems, ["open AC"]);
  assert.deepEqual(uncheckedDodItems, ["open DoD"]);
});

test("extractPrBodyUncheckedChecklistItems: empty body and absent sections contribute no items", () => {
  assert.deepEqual(extractPrBodyUncheckedChecklistItems({ body: "" }), { uncheckedAcItems: [], uncheckedDodItems: [] });
  assert.deepEqual(
    extractPrBodyUncheckedChecklistItems({ body: "## Summary\n\nno AC/DoD sections at all\n" }),
    { uncheckedAcItems: [], uncheckedDodItems: [] },
  );
});

test("extractPrBodyUncheckedChecklistItems: a fenced checkbox cannot spoof the count", () => {
  const { uncheckedAcItems } = extractPrBodyUncheckedChecklistItems({
    body: "## Acceptance criteria\n\n```\n- [ ] spoofed\n```\n\n- [x] real\n",
  });
  assert.deepEqual(uncheckedAcItems, []);
});

test("PR-body extractor sees unchecked boxes under ### sub-headings and in duplicate AC sections", () => {
  const body = [
    "## Acceptance criteria", "",
    "- [x] AC1", "",
    "### edge cases", "",
    "- [ ] AC2 open", "",
    "## Definition of done", "",
    "- [x] tests pass",
  ].join("\n");
  const result = extractPrBodyUncheckedChecklistItems({ body });
  assert.deepEqual(result.uncheckedAcItems, ["AC2 open"]);
  assert.deepEqual(result.uncheckedDodItems, []);

  const dupBody = [
    "## Acceptance criteria", "", "- [ ] first", "",
    "## Interlude", "", "- [ ] not an AC", "",
    "## Acceptance criteria", "", "- [ ] second open",
  ].join("\n");
  assert.deepEqual(
    extractPrBodyUncheckedChecklistItems({ body: dupBody }).uncheckedAcItems,
    ["first", "second open"],
  );
});

test("#1877 round-6 grammar pin: star/plus/ordered/blockquote unchecked AC boxes ARE surfaced", () => {
  assert.deepEqual(
    extractPrBodyUncheckedChecklistItems({ body: "## Acceptance criteria\n\n* [ ] star unchecked\n" }),
    { uncheckedAcItems: ["star unchecked"], uncheckedDodItems: [] },
  );
  assert.deepEqual(
    extractPrBodyUncheckedChecklistItems({ body: "## Acceptance criteria\n\n+ [ ] plus unchecked\n" }),
    { uncheckedAcItems: ["plus unchecked"], uncheckedDodItems: [] },
  );
  assert.deepEqual(
    extractPrBodyUncheckedChecklistItems({ body: "## Acceptance criteria\n\n1. [ ] ordered unchecked\n" }),
    { uncheckedAcItems: ["ordered unchecked"], uncheckedDodItems: [] },
  );
  assert.deepEqual(
    extractPrBodyUncheckedChecklistItems({ body: "## Acceptance criteria\n\n> - [ ] blockquote unchecked\n" }),
    { uncheckedAcItems: ["blockquote unchecked"], uncheckedDodItems: [] },
  );
});

test("#1877 round-6 grammar pin: tick-verified-checkboxes parity for parseChecklistItems consumers", () => {
  assert.deepEqual(extractChecklistItems("* [x] star item"), ["star item"]);
  assert.deepEqual(extractChecklistItems("+ [x] plus item"), ["plus item"]);
  assert.deepEqual(extractChecklistItems("1. [x] ordered item"), ["ordered item"]);
  assert.deepEqual(extractUncheckedChecklistItems("* [x] star ticked\n* [ ] star unticked"), ["star unticked"]);
  assert.deepEqual(extractChecklistItems("* [ ]\n1. [x]\n- [ ] real"), ["real"]);
});

test("#1877 round-6 decorated-heading pin: bolded/colon/suffixed AC and DoD headings are recognized on the PR side", () => {
  const body = [
    "## **Acceptance criteria**", "", "- [ ] bolded ac unchecked", "",
    "## Acceptance criteria:", "", "- [ ] colon ac unchecked", "",
    "## Definition of done ##", "", "- [ ] suffixed dod unchecked",
  ].join("\n");
  assert.deepEqual(
    extractPrBodyUncheckedChecklistItems({ body }),
    { uncheckedAcItems: ["bolded ac unchecked", "colon ac unchecked"], uncheckedDodItems: ["suffixed dod unchecked"] },
  );
});

test("#1877 round-6 decorated-heading pin: a decorated-variant canonical heading matches the exact anchor family", () => {
  assert.deepEqual(
    extractPrBodyUncheckedChecklistItems({ body: "## Acceptance criteria (v2)\n\n- [ ] under v2\n" }),
    { uncheckedAcItems: ["under v2"], uncheckedDodItems: [] },
  );
  assert.deepEqual(
    extractPrBodyUncheckedChecklistItems({ body: "## Definition of done — core\n\n- [ ] dod item\n" }),
    { uncheckedAcItems: [], uncheckedDodItems: ["dod item"] },
  );
});

test("#1877 round-6 re-injection pin: a checkbox-shaped sub-heading name produces NO phantom item; real boxes stay visible", () => {
  const body = [
    "## Definition of done", "",
    "### - [ ] fake dod box as heading", "",
    "- [x] real one",
  ].join("\n");
  assert.deepEqual(
    extractPrBodyUncheckedChecklistItems({ body }),
    { uncheckedAcItems: [], uncheckedDodItems: [] },
  );
  const bodyChecked = [
    "## Definition of done", "",
    "### - [x] fake checked heading", "",
    "- [ ] real unchecked",
  ].join("\n");
  assert.deepEqual(
    extractPrBodyUncheckedChecklistItems({ body: bodyChecked }),
    { uncheckedAcItems: [], uncheckedDodItems: ["real unchecked"] },
  );
});

test("#1877 round-6 re-injection pin: a fence-opening sub-heading name does NOT eat the boxes after it", () => {
  const body = [
    "## Acceptance criteria", "",
    "- [x] AC1", "",
    "### ```", "",
    "- [ ] AC2 after fence heading",
  ].join("\n");
  assert.deepEqual(
    extractPrBodyUncheckedChecklistItems({ body }),
    { uncheckedAcItems: ["AC2 after fence heading"], uncheckedDodItems: [] },
  );
});

test("#1877 round-6 malformed-input pin: extractPrBodyUncheckedChecklistItems guards non-string bodies", () => {
  assert.deepEqual(extractPrBodyUncheckedChecklistItems({ body: null }), { uncheckedAcItems: [], uncheckedDodItems: [] });
  assert.deepEqual(extractPrBodyUncheckedChecklistItems({ body: 42 }), { uncheckedAcItems: [], uncheckedDodItems: [] });
  assert.deepEqual(extractPrBodyUncheckedChecklistItems({}), { uncheckedAcItems: [], uncheckedDodItems: [] });
});

test("#1877 round-7 marker-anchor pin: an UNCHECKED box whose label mentions a literal [x] is still unchecked", () => {
  assert.deepEqual(
    extractPrBodyUncheckedChecklistItems({ body: "## Acceptance criteria\n\n- [ ] verify [x] flags\n" }),
    { uncheckedAcItems: ["verify [x] flags"], uncheckedDodItems: [] },
  );
  assert.deepEqual(
    extractPrBodyUncheckedChecklistItems({ body: "## Definition of done\n\n- [ ] confirm [X] marks\n" }),
    { uncheckedDodItems: ["confirm [X] marks"], uncheckedAcItems: [] },
  );
  assert.deepEqual(
    extractUncheckedChecklistItems("- [ ] label with [x] inside"),
    ["label with [x] inside"],
  );
  assert.deepEqual(
    extractUncheckedChecklistItems("- [x] label with [ ] inside"),
    [],
  );
});

test("#1877 round-7 grammar pins: `N)` paren-ordered and nested `> >` blockquote forms surface unchecked boxes", () => {
  assert.deepEqual(
    extractPrBodyUncheckedChecklistItems({ body: "## Acceptance criteria\n\n1) [ ] paren ordered unchecked\n" }),
    { uncheckedAcItems: ["paren ordered unchecked"], uncheckedDodItems: [] },
  );
  assert.deepEqual(
    extractPrBodyUncheckedChecklistItems({ body: "## Acceptance criteria\n\n> > - [ ] nested blockquote unchecked\n" }),
    { uncheckedAcItems: ["nested blockquote unchecked"], uncheckedDodItems: [] },
  );
});

test("#1877 round-7 decorated-heading pin: single-char italic AC and DoD headings are recognized (PR side)", () => {
  assert.deepEqual(
    extractPrBodyUncheckedChecklistItems({ body: "## *Acceptance criteria*\n\n- [ ] italic ac\n" }),
    { uncheckedAcItems: ["italic ac"], uncheckedDodItems: [] },
  );
  assert.deepEqual(
    extractPrBodyUncheckedChecklistItems({ body: "## _Definition of done_\n\n- [ ] italic dod\n" }),
    { uncheckedDodItems: ["italic dod"], uncheckedAcItems: [] },
  );
});

test("#1877 round-7 DoD-alias-symmetry pin: decorated-variant DoD alias headings are recognized (PR side)", () => {
  assert.deepEqual(
    extractPrBodyUncheckedChecklistItems({ body: "## DoD (v2)\n\n- [ ] unchecked under alias\n" }),
    { uncheckedDodItems: ["unchecked under alias"], uncheckedAcItems: [] },
  );
  assert.deepEqual(
    extractPrBodyUncheckedChecklistItems({ body: "## Done — core\n\n- [ ] unchecked under done alias\n" }),
    { uncheckedDodItems: ["unchecked under done alias"], uncheckedAcItems: [] },
  );
});

// #2333: validatePrBodySpec must REQUIRE checkbox markers for AC/DoD, not
// merely a bullet. extractPrBodyUncheckedChecklistItems (the completeness
// block) only ever counts `- [ ]`/`- [x]` items; a plain `- ` bullet is
// invisible to it. Before this fix validatePrBodySpec accepted plain bullets
// via extractChecklistItems (which counts both), so a plain-bullet AC/DoD
// body would pass this validator yet fail-open the completeness block.
const PR_BODY_SPEC_NARRATIVE = `Closes #123

## Objective
Because reasons.

## In scope
- a

## Explicit non-goals
- b

## Risks
- none
`;

function prBodySpecFixture({ ac, dod }) {
  return `${PR_BODY_SPEC_NARRATIVE}\n## Acceptance criteria\n${ac}\n\n## Definition of done\n${dod}\n`;
}

test("#2333 validatePrBodySpec rejects a plain-bullet Acceptance criteria section", () => {
  const body = prBodySpecFixture({ ac: "- works", dod: "- [ ] tested" });
  const result = validatePrBodySpec({ body, expectedIssue: 123 });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.code === "acceptance_criteria_not_checkboxes"));
});

test("#2333 validatePrBodySpec rejects a plain-bullet Definition of done section", () => {
  const body = prBodySpecFixture({ ac: "- [ ] works", dod: "- tested" });
  const result = validatePrBodySpec({ body, expectedIssue: 123 });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.code === "definition_of_done_not_checkboxes"));
});

test("#2333 validatePrBodySpec accepts checkbox-form AC/DoD and passes overall", () => {
  const body = prBodySpecFixture({ ac: "- [ ] works", dod: "- [x] tested" });
  const result = validatePrBodySpec({ body, expectedIssue: 123 });
  assert.ok(!result.errors.some((e) => e.code === "acceptance_criteria_not_checkboxes"));
  assert.ok(!result.errors.some((e) => e.code === "definition_of_done_not_checkboxes"));
  assert.equal(result.ok, true);
  assert.deepEqual(result.acItems, ["works"]);
  assert.deepEqual(result.dodItems, ["tested"]);
});

test("#2333 regression: a plain-bullet AC/DoD body can never reach the completeness block undetected", () => {
  // Closes the completeness-block fail-open: validatePrBodySpec now rejects
  // the exact shape extractPrBodyUncheckedChecklistItems is blind to.
  const body = prBodySpecFixture({ ac: "- works", dod: "- tested" });
  const result = validatePrBodySpec({ body, expectedIssue: 123 });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.code === "acceptance_criteria_not_checkboxes"));
  assert.ok(result.errors.some((e) => e.code === "definition_of_done_not_checkboxes"));
  assert.deepEqual(
    extractPrBodyUncheckedChecklistItems({ body }),
    { uncheckedAcItems: [], uncheckedDodItems: [] },
  );
});

test("#2333 review: a mixed AC section (checkbox + plain bullet) rejects and acItems stays sourced from the checkbox items only", () => {
  const body = prBodySpecFixture({ ac: "- [ ] works\n- plain", dod: "- [ ] tested" });
  const result = validatePrBodySpec({ body, expectedIssue: 123 });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.code === "acceptance_criteria_not_checkboxes"));
  assert.deepEqual(result.acItems, ["works"]);
});

test("#2333 review: an indented explanatory sub-bullet under a checkbox item passes (regression guard)", () => {
  const body = prBodySpecFixture({ ac: "- [ ] works\n  - detail", dod: "- [ ] tested" });
  const result = validatePrBodySpec({ body, expectedIssue: 123 });
  assert.ok(!result.errors.some((e) => e.code === "acceptance_criteria_not_checkboxes"));
});

test("#2333 review: alternate `*` checkbox marker passes and is block-visible", () => {
  const body = prBodySpecFixture({ ac: "* [ ] works", dod: "- [x] tested" });
  const result = validatePrBodySpec({ body, expectedIssue: 123 });
  assert.equal(result.ok, true);
  assert.deepEqual(
    extractPrBodyUncheckedChecklistItems({ body }).uncheckedAcItems,
    ["works"],
  );
});

test("#2333 review: a plain bullet in a DUPLICATE Acceptance criteria heading rejects (same section set as the completeness block)", () => {
  const body = `${PR_BODY_SPEC_NARRATIVE}\n## Acceptance criteria\n- [x] real\n\n## Acceptance criteria\n- plain dup\n\n## Definition of done\n- [ ] tested\n`;
  const result = validatePrBodySpec({ body, expectedIssue: 123 });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.code === "acceptance_criteria_not_checkboxes"));
});

test("#2333 review: a plain bullet under a nested ### sub-heading inside Acceptance criteria rejects", () => {
  const body = `${PR_BODY_SPEC_NARRATIVE}\n## Acceptance criteria\n- [ ] real\n\n### Notes\n- plain in sub\n\n## Definition of done\n- [ ] tested\n`;
  const result = validatePrBodySpec({ body, expectedIssue: 123 });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.code === "acceptance_criteria_not_checkboxes"));
});

// Follow-up #2341 (filed against #2333's merged PR): scanPlainBullets relied
// on parseChecklistItems's `checked === null`, which only fires for the
// bare-dash plain-bullet form. A mixed section pairing a real checkbox with a
// non-dash plain bullet (`*`, ordered `N.`, `+`) was invisible to both this
// validator and the completeness block. These regression-guard the fix.
test("#2333 follow-up (#2341): a mixed AC section with a `*` plain bullet rejects", () => {
  const body = prBodySpecFixture({ ac: "- [ ] works\n* plain", dod: "- [ ] tested" });
  const result = validatePrBodySpec({ body, expectedIssue: 123 });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.code === "acceptance_criteria_not_checkboxes"));
});

test("#2333 follow-up (#2341): a mixed AC section with an ordered plain bullet rejects", () => {
  const body = prBodySpecFixture({ ac: "- [ ] works\n1. plain", dod: "- [ ] tested" });
  const result = validatePrBodySpec({ body, expectedIssue: 123 });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.code === "acceptance_criteria_not_checkboxes"));
});

test("#2333 follow-up (#2341): a mixed AC section with a `+` plain bullet rejects", () => {
  const body = prBodySpecFixture({ ac: "- [ ] works\n+ plain", dod: "- [ ] tested" });
  const result = validatePrBodySpec({ body, expectedIssue: 123 });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.code === "acceptance_criteria_not_checkboxes"));
});

test("#2333 follow-up (#2341): a pure `*` checkbox AC section still passes and stays completeness-visible", () => {
  const body = prBodySpecFixture({ ac: "* [ ] works", dod: "- [ ] tested" });
  const result = validatePrBodySpec({ body, expectedIssue: 123 });
  assert.ok(!result.errors.some((e) => e.code === "acceptance_criteria_not_checkboxes"));
  assert.deepEqual(
    extractPrBodyUncheckedChecklistItems({ body }).uncheckedAcItems,
    ["works"],
  );
});

test("#2333 follow-up (#2341): an indented `*` sub-bullet under a checkbox item still passes", () => {
  const body = prBodySpecFixture({ ac: "- [ ] works\n  * detail", dod: "- [ ] tested" });
  const result = validatePrBodySpec({ body, expectedIssue: 123 });
  assert.ok(!result.errors.some((e) => e.code === "acceptance_criteria_not_checkboxes"));
});

test("#2333 follow-up (#2341): a mixed DoD section with an ordered plain bullet rejects", () => {
  const body = prBodySpecFixture({ ac: "- [ ] works", dod: "- [ ] tested\n1. plain" });
  const result = validatePrBodySpec({ body, expectedIssue: 123 });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.code === "definition_of_done_not_checkboxes"));
});

test("#2333 follow-up (#2341): a no-space checkbox-lookalike (`- [ ]works`) is still rejected as a plain bullet", () => {
  const body = prBodySpecFixture({ ac: "- [ ]works", dod: "- [ ] tested" });
  const result = validatePrBodySpec({ body, expectedIssue: 123 });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.code === "acceptance_criteria_not_checkboxes"));
});

// PR #2338 review thread A: the plain-bullet lookahead required whitespace
// after `]`, so an empty end-of-line checkbox placeholder (`- [ ]`/`- [x]`,
// no trailing text) was NOT excluded and got miscounted as a plain bullet —
// contradicting parseChecklistItems, which documents empty placeholders as
// skipped.
test("#2333 review (PR 2338 thread A): a real checkbox plus an empty `- [ ]` end-of-line placeholder passes", () => {
  const body = prBodySpecFixture({ ac: "- [ ] works\n- [ ]", dod: "- [ ] tested" });
  const result = validatePrBodySpec({ body, expectedIssue: 123 });
  assert.ok(!result.errors.some((e) => e.code === "acceptance_criteria_not_checkboxes"));
  assert.equal(result.ok, true);
  assert.deepEqual(result.acItems, ["works"]);
});

test("#2333 review (PR 2338 thread A): a real checkbox plus an empty `- [x]` end-of-line placeholder passes", () => {
  const body = prBodySpecFixture({ ac: "- [ ] works\n- [x]", dod: "- [ ] tested" });
  const result = validatePrBodySpec({ body, expectedIssue: 123 });
  assert.ok(!result.errors.some((e) => e.code === "acceptance_criteria_not_checkboxes"));
  assert.equal(result.ok, true);
});

// PR #2338 review thread B: scanPlainBullets ran only inside the `else`
// branch (when parseChecklistItems found items), so an AC/DoD section made
// ENTIRELY of non-dash plain bullets (zero parsed checkbox items) fell into
// the "no items" branch and reported missing_acceptance_criteria /
// missing_definition_of_done instead of the distinct *_not_checkboxes code.
test("#2333 review (PR 2338 thread B): a pure non-dash plain-bullet AC section reports acceptance_criteria_not_checkboxes, not missing_acceptance_criteria", () => {
  const body = prBodySpecFixture({ ac: "* plain\n1. also plain", dod: "- [ ] tested" });
  const result = validatePrBodySpec({ body, expectedIssue: 123 });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.code === "acceptance_criteria_not_checkboxes"));
  assert.ok(!result.errors.some((e) => e.code === "missing_acceptance_criteria"));
});

test("#2333 review (PR 2338 thread B): a pure non-dash plain-bullet DoD section reports definition_of_done_not_checkboxes, not missing_definition_of_done", () => {
  const body = prBodySpecFixture({ ac: "- [ ] works", dod: "* plain\n1. also plain" });
  const result = validatePrBodySpec({ body, expectedIssue: 123 });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.code === "definition_of_done_not_checkboxes"));
  assert.ok(!result.errors.some((e) => e.code === "missing_definition_of_done"));
});

// Copilot review-overview finding on PR #2338 (not an inline thread): a
// spaced Markdown thematic break (`* * *`, `- - -`) also matches the
// plain-bullet pattern (marker, whitespace, more text) but parseChecklistItems
// never treats it as an item, so it must not be miscounted as a plain bullet.
test("#2333 review (overview finding): a real checkbox plus a `* * *` thematic break passes", () => {
  const body = prBodySpecFixture({ ac: "- [ ] works\n* * *", dod: "- [ ] tested" });
  const result = validatePrBodySpec({ body, expectedIssue: 123 });
  assert.ok(!result.errors.some((e) => e.code === "acceptance_criteria_not_checkboxes"));
  assert.equal(result.ok, true);
});

test("#2333 review (overview finding): a real checkbox plus a `- - -` thematic break passes", () => {
  const body = prBodySpecFixture({ ac: "- [ ] works\n- - -", dod: "- [ ] tested" });
  const result = validatePrBodySpec({ body, expectedIssue: 123 });
  assert.ok(!result.errors.some((e) => e.code === "acceptance_criteria_not_checkboxes"));
  assert.equal(result.ok, true);
});

test("#2333 review (overview finding): a real plain bullet (`* plain item`) is still rejected, proving the thematic-break exclusion is not over-broad", () => {
  const body = prBodySpecFixture({ ac: "- [ ] works\n* plain item", dod: "- [ ] tested" });
  const result = validatePrBodySpec({ body, expectedIssue: 123 });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.code === "acceptance_criteria_not_checkboxes"));
});

test("#2333 review (overview finding): a real checkbox plus a `* * *` thematic break passes in DoD too", () => {
  const body = prBodySpecFixture({ ac: "- [ ] works", dod: "- [ ] tested\n* * *" });
  const result = validatePrBodySpec({ body, expectedIssue: 123 });
  assert.ok(!result.errors.some((e) => e.code === "definition_of_done_not_checkboxes"));
  assert.equal(result.ok, true);
});

// `+` is not a valid CommonMark thematic-break character (only `-`, `_`, `*`
// qualify) — `+ + +` is a real 1-item bullet list (`+` marker, `+ +`
// content), so it correctly stays rejected as a plain bullet, not excluded
// as a divider.
test("#2333 review (overview finding): `+ + +` is NOT a thematic break and stays rejected as a plain bullet", () => {
  const body = prBodySpecFixture({ ac: "- [ ] works", dod: "- [ ] tested\n+ + +" });
  const result = validatePrBodySpec({ body, expectedIssue: 123 });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.code === "definition_of_done_not_checkboxes"));
});

// ---------------------------------------------------------------------------
// diffPrBodyAgainstIssue: PR body sections versus the linked issue body
// ---------------------------------------------------------------------------

const issueWith = ({ scope = "- Alpha\n- Beta wide", matrix = MATRIX, goals = "- No new scanner" } = {}) =>
  `## In scope\n\n${scope}\n${matrix}\n## Non-goals\n\n${goals}\n`;
const prWith = ({ scope = "- Alpha\n- Beta wide", ac = "- [ ] AC1 — the feature works end to end\n- [ ] AC2 — the edge case is handled", dod = "- [ ] D1 — a focused test proves the feature works\n- [ ] D2 — a regression test pins the edge case", goals = "- No new scanner" } = {}) =>
  `## In scope\n\n${scope}\n\n## Acceptance criteria\n\n${ac}\n\n## Definition of done\n\n${dod}\n\n## Non-goals\n\n${goals}\n`;

test("diffPrBodyAgainstIssue yields no hits for a matching PR body", () => {
  assert.deepEqual(diffPrBodyAgainstIssue({ prBody: prWith(), issueBody: issueWith() }), []);
});

test("diffPrBodyAgainstIssue flags a stale In scope line and compares no Acceptance criteria or Definition of done row", () => {
  const matrix = MATRIX + "| AC3 — the widened case is handled | D3 — a test pins the widened case |\n";
  const hits = diffPrBodyAgainstIssue({ prBody: prWith({ scope: "- Alpha\n- Beta" }), issueBody: issueWith({ matrix }) });
  const sites = hits.map((h) => h.site).sort();
  assert.deepEqual(sites, ["issue-body/in-scope:2", "pr-body/in-scope:2"]);
  assert.ok(hits.every((h) => h.kind === "pr-body" && h.file === h.site.replace(/:\d+$/u, "")));
});

test("diffPrBodyAgainstIssue returns no AC or DoD hit for a slice PR body that holds one row of a multi-slice matrix", () => {
  const matrix = "## AC / DoD matrix\n\n| Slice | Criterion outcome | Required completion evidence |\n|---|---|---|\n| a | the first slice works | a first test proves it |\n| b | the second slice works | a second test proves it |\n";
  const prBody = prWith({ ac: "- [ ] the first slice works", dod: "- [ ] a first test proves it" });
  assert.deepEqual(diffPrBodyAgainstIssue({ prBody, issueBody: issueWith({ matrix }) }), []);
});

test("diffPrBodyAgainstIssue ignores markers, case and whitespace, and skips a missing issue In scope section", () => {
  const issueBody = issueWith().replace("## In scope\n\n- Alpha\n- Beta wide\n", "");
  const prBody = prWith({ ac: "* [x]  ac1 — The feature  works end to end\n1. [ ] AC2 — the edge case is handled" });
  assert.deepEqual(diffPrBodyAgainstIssue({ prBody, issueBody }), []);
});

test("diffPrBodyAgainstIssue fails closed with one hit when the issue has no valid matrix", () => {
  const hits = diffPrBodyAgainstIssue({ prBody: prWith(), issueBody: issueWith({ matrix: "" }) });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].site, "issue-body/issue-matrix");
});

test("diffPrBodyAgainstIssue reads heading variants on both sides", () => {
  const issueBody = issueWith().replace("## In scope", "### Scope (slice 1)").replace("## Non-goals", "## Out of scope");
  const prBody = prWith({ scope: "* Alpha\n  + Beta wide" }).replace("## Non-goals", "## Non goals");
  assert.deepEqual(diffPrBodyAgainstIssue({ prBody, issueBody }), []);
  const mismatched = diffPrBodyAgainstIssue({ prBody: prWith({ scope: "1. Alpha\n2) Other" }), issueBody });
  assert.deepEqual(mismatched.map((h) => h.site).sort(), ["issue-body/in-scope:2", "pr-body/in-scope:2"]);
});

test("diffPrBodyAgainstIssue flags a PR Non-goals list when the issue has no Non-goals section", () => {
  const issueBody = issueWith().replace(/## Non-goals[\s\S]*$/u, "");
  const hits = diffPrBodyAgainstIssue({ prBody: prWith(), issueBody });
  assert.deepEqual(hits.map((h) => h.site), ["pr-body/non-goals:1"]);
});

test("diffPrBodyAgainstIssue flags PR items the issue lacks, including non-goals", () => {
  const hits = diffPrBodyAgainstIssue({ prBody: prWith({ goals: "- No new scanner\n- Extra goal" }), issueBody: issueWith() });
  assert.deepEqual(hits.map((h) => h.site), ["pr-body/non-goals:2"]);
});

test("diffPrBodyAgainstIssue does not compare prose paragraphs; list continuation lines are joined", () => {
  assert.deepEqual(diffPrBodyAgainstIssue({ prBody: prWith({ goals: "API changes are allowed." }), issueBody: issueWith({ goals: "No API changes." }) }), []);
  const wrapped = diffPrBodyAgainstIssue({
    prBody: prWith({ scope: "- Alpha\n  for all platforms.\n- Beta wide" }),
    issueBody: issueWith({ scope: "- Alpha\n  for one platform.\n- Beta wide" }),
  });
  assert.deepEqual(wrapped.map((h) => h.site).sort(), ["issue-body/in-scope:1", "pr-body/in-scope:1"]);
  assert.deepEqual(diffPrBodyAgainstIssue({ prBody: prWith({ scope: "- Alpha\n  for   one platform.\n- Beta wide" }), issueBody: issueWith({ scope: "- Alpha\n  for one platform.\n- Beta wide" }) }), []);
});

test("diffPrBodyAgainstIssue reads content under deeper sub-headings of a spec section", () => {
  const issueBody = issueWith({ scope: "- Alpha\n\n### Platforms\n\n- Beta wide" });
  assert.deepEqual(diffPrBodyAgainstIssue({ prBody: prWith({ scope: "- Alpha\n\n### Platforms\n\n- Beta wide" }), issueBody }), []);
  const drift = diffPrBodyAgainstIssue({ prBody: prWith({ scope: "- Alpha\n- Beta wide" }), issueBody: issueWith({ scope: "- Alpha\n- Beta wide\n\n### Platforms\n\n- Gamma" }) });
  assert.deepEqual(drift.map((h) => h.site), ["issue-body/in-scope:3"]);
});

test("diffPrBodyAgainstIssue reads AC/DoD-named sub-headings under In scope on the issue side", () => {
  const issueBody = issueWith({ scope: "- Alpha\n- Beta wide\n\n### Done when\n\n- Gamma ships to all users" });
  const hits = diffPrBodyAgainstIssue({ prBody: prWith(), issueBody });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].file, "issue-body/in-scope");
  assert.match(hits[0].needle, /Gamma ships to all users/u);
});

test("diffPrBodyAgainstIssue yields no hits for a projected PR body with gate and merge outcomes", () => {
  const matrix = [
    "## AC / DoD matrix", "",
    "| Criterion outcome | Required completion evidence |",
    "|---|---|",
    "| the feature works end to end | a focused test proves the feature works |",
    "| the change is reviewed | draft_gate and pre_approval_gate pass on the final head; merge only on a full gate pass |",
    "",
  ].join("\n");
  const issueBody = `## In scope\n\n- Alpha\n\n${matrix}\n## Non-goals\n\n- No new scanner\n`;
  const { markdown } = derivePrChecklistsFromIssueMatrix({ body: issueBody });
  assert.match(markdown, /Gate and merge outcomes are not checkboxes/);
  const prBody = `## In scope\n\n- Alpha\n\n${markdown}\n\n## Non-goals\n\n- No new scanner\n`;
  assert.deepEqual(diffPrBodyAgainstIssue({ prBody, issueBody }), []);
});

test("renderPrChecklistSections replaces decorated AC and DoD headings and compares clean against the issue", () => {
  const prBody = prWith().replace("## Acceptance criteria", "## Acceptance criteria (v2)").replace("## Definition of done", "## DoD (v2)");
  const rendered = renderPrChecklistSections({ prBody, issueBody: issueWith() });
  assert.doesNotMatch(rendered, /\(v2\)/u);
  assert.deepEqual(diffPrBodyAgainstIssue({ prBody: rendered, issueBody: issueWith() }), []);
});

const LABEL_BODY = [
  "## Acceptance criteria",
  "",
  "- [x] First ticked row",
  "- A plain bullet is no label",
  "",
  "### Edge cases",
  "",
  "- [ ] Nested unticked row",
  "",
  "## Definition of done",
  "",
  "- [ ] A DoD row",
  "",
  "## Notes",
  "",
  "- [ ] Outside the checklist sections",
  "",
].join("\n");

test("extractPrBodyChecklistLabels returns checked and unchecked AC and DoD labels with ### flattening and ignores other sections", () => {
  assert.deepEqual(extractPrBodyChecklistLabels({ body: LABEL_BODY }), ["First ticked row", "Nested unticked row", "A DoD row"]);
  assert.deepEqual(extractPrBodyChecklistLabels({ body: null }), []);
  assert.deepEqual(extractPrBodyChecklistLabels({}), []);
});

test("findUnknownVerifiedItems returns row ids and trims a padded exact label", () => {
  const labels = ["Label one", "Label two"];
  assert.deepEqual(findUnknownVerifiedItems(["AC9", "ac:11", " Label one ", "Label two"], labels), ["AC9", "ac:11"]);
  assert.deepEqual(findUnknownVerifiedItems([7, null], labels), ["7", "null"]);
  assert.deepEqual(findUnknownVerifiedItems(undefined, labels), []);
});

test("CHECKBOX_ROW_RE is the one checkbox-row grammar (#2898)", async () => {
  const { CHECKBOX_ROW_RE } = await import("../src/loop/issue-refinement-artifact.mjs");
  for (const line of ["- [ ] a", "* [x] a", "+ [X] a", "1. [ ] a", "2) [x] a", "> - [ ] a", "  > 1. [x] a\r", "- [x] Docs ", "- [x] Docs "]) {
    assert.ok(CHECKBOX_ROW_RE.test(line), line);
  }
  for (const line of ["[x] a", "plain", "- [] a", "-[ ] a"]) assert.ok(!CHECKBOX_ROW_RE.test(line), line);
  const [, indent, quote, marker, mark, rest, cr] = CHECKBOX_ROW_RE.exec("  > 1. [x] a b\r");
  assert.deepEqual([indent, quote, marker, mark, rest, cr], ["  ", "> ", "1.", "x", "a b", "\r"]);
});
