import assert from "node:assert/strict";
import { test } from "bun:test";

import { validatePrBodySpec, validateTrackerBackedPrBodySpec } from "../src/loop/issue-refinement-artifact.mjs";
import { extractSliceRef } from "../src/github/closing-ref-guard.mjs";

const REFS_BODY = `Refs #900 [slice: m1]

## Objective
Ship the slice.

## In scope
- the slice

## Non-goals
- unrelated cleanup

## Acceptance criteria
- [ ] the slice works

## Definition of done
- [ ] tests pass
`;

test("a conformant Refs slice body passes the tracker-backed check", () => {
  const result = validateTrackerBackedPrBodySpec({ body: REFS_BODY, closingIssues: [900] });
  assert.deepEqual(result.errors, []);
  assert.equal(result.ok, true);
});

test("a Refs slice body without checklists or Non-goals is refused", () => {
  const body = "Refs #900 [slice: m1]\n\n## Objective\nShip.\n\n## In scope\n- x\n";
  const result = validateTrackerBackedPrBodySpec({ body, closingIssues: [900] });
  const codes = result.errors.map((e) => e.code);
  for (const code of ["missing_acceptance_criteria", "missing_definition_of_done", "missing_explicit_non_goals"]) assert.ok(codes.includes(code), code);
});

test("a Refs slice line naming another issue is closes_wrong_issue", () => {
  const result = validatePrBodySpec({ body: REFS_BODY, expectedIssue: 901, requireOpenQuestions: false });
  assert.ok(result.errors.some((e) => e.code === "closes_wrong_issue"));
});

test("a Closes line plus a Refs slice naming the expected issue stays closes_wrong_issue", () => {
  const body = REFS_BODY.replace("Refs #900 [slice: m1]", "Closes #899\nRefs #900 [slice: m1]");
  const result = validatePrBodySpec({ body, expectedIssue: 900, requireOpenQuestions: false });
  assert.ok(result.errors.some((e) => e.code === "closes_wrong_issue"));
});

test("issue-less mode ignores a Refs slice line", () => {
  const result = validatePrBodySpec({ body: REFS_BODY, issueLess: true, requireOpenQuestions: false });
  assert.ok(!result.errors.some((e) => e.code === "unexpected_closing_issue_reference"));
});

test("extractSliceRef stays re-exported from closing-ref-guard", () => {
  assert.equal(extractSliceRef(REFS_BODY).issue, 900);
});
