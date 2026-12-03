import assert from "node:assert/strict";
import { test } from "bun:test";
import { resolveLinkedPrGuard } from "../../scripts/github/create-pr.mjs";

const payload = JSON.stringify({
  data: { repository: { issue: { timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{
    __typename: "ConnectedEvent",
    createdAt: "2026-04-30T10:00:00Z",
    subject: { __typename: "PullRequest", number: 90, state: "OPEN", url: "https://github.com/owner/repo/pull/90", repository: { nameWithOwner: "owner/repo" } },
  }] } } } },
});
const runtime = { runChild: async () => ({ code: 0, stdout: payload, stderr: "" }) };
const args = { repo: "owner/repo", issue: 7, allowReplacementPr: null, runtime };

test("a slice line naming the issue skips the sibling-PR check", async () => {
  assert.deepEqual(await resolveLinkedPrGuard({ ...args, body: "Closes #7 [slice: x]\n" }), { refusal: null });
});

test("a requested replacement still probes with a Closes slice line", async () => {
  const { refusal } = await resolveLinkedPrGuard({ ...args, allowReplacementPr: 90, body: "Closes #7 [slice: x]\n" });
  assert.equal(refusal, null);
  let probed = false;
  const probe = { runChild: async () => { probed = true; return { code: 0, stdout: payload, stderr: "" }; } };
  await resolveLinkedPrGuard({ ...args, allowReplacementPr: 90, body: "Closes #7 [slice: x]\n", runtime: probe });
  assert.equal(probed, true);
});

test("a plain closing body still refuses on an open sibling PR", async () => {
  const { refusal } = await resolveLinkedPrGuard({ ...args, body: "Closes #7\n" });
  assert.match(refusal, /FACADE-LINKED-PR-SINGLE-ARTIFACT/);
  assert.match(refusal, /--allow-replacement-pr 90/);
});
