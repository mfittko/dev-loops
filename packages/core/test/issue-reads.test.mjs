import assert from "node:assert/strict";
import { test } from "bun:test";

import { listIssues } from "../src/github/issue-ops.mjs";
import { readIssueList } from "../src/github/issue-reads.mjs";

const answer = (stdout, code = 0) => async () => ({ code, stdout, stderr: code === 0 ? "" : "boom" });

test("readIssueList keeps an entry without a title, which listIssues drops", async () => {
  const entries = [{ number: 1, state: "OPEN", labels: [{ name: "a" }] }, { number: 2, title: "t", state: "OPEN", labels: [] }];
  const run = answer(JSON.stringify(entries));
  assert.deepEqual(await readIssueList({ repo: "o/r" }, { run }), entries);
  assert.deepEqual((await listIssues({ repo: "o/r" }, { run })).issues.map((issue) => issue.number), [2]);
});

test("readIssueList throws on a failed call and on a non-array payload", async () => {
  await assert.rejects(readIssueList({ repo: "o/r" }, { run: answer("", 1) }), /gh issue list failed: boom/u);
  await assert.rejects(readIssueList({ repo: "o/r" }, { run: answer("{}") }), /did not return a JSON array/u);
});
