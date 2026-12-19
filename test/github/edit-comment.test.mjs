import assert from "node:assert/strict";
import { test } from "bun:test";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  parseEditCommentCliArgs,
  editComment,
  runCli,
} from "../../scripts/github/edit-comment.mjs";
import { captureStream, makeGhStub } from "../_helpers.mjs";

const COMMENT_URL = "https://github.com/o/n/issues/7#issuecomment-123";

// The read of the current comment is answered here and kept out of `calls`; `responses` answer the PATCH.
const stubGh = (responses, currentBody = "plain comment") => {
  const patch = makeGhStub(responses);
  const run = async (cmd, args, env) => (args.includes("PATCH")
    ? patch.run(cmd, args, env)
    : { code: 0, stdout: JSON.stringify({ body: currentBody }), stderr: "" });
  return { run, calls: patch.calls };
};

test("editComment: a comment that opens with the loop marker keeps it when the new body has no dev-loops marker", async () => {
  const { run, calls } = stubGh([{ stdout: JSON.stringify({ html_url: COMMENT_URL }) }], "\n<!-- dev-loops:comment -->\nold text");
  await editComment({ repo: "o/n", commentId: 5, body: "new text" }, { run });
  assert.deepEqual(calls[0], ["api", "-X", "PATCH", "repos/o/n/issues/comments/5", "-f", "body=<!-- dev-loops:comment -->\nnew text"]);
});

test("editComment: an unmarked comment is written as given", async () => {
  const { run, calls } = stubGh([{ stdout: JSON.stringify({ html_url: COMMENT_URL }) }], "old text <!-- dev-loops:comment -->");
  await editComment({ repo: "o/n", commentId: 5, body: "new text" }, { run });
  assert.deepEqual(calls[0], ["api", "-X", "PATCH", "repos/o/n/issues/comments/5", "-f", "body=new text"]);
});

test("editComment: a new body that already opens with a dev-loops marker is written as given", async () => {
  const { run, calls } = stubGh([{ stdout: JSON.stringify({ html_url: COMMENT_URL }) }], "<!-- dev-loops:comment -->\nold text");
  await editComment({ repo: "o/n", commentId: 5, body: "<!-- dev-loops:other -->\nnew text" }, { run });
  assert.deepEqual(calls[0], ["api", "-X", "PATCH", "repos/o/n/issues/comments/5", "-f", "body=<!-- dev-loops:other -->\nnew text"]);
});

test("editComment: a new body that opens with the grill results heading is written as given", async () => {
  const { run, calls } = stubGh([{ stdout: JSON.stringify({ html_url: COMMENT_URL }) }], "<!-- dev-loops:comment -->\nnote");
  const body = "## 🔬 Grill / refinement results\nbody";
  await editComment({ repo: "o/n", commentId: 5, body }, { run });
  assert.deepEqual(calls[0], ["api", "-X", "PATCH", "repos/o/n/issues/comments/5", "-f", `body=${body}`]);
});

test("editComment: throws when the read of the current comment fails", async () => {
  const run = async () => ({ code: 1, stdout: "", stderr: "gone" });
  await assert.rejects(() => editComment({ repo: "o/n", commentId: 5, body: "x" }, { run }), /gh api GET issues\/comments failed: gone/);
});

test("editComment: throws when the current comment read holds no string body", async () => {
  const run = async () => ({ code: 0, stdout: "{}", stderr: "" });
  await assert.rejects(() => editComment({ repo: "o/n", commentId: 5, body: "x" }, { run }), /did not return a comment body/);
});

test("parseEditCommentCliArgs: parses repo/comment-id/body", () => {
  const out = parseEditCommentCliArgs(["--repo", "o/n", "--comment-id", "123", "--body", "hi"]);
  assert.equal(out.repo, "o/n");
  assert.equal(out.commentId, 123);
  assert.equal(out.body, "hi");
});

test("parseEditCommentCliArgs: parses --allowed-refs csv", () => {
  const out = parseEditCommentCliArgs(["--repo", "o/n", "--comment-id", "123", "--body", "hi", "--allowed-refs", "1670,9000"]);
  assert.deepEqual(out.allowedRefs, ["1670", "9000"]);
});

test("parseEditCommentCliArgs: rejects a non-numeric --allowed-refs entry", () => {
  assert.throws(
    () => parseEditCommentCliArgs(["--repo", "o/n", "--comment-id", "123", "--body", "hi", "--allowed-refs", "abc"]),
    /positive integers/,
  );
});

test("editComment: an --allowed-refs deliberate cross-ref posts", async () => {
  const { run, calls } = stubGh([{ stdout: JSON.stringify({ html_url: COMMENT_URL }) }]);
  const result = await editComment({ repo: "o/n", commentId: 123, body: "deliberate cross-ref to issue #1670", allowedRefs: ["1670"] }, { run });
  assert.equal(result.ok, true);
  assert.deepEqual(calls[0], ["api", "-X", "PATCH", "repos/o/n/issues/comments/123", "-f", "body=deliberate cross-ref to issue #1670"]);
});

