import assert from "node:assert/strict";
import { onTestFinished, test } from "bun:test";

import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseCreateIssueCliArgs, createIssue, runCli as command } from "../../scripts/github/create-issue.mts";
import { parseListIssuesCliArgs } from "../../scripts/github/list-issues.mts";
import { captureStream, exitCodeOf, makeGhStub, useGhBridge } from "../_helpers.mjs";
import { fakeGitHubFetch } from "../_github-fake.mjs";

const runCli = exitCodeOf(command);

function stubGh({ code = 0, stdout, stderr = "", list = { stdout: "[]" } } = {}) {
  const create = { code, stdout: code === 0 ? (stdout ?? "https://github.com/o/n/issues/42\n") : "", stderr };
  return makeGhStub(code === 0 ? [create, list] : [create], { repeatLastOnOverflow: true });
}

const NEW_TITLE = "MERGE_PR_OWNER hook denies a review agent's read-only command that only names merge-pr.mjs";

const listOf = (...issues) => ({
  stdout: JSON.stringify(issues.map(([number, title]) => ({ number, title, state: "OPEN", labels: [] }))),
});

async function runDuplicateCheck(title, list) {
  const { run, calls } = stubGh({ list });
  const stdout = captureStream();
  const stderr = captureStream();
  const code = await runCli(
    ["--repo", "o/n", "--title", title, "--body", "b"],
    // A fixed space-free cwd keeps the recovery command independent of the checkout path.
    { run, stdout, stderr, cwd: "/nonexistent", detectOriginSlug: () => "consumer/app" },
  );
  return { code, calls, out: JSON.parse(stdout.get()), stderr: stderr.get() };
}

