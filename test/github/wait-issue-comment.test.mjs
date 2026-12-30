import assert from "node:assert/strict";
import { test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { writeGhStub } from "../_helpers.mjs";
import { parseWaitIssueCommentArgs, runCli } from "../../scripts/github/wait-issue-comment.mts";

const BASE = ["--repo", "o/r", "--issue", "7"];
const comment = (id, login, association = "OWNER") => ({ id, body: `body ${id}`, user: { login, type: "User" }, author_association: association });

/** Each read takes the next entry of `reads` (the last one repeats). The clock moves only by the delays. */
async function run(argv, reads) {
  const calls = [];
  let clock = 0;
  let out = "";
  await wait(argv, {
    stdout: { write: (chunk) => { out += chunk; } },
    now: () => clock,
    delayImpl: async (ms) => { clock += ms; },
    runChildImpl: async (command, args) => {
      calls.push([command, ...args]);
      return { code: 0, stderr: "", stdout: JSON.stringify(reads[Math.min(calls.length, reads.length) - 1]) };
    },
  });
  return { calls, result: JSON.parse(out), elapsedMs: clock };
}

/** Runs the command without the trust load and throws the error line of a failed read. */
async function wait(argv, io) {
  let err = "";
  await runCli(argv, { stdout: { write: () => {} }, stderr: { write: (chunk) => { err += chunk; } }, loadTrustConfig: () => ({}), ...io });
  const code = process.exitCode;
  process.exitCode = 0;
  if (code) throw new Error(JSON.parse(err).error);
}

test("returns a foreign comment that is older than a newer own comment, oldest first", async () => {
  const pages = [[comment(10, "old"), comment(13, "me"), comment(12, "other")]];
  const { result, calls } = await run([...BASE, "--last-read-id", "10", "--own-ids", "13", "--timeout", "0"], [pages]);
  assert.equal(result.status, "changed");
  assert.deepEqual(result.comments, [{ id: 12, author: "other", body: "body 12" }]);
  assert.deepEqual(calls, [["gh", "api", "--paginate", "--slurp", "repos/o/r/issues/7/comments?per_page=100"]]);
});

test("reads every page, and without a last read id returns the whole thread sorted by id", async () => {
  const { result } = await run([...BASE, "--timeout", "0"], [[[comment(2, "a"), comment(1, "b")], [comment(3, "c")]]]);
  assert.deepEqual(result.comments.map((c) => c.id), [1, 2, 3]);
});

test("skips an outside author and names the login once", async () => {
  const pages = [[comment(2, "stranger", "NONE"), comment(3, "stranger", "NONE"), comment(4, "friend", "MEMBER")]];
  const { result } = await run([...BASE, "--last-read-id", "1", "--timeout", "0"], [pages]);
  assert.deepEqual(result.comments.map((c) => c.id), [4]);
  assert.deepEqual(result.skippedLogins, ["stranger"]);
});

test("waits until a comment arrives", async () => {
  const { result, calls, elapsedMs } = await run([...BASE, "--last-read-id", "1", "--timeout", "150"], [[[]], [[comment(2, "a")]]]);
  assert.equal(result.status, "changed");
  assert.equal(calls.length, 2);
  assert.equal(elapsedMs, 60_000);
});

test("returns timeout at the end of the budget", async () => {
  const { result, elapsedMs } = await run([...BASE, "--timeout", "90"], [[[comment(2, "stranger", "NONE")]]]);
  assert.equal(result.status, "timeout");
  assert.deepEqual(result.comments, []);
  assert.deepEqual(result.skippedLogins, ["stranger"]);
  assert.equal(result.outcome, undefined);
  assert.equal(elapsedMs, 90_000);
});

test("a budget above 170 seconds returns pending with a reissue that keeps the ids and the remaining time", async () => {
  const { result, elapsedMs } = await run([...BASE, "--last-read-id", "5", "--own-ids", "6,8", "--timeout", "1200"], [[[]]]);
  assert.equal(elapsedMs, 170_000);
  assert.equal(result.outcome, "pending");
  assert.equal(result.remainingTimeoutSeconds, 1030);
  assert.match(result.reissue, /scripts\/github\/wait-issue-comment\.mjs --repo o\/r --issue 7 --last-read-id 5 --own-ids 6,8 --timeout 1030$/);
});

test("a last read killed at its bound keeps the previous result and returns pending with the reissue", async () => {
  let clock = 0;
  let reads = 0;
  let out = "";
  await wait([...BASE, "--timeout", "1200"], {
    stdout: { write: (chunk) => { out += chunk; } },
    now: () => clock,
    delayImpl: async (ms) => { clock += ms; },
    runChildImpl: async () => (++reads < 4 ? { code: 0, stderr: "", stdout: "[[]]" } : { code: null, stdout: "", stderr: "", timedOut: true }),
  });
  const result = JSON.parse(out);
  assert.equal(reads, 4);
  assert.equal(result.status, "timeout");
  assert.equal(result.outcome, "pending");
  assert.match(result.reissue, /--timeout 1030$/);
});

test("the reissue time subtracts the time that the reads took", async () => {
  let clock = 0;
  let reads = 0;
  let out = "";
  await wait([...BASE, "--timeout", "1200"], {
    stdout: { write: (chunk) => { out += chunk; } },
    now: () => clock,
    delayImpl: async (ms) => { clock += ms; },
    runChildImpl: async () => {
      if (++reads === 4) clock += 10_000;
      return { code: 0, stderr: "", stdout: "[[]]" };
    },
  });
  assert.match(JSON.parse(out).reissue, /--timeout 1020$/);
});

test("a later read with no time left starts no gh child", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wait-issue-comment-"));
  try {
    const { env, ghLogPath } = await writeGhStub(dir, [{ stdout: "[[]]\n" }], { logCalls: true });
    let clock = 0;
    let out = "";
    await wait([...BASE, "--timeout", "1200"], {
      env,
      stdout: { write: (chunk) => { out += chunk; } },
      now: () => clock,
      delayImpl: async () => { clock = 176_000; },
    });
    assert.equal(JSON.parse(out).outcome, "pending");
    assert.equal((await readFile(ghLogPath, "utf8")).trim().split("\n").length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a failed GitHub read throws", async () => {
  await assert.rejects(
    wait([...BASE, "--timeout", "0"], { runChildImpl: async () => ({ code: 1, stdout: "", stderr: "HTTP 404" }) }),
    /gh command failed: HTTP 404/,
  );
});

test("a GitHub read killed at its bound reports the timeout", async () => {
  await assert.rejects(
    wait([...BASE, "--timeout", "0"], { runChildImpl: async () => ({ code: null, stdout: "", stderr: "", timedOut: true }) }),
    /gh command failed: timed out after 60000ms/,
  );
});

/** Three reads with a 90 s budget; `failed` replaces the read number `at`. */
async function failLaterRead(at, failed) {
  let clock = 0;
  let reads = 0;
  await wait([...BASE, "--timeout", "90"], {
    stdout: { write: () => {} },
    now: () => clock,
    delayImpl: async (ms) => { clock += ms; },
    runChildImpl: async () => (++reads === at ? failed : { code: 0, stderr: "", stdout: "[[]]" }),
  });
}

test("a killed final read with no reissue throws", async () => {
  await assert.rejects(failLaterRead(3, { code: null, stdout: "", stderr: "", timedOut: true }), /gh command failed: timed out after/);
});

test("a later read that fails with another error throws", async () => {
  await assert.rejects(failLaterRead(2, { code: 1, stdout: "", stderr: "HTTP 401" }), /gh command failed: HTTP 401/);
});

test("refuses malformed arguments", () => {
  for (const argv of [
    ["--issue", "7", "--timeout", "0"],
    [...BASE],
    ["--repo", "o", "--issue", "7", "--timeout", "0"],
    [...BASE, "--timeout", "-1"],
    [...BASE, "--timeout", "0", "--last-read-id", "x"],
    [...BASE, "--timeout", "0", "--own-ids", "1,,2"],
    [...BASE, "--timeout", "0", "--own-ids", "https://github.com/o/r/issues/7#issuecomment-1"],
  ]) {
    assert.throws(() => parseWaitIssueCommentArgs(argv), undefined, argv.join(" "));
  }
});