test("editComment: a raw unallowlisted id still refuses even when another is allowed (guard, #1731)", async () => {
  const { run } = stubGh([]);
  await assert.rejects(
    () => editComment({ repo: "o/n", commentId: 7, body: "see #1670 but also #999", allowedRefs: ["1670"] }, { run }),
    /#999/,
  );
});

test("parseEditCommentCliArgs: requires repo + comment-id", () => {
  assert.throws(() => parseEditCommentCliArgs(["--repo", "o/n"]), /requires both/);
});

test("parseEditCommentCliArgs: rejects a missing/invalid --comment-id", () => {
  assert.throws(() => parseEditCommentCliArgs(["--repo", "o/n", "--body", "x"]), /requires both/);
  assert.throws(() => parseEditCommentCliArgs(["--repo", "o/n", "--comment-id", "abc", "--body", "x"]), /--comment-id/);
  assert.throws(() => parseEditCommentCliArgs(["--repo", "o/n", "--comment-id", "0", "--body", "x"]), /--comment-id/);
});

test("parseEditCommentCliArgs: requires a body source", () => {
  assert.throws(() => parseEditCommentCliArgs(["--repo", "o/n", "--comment-id", "7"]), /--body <text> or --body-file/);
});

test("parseEditCommentCliArgs: --body and --body-file are mutually exclusive", () => {
  assert.throws(
    () => parseEditCommentCliArgs(["--repo", "o/n", "--comment-id", "7", "--body", "x", "--body-file", "f"]),
    /mutually exclusive/,
  );
});

test("editComment: PATCHes via gh api and returns the comment URL", async () => {
  const { run, calls } = stubGh([{ stdout: JSON.stringify({ html_url: COMMENT_URL }) }]);
  const result = await editComment({ repo: "o/n", commentId: 123, body: "hello" }, { run });
  assert.deepEqual(result, { ok: true, repo: "o/n", commentId: 123, commentUrl: COMMENT_URL });
  assert.deepEqual(calls[0], [
    "api", "-X", "PATCH", "repos/o/n/issues/comments/123", "-f", "body=hello",
  ]);
});

test("editComment: a body starting with @ is passed raw via -f (NOT the @-file magic of -F)", async () => {
  // `-f/--raw-field` is a static string; only `-F/--field` interprets a leading
  // `@` as read-from-file. A comment body like "@user please review" must stay
  // literal — this pins the raw-field choice against a regression to -F.
  const { run, calls } = stubGh([{ stdout: JSON.stringify({ html_url: COMMENT_URL }) }]);
  await editComment({ repo: "o/n", commentId: 9, body: "@user please review" }, { run });
  assert.deepEqual(calls[0], [
    "api", "-X", "PATCH", "repos/o/n/issues/comments/9", "-f", "body=@user please review",
  ]);
});

