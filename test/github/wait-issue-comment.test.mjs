import assert from "node:assert/strict";
import { test } from "bun:test";

import { createGitHubClient } from "../../packages/core/src/github/ci-issue-transport.mts";
import { parseWaitIssueCommentArgs, runCli } from "../../scripts/github/wait-issue-comment.mts";
import { FAKE_GITHUB_ENV, fakeGitHubFetch, githubAnswer } from "../_github-fake.mjs";

const BASE = ["--repo", "o/r", "--issue", "7"];
const ROUTE = "/repos/o/r/issues/7/comments";
const comment = (id, login, association = "OWNER") => ({ id, body: `body ${id}`, user: { login, type: "User" }, author_association: association });

/** A client of a fake GitHub that answers the comment list with `route`. */
async function github(route) {
  const { fetch, requests } = fakeGitHubFetch({ [`GET ${ROUTE}`]: route });
  return { client: await createGitHubClient({ env: FAKE_GITHUB_ENV, fetch, retryBaseMs: 0 }), requests };
}

/** Runs the command without the trust load and throws the error line of a failed read. */
async function wait(argv, io) {
  let err = "";
  await runCli(argv, { env: FAKE_GITHUB_ENV, stdout: { write: () => {} }, stderr: { write: (chunk) => { err += chunk; } }, loadTrustConfig: () => ({}), ...io });
  const code = process.exitCode;
  process.exitCode = 0;
  if (code) throw new Error(JSON.parse(err).error);
}

/** Each read takes the next entry of `reads` (the last one repeats). The clock moves only by the delays. */
async function run(argv, reads) {
  let clock = 0;
  let out = "";
  let read = 0;
  const { client, requests } = await github(() => reads[Math.min(read++, reads.length - 1)]);
  await wait(argv, {
    client,
    stdout: { write: (chunk) => { out += chunk; } },
    now: () => clock,
    delayImpl: async (ms) => { clock += ms; },
  });
  return { requests, result: JSON.parse(out), elapsedMs: clock };
}

test("returns a foreign comment that is older than a newer own comment, oldest first", async () => {
  const rows = [comment(10, "old"), comment(13, "me"), comment(12, "other")];
  const { result, requests } = await run([...BASE, "--last-read-id", "10", "--own-ids", "13", "--timeout", "0"], [rows]);
  assert.equal(result.status, "changed");
  assert.deepEqual(result.comments, [{ id: 12, author: "other", body: "body 12" }]);
  assert.deepEqual(requests, [`GET ${ROUTE}?per_page=100`]);
});

test("reads every page, and without a last read id returns the whole thread sorted by id", async () => {
  const first = githubAnswer([comment(2, "a"), comment(1, "b")]);
  first.headers.set("link", `<https://api.github.com${ROUTE}?per_page=100&page=2>; rel="next"`);
  const { result } = await run([...BASE, "--timeout", "0"], [first, [comment(3, "c")]]);
  assert.deepEqual(result.comments.map((c) => c.id), [1, 2, 3]);
});

test("skips an outside author and names the login once", async () => {
  const rows = [comment(2, "stranger", "NONE"), comment(3, "stranger", "NONE"), comment(4, "friend", "MEMBER")];
  const { result } = await run([...BASE, "--last-read-id", "1", "--timeout", "0"], [rows]);
  assert.deepEqual(result.comments.map((c) => c.id), [4]);
  assert.deepEqual(result.skippedLogins, ["stranger"]);
});

test("waits until a comment arrives", async () => {
  const { result, requests, elapsedMs } = await run([...BASE, "--last-read-id", "1", "--timeout", "150"], [[], [comment(2, "a")]]);
  assert.equal(result.status, "changed");
  assert.equal(requests.length, 2);
  assert.equal(elapsedMs, 60_000);
});

test("returns timeout at the end of the budget", async () => {
  const { result, elapsedMs } = await run([...BASE, "--timeout", "90"], [[comment(2, "stranger", "NONE")]]);
  assert.equal(result.status, "timeout");
  assert.deepEqual(result.comments, []);
  assert.deepEqual(result.skippedLogins, ["stranger"]);
  assert.equal(result.outcome, undefined);
  assert.equal(elapsedMs, 90_000);
});

test("a budget above 170 seconds returns pending with a reissue that keeps the ids and the remaining time", async () => {
  const { result, elapsedMs } = await run([...BASE, "--last-read-id", "5", "--own-ids", "6,8", "--timeout", "1200"], [[]]);
  assert.equal(elapsedMs, 170_000);
  assert.equal(result.outcome, "pending");
  assert.equal(result.remainingTimeoutSeconds, 1030);
  assert.match(result.reissue, /scripts\/github\/wait-issue-comment\.mjs --repo o\/r --issue 7 --last-read-id 5 --own-ids 6,8 --timeout 1030$/);
});

/**
 * Seams of a command whose read number `at` fails with `status`. With "killed" its deadline has passed and the
 * fake answers a new comment, so only a read that stops on the signal drops it.
 */
async function failingRead(at, status) {
  const killed = status === "killed";
  let reads = 0;
  let clock = 0;
  const { client } = await github(() => (++reads !== at ? [] : killed ? [comment(2, "a")] : githubAnswer({ message: "refused" }, status)));
  return {
    client,
    deadline: () => (killed && reads + 1 === at ? AbortSignal.abort() : new AbortController().signal),
    now: () => clock,
    delayImpl: async (ms) => { clock += ms; },
  };
}

test("a last read killed at its bound keeps the previous result and returns pending with the reissue", async () => {
  let out = "";
  await wait([...BASE, "--timeout", "1200"], {
    ...(await failingRead(4, "killed")),
    stdout: { write: (chunk) => { out += chunk; } },
  });
  const result = JSON.parse(out);
  assert.equal(result.status, "timeout");
  assert.equal(result.outcome, "pending");
  assert.match(result.reissue, /--timeout 1030$/);
});

test("the reissue time subtracts the time that the reads took", async () => {
  let clock = 0;
  let reads = 0;
  let out = "";
  const { client } = await github(() => {
    if (++reads === 4) clock += 10_000;
    return [];
  });
  await wait([...BASE, "--timeout", "1200"], {
    client,
    stdout: { write: (chunk) => { out += chunk; } },
    now: () => clock,
    delayImpl: async (ms) => { clock += ms; },
  });
  assert.match(JSON.parse(out).reissue, /--timeout 1020$/);
});

test("a later read with no time left sends no request", async () => {
  let clock = 0;
  let out = "";
  const { client, requests } = await github([]);
  await wait([...BASE, "--timeout", "1200"], {
    client,
    stdout: { write: (chunk) => { out += chunk; } },
    now: () => clock,
    delayImpl: async () => { clock = 176_000; },
  });
  assert.equal(JSON.parse(out).outcome, "pending");
  assert.equal(requests.length, 1);
});

test("a failed GitHub read throws", async () => {
  await assert.rejects(wait([...BASE, "--timeout", "0"], await failingRead(1, 404)), /refused/);
});

test("a GitHub read killed at its bound reports the timeout", async () => {
  await assert.rejects(
    wait([...BASE, "--timeout", "0"], await failingRead(1, "killed")),
    /gh command failed: timed out after 60000ms/,
  );
});

test("a killed final read with no reissue throws", async () => {
  await assert.rejects(wait([...BASE, "--timeout", "90"], await failingRead(3, "killed")), /gh command failed: timed out after/);
});

test("a later read that fails with another error throws", async () => {
  await assert.rejects(wait([...BASE, "--timeout", "90"], await failingRead(2, 401)), /refused/);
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
