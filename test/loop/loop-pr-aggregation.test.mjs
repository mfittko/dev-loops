import assert from "node:assert/strict";
import { test } from "bun:test";

import {
  OPEN_PR_LIST_LIMIT,
  listOpenPrs,
} from "../../scripts/loop/_loop-pr-aggregation.mjs";
import { makeJsonGhStub } from "../_helpers.mjs";

const listWith = (stub) => listOpenPrs({ repo: "owner/repo" }, { env: process.env, ghCommand: "gh", runChild: stub.run });

test("listOpenPrs normalizes, filters, and sorts the gh payload", async () => {
  const stub = makeJsonGhStub([
    { number: 7, title: "Seven", url: "u7", isDraft: true, headRefName: "f7", author: { login: "alice" } },
    { number: 3, title: "Three", url: "u3", isDraft: false, headRefName: "f3", author: { login: "bob" } },
    { number: null, title: "skip-no-number" },
    { number: 5 },
  ]);
  const prs = await listWith(stub);
  assert.deepEqual(prs, [
    { number: 3, title: "Three", url: "u3", isDraft: false, headRefName: "f3", authorLogin: "bob" },
    { number: 5, title: "", url: null, isDraft: false, headRefName: null, authorLogin: null },
    { number: 7, title: "Seven", url: "u7", isDraft: true, headRefName: "f7", authorLogin: "alice" },
  ]);
  assert.ok(stub.calls[0].includes("--repo") && stub.calls[0].includes("owner/repo"));
});

test("listOpenPrs throws on gh failure", async () => {
  await assert.rejects(listWith(makeJsonGhStub(null, { code: 1, stderr: "boom" })), /gh command failed: boom/);
});

test("listOpenPrs throws when payload is not an array", async () => {
  await assert.rejects(listWith(makeJsonGhStub({ not: "array" })), /expected an array/);
});

test("OPEN_PR_LIST_LIMIT is the shared constant", () => {
  assert.equal(OPEN_PR_LIST_LIMIT, 1000);
});
