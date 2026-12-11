import assert from "node:assert/strict";
import { test } from "bun:test";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  parseCommentIssueCliArgs,
  commentIssue,
  runCli,
} from "../../scripts/github/comment-issue.mjs";
import { detectGrillProvenance, detectSpecChangedSinceGrill } from "@dev-loops/core/loop/refinement-grill-state";
import { captureStream, makeGhStub, writeGhStub } from "../_helpers.mjs";

const COMMENT_URL = "https://github.com/o/n/issues/7#issuecomment-123";

const stubGh = (responses) => makeGhStub(responses);

const MARKER = "<!-- dev-loops:comment -->";
const GRILL_HEADING = "## 🔬 Grill / refinement results";

test("parseCommentIssueCliArgs: parses repo/issue/body", () => {
  const out = parseCommentIssueCliArgs(["--repo", "o/n", "--issue", "7", "--body", "hi"]);
  assert.equal(out.repo, "o/n");
  assert.equal(out.issue, 7);
  assert.equal(out.body, "hi");
});

test("parseCommentIssueCliArgs: requires repo + issue", () => {
  assert.throws(() => parseCommentIssueCliArgs(["--repo", "o/n"]), /requires both/);
});

test("parseCommentIssueCliArgs: requires a body source", () => {
  assert.throws(() => parseCommentIssueCliArgs(["--repo", "o/n", "--issue", "7"]), /--body <text> or --body-file/);
});

test("parseCommentIssueCliArgs: parses --allowed-refs csv", () => {
  const out = parseCommentIssueCliArgs(["--repo", "o/n", "--issue", "7", "--body", "hi", "--allowed-refs", "1670, 9000"]);
  assert.deepEqual(out.allowedRefs, ["1670", "9000"]);
});

test("parseCommentIssueCliArgs: rejects a non-numeric --allowed-refs entry", () => {
  assert.throws(
    () => parseCommentIssueCliArgs(["--repo", "o/n", "--issue", "7", "--body", "hi", "--allowed-refs", "1670,abc"]),
    /positive integers/,
  );
  assert.throws(
    () => parseCommentIssueCliArgs(["--repo", "o/n", "--issue", "7", "--body", "hi", "--allowed-refs", "0"]),
    /positive integers/,
  );
});

test("commentIssue: an --allowed-refs deliberate cross-ref posts", async () => {
  const { run, calls } = stubGh([{ stdout: `${COMMENT_URL}\n` }]);
  const result = await commentIssue(
    { repo: "o/n", issue: 7, body: "deliberate cross-ref to issue #1670", allowedRefs: ["1670"] },
    { run },
  );
  assert.equal(result.ok, true);
  assert.deepEqual(calls[0], ["issue", "comment", "7", "--repo", "o/n", "--body", `${MARKER}\ndeliberate cross-ref to issue #1670`]);
});

test("commentIssue: a raw unallowlisted id still refuses (guard, #1731)", async () => {
  const { run } = stubGh([]);
  await assert.rejects(
    () => commentIssue({ repo: "o/n", issue: 7, body: "see #1670 but also #999", allowedRefs: ["1670"] }, { run }),
    /#999/,
  );
});

test("commentIssue: a `null` body is refused without naming the unsupported --allow-empty-body", async () => {
  const { run } = stubGh([]);
  await assert.rejects(
    () => commentIssue({ repo: "o/n", issue: 7, body: "null" }, { run }),
    (err) => /only `null`/.test(err.message) && !/allow-empty-body/.test(err.message),
  );
});

test("parseCommentIssueCliArgs: --body and --body-file are mutually exclusive", () => {
  assert.throws(
    () => parseCommentIssueCliArgs(["--repo", "o/n", "--issue", "7", "--body", "x", "--body-file", "f"]),
    /mutually exclusive/,
  );
});

test("commentIssue: posts via gh issue comment and returns the URL", async () => {
  const { run, calls } = stubGh([{ stdout: `${COMMENT_URL}\n` }]);
  const result = await commentIssue(
    { repo: "o/n", issue: 7, body: "hello" },
    { run },
  );
  assert.deepEqual(result, { ok: true, repo: "o/n", issue: 7, commentUrl: COMMENT_URL });
  assert.deepEqual(calls[0], ["issue", "comment", "7", "--repo", "o/n", "--body", `${MARKER}\nhello`]);
});

