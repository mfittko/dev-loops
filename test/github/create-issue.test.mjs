import assert from "node:assert/strict";
import { test } from "bun:test";

import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseCreateIssueCliArgs, createIssue, runCli } from "../../scripts/github/create-issue.mjs";
import { captureStream, makeGhStub } from "../_helpers.mjs";

function stubGh({ code = 0, stdout, stderr = "" } = {}) {
  return makeGhStub(
    [{ code, stdout: code === 0 ? (stdout ?? "https://github.com/o/n/issues/42\n") : "", stderr }],
    { repeatLastOnOverflow: true },
  );
}

test("parseCreateIssueCliArgs: requires --repo and --title", () => {
  assert.throws(() => parseCreateIssueCliArgs(["--repo", "o/n", "--body", "b"]), /requires both --repo/);
  assert.throws(() => parseCreateIssueCliArgs(["--title", "t", "--body", "b"]), /requires both --repo/);
});

test("parseCreateIssueCliArgs: --body XOR --body-file (both / neither fail)", () => {
  assert.throws(
    () => parseCreateIssueCliArgs(["--repo", "o/n", "--title", "t", "--body", "b", "--body-file", "f"]),
    /mutually exclusive/,
  );
  assert.throws(
    () => parseCreateIssueCliArgs(["--repo", "o/n", "--title", "t"]),
    /exactly one of --body/,
  );
});

test("parseCreateIssueCliArgs: rejects whitespace-only --title / --body", () => {
  assert.throws(() => parseCreateIssueCliArgs(["--repo", "o/n", "--title", "  ", "--body", "b"]), /--title must not be empty/);
  assert.throws(() => parseCreateIssueCliArgs(["--repo", "o/n", "--title", "t", "--body", "\t\n"]), /--body must not be empty/);
});

test("parseCreateIssueCliArgs: rejects --body-file - (stdin) fail-closed", () => {
  assert.throws(
    () => parseCreateIssueCliArgs(["--repo", "o/n", "--title", "t", "--body-file", "-"]),
    /--body-file '-' \(stdin\) is not supported/,
  );
});

test("parseCreateIssueCliArgs: rejects stdin-device --body-file paths (/dev/stdin, /dev/fd/N, /proc/self/fd/N)", () => {
  for (const rawPath of ["/dev/stdin", "/dev/fd/0", "/proc/self/fd/0"]) {
    assert.throws(
      () => parseCreateIssueCliArgs(["--repo", "o/n", "--title", "t", "--body-file", rawPath]),
      new RegExp(`--body-file '${rawPath.replace(/\//g, "\\/")}' \\(stdin\\) is not supported`),
    );
  }
});

test("parseCreateIssueCliArgs: collects repeated --label / --assignee", () => {
  const out = parseCreateIssueCliArgs([
    "--repo", "o/n", "--title", "t", "--body", "b",
    "--label", "bug", "--label", "p1", "--assignee", "a", "--assignee", "b",
  ]);
  assert.deepEqual(out.labels, ["bug", "p1"]);
  assert.deepEqual(out.assignees, ["a", "b"]);
});

test("createIssue: builds gh issue create args and parses issueNumber + url", async () => {
  const { run, calls } = stubGh();
  const result = await createIssue(
    { repo: "o/n", title: "New", body: "Body", milestone: "v1", labels: ["bug"], assignees: ["me"] },
    { run, loadAllowlist: async () => ["bug"] },
  );
  assert.deepEqual(result, { ok: true, issueNumber: 42, url: "https://github.com/o/n/issues/42" });
  assert.deepEqual(calls[0], [
    "issue", "create", "--repo", "o/n", "--title", "New", "--body", "Body",
    "--milestone", "v1", "--label", "bug", "--assignee", "me",
  ]);
});

test("createIssue: --body-file forwards the path to gh (after validating it reads non-empty)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "create-issue-"));
  const bodyPath = join(dir, "body.md");
  writeFileSync(bodyPath, "Body from file\nsecond line");
  const { run, calls } = stubGh();
  await createIssue({ repo: "o/n", title: "T", bodyFile: bodyPath, labels: [], assignees: [] }, { run });
  assert.deepEqual(calls[0], ["issue", "create", "--repo", "o/n", "--title", "T", "--body-file", bodyPath]);
});

test("createIssue: fails closed on an empty/whitespace-only --body-file (the real guard behind the stdin trap)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "create-issue-"));
  const emptyPath = join(dir, "empty.md");
  writeFileSync(emptyPath, "   \n  ");
  const { run } = stubGh();
  await assert.rejects(
    () => createIssue({ repo: "o/n", title: "T", bodyFile: emptyPath, labels: [], assignees: [] }, { run }),
    /issue body resolved empty/,
  );
});

