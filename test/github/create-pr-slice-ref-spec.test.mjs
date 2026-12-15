import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { runNodeWithPrePrRecord, writeGhStub as writeGhStubHelper } from "../_helpers.mjs";

// Stubs `git fetch` so the base-branch fetch succeeds without a remote.
async function writeGhStub(tempDir, entries) {
  const stub = await writeGhStubHelper(tempDir, entries, { repeatLastOnOverflow: true, logCalls: true });
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const gitBin = path.join(tempDir, "fetch-stub");
  await mkdir(gitBin, { recursive: true });
  await writeFile(path.join(gitBin, "git"), `#!/bin/sh\nif [ "$1" = fetch ]; then exit 0; fi\nexec '${realGit}' "$@"\n`);
  await chmod(path.join(gitBin, "git"), 0o755);
  return { ...stub, env: { ...stub.env, PATH: `${gitBin}${path.delimiter}${stub.env.PATH}` } };
}

const runNode = (args, options) => runNodeWithPrePrRecord(path.resolve("scripts/github/create-pr.mjs"), args, options);
const baseArgs = ["--repo", "owner/repo", "--assignee", "@me", "--base", "main", "--head", "feature", "--title", "Add feature"];

// The issue read of `pr create`: a matrix whose Slice cells name m1, with the rows of CONFORMANT.
const ISSUE_READ = { stdout: `${JSON.stringify({ body: "## AC / DoD matrix\n\n| Slice | Acceptance criterion | Completion evidence |\n|---|---|---|\n| m1 | works | tests pass |\n" })}\n` };

const CONFORMANT = [
  "Refs #123 [slice: m1]", "", "## Objective", "Ship.", "", "## In scope", "- x", "",
  "## Acceptance criteria", "- [ ] works", "", "## Definition of done", "- [ ] tests pass", "", "## Non-goals", "- y", "",
].join("\n");

test("create-pr warns on a Refs slice body that lacks the spec sections and still creates the PR", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "create-pr-refs-slice-warn-"));
  try {
    const { env } = await writeGhStub(tempDir, [ISSUE_READ, { stdout: "https://github.com/owner/repo/pull/1\n" }]);
    const result = await runNode([...baseArgs, "--body", "Refs #123 [slice: m1]"], { env });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /\[create-pr\] warning: tracker-backed PR body fails the PR-description contract/);
    assert.match(result.stderr, /validate-pr-body-spec/);
    assert.match(result.stderr, /missing_explicit_non_goals/);
    assert.match(result.stderr, /missing_objective/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr main() skips the sibling-PR probe for a conformant Closes slice body", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "create-pr-closes-slice-pass-"));
  try {
    const { env, ghLogPath } = await writeGhStub(tempDir, [ISSUE_READ, { stdout: "https://github.com/owner/repo/pull/1\n" }]);
    const result = await runNode([...baseArgs, "--body", CONFORMANT.replace("Refs #123", "Closes #123")], { env });
    assert.equal(result.code, 0, result.stderr);
    const log = await readFile(ghLogPath, "utf8");
    assert.ok(!log.includes("timelineItems"), log);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("create-pr accepts a conformant Refs slice body without the sibling-PR probe", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "create-pr-refs-slice-pass-"));
  try {
    const { env, ghLogPath } = await writeGhStub(tempDir, [ISSUE_READ, { stdout: "https://github.com/owner/repo/pull/1\n" }]);
    const result = await runNode([...baseArgs, "--body", CONFORMANT], { env });
    assert.equal(result.code, 0, result.stderr);
    const log = await readFile(ghLogPath, "utf8");
    assert.ok(!log.includes("timelineItems"), log);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