// Issue 3783 slice B1: a loop comment carries the marker that the grill detector exempts.
test("commentIssue: the marker is prepended unless the body already opens as a loop comment", async () => {
  const cases = [
    ["hello", `${MARKER}\nhello`],
    ["\n\nhello", `${MARKER}\n\n\nhello`],
    ["<!-- dev-loops:gate-verdict head=abc -->\nverdict", "<!-- dev-loops:gate-verdict head=abc -->\nverdict"],
    [`${MARKER}\nhello`, `${MARKER}\nhello`],
    ["\n  <!-- dev-loops:x -->\nhello", "\n  <!-- dev-loops:x -->\nhello"],
    [`${GRILL_HEADING}\n\nNo gaps.`, `${GRILL_HEADING}\n\nNo gaps.`],
    [`Re: ${GRILL_HEADING}`, `${MARKER}\nRe: ${GRILL_HEADING}`],
    [`### ${GRILL_HEADING.slice(3)}`, `${MARKER}\n### ${GRILL_HEADING.slice(3)}`],
    ["see <!-- dev-loops:x --> later", `${MARKER}\nsee <!-- dev-loops:x --> later`],
  ];
  for (const [body, posted] of cases) {
    const { run, calls } = stubGh([{ stdout: `${COMMENT_URL}\n` }]);
    await commentIssue({ repo: "o/n", issue: 7, body }, { run });
    assert.equal(calls[0][6], posted, JSON.stringify(body));
  }
});

// Round trip against the real detector, so a drift in the heading literal fails here.
test("commentIssue: a posted grill results comment is recognised and a posted plain comment is exempt", async () => {
  const post = async (body) => {
    const { run, calls } = stubGh([{ stdout: `${COMMENT_URL}\n` }]);
    await commentIssue({ repo: "o/n", issue: 7, body }, { run });
    return calls[0][6];
  };
  const results = await post(`${GRILL_HEADING}\n\nNo gaps.`);
  assert.equal(detectGrillProvenance([results]).provenanceRecorded, true);
  const plain = await post("a follow-up note");
  const comments = [
    { body: results, createdAt: "2026-12-01T00:00:00Z" },
    { body: plain, createdAt: "2026-12-02T00:00:00Z" },
  ];
  assert.equal(detectSpecChangedSinceGrill({ comments }), false);
});

