import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterAll, test } from "bun:test";
import { initGitFixture, runNode as runNodeHelper, writeGhStub as writeGhStubHelper } from "../_helpers.mjs";
import { gitEnvNoDirOverrides } from "../../scripts/loop/_repo-root-resolver.mjs";
import { hasCommitShaReference } from "../../scripts/github/reply-resolve-review-thread.mjs";

const scriptPath = path.resolve("scripts/github/reply-resolve-review-thread.mjs");

const runNode = (args = [], options = {}) => runNodeHelper(scriptPath, args, options);

function createReviewThreadsPayload(threads) {
  return `${JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          reviewThreads: {
            nodes: threads,
          },
        },
      },
    },
  })}\n`;
}

const writeGhStub = (tempDir, entries) => writeGhStubHelper(tempDir, entries, { repeatLastOnOverflow: true, logCalls: true });

const threadEntry = {
  assertArgs: ["api", "graphql", "--field", "owner=owner", "--field", "name=repo", "--field", "pr=17"],
  stdout: createReviewThreadsPayload([{ id: "THREAD_123", comments: { nodes: [{ id: "PRRC_node_123", databaseId: 123 }] } }]),
};
const replyEntry = (stdinIncludes) => ({
  assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/comments/123/replies", "--input", "-"],
  ...(stdinIncludes ? { assertStdinIncludes: [stdinIncludes] } : {}),
  stdout: '{"id":456,"html_url":"https://github.com/owner/repo/pull/17#discussion_r456"}\n',
});
const resolveEntry = {
  assertArgs: ["api", "graphql", "--field", "threadId=THREAD_123"],
  stdout: '{"data":{"resolveReviewThread":{"thread":{"id":"THREAD_123","isResolved":true}}}}\n',
};
const threadArgs = (bodyFile, disposition = "fixed") => ["--repo", "owner/repo", "--pr", "17", "--comment-id", "123", "--thread-id", "THREAD_123", "--body-file", bodyFile, ...(disposition ? ["--disposition", disposition] : [])];

