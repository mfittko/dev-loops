import assert from "node:assert/strict";
import { test } from "bun:test";

import { listCommitRuns, readHeadCi, readPrHead } from "../src/github/ci-reads.mjs";

const ok = (payload) => ({ code: 0, stdout: JSON.stringify(payload), stderr: "" });
const failed = (stderr = "boom") => ({ code: 1, stdout: "", stderr });
const head = (checkRuns, statuses) => readHeadCi(
  { repo: "o/r", headSha: "abc" },
  { runChild: async (_command, args) => (args.at(-1).includes("check-runs") ? checkRuns : statuses) },
);

test("readHeadCi returns every check run and status of all pages", async () => {
  const runs = [
    { name: "gate-evidence", conclusion: "failure" },
    { name: "test", conclusion: "cancelled" },
    { name: "test", conclusion: "success" },
  ];
  const statuses = [{ context: "gate-evidence", state: "failure" }, { context: "ci/circle", state: "success" }];
  assert.deepEqual(
    await head(ok([{ check_runs: runs.slice(0, 2) }, { check_runs: runs.slice(2) }]), ok({ statuses })),
    { checkRuns: runs, statuses },
  );
});

test("readHeadCi returns null for a failed call, invalid JSON and a page without a list", async () => {
  const good = { checkRuns: ok({ check_runs: [] }), statuses: ok({ statuses: [] }) };
  for (const bad of [failed(), { code: 0, stdout: "{", stderr: "" }, ok([{}]), ok([]), ok(null)]) {
    assert.deepEqual(await head(bad, good.statuses), { checkRuns: null, statuses: [] });
    assert.deepEqual(await head(good.checkRuns, bad), { checkRuns: [], statuses: null });
  }
});

const prHead = (graphql, rest = failed()) => readPrHead(
  { repo: "o/r", pr: 1 },
  { runChild: async (_command, args) => (args[0] === "pr" ? graphql : rest) },
);

test("readPrHead returns the rollup list, or an empty list when GraphQL returned no list", async () => {
  const rollup = [{ name: "test" }];
  assert.deepEqual(await prHead(ok({ headRefOid: " abc ", statusCheckRollup: rollup })), { headSha: "abc", statusCheckRollup: rollup });
  for (const statusCheckRollup of [null, undefined, {}]) {
    assert.deepEqual(await prHead(ok({ headRefOid: "abc", statusCheckRollup })), { headSha: "abc", statusCheckRollup: [] });
  }
});

test("readPrHead returns a null rollup only after the REST fallback", async () => {
  const limited = failed("API rate limit exceeded");
  assert.deepEqual(await prHead(limited, ok({ head: { sha: "abc" } })), { headSha: "abc", statusCheckRollup: null });
  await assert.rejects(prHead(limited), /API rate limit exceeded/u);
});

test("readPrHead throws on a failed call and a missing head", async () => {
  await assert.rejects(prHead(failed()), /boom/u);
  await assert.rejects(prHead(ok({})), /Missing required PR facts: headRefOid/u);
});

test("listCommitRuns returns the entries as printed and throws on a non-array payload", async () => {
  const runs = [{ name: "ci", status: "completed", conclusion: "success", extra: 1 }];
  const read = (result) => listCommitRuns({ repo: "o/r", commit: "abc" }, { runChild: async () => result });
  assert.deepEqual(await read(ok(runs)), runs);
  await assert.rejects(read(ok({})), /gh run list did not return a JSON array/u);
  await assert.rejects(read(failed()), /gh run list failed: boom/u);
});