test("commentIssue: reads the body from --body-file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "comment-issue-"));
  try {
    const file = join(dir, "body.md");
    await writeFile(file, "from a file\n");
    const { run, calls } = stubGh([{ stdout: `${COMMENT_URL}\n` }]);
    const result = await commentIssue({ repo: "o/n", issue: 7, bodyFile: file }, { run });
    assert.equal(result.ok, true);
    assert.deepEqual(calls[0], ["issue", "comment", "7", "--repo", "o/n", "--body", `${MARKER}\nfrom a file\n`]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("commentIssue: rejects an empty --body-file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "comment-issue-"));
  try {
    const file = join(dir, "empty.md");
    await writeFile(file, "   \n");
    const { run } = stubGh([{ stdout: `${COMMENT_URL}\n` }]);
    await assert.rejects(() => commentIssue({ repo: "o/n", issue: 7, bodyFile: file }, { run }), /is empty/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("commentIssue: rejects an empty --body", async () => {
  const { run } = stubGh([]);
  await assert.rejects(() => commentIssue({ repo: "o/n", issue: 7, body: "   " }, { run }), /--body is empty/);
});

test("comment-issue --body-file - posts the stdin body under node", async () => {
  const dir = await mkdtemp(join(tmpdir(), "comment-issue-stdin-"));
  try {
    const { env } = await writeGhStub(dir, [{ assertArgs: ["issue", "comment", "7", "--body", `${MARKER}\nfrom stdin`], stdout: `${COMMENT_URL}\n` }]);
    const script = fileURLToPath(new URL("../../scripts/github/comment-issue.mjs", import.meta.url));
    const res = spawnSync(Bun.which("node") ?? "node", [script, "--repo", "o/n", "--issue", "7", "--body-file", "-"], { env, input: "from stdin", encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(JSON.parse(res.stdout).commentUrl, COMMENT_URL);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("commentIssue: throws when gh fails", async () => {
  const { run } = stubGh([{ code: 1, stderr: "no such issue" }]);
  await assert.rejects(() => commentIssue({ repo: "o/n", issue: 7, body: "x" }, { run }), /gh issue comment failed: no such issue/);
});

test("commentIssue: throws when gh returns no URL", async () => {
  const { run } = stubGh([{ stdout: "not a url\n" }]);
  await assert.rejects(() => commentIssue({ repo: "o/n", issue: 7, body: "x" }, { run }), /did not return a comment URL/);
});

test("runCli: --jq extracts the comment URL", async () => {
  const { run } = stubGh([{ stdout: `${COMMENT_URL}\n` }]);
  const stdout = captureStream();
  const code = await runCli(["--repo", "o/n", "--issue", "7", "--body", "x", "--jq", ".commentUrl"], { run, stdout });
  assert.equal(code, 0);
  assert.equal(stdout.get().trim(), COMMENT_URL);
});

test("runCli: invalid --jq filter fails closed with exit 2 BEFORE posting (no mutation)", async () => {
  // Zero stubbed gh responses: if the comment gets posted despite the invalid
  // filter, `run` throws "Unexpected gh call" and this test fails loudly
  // instead of silently passing on a false-positive exit code (issue #1817:
  // a mutation-then-fail ordering caused a caller retry to double-post).
  const { run, calls } = stubGh([]);
  const stderr = captureStream();
  const code = await runCli(["--repo", "o/n", "--issue", "7", "--body", "x", "--jq", "not!valid"], { run, stderr, stdout: captureStream() });
  assert.equal(code, 2);
  assert.match(stderr.get(), /--jq/);
  assert.match(stderr.get(), /BASE-JQ-OUTPUT-GUARANTEE/);
  assert.deepEqual(calls, [], "the comment must never post when --jq is syntactically invalid");
});

// Generic --silent success mapping is owned by emitResult (test/loop/jq-output.test.mjs);
// this wrapper keeps its positive --jq wiring case and the distinct
// invalid-filter-before-post guard above.

test("runCli: gh failure returns exit 1", async () => {
  const { run } = stubGh([{ code: 1, stderr: "boom" }]);
  const stderr = captureStream();
  const code = await runCli(["--repo", "o/n", "--issue", "7", "--body", "x"], { run, stderr, stdout: captureStream() });
  assert.equal(code, 1);
  assert.match(stderr.get(), /boom/);
});

const OWNED_BODIES = [
  `approve merge ${"a".repeat(40)}`, "Approve Merge", "> approve merge x", "- approve merge", "approve merge",
  "adr-tripwire:allow standing-authorization head=x", "adr-tripwire:allow hand written reason",
];
const ALLOWED_BODIES = ["disapprove merge", "not approve merge", "the operator must type approve merge <sha>", "see `adr-tripwire:allow` in docs"];

test("runCli: refuses operator-owned lines via --body and --body-file with no gh call", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ci-owned-"));
  try {
    for (const body of OWNED_BODIES) {
      const file = join(dir, "b.md");
      await writeFile(file, body);
      for (const input of [["--body", body], ["--body-file", file]]) {
        const { run, calls } = stubGh([]);
        const stderr = captureStream();
        const code = await runCli(["--repo", "o/n", "--issue", "7", ...input], { run, stderr, stdout: captureStream() });
        assert.equal(code, 1, body);
        assert.equal(calls.length, 0);
        assert.match(JSON.parse(stderr.get()).error, /^OPERATOR-OWNED-LINE: .*(approve merge|adr-tripwire:allow)/s);
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runCli: mid-line mentions post", async () => {
  for (const body of ALLOWED_BODIES) {
    const { run, calls } = stubGh([{ stdout: `${COMMENT_URL}\n` }]);
    const code = await runCli(["--repo", "o/n", "--issue", "7", "--body", body], { run, stdout: captureStream(), stderr: captureStream() });
    assert.equal(code, 0, body);
    assert.equal(calls.length, 1);
  }
});
