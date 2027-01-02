import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";

import {
  parseValidatePrBodySpecCliArgs,
  validatePrBodySpecFromOptions,
  runCli,
} from "../../scripts/loop/validate-pr-body-spec.mts";
import { captureStream, exitCodeOf, useGhBridge, withTempDir } from "../_helpers.mjs";

const COMPLETE_BODY = `Closes #123

## Objective
Because reasons.

## In scope
- a

## Explicit non-goals
- b

## Acceptance criteria
- [ ] works

## Definition of done
- [ ] tested

## Risks
- none
`;

// Runs the CLI on `body` through --input and returns the exit code and parsed stdout.
const runInput = (body, ...args) => withTempDir(async (dir) => {
  const input = path.join(dir, "body.json");
  await writeFile(input, JSON.stringify({ body }), "utf8");
  const stdout = captureStream();
  const code = await exitCodeOf(runCli)(["--input", input, ...args], { stdout, stderr: captureStream() });
  return { code, parsed: JSON.parse(stdout.get()) };
});

test("parseValidatePrBodySpecCliArgs parses --input", () => {
  const opts = parseValidatePrBodySpecCliArgs(["--input", "/tmp/x.json"]);
  assert.equal(opts.input, "/tmp/x.json");
});

test("parseValidatePrBodySpecCliArgs parses --repo and --pr", () => {
  const opts = parseValidatePrBodySpecCliArgs(["--repo", "owner/name", "--pr", "7"]);
  assert.equal(opts.repo, "owner/name");
  assert.equal(opts.pr, 7);
});

test("parseValidatePrBodySpecCliArgs rejects both --input and remote args", () => {
  assert.throws(
    () => parseValidatePrBodySpecCliArgs(["--input", "/tmp/x.json", "--repo", "owner/name", "--pr", "7"]),
    /exactly one/i,
  );
});

test("parseValidatePrBodySpecCliArgs rejects a zero --pr", () => {
  assert.throws(() => parseValidatePrBodySpecCliArgs(["--repo", "owner/name", "--pr", "0"]), /positive/i);
});

test("parseValidatePrBodySpecCliArgs parses --expected-issue", () => {
  const opts = parseValidatePrBodySpecCliArgs(["--repo", "owner/name", "--pr", "7", "--expected-issue", "123"]);
  assert.equal(opts.expectedIssue, 123);
});

test("parseValidatePrBodySpecCliArgs rejects a zero --expected-issue", () => {
  assert.throws(
    () => parseValidatePrBodySpecCliArgs(["--repo", "owner/name", "--pr", "7", "--expected-issue", "0"]),
    /positive/i,
  );
});

test("parseValidatePrBodySpecCliArgs rejects a non-numeric --expected-issue", () => {
  assert.throws(
    () => parseValidatePrBodySpecCliArgs(["--repo", "owner/name", "--pr", "7", "--expected-issue", "abc"]),
    /positive/i,
  );
});

test("parseValidatePrBodySpecCliArgs rejects --input combined with a stray --repo (no --pr)", () => {
  assert.throws(
    () => parseValidatePrBodySpecCliArgs(["--input", "/tmp/x.json", "--repo", "owner/name"]),
    /mutually exclusive/i,
  );
});

test("validatePrBodySpecFromOptions --input: complete body is ok", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pr-body-spec-"));
  try {
    const p = path.join(dir, "complete.json");
    await writeFile(p, JSON.stringify({ repo: "owner/name", pr: 7, body: COMPLETE_BODY }), "utf8");
    const result = await validatePrBodySpecFromOptions({ input: p });
    assert.equal(result.ok, true);
    assert.equal(result.repo, "owner/name");
    assert.equal(result.pr, 7);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runCli --input fails closed (exit 1) when the body is missing the DoD", async () => {
  const { code, parsed } = await runInput(COMPLETE_BODY.replace(/## Definition of done[\s\S]*?(?=## Risks)/u, ""));
  assert.equal(code, 1);
  assert.equal(parsed.ok, false);
  assert.ok(parsed.errors.some((e) => e.code === "missing_definition_of_done"));
});

test("runCli --input fails closed (exit 1) when the body has no closing keyword with a bare #N outside code", async () => {
  const { code, parsed } = await runInput(COMPLETE_BODY.replace("Closes #123\n\n", ""));
  assert.equal(code, 1);
  assert.equal(parsed.ok, false);
  assert.ok(parsed.errors.some((e) => e.code === "missing_closing_issue_reference"));
});

test("runCli --input --expected-issue matching the Closes reference exits 0", async () => {
  const { code, parsed } = await runInput(COMPLETE_BODY, "--expected-issue", "123");
  assert.equal(code, 0);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.closesIssues, [123]);
});

test("runCli --input --expected-issue mismatched with the Closes reference fails closed with closes_wrong_issue", async () => {
  const { code, parsed } = await runInput(COMPLETE_BODY, "--expected-issue", "456");
  assert.equal(code, 1);
  assert.equal(parsed.ok, false);
  assert.ok(parsed.errors.some((e) => e.code === "closes_wrong_issue"));
});

test("parseValidatePrBodySpecCliArgs parses --no-issue", () => {
  const opts = parseValidatePrBodySpecCliArgs(["--repo", "owner/name", "--pr", "7", "--no-issue"]);
  assert.equal(opts.noIssue, true);
});

test("parseValidatePrBodySpecCliArgs rejects --no-issue combined with --expected-issue", () => {
  assert.throws(
    () => parseValidatePrBodySpecCliArgs(["--repo", "owner/name", "--pr", "7", "--no-issue", "--expected-issue", "123"]),
    /mutually exclusive/i,
  );
});

test("runCli --input --no-issue: a spec-complete body with NO Closes reference exits 0 (AC1)", async () => {
  const { code, parsed } = await runInput(COMPLETE_BODY.replace("Closes #123\n\n", ""), "--no-issue");
  assert.equal(code, 0);
  assert.equal(parsed.ok, true);
});

test("runCli --input --no-issue: a Closes reference present fails closed with unexpected_closing_issue_reference", async () => {
  const { code, parsed } = await runInput(COMPLETE_BODY, "--no-issue");
  assert.equal(code, 1);
  assert.equal(parsed.ok, false);
  assert.ok(parsed.errors.some((e) => e.code === "unexpected_closing_issue_reference"));
});

test("runCli --input exits 0 for a complete body", async () => {
  const { code, parsed } = await runInput(COMPLETE_BODY);
  assert.equal(code, 0);
  assert.equal(parsed.ok, true);
});

test("a failed PR body read is an error, never an empty body", async () => {
  useGhBridge(async () => ({ code: 1, stdout: "", stderr: "no such PR" }));
  await assert.rejects(() => validatePrBodySpecFromOptions({ repo: "o/n", pr: 7 }), /no such PR/);
});

test("a PR read returns the body of the PR", async () => {
  useGhBridge(async () => ({ code: 0, stdout: JSON.stringify({ body: COMPLETE_BODY }), stderr: "" }));
  assert.equal((await validatePrBodySpecFromOptions({ repo: "o/n", pr: 7 })).ok, true);
});

test("a PR answer without a body is refused", async () => {
  useGhBridge(async () => ({ code: 0, stdout: "{}", stderr: "" }));
  await assert.rejects(() => validatePrBodySpecFromOptions({ repo: "o/n", pr: 7 }), /body/);
});
