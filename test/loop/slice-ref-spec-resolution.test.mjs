import assert from "node:assert/strict";
import { test } from "bun:test";
import { useGhBridge } from "../_helpers.mjs";
import { extractSliceRef } from "@dev-loops/core/github/closing-ref-guard";
import { loadRefinementArtifact, resolveLinkedIssuesFromPr } from "../../scripts/loop/detect-pr-gate-coordination-state.mts";

const ISSUE_BODY = "## Acceptance criteria\n\n- [ ] First AC\n\n## AC / DoD matrix\n\n| Criterion outcome | Required completion evidence |\n|---|---|\n| the feature works end to end | a focused test proves the feature works |\n\n## Non-goals\n\n- None.\n";

const runChild = async () => ({ code: 0, stdout: `${JSON.stringify({ body: ISSUE_BODY })}\n`, stderr: "" });

// The bridge is installed for each call: the preload removes it after each test.
const load = (body) => loadRefinementArtifact(
  { repo: "owner/repo", prData: { number: 5, closingIssuesReferences: [], body }, prDraft: true, prClosed: false, prMerged: false },
  { runChild: useGhBridge(runChild) },
);

test("Refs plus slice line resolves the linked issue as spec authority", async () => {
  const result = await load("Refs #900 [slice: one]\n");
  assert.equal(result.status, "present");
  assert.equal(result.linkedIssue, 900);
  assert.equal(result.specSource, "linked_issue");
});

test("Refs without a slice line stays missing and names the recovery", async () => {
  const result = await load("Refs #900\n");
  assert.equal(result.status, "missing");
  assert.equal(result.finding, "missing_refinement_artifact");
  assert.match(result.reason, /Refs #<n> \[slice: <id>\]/);
});

test("a Closes line plus a Refs slice line resolves to the closing issue only", async () => {
  const result = await load("Closes #8\n\nRefs #7 [slice: a]\n");
  assert.equal(result.linkedIssue, 8);
});

test("a code-span Refs slice line yields no slice ref", () => {
  assert.equal(extractSliceRef("`Refs #7 [slice: a]`"), null);
});

test("an uppercase REFS slice line is accepted", () => {
  assert.deepEqual(extractSliceRef("REFS #7 [slice: a]"), { issue: 7, keyword: "Refs", sliceId: "a" });
});

test("a code-span Closes body with no closing references still resolves its issue", () => {
  assert.deepEqual(resolveLinkedIssuesFromPr({ body: "`Closes #12`", closingIssuesReferences: [] }), [12]);
});

test("a Refs slice body with a code-span Closes resolves the slice issue", () => {
  const body = "Refs #900 [slice: m1]\nQuote: `Closes #12`";
  assert.deepEqual(resolveLinkedIssuesFromPr({ body, closingIssuesReferences: [] }), [900]);
  assert.deepEqual(resolveLinkedIssuesFromPr({ body: "Refs #900 [slice: m1]", closingIssuesReferences: [] }), [900]);
  assert.deepEqual(resolveLinkedIssuesFromPr({ body: "Refs #900 [slice: m1]\nCloses #12", closingIssuesReferences: [] }), [12]);
});

test("a Refs slice body with a closing word outside the raw regex still resolves the slice issue", () => {
  assert.deepEqual(resolveLinkedIssuesFromPr({ body: "Refs #900 [slice: m1]\nFixed #12", closingIssuesReferences: [] }), [900]);
});

test("extractSliceRef rejects issue 0 and a blank slice id", () => {
  for (const body of ["Refs #0 [slice: x]", "Closes #0 [slice: x]", "Refs #7 [slice: ]", "Refs #7 [slice:]"]) assert.equal(extractSliceRef(body), null, body);
  assert.deepEqual(extractSliceRef("Refs #7 [slice:d3]"), { issue: 7, keyword: "Refs", sliceId: "d3" });
});

test("extractSliceRef parses one line per keyword", () => {
  assert.deepEqual(extractSliceRef("Refs #7 [slice: a-1]"), { issue: 7, keyword: "Refs", sliceId: "a-1" });
  assert.deepEqual(extractSliceRef("intro\ncloses #7 [slice:b]\n"), { issue: 7, keyword: "Closes", sliceId: "b" });
});

test("extractSliceRef returns null for none, two lines, fenced and empty input", () => {
  assert.equal(extractSliceRef("Refs #7"), null);
  assert.equal(extractSliceRef("Refs #7 [slice: a]\nRefs #8 [slice: b]"), null);
  assert.equal(extractSliceRef("```\nRefs #7 [slice: a]\n```"), null);
  assert.equal(extractSliceRef(""), null);
  assert.equal(extractSliceRef(undefined), null);
});
