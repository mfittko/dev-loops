import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { resolveLinkedPrGuard } from "../../scripts/github/create-pr.mjs";
import { runNodeWithPrePrRecord, writeGhStub } from "../_helpers.mjs";

const payload = JSON.stringify({
  data: { repository: { issue: { timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{
    __typename: "ConnectedEvent",
    createdAt: "2026-04-30T10:00:00Z",
    subject: { __typename: "PullRequest", number: 90, state: "OPEN", url: "https://github.com/owner/repo/pull/90", repository: { nameWithOwner: "owner/repo" } },
  }] } } } },
});
const runtime = { runChild: async () => ({ code: 0, stdout: payload, stderr: "" }) };
const args = { repo: "owner/repo", issue: 7, allowReplacementPr: null, runtime };

test("a slice line naming the issue skips the sibling-PR check", async () => {
  assert.deepEqual(await resolveLinkedPrGuard({ ...args, body: "Closes #7 [slice: x]\n" }), { refusal: null });
});

test("a requested replacement still probes with a Closes slice line", async () => {
  const { refusal } = await resolveLinkedPrGuard({ ...args, allowReplacementPr: 90, body: "Closes #7 [slice: x]\n" });
  assert.equal(refusal, null);
  let probed = false;
  const probe = { runChild: async () => { probed = true; return { code: 0, stdout: payload, stderr: "" }; } };
  await resolveLinkedPrGuard({ ...args, allowReplacementPr: 90, body: "Closes #7 [slice: x]\n", runtime: probe });
  assert.equal(probed, true);
});

test("a plain closing body still refuses on an open sibling PR", async () => {
  const { refusal } = await resolveLinkedPrGuard({ ...args, body: "Closes #7\n" });
  assert.match(refusal, /FACADE-LINKED-PR-SINGLE-ARTIFACT/);
  assert.match(refusal, /--allow-replacement-pr 90/);
});

test("a Refs slice line naming the issue skips the sibling-PR check", async () => {
  assert.deepEqual(await resolveLinkedPrGuard({ ...args, body: "Refs #7 [slice: x]\n" }), { refusal: null });
});

const cliArgs = ["--repo", "owner/repo", "--assignee", "@me", "--base", "main", "--head", "feature", "--title", "Add feature"];
const run = (extra, options) => runNodeWithPrePrRecord(path.resolve("scripts/github/create-pr.mjs"), [...cliArgs, ...extra], options);

async function withStub(fn) {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "create-pr-issue-refs-"));
  try {
    const stub = await writeGhStub(tempDir, [{ stdout: `${JSON.stringify({ body: "## AC / DoD matrix\n\n| Slice | Acceptance criterion | Completion evidence |\n|---|---|---|\n| s1 | works | tests pass |\n" })}\n` }, { stdout: "https://github.com/owner/repo/pull/1\n" }], { repeatLastOnOverflow: true, logCalls: true });
    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    const gitBin = path.join(tempDir, "fetch-stub");
    await mkdir(gitBin, { recursive: true });
    await writeFile(path.join(gitBin, "git"), `#!/bin/sh\nif [ "$1" = fetch ]; then exit 0; fi\nexec '${realGit}' "$@"\n`);
    await chmod(path.join(gitBin, "git"), 0o755);
    await fn({ ...stub, env: { ...stub.env, PATH: `${gitBin}${path.delimiter}${stub.env.PATH}` } });
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

test("create-pr --issue <n> accepts a body whose only link is a Refs slice line", async () => {
  await withStub(async ({ env }) => {
    const result = await run(["--issue", "123", "--body", "Refs #123 [slice: s1]"], { env });
    assert.equal(result.code, 0, result.stderr);
  });
});

test("create-pr --issue <n> refuses a Refs slice line naming another issue", async () => {
  await withStub(async ({ env, ghLogPath }) => {
    const result = await run(["--issue", "123", "--body", "Refs #124 [slice: s1]"], { env });
    assert.equal(result.code, 1);
    assert.match(JSON.parse(result.stderr).error, /body closes or refs #124/);
    assert.equal((await readFile(ghLogPath, "utf8")).trim(), "");
  });
});