test("createIssue: a literal `null` --body or --body-file is refused with the recovery and no gh call (#3316)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "create-issue-"));
  const nullPath = join(dir, "null.md");
  writeFileSync(nullPath, "null\n");
  const { run, calls } = stubGh();
  for (const input of [{ body: "null" }, { bodyFile: nullPath }]) {
    await assert.rejects(
      () => createIssue({ repo: "o/n", title: "T", labels: [], assignees: [], ...input }, { run }),
      (err) => /is only `null`/.test(err.message) && /Fix the body source and retry\./.test(err.message),
    );
  }
  assert.equal(calls?.length ?? 0, 0);
});

test("createIssue: fails closed on an empty/whitespace-only --body", async () => {
  const { run } = stubGh();
  await assert.rejects(
    () => createIssue({ repo: "o/n", title: "T", body: "   \n", labels: [], assignees: [] }, { run }),
    /issue body resolved empty/,
  );
});

test("createIssue: rejects a --body-file that resolves to a non-regular file (a symlink to /dev/null)", async () => {
  // A symlink to a device dodges the CLI layer's literal stdin-path regex (it
  // isn't spelled "-"/"/dev/stdin"/etc.) but still isn't a regular file once
  // resolved — the core guard must catch it by resolving the symlink, not the
  // literal path string.
  const dir = mkdtempSync(join(tmpdir(), "create-issue-"));
  const linkPath = join(dir, "not-a-file");
  symlinkSync("/dev/null", linkPath);
  const { run } = stubGh();
  await assert.rejects(
    () => createIssue({ repo: "o/n", title: "T", bodyFile: linkPath, labels: [], assignees: [] }, { run }),
    /--body-file must be a regular file/,
  );
});

test("createIssue: accepts a --body-file that is a symlink to a real regular file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "create-issue-"));
  const realPath = join(dir, "real.md");
  writeFileSync(realPath, "Body from a symlinked file");
  const linkPath = join(dir, "link.md");
  symlinkSync(realPath, linkPath);
  const { run, calls } = stubGh();
  await createIssue({ repo: "o/n", title: "T", bodyFile: linkPath, labels: [], assignees: [] }, { run });
  assert.deepEqual(calls[0], ["issue", "create", "--repo", "o/n", "--title", "T", "--body-file", linkPath]);
});

test("createIssue: throws when gh fails", async () => {
  const { run } = stubGh({ code: 1, stderr: "forbidden" });
  await assert.rejects(
    () => createIssue({ repo: "o/n", title: "T", body: "b", labels: [], assignees: [] }, { run }),
    /gh issue create failed: forbidden/,
  );
});

test("createIssue: throws on unparseable URL output", async () => {
  const { run } = stubGh({ stdout: "not-a-url\n" });
  await assert.rejects(
    () => createIssue({ repo: "o/n", title: "T", body: "b", labels: [], assignees: [] }, { run }),
    /no parseable issue URL/,
  );
});

