// Regression coverage for #1407: write-gate-findings-log.mjs used to accept a
// SHORT --head-sha and key the ledger PATH on it verbatim, while the pre-merge
// reader (detect-checkpoint-evidence's buildFanoutEnforcement) always resolves
// and looks up the FULL head SHA — so a short-SHA write produced an unfindable
// ledger and a false "missing evidence" block. The fix requires the primary
// --head-sha to be the FULL 40/64-hex commit SHA and fail closed on a prefix.
// This test proves, end-to-end, both the fail-closed short-SHA path and the
// write -> read agreement for a full head SHA.
import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";

import { runForCode, runNode as runNodeHelper } from "../_helpers.mjs";
import { buildLogPath } from "../../scripts/github/write-gate-findings-log.mts";
import { buildFanoutEnforcement } from "../../scripts/github/detect-checkpoint-evidence.mts";
import { parseUpsertCheckpointVerdictCliArgs } from "../../scripts/github/upsert-checkpoint-verdict.mts";
import { FULL_HEAD_SHA_RE, normalizeFullHeadSha } from "../../scripts/lib/head-sha.mts";
import { parseRetireGateRoundArgs } from "../../scripts/github/retire-gate-round.mts";
import { retireGateRound } from "../../scripts/github/_stale-round-retirement.mts";
import { runCli as verifyBriefingPrefixesCli } from "../../scripts/github/verify-briefing-prefixes.mts";
import { runCli as verifyDispatchPromptLayoutCli } from "../../scripts/github/verify-dispatch-prompt-layout.mts";

const verifyBriefingPrefixesMain = (argv, io) => runForCode(verifyBriefingPrefixesCli, argv, io);
const verifyDispatchPromptLayoutMain = (argv, io) => runForCode(verifyDispatchPromptLayoutCli, argv, io);

const writeGateFindingsLogScript = path.resolve("scripts/github/write-gate-findings-log.mts");
const fallbackPosterScript = path.resolve("skills/dev-loop/scripts/post-gate-verdict-fallback.mjs");