test("runCli: reports the overlapping open title, leaves out the unrelated one and the new issue itself", async () => {
  const { code, calls, out, stderr } = await runDuplicateCheck(NEW_TITLE, listOf(
    [42, NEW_TITLE],
    [7, "fix(hooks): the MERGE_PR_OWNER hook denies a read-only grep that names the merge script"],
    [8, "feat(intake): add a board column"],
  ));
  assert.equal(code, 0);
  assert.deepEqual(out.duplicateCheck, {
    ok: true,
    candidates: [{ number: 7, title: "fix(hooks): the MERGE_PR_OWNER hook denies a read-only grep that names the merge script" }],
  });
  assert.deepEqual(calls.map((args) => args.slice(0, 2)), [["issue", "create"], ["issue", "list"]]);
  // One page of the search holds 100 issues.
  assert.deepEqual(calls[1], ["issue", "list", "--repo", "o/n", "--state", "open", "--limit", "100", "--json", "number,title,state,labels"]);
  const note = stderr.split("\n").filter((line) => line.includes("duplicate"));
  assert.equal(note.length, 1);
  assert.match(note[0], /#7 "fix\(hooks\): the MERGE_PR_OWNER/);
  assert.match(note[0], /with a lower number covers the same problem/);
  assert.match(note[0], /edit-issue\.mjs --state closed --reason not_planned/);
  assert.doesNotMatch(note[0], /#42|#8/);
});

test("runCli: the tokenizer ignores a conventional prefix, short words, numbers and case", async () => {
  const { out } = await runDuplicateCheck("feat!: Refresh stale branch 4422 for the bot", listOf(
    [3, "fix(loop)!: refresh STALE branch 1999 on a PR"],
    [4, "docs: refresh stale branch"],
    [5, "chore: 4422 the for bot"],
  ));
  assert.deepEqual(out.duplicateCheck.candidates.map((c) => c.number), [3, 4]);
});

test("runCli: a title with an empty token set yields no candidates", async () => {
  const title = "chore(hooks/gate)!: the bot 1234";
  const { out, stderr } = await runDuplicateCheck(title, listOf([3, title]));
  assert.deepEqual(out.duplicateCheck, { ok: true, candidates: [] });
  assert.doesNotMatch(stderr, /duplicate/);
});

test("runCli: sorts candidates by overlap, then number, keeps 5 and includes an overlap of exactly 0.5", async () => {
  const { out } = await runDuplicateCheck("alpha bravo charlie delta", listOf(
    [20, "alpha bravo"],
    [19, "alpha bravo charlie"],
    [18, "alpha bravo charlie delta"],
    [11, "alpha bravo charlie"],
    [10, "alpha bravo"],
    [9, "alpha bravo"],
    [1, "alpha echo"],
  ));
  assert.deepEqual(out.duplicateCheck.candidates.map((c) => c.number), [18, 11, 19, 9, 10]);
});

test("runCli: a failed list call still reports the created issue and skips the check", async () => {
  const { code, out, stderr } = await runDuplicateCheck("T", { code: 1, stderr: "rate\nlimited" });
  assert.equal(code, 0);
  assert.equal(out.issueNumber, 42);
  assert.equal(out.duplicateCheck.ok, false);
  assert.match(out.duplicateCheck.reason, /^rate\s+limited/);
  const [, command] = out.duplicateCheck.recovery.match(/`dev-loops-run --repo-root \S+ scripts\/github\/list-issues\.mjs ([^`]+)`/);
  const listOptions = parseListIssuesCliArgs(command.split(" "));
  assert.deepEqual([listOptions.repo, listOptions.state, listOptions.limit], ["o/n", "open", 500]);
  assert.match(stderr, /^\[create-issue\] Duplicate check skipped: rate limited/m);
});

test("runCli: finds a duplicate on the second page of the open issues", async () => {
  const { run } = stubGh();
  const page = (number, title, endCursor) => ({ data: { repository: { issues: { pageInfo: { hasNextPage: endCursor !== null, endCursor }, nodes: [{ number, title, state: "OPEN", labels: { nodes: [] } }] } } } });
  const github = fakeGitHubFetch({
    "POST /repos/o/n/issues": { number: 42, html_url: "https://github.com/o/n/issues/42" },
    "POST /graphql": (_url, { variables }) => (variables.after === null ? page(3, "unrelated thing", "next") : page(4, "alpha bravo", null)),
  });
  github.fetch[Symbol.for("dev-loops.fake-github")] = true;
  globalThis.fetch = github.fetch;
  const stdout = captureStream();
  await runCli(["--repo", "o/n", "--title", "alpha bravo", "--body", "b"], { run, stdout, stderr: captureStream(), detectOriginSlug: () => "consumer/app" });
  assert.deepEqual(JSON.parse(stdout.get()).duplicateCheck.candidates.map((entry) => entry.number), [4]);
});

test("runCli: a list read past its 15 s deadline is reported as a timeout", async () => {
  const { run } = stubGh();
  // The list read never answers, and the 15 s deadline is shortened.
  useGhBridge((command, args) => (args[1] === "create" ? run(command, args) : new Promise(() => {})));
  const timeout = AbortSignal.timeout;
  onTestFinished(() => { AbortSignal.timeout = timeout; });
  AbortSignal.timeout = (ms) => timeout.call(AbortSignal, ms === 15_000 ? 20 : ms);
  const stdout = captureStream();
  await runCli(["--repo", "o/n", "--title", "T", "--body", "b"], { run, stdout, stderr: captureStream(), detectOriginSlug: () => "consumer/app" });
  assert.equal(JSON.parse(stdout.get()).duplicateCheck.reason, "issue list timed out after 15s");
});

test("runCli: --help documents duplicateCheck", async () => {
  const stdout = captureStream();
  assert.equal(await runCli(["--help"], { stdout }), 0);
  assert.match(stdout.get(), /duplicateCheck/);
});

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

test("createIssue: --body-file sends the text of the file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "create-issue-"));
  const bodyPath = join(dir, "body.md");
  writeFileSync(bodyPath, "Body from file\nsecond line");
  const { run, calls } = stubGh();
  await createIssue({ repo: "o/n", title: "T", bodyFile: bodyPath, labels: [], assignees: [] }, { run });
  assert.deepEqual(calls[0], ["issue", "create", "--repo", "o/n", "--title", "T", "--body", "Body from file\nsecond line"]);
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
  assert.deepEqual(calls[0], ["issue", "create", "--repo", "o/n", "--title", "T", "--body", "Body from a symlinked file"]);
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
    // Only the create and the duplicate-check list calls happened; no board-add
    // gh calls for an unconfigured board.
    assert.equal(calls.length, 2);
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
  assert.equal(calls.length, 2);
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
  const { run, calls } = stubGh({ code: 1, stderr: "forbidden" });
  const stderr = captureStream();
  const code = await runCli(
    ["--repo", "o/n", "--title", "T", "--body", "b"],
    { run, stdout: captureStream(), stderr, detectOriginSlug: () => null },
  );
  assert.equal(code, 1);
  assert.equal(calls.length, 1);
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

  // An answer that drops the label is a partial create, and its recovery names the skipped board step.
  const github = fakeGitHubFetch({ "GET /repos/o/n/labels/bug": {}, "POST /repos/o/n/issues": { number: 42, html_url: "https://github.com/o/n/issues/42" } });
  github.fetch[Symbol.for("dev-loops.fake-github")] = true;
  globalThis.fetch = github.fetch;
  await assert.rejects(createIssue({ repo: "o/n", title: "T", body: "b", labels: ["bug"], assignees: [] }, { run, loadAllowlist: async () => ["bug"] }), {
    result: "partial",
    recovery: /change it with edit-issue, and do not run the create command again\. When the repository uses a queue board, add the issue to it with scripts\/projects\/add-queue-item\.mts\./u,
  });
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