// Hermetic default cwd: a fresh git fixture, never the operator's checkout.
const defaultFixtureDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-reply-resolve-default-"));
initGitFixture(defaultFixtureDir, { commit: "head" });
afterAll(() => rm(defaultFixtureDir, { recursive: true, force: true }));
const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: defaultFixtureDir, encoding: "utf8", env: { ...gitEnvNoDirOverrides(), GIT_INDEX_FILE: undefined } }).trim();
const headViewEntry = { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"], stdout: `${JSON.stringify({ headRefOid: headSha })}\n` };

async function runReply(body, entries, disposition, cwd = defaultFixtureDir, extraArgs = []) {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-reply-resolve-thread-"));
  try {
    const bodyFile = path.join(tempDir, "reply.md");
    await writeFile(bodyFile, body, "utf8");
    const gh = await writeGhStub(tempDir, entries);
    const env = { ...gh.env };
    delete env.GIT_DIR;
    delete env.GIT_WORK_TREE;
    const result = await runNode([...threadArgs(bodyFile, disposition), ...extraArgs], { env, cwd });
    const ghLog = (await readFile(gh.ghLogPath, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    return { result, ghLog };
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

test("reply-resolve-review-thread posts a reply then resolves the thread", async () => {
  const { result, ghLog } = await runReply(
    "Fixed in 93cd7f8. Added the missing symlinked-ancestor guard and coverage.\n",
    [threadEntry, replyEntry('"body":"Fixed in 93cd7f8. Added the missing symlinked-ancestor guard and coverage.\\n"'), resolveEntry],
    "deferred",
  );

  assert.equal(result.code, 0);
  assert.equal(result.stderr, "");
  assert.deepEqual(JSON.parse(result.stdout), {
    ok: true,
    repo: "owner/repo",
    pr: 17,
    commentId: 123,
    threadId: "THREAD_123",
    replyId: 456,
    replyUrl: "https://github.com/owner/repo/pull/17#discussion_r456",
    resolved: true,
  });
  assert.equal(ghLog.length, 3);
  assert.equal(ghLog[1].includes("--input"), true);
  assert.equal(ghLog[1].some((entry) => entry.startsWith("body=")), false);
});

test("reply-resolve-review-thread --disposition rejected skips the fixed-SHA check and still posts and resolves", async () => {
  const { result, ghLog } = await runReply(
    "Rejected: the suggested change would broaden the scope of this PR.\n",
    [threadEntry, replyEntry(), resolveEntry],
    "rejected",
  );

  assert.equal(result.code, 0);
  assert.equal(JSON.parse(result.stdout).resolved, true);
  assert.equal(ghLog.length, 3);
  assert.equal(ghLog.some((entry) => entry.includes("pr") && entry.includes("view")), false);
});

test("reply-resolve-review-thread neutralizes a bare /copilot token in the reply body before posting", async () => {
  const { result } = await runReply(
    "Fixed in 93cd7f8. Also note the /copilot prohibition rule applies here.\n",
    [threadEntry, replyEntry('"body":"Fixed in 93cd7f8. Also note the `/copilot` prohibition rule applies here.\\n"'), resolveEntry],
    "deferred",
  );

  assert.equal(result.code, 0);
  assert.equal(result.stderr, "");
});

test("reply-resolve-review-thread rejects thin replies without commit SHA or dismissal reason", async () => {
  const { result, ghLog } = await runReply("Acknowledged.\n", [], "deferred");

  assert.equal(ghLog.length, 0, "the refusal runs before any gh call");
  assert.equal(result.code, 1);
  assert.equal(result.stdout, "");
  const parsed = JSON.parse(result.stderr);
  assert.equal(parsed.ok, false);
  assert.match(parsed.error, /Reply body \(13 characters after trimming\) must contain either a commit SHA reference or a dismissal reason/);
});

test("hasCommitShaReference unit — hex-with-letters accepted, bare numeric rejected, contextualized numeric accepted", () => {
  // Bare hex tokens with at least one hex letter — the common case
  assert.equal(hasCommitShaReference("Fixed in abc1234."), true);
  assert.equal(hasCommitShaReference("39add8d"), true);
  assert.equal(hasCommitShaReference("0350a214"), true);

  // Bare pure-numeric token — no hex letters, no keyword context: rejected
  assert.equal(hasCommitShaReference("1234567"), false);
  assert.equal(hasCommitShaReference("12345678"), false);

  // Numeric token in explicit commit-reference context — rare-but-valid all-digit SHA form
  assert.equal(hasCommitShaReference("Fixed in 1234567"), true);
  assert.equal(hasCommitShaReference("Commit 1234567"), true);
  assert.equal(hasCommitShaReference("SHA 1234567"), true);
  assert.equal(hasCommitShaReference("https://github.com/owner/repo/commit/1234567"), true);
  assert.equal(hasCommitShaReference("See /commit/1234567 for details"), true);

  // Too short (6 chars) or too long (41 chars) — rejected
  assert.equal(hasCommitShaReference("abc123"), false);
  assert.equal(hasCommitShaReference("a".repeat(41)), false);

  // Empty / whitespace only
  assert.equal(hasCommitShaReference(""), false);
  assert.equal(hasCommitShaReference("   "), false);
});

test("reply-resolve-review-thread rejects malformed arguments and empty body files deterministically", async () => {
  const missing = await runNode(["--repo", "owner/repo"]);
  assert.equal(missing.code, 1);
  assert.equal(missing.stdout, "");
  const missingParsed = JSON.parse(missing.stderr);
  assert.equal(missingParsed.ok, false);
  assert.match(missingParsed.error, /Missing required option/i);

  const badRepo = await runNode(["--repo", " owner / repo ", "--pr", "17", "--comment-id", "123", "--thread-id", "THREAD_123", "--body-file", "x.md", "--disposition", "deferred"]);
  assert.equal(badRepo.code, 1);
  assert.equal(badRepo.stdout, "");
  const badRepoParsed = JSON.parse(badRepo.stderr);
  assert.equal(badRepoParsed.ok, false);
  assert.match(badRepoParsed.error, /repo|slug|owner/i);

  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-reply-resolve-empty-"));
  const emptyBody = path.join(tempDir, "empty.md");
  await writeFile(emptyBody, "   \n", "utf8");

  try {
    const empty = await runNode([
      "--repo",
      "owner/repo",
      "--pr",
      "17",
      "--comment-id",
      "123",
      "--thread-id",
      "THREAD_123",
      "--body-file",
      emptyBody,
      "--disposition",
      "deferred",
    ]);
    assert.equal(empty.code, 1);
    assert.equal(empty.stdout, "");
    assert.deepEqual(JSON.parse(empty.stderr), {
      ok: false,
      error: "--body-file must contain non-empty text",
    });
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("reply-resolve-review-thread refuses a literal null --body-file and names the recovery (#3316)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-reply-resolve-null-"));
  const nullBody = path.join(tempDir, "null.md");
  await writeFile(nullBody, "null\n", "utf8");
  try {
    const result = await runNode(["--repo", "owner/repo", "--pr", "17", "--comment-id", "123", "--thread-id", "THREAD_123", "--body-file", nullBody, "--disposition", "deferred"]);
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    const { error } = JSON.parse(result.stderr);
    assert.match(error, /is only `null`/);
    assert.match(error, /Fix the body source and retry\./);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("reply-resolve-review-thread preserves leading whitespace in the reply body payload", async () => {
  const { result } = await runReply(
    "  indented line with enough text to pass resolution contract\n",
    [threadEntry, replyEntry('"body":"  indented line with enough text to pass resolution contract\\n"'), resolveEntry],
    "deferred",
  );

  assert.equal(result.code, 0);
  assert.equal(result.stderr, "");
});

test("reply-resolve-review-thread reports reply and resolve failures deterministically", async () => {
  const body = "Resolved in 93cd7f8.\n";

  const { result: replyFailure } = await runReply(body, [threadEntry, { stderr: "gh: forbidden\n", exitCode: 1 }], "deferred");
  assert.equal(replyFailure.code, 1);
  assert.equal(replyFailure.stdout, "");
  assert.deepEqual(JSON.parse(replyFailure.stderr), {
    ok: false,
    error: "gh command failed: gh: forbidden",
  });

  const { result: missingReplyFields } = await runReply(body, [threadEntry, { stdout: '{"id":456}\n' }], "deferred");
  assert.equal(missingReplyFields.code, 1);
  assert.equal(missingReplyFields.stdout, "");
  assert.deepEqual(JSON.parse(missingReplyFields.stderr), {
    ok: false,
    error: "gh command failed: Reply payload did not include both id and html_url. Read the review threads of PR #17 of owner/repo before a retry: the reply may have landed.",
    recovery: "Read the review threads of PR #17 of owner/repo before a retry: the reply may have landed.",
  });

  const { result: resolveFailure } = await runReply(body, [
    threadEntry,
    replyEntry(),
    { stdout: '{"data":{"resolveReviewThread":{"thread":{"id":"THREAD_123","isResolved":false}}}}\n' },
  ], "deferred");
  assert.equal(resolveFailure.code, 1);
  assert.equal(resolveFailure.stdout, "");
  assert.deepEqual(JSON.parse(resolveFailure.stderr), {
    ok: false,
    error: "gh command failed: Review thread did not resolve successfully: THREAD_123. Read review thread THREAD_123 before a retry: the write may have landed.",
    recovery: "Read review thread THREAD_123 before a retry: the write may have landed.",
  });
});

test("reply-resolve-review-thread fails closed before mutating when comment and thread do not match", async () => {
  const { result, ghLog } = await runReply("Fixed in 93cd7f8.\n", [
    {
      ...threadEntry,
      stdout: createReviewThreadsPayload([
        { id: "THREAD_123", comments: { nodes: [{ id: "PRRC_node_999", databaseId: 999 }] } },
        { id: "THREAD_OLD", comments: { nodes: [{ id: "PRRC_node_123", databaseId: 123 }] } },
      ]),
    },
  ], "deferred");

  assert.equal(result.code, 1);
  assert.equal(result.stdout, "");
  assert.deepEqual(JSON.parse(result.stderr), {
    ok: false,
    error: "Review comment 123 does not belong to review thread THREAD_123 on pull request owner/repo#17",
  });
  assert.equal(ghLog.length, 1);
});

test("reply-resolve-review-thread fails closed before mutating when the target thread is missing", async () => {
  const { result, ghLog } = await runReply("Fixed in 93cd7f8.\n", [
    { stdout: createReviewThreadsPayload([{ id: "THREAD_OTHER", comments: { nodes: [{ id: "PRRC_node_999", databaseId: 999 }] } }]) },
  ], "deferred");

  assert.equal(result.code, 1);
  assert.equal(result.stdout, "");
  assert.deepEqual(JSON.parse(result.stderr), {
    ok: false,
    error: "Review thread THREAD_123 was not found on pull request owner/repo#17",
  });
  assert.equal(ghLog.length, 1);
});

test("reply-resolve-review-thread fails closed before mutating when the target comment is missing", async () => {
  const { result, ghLog } = await runReply("Fixed in 93cd7f8.\n", [
    { stdout: createReviewThreadsPayload([{ id: "THREAD_123", comments: { nodes: [{ id: "PRRC_node_999", databaseId: 999 }] } }]) },
  ], "deferred");

  assert.equal(result.code, 1);
  assert.equal(result.stdout, "");
  assert.deepEqual(JSON.parse(result.stderr), {
    ok: false,
    error: "Review comment 123 was not found on pull request owner/repo#17",
  });
  assert.equal(ghLog.length, 1);
});

test("reply-resolve-review-thread fails closed before mutating when the validation snapshot is malformed", async () => {
  const { result, ghLog } = await runReply("Fixed in 93cd7f8.\n", [{ stdout: '{"data":{"repository":{"pullRequest":{}}}}\n' }], "deferred");

  assert.equal(result.code, 1);
  assert.equal(result.stdout, "");
  assert.deepEqual(JSON.parse(result.stderr), {
    ok: false,
    error: "Could not find review threads in payload",
    recovery: "Run the command again.",
  });
  assert.equal(ghLog.length, 1);
});

test("#1731: reply-resolve-review-thread refuses a reply body containing a raw issue/PR id (guard fires before POST)", async () => {
  // Capture the review-threads validation call succeeds, then the guard must
  // refuse the raw `#1731` in the reply body BEFORE any POST is issued.
  const { result, ghLog } = await runReply("Resolving this thread; the change tracks #1731 for backreference.\n", [threadEntry], "deferred");

  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /comment-id-guard refused to emit review-thread reply body/);
  assert.equal(ghLog.length, 1, "only the validation read ran; no reply POST may be issued");
});

test("#1731: reply-resolve-review-thread allows a DELIBERATE cross-ref via --allowed-refs", async () => {
  const { result } = await runReply(
    "Resolving; deliberate back-reference to #1731.\n",
    [threadEntry, replyEntry('"body":"Resolving; deliberate back-reference to #1731.\\n"'), resolveEntry],
    "deferred",
    defaultFixtureDir,
    ["--allowed-refs", "1731"],
  );

  assert.equal(result.code, 0);
  assert.deepEqual(JSON.parse(result.stdout), {
    ok: true, repo: "owner/repo", pr: 17, commentId: 123, threadId: "THREAD_123",
    replyId: 456, replyUrl: "https://github.com/owner/repo/pull/17#discussion_r456", resolved: true,
  });
});

test("#1817: reply-resolve-review-thread rejects a syntactically invalid --jq BEFORE replying/resolving (no mutation)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-reply-resolve-jq-invalid-"));
  const bodyFile = path.join(tempDir, "reply.md");
  await writeFile(bodyFile, "Fixed in 93cd7f8. Added coverage.\n", "utf8");
  try {
    // Zero stubbed gh responses AND no overflow repeat: if the code regresses
    // to validating --jq only after mutating (the original #1817 footgun),
    // the first gh call (the review-threads read) exits 97 from the stub and
    // the script's own error handling reports exit 1 — distinct from the
    // expected exit 2 below, so a regression here fails loudly.
    const gh = await writeGhStubHelper(tempDir, [], { logCalls: true, repeatLastOnOverflow: false });
    const result = await runNode(
      ["--repo", "owner/repo", "--pr", "17", "--comment-id", "123", "--thread-id", "THREAD_123",
       "--body-file", bodyFile, "--disposition", "deferred", "--jq", "not!valid"],
      { env: gh.env },
    );
    assert.equal(result.code, 2);
    assert.match(result.stderr, /--jq/);
    assert.match(result.stderr, /BASE-JQ-OUTPUT-GUARANTEE/);
    const ghLog = (await readFile(gh.ghLogPath, "utf8")).trim();
    assert.equal(ghLog, "", "no gh call (review-threads read, reply POST, or resolve) should happen when --jq is syntactically invalid");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("#1731: reply-resolve-review-thread rejects a non-numeric --allowed-refs entry", async () => {
  const { result } = await runReply("Resolving this thread.\n", [], "deferred", defaultFixtureDir, ["--allowed-refs", "1731,abc"]);

  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /positive integers/);
});

test("reply-resolve-review-thread refuses a fixed reply with only a short SHA, prints the full head SHA and mutates nothing", async () => {
  const { result, ghLog } = await runReply("Fixed in b08a862 with the missing guard.\n", [headViewEntry]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /fixed_reply_missing_full_sha/);
  assert.ok(result.stderr.includes(headSha));
  assert.equal(ghLog.length, 1, "only the head lookup ran; no post or resolve");
});

test("reply-resolve-review-thread posts and resolves a fixed reply whose full SHA is contained in the PR head", async () => {
  const { result, ghLog } = await runReply(`Fixed in ${headSha} with the missing guard.\n`, [headViewEntry, threadEntry, replyEntry(), resolveEntry]);
  assert.equal(result.code, 0);
  assert.equal(JSON.parse(result.stdout).resolved, true);
  assert.equal(ghLog.length, 4);
});

test("reply-resolve-review-thread refuses a fixed reply citing an existing commit that is not an ancestor of the PR head", async () => {
  // Temp fixture: independent of the ambient checkout and its clone depth.
  const repoDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-reply-resolve-git-"));
  try {
    initGitFixture(repoDir, { commit: "older" });
    const git = (...args) => execFileSync("git", args, { cwd: repoDir, encoding: "utf8", env: { ...gitEnvNoDirOverrides(), GIT_INDEX_FILE: undefined } }).trim();
    const olderHead = git("rev-parse", "HEAD");
    git("commit", "-q", "--allow-empty", "-m", "newer");
    const newer = git("rev-parse", "HEAD");
    const olderHeadEntry = { ...headViewEntry, stdout: `${JSON.stringify({ headRefOid: olderHead })}\n` };
    const { result, ghLog } = await runReply(`Fixed in ${newer} with the missing guard.\n`, [olderHeadEntry], undefined, repoDir);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /fixed_reply_sha_not_in_head/);
    assert.equal(ghLog.length, 1);
  } finally {
    await rm(repoDir, { recursive: true, force: true });
  }
});

test("reply-resolve-review-thread refuses an unverifiable SHA (unknown object) with a distinct reason and a fetch hint", async () => {
  const { result, ghLog } = await runReply(`Fixed in ${"deadbeef".repeat(5)} with the missing guard.\n`, [headViewEntry]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /fixed_reply_sha_unverifiable/);
  assert.match(result.stderr, /git fetch/);
  assert.equal(ghLog.length, 1);
});

test("reply-resolve-review-thread refuses a fixed reply and mutates nothing when the PR head cannot be read", async () => {
  const { result, ghLog } = await runReply(`Fixed in ${headSha} with the missing guard.\n`, [{ ...headViewEntry, stdout: "{}\n" }]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Cannot read the head commit/);
  assert.equal(ghLog.length, 1);
});

test("reply-resolve-review-thread refuses a call without --disposition, names the flag and runs no gh call", async () => {
  const { result, ghLog } = await runReply(`Fixed in ${headSha} with the missing guard.\n`, [headViewEntry], null);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /--disposition/);
  assert.equal(ghLog.length, 0);
});

test("reply-resolve-review-thread refuses an unknown --disposition value", async () => {
  const { result, ghLog } = await runReply(`Fixed in ${headSha} with the missing guard.\n`, [headViewEntry], "tackled");
  assert.equal(result.code, 1);
  assert.match(result.stderr, /--disposition/);
  assert.equal(ghLog.length, 0);
});

test("reply-resolve-review-thread refuses a fixed reply that cites no SHA at all and prints the full head SHA", async () => {
  const { result, ghLog } = await runReply("Added the missing guard and the coverage for it.\n", [headViewEntry]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /fixed_reply_missing_full_sha/);
  assert.ok(result.stderr.includes(headSha));
  assert.equal(ghLog.length, 1, "only the head lookup ran; no post or resolve");
});
