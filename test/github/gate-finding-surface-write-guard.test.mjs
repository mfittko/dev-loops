import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { commentDeferredFindings } from "../../scripts/github/_gate-finding-surface.mts";
import { buildDeferredFindingsComment } from "../../scripts/github/_finding-markers.mts";
import { trustCommentFixtures, writeGhStub } from "../_helpers.mjs";

// AC4 regression for issue #2216: the PR-2215 incident path let an unstubbed
// `bun run verify` reach a live GitHub write. The deferral path now writes
// exactly one thing, the batched deferral comment (core commentIssue), and never
// creates an issue. commentDeferredFindings is the exported surface judge-pass
// and close-gate-findings both call, so the path is modelled here.
//
// The reads (closing-reference lookup, the target's comment list) go to a fake
// `gh` binary on disk, so nothing touches the network. The write seam (`run`,
// `commentIssue`) stays at its live default. Without the stub attestation in
// the env, the guard must block the write; with it, the write reaches the fake.

const entries = [{ fingerprint: "1111111111111111", severity: "low", angle: "scope", summary: "deferred finding" }];

async function withFakeGh(fn) {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "deferral-write-guard-"));
  try {
    const listed = buildDeferredFindingsComment({ repo: "owner/repo", pr: 2215, entries });
    const view = (closing, body = "") => `${JSON.stringify({ body, closingIssuesReferences: closing.map((number) => ({ number, repository: { name: "repo", owner: { login: "owner" } } })) })}\n`;
    const { env, ghPath } = await writeGhStub(tmpDir, [
      { assertArgs: ["pr", "view"], stdout: view([999]) },
      { assertArgs: ["api"], stdout: "[]\n" },
      { assertArgs: ["issue", "comment", "999"], stdout: "https://github.com/owner/repo/issues/999#issuecomment-1\n" },
      // ADR 3892 and 4122: the reread lists the posted comment, then the release reads a body whose Non-goals reopen line names the issue (a non-last slice, so the release path runs, not the last-slice keep), writes nothing and rereads the link.
      { assertArgs: ["api"], stdout: `${JSON.stringify(trustCommentFixtures([[{ body: listed }]]))}\n` },
      { assertArgs: ["pr", "view"], stdout: view([999], "## Non-goals\n\n- Reopens #999 for the next slice.\n\nRefs #999 [slice: s1]") },
      { assertArgs: ["pr", "view"], stdout: view([]) },
    ]);
    return await fn({ env, ghPath });
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

test("AC4 the deferral comment write fails closed when the write path is unstubbed", async () => {
  await withFakeGh(async ({ env, ghPath }) => {
    const { DEV_LOOPS_GH_STUB: _attestation, ...unattestedEnv } = env;
    await assert.rejects(
      () => commentDeferredFindings({ repo: "owner/repo", pr: 2215, entries }, { env: unattestedEnv, ghCommand: ghPath }),
      (err) => err.code === "GH_WRITE_UNSTUBBED_IN_TEST",
    );
  });
});

test("AC2/AC4 a properly-stubbed deferral comment runs unaffected and creates no issue", async () => {
  await withFakeGh(async ({ env, ghPath }) => {
    const result = await commentDeferredFindings({ repo: "owner/repo", pr: 2215, entries }, { env, ghCommand: ghPath });
    assert.equal(result.issueNumber, 999);
    assert.deepEqual([...result.appendedFingerprints], ["1111111111111111"]);
  });
});
