// One table of closing keywords, forms and issue links, read by the gate's linked-issue detector and by the spec reader.
import assert from "node:assert/strict";
import { test } from "bun:test";

import { extractClosingIssueNumbers } from "@dev-loops/core/github/issue-references";

import { resolveLinkedIssuesFromPr } from "../../scripts/loop/detect-pr-gate-coordination-state.mts";

// [PR body, gate answer, spec reader answer, closingIssuesReferences of the PR]
const TABLE = [
  ["close #1", [1], [1]],
  ["closes #1", [1], [1]],
  ["closed #1", [1], [1]],
  ["fix #1", [1], [1]],
  ["fixes #1", [1], [1]],
  ["fixed #1", [1], [1]],
  ["resolve #1", [1], [1]],
  ["resolves #1", [1], [1]],
  ["resolved #1", [1], [1]],
  ["CLOSES #1", [1], [1]],
  ["closing #1", [], []],
  ["refs #1", [], []],
  ["discloses #1", [], []],
  ["Closes: #1", [1], [1]],
  ["Closes :#1", [], []],
  ["Closes#1", [], []],
  ["Closes\n#1", [1], [1]],
  ["Closes #0", [], []],
  ["Closes #2, closes #1 and fixes #2", [2, 1], [2, 1]],
  ["Closes #1 and #2", [1], [1]],
  ["Closes owner/repo#1", [], [1]],
  ["Closes https://github.com/owner/repo/issues/1", [], []],
  ["Closes [#1](https://github.com/owner/repo/issues/1)", [], []],
  ["`Closes #1`", [], []],
  ["```\nCloses #1\n```", [], []],
  ["Refs #2 [slice: a]", [2], []],
  ["Closes #1 [slice: a]", [1], [1]],
  ["closed #1\nRefs #2 [slice: a]", [1], [1]],
  ["Refs #2 [slice: a]\nRefs #3 [slice: b]", [], []],
  ["Closes #1", [7], [1], [{ number: 7 }]],
  // A code span ends with its block, so a stray backtick hides no later closing line.
  ["Press the ` key.\n\nCloses #5\n\nRun `x`.", [5], [5]],
  ["Press the ` key.\r\n\r\nCloses #5\r\n\r\nRun `x`.", [5], [5]],
  ["Press the ` key.\n \t\nCloses #5\n\nRun `x`.", [5], [5]],
  ["Press the ` key.\n```\nnpm test\n```\nCloses #5 and run `x`.", [5], [5]],
  ["Press the ` key.\n## Links\r\nCloses #5 and run `x`.", [5], [5]],
  ["## The ` key\r\nCloses #5 and run `x`.", [5], [5]],
  ["- the ` key\n- Closes #5\n- run `x`", [5], [5]],
  ["1. Press the ` key.\n2. Closes #5\n3. Run `x`.", [5], [5]],
  ["1) Press the ` key.\n2) Closes #5\n3) Run `x`.", [5], [5]],
  ["- Press the ` key:\n    - Closes #5 and run `x`.", [5], [5]],
  ["- Press the ` key:\n\t- Closes #5 and run `x`.", [5], [5]],
  ["`Closes #5`", [], []],
  ["`a\nCloses #5`", [], []],
  ["``a `b` Closes #5``", [], []],
];

test("the gate and the spec reader answer every closing keyword, form and issue link as the table records", () => {
  const answers = TABLE.map(([body, , , closingIssuesReferences]) => [
    body,
    resolveLinkedIssuesFromPr({ body, closingIssuesReferences }),
    extractClosingIssueNumbers(body),
    ...(closingIssuesReferences ? [closingIssuesReferences] : []),
  ]);
  assert.deepEqual(answers, TABLE);
});