test("editComment: reads the body from --body-file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "edit-comment-"));
  try {
    const file = join(dir, "body.md");
    await writeFile(file, "from a file\n");
    const { run, calls } = stubGh([{ stdout: JSON.stringify({ html_url: COMMENT_URL }) }]);
    const result = await editComment({ repo: "o/n", commentId: 7, bodyFile: file }, { run });
    assert.equal(result.ok, true);
    assert.deepEqual(calls[0], ["api", "-X", "PATCH", "repos/o/n/issues/comments/7", "-f", "body=from a file\n"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("editComment: rejects an empty --body-file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "edit-comment-"));
  try {
    const file = join(dir, "empty.md");
    await writeFile(file, "   \n");
    const { run } = stubGh([{ stdout: JSON.stringify({ html_url: COMMENT_URL }) }]);
    await assert.rejects(() => editComment({ repo: "o/n", commentId: 7, bodyFile: file }, { run }), /is empty/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("editComment: rejects an empty --body", async () => {
  const { run } = stubGh([]);
  await assert.rejects(() => editComment({ repo: "o/n", commentId: 7, body: "   " }, { run }), /--body must not be empty/);
});

test("editComment: refuses a body containing a raw issue/PR id (guard, #1731)", async () => {
  const { run } = stubGh([]);
  await assert.rejects(
    () => editComment({ repo: "o/n", commentId: 7, body: "see issue #1670" }, { run }),
    /#1670/,
  );
  // a clean body still PATCHes
  const { run: run2, calls: calls2 } = stubGh([{ stdout: JSON.stringify({ html_url: COMMENT_URL }) }]);
  await editComment({ repo: "o/n", commentId: 7, body: "clean edit" }, { run: run2 });
  assert.deepEqual(calls2[0], ["api", "-X", "PATCH", "repos/o/n/issues/comments/7", "-f", "body=clean edit"]);
});

test("editComment: throws when gh fails", async () => {
  const { run } = stubGh([{ code: 1, stderr: "not found" }]);
  await assert.rejects(() => editComment({ repo: "o/n", commentId: 7, body: "x" }, { run }), /gh api PATCH issues\/comments failed: not found/);
});

test("editComment: throws when gh returns no html_url", async () => {
  const { run } = stubGh([{ stdout: JSON.stringify({ id: 7 }) }]);
  await assert.rejects(() => editComment({ repo: "o/n", commentId: 7, body: "x" }, { run }), /did not return a comment html_url/);
});

test("runCli: --jq extracts the comment URL", async () => {
  const { run } = stubGh([{ stdout: JSON.stringify({ html_url: COMMENT_URL }) }]);
  const stdout = captureStream();
  const code = await runCli(["--repo", "o/n", "--comment-id", "7", "--body", "x", "--jq", ".commentUrl"], { run, stdout });
  assert.equal(code, 0);
  assert.equal(stdout.get().trim(), COMMENT_URL);
});

// Generic invalid-filter refusal and --silent success mapping are owned by
// emitResult (test/loop/jq-output.test.mjs); this wrapper keeps its positive
// --jq wiring case plus the distinct gh-failure and missing-id exit paths.

test("runCli: gh failure returns exit 1", async () => {
  const { run } = stubGh([{ code: 1, stderr: "boom" }]);
  const stderr = captureStream();
  const code = await runCli(["--repo", "o/n", "--comment-id", "7", "--body", "x"], { run, stderr, stdout: captureStream() });
  assert.equal(code, 1);
  assert.match(stderr.get(), /boom/);
});

test("runCli: missing --comment-id fails closed with an actionable error", async () => {
  const stderr = captureStream();
  const code = await runCli(["--repo", "o/n", "--body", "x"], { stderr, stdout: captureStream() });
  assert.equal(code, 1);
  assert.match(stderr.get(), /requires both/);
});

const OWNED_BODIES = [
  `approve merge ${"a".repeat(40)}`, "Approve Merge", "> approve merge x", "- approve merge", "approve merge",
  "adr-tripwire:allow standing-authorization head=x", "adr-tripwire:allow hand written reason",
];
const ALLOWED_BODIES = ["disapprove merge", "not approve merge", "the operator must type approve merge <sha>", "see `adr-tripwire:allow` in docs"];

test("runCli: refuses operator-owned lines via --body and --body-file with no PATCH", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ec-owned-"));
  try {
    for (const body of OWNED_BODIES) {
      const file = join(dir, "b.md");
      await writeFile(file, body);
      for (const input of [["--body", body], ["--body-file", file]]) {
        const { run, calls } = stubGh([]);
        const stderr = captureStream();
        const code = await runCli(["--repo", "o/n", "--comment-id", "7", ...input], { run, stderr, stdout: captureStream() });
        assert.equal(code, 1, body);
        assert.equal(calls.length, 0);
        assert.match(JSON.parse(stderr.get()).error, /^OPERATOR-OWNED-LINE: .*(approve merge|adr-tripwire:allow)/s);
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runCli: mid-line mentions patch", async () => {
  for (const body of ALLOWED_BODIES) {
    const { run, calls } = stubGh([{ stdout: JSON.stringify({ html_url: COMMENT_URL }) }]);
    const code = await runCli(["--repo", "o/n", "--comment-id", "7", "--body", body], { run, stdout: captureStream(), stderr: captureStream() });
    assert.equal(code, 0, body);
    assert.equal(calls.length, 1);
  }
});

test("editComment: refuses a literal `null` body (also padded) unless --allow-empty-body", async () => {
  for (const body of ["null", "  null\n"]) {
    const { run } = stubGh([]);
    await assert.rejects(() => editComment({ repo: "o/n", commentId: 7, body }, { run }), /--body is only `null`/);
  }
  const { run, calls } = stubGh([{ stdout: JSON.stringify({ html_url: COMMENT_URL }) }]);
  await editComment({ repo: "o/n", commentId: 7, body: "null", allowEmptyBody: true }, { run });
  assert.equal(calls.length, 1);
});

test("parseEditCommentCliArgs: --allow-empty-body sets allowEmptyBody", () => {
  const out = parseEditCommentCliArgs(["--repo", "o/n", "--comment-id", "7", "--body", "null", "--allow-empty-body"]);
  assert.equal(out.allowEmptyBody, true);
});

test("editComment: refuses a --body-file containing only `null`", async () => {
  const dir = await mkdtemp(join(tmpdir(), "edit-comment-"));
  try {
    const file = join(dir, "null.md");
    await writeFile(file, "null\n");
    const { run } = stubGh([]);
    await assert.rejects(() => editComment({ repo: "o/n", commentId: 7, bodyFile: file }, { run }), /--body-file .* is only `null`/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
