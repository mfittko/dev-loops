import assert from "node:assert/strict";
import { test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { runCli as runCliRaw } from "../../scripts/github/close-pr.mts";
import { captureStream, exitCodeOf, makeGhStub, withTempDir } from "../_helpers.mjs";

const runCli = exitCodeOf(runCliRaw);

const COMMENT_URL = "https://github.com/o/n/pull/7#issuecomment-123";
const BASE = ["--repo", "o/n", "--pr", "7"];

const isRead = (args) => args.some((a) => a.includes("viewer{login}"));
const isOthers = (args) => args.some((a) => a.includes("asHead"));
const isComment = (args) => args[0] === "issue" && args[1] === "comment";
const isClose = (args) => args[0] === "pr" && args[1] === "close";
const isReopen = (args) => args[0] === "pr" && args[1] === "reopen";
const isDelete = (args) => args.includes("DELETE");

const prPayload = (pr = {}, viewer = "me") => JSON.stringify({
  data: {
    viewer: { login: viewer },
    repository: {
      defaultBranchRef: { name: "main" },
      pullRequest: { state: "OPEN", isCrossRepository: false, headRef: { name: "feat/x" }, timelineItems: { nodes: [{ actor: { login: "me" } }] }, ...pr },
    },
  },
});
const othersPayload = (head = 0, base = 0, upstream = 0) => JSON.stringify({ data: { repository: { asHead: { totalCount: head }, asBase: { totalCount: base }, parent: { upstream: { totalCount: upstream } } } } });

function setup({ pr, viewer, head, base, upstream } = {}) {
  return makeGhStub([
    { match: isRead, resp: { stdout: prPayload(pr, viewer) } },
    { match: isOthers, resp: { stdout: othersPayload(head, base, upstream) } },
    { match: isComment, resp: { stdout: `${COMMENT_URL}\n` } },
    { match: isClose, resp: {} },
    { match: isReopen, resp: {} },
    { match: isDelete, resp: {} },
  ]);
}

async function run(argv, opts) {
  const { run: stub, calls } = setup(opts);
  const stdout = captureStream();
  const stderr = captureStream();
  const code = await runCli(argv, { run: stub, stdout, stderr });
  return { code, calls, out: stdout.get(), err: stderr.get() };
}

const writes = (calls) => calls.filter((a) => !isRead(a) && !isOthers(a));

test("close: comments then closes an open PR, in that order", async () => {
  const { code, calls, out } = await run([...BASE, "--reason", "superseded"]);
  assert.equal(code, 0);
  assert.equal(calls.length, 3);
  assert.ok(isRead(calls[0]));
  assert.deepEqual(calls[1], ["issue", "comment", "7", "--repo", "o/n", "--body", "Closing as superseded."]);
  assert.deepEqual(calls[2], ["pr", "close", "7", "--repo", "o/n"]);
  assert.deepEqual(JSON.parse(out), { ok: true, repo: "o/n", pr: 7, action: "closed", reason: "superseded", commentUrl: COMMENT_URL, branchDeleted: false, branchKeptReason: null });
});

test("close: appends the --comment-file content after a blank line", async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, "c.md");
    await writeFile(file, "Replaced by PR 12.\n");
    const { code, calls } = await run([...BASE, "--reason", "replaced", "--comment-file", file]);
    assert.equal(code, 0);
    assert.equal(calls[1][6], "Closing as replaced.\n\nReplaced by PR 12.");
  });
});

test("close: an invalid or missing --reason exits 1 with no gh call", async () => {
  for (const argv of [[...BASE, "--reason", "nope"], BASE]) {
    const { code, calls, err } = await run(argv);
    assert.equal(code, 1);
    assert.equal(calls.length, 0);
    assert.match(JSON.parse(err).recovery, /--reason/);
  }
});

test("close: a merged or already closed PR is refused with no comment and no close", async () => {
  for (const [state, reason] of [["MERGED", "pr_merged"], ["CLOSED", "pr_already_closed"]]) {
    const { code, calls, err } = await run([...BASE, "--reason", "abandoned"], { pr: { state } });
    assert.equal(code, 1);
    assert.equal(writes(calls).length, 0);
    const refusal = JSON.parse(err);
    assert.equal(refusal.ok, false);
    assert.equal(refusal.reason, reason);
    assert.ok(refusal.recovery);
  }
});

