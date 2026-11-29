import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { afterAll, test } from "bun:test";
import { initGitFixture, runNode as runNodeHelper, writeGhStub as writeGhStubHelper, writeJson as writeJsonHelper } from "../_helpers.mjs";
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

test("reply-resolve-review-thread posts a reply then resolves the thread", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-reply-resolve-thread-"));
  const bodyFile = path.join(tempDir, "reply.md");
  await writeFile(bodyFile, "Fixed in 93cd7f8. Added the missing symlinked-ancestor guard and coverage.\n", "utf8");

  try {
    const gh = await writeGhStub(tempDir, [
      {
        assertArgs: ["api", "graphql", "--field", "owner=owner", "--field", "name=repo", "--field", "pr=17"],
        stdout: createReviewThreadsPayload([
          {
            id: "THREAD_123",
            comments: {
              nodes: [
                { id: "PRRC_node_123", databaseId: 123 },
              ],
            },
          },
        ]),
      },
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/comments/123/replies", "--input", "-"],
        assertStdinIncludes: ['"body":"Fixed in 93cd7f8. Added the missing symlinked-ancestor guard and coverage.\\n"'],
        stdout: '{"id":456,"html_url":"https://github.com/owner/repo/pull/17#discussion_r456"}\n',
      },
      {
        assertArgs: ["api", "graphql", "--field", "threadId=THREAD_123"],
        stdout: '{"data":{"resolveReviewThread":{"thread":{"id":"THREAD_123","isResolved":true}}}}\n',
      },
    ]);

    const result = await runNode(
      ["--repo", "owner/repo", "--pr", "17", "--comment-id", "123", "--thread-id", "THREAD_123", "--body-file", bodyFile, "--disposition", "deferred"],
      { env: gh.env },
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

    const ghLog = (await readFile(gh.ghLogPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(ghLog.length, 3);
    assert.equal(ghLog[1].includes("--input"), true);
    assert.equal(ghLog[1].some((entry) => entry.startsWith("body=")), false);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("reply-resolve-review-thread --disposition rejected skips the fixed-SHA check and still posts and resolves", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-reply-resolve-rejected-"));
  const bodyFile = path.join(tempDir, "reply.md");
  await writeFile(bodyFile, "Rejected: the suggested change would broaden the scope of this PR.\n", "utf8");

  try {
    const gh = await writeGhStub(tempDir, [
      {
        assertArgs: ["api", "graphql", "--field", "owner=owner", "--field", "name=repo", "--field", "pr=17"],
        stdout: createReviewThreadsPayload([
          { id: "THREAD_123", comments: { nodes: [{ id: "PRRC_node_123", databaseId: 123 }] } },
        ]),
      },
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/comments/123/replies", "--input", "-"],
        stdout: '{"id":456,"html_url":"https://github.com/owner/repo/pull/17#discussion_r456"}\n',
      },
      {
        assertArgs: ["api", "graphql", "--field", "threadId=THREAD_123"],
        stdout: '{"data":{"resolveReviewThread":{"thread":{"id":"THREAD_123","isResolved":true}}}}\n',
      },
    ]);

    const result = await runNode(
      ["--repo", "owner/repo", "--pr", "17", "--comment-id", "123", "--thread-id", "THREAD_123", "--body-file", bodyFile, "--disposition", "rejected"],
      { env: gh.env },
    );

    assert.equal(result.code, 0);
    assert.equal(JSON.parse(result.stdout).resolved, true);
    const ghLog = (await readFile(gh.ghLogPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(ghLog.length, 3);
    assert.equal(ghLog.some((entry) => entry.includes("pr") && entry.includes("view")), false);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("reply-resolve-review-thread neutralizes a bare /copilot token in the reply body before posting", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-reply-resolve-sanitize-"));
  const bodyFile = path.join(tempDir, "reply.md");
  await writeFile(bodyFile, "Fixed in 93cd7f8. Also note the /copilot prohibition rule applies here.\n", "utf8");

  try {
    const gh = await writeGhStub(tempDir, [
      {
        assertArgs: ["api", "graphql", "--field", "owner=owner", "--field", "name=repo", "--field", "pr=17"],
        stdout: createReviewThreadsPayload([
          {
            id: "THREAD_123",
            comments: {
              nodes: [
                { id: "PRRC_node_123", databaseId: 123 },
              ],
            },
          },
        ]),
      },
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/comments/123/replies", "--input", "-"],
        assertStdinIncludes: ['"body":"Fixed in 93cd7f8. Also note the `/copilot` prohibition rule applies here.\\n"'],
        stdout: '{"id":456,"html_url":"https://github.com/owner/repo/pull/17#discussion_r456"}\n',
      },
      {
        assertArgs: ["api", "graphql", "--field", "threadId=THREAD_123"],
        stdout: '{"data":{"resolveReviewThread":{"thread":{"id":"THREAD_123","isResolved":true}}}}\n',
      },
    ]);

    const result = await runNode(
      ["--repo", "owner/repo", "--pr", "17", "--comment-id", "123", "--thread-id", "THREAD_123", "--body-file", bodyFile, "--disposition", "deferred"],
      { env: gh.env },
    );

    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("reply-resolve-review-thread rejects thin replies without commit SHA or dismissal reason", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-reply-resolve-thin-"));
  const bodyFile = path.join(tempDir, "reply.md");
  await writeFile(bodyFile, "Acknowledged.\n", "utf8");

  try {
    const gh = await writeGhStub(tempDir, []);
    const result = await runNode(
      ["--repo", "owner/repo", "--pr", "17", "--comment-id", "123", "--thread-id", "THREAD_123", "--body-file", bodyFile, "--disposition", "deferred"],
      { env: gh.env },
    );

    assert.equal(await readFile(gh.ghLogPath, "utf8"), "", "the refusal runs before any gh call");
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    const parsed = JSON.parse(result.stderr);
    assert.equal(parsed.ok, false);
    assert.match(parsed.error, /Reply body \(13 characters after trimming\) must contain either a commit SHA reference or a dismissal reason/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("reply-resolve-review-thread rejects pure-numeric tokens that are not commit SHAs", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-reply-resolve-numeric-sha-"));
  const bodyFile = path.join(tempDir, "reply.md");
  // "1234567" matches the 7-40 hex-char regex but contains no hex letters; must not bypass the check
  await writeFile(bodyFile, "1234567\n", "utf8");

  try {
    const gh = await writeGhStub(tempDir, []);
    const result = await runNode(
      ["--repo", "owner/repo", "--pr", "17", "--comment-id", "123", "--thread-id", "THREAD_123", "--body-file", bodyFile, "--disposition", "deferred"],
      { env: gh.env },
    );

    assert.equal(await readFile(gh.ghLogPath, "utf8"), "", "the refusal runs before any gh call");
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    const parsed = JSON.parse(result.stderr);
    assert.equal(parsed.ok, false);
    assert.match(parsed.error, /Reply body \(7 characters after trimming\) must contain either a commit SHA reference/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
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

test("reply-resolve-review-thread preserves leading whitespace in the reply body payload", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-reply-resolve-whitespace-"));
  const bodyFile = path.join(tempDir, "reply.md");
  await writeFile(bodyFile, "  indented line with enough text to pass resolution contract\n", "utf8");

  try {
    const gh = await writeGhStub(tempDir, [
      {
        assertArgs: ["api", "graphql", "--field", "owner=owner", "--field", "name=repo", "--field", "pr=17"],
        stdout: createReviewThreadsPayload([
          {
            id: "THREAD_123",
            comments: {
              nodes: [
                { id: "PRRC_node_123", databaseId: 123 },
              ],
            },
          },
        ]),
      },
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/comments/123/replies", "--input", "-"],
        assertStdinIncludes: ['"body":"  indented line with enough text to pass resolution contract\\n"'],
        stdout: '{"id":456,"html_url":"https://github.com/owner/repo/pull/17#discussion_r456"}\n',
      },
      {
        assertArgs: ["api", "graphql", "--field", "threadId=THREAD_123"],
        stdout: '{"data":{"resolveReviewThread":{"thread":{"id":"THREAD_123","isResolved":true}}}}\n',
      },
    ]);

    const result = await runNode(
      ["--repo", "owner/repo", "--pr", "17", "--comment-id", "123", "--thread-id", "THREAD_123", "--body-file", bodyFile, "--disposition", "deferred"],
      { env: gh.env },
    );

    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("reply-resolve-review-thread reports reply and resolve failures deterministically", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-reply-resolve-failure-"));
  const bodyFile = path.join(tempDir, "reply.md");
  await writeFile(bodyFile, "Resolved in 93cd7f8.\n", "utf8");

  try {
    const gh = await writeGhStub(tempDir, [
      {
        stdout: createReviewThreadsPayload([
          {
            id: "THREAD_123",
            comments: {
              nodes: [
                { id: "PRRC_node_123", databaseId: 123 },
              ],
            },
          },
        ]),
      },
      {
        stderr: "gh: forbidden\n",
        exitCode: 1,
      },
    ]);

    const replyFailure = await runNode(
      ["--repo", "owner/repo", "--pr", "17", "--comment-id", "123", "--thread-id", "THREAD_123", "--body-file", bodyFile, "--disposition", "deferred"],
      { env: gh.env },
    );
    assert.equal(replyFailure.code, 1);
    assert.equal(replyFailure.stdout, "");
    assert.deepEqual(JSON.parse(replyFailure.stderr), {
      ok: false,
      error: "gh command failed: gh: forbidden",
    });

    const ghMissingReplyFields = await writeGhStub(tempDir, [
      {
        stdout: createReviewThreadsPayload([
          {
            id: "THREAD_123",
            comments: {
              nodes: [
                { id: "PRRC_node_123", databaseId: 123 },
              ],
            },
          },
        ]),
      },
      {
        stdout: '{"id":456}\n',
      },
    ]);

    const missingReplyFields = await runNode(
      ["--repo", "owner/repo", "--pr", "17", "--comment-id", "123", "--thread-id", "THREAD_123", "--body-file", bodyFile, "--disposition", "deferred"],
      { env: ghMissingReplyFields.env },
    );
    assert.equal(missingReplyFields.code, 1);
    assert.equal(missingReplyFields.stdout, "");
    assert.deepEqual(JSON.parse(missingReplyFields.stderr), {
      ok: false,
      error: "Reply payload from gh did not include both id and html_url",
    });

    const ghResolve = await writeGhStub(tempDir, [
      {
        stdout: createReviewThreadsPayload([
          {
            id: "THREAD_123",
            comments: {
              nodes: [
                { id: "PRRC_node_123", databaseId: 123 },
              ],
            },
          },
        ]),
      },
      {
        stdout: '{"id":456,"html_url":"https://github.com/owner/repo/pull/17#discussion_r456"}\n',
      },
      {
        stdout: '{"data":{"resolveReviewThread":{"thread":{"id":"THREAD_123","isResolved":false}}}}\n',
      },
    ]);

    const resolveFailure = await runNode(
      ["--repo", "owner/repo", "--pr", "17", "--comment-id", "123", "--thread-id", "THREAD_123", "--body-file", bodyFile, "--disposition", "deferred"],
      { env: ghResolve.env },
    );
    assert.equal(resolveFailure.code, 1);
    assert.equal(resolveFailure.stdout, "");
    assert.deepEqual(JSON.parse(resolveFailure.stderr), {
      ok: false,
      error: "Review thread did not resolve successfully: THREAD_123",
    });
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("reply-resolve-review-thread fails closed before mutating when comment and thread do not match", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-reply-resolve-mismatch-"));
  const bodyFile = path.join(tempDir, "reply.md");
  await writeFile(bodyFile, "Fixed in 93cd7f8.\n", "utf8");

  try {
    const gh = await writeGhStub(tempDir, [
      {
        assertArgs: ["api", "graphql", "--field", "owner=owner", "--field", "name=repo", "--field", "pr=17"],
        stdout: createReviewThreadsPayload([
          {
            id: "THREAD_123",
            comments: {
              nodes: [
                { id: "PRRC_node_999", databaseId: 999 },
              ],
            },
          },
          {
            id: "THREAD_OLD",
            comments: {
              nodes: [
                { id: "PRRC_node_123", databaseId: 123 },
              ],
            },
          },
        ]),
      },
    ]);

    const result = await runNode(
      ["--repo", "owner/repo", "--pr", "17", "--comment-id", "123", "--thread-id", "THREAD_123", "--body-file", bodyFile, "--disposition", "deferred"],
      { env: gh.env },
    );

    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.deepEqual(JSON.parse(result.stderr), {
      ok: false,
      error: "Review comment 123 does not belong to review thread THREAD_123 on pull request owner/repo#17",
    });

    const ghLog = (await readFile(gh.ghLogPath, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    assert.equal(ghLog.length, 1);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("reply-resolve-review-thread fails closed before mutating when the target thread is missing", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-reply-resolve-missing-thread-"));
  const bodyFile = path.join(tempDir, "reply.md");
  await writeFile(bodyFile, "Fixed in 93cd7f8.\n", "utf8");

  try {
    const gh = await writeGhStub(tempDir, [
      {
        stdout: createReviewThreadsPayload([
          {
            id: "THREAD_OTHER",
            comments: {
              nodes: [
                { id: "PRRC_node_999", databaseId: 999 },
              ],
            },
          },
        ]),
      },
    ]);

    const result = await runNode(
      ["--repo", "owner/repo", "--pr", "17", "--comment-id", "123", "--thread-id", "THREAD_123", "--body-file", bodyFile, "--disposition", "deferred"],
      { env: gh.env },
    );

    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.deepEqual(JSON.parse(result.stderr), {
      ok: false,
      error: "Review thread THREAD_123 was not found on pull request owner/repo#17",
    });

    const ghLog = (await readFile(gh.ghLogPath, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    assert.equal(ghLog.length, 1);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("reply-resolve-review-thread fails closed before mutating when the target comment is missing", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-reply-resolve-missing-comment-"));
  const bodyFile = path.join(tempDir, "reply.md");
  await writeFile(bodyFile, "Fixed in 93cd7f8.\n", "utf8");

  try {
    const gh = await writeGhStub(tempDir, [
      {
        stdout: createReviewThreadsPayload([
          {
            id: "THREAD_123",
            comments: {
              nodes: [
                { id: "PRRC_node_999", databaseId: 999 },
              ],
            },
          },
        ]),
      },
    ]);

    const result = await runNode(
      ["--repo", "owner/repo", "--pr", "17", "--comment-id", "123", "--thread-id", "THREAD_123", "--body-file", bodyFile, "--disposition", "deferred"],
      { env: gh.env },
    );

    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.deepEqual(JSON.parse(result.stderr), {
      ok: false,
      error: "Review comment 123 was not found on pull request owner/repo#17",
    });

    const ghLog = (await readFile(gh.ghLogPath, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    assert.equal(ghLog.length, 1);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("reply-resolve-review-thread fails closed before mutating when the validation snapshot is malformed", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-reply-resolve-malformed-snapshot-"));
  const bodyFile = path.join(tempDir, "reply.md");
  await writeFile(bodyFile, "Fixed in 93cd7f8.\n", "utf8");

  try {
    const gh = await writeGhStub(tempDir, [
      {
        stdout: '{"data":{"repository":{"pullRequest":{}}}}\n',
      },
    ]);

    const result = await runNode(
      ["--repo", "owner/repo", "--pr", "17", "--comment-id", "123", "--thread-id", "THREAD_123", "--body-file", bodyFile, "--disposition", "deferred"],
      { env: gh.env },
    );

    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.deepEqual(JSON.parse(result.stderr), {
      ok: false,
      error: "Could not find review threads in payload",
    });

    const ghLog = (await readFile(gh.ghLogPath, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    assert.equal(ghLog.length, 1);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("#1731: reply-resolve-review-thread refuses a reply body containing a raw issue/PR id (guard fires before POST)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-reply-resolve-guard-"));
  const bodyFile = path.join(tempDir, "reply.md");
  await writeFile(bodyFile, "Resolving this thread; the change tracks #1731 for backreference.\n", "utf8");

  try {
    // Capture the review-threads validation call succeeds, then the guard must
    // refuse the raw `#1731` in the reply body BEFORE any POST is issued.
    const gh = await writeGhStub(tempDir, [
      {
        assertArgs: ["api", "graphql", "--field", "owner=owner", "--field", "name=repo", "--field", "pr=17"],
        stdout: createReviewThreadsPayload([
          { id: "THREAD_123", comments: { nodes: [{ id: "PRRC_node_123", databaseId: 123 }] } },
        ]),
      },
    ]);

    const result = await runNode(
      ["--repo", "owner/repo", "--pr", "17", "--comment-id", "123", "--thread-id", "THREAD_123", "--body-file", bodyFile, "--disposition", "deferred"],
      { env: gh.env },
    );

    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /comment-id-guard refused to emit review-thread reply body/);

    const ghLog = (await readFile(gh.ghLogPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(ghLog.length, 1, "only the validation read ran; no reply POST may be issued");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("#1731: reply-resolve-review-thread allows a DELIBERATE cross-ref via --allowed-refs", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-reply-resolve-allowed-refs-"));
  const bodyFile = path.join(tempDir, "reply.md");
  await writeFile(bodyFile, "Resolving; deliberate back-reference to #1731.\n", "utf8");

  try {
    const gh = await writeGhStub(tempDir, [
      {
        assertArgs: ["api", "graphql", "--field", "owner=owner", "--field", "name=repo", "--field", "pr=17"],
        stdout: createReviewThreadsPayload([
          { id: "THREAD_123", comments: { nodes: [{ id: "PRRC_node_123", databaseId: 123 }] } },
        ]),
      },
      {
        assertArgs: ["api", "-X", "POST", "repos/owner/repo/pulls/17/comments/123/replies", "--input", "-"],
        assertStdinIncludes: ['"body":"Resolving; deliberate back-reference to #1731.\\n"'],
        stdout: '{"id":456,"html_url":"https://github.com/owner/repo/pull/17#discussion_r456"}\n',
      },
      {
        assertArgs: ["api", "graphql", "--field", "threadId=THREAD_123"],
        stdout: '{"data":{"resolveReviewThread":{"thread":{"id":"THREAD_123","isResolved":true}}}}\n',
      },
    ]);

    const result = await runNode(
      ["--repo", "owner/repo", "--pr", "17", "--comment-id", "123", "--thread-id", "THREAD_123",
       "--body-file", bodyFile, "--disposition", "deferred", "--allowed-refs", "1731"],
      { env: gh.env },
    );

    assert.equal(result.code, 0);
    assert.deepEqual(JSON.parse(result.stdout), {
      ok: true, repo: "owner/repo", pr: 17, commentId: 123, threadId: "THREAD_123",
      replyId: 456, replyUrl: "https://github.com/owner/repo/pull/17#discussion_r456", resolved: true,
    });
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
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
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-reply-resolve-allowed-refs-bad-"));
  const bodyFile = path.join(tempDir, "reply.md");
  await writeFile(bodyFile, "Resolving this thread.\n", "utf8");
  try {
    const gh = await writeGhStub(tempDir, []);
    const result = await runNode(
      ["--repo", "owner/repo", "--pr", "17", "--comment-id", "123", "--thread-id", "THREAD_123",
       "--body-file", bodyFile, "--disposition", "deferred", "--allowed-refs", "1731,abc"],
      { env: gh.env },
    );
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /positive integers/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// Hermetic default cwd: the delta guard reads tmp/gate-delta under the cwd, never the operator's checkout.
const defaultFixtureDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-reply-resolve-default-"));
initGitFixture(defaultFixtureDir, { commit: "head" });
afterAll(() => rm(defaultFixtureDir, { recursive: true, force: true }));
const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: defaultFixtureDir, encoding: "utf8", env: { ...gitEnvNoDirOverrides(), GIT_INDEX_FILE: undefined } }).trim();
const headViewEntry = { assertArgs: ["pr", "view", "17", "--repo", "owner/repo", "--json", "headRefOid"], stdout: `${JSON.stringify({ headRefOid: headSha })}\n` };
const threadEntry = {
  assertArgs: ["api", "graphql", "--field", "owner=owner", "--field", "name=repo", "--field", "pr=17"],
  stdout: createReviewThreadsPayload([{ id: "THREAD_123", comments: { nodes: [{ id: "PRRC_node_123", databaseId: 123 }] } }]),
};
const threadArgs = (bodyFile, disposition = "fixed") => ["--repo", "owner/repo", "--pr", "17", "--comment-id", "123", "--thread-id", "THREAD_123", "--body-file", bodyFile, ...(disposition ? ["--disposition", disposition] : [])];

async function runFixedReply(body, entries, disposition, cwd = defaultFixtureDir) {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-reply-resolve-fixed-sha-"));
  try {
    const bodyFile = path.join(tempDir, "reply.md");
    await writeFile(bodyFile, body, "utf8");
    const gh = await writeGhStub(tempDir, entries);
    const env = { ...gh.env };
    delete env.GIT_DIR;
    delete env.GIT_WORK_TREE;
    const result = await runNode(threadArgs(bodyFile, disposition), { env, cwd });
    const ghLog = (await readFile(gh.ghLogPath, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    return { result, ghLog };
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

test("reply-resolve-review-thread refuses a fixed reply with only a short SHA, prints the full head SHA and mutates nothing", async () => {
  const { result, ghLog } = await runFixedReply("Fixed in b08a862 with the missing guard.\n", [headViewEntry]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /fixed_reply_missing_full_sha/);
  assert.ok(result.stderr.includes(headSha));
  assert.equal(ghLog.length, 1, "only the head lookup ran; no post or resolve");
});

test("reply-resolve-review-thread posts and resolves a fixed reply whose full SHA is contained in the PR head", async () => {
  const { result, ghLog } = await runFixedReply(`Fixed in ${headSha} with the missing guard.\n`, [
    headViewEntry,
    threadEntry,
    { stdout: '{"id":456,"html_url":"https://github.com/owner/repo/pull/17#discussion_r456"}\n' },
    { stdout: '{"data":{"resolveReviewThread":{"thread":{"id":"THREAD_123","isResolved":true}}}}\n' },
  ]);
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
    const { result, ghLog } = await runFixedReply(`Fixed in ${newer} with the missing guard.\n`, [olderHeadEntry], undefined, repoDir);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /fixed_reply_sha_not_in_head/);
    assert.equal(ghLog.length, 1);
  } finally {
    await rm(repoDir, { recursive: true, force: true });
  }
});

test("reply-resolve-review-thread refuses an unverifiable SHA (unknown object) with a distinct reason and a fetch hint", async () => {
  const { result, ghLog } = await runFixedReply(`Fixed in ${"deadbeef".repeat(5)} with the missing guard.\n`, [headViewEntry]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /fixed_reply_sha_unverifiable/);
  assert.match(result.stderr, /git fetch/);
  assert.equal(ghLog.length, 1);
});

test("reply-resolve-review-thread refuses a fixed reply and mutates nothing when the PR head cannot be read", async () => {
  const { result, ghLog } = await runFixedReply(`Fixed in ${headSha} with the missing guard.\n`, [{ ...headViewEntry, stdout: "{}\n" }]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Cannot read the head commit/);
  assert.equal(ghLog.length, 1);
});

test("reply-resolve-review-thread refuses a call without --disposition, names the flag and runs no gh call", async () => {
  const { result, ghLog } = await runFixedReply(`Fixed in ${headSha} with the missing guard.\n`, [headViewEntry], null);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /--disposition/);
  assert.equal(ghLog.length, 0);
});

test("reply-resolve-review-thread refuses an unknown --disposition value", async () => {
  const { result, ghLog } = await runFixedReply(`Fixed in ${headSha} with the missing guard.\n`, [headViewEntry], "tackled");
  assert.equal(result.code, 1);
  assert.match(result.stderr, /--disposition/);
  assert.equal(ghLog.length, 0);
});

test("reply-resolve-review-thread refuses a fixed reply that cites no SHA at all and prints the full head SHA", async () => {
  const { result, ghLog } = await runFixedReply("Added the missing guard and the coverage for it.\n", [headViewEntry]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /fixed_reply_missing_full_sha/);
  assert.ok(result.stderr.includes(headSha));
  assert.equal(ghLog.length, 1, "only the head lookup ran; no post or resolve");
});

// A fixture checkout whose HEAD is the fixing commit, with a delta record under its tmp/gate-delta.
async function runDeltaGuardedReply({ items, candidateOffset = false, rootBody = "please fix" }) {
  const repoDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-reply-resolve-delta-"));
  try {
    initGitFixture(repoDir, { commit: "base" });
    const git = (...args) => execFileSync("git", args, { cwd: repoDir, encoding: "utf8", env: { ...gitEnvNoDirOverrides(), GIT_INDEX_FILE: undefined } }).trim();
    const baseline = git("rev-parse", "HEAD");
    git("commit", "-q", "--allow-empty", "-m", "fix");
    const fix = git("rev-parse", "HEAD");
    git("commit", "-q", "--allow-empty", "-m", "later");
    const head = git("rev-parse", "HEAD");
    await mkdir(path.join(repoDir, "tmp", "gate-delta"), { recursive: true });
    await writeFile(path.join(repoDir, "tmp", "gate-delta", `${baseline}.json`), JSON.stringify({
      reviewBaselineHead: baseline, candidateHead: candidateOffset ? baseline : head, actSetId: "0".repeat(16), invocation: 1,
      outcome: "needs_fix", nextStep: "fix_and_rereview", items,
    }));
    const fingerprintThread = createReviewThreadsPayload([{ id: "THREAD_123", comments: { nodes: [{ id: "PRRC_node_123", databaseId: 123, authorAssociation: "OWNER", author: { login: "owner", __typename: "User" }, body: rootBody }] } }]);
    return await runFixedReply(`Fixed in ${fix} with the missing guard.\n`, [
      { ...headViewEntry, stdout: `${JSON.stringify({ headRefOid: head })}\n` },
      { ...threadEntry, stdout: fingerprintThread },
      { stdout: '{"id":456,"html_url":"https://github.com/owner/repo/pull/17#discussion_r456"}\n' },
      { stdout: '{"data":{"resolveReviewThread":{"thread":{"id":"THREAD_123","isResolved":true}}}}\n' },
    ], undefined, repoDir);
  } finally {
    await rm(repoDir, { recursive: true, force: true });
  }
}
const FINGERPRINT = "0123456789abcdef";
const markerBody = `<!-- dev-loops:finding ${FINGERPRINT} severity=high angle=correctness round=1 -->\nbody`;

test("reply-resolve-review-thread refuses a fixed reply for a thread the delta record marks not_resolved by threadId and posts nothing", async () => {
  const { result, ghLog } = await runDeltaGuardedReply({ items: [{ ref: "THREAD_123", status: "not_resolved" }] });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /fixed_reply_delta_not_resolved/);
  assert.equal(ghLog.length, 2, "only the head lookup and the thread read ran; no post or resolve");
});

test("reply-resolve-review-thread refuses a cannot_verify item matched by the finding-marker fingerprint, ignoring a duplicate suffix", async () => {
  const { result, ghLog } = await runDeltaGuardedReply({ items: [{ ref: `${FINGERPRINT}#2`, status: "cannot_verify" }], rootBody: markerBody });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /fixed_reply_delta_cannot_verify/);
  assert.equal(ghLog.length, 2, "no post or resolve");
});

test("reply-resolve-review-thread posts a fixed reply for a resolved item and when no record covers the fixing commit", async () => {
  const resolved = await runDeltaGuardedReply({ items: [{ ref: "THREAD_123", status: "resolved" }] });
  assert.equal(resolved.result.code, 0, resolved.result.stderr);
  // The record's candidate is the baseline, so the later fixing commit lies outside baseline..candidate.
  const uncovered = await runDeltaGuardedReply({ items: [{ ref: "THREAD_123", status: "not_resolved" }], candidateOffset: true });
  assert.equal(uncovered.result.code, 0, uncovered.result.stderr);
});

test("reply-resolve-review-thread refuses a fixed reply when the blocking item is the second marker of a merged comment", async () => {
  const merged = `${markerBody}\n<!-- dev-loops:finding fedcba9876543210 severity=medium angle=holistic round=1 -->\nsecond`;
  const { result, ghLog } = await runDeltaGuardedReply({
    items: [{ ref: FINGERPRINT, status: "resolved" }, { ref: "fedcba9876543210", status: "not_resolved" }], rootBody: merged,
  });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /fixed_reply_delta_not_resolved/);
  assert.equal(ghLog.length, 2, "no post or resolve");
});
