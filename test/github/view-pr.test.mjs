import assert from "node:assert/strict";
import { test } from "bun:test";

import { parseViewPrCliArgs, viewPr, runCli } from "../../scripts/github/view-pr.mjs";
import { readFullLabel } from "../../scripts/github/write-gate-context.mjs";
import { defaultReadCi } from "../../scripts/loop/resolve-validation.mjs";
import { captureStream, makeJsonGhStub as stubGh } from "../_helpers.mjs";

const PR = {
  number: 88,
  title: "Wrap gh pr reads",
  state: "OPEN",
  isDraft: true,
  headRefName: "issue-1057",
  baseRefName: "main",
  headRefOid: "abc123",
  mergeStateStatus: "CLEAN",
  author: { login: "mfittko" },
  body: "b",
  mergeable: "MERGEABLE",
  mergedAt: null,
  url: "https://github.com/o/n/pull/88",
};

test("parseViewPrCliArgs: defaults include the loop field set", () => {
  const out = parseViewPrCliArgs(["--repo", "o/n", "--pr", "88"]);
  assert.equal(out.repo, "o/n");
  assert.equal(out.pr, 88);
  assert.match(out.ghFields, /mergeStateStatus/);
  assert.match(out.ghFields, /headRefOid/);
});

test("parseViewPrCliArgs: requires --repo and --pr", () => {
  assert.throws(() => parseViewPrCliArgs(["--repo", "o/n"]), /requires both --repo/);
  assert.throws(() => parseViewPrCliArgs(["--pr", "1"]), /requires both --repo/);
});

test("parseViewPrCliArgs: --json overrides fields and rejects junk", () => {
  const out = parseViewPrCliArgs(["--repo", "o/n", "--pr", "1", "--json", "state, mergeable"]);
  assert.equal(out.ghFields, "state,mergeable");
  assert.throws(() => parseViewPrCliArgs(["--repo", "o/n", "--pr", "1", "--json", "state;drop"]), /field names/);
  assert.throws(() => parseViewPrCliArgs(["--repo", "o/n", "--pr", "1", "--json", " "]), /at least one field/);
});

test("viewPr: reads the named fields and returns them as gh pr view does", async () => {
  const { run, calls } = stubGh(PR);
  const result = await viewPr({ repo: "o/n", pr: 88, fields: "number,state,mergeStateStatus" }, { run });
  assert.deepEqual(result, { ok: true, pr: { mergeStateStatus: "CLEAN", number: 88, state: "OPEN" } });
  assert.deepEqual(calls, [["pr", "view", "88", "--repo", "o/n", "--json", "number,state,mergeStateStatus"]]);
});

test("readFullLabel and defaultReadCi pass their time limit to the read", async () => {
  stubGh({ labels: [], headRefOid: "abc123", statusCheckRollup: [] });
  const timeout = AbortSignal.timeout;
  // Only the two limits of the callers: 30 s for the label, 10 s for the CI status.
  AbortSignal.timeout = (ms) => (ms === 30_000 || ms === 10_000 ? AbortSignal.abort(new Error(`limit ${ms}`)) : timeout.call(AbortSignal, ms));
  try {
    assert.equal((await readFullLabel({ repo: "o/n", pr: 88 })).error?.message, "limit 30000");
    await assert.rejects(defaultReadCi({ repo: "o/n", pr: 88 }), /limit 10000/);
  } finally {
    AbortSignal.timeout = timeout;
  }
});

test("viewPr: a failed read and an answer without the pull request throw", async () => {
  stubGh(null, { code: 1, stderr: "no such PR" });
  await assert.rejects(() => viewPr({ repo: "o/n", pr: 88, fields: "state" }), /no such PR/);
  stubGh([1, 2]);
  await assert.rejects(() => viewPr({ repo: "o/n", pr: 88, fields: "state" }), /no field state/);
});

test("viewPr: a field without a gh-wire reader is read by gh, also beside a known one", async () => {
  const { run, calls } = stubGh({ title: "t", comments: [] });
  await viewPr({ repo: "o/n", pr: 88, fields: "title,comments" }, { run });
  assert.deepEqual(calls[0], ["pr", "view", "88", "--repo", "o/n", "--json", "title,comments"]);
  await assert.rejects(() => viewPr({ repo: "o/n", pr: 88, fields: "reviews" }, { run: stubGh(null, { code: 1, stderr: "boom" }).run }), /gh pr view failed: boom/);
});

// Wiring: this command's parser + viewPr operation compose through the shared
// runReadCommandCli shell to produce the `.pr.*` result shape. The generic shell
// matrix (--silent, invalid-filter refusal, parse-vs-runtime errors) is covered
// once in test/lib/run-read-command-cli.test.mjs (#2037).
test("runCli: parser + viewPr wire through the shared shell (--jq extracts mergeStateStatus)", async () => {
  const { run } = stubGh(PR);
  const stdout = captureStream();
  const code = await runCli(["--repo", "o/n", "--pr", "88", "--jq", ".pr.mergeStateStatus"], { run, stdout });
  assert.equal(code, 0);
  assert.equal(stdout.get().trim(), "CLEAN");
});

test("runCli: --json body --jq .body resolves against the requested field; a missing path exits non-zero (AC1, AC2)", async () => {
  const { run } = stubGh({ body: "pr body" });
  const stdout = captureStream();
  assert.equal(await runCli(["--repo", "o/n", "--pr", "7", "--json", "body", "--jq", ".body"], { run, stdout }), 0);
  assert.equal(stdout.get().trim(), "pr body");

  const { run: run2 } = stubGh({ title: "t" });
  const stderr = captureStream();
  const code = await runCli(["--repo", "o/n", "--pr", "7", "--json", "title", "--jq", ".body"], { run: run2, stdout: captureStream(), stderr });
  assert.notEqual(code, 0);
  assert.match(stderr.get(), /\.pr\.title/);
});