test("close and reopen: a failed state read is an error with the default recovery and no write", async () => {
  for (const mode of [["--reason", "abandoned"], ["--reopen"]]) {
    const { run: stub, calls } = makeGhStub([{ match: isRead, resp: { code: 1, stderr: "HTTP 502" } }]);
    const stderr = captureStream();
    assert.equal(await runCli([...BASE, ...mode], { run: stub, stdout: captureStream(), stderr }), 1);
    const refusal = JSON.parse(stderr.get());
    assert.equal(refusal.reason, undefined);
    assert.match(refusal.error, /HTTP 502/);
    assert.match(refusal.recovery, /view-pr\.mjs/);
    assert.equal(writes(calls).length, 0);
  }
});

test("close: an operator-owned line in --comment-file is refused before any write", async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, "c.md");
    await writeFile(file, `approve merge ${"a".repeat(40)}\n`);
    const { code, calls, err } = await run([...BASE, "--reason", "replaced", "--comment-file", file]);
    assert.equal(code, 1);
    assert.equal(writes(calls).length, 0);
    const refusal = JSON.parse(err);
    assert.equal(refusal.reason, "comment_refused");
    assert.match(refusal.error, /OPERATOR-OWNED-LINE/);
    assert.ok(!calls.some(isClose));
  });
});

test("close: a failing gh issue comment is not comment_refused, keeps DEFAULT_RECOVERY and never closes", async () => {
  const { run: stub, calls } = makeGhStub([
    { match: isRead, resp: { stdout: prPayload() } },
    { match: isComment, resp: { code: 1, stderr: "HTTP 502" } },
    { match: isClose, resp: {} },
  ]);
  const stderr = captureStream();
  const code = await runCli([...BASE, "--reason", "superseded"], { run: stub, stdout: captureStream(), stderr });
  assert.equal(code, 1);
  const refusal = JSON.parse(stderr.get());
  assert.notEqual(refusal.reason, "comment_refused");
  assert.match(refusal.recovery, /Read the PR with scripts\/github\/view-pr\.mjs/);
  assert.ok(!calls.some(isClose));
});

test("close: an empty or missing --comment-file is refused with no gh call", async () => {
  await withTempDir(async (dir) => {
    const empty = join(dir, "empty.md");
    await writeFile(empty, "  \n");
    for (const [file, reason] of [[empty, "comment_file_empty"], [join(dir, "missing.md"), "comment_file_unreadable"]]) {
      const { code, calls, err } = await run([...BASE, "--reason", "replaced", "--comment-file", file]);
      assert.equal(code, 1);
      assert.equal(calls.length, 0);
      const refusal = JSON.parse(err);
      assert.equal(refusal.reason, reason);
      assert.match(refusal.recovery, /--comment-file/);
    }
  });
});

test("close --delete-branch: a failed ref DELETE after the close reports branch_delete_failed", async () => {
  const { run: stub, calls } = makeGhStub([
    { match: isRead, resp: { stdout: prPayload() } },
    { match: isOthers, resp: { stdout: othersPayload() } },
    { match: isComment, resp: { stdout: `${COMMENT_URL}\n` } },
    { match: isClose, resp: {} },
    { match: isDelete, resp: { code: 1, stderr: "boom" } },
  ]);
  const stderr = captureStream();
  const code = await runCli([...BASE, "--reason", "superseded", "--delete-branch"], { run: stub, stdout: captureStream(), stderr });
  assert.equal(code, 1);
  assert.ok(calls.some(isClose));
  const refusal = JSON.parse(stderr.get());
  assert.equal(refusal.reason, "branch_delete_failed");
  assert.match(refusal.error, /closed/);
  assert.match(refusal.error, /issuecomment-123/);
  assert.match(refusal.recovery, /operator/);
  assert.doesNotMatch(refusal.recovery, /by hand/);
});

