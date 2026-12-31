// One table of closing keywords, forms and issue links, read by the gate's linked-issue detector and by the spec reader.
import assert from "node:assert/strict";
import { test } from "bun:test";

import { extractClosingIssueNumbers } from "@dev-loops/core/loop/issue-refinement-artifact";

import { resolveLinkedIssuesFromPr } from "../../scripts/loop/detect-pr-gate-coordination-state.mts";

// [PR body, gate answer, spec reader answer, closingIssuesReferences of the PR]
const TABLE = [
  ["close #1", [], [1]],
  ["closes #1", [1], [1]],
  ["closed #1", [], [1]],
  ["fix #1", [], [1]],
  ["fixes #1", [1], [1]],
  ["fixed #1", [], [1]],
  ["resolve #1", [], [1]],
  ["resolves #1", [1], [1]],
  ["resolved #1", [], [1]],
  ["CLOSES #1", [1], [1]],
  ["closing #1", [], []],
  ["refs #1", [], []],
  ["discloses #1", [1], []],
  ["Closes: #1", [], [1]],
  ["Closes :#1", [], []],
  ["Closes#1", [], []],
  ["Closes\n#1", [1], [1]],
  ["Closes #0", [], []],
  ["Closes #2, closes #1 and fixes #2", [2, 1], [2, 1]],
  ["Closes #1 and #2", [1], [1]],
  ["Closes owner/repo#1", [], [1]],
  ["Closes https://github.com/owner/repo/issues/1", [], []],
  ["Closes [#1](https://github.com/owner/repo/issues/1)", [], []],
  ["`Closes #1`", [1], []],
  ["```\nCloses #1\n```", [1], []],
  ["Refs #2 [slice: a]", [2], []],
  ["Closes #1 [slice: a]", [1], [1]],
  ["closed #1\nRefs #2 [slice: a]", [2], [1]],
  ["Refs #2 [slice: a]\nRefs #3 [slice: b]", [], []],
  ["Closes #1", [7], [1], [{ number: 7 }]],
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