test("write-gate-findings-log (#1407): a SHORT --head-sha fails closed and writes no ledger", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-full-head-sha-short-"));
  try {
    const result = await runNodeHelper(writeGateFindingsLogScript, [
      "--repo", "owner/repo",
      "--pr", "42",
      "--gate", "draft_gate",
      "--head-sha", "945391c0",
      "--verdict", "clean",
      "--findings", "[]",
    ], { cwd: tmpDir });

    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /FULL head commit SHA|40 or 64 hex/);

    const shortLedgerPath = buildLogPath({
      repo: "owner/repo", pr: 42, gate: "draft_gate", headSha: "945391c0", tmpRoot: "tmp",
    });
    await assert.rejects(() => access(path.join(tmpDir, shortLedgerPath)));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("write-gate-findings-log (#1407): a FULL 40-hex --head-sha writes the ledger detect-checkpoint-evidence finds", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-full-head-sha-full-"));
  try {
    const fullHeadSha = "945391c0abcdef1234567890abcdef1234567890";
    const result = await runNodeHelper(writeGateFindingsLogScript, [
      "--repo", "owner/repo",
      "--pr", "42",
      "--gate", "draft_gate",
      "--head-sha", fullHeadSha,
      "--verdict", "clean",
      "--findings", "[]",
    ], { cwd: tmpDir });

    assert.equal(result.code, 0, result.stderr);

    const ledgerPath = buildLogPath({
      repo: "owner/repo", pr: 42, gate: "draft_gate", headSha: fullHeadSha, tmpRoot: "tmp",
    });
    await access(path.join(tmpDir, ledgerPath)); // does not throw: ledger exists on disk

    // Write -> read agreement: the pre-merge reader's ledger-existence path
    // (buildFanoutEnforcement) must find the SAME ledger via the SAME full
    // head SHA. tmpDir is outside any git repo, so resolveLedgerCheckouts
    // falls back to cwd (no git init needed here). requireFanoutEvidence
    // defaults on for an empty config.
    const enforcement = await buildFanoutEnforcement({
      repo: "owner/repo",
      pr: 42,
      currentHeadSha: fullHeadSha,
      draftGateMarker: { visible: true, headSha: fullHeadSha, executionMode: "fanout_fanin" },
      preApprovalGateMarker: { visible: false, headSha: null },
      config: {},
      cwd: tmpDir,
    });
    const draftGate = enforcement.gates.find((g) => g.name === "draft_gate");
    assert.ok(draftGate, "draft_gate entry missing from buildFanoutEnforcement result");
    assert.equal(draftGate.ledgerExists, true);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("upsert-checkpoint-verdict (#1407): a SHORT --head-sha also fails closed at parse time", () => {
  assert.throws(
    () => parseUpsertCheckpointVerdictCliArgs([
      "--repo", "owner/repo",
      "--pr", "42",
      "--gate", "draft_gate",
      "--head-sha", "945391c0",
      "--verdict", "clean",
      "--findings-summary", "no issues found",
      "--next-action", "mark ready for review",
    ]),
    /FULL head commit SHA|40 or 64 hex/,
  );
});

test("normalizeFullHeadSha (#1407): accepts 40- and 64-hex, rejects every other length", () => {
  assert.equal(normalizeFullHeadSha("945391c0abcdef1234567890abcdef1234567890"), "945391c0abcdef1234567890abcdef1234567890"); // 40 (SHA-1)
  assert.equal(normalizeFullHeadSha("A".repeat(64)), "a".repeat(64)); // 64 (SHA-2), lowercased
  assert.equal(normalizeFullHeadSha("abc1234"), null); // short prefix
  assert.equal(normalizeFullHeadSha("a".repeat(50)), null); // off-length (between 40 and 64)
  assert.equal(normalizeFullHeadSha("a".repeat(41)), null); // 41
  assert.equal(normalizeFullHeadSha(`  ${"b".repeat(40)}  `), "b".repeat(40)); // trims
  assert.equal(normalizeFullHeadSha("z".repeat(40)), null); // non-hex
  assert.equal(normalizeFullHeadSha(undefined), null);
});

test("post-gate-verdict-fallback (#1407): the bundled fallback poster also rejects a SHORT --head-sha", async () => {
  // The fallback poster (zero-dep, plugin-bundled) writes the same head-SHA gate
  // marker the reader compares by equality, so it must fail closed on a prefix too.
  const result = await runNodeHelper(fallbackPosterScript, [
    "--repo", "owner/repo",
    "--pr", "42",
    "--head-sha", "945391c0",
    "--verdict", "clean",
    "--findings-summary", "no issues",
    "--next-action", "ready",
    "--gh-command", "/bin/false", // never reached: parse fails first
  ], { cwd: process.cwd() });
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /FULL head commit SHA|40 or 64 hex/);
});

test("FULL_HEAD_SHA_RE accepts 40 and 64 lowercase hex and rejects a 39-hex value", () => {
  assert.ok(FULL_HEAD_SHA_RE.test("a".repeat(40)));
  assert.ok(FULL_HEAD_SHA_RE.test("0".repeat(64)));
  assert.ok(!FULL_HEAD_SHA_RE.test("a".repeat(39)));
  assert.ok(!FULL_HEAD_SHA_RE.test("A".repeat(40))); // the gate scripts lowercase before testing
});

test("retire-gate-round, verify-briefing-prefixes and verify-dispatch-prompt-layout accept an uppercase full SHA and refuse a short one", async () => {
  const upper = "ABCDEF0123".repeat(4);
  const base = ["--gate", "draft_gate", "--reason", "contextual rebuild at the same head"];
  assert.equal(parseRetireGateRoundArgs([...base, "--head-sha", upper]).headSha, upper.toLowerCase());
  assert.throws(() => parseRetireGateRoundArgs([...base, "--head-sha", "abcdef0"]), /FULL 40- or 64-char/);
  await assert.rejects(() => retireGateRound({ gate: "draft_gate", headSha: "abcdef0", reason: "x" }), /FULL 40- or 64-char/);

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-full-head-sha-upper-"));
  const realWrite = process.stderr.write;
  process.stderr.write = () => true;
  try {
    for (const main of [verifyBriefingPrefixesMain, verifyDispatchPromptLayoutMain]) {
      assert.notEqual(await main(["--head-sha", upper], { tmpRoot: tmpDir }), 2);
      assert.equal(await main(["--head-sha", "abcdef0"], { tmpRoot: tmpDir }), 2);
    }
  } finally {
    process.stderr.write = realWrite;
    await rm(tmpDir, { recursive: true, force: true });
  }
});