test("close --delete-branch: an unconfirmed delete names the branch read and does not claim the branch stays", async () => {
  const { run: stub } = makeGhStub([
    { match: isRead, resp: { stdout: prPayload() } },
    { match: isOthers, resp: { stdout: othersPayload() } },
    { match: isComment, resp: { stdout: `${COMMENT_URL}\n` } },
    { match: isClose, resp: {} },
    { match: isDelete, resp: { code: 1, stderr: "Something went wrong" } },
  ]);
  const stderr = captureStream();
  assert.equal(await runCli([...BASE, "--reason", "superseded", "--delete-branch"], { run: stub, stdout: captureStream(), stderr }), 1);
  const refusal = JSON.parse(stderr.get());
  assert.equal(refusal.reason, "branch_delete_failed");
  assert.match(refusal.recovery, /Read branch feat\/x of o\/n before a retry/);
  assert.doesNotMatch(refusal.recovery, /stays/);
});

test("close --delete-branch: deletes a same-repo non-default head that backs no other open PR", async () => {
  const { code, calls, out } = await run([...BASE, "--reason", "superseded", "--delete-branch"]);
  assert.equal(code, 0);
  assert.ok(isClose(calls[2]));
  assert.ok(isOthers(calls[3]));
  assert.deepEqual(calls[4], ["api", "-X", "DELETE", "repos/o/n/git/refs/heads/feat/x"]);
  const result = JSON.parse(out);
  assert.equal(result.branchDeleted, true);
  assert.equal(result.branchKeptReason, null);
});

test("close --delete-branch: keeps the branch and says why", async () => {
  const cases = [
    [{ head: 1 }, "other_open_pr"],
    [{ base: 1 }, "other_open_pr"],
    [{ upstream: 1 }, "other_open_pr"],
    [{ pr: { headRef: { name: "main" } } }, "default_branch"],
    [{ pr: { isCrossRepository: true } }, "fork_head"],
  ];
  for (const [opts, kept] of cases) {
    const { code, calls, out } = await run([...BASE, "--reason", "superseded", "--delete-branch"], opts);
    assert.equal(code, 0);
    assert.ok(calls.some(isClose), "the PR still closes");
    assert.ok(!calls.some(isDelete), kept);
    const result = JSON.parse(out);
    assert.equal(result.branchDeleted, false);
    assert.equal(result.branchKeptReason, kept);
  }
});

test("reopen: reopens a PR closed last by the viewer whose head branch exists", async () => {
  const { code, calls, out } = await run([...BASE, "--reopen"], { pr: { state: "CLOSED" } });
  assert.equal(code, 0);
  assert.deepEqual(calls[1], ["pr", "reopen", "7", "--repo", "o/n"]);
  assert.equal(calls.length, 2);
  assert.deepEqual(JSON.parse(out), { ok: true, repo: "o/n", pr: 7, action: "reopened", reason: null, commentUrl: null, branchDeleted: false, branchKeptReason: null });
});

test("reopen: refuses a merged PR, an open PR, another actor's close and a missing head branch", async () => {
  const cases = [
    [{ pr: { state: "MERGED" } }, "not_closed"],
    [{ pr: { state: "OPEN" } }, "not_closed"],
    [{ pr: { state: "CLOSED" }, viewer: "someone-else" }, "closed_by_other"],
    [{ pr: { state: "CLOSED", headRef: null } }, "head_branch_missing"],
  ];
  for (const [opts, reason] of cases) {
    const { code, calls, err } = await run([...BASE, "--reopen"], opts);
    assert.equal(code, 1);
    assert.equal(writes(calls).length, 0);
    const refusal = JSON.parse(err);
    assert.equal(refusal.reason, reason);
    assert.ok(refusal.recovery);
  }
});

test("--delete-branch=false and --reopen=false stay disabled", async () => {
  const { code, calls, out } = await run([...BASE, "--reason", "superseded", "--delete-branch=false", "--reopen=false"]);
  assert.equal(code, 0);
  assert.ok(calls.some(isClose));
  assert.ok(!calls.some(isDelete));
  assert.ok(!calls.some(isOthers));
  assert.equal(JSON.parse(out).action, "closed");
});

test("reopen: refuses each flag combination with no gh call", async () => {
  for (const extra of [["--reason", "superseded"], ["--comment-file", "x.md"], ["--delete-branch"]]) {
    const { code, calls, err } = await run([...BASE, "--reopen", ...extra]);
    assert.equal(code, 1);
    assert.equal(calls.length, 0);
    assert.ok(JSON.parse(err).recovery);
  }
});