test("runCli: creates the issue and idempotently/fail-open attempts the Backlog board add", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "create-issue-board-"));
  try {
    const { run, calls } = stubGh({ stdout: "https://github.com/o/n/issues/42\n" });
    const stdout = captureStream();
    const stderr = captureStream();
    // cwd without a queue.board -> the board add fails OPEN (no-board-configured):
    // the issue creation still succeeds and the run still exits 0.
    const code = await runCli(
      ["--repo", "o/n", "--title", "T", "--body", "b"],
      { run, stdout, stderr, cwd: tempDir, detectOriginSlug: () => null },
    );
    assert.equal(code, 0);
    const out = JSON.parse(stdout.get());
    assert.equal(out.ok, true);
    assert.equal(out.issueNumber, 42);
    assert.equal(out.board.enqueued, false);
    assert.equal(out.board.reason, "no-board-configured");
    // Only the gh issue create call happened; no board-add gh calls for an
    // unconfigured board.
    assert.equal(calls.length, 1);
    assert.ok(stderr.get().includes("not enqueued"));
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("runCli: skips the board add when --repo differs from the checkout's origin", async () => {
  const { run, calls } = stubGh({ stdout: "https://github.com/o/n/issues/42\n" });
  const stdout = captureStream();
  const stderr = captureStream();
  const code = await runCli(
    ["--repo", "o/n", "--title", "T", "--body", "b"],
    { run, stdout, stderr, detectOriginSlug: () => "consumer/app" },
  );
  assert.equal(code, 0);
  const out = JSON.parse(stdout.get());
  assert.equal(out.ok, true);
  assert.deepEqual(out.board, { enqueued: false, reason: "cross-repo" });
  assert.ok(stderr.get().includes("not enqueued (cross-repo)"));
  assert.equal(calls.length, 1);
});

test("runCli: still attempts the board add when --repo matches the origin case-insensitively", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "create-issue-board-"));
  try {
    const { run } = stubGh({ stdout: "https://github.com/o/n/issues/42\n" });
    const stdout = captureStream();
    const code = await runCli(
      ["--repo", "O/N", "--title", "T", "--body", "b"],
      { run, stdout, stderr: captureStream(), cwd: tempDir, detectOriginSlug: () => "o/n" },
    );
    assert.equal(code, 0);
    assert.equal(JSON.parse(stdout.get()).board.reason, "no-board-configured");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("runCli: --jq extracts issueNumber; --silent maps to exit code", async () => {
  const { run } = stubGh();
  const stdout = captureStream();
  const code = await runCli(["--repo", "o/n", "--title", "T", "--body", "b", "--jq", ".issueNumber"], { run, stdout, detectOriginSlug: () => null });
  assert.equal(code, 0);
  assert.equal(stdout.get().trim(), "42");

  const { run: run2 } = stubGh();
  const silentStdout = captureStream();
  const code2 = await runCli(["--repo", "o/n", "--title", "T", "--body", "b", "--silent"], { run: run2, stdout: silentStdout, detectOriginSlug: () => null });
  assert.equal(code2, 0);
  assert.equal(silentStdout.get(), "");
});

test("runCli: fails closed (exit 1) with {ok:false,error} JSON on gh failure", async () => {
  const { run } = stubGh({ code: 1, stderr: "forbidden" });
  const stderr = captureStream();
  const code = await runCli(
    ["--repo", "o/n", "--title", "T", "--body", "b"],
    { run, stdout: captureStream(), stderr, detectOriginSlug: () => null },
  );
  assert.equal(code, 1);
  const parsed = JSON.parse(stderr.get().trim());
  assert.equal(parsed.ok, false);
  assert.match(parsed.error, /gh issue create failed: forbidden/);
});

test("runCli: fails closed (exit 1) on missing required args", async () => {
  const stderr = captureStream();
  const code = await runCli(["--repo", "o/n"], { run: stubGh().run, stdout: captureStream(), stderr });
  assert.equal(code, 1);
});

test("runCli (#3796): a --label outside the allowlist is refused before any gh call, with a recovery", async () => {
  const { run, calls } = stubGh();
  const stdout = captureStream();
  const stderr = captureStream();
  const code = await runCli(
    ["--repo", "o/n", "--title", "T", "--body", "b", "--label", "bug", "--label", "rogue"],
    { run, stdout, stderr, detectOriginSlug: () => null, loadAllowlist: async () => ["bug"] },
  );
  assert.equal(code, 1);
  const err = JSON.parse(stderr.get());
  assert.match(err.error, /rogue.*bug.*workflow\.labelAllowlist/s);
  assert.match(err.recovery, /workflow\.labelAllowlist/);
  assert.equal(calls.length, 0);
});

test("createIssue (#3796): an allowlisted --label reaches gh issue create", async () => {
  const { run, calls } = stubGh();
  await createIssue({ repo: "o/n", title: "T", body: "b", labels: ["bug"], assignees: [] }, { run, loadAllowlist: async () => ["bug"] });
  assert.equal(calls[0].includes("bug"), true);
});

test("createIssue (#3796): refuses a comma-joined --label even when the allowlist holds it", async () => {
  const { run, calls } = stubGh();
  await assert.rejects(
    () => createIssue({ repo: "o/n", title: "T", body: "b", labels: ["bug,rogue"], assignees: [] }, { run, loadAllowlist: async () => ["bug,rogue"] }),
    /comma or double quote/,
  );
  assert.equal(calls.length, 0);
});

test("runCli (#3796): the allowlist is read from the injected cwd", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ci-cwd-"));
  try {
    writeFileSync(join(dir, ".devloops"), JSON.stringify({ version: 1, workflow: { labelAllowlist: ["only"] } }));
    const { run, calls } = stubGh();
    const stderr = captureStream();
    const code = await runCli(
      ["--repo", "o/n", "--title", "T", "--body", "b", "--label", "bug"],
      { run, stdout: captureStream(), stderr, cwd: dir, detectOriginSlug: () => null },
    );
    assert.equal(code, 1);
    assert.match(JSON.parse(stderr.get()).error, /"bug" is not allowed; allowed labels: only/);
    assert.equal(calls.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runCli (#3796): a broken .devloops in cwd fails the allowlist load with a recovery", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ci-bad-"));
  try {
    writeFileSync(join(dir, ".devloops"), JSON.stringify({ version: 1, workflow: { labelAllowlist: "bug" } }));
    const { run, calls } = stubGh();
    const stderr = captureStream();
    const code = await runCli(
      ["--repo", "o/n", "--title", "T", "--body", "b", "--label", "bug"],
      { run, stdout: captureStream(), stderr, cwd: dir, detectOriginSlug: () => null },
    );
    assert.equal(code, 1);
    const err = JSON.parse(stderr.get());
    assert.equal(err.code, "config_load_failed");
    assert.ok(err.configError);
    assert.match(err.error, /config_load_failed/);
    assert.match(err.error, /labelAllowlist/);
    assert.match(err.recovery, /fix the \.devloops errors named in the message/);
    assert.equal(calls.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
