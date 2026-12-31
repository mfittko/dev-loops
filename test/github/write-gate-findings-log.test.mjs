import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { execFileSync } from "node:child_process";

import {
  buildLogPath,
  checkProvenanceAngleCoverage,
  parseProvenanceJson,
  parseWriteGateFindingsLogCliArgs,
  verifyEmitPlanProvenance,
  writeGateFindingsLog,
} from "../../scripts/github/write-gate-findings-log.mjs";
import { claimRetainedRound, readSealed, writeSealed } from "../../scripts/github/_gate-artifact-seal.mjs";
import { countCompletedRounds, resolveDraftRoundCap } from "../../scripts/github/write-gate-context.mjs";
import { resolveDraftOpenActList } from "../../scripts/loop/detect-pr-gate-coordination-state.mjs";
import { buildGateArtifactPath, buildGateContextPath } from "../../scripts/github/_gate-artifact-paths.mjs";
import { existsSync } from "node:fs";
import { findJudgeDispositionForFingerprint, fingerprintFinding, isFindingsLogName, readGateFindingsLedger, resolveGateRound } from "../../scripts/github/_gate-finding-surface.mjs";
import { QUESTION_DEFER_REASON, toFindingsLogShape } from "@dev-loops/core/loop/gate-fanin";
import { initGitFixture, runGitFixture, runNode as runNodeHelper, seedFaninProvenance } from "../_helpers.mjs";

const writeGateFindingsLogScript = path.resolve("scripts/github/write-gate-findings-log.mjs");
const emitFanoutDispatchScript = path.resolve("scripts/github/emit-fanout-dispatch.mjs");

// #1592: several fixtures below deliberately keep pre-rename severity
// spellings ("must-fix"/"worth-fixing-now"/"nice-to-have") as INPUT — this is
// intentional backward-compat coverage (normalizeSeverity normalizes them on
// read), not stale fixture drift; do not mass-rewrite them to the canonical
// spelling.
// A repo config with a fully controlled, minimal angle contract (independent
// of the shipped extension defaults) so mandatory-angle / pool assertions
// below are exact.
const ANGLE_CONTRACT_DEVLOOPS = [
  "version: 1",
  "gates:",
  "  draft:",
  "    angles:",
  "      - scope",
  "      - coverage",
  "      - name: pr-description",
  "        mandatory: true",
  // The shipped extension-defaults.yaml also configures a mandatory
  // "holistic" angle in both gates, merged by name (D3) — disable it here so
  // this fixture's minimal, fully controlled angle contract stays exact.
  "      - name: holistic",
  "        enabled: false",
  "  preApproval:",
  "    angles:",
  "      - dry",
  "      - kiss",
  "      - name: pr-checklist",
  "        mandatory: true",
  "      - name: holistic",
  "        enabled: false",
  "",
].join("\n");

async function withAngleContractRepo(fn, { rejectForeignAngles } = {}) {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "gate-findings-angle-contract-"));
  try {
    const devloops = rejectForeignAngles === false
      ? `${ANGLE_CONTRACT_DEVLOOPS}  rejectForeignAngles: false\n`
      : ANGLE_CONTRACT_DEVLOOPS;
    await writeFile(path.join(repoRoot, ".devloops"), devloops, "utf8");
    return await fn(repoRoot);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
}

test("parseWriteGateFindingsLogCliArgs parses all required args", () => {
  const result = parseWriteGateFindingsLogCliArgs([
    "--repo", "owner/repo",
    "--pr", "42",
    "--gate", "draft_gate",
    "--head-sha", "abc1234567890abcdef000000000000000000000",
    "--verdict", "findings_present",
    "--findings", '[{"severity":"must-fix","angle":"scope","summary":"bad scope"}]',
  ]);
  assert.deepEqual(result, {
    repo: "owner/repo",
    pr: 42,
    gate: "draft_gate",
    headSha: "abc1234567890abcdef000000000000000000000",
    verdict: "findings_present",
    findings: '[{"severity":"must-fix","angle":"scope","summary":"bad scope"}]',
    findingsFile: undefined,
    fullLabel: false,
    executionMode: undefined,
    // default left undefined so writeGateFindingsLog anchors the ledger
    // at the MAIN worktree tmp; an explicit --tmp-root still overrides.
    tmpRoot: undefined,
    contextTmpRoot: undefined,
    specAuthority: undefined,
  });
});

test("parseWriteGateFindingsLogCliArgs parses --rejudge-same-round and defaults it to unset", () => {
  const argv = ["--repo", "owner/repo", "--pr", "42", "--gate", "draft_gate", "--head-sha", "abc1234567890abcdef000000000000000000000", "--verdict", "clean", "--findings", "[]"];
  assert.equal(parseWriteGateFindingsLogCliArgs([...argv, "--rejudge-same-round"]).rejudgeSameRound, true);
  assert.equal(parseWriteGateFindingsLogCliArgs(argv).rejudgeSameRound, undefined);
});

test("parseWriteGateFindingsLogCliArgs refuses --judge-verdict and --spec-authority with --rejudge-same-round", () => {
  const argv = ["--repo", "owner/repo", "--pr", "42", "--gate", "draft_gate", "--head-sha", "abc1234567890abcdef000000000000000000000", "--verdict", "clean", "--findings", "[]", "--rejudge-same-round"];
  for (const extra of [["--judge-verdict", "j.json"], ["--spec-authority", "s.json"]]) {
    assert.throws(() => parseWriteGateFindingsLogCliArgs([...argv, ...extra]), /rejudge-input-unsupported/);
  }
});

test("write-gate-findings-log CLI refuses --provenance and --emit-plan as unknown arguments and writes no log (issue 2526)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-removed-flags-"));
  try {
    const headSha = "abc1234567890abcdef000000000000000000000";
    const logPath = path.resolve(tmpDir, buildLogPath({ repo: "owner/repo", pr: 42, gate: "draft_gate", headSha, tmpRoot: tmpDir }));
    for (const [flag, value] of [["--provenance", JSON.stringify({ distinctReviewers: 1, perAngle: [{ angle: "scope", reviewer: "r" }] })], ["--emit-plan", path.join(tmpDir, "plan.json")]]) {
      const result = await runNodeHelper(writeGateFindingsLogScript, [
        "--repo", "owner/repo", "--pr", "42", "--gate", "draft_gate", "--head-sha", headSha, "--verdict", "clean",
        "--findings", "[]", "--tmp-root", tmpDir, "--context-tmp-root", tmpDir, flag, value,
      ], { cwd: tmpDir });
      assert.equal(result.code, 1, flag);
      assert.match(result.stderr, new RegExp(`Unknown argument: ${flag}`));
      assert.equal(existsSync(logPath), false, flag);
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("carry-forward uses the real emitter's pending plan for fresh-only provenance", async () => {
  await withAngleContractRepo(async (repoRoot) => {
    // Keep each angle in its own legitimate base unit so carrying coverage
    // removes exactly that unit from the pending plan.
    await writeFile(path.join(repoRoot, ".devloops"), `${ANGLE_CONTRACT_DEVLOOPS}  fanout:\n    groups:\n      - name: scope\n        angles: [scope]\n      - name: coverage\n        angles: [coverage]\n      - name: pr-description\n        angles: [pr-description]\n`, "utf8");
    const headSha = "abc1234567890abcdef000000000000000000000";
    const tmpRoot = path.join(repoRoot, "tmp");
    const contextDir = path.join(tmpRoot, "gate-context", "owner-repo", "pr-42");
    await mkdir(contextDir, { recursive: true });
    await writeFile(path.join(contextDir, `draft_gate-${headSha}.briefing-prefix.txt`), "# prefix\n", "utf8");
    await writeFile(path.join(contextDir, `draft_gate-${headSha}.briefing-volatile.txt`), "# volatile\n", "utf8");
    await writeFile(path.join(contextDir, `draft_gate-${headSha}.json`), JSON.stringify({
      fanout: {
        groups: [
          { name: "scope", angles: ["scope"] },
          { name: "coverage", angles: ["coverage"] },
          { name: "pr-description", angles: ["pr-description"] },
        ],
        pendingGroups: [
          { name: "scope", angles: ["scope"] },
          { name: "pr-description", angles: ["pr-description"] },
        ],
      },
    }), "utf8");
    const ciFile = path.join(repoRoot, "green-ci.json");
    await writeFile(ciFile, JSON.stringify({ ok: true, status: "success", settled: true, ciStatus: "success", headSha }), "utf8");
    const emitted = await runNodeHelper(emitFanoutDispatchScript, [
      "--repo", "owner/repo",
      "--pr", "42",
      "--gate", "draft_gate",
      "--head-sha", headSha,
      "--pending",
      "--ci-file", ciFile,
    ], { cwd: repoRoot });
    assert.equal(emitted.code, 0, emitted.stderr);
    const planPath = path.join(contextDir, `draft_gate-${headSha}.emit-plan.json`);
    assert.deepEqual(JSON.parse(await readFile(planPath, "utf8")).units.map((unit) => unit.angles), [["scope"], ["pr-description"]]);
    await writeFile(path.join(contextDir, `draft_gate-${headSha}.fanin-ledger.json`), JSON.stringify({
      overallVerdict: "clean",
      findings: [],
      provenance: {
        distinctReviewers: 2,
        perAngle: [
          { angle: "scope", reviewer: "review-a" },
          { angle: "pr-description", reviewer: "review-b" },
          { angle: "coverage", reviewer: "review-c", carriedFromHead: "b".repeat(40) },
        ],
      },
    }), "utf8");
    const result = await writeGateFindingsLog({
      repo: "owner/repo",
      pr: 42,
      gate: "draft_gate",
      headSha,
      findings: "[]",
      tmpRoot,
    }, { repoRoot });
    assert.equal(result.ok, true);
    assert.equal(result.log.provenance.perAngle.length, 3);
  });
});

test("verifyEmitPlanProvenance rejects fresh-angle drift instead of treating the plan as provenance", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "gate-findings-emit-plan-"));
  try {
    const headSha = "abc1234567890abcdef000000000000000000000";
    const planPath = path.join(repoRoot, "draft.emit-plan.json");
    await writeFile(planPath, JSON.stringify({
      ok: true,
      repo: "owner/repo",
      pr: 42,
      gate: "draft_gate",
      headSha,
      count: 1,
      units: [{ angles: ["scope"], group: null }],
    }), "utf8");
    await assert.rejects(
      () => verifyEmitPlanProvenance(planPath, {
        distinctReviewers: 1,
        perAngle: [{ angle: "coverage", reviewer: "review-a" }],
      }, { repo: "owner/repo", pr: 42, gate: "draft_gate", headSha }, { repoRoot }),
      /does not correspond to the emit plan fresh angles \(missing: scope; extra: coverage\)/,
    );
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("verifyEmitPlanProvenance rejects multiple reviewer identities for one emitted group", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "gate-findings-emit-group-"));
  try {
    const headSha = "abc1234567890abcdef000000000000000000000";
    const planPath = path.join(repoRoot, "draft.emit-plan.json");
    await writeFile(planPath, JSON.stringify({
      ok: true,
      repo: "owner/repo",
      pr: 42,
      gate: "draft_gate",
      headSha,
      count: 1,
      units: [{ angles: ["scope", "pr-description"], group: "process" }],
    }), "utf8");
    await assert.rejects(
      () => verifyEmitPlanProvenance(planPath, {
        distinctReviewers: 2,
        perAngle: [
          { angle: "scope", reviewer: "review-a", group: "process" },
          { angle: "pr-description", reviewer: "review-b", group: "process" },
        ],
      }, { repo: "owner/repo", pr: 42, gate: "draft_gate", headSha }, { repoRoot }),
      /multiple reviewer identities for the emit plan unit 0/,
    );
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("verifyEmitPlanProvenance accepts a unit-bound-1 split whose first singleton has no predecessor", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "gate-findings-emit-bound1-"));
  try {
    const headSha = "abc1234567890abcdef000000000000000000000";
    const planPath = path.join(repoRoot, "draft.emit-plan.json");
    await writeFile(planPath, JSON.stringify({
      ok: true,
      repo: "owner/repo",
      pr: 42,
      gate: "draft_gate",
      headSha,
      unitBound: 1,
      count: 2,
      units: [{ angles: ["scope"], group: "process" }, { angles: ["pr-description"], group: "process" }],
    }), "utf8");
    await verifyEmitPlanProvenance(planPath, {
      distinctReviewers: 2,
      perAngle: [
        { angle: "scope", reviewer: "review-a", group: "process" },
        { angle: "pr-description", reviewer: "review-b", group: "process" },
      ],
    }, { repo: "owner/repo", pr: 42, gate: "draft_gate", headSha }, { repoRoot });
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("parseWriteGateFindingsLogCliArgs accepts distinct custom ledger and context tmp roots", () => {
  const result = parseWriteGateFindingsLogCliArgs([
    "--repo", "owner/repo",
    "--pr", "1",
    "--gate", "pre_approval_gate",
    "--head-sha", "deadbeef12345678900000000000000000000000",
    "--verdict", "clean",
    "--findings", "[]",
    "--tmp-root", "custom-ledger-tmp",
    "--context-tmp-root", "custom-context-tmp",
  ]);
  assert.equal(result.tmpRoot, "custom-ledger-tmp");
  assert.equal(result.contextTmpRoot, "custom-context-tmp");
});

test("parseWriteGateFindingsLogCliArgs rejects invalid gate", () => {
  assert.throws(() => {
    parseWriteGateFindingsLogCliArgs([
      "--repo", "a/b", "--pr", "1", "--gate", "bad_gate",
      "--head-sha", "abc1234500000000000000000000000000000000", "--verdict", "clean", "--findings", "[]",
    ]);
  }, /gate/);
});

test("parseWriteGateFindingsLogCliArgs rejects invalid verdict", () => {
  assert.throws(() => {
    parseWriteGateFindingsLogCliArgs([
      "--repo", "a/b", "--pr", "1", "--gate", "draft_gate",
      "--head-sha", "abc1234500000000000000000000000000000000", "--verdict", "invalid", "--findings", "[]",
    ]);
  }, /verdict/);
});

test("writeGateFindingsLog records the context's pr-body digest in the ledger and omits it when no context exists", async () => {
  await withAngleContractRepo(async (repoRoot) => {
    const headSha = "abc1234567890abcdef000000000000000000000";
    const tmpRoot = path.join(repoRoot, "tmp");
    const args = { repo: "owner/repo", pr: 42, gate: "draft_gate", headSha, verdict: "clean", findings: "[]", tmpRoot };
    assert.equal((await writeGateFindingsLog(args, { repoRoot })).log.prBodySha256, undefined);
    const contextDir = path.join(tmpRoot, "gate-context", "owner-repo", "pr-42");
    await mkdir(contextDir, { recursive: true });
    const digest = "c".repeat(64);
    await writeFile(path.join(contextDir, `draft_gate-${headSha}.json`), JSON.stringify({ requiredReads: [{ kind: "pr-body", sha256: digest }] }), "utf8");
    assert.equal((await writeGateFindingsLog(args, { repoRoot })).log.prBodySha256, digest);
  });
});

test("parseWriteGateFindingsLogCliArgs rejects invalid head SHA", () => {
  assert.throws(() => {
    parseWriteGateFindingsLogCliArgs([
      "--repo", "a/b", "--pr", "1", "--gate", "draft_gate",
      "--head-sha", "short", "--verdict", "clean", "--findings", "[]",
    ]);
  }, /hex/);
});

test("writeGateFindingsLog rejects non-array findings JSON", async () => {
  await assert.rejects(async () => {
    await writeGateFindingsLog({
      repo: "a/b",
      pr: 1,
      gate: "draft_gate",
      headSha: "abc1234500000000000000000000000000000000",
      verdict: "clean",
      findings: '{"not":"array"}',
    });
  }, /array/);
});

test("writeGateFindingsLog fails closed on a malformed fingerprint shape", async () => {
  await assert.rejects(async () => {
    await writeGateFindingsLog({
      repo: "a/b",
      pr: 1,
      gate: "draft_gate",
      headSha: "abc1234500000000000000000000000000000000",
      verdict: "findings_present",
      findings: JSON.stringify([{ severity: "low", angle: "scope", summary: "x", fingerprint: "not-16-hex" }]),
    });
  }, /fingerprint must be a 16-char lowercase hex string/);
});

test("writeGateFindingsLog accepts a valid 16-hex fingerprint", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wgfl-fp-"));
  try {
    const result = await writeGateFindingsLog({
      repo: "a/b",
      pr: 1,
      gate: "review",
      executionMode: "fanout_fanin",
      headSha: "abc1234500000000000000000000000000000000",
      verdict: "findings_present",
      findings: JSON.stringify([{ severity: "low", angle: "scope", summary: "x", fingerprint: "0123456789abcdef" }]),
      tmpRoot: dir,
    });
    const written = JSON.parse(await readFile(result.path, "utf8"));
    assert.equal(written.findings[0].fingerprint, "0123456789abcdef");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog stamps a zero-finding unjudged draft_gate write completed and counts it as a round", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wgfl-zero-completed-"));
  try {
    const headSha = "abc1234500000000000000000000000000000000";
    const result = await writeGateFindingsLog({ repo: "a/b", pr: 1, gate: "draft_gate", headSha, verdict: "clean", findings: JSON.stringify([]), tmpRoot: dir });
    assert.equal(JSON.parse(await readFile(result.path, "utf8")).roundIdentity.completed, true);
    assert.equal(await countCompletedRounds({ repo: "a/b", pr: 1, gate: "draft_gate", headSha, tmpRoot: dir }, { repoRoot: process.cwd(), includeLiveCurrentHead: true }), 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog keeps priorItems of an inline lifecycle-gate round only when addressed or not_addressed with evidence", async () => {
  await withAngleContractRepo(async (dir) => {
    const priorItems = [
      { id: "T1", status: "addressed", evidence: "guard added" },
      { id: "T2", status: "not_addressed", evidence: "still unguarded" },
      { id: "T3", status: "unknown", evidence: "x" },
      { id: "T4", status: "not_checked", evidence: "x" },
      { id: "T5", status: "addressed" },
    ];
    const cases = [
      { gate: "draft_gate", executionMode: "inline_single_agent", kept: ["T1", "T2"] },
      { gate: "pre_approval_gate", executionMode: "inline_single_agent", kept: ["T1", "T2"] },
      { gate: "draft_gate", executionMode: "fanout_fanin", kept: [] },
    ];
    for (const [index, { gate, executionMode, kept }] of cases.entries()) {
      const options = { repo: "a/b", pr: index + 1, gate, headSha: "abc1234500000000000000000000000000000000", verdict: "clean", findings: JSON.stringify({ findings: [], priorItems }), tmpRoot: dir, contextTmpRoot: dir };
      const result = await writeGateFindingsLog(executionMode === "fanout_fanin"
        ? await seedFaninProvenance({ ...options, provenance: { distinctReviewers: 1, perAngle: [{ angle: "pr-description", reviewer: "review-a" }] } }, { repoRoot: dir })
        : { ...options, executionMode }, { repoRoot: dir });
      assert.equal(result.log.executionMode, executionMode);
      assert.deepEqual((result.log.priorItems ?? []).map((item) => item.id), kept, `${gate} ${executionMode}`);
    }
  });
});

test("writeGateFindingsLog retains a finished clean same-head ledger with zero findings", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wgfl-retain-clean-"));
  try {
    const write = () => writeGateFindingsLog({
      repo: "a/b", pr: 1, gate: "draft_gate", headSha: "abc1234500000000000000000000000000000000",
      verdict: "clean", findings: JSON.stringify([]), tmpRoot: dir,
    });
    const first = await write();
    assert.equal(first.retainedRound, undefined);
    const second = await write();
    assert.equal(second.retainedRound, first.path.replace(/\.json$/, ".round-1.json"));
    assert.deepEqual(JSON.parse(await readSealed(second.retainedRound)).findings, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog retains every existing same-head ledger at a numbered sibling, with its seal", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wgfl-retain-"));
  try {
    const write = (summary, verdict = "clean") => writeGateFindingsLog({
      repo: "a/b", pr: 1, gate: "draft_gate", headSha: "abc1234500000000000000000000000000000000",
      verdict,
      findings: JSON.stringify([{ severity: "low", angle: "scope", summary, ...(verdict === "clean" ? { judgeDisposition: "reject" } : {}) }]),
      tmpRoot: dir,
    });
    const first = await write("one");
    assert.equal(first.retainedRound, undefined);
    const second = await write("two");
    assert.equal(second.retainedRound, first.path.replace(/\.json$/, ".round-1.json"));
    assert.ok(existsSync(`${second.retainedRound}.seal`), "the seal moves with the retained ledger");
    const third = await write("three");
    assert.equal(third.retainedRound, first.path.replace(/\.json$/, ".round-2.json"));
    assert.equal(JSON.parse(await readSealed(second.retainedRound)).findings[0].summary, "one");
    assert.equal(JSON.parse(await readSealed(third.retainedRound)).findings[0].summary, "two");
    assert.equal(JSON.parse(await readFile(third.path, "utf8")).findings[0].summary, "three");
    // A judged live ledger is retained even when the new write is unjudged.
    const unjudged = await write("four", "findings_present");
    assert.equal(unjudged.retainedRound, first.path.replace(/\.json$/, ".round-3.json"));
    // A no-plan write carries no identity, so an unjudged live ledger (no judgeDisposition on any finding) stays an in-round rewrite: replaced, not retained.
    const rewrite = await write("five", "findings_present");
    assert.equal(rewrite.retainedRound, undefined, "an unjudged live ledger is not retained");
    assert.equal(existsSync(first.path.replace(/\.json$/, ".round-4.json")), false);
    assert.equal(JSON.parse(await readFile(rewrite.path, "utf8")).findings[0].summary, "five");
    assert.deepEqual(JSON.parse(await readFile(rewrite.path, "utf8")).roundIdentity, { roundId: null, judgeExecution: null, completed: false });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog numbers retained rounds from /\\.round-(\\d+)\\.json$/ and ignores other siblings", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wgfl-retain-sib-"));
  try {
    const write = (summary) => writeGateFindingsLog({
      repo: "a/b", pr: 1, gate: "draft_gate", headSha: "abc1234500000000000000000000000000000000",
      verdict: "clean", findings: JSON.stringify([{ severity: "low", angle: "scope", summary, judgeDisposition: "reject" }]), tmpRoot: dir,
    });
    const first = await write("one");
    await writeFile(first.path.replace(/\.json$/, ".round-1e20.json"), "{}", "utf8");
    await writeFile(first.path.replace(/\.json$/, ".round-x.json"), "{}", "utf8");
    const second = await write("two");
    assert.equal(second.retainedRound, first.path.replace(/\.json$/, ".round-1.json"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog retains a legacy unsealed finished ledger without a seal sidecar", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wgfl-retain-legacy-"));
  try {
    const args = (summary) => ({ repo: "a/b", pr: 1, gate: "draft_gate", headSha: "abc1234500000000000000000000000000000000", verdict: "clean", findings: JSON.stringify([{ severity: "low", angle: "scope", summary, judgeDisposition: "reject" }]), tmpRoot: dir });
    const first = await writeGateFindingsLog(args("one"));
    await rm(`${first.path}.seal`, { force: true });
    const second = await writeGateFindingsLog(args("two"));
    assert.equal(second.retainedRound, first.path.replace(/\.json$/, ".round-1.json"), "a missing seal reads as legacy and is retained");
    assert.equal(existsSync(`${second.retainedRound}.seal`), false, "no seal is invented");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

const RETAIN_ARGS = { repo: "a/b", pr: 1, gate: "draft_gate", headSha: "abc1234500000000000000000000000000000000", verdict: "clean" };

test("writeGateFindingsLog refuses a tampered live ledger with OUT_OF_BAND_WRITE and retains nothing", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wgfl-retain-tamper-"));
  try {
    const write = (summary) => writeGateFindingsLog({ ...RETAIN_ARGS, findings: JSON.stringify([{ severity: "low", angle: "scope", summary, judgeDisposition: "reject" }]), tmpRoot: dir });
    const first = await write("one");
    await writeFile(first.path, `${await readFile(first.path, "utf8")} `, "utf8");
    await assert.rejects(() => write("two"), (err) => err?.code === "gate_artifact_out_of_band_write");
    assert.equal(existsSync(first.path.replace(/\.json$/, ".round-1.json")), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("claimRetainedRound refuses with EEXIST on a taken retained name and changes nothing", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wgfl-retain-exclusive-"));
  try {
    const first = await writeGateFindingsLog({ ...RETAIN_ARGS, findings: JSON.stringify([{ severity: "low", angle: "scope", summary: "one", judgeDisposition: "reject" }]), tmpRoot: dir });
    const taken = first.path.replace(/\.json$/, ".round-1.json");
    await writeFile(taken, "precreated", "utf8");
    const liveBytes = await readFile(first.path, "utf8");
    await assert.rejects(() => claimRetainedRound(first.path, taken), (err) => err?.code === "EEXIST");
    assert.equal(await readFile(taken, "utf8"), "precreated", "the pre-created round is untouched");
    assert.equal(await readFile(first.path, "utf8"), liveBytes, "the live ledger stays in place");
    assert.equal(existsSync(`${taken}.seal`), false, "the seal linked by the refused claim is dropped");
    // A taken round that has its own seal keeps it unchanged.
    await writeFile(`${taken}.seal`, "own-seal", "utf8");
    await assert.rejects(() => claimRetainedRound(first.path, taken), (err) => err?.code === "EEXIST");
    assert.equal(await readFile(`${taken}.seal`, "utf8"), "own-seal", "the taken round's own seal is unchanged");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("claimRetainedRound leaves the retained round on its own inode, so a rewrite of the live path never reaches it", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wgfl-retain-inode-"));
  try {
    const first = await writeGateFindingsLog({ ...RETAIN_ARGS, findings: JSON.stringify([{ severity: "low", angle: "scope", summary: "one", judgeDisposition: "reject" }]), tmpRoot: dir });
    const liveBytes = await readFile(first.path, "utf8");
    const liveIno = (await stat(first.path)).ino;
    const retained = first.path.replace(/\.json$/, ".round-1.json");
    await claimRetainedRound(first.path, retained);
    assert.equal(existsSync(first.path), false, "the live ledger is unlinked");
    assert.equal(existsSync(`${first.path}.seal`), false, "the live seal is unlinked");
    assert.notEqual((await stat(retained)).ino, liveIno, "the retained round does not share the live inode");
    await writeFile(first.path, "rewritten", "utf8");
    assert.equal(await readFile(retained, "utf8"), liveBytes, "a write to the live path leaves the retained round unchanged");
    assert.equal(JSON.parse(await readSealed(retained)).findings[0].summary, "one", "the retained round still reads sealed");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("isFindingsLogName accepts the live and retained round names and rejects sidecars", () => {
  const sha = "a".repeat(40);
  assert.equal(isFindingsLogName("draft_gate", `draft_gate-${sha}.json`), true);
  assert.equal(isFindingsLogName("draft_gate", `draft_gate-${sha}.round-2.json`), true);
  assert.equal(isFindingsLogName("draft_gate", `draft_gate-${sha}.act-list.json`), false);
  assert.equal(isFindingsLogName("draft_gate", `draft_gate-${sha}.judged-ledger.json`), false);
  assert.equal(isFindingsLogName("draft_gate", `draft_gate-${sha}.round-2.json.seal`), false);
});

test("writeGateFindingsLog keeps failOpen on a pre-judged --findings entry written without --judge-verdict (ADR 0191)", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wgfl-failopen-"));
  try {
    const result = await writeGateFindingsLog({
      repo: "a/b",
      pr: 1,
      gate: "draft_gate",
      headSha: "abc1234500000000000000000000000000000000",
      verdict: "findings_present",
      findings: JSON.stringify([{ severity: "medium", angle: "scope", summary: "x", judgeDisposition: "reject", judgeReason: "not reproducible", failOpen: true }]),
      tmpRoot: dir,
    });
    const written = JSON.parse(await readFile(result.path, "utf8"));
    assert.equal(written.findings[0].failOpen, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog rejects a defer judgeDisposition with no followUpDraft", async () => {
  await assert.rejects(async () => {
    await writeGateFindingsLog({
      repo: "a/b",
      pr: 1,
      gate: "draft_gate",
      headSha: "abc1234500000000000000000000000000000000",
      verdict: "findings_present",
      findings: JSON.stringify([{ severity: "low", angle: "scope", summary: "x", judgeDisposition: "defer" }]),
    });
  }, /\[0\]\.followUpDraft is required when judgeDisposition is "defer"/);
});

for (const severity of ["high", "nit"]) {
  test(`writeGateFindingsLog rejects a defer judgeDisposition on a ${severity} finding without --judge-verdict`, async () => {
    await assert.rejects(async () => {
      await writeGateFindingsLog({
        repo: "a/b",
        pr: 1,
        gate: "draft_gate",
        headSha: "abc1234500000000000000000000000000000000",
        verdict: "findings_present",
        findings: JSON.stringify([{ severity, angle: "scope", summary: "x", judgeDisposition: "defer", followUpDraft: { title: "t", body: "b" } }]),
      });
    }, /is never deferred \(GATE-EXEC-THREAD-DISPOSITION\)/);
  });
}

test("issue 3723: writeGateFindingsLog accepts a defer judgeDisposition on a question finding without --judge-verdict", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wgfl-defer-question-"));
  try {
    const result = await writeGateFindingsLog({
      repo: "a/b",
      pr: 1,
      gate: "draft_gate",
      headSha: "abc1234500000000000000000000000000000000",
      verdict: "findings_present",
      findings: JSON.stringify([{ severity: "question", angle: "scope", summary: "why", judgeDisposition: "defer", followUpDraft: { title: "t", body: "b" } }]),
      tmpRoot: dir,
    });
    assert.equal(JSON.parse(await readFile(result.path, "utf8")).findings[0].judgeDisposition, "defer");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog accepts a defer judgeDisposition carrying a followUpDraft", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wgfl-defer-draft-"));
  try {
    const result = await writeGateFindingsLog({
      repo: "a/b",
      pr: 1,
      gate: "draft_gate",
      headSha: "abc1234500000000000000000000000000000000",
      verdict: "findings_present",
      findings: JSON.stringify([{
        severity: "low",
        angle: "scope",
        summary: "x",
        judgeDisposition: "defer",
        followUpDraft: { title: "follow up", body: "details" },
      }]),
      tmpRoot: dir,
    });
    const written = JSON.parse(await readFile(result.path, "utf8"));
    assert.equal(written.findings[0].judgeDisposition, "defer");
    assert.deepEqual(written.findings[0].followUpDraft, { title: "follow up", body: "details" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("parseWriteGateFindingsLogCliArgs rejects missing required args", () => {
  assert.throws(() => {
    parseWriteGateFindingsLogCliArgs([
      "--repo", "a/b",
      "--pr", "1",
    ]);
  }, /Missing required/);
});

test("parseWriteGateFindingsLogCliArgs accepts --findings-file", () => {
  const result = parseWriteGateFindingsLogCliArgs([
    "--repo", "owner/repo",
    "--pr", "42",
    "--gate", "draft_gate",
    "--head-sha", "abc1234567890abcdef000000000000000000000",
    "--verdict", "clean",
    "--findings-file", "/tmp/findings.json",
  ]);
  assert.equal(result.findingsFile, "/tmp/findings.json");
  assert.equal(result.findings, undefined);
});

test("parseWriteGateFindingsLogCliArgs rejects --findings and --findings-file together", () => {
  assert.throws(() => {
    parseWriteGateFindingsLogCliArgs([
      "--repo", "a/b", "--pr", "1", "--gate", "draft_gate",
      "--head-sha", "abc1234500000000000000000000000000000000", "--verdict", "clean",
      "--findings", "[]", "--findings-file", "/tmp/findings.json",
    ]);
  }, /mutually exclusive/);
});

test("parseWriteGateFindingsLogCliArgs rejects when neither --findings nor --findings-file is given", () => {
  assert.throws(() => {
    parseWriteGateFindingsLogCliArgs([
      "--repo", "a/b", "--pr", "1", "--gate", "draft_gate",
      "--head-sha", "abc1234500000000000000000000000000000000", "--verdict", "clean",
    ]);
  }, /pass --findings <json> or --findings-file <path>/);
});

test("writeGateFindingsLog writes valid JSON log", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-test-"));
  try {
    const result = await writeGateFindingsLog({
      repo: "owner/repo",
      pr: 42,
      gate: "draft_gate",
      headSha: "abc1234567890abcdef000000000000000000000",
      verdict: "findings_present",
      findings: JSON.stringify([
        { severity: "must-fix", angle: "scope", summary: "Scope too broad", disposition: "accepted-for-fix", files: ["src/a.mjs"] },
        { severity: "worth-fixing-now", angle: "dry", summary: "DRY violation", disposition: "deferred" },
      ]),
      tmpRoot: tmpDir,
    });

    assert.equal(result.ok, true);
    assert.ok(result.path.includes("draft_gate-abc1234567890abcdef000000000000000000000.json"));

    const fullPath = path.join(tmpDir, "gate-findings", "owner-repo", "pr-42", "draft_gate-abc1234567890abcdef000000000000000000000.json");
    const raw = await readFile(fullPath, "utf8");
    const parsed = JSON.parse(raw);

    assert.equal(parsed.repo, "owner/repo");
    assert.equal(parsed.pr, 42);
    assert.equal(parsed.gate, "draft_gate");
    assert.equal(parsed.headSha, "abc1234567890abcdef000000000000000000000");
    assert.equal(parsed.verdict, "findings_present");
    assert.ok(parsed.loggedAt);
    assert.equal(parsed.findings.length, 2);
    assert.equal(parsed.findings[0].severity, "high"); // "must-fix" input normalizes to canonical "high"
    assert.equal(parsed.findings[0].angle, "scope");
    assert.deepEqual(parsed.findings[0].files, ["src/a.mjs"]);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog handles empty findings array", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-test-"));
  try {
    const result = await writeGateFindingsLog({
      repo: "owner/repo",
      pr: 1,
      gate: "pre_approval_gate",
      headSha: "deadbeef12345678900000000000000000000000",
      verdict: "clean",
      findings: "[]",
      tmpRoot: tmpDir,
    });

    assert.equal(result.ok, true);
    const fullPath = path.join(tmpDir, "gate-findings", "owner-repo", "pr-1", "pre_approval_gate-deadbeef12345678900000000000000000000000.json");
    const raw = await readFile(fullPath, "utf8");
    const parsed = JSON.parse(raw);
    assert.equal(parsed.findings.length, 0);
    assert.equal(parsed.verdict, "clean");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog rejects invalid severity", async () => {
  await assert.rejects(async () => {
    await writeGateFindingsLog({
      repo: "a/b",
      pr: 1,
      gate: "draft_gate",
      headSha: "abc1234500000000000000000000000000000000",
      verdict: "clean",
      findings: JSON.stringify([{ severity: "bad-sev", angle: "scope", summary: "x" }]),
    });
  }, /severity/);
});

test("writeGateFindingsLog rejects finding without angle", async () => {
  await assert.rejects(async () => {
    await writeGateFindingsLog({
      repo: "a/b",
      pr: 1,
      gate: "draft_gate",
      headSha: "abc1234500000000000000000000000000000000",
      verdict: "clean",
      findings: JSON.stringify([{ severity: "must-fix", summary: "x" }]),
    });
  }, /angle/);
});

test("writeGateFindingsLog rejects finding without summary", async () => {
  await assert.rejects(async () => {
    await writeGateFindingsLog({
      repo: "a/b",
      pr: 1,
      gate: "draft_gate",
      headSha: "abc1234500000000000000000000000000000000",
      verdict: "clean",
      findings: JSON.stringify([{ severity: "must-fix", angle: "scope" }]),
    });
  }, /summary/);
});

test("writeGateFindingsLog includes disposition when present", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-test-"));
  try {
    await writeGateFindingsLog({
      repo: "owner/repo",
      pr: 99,
      gate: "pre_approval_gate",
      headSha: "ccccccccccccccccc00000000000000000000000",
      verdict: "findings_present",
      findings: JSON.stringify([
        { severity: "must-fix", angle: "scope", summary: "Must fix", disposition: "accepted-for-fix" },
        { severity: "worth-fixing-now", angle: "dry", summary: "DRY", disposition: "deferred" },
        { severity: "nice-to-have", angle: "naming", summary: "Style", disposition: "disputed" },
      ]),
      tmpRoot: tmpDir,
    });

    const fullPath = path.join(tmpDir, "gate-findings", "owner-repo", "pr-99", "pre_approval_gate-ccccccccccccccccc00000000000000000000000.json");
    const raw = await readFile(fullPath, "utf8");
    const parsed = JSON.parse(raw);
    assert.equal(parsed.findings[0].disposition, "accepted-for-fix");
    assert.equal(parsed.findings[1].disposition, "deferred");
    assert.equal(parsed.findings[2].disposition, "disputed");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog rejects invalid disposition", async () => {
  await assert.rejects(async () => {
    await writeGateFindingsLog({
      repo: "a/b",
      pr: 1,
      gate: "draft_gate",
      headSha: "abc1234500000000000000000000000000000000",
      verdict: "clean",
      findings: JSON.stringify([{ severity: "must-fix", angle: "scope", summary: "x", disposition: "bad" }]),
    });
  }, /disposition/);
});

// #1846: operatorVisible is the explicit operator-visibility signal a "low"
// finding's own producer attaches — optional, boolean-only, carried through
// to the ledger entry unchanged.
test("writeGateFindingsLog carries operatorVisible: true through to the ledger entry", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-test-"));
  try {
    await writeGateFindingsLog({
      repo: "owner/repo",
      pr: 99,
      gate: "pre_approval_gate",
      headSha: "ccccccccccccccccc00000000000000000000000",
      verdict: "findings_present",
      findings: JSON.stringify([
        { severity: "low", angle: "correctness", summary: "wrong guidance", operatorVisible: true },
        { severity: "low", angle: "naming", summary: "unused local", operatorVisible: false },
      ]),
      tmpRoot: tmpDir,
    });

    const fullPath = path.join(tmpDir, "gate-findings", "owner-repo", "pr-99", "pre_approval_gate-ccccccccccccccccc00000000000000000000000.json");
    const parsed = JSON.parse(await readFile(fullPath, "utf8"));
    assert.equal(parsed.findings[0].operatorVisible, true);
    assert.equal(parsed.findings[1].operatorVisible, false);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog omits operatorVisible when absent from the input finding", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-test-"));
  try {
    await writeGateFindingsLog({
      repo: "owner/repo",
      pr: 99,
      gate: "pre_approval_gate",
      headSha: "ccccccccccccccccc00000000000000000000000",
      verdict: "findings_present",
      findings: JSON.stringify([{ severity: "low", angle: "naming", summary: "unused local" }]),
      tmpRoot: tmpDir,
    });

    const fullPath = path.join(tmpDir, "gate-findings", "owner-repo", "pr-99", "pre_approval_gate-ccccccccccccccccc00000000000000000000000.json");
    const parsed = JSON.parse(await readFile(fullPath, "utf8"));
    assert.equal("operatorVisible" in parsed.findings[0], false);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog rejects a non-boolean operatorVisible", async () => {
  await assert.rejects(async () => {
    await writeGateFindingsLog({
      repo: "a/b",
      pr: 1,
      gate: "draft_gate",
      headSha: "abc1234500000000000000000000000000000000",
      verdict: "clean",
      findings: JSON.stringify([{ severity: "low", angle: "naming", summary: "x", operatorVisible: "true" }]),
    });
  }, /operatorVisible must be a boolean/);
});

test("writeGateFindingsLog fails closed on operatorVisible set for a non-'low' severity (accepted-but-ignored is loose; #1853 hygiene)", async () => {
  await assert.rejects(async () => {
    await writeGateFindingsLog({
      repo: "a/b",
      pr: 1,
      gate: "draft_gate",
      headSha: "abc1234500000000000000000000000000000000",
      verdict: "findings_present",
      findings: JSON.stringify([{ severity: "medium", angle: "naming", summary: "x", operatorVisible: true }]),
    });
  }, /operatorVisible is only meaningful for a "low" finding/);
});

test("writeGateFindingsLog fails closed on operatorVisible: false for a non-'low' severity too (the key's mere presence is the signal, not just true)", async () => {
  await assert.rejects(async () => {
    await writeGateFindingsLog({
      repo: "a/b",
      pr: 1,
      gate: "draft_gate",
      headSha: "abc1234500000000000000000000000000000000",
      verdict: "findings_present",
      findings: JSON.stringify([{ severity: "nit", angle: "naming", summary: "x", operatorVisible: false }]),
    });
  }, /operatorVisible is only meaningful for a "low" finding/);
});

test("writeGateFindingsLog rejects malformed repo format in buildLogPath", async () => {
  await assert.rejects(async () => {
    await writeGateFindingsLog({
      repo: "no-slash",
      pr: 1,
      gate: "draft_gate",
      headSha: "abc1234500000000000000000000000000000000",
      verdict: "clean",
      findings: "[]",
    });
  }, /owner\/name format/);
});

// Regression coverage for the renderer-security finding on
// scripts/github/_gate-artifact-paths.mjs: buildLogPath interpolated `gate` and
// `headSha` raw while its sibling buildGateArtifactPath validated them through
// validatePathSegments, so a `../../..` gate (or a `/`-bearing headSha) escaped
// the intended tmp/gate-findings/<repo>/pr-<N>/ directory. Both builders in the
// leaf module must reject the same traversal inputs, while a legitimate
// gate/headSha still builds the expected path.
test("buildLogPath and buildGateArtifactPath reject the same unsafe gate/headSha segments", () => {
  const repo = "owner/repo";
  const pr = 42;
  const headSha = "945391c0abcdef1234567890abcdef1234567890";

  // An escaping gate is REFUSED by buildLogPath, never interpolated.
  assert.throws(() => buildLogPath({ repo, pr, gate: "../../..", headSha, tmpRoot: "tmp" }), /gate.*unsafe/);
  assert.throws(() => buildLogPath({ repo, pr, gate: "draft_gate/../..", headSha, tmpRoot: "tmp" }), /gate.*unsafe/);
  assert.throws(() => buildLogPath({ repo, pr, gate: "..", headSha, tmpRoot: "tmp" }), /gate.*unsafe/);
  // A `/`-bearing headSha is REFUSED too.
  assert.throws(() => buildLogPath({ repo, pr, gate: "draft_gate", headSha: "../../etc/passwd", tmpRoot: "tmp" }), /head-sha.*unsafe/);

  // The sibling builder refuses the same traversal inputs identically.
  assert.throws(() => buildGateArtifactPath({ repo, pr, gate: "../../..", headSha, tmpRoot: "tmp" }), /gate.*unsafe/);
  assert.throws(() => buildGateArtifactPath({ repo, pr, gate: "draft_gate", headSha: "../../etc/passwd", tmpRoot: "tmp" }), /head-sha.*unsafe/);

  // A safe non-GATE_NAMES pseudo-gate still resolves (the fixer-disposition
  // ledger keys buildLogPath on it), and a legitimate gate/headSha builds the
  // expected path.
  assert.equal(
    buildLogPath({ repo, pr, gate: "fixer-disposition", headSha, tmpRoot: "tmp" }),
    path.join("tmp", "gate-findings", "owner-repo", "pr-42", `fixer-disposition-${headSha}.json`),
  );
  assert.equal(
    buildLogPath({ repo, pr, gate: "draft_gate", headSha, tmpRoot: "tmp" }),
    path.join("tmp", "gate-findings", "owner-repo", "pr-42", `draft_gate-${headSha}.json`),
  );
});

test("writeGateFindingsLog includes resolvedIn when present", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-test-"));
  try {
    await writeGateFindingsLog({
      repo: "owner/repo",
      pr: 99,
      gate: "pre_approval_gate",
      headSha: "ccccccccccccccccc00000000000000000000000",
      verdict: "clean",
      findings: JSON.stringify([
        { severity: "must-fix", angle: "scope", summary: "Fixed", resolvedIn: "bbbbbbbbbbbbbbb" },
      ]),
      tmpRoot: tmpDir,
    });

    const fullPath = path.join(tmpDir, "gate-findings", "owner-repo", "pr-99", "pre_approval_gate-ccccccccccccccccc00000000000000000000000.json");
    const raw = await readFile(fullPath, "utf8");
    const parsed = JSON.parse(raw);
    assert.equal(parsed.findings[0].resolvedIn, "bbbbbbbbbbbbbbb");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog accepts operator_acknowledged disposition", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-test-"));
  try {
    await writeGateFindingsLog({
      repo: "owner/repo",
      pr: 99,
      gate: "pre_approval_gate",
      headSha: "dddddddddddddddd000000000000000000000000",
      verdict: "findings_present",
      findings: JSON.stringify([
        { severity: "must-fix", angle: "scope", summary: "Ack", disposition: "operator_acknowledged" },
      ]),
      tmpRoot: tmpDir,
    });

    const fullPath = path.join(tmpDir, "gate-findings", "owner-repo", "pr-99", "pre_approval_gate-dddddddddddddddd000000000000000000000000.json");
    const raw = await readFile(fullPath, "utf8");
    const parsed = JSON.parse(raw);
    assert.equal(parsed.findings[0].disposition, "operator_acknowledged");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
test("writeGateFindingsLog rejects invalid resolvedIn (not a hex SHA)", async () => {
  await assert.rejects(async () => {
    await writeGateFindingsLog({
      repo: "a/b",
      pr: 1,
      gate: "draft_gate",
      headSha: "abc1234500000000000000000000000000000000",
      verdict: "clean",
      findings: JSON.stringify([{ severity: "must-fix", angle: "scope", summary: "x", resolvedIn: "not-a-sha" }]),
    });
  }, /resolvedIn must be a 7-64 char hex SHA/);
});

test("writeGateFindingsLog rejects repo with dot segment", async () => {
  await assert.rejects(async () => {
    await writeGateFindingsLog({
      repo: "./repo",
      pr: 1,
      gate: "draft_gate",
      headSha: "abc1234500000000000000000000000000000000",
      verdict: "clean",
      findings: "[]",
    });
  }, /is unsafe/);
});

test("writeGateFindingsLog rejects repo with double-dot segment", async () => {
  await assert.rejects(async () => {
    await writeGateFindingsLog({
      repo: "owner/..",
      pr: 1,
      gate: "draft_gate",
      headSha: "abc1234500000000000000000000000000000000",
      verdict: "clean",
      findings: "[]",
    });
  }, /is unsafe/);
});

test("writeGateFindingsLog rejects repo with whitespace in segment", async () => {
  await assert.rejects(async () => {
    await writeGateFindingsLog({
      repo: "owner/repo name",
      pr: 1,
      gate: "draft_gate",
      headSha: "abc1234500000000000000000000000000000000",
      verdict: "clean",
      findings: "[]",
    });
  }, /is unsafe/);
});

test("writeGateFindingsLog rejects repo with backslash in segment", async () => {
  await assert.rejects(async () => {
    await writeGateFindingsLog({
      repo: "owner/re\\po",
      pr: 1,
      gate: "draft_gate",
      headSha: "abc1234500000000000000000000000000000000",
      verdict: "clean",
      findings: "[]",
    });
  }, /is unsafe/);
});

test("writeGateFindingsLog rejects empty-string disposition", async () => {
  await assert.rejects(async () => {
    await writeGateFindingsLog({
      repo: "a/b",
      pr: 1,
      gate: "draft_gate",
      headSha: "abc1234500000000000000000000000000000000",
      verdict: "clean",
      findings: JSON.stringify([{ severity: "must-fix", angle: "scope", summary: "x", disposition: "" }]),
    });
  }, /disposition must be a non-empty string/);
});

test("writeGateFindingsLog rejects empty-string resolvedIn", async () => {
  await assert.rejects(async () => {
    await writeGateFindingsLog({
      repo: "a/b",
      pr: 1,
      gate: "draft_gate",
      headSha: "abc1234500000000000000000000000000000000",
      verdict: "clean",
      findings: JSON.stringify([{ severity: "must-fix", angle: "scope", summary: "x", resolvedIn: "" }]),
    });
  }, /resolvedIn must be a non-empty string/);
});

test("writeGateFindingsLog rejects a followUpDraft with an empty title", async () => {
  await assert.rejects(async () => {
    await writeGateFindingsLog({
      repo: "a/b",
      pr: 1,
      gate: "draft_gate",
      headSha: "abc1234500000000000000000000000000000000",
      verdict: "clean",
      findings: JSON.stringify([
        { severity: "low", angle: "docs", summary: "x", followUpDraft: { title: "", body: "b" } },
      ]),
    });
  }, /\[0\]\.followUpDraft must have a non-empty title and a body string/);
});

test("writeGateFindingsLog rejects a followUpDraft with a non-string body", async () => {
  await assert.rejects(async () => {
    await writeGateFindingsLog({
      repo: "a/b",
      pr: 1,
      gate: "draft_gate",
      headSha: "abc1234500000000000000000000000000000000",
      verdict: "clean",
      findings: JSON.stringify([
        { severity: "low", angle: "docs", summary: "x", followUpDraft: { title: "t", body: 42 } },
      ]),
    });
  }, /\[0\]\.followUpDraft must have a non-empty title and a body string/);
});

test("writeGateFindingsLog rejects a followUpDraft with a missing title", async () => {
  await assert.rejects(async () => {
    await writeGateFindingsLog({
      repo: "a/b",
      pr: 1,
      gate: "draft_gate",
      headSha: "abc1234500000000000000000000000000000000",
      verdict: "clean",
      findings: JSON.stringify([
        { severity: "low", angle: "docs", summary: "x", followUpDraft: { body: "b" } },
      ]),
    });
  }, /\[0\]\.followUpDraft must have a non-empty title and a body string/);
});

test("writeGateFindingsLog rejects a non-object (string) followUpDraft instead of silently dropping it", async () => {
  await assert.rejects(async () => {
    await writeGateFindingsLog({
      repo: "a/b",
      pr: 1,
      gate: "draft_gate",
      headSha: "abc1234500000000000000000000000000000000",
      verdict: "clean",
      findings: JSON.stringify([
        { severity: "low", angle: "docs", summary: "x", followUpDraft: "see the follow-up" },
      ]),
    });
  }, /\[0\]\.followUpDraft must be an object/);
});

test("writeGateFindingsLog rejects an array-wrapped followUpDraft instead of silently dropping it", async () => {
  await assert.rejects(async () => {
    await writeGateFindingsLog({
      repo: "a/b",
      pr: 1,
      gate: "draft_gate",
      headSha: "abc1234500000000000000000000000000000000",
      verdict: "clean",
      findings: JSON.stringify([
        { severity: "low", angle: "docs", summary: "x", followUpDraft: ["t", "b"] },
      ]),
    });
  }, /\[0\]\.followUpDraft must be an object/);
});

test("writeGateFindingsLog rejects a whitespace-only followUpDraft title", async () => {
  await assert.rejects(async () => {
    await writeGateFindingsLog({
      repo: "a/b",
      pr: 1,
      gate: "draft_gate",
      headSha: "abc1234500000000000000000000000000000000",
      verdict: "clean",
      findings: JSON.stringify([
        { severity: "low", angle: "docs", summary: "x", followUpDraft: { title: "   ", body: "b" } },
      ]),
    });
  }, /\[0\]\.followUpDraft must have a non-empty title and a body string/);
});

test("writeGateFindingsLog stores a padded followUpDraft title raw (validated trimmed, stored untrimmed)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-followup-raw-"));
  try {
    const result = await writeGateFindingsLog({
      repo: "a/b",
      pr: 1,
      gate: "draft_gate",
      headSha: "abc1234500000000000000000000000000000000",
      verdict: "clean",
      findings: JSON.stringify([
        { severity: "low", angle: "docs", summary: "x", followUpDraft: { title: "  ok  ", body: "" } },
      ]),
      tmpRoot: tmpDir,
    });
    const parsed = JSON.parse(await readFile(result.path, "utf8"));
    assert.deepEqual(parsed.findings[0].followUpDraft, { title: "  ok  ", body: "" });
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog passes a well-formed followUpDraft through unchanged", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-followup-"));
  try {
    const result = await writeGateFindingsLog({
      repo: "a/b",
      pr: 1,
      gate: "draft_gate",
      headSha: "abc1234500000000000000000000000000000000",
      verdict: "clean",
      findings: JSON.stringify([
        { severity: "low", angle: "docs", summary: "x", followUpDraft: { title: "t", body: "b" } },
      ]),
      tmpRoot: tmpDir,
    });
    const parsed = JSON.parse(await readFile(result.path, "utf8"));
    assert.deepEqual(parsed.findings[0].followUpDraft, { title: "t", body: "b" });
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog includes an optional positive-integer line when present", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-test-"));
  try {
    await writeGateFindingsLog({
      repo: "owner/repo",
      pr: 99,
      gate: "pre_approval_gate",
      headSha: "eeeeeeeeeeeeeeeeee0000000000000000000000",
      verdict: "findings_present",
      findings: JSON.stringify([
        { severity: "must-fix", angle: "scope", summary: "Off by one", line: 42 },
      ]),
      tmpRoot: tmpDir,
    });

    const fullPath = path.join(tmpDir, "gate-findings", "owner-repo", "pr-99", "pre_approval_gate-eeeeeeeeeeeeeeeeee0000000000000000000000.json");
    const raw = await readFile(fullPath, "utf8");
    const parsed = JSON.parse(raw);
    assert.equal(parsed.findings[0].line, 42);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog rejects a non-integer line", async () => {
  await assert.rejects(async () => {
    await writeGateFindingsLog({
      repo: "a/b",
      pr: 1,
      gate: "draft_gate",
      headSha: "abc1234500000000000000000000000000000000",
      verdict: "clean",
      findings: JSON.stringify([{ severity: "must-fix", angle: "scope", summary: "x", line: 1.5 }]),
    });
  }, /line must be a positive integer/);
});

test("writeGateFindingsLog rejects a zero line", async () => {
  await assert.rejects(async () => {
    await writeGateFindingsLog({
      repo: "a/b",
      pr: 1,
      gate: "draft_gate",
      headSha: "abc1234500000000000000000000000000000000",
      verdict: "clean",
      findings: JSON.stringify([{ severity: "must-fix", angle: "scope", summary: "x", line: 0 }]),
    });
  }, /line must be a positive integer/);
});

test("writeGateFindingsLog rejects a negative line", async () => {
  await assert.rejects(async () => {
    await writeGateFindingsLog({
      repo: "a/b",
      pr: 1,
      gate: "draft_gate",
      headSha: "abc1234500000000000000000000000000000000",
      verdict: "clean",
      findings: JSON.stringify([{ severity: "must-fix", angle: "scope", summary: "x", line: -1 }]),
    });
  }, /line must be a positive integer/);
});

// --- --findings-file (mutually exclusive with --findings, identical validation) ---

test("writeGateFindingsLog accepts findings from --findings-file", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-file-"));
  try {
    const findingsFile = path.join(tmpDir, "findings.json");
    await writeFile(findingsFile, JSON.stringify([
      { severity: "must-fix", angle: "scope", summary: "bad scope", disposition: "accepted-for-fix" },
    ]), "utf8");
    const result = await writeGateFindingsLog({
      repo: "owner/repo",
      pr: 1,
      gate: "draft_gate",
      headSha: "abc1234567890abcdef000000000000000000000",
      verdict: "findings_present",
      findingsFile,
      tmpRoot: tmpDir,
    });
    assert.equal(result.ok, true);
    const fullPath = path.join(tmpDir, "gate-findings", "owner-repo", "pr-1", "draft_gate-abc1234567890abcdef000000000000000000000.json");
    const parsed = JSON.parse(await readFile(fullPath, "utf8"));
    assert.equal(parsed.findings.length, 1);
    assert.equal(parsed.findings[0].angle, "scope");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog rejects both --findings and --findings-file", async () => {
  await assert.rejects(async () => {
    await writeGateFindingsLog({
      repo: "a/b",
      pr: 1,
      gate: "draft_gate",
      headSha: "abc1234500000000000000000000000000000000",
      verdict: "clean",
      findings: "[]",
      findingsFile: "/tmp/does-not-matter.json",
    });
  }, /mutually exclusive/);
});

test("writeGateFindingsLog rejects a missing --findings-file", async () => {
  await assert.rejects(async () => {
    await writeGateFindingsLog({
      repo: "a/b",
      pr: 1,
      gate: "draft_gate",
      headSha: "abc1234500000000000000000000000000000000",
      verdict: "clean",
      findingsFile: "/nonexistent/gate-findings-file-does-not-exist.json",
    });
  }, /Cannot read --findings-file/);
});

test("writeGateFindingsLog defaults a nice-to-have finding to unjudged with no explicit disposition", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-defer-"));
  try {
    await writeGateFindingsLog({
      repo: "owner/repo",
      pr: 5,
      gate: "draft_gate",
      headSha: "eeeeeeeeeeeeeeeeeeee00000000000000000000",
      verdict: "clean",
      findings: JSON.stringify([{ severity: "nice-to-have", angle: "naming", summary: "Style nit" }]),
      tmpRoot: tmpDir,
    });
    const fullPath = path.join(tmpDir, "gate-findings", "owner-repo", "pr-5", "draft_gate-eeeeeeeeeeeeeeeeeeee00000000000000000000.json");
    const parsed = JSON.parse(await readFile(fullPath, "utf8"));
    assert.equal(parsed.findings[0].disposition, "unjudged");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog keeps an explicit disposition on a nice-to-have finding (still validated against the enum)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-defer-explicit-"));
  try {
    await writeGateFindingsLog({
      repo: "owner/repo",
      pr: 6,
      gate: "draft_gate",
      headSha: "ffffffffffffffffffff0000000000000000000",
      verdict: "clean",
      findings: JSON.stringify([{ severity: "nice-to-have", angle: "naming", summary: "Style nit", disposition: "disputed" }]),
      tmpRoot: tmpDir,
    });
    const fullPath = path.join(tmpDir, "gate-findings", "owner-repo", "pr-6", "draft_gate-ffffffffffffffffffff0000000000000000000.json");
    const parsed = JSON.parse(await readFile(fullPath, "utf8"));
    assert.equal(parsed.findings[0].disposition, "disputed");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
  await assert.rejects(async () => {
    await writeGateFindingsLog({
      repo: "a/b",
      pr: 1,
      gate: "draft_gate",
      headSha: "abc1234500000000000000000000000000000000",
      verdict: "clean",
      findings: JSON.stringify([{ severity: "nice-to-have", angle: "naming", summary: "Style nit", disposition: "bad-value" }]),
    });
  }, /disposition must be one of/);
});

// #1592: a question finding is no exception: with no explicit disposition it
// stays unjudged, whether or not it is locatable.
test("writeGateFindingsLog defaults a LOCATABLE question finding to unjudged with no explicit disposition", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-question-locatable-"));
  try {
    await writeGateFindingsLog({
      repo: "owner/repo",
      pr: 7,
      gate: "draft_gate",
      headSha: "1111111111111111111100000000000000000000",
      verdict: "clean",
      findings: JSON.stringify([{ severity: "question", angle: "scope", summary: "Why this approach?", files: ["src/a.mjs"], line: 12 }]),
      tmpRoot: tmpDir,
    });
    const fullPath = path.join(tmpDir, "gate-findings", "owner-repo", "pr-7", "draft_gate-1111111111111111111100000000000000000000.json");
    const parsed = JSON.parse(await readFile(fullPath, "utf8"));
    assert.equal(parsed.findings[0].disposition, "unjudged");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

// A NON-LOCATABLE question (no file/line) has no resolvable thread to answer
// through, so with no explicit disposition it stays unjudged.
test("writeGateFindingsLog defaults a NON-LOCATABLE question finding to unjudged with no explicit disposition", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-question-nonlocatable-"));
  try {
    await writeGateFindingsLog({
      repo: "owner/repo",
      pr: 7,
      gate: "draft_gate",
      headSha: "2222222222222222222200000000000000000000",
      verdict: "clean",
      findings: JSON.stringify([{ severity: "question", angle: "scope", summary: "Why this approach?" }]),
      tmpRoot: tmpDir,
    });
    const fullPath = path.join(tmpDir, "gate-findings", "owner-repo", "pr-7", "draft_gate-2222222222222222222200000000000000000000.json");
    const parsed = JSON.parse(await readFile(fullPath, "utf8"));
    assert.equal(parsed.findings[0].disposition, "unjudged");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

// Copilot review (PR #1610): files[] entries were filtered for emptiness but
// stored UNTRIMMED — a padded path (" src/a.mjs ") still counted as
// locatable-SHAPED (deriving "needs-answer"), but every downstream consumer
// that keys on the raw stored value (the diff's commentable-line lookup, the
// posted review `path`, the Location line) compares
// against the TRIMMED form, so it would never actually match a real in-diff
// position — locatability and disposition must agree with what gets stored.
test("writeGateFindingsLog trims a padded files[] entry so it matches downstream locatable checks", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-padded-path-"));
  try {
    await writeGateFindingsLog({
      repo: "owner/repo",
      pr: 7,
      gate: "draft_gate",
      headSha: "3333333333333333333300000000000000000000",
      verdict: "clean",
      findings: JSON.stringify([{ severity: "question", angle: "scope", summary: "Why this approach?", files: [" src/a.mjs "], line: 12 }]),
      tmpRoot: tmpDir,
    });
    const fullPath = path.join(tmpDir, "gate-findings", "owner-repo", "pr-7", "draft_gate-3333333333333333333300000000000000000000.json");
    const parsed = JSON.parse(await readFile(fullPath, "utf8"));
    assert.deepEqual(parsed.findings[0].files, ["src/a.mjs"]);
    assert.equal(parsed.findings[0].disposition, "unjudged");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

// --- Fan-out provenance (AC1) ---

test("parseProvenanceJson accepts a well-formed provenance object", () => {
  const prov = parseProvenanceJson(JSON.stringify({
    distinctReviewers: 2,
    perAngle: [
      { angle: "scope", reviewer: "review-a", dispatchId: "d1", model: "m1" },
      { angle: "safety", reviewer: "review-b" },
    ],
  }));
  assert.equal(prov.distinctReviewers, 2);
  assert.equal(prov.perAngle.length, 2);
  assert.deepEqual(prov.perAngle[0], { angle: "scope", reviewer: "review-a", dispatchId: "d1", model: "m1" });
  assert.deepEqual(prov.perAngle[1], { angle: "safety", reviewer: "review-b" });
});

test("parseProvenanceJson accepts and normalizes a carried-forward angle (carriedFromHead)", () => {
  const prov = parseProvenanceJson(JSON.stringify({
    distinctReviewers: 1,
    perAngle: [
      { angle: "correctness", reviewer: "review-a", carriedFromHead: "ABC1234" },
    ],
  }));
  assert.deepEqual(prov.perAngle[0], { angle: "correctness", reviewer: "review-a", carriedFromHead: "abc1234" });
});

test("parseProvenanceJson rejects a malformed carriedFromHead (not a hex SHA)", () => {
  assert.throws(
    () => parseProvenanceJson(JSON.stringify({ distinctReviewers: 1, perAngle: [{ angle: "correctness", reviewer: "review-a", carriedFromHead: "zzz" }] })),
    /carriedFromHead must be a 7-64 char hex SHA/,
  );
});

// ADR 3959: only a clean angle carries, so carriedVerdict accepts "clean" and nothing else.
test("parseProvenanceJson rejects a findings_present carried angle (carriedVerdict)", () => {
  assert.throws(
    () => parseProvenanceJson(JSON.stringify({
      distinctReviewers: 1,
      perAngle: [
        { angle: "coverage", reviewer: "review-b", carriedFromHead: "ABC1234", carriedVerdict: "findings_present" },
      ],
    })),
    /carriedVerdict must be "clean" \(only a clean angle carries forward\)/,
  );
});

test("parseProvenanceJson accepts and normalizes a clean carriedVerdict", () => {
  const prov = parseProvenanceJson(JSON.stringify({
    distinctReviewers: 1,
    perAngle: [
      { angle: "correctness", reviewer: "review-a", carriedFromHead: "abc1234", carriedVerdict: "clean" },
    ],
  }));
  assert.equal(prov.perAngle[0].carriedVerdict, "clean");
});

test("parseProvenanceJson rejects a malformed carriedVerdict", () => {
  assert.throws(
    () => parseProvenanceJson(JSON.stringify({
      distinctReviewers: 1,
      perAngle: [{ angle: "correctness", reviewer: "review-a", carriedFromHead: "abc1234", carriedVerdict: "somehow-clean" }],
    })),
    /carriedVerdict must be "clean"/,
  );
});

test("parseProvenanceJson rejects carriedVerdict on a FRESH (non-carried) angle", () => {
  assert.throws(
    () => parseProvenanceJson(JSON.stringify({
      distinctReviewers: 1,
      perAngle: [{ angle: "correctness", reviewer: "review-a", carriedVerdict: "findings_present" }],
    })),
    /carriedVerdict requires carriedFromHead/,
  );
});

// End-to-end: the durable ledger records a clean carried angle's provenance next to a fresh angle's finding.
test("writeGateFindingsLog records a clean carried angle's provenance in a findings_present round", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wgfl-carried-clean-"));
  try {
    const result = await writeGateFindingsLog(await seedFaninProvenance({
      repo: "a/b",
      pr: 1,
      gate: "draft_gate",
      headSha: "abc1234500000000000000000000000000000000",
      verdict: "findings_present",
      findings: JSON.stringify([{ severity: "high", angle: "pr-description", summary: "open at this head" }]),
      provenance: JSON.stringify({
        distinctReviewers: 2,
        perAngle: [
          { angle: "coverage", reviewer: "review-b", carriedFromHead: "b".repeat(40), carriedVerdict: "clean" },
          { angle: "pr-description", reviewer: "review-c" },
          { angle: "holistic", reviewer: "review-d" }, { angle: "kiss", reviewer: "review-d-k" }, { angle: "yagni", reviewer: "review-d-y" },
        ],
      }),
      tmpRoot: dir,
      contextTmpRoot: dir,
    }, { repoRoot: dir }));
    const written = JSON.parse(await readFile(result.path, "utf8"));
    assert.equal(written.verdict, "findings_present");
    assert.equal(written.provenance.perAngle[0].carriedFromHead, "b".repeat(40));
    assert.equal(written.provenance.perAngle[0].carriedVerdict, "clean");
    assert.equal(written.findings.length, 1);
    assert.equal(written.findings[0].angle, "pr-description");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("parseProvenanceJson rejects malformed provenance (invalid JSON, non-object, bad shape)", () => {
  assert.throws(() => parseProvenanceJson("{not json"), /must be valid JSON/);
  assert.throws(() => parseProvenanceJson("[]"), /must be a JSON object/);
  assert.throws(() => parseProvenanceJson(JSON.stringify({ perAngle: [] })), /distinctReviewers must be a non-negative integer/);
  assert.throws(() => parseProvenanceJson(JSON.stringify({ distinctReviewers: 1.5, perAngle: [] })), /distinctReviewers must be a non-negative integer/);
  assert.throws(() => parseProvenanceJson(JSON.stringify({ distinctReviewers: 2 })), /perAngle must be an array/);
  assert.throws(() => parseProvenanceJson(JSON.stringify({ distinctReviewers: 2, perAngle: [{}] })), /perAngle\[0\]\.angle is required/);
  assert.throws(() => parseProvenanceJson(JSON.stringify({ distinctReviewers: 2, perAngle: [{ angle: "scope", reviewer: "" }] })), /reviewer must be a non-empty string/);
  assert.throws(() => parseProvenanceJson(JSON.stringify({ distinctReviewers: 2, perAngle: [null] })), /perAngle\[0\] must be an object/);
});

test("parseProvenanceJson rejects INTERNALLY-INCONSISTENT provenance (closes the {n, perAngle:[]} loophole)", () => {
  // The crux loophole: claim N reviewers with zero dispatch records.
  assert.throws(
    () => parseProvenanceJson(JSON.stringify({ distinctReviewers: 2, perAngle: [] })),
    /perAngle must be non-empty when distinctReviewers > 0/,
  );
  // Claim more reviewers than distinct recorded identities.
  assert.throws(
    () => parseProvenanceJson(JSON.stringify({ distinctReviewers: 2, perAngle: [{ angle: "scope", reviewer: "review-a" }] })),
    /distinctReviewers \(2\) exceeds distinct recorded reviewer identities \(1\)/,
  );
  // A perAngle entry with no reviewer/dispatchId is not a countable reviewer.
  assert.throws(
    () => parseProvenanceJson(JSON.stringify({ distinctReviewers: 1, perAngle: [{ angle: "scope" }] })),
    /distinctReviewers \(1\) exceeds distinct recorded reviewer identities \(0\)/,
  );
  // dispatchId also counts as an identity; two distinct dispatchIds satisfy 2.
  const ok = parseProvenanceJson(JSON.stringify({
    distinctReviewers: 2,
    perAngle: [{ angle: "scope", dispatchId: "d1" }, { angle: "safety", dispatchId: "d2" }],
  }));
  assert.equal(ok.distinctReviewers, 2);
});

// --- One-scoped-reviewer-per-fresh-angle floor (always-on write-time, #1431) ---

test("parseProvenanceJson rejects one reviewer covering two fresh angles (under-provisioned ledger)", () => {
  assert.throws(
    () => parseProvenanceJson(JSON.stringify({
      distinctReviewers: 1,
      perAngle: [{ angle: "scope", reviewer: "review-a" }, { angle: "safety", reviewer: "review-a" }],
    })),
    /Error: provenance\.perAngle fan-out provenance violates the one-scoped-reviewer-per-angle contract/,
  );
});

test("parseProvenanceJson accepts one distinct reviewer per fresh angle", () => {
  const prov = parseProvenanceJson(JSON.stringify({
    distinctReviewers: 2,
    perAngle: [{ angle: "scope", reviewer: "review-a" }, { angle: "safety", reviewer: "review-b" }],
  }));
  assert.equal(prov.distinctReviewers, 2);
});

test("parseProvenanceJson exempts a carried angle from the pairing floor (same reviewer as a fresh angle is not a collision)", () => {
  const prov = parseProvenanceJson(JSON.stringify({
    distinctReviewers: 1,
    perAngle: [
      { angle: "scope", reviewer: "review-a" },
      { angle: "safety", reviewer: "review-a", carriedFromHead: "abc1234" },
    ],
  }));
  assert.equal(prov.perAngle.length, 2);
});

// --- Grouped fan-out dispatch provenance (AC7) ---

test("parseProvenanceJson accepts two fresh angles sharing a reviewer under the SAME declared group", () => {
  const prov = parseProvenanceJson(JSON.stringify({
    distinctReviewers: 1,
    perAngle: [
      { angle: "docs", reviewer: "review-a", group: "docs-surface" },
      { angle: "link-check", reviewer: "review-a", group: "docs-surface" },
    ],
  }));
  assert.equal(prov.perAngle.length, 2);
  assert.equal(prov.perAngle[0].group, "docs-surface");
});

test("parseProvenanceJson rejects two fresh angles sharing a reviewer under DIFFERENT declared groups", () => {
  assert.throws(
    () => parseProvenanceJson(JSON.stringify({
      distinctReviewers: 1,
      perAngle: [
        { angle: "docs", reviewer: "review-a", group: "docs-surface" },
        { angle: "scope", reviewer: "review-a", group: "process" },
      ],
    })),
    /Error: provenance\.perAngle fan-out provenance violates the one-scoped-reviewer-per-angle contract/,
  );
});

test("parseProvenanceJson rejects two fresh angles sharing a reviewer where only one entry declares a group", () => {
  assert.throws(
    () => parseProvenanceJson(JSON.stringify({
      distinctReviewers: 1,
      perAngle: [
        { angle: "docs", reviewer: "review-a", group: "docs-surface" },
        { angle: "link-check", reviewer: "review-a" },
      ],
    })),
    /Error: provenance\.perAngle fan-out provenance violates the one-scoped-reviewer-per-angle contract/,
  );
});

test("parseProvenanceJson rejects a non-string group value", () => {
  assert.throws(
    () => parseProvenanceJson(JSON.stringify({
      distinctReviewers: 1,
      perAngle: [{ angle: "docs", reviewer: "review-a", group: 1 }],
    })),
    /perAngle\[0\]\.group must be a non-empty string/,
  );
});

test("writeGateFindingsLog rejects a 2-fresh-angle/1-reviewer ledger (write-time floor, always-on)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-floor-"));
  try {
    await assert.rejects(async () => {
      await writeGateFindingsLog(await seedFaninProvenance({
        repo: "a/b",
        pr: 1,
        gate: "draft_gate",
        headSha: "abc1234500000000000000000000000000000000",
        verdict: "clean",
        findings: "[]",
        provenance: JSON.stringify({
          distinctReviewers: 1,
          perAngle: [{ angle: "scope", reviewer: "review-a" }, { angle: "coverage", reviewer: "review-a" }],
        }),
        tmpRoot: tmpDir,
        contextTmpRoot: tmpDir,
      }, { repoRoot: tmpDir }));
    }, /one-scoped-reviewer-per-angle contract/);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog accepts a one-reviewer-per-fresh-angle ledger", async () => {
  await withAngleContractRepo(async (repoRoot) => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-pairing-"));
    try {
      const result = await writeGateFindingsLog(await seedFaninProvenance({
        repo: "a/b",
        pr: 1,
        gate: "pre_approval_gate",
        headSha: "abc1234500000000000000000000000000000000",
        verdict: "clean",
        findings: "[]",
        provenance: JSON.stringify({
          distinctReviewers: 2,
          perAngle: [{ angle: "dry", reviewer: "review-a" }, { angle: "pr-checklist", reviewer: "review-b" }],
        }),
        tmpRoot: tmpDir,
      }, { repoRoot }), { repoRoot });
      assert.equal(result.ok, true);
      assert.equal(result.log.provenance.perAngle.length, 2);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

test("writeGateFindingsLog accepts a grouped-dispatch ledger where one reviewer covers its whole declared group (AC7)", async () => {
  // A dedicated fixture (not the shared ANGLE_CONTRACT_DEVLOOPS one, which
  // carries no gates.fanout override and so inherits the shipped default
  // grouping table — under which "dry" and "pr-checklist" are NOT
  // configured together): the write path now cross-checks a claimed `group`
  // against gates.fanout.groups, so the fixture must actually configure
  // dry + pr-checklist into the same group for this to be a genuinely
  // legitimate grouped-dispatch scenario.
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "gate-findings-angle-contract-grouped-"));
  try {
    await writeFile(
      path.join(repoRoot, ".devloops"),
      [
        "version: 1",
        "gates:",
        "  preApproval:",
        "    angles:",
        "      - dry",
        "      - kiss",
        "      - name: pr-checklist",
        "        mandatory: true",
        "      - name: holistic",
        "        enabled: false",
        "  fanout:",
        "    groups:",
        "      - name: process",
        "        angles: [dry, pr-checklist]",
        "",
      ].join("\n"),
      "utf8",
    );
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-grouped-"));
    try {
      const result = await writeGateFindingsLog(await seedFaninProvenance({
        repo: "a/b",
        pr: 1,
        gate: "pre_approval_gate",
        headSha: "abc1234500000000000000000000000000000000",
        verdict: "clean",
        findings: "[]",
        provenance: JSON.stringify({
          distinctReviewers: 1,
          perAngle: [
            { angle: "dry", reviewer: "review-a", group: "process" },
            { angle: "pr-checklist", reviewer: "review-a", group: "process" },
          ],
        }),
        tmpRoot: tmpDir,
      }, { repoRoot }), { repoRoot });
      assert.equal(result.ok, true);
      assert.equal(result.log.provenance.perAngle.length, 2);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog accepts a grouped-provenance ledger under --full-label (gate:full dispatches grouped per ADR 0048, #1601)", async () => {
  // Same fixture + provenance as the "accepts a grouped-dispatch ledger" test
  // above, EXCEPT fullLabel: true is threaded through. As of #1601 (ADR 0048)
  // gate:full no longer restores per-angle dispatch — it forces the full angle
  // set upstream and dispatches GROUPED, so the configured "process" group
  // still resolves and the SAME provenance a tiered round accepts is also
  // accepted on a gate:full round (the write path resolves the SAME grouping
  // the read/enforcement path resolves for gate:full).
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "gate-findings-full-label-grouped-"));
  try {
    await writeFile(
      path.join(repoRoot, ".devloops"),
      [
        "version: 1",
        "gates:",
        "  preApproval:",
        "    angles:",
        "      - dry",
        "      - kiss",
        "      - name: pr-checklist",
        "        mandatory: true",
        "      - name: holistic",
        "        enabled: false",
        "  fanout:",
        "    groups:",
        "      - name: process",
        "        angles: [dry, pr-checklist]",
        "",
      ].join("\n"),
      "utf8",
    );
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-full-label-grouped-out-"));
    try {
      const result = await writeGateFindingsLog(await seedFaninProvenance({
        repo: "a/b",
        pr: 1,
        gate: "pre_approval_gate",
        headSha: "abc1234500000000000000000000000000000000",
        verdict: "clean",
        findings: "[]",
        provenance: JSON.stringify({
          distinctReviewers: 1,
          perAngle: [
            { angle: "dry", reviewer: "review-a", group: "process" },
            { angle: "pr-checklist", reviewer: "review-a", group: "process" },
          ],
        }),
        fullLabel: true,
        tmpRoot: tmpDir,
      }, { repoRoot }), { repoRoot });
      assert.equal(result.ok, true);
      assert.equal(result.log.provenance.perAngle.length, 2);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});
test("writeGateFindingsLog rejects a grouped-dispatch ledger whose declared group the configured gates.fanout.groups table does not actually place together (fabricated group label)", async () => {
  await withAngleContractRepo(async (repoRoot) => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-grouped-fabricated-"));
    try {
      await assert.rejects(
        async () => writeGateFindingsLog(await seedFaninProvenance({
          repo: "a/b",
          pr: 1,
          gate: "pre_approval_gate",
          headSha: "abc1234500000000000000000000000000000000",
          verdict: "clean",
          findings: "[]",
          // "dry" and "pr-checklist" are never grouped together by the
          // config this fixture inherits (the shipped default "process" group
          // covers scope/pr-description/gate-evidence/pr-checklist, not
          // "dry") — a self-attested shared "group" label alone must not pass.
          provenance: JSON.stringify({
            distinctReviewers: 1,
            perAngle: [
              { angle: "dry", reviewer: "review-a", group: "process" },
              { angle: "pr-checklist", reviewer: "review-a", group: "process" },
            ],
          }),
          tmpRoot: tmpDir,
        }, { repoRoot }), { repoRoot }),
        /does not place all of them in one group/,
      );
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

test("writeGateFindingsLog accepts a carried-angle ledger that reuses the prior head's reviewer for a fresh angle", async () => {
  await withAngleContractRepo(async (repoRoot) => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-carried-"));
    try {
      const result = await writeGateFindingsLog(await seedFaninProvenance({
        repo: "a/b",
        pr: 1,
        gate: "pre_approval_gate",
        // Full 40-hex primary head SHA (current contract); carriedFromHead may
        // stay a short 7-64 hex prefix.
        headSha: "abc1234500000000000000000000000000000000",
        verdict: "clean",
        findings: "[]",
        provenance: JSON.stringify({
          distinctReviewers: 1,
          perAngle: [
            { angle: "pr-checklist", reviewer: "review-a" },
            { angle: "dry", reviewer: "review-a", carriedFromHead: "abc1234" },
          ],
        }),
        tmpRoot: tmpDir,
      }, { repoRoot }), { repoRoot });
      assert.equal(result.ok, true);
      assert.equal(result.log.provenance.perAngle.length, 2);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

test("writeGateFindingsLog records the keyed fan-in ledger's provenance", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-test-"));
  try {
    await writeGateFindingsLog(await seedFaninProvenance({
      repo: "owner/repo",
      pr: 7,
      gate: "pre_approval_gate",
      headSha: "abc1234567890abcdef000000000000000000000",
      verdict: "clean",
      findings: "[]",
      // Angles must cover the shipped extension-defaults preApproval mandatory
      // angles (pr-checklist, holistic) and stay within its configured pool —
      // this test isolates repoRoot from any repo-local .devloops via tmpDir,
      // but the packaged extension defaults still apply regardless of repoRoot.
      provenance: JSON.stringify({ distinctReviewers: 4, perAngle: [{ angle: "srp", reviewer: "review-a" }, { angle: "kiss", reviewer: "review-b" }, { angle: "pr-checklist", reviewer: "review-c" }, { angle: "holistic", reviewer: "review-d" }] }),
      tmpRoot: tmpDir,
    }, { repoRoot: tmpDir }), { repoRoot: tmpDir });
    const fullPath = path.join(tmpDir, "gate-findings", "owner-repo", "pr-7", "pre_approval_gate-abc1234567890abcdef000000000000000000000.json");
    const parsed = JSON.parse(await readFile(fullPath, "utf8"));
    assert.equal(parsed.provenance.distinctReviewers, 4);
    assert.equal(parsed.provenance.perAngle.length, 4);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog omits provenance key entirely when absent (byte-identical to before)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-test-"));
  try {
    await writeGateFindingsLog({
      repo: "owner/repo",
      pr: 8,
      gate: "draft_gate",
      headSha: "abc1234567890abcdef000000000000000000000",
      verdict: "clean",
      findings: "[]",
      tmpRoot: tmpDir,
    });
    const fullPath = path.join(tmpDir, "gate-findings", "owner-repo", "pr-8", "draft_gate-abc1234567890abcdef000000000000000000000.json");
    const parsed = JSON.parse(await readFile(fullPath, "utf8"));
    assert.equal("provenance" in parsed, false);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog rejects malformed provenance", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-malformed-"));
  try {
    await assert.rejects(async () => {
      await writeGateFindingsLog(await seedFaninProvenance({
        repo: "a/b",
        pr: 1,
        gate: "draft_gate",
        headSha: "abc1234500000000000000000000000000000000",
        verdict: "clean",
        findings: "[]",
        provenance: JSON.stringify({ distinctReviewers: -1, perAngle: [] }),
        tmpRoot: tmpDir,
        contextTmpRoot: tmpDir,
      }, { repoRoot: tmpDir }));
    }, /Error: provenance\.distinctReviewers must be a non-negative integer/);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

// --- A provenance field in the findings input never reaches the log (issue 2526) ---

const FINDINGS_WITH_PROVENANCE = JSON.stringify({
  findings: [],
  provenance: { distinctReviewers: 1, perAngle: [{ angle: "scope", reviewer: "hand-built" }] },
});

test("a provenance field in the findings input never reaches the log, inline or fan-out without mandatory angles (issue 2526)", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "gate-findings-input-provenance-"));
  try {
    await writeFile(path.join(repoRoot, ".devloops"), "version: 1\ngates:\n  draft:\n    angles:\n      - scope\n      - name: pr-description\n        enabled: false\n      - name: holistic\n        enabled: false\n", "utf8");
    for (const [index, executionMode] of ["inline_single_agent", "fanout_fanin"].entries()) {
      const result = await writeGateFindingsLog({
        repo: "owner/repo", pr: 20 + index, gate: "draft_gate", headSha: "abc1234567890abcdef000000000000000000003",
        verdict: "clean", findings: FINDINGS_WITH_PROVENANCE, executionMode, tmpRoot: path.join(repoRoot, "tmp"),
      }, { repoRoot });
      const parsed = JSON.parse(await readFile(result.path, "utf8"));
      assert.equal(parsed.executionMode, executionMode);
      assert.equal("provenance" in parsed, false, executionMode);
    }
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("a fanout_fanin write whose findings input holds a hand-built provenance and no keyed fan-in ledger is refused on a gate with mandatory angles (issue 2526)", async () => {
  await withAngleContractRepo(async (repoRoot) => {
    const headSha = "abc1234567890abcdef000000000000000000004";
    const tmpRoot = path.join(repoRoot, "tmp");
    await assert.rejects(
      () => writeGateFindingsLog({
        repo: "owner/repo", pr: 12, gate: "draft_gate", headSha, verdict: "clean",
        findings: JSON.stringify({ findings: [], provenance: { distinctReviewers: 1, perAngle: [{ angle: "pr-description", reviewer: "hand-built" }] } }),
        executionMode: "fanout_fanin", tmpRoot,
      }, { repoRoot }),
      (err) => /no provenance was supplied by the keyed fan-in ledger/.test(err.message)
        && /rerun this command with --context-tmp-root <that root>/.test(err.message)
        && /rerun the consolidate-fanin command of the round with --emit-plan and --ledger-out/.test(err.message),
    );
    assert.equal(existsSync(path.resolve(repoRoot, buildLogPath({ repo: "owner/repo", pr: 12, gate: "draft_gate", headSha, tmpRoot }))), false);
  });
});

// --- Write-time fail-closed provenance guard (issue #2202: a fanout_fanin
// write for a gate that configures a mandatory angle must never persist a
// ledger with no provenance) ---

test("writeGateFindingsLog fails closed on a fanout_fanin write with no provenance for a gate that configures a mandatory angle", async () => {
  await withAngleContractRepo(async (repoRoot) => {
    await assert.rejects(
      () => writeGateFindingsLog({
        repo: "owner/repo",
        pr: 12,
        gate: "draft_gate",
        headSha: "abc1234567890abcdef000000000000000000001",
        verdict: "clean",
        findings: "[]",
        executionMode: "fanout_fanin",
      }, { repoRoot }),
      /mandatory angle.*pr-description.*no provenance was supplied/s,
    );
  });
});

test("writeGateFindingsLog stays exempt (byte-identical) for an inline_single_agent write on a gate with mandatory angles, with no provenance", async () => {
  await withAngleContractRepo(async (repoRoot) => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-inline-exempt-"));
    try {
      // executionMode omitted: defaults to inline_single_agent, exempt from
      // the write-time provenance guard.
      const result = await writeGateFindingsLog({
        repo: "owner/repo",
        pr: 12,
        gate: "draft_gate",
        headSha: "abc1234567890abcdef000000000000000000001",
        verdict: "clean",
        findings: "[]",
        tmpRoot: tmpDir,
      }, { repoRoot });
      assert.equal(result.ok, true);
      const parsed = JSON.parse(await readFile(result.path, "utf8"));
      assert.equal(parsed.provenance, undefined);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

test("writeGateFindingsLog stays unaffected on a fanout_fanin write with no provenance for a gate that configures no mandatory angle", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "gate-findings-no-mandatory-"));
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-no-mandatory-out-"));
  try {
    // The shipped extension defaults always mark draft_gate's "pr-description"
    // and "holistic" angles mandatory; disable both explicitly (same pattern
    // the angle-contract fixtures above use) so this gate truly configures NO
    // mandatory angle.
    await writeFile(
      path.join(repoRoot, ".devloops"),
      [
        "version: 1",
        "gates:",
        "  draft:",
        "    angles:",
        "      - name: pr-description",
        "        enabled: false",
        "      - name: holistic",
        "        enabled: false",
        "",
      ].join("\n"),
      "utf8",
    );
    const result = await writeGateFindingsLog({
      repo: "owner/repo",
      pr: 12,
      gate: "draft_gate",
      headSha: "abc1234567890abcdef000000000000000000002",
      verdict: "clean",
      findings: "[]",
      executionMode: "fanout_fanin",
      tmpRoot: tmpDir,
    }, { repoRoot });
    assert.equal(result.ok, true);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
    await rm(tmpDir, { recursive: true, force: true });
  }
});

// --- Angle-coverage enforcement (#1196: mandatory angles + pool membership) ---

test("checkProvenanceAngleCoverage rejects a missing mandatory angle (fail-closed, AC1)", async () => {
  await withAngleContractRepo(async (repoRoot) => {
    await assert.rejects(
      () => checkProvenanceAngleCoverage({ perAngle: [{ angle: "dry" }] }, "pre_approval_gate", { repoRoot }),
      /missing mandatory angle\(s\) for pre_approval_gate: pr-checklist/,
    );
  });
});

test("checkProvenanceAngleCoverage checks a review gate against the review angle pool with no mandatory floor (issue 3471)", async () => {
  await withAngleContractRepo(async (repoRoot) => {
    await checkProvenanceAngleCoverage({ perAngle: [{ angle: "scope" }, { angle: "pr-checklist" }] }, "review", { repoRoot });
    await assert.rejects(
      () => checkProvenanceAngleCoverage({ perAngle: [{ angle: "bogus" }] }, "review", { repoRoot }),
      /bogus/,
    );
  });
});

test("a keyed emit plan with no provenance.perAngle fails through parseError and names the recovery (issue 3471)", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "gate-findings-no-perangle-"));
  try {
    const headSha = "abc1234567890abcdef000000000000000000000";
    const contextDir = path.join(repoRoot, "tmp", "gate-context", "owner-repo", "pr-52");
    await mkdir(contextDir, { recursive: true });
    // No mandatory angle: the fanout_fanin no-provenance guard stays quiet and the emit-plan check is reached.
    await writeFile(path.join(repoRoot, ".devloops"), "version: 1\ngates:\n  draft:\n    angles:\n      - scope\n      - name: pr-description\n        enabled: false\n      - name: holistic\n        enabled: false\n", "utf8");
    await writeFile(path.join(contextDir, `draft_gate-${headSha}.emit-plan.json`), JSON.stringify({ ok: true, repo: "owner/repo", pr: 52, gate: "draft_gate", headSha, count: 1, units: [{ angles: ["scope"], group: null }] }), "utf8");
    await writeFile(path.join(contextDir, `draft_gate-${headSha}.fanin-ledger.json`), JSON.stringify({ overallVerdict: "clean", findings: [] }), "utf8");
    await assert.rejects(
      () => writeGateFindingsLog({ repo: "owner/repo", pr: 52, gate: "draft_gate", headSha, findings: "[]" }, { repoRoot }),
      (err) => !(err instanceof TypeError) && /^cannot verify the emit plan ".*": the findings log carries no provenance\.perAngle\. Recovery: rerun the consolidate-fanin command of the round with --emit-plan and --ledger-out, then rerun this command\.$/.test(err.message) && typeof err.usage === "string",
    );
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("an inline write beside a fan-out emit plan is refused and names --execution-mode fanout_fanin as the recovery", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "gate-findings-inline-beside-fanout-"));
  try {
    const headSha = "abc1234567890abcdef000000000000000000000";
    const contextDir = path.join(repoRoot, "tmp", "gate-context", "owner-repo", "pr-52");
    await mkdir(contextDir, { recursive: true });
    await writeFile(path.join(contextDir, `draft_gate-${headSha}.emit-plan.json`), JSON.stringify({ ok: true, repo: "owner/repo", pr: 52, gate: "draft_gate", headSha, count: 1, units: [{ angles: ["scope"], group: null }] }), "utf8");
    await assert.rejects(
      () => writeGateFindingsLog({ repo: "owner/repo", pr: 52, gate: "draft_gate", headSha, verdict: "clean", findings: "[]", executionMode: "inline_single_agent", inlineReason: "operator_light_track" }, { repoRoot }),
      /so the round is fanout_fanin\. Recovery: a round that started as fan-out stays fan-out at this head, so finish it with --execution-mode fanout_fanin/,
    );
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog rejects a fanout_fanin ledger missing a mandatory angle (AC1, write time)", async () => {
  await withAngleContractRepo(async (repoRoot) => {
    await assert.rejects(
      async () => writeGateFindingsLog(await seedFaninProvenance({
        repo: "a/b", pr: 1, gate: "draft_gate", headSha: "abc1234500000000000000000000000000000000", verdict: "clean", findings: "[]",
        provenance: JSON.stringify({ distinctReviewers: 1, perAngle: [{ angle: "scope", reviewer: "r1" }] }),
        tmpRoot: path.join(repoRoot, "tmp"),
      }, { repoRoot }), { repoRoot }),
      /missing mandatory angle\(s\) for draft_gate: pr-description/,
    );
  });
});

test("checkProvenanceAngleCoverage rejects an angle outside the configured pool by default (AC2)", async () => {
  await withAngleContractRepo(async (repoRoot) => {
    await assert.rejects(
      () => checkProvenanceAngleCoverage(
        { perAngle: [{ angle: "dry" }, { angle: "pr-checklist" }, { angle: "made-up-angle" }] },
        "pre_approval_gate",
        { repoRoot },
      ),
      /names angle\(s\) outside the configured pool for pre_approval_gate: made-up-angle/,
    );
  });
});

test("checkProvenanceAngleCoverage accepts the fan-in synthetic pr-checklist angle when the gate's pool omits it (#1494)", async () => {
  await withAngleContractRepo(async (repoRoot) => {
    // draft's configured pool (scope, coverage, pr-description) does not list
    // pr-checklist; the fan-in-synthetic exemption must let it through
    // without a warning.
    const result = await checkProvenanceAngleCoverage(
      { perAngle: [{ angle: "scope", reviewer: "r1" }, { angle: "pr-description", reviewer: "r2" }, { angle: "pr-checklist", reviewer: "r3" }] },
      "draft_gate",
      { repoRoot },
    );
    assert.equal(result.warning ?? null, null);
  });
});

test("checkProvenanceAngleCoverage warns (does not fail) on a foreign angle when gates.rejectForeignAngles is false", async () => {
  await withAngleContractRepo(async (repoRoot) => {
    const result = await checkProvenanceAngleCoverage(
      { perAngle: [{ angle: "dry" }, { angle: "pr-checklist" }, { angle: "made-up-angle" }] },
      "pre_approval_gate",
      { repoRoot },
    );
    assert.match(result.warning, /made-up-angle/);
  }, { rejectForeignAngles: false });
});

test("writeGateFindingsLog surfaces the foreign-angle warning on the result when rejectForeignAngles is false", async () => {
  await withAngleContractRepo(async (repoRoot) => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "gate-findings-warn-"));
    try {
      const result = await writeGateFindingsLog(await seedFaninProvenance({
        repo: "a/b", pr: 1, gate: "pre_approval_gate", headSha: "abc1234500000000000000000000000000000000", verdict: "clean", findings: "[]",
        provenance: JSON.stringify({ distinctReviewers: 3, perAngle: [{ angle: "dry", reviewer: "r1" }, { angle: "pr-checklist", reviewer: "r2" }, { angle: "made-up-angle", reviewer: "r3" }] }),
        tmpRoot,
      }, { repoRoot }), { repoRoot });
      assert.equal(result.ok, true);
      assert.match(result.warning, /made-up-angle/);
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  }, { rejectForeignAngles: false });
});

test("checkProvenanceAngleCoverage: a delta-suffixed angle (<angle>-delta-at-current-head) satisfies its base mandatory angle", async () => {
  await withAngleContractRepo(async (repoRoot) => {
    const result = await checkProvenanceAngleCoverage(
      { perAngle: [{ angle: "dry" }, { angle: "pr-checklist-delta-at-current-head" }] },
      "pre_approval_gate",
      { repoRoot },
    );
    assert.equal(result.warning, null);
  });
});

test("checkProvenanceAngleCoverage passes for a fully-covered draft_gate and pre_approval_gate shape", async () => {
  await withAngleContractRepo(async (repoRoot) => {
    const draft = await checkProvenanceAngleCoverage(
      { perAngle: [{ angle: "scope" }, { angle: "pr-description" }] },
      "draft_gate",
      { repoRoot },
    );
    assert.equal(draft.warning, null);
    const preApproval = await checkProvenanceAngleCoverage(
      { perAngle: [{ angle: "dry" }, { angle: "kiss" }, { angle: "pr-checklist" }] },
      "pre_approval_gate",
      { repoRoot },
    );
    assert.equal(preApproval.warning, null);
  });
});

test("checkProvenanceAngleCoverage: a mandatory angle disabled via enabled:false does not deadlock the write", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "gate-findings-exclude-deadlock-"));
  try {
    // The deadlock config: yagni is mandatory AND disabled (enabled: false).
    // Without filtering, every write would fail — missing-mandatory if omitted,
    // foreign if recorded. The disabled entry is excluded from the mandatory
    // check, so the write succeeds with yagni absent from the provenance.
    // Uses the canonical angle-entry shape (#1578): raw mandatoryAngles/
    // excludeAngles keys are rejected by the strict gate schema and would be
    // silently dropped, making this test pin behavior against packaged
    // defaults rather than the override it names.
    await writeFile(path.join(repoRoot, ".devloops"), [
      "version: 1",
      "gates:",
      "  preApproval:",
      "    angles:",
      "      - dry",
      "      - kiss",
      "      - name: pr-checklist",
      "        mandatory: true",
      "      - name: yagni",
      "        mandatory: true",
      "        enabled: false",
      "      - name: holistic",
      "        enabled: false",
      "",
    ].join("\n"), "utf8");
    // Assert the override actually loaded (not silently dropped against
    // packaged defaults — #1578): a schema-rejected layer would surface a
    // warning from applyLayer. Its absence proves this override took effect,
    // making the coverage assertion below non-vacuous.
    const { loadDevLoopConfig } = await import("@dev-loops/core/config");
    const cfgResult = await loadDevLoopConfig({ repoRoot });
    assert.ok(
      !cfgResult.warnings.some((w) => /config layer rejected by schema/.test(w)),
      "the override layer must load without schema rejection",
    );
    const result = await checkProvenanceAngleCoverage(
      { perAngle: [{ angle: "dry" }, { angle: "pr-checklist" }] },
      "pre_approval_gate",
      { repoRoot },
    );
    assert.equal(result.warning, null);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("checkProvenanceAngleCoverage: additiveAngles widens the enforcement pool to the catalog (catalog angle is not foreign)", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "gate-findings-additive-"));
  try {
    await writeFile(path.join(repoRoot, ".devloops"), [
      "version: 1",
      "gates:",
      "  anglePool: [dry, catalog-extra]",
      "  preApproval:",
      "    angles:",
      "      - dry",
      // The shipped extension-defaults.yaml also configures preApproval with a
      // mandatory pr-checklist angle, merged by name (D3) — disable it
      // here so this test's minimal contract (dry + the additive catalog) is
      // the whole mandatory-angle picture.
      "      - name: pr-checklist",
      "        enabled: false",
      "      - name: holistic",
      "        enabled: false",
      "    dynamic:",
      "      additive: true",
      "",
    ].join("\n"), "utf8");
    const result = await checkProvenanceAngleCoverage(
      { perAngle: [{ angle: "dry" }, { angle: "catalog-extra" }] },
      "pre_approval_gate",
      { repoRoot },
    );
    assert.equal(result.warning, null);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("a legacy defer-severity finding normalizes to low in the written log", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-legacy-"));
  try {
    const result = await writeGateFindingsLog({
      repo: "o/n",
      pr: 7,
      gate: "draft_gate",
      headSha: "a1".repeat(20),
      verdict: "findings_present",
      findings: JSON.stringify([{ severity: "defer", angle: "docs", summary: "legacy entry" }]),
      tmpRoot: tmpDir,
    });
    const parsed = JSON.parse(await readFile(result.path, "utf8"));
    assert.equal(parsed.findings[0].severity, "low"); // "defer" normalizes to canonical "low"
    assert.equal(parsed.findings[0].disposition, "unjudged");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

// #1616: write-gate-findings-log threads the consolidator's computed
// overallVerdict (carried in consolidate-fanin.mjs's --ledger-out wrapper
// `{ overallVerdict, findings }`) into the durable ledger, so
// upsert-checkpoint-verdict.mjs can enforce verdict consistency against the
// value the fan-in actually computed — not whatever a caller hand-passed as
// --verdict. A bare-array input (legacy/hand-authored) leaves overallVerdict
// absent and writes byte-identically to before.
test("#1616: writeGateFindingsLog persists overallVerdict from the {overallVerdict,findings} wrapper", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-ov-"));
  try {
    const findings = [{ severity: "must-fix", angle: "scope", summary: "blocking finding" }];
    const result = await writeGateFindingsLog({
      repo: "o/n",
      pr: 7,
      gate: "draft_gate",
      headSha: "a1".repeat(20),
      verdict: "findings_present",
      findings: JSON.stringify({ overallVerdict: "findings_present", findings }),
      tmpRoot: tmpDir,
    });
    const parsed = JSON.parse(await readFile(result.path, "utf8"));
    assert.equal(parsed.overallVerdict, "findings_present");
    assert.equal(parsed.findings.length, 1);
    assert.equal(parsed.findings[0].severity, "high"); // "must-fix" normalizes to canonical "high"
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("--inline-reason records inlineReason on an inline ledger, is dropped on fanout_fanin and refuses an empty value", async () => {
  const argv = (...extra) => ["--repo", "o/n", "--pr", "7", "--gate", "draft_gate", "--head-sha", "a1".repeat(20), "--verdict", "clean", "--findings", "[]", ...extra];
  assert.equal(parseWriteGateFindingsLogCliArgs(argv("--inline-reason", "  small   diff ")).inlineReason, "small diff");
  assert.throws(() => parseWriteGateFindingsLogCliArgs(argv("--inline-reason", "   ")), /--inline-reason must be a non-empty string/);
  assert.throws(() => parseWriteGateFindingsLogCliArgs(argv("--inline-reason", "x".repeat(2001))), /--inline-reason must be at most 2000 characters/);
  assert.equal(parseWriteGateFindingsLogCliArgs(argv("--inline-reason", "x".repeat(2000))).inlineReason.length, 2000);
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-inline-reason-"));
  try {
    const base = { repo: "o/n", pr: 7, headSha: "a1".repeat(20), verdict: "clean", findings: "[]", tmpRoot: tmpDir, inlineReason: "small diff" };
    const read = async (opts) => JSON.parse(await readFile((await writeGateFindingsLog({ ...base, ...opts })).path, "utf8"));
    assert.equal((await read({ gate: "draft_gate", executionMode: "inline_single_agent" })).inlineReason, "small diff");
    assert.equal("inlineReason" in await read({ gate: "review", executionMode: "fanout_fanin" }), false);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("an inline draft_gate and pre_approval_gate ledger records overallVerdict and an inline review ledger does not", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-inline-verdict-"));
  try {
    const base = { repo: "o/n", pr: 7, headSha: "a1".repeat(20), verdict: "clean", findings: "[]", tmpRoot: tmpDir, executionMode: "inline_single_agent" };
    for (const gate of ["draft_gate", "pre_approval_gate"]) {
      const parsed = JSON.parse(await readFile((await writeGateFindingsLog({ ...base, gate })).path, "utf8"));
      assert.equal(parsed.overallVerdict, "clean", gate);
    }
    const review = JSON.parse(await readFile((await writeGateFindingsLog({ ...base, gate: "review" })).path, "utf8"));
    assert.equal("overallVerdict" in review, false);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog persists the wrapper's verifiedItems union in the durable ledger and refuses a malformed one", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-verified-"));
  try {
    const base = { repo: "o/n", pr: 7, gate: "pre_approval_gate", headSha: "a1".repeat(20), verdict: "clean", tmpRoot: tmpDir };
    const result = await writeGateFindingsLog({
      ...base,
      findings: JSON.stringify({ overallVerdict: "clean", findings: [], verifiedItems: ["item one", " item one ", "item two"] }),
    });
    const parsed = JSON.parse(await readFile(result.path, "utf8"));
    assert.deepEqual(parsed.verifiedItems, ["item one", "item two"]);
    const bare = await writeGateFindingsLog({ ...base, findings: JSON.stringify({ overallVerdict: "clean", findings: [] }) });
    assert.equal("verifiedItems" in JSON.parse(await readFile(bare.path, "utf8")), false);
    for (const verifiedItems of ["item", ["ok", ""], [7]]) {
      await assert.rejects(
        () => writeGateFindingsLog({ ...base, findings: JSON.stringify({ overallVerdict: "clean", findings: [], verifiedItems }) }),
        /"verifiedItems" must be an array of non-empty strings/,
      );
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

// A pre_approval_gate inline round whose context (under the same temp dir) holds `labels`; `labels` undefined writes a context without the field.
async function withInlineLabelRound(labels, fn) {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-labels-"));
  try {
    const round = { repo: "o/n", pr: 7, gate: "pre_approval_gate", headSha: "a1".repeat(20) };
    const contextPath = buildGateContextPath({ ...round, tmpRoot: tmpDir });
    await mkdir(path.dirname(contextPath), { recursive: true });
    await writeFile(contextPath, JSON.stringify(labels === undefined ? { resolvedAngles: [] } : { verifiedItemLabels: labels }), "utf8");
    const wrapper = (verifiedItems) => JSON.stringify({ overallVerdict: "clean", findings: [], verifiedItems });
    await fn({ base: { ...round, verdict: "clean", tmpRoot: tmpDir, contextTmpRoot: tmpDir, executionMode: "inline_single_agent" }, wrapper, logPath: buildLogPath({ ...round, tmpRoot: tmpDir }), tmpDir });
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

test("writeGateFindingsLog refuses verified_items_mismatch for an inline round with row-id entries, lists entries and labels, and writes no log", async () => {
  await withInlineLabelRound(["Checked label", "Open label"], async ({ base, wrapper, logPath }) => {
    const refusal = await writeGateFindingsLog({ ...base, findings: wrapper(["AC9", "DoD4", "Open label"]) }).then(() => null, (error) => error);
    assert.deepEqual(refusal?.refusalPayload, {
      ok: false,
      refusal: "verified_items_mismatch",
      error: refusal?.message,
      recovery: "Rewrite verifiedItems in the --findings or --findings-file input with entries copied from `labels`, then re-run this same write-gate-findings-log.mjs command",
      entries: ["AC9", "DoD4"],
      labels: ["Checked label", "Open label"],
    });
    assert.equal(existsSync(logPath), false);
  });
});

test("writeGateFindingsLog writes the inline log when every verifiedItems entry is an exact label", async () => {
  await withInlineLabelRound(["Checked label", "Open label"], async ({ base, wrapper }) => {
    const result = await writeGateFindingsLog({ ...base, findings: wrapper([" Checked label ", "Open label"]) });
    assert.deepEqual(JSON.parse(await readFile(result.path, "utf8")).verifiedItems, ["Checked label", "Open label"]);
  });
});

test("writeGateFindingsLog keeps today's behavior for an inline round whose context holds no verifiedItemLabels", async () => {
  await withInlineLabelRound(undefined, async ({ base, wrapper }) => {
    const result = await writeGateFindingsLog({ ...base, findings: wrapper(["AC9"]) });
    assert.deepEqual(JSON.parse(await readFile(result.path, "utf8")).verifiedItems, ["AC9"]);
  });
});

test("write-gate-findings-log CLI: the inline verified_items_mismatch refusal prints its typed JSON on stderr, exits 1 and writes no log", async () => {
  await withInlineLabelRound(["Open label"], async ({ base, wrapper, logPath, tmpDir }) => {
    const result = await runNodeHelper(writeGateFindingsLogScript, [
      "--repo", base.repo, "--pr", String(base.pr), "--gate", base.gate, "--head-sha", base.headSha, "--verdict", "clean",
      "--execution-mode", "inline_single_agent", "--findings", wrapper(["AC9"]), "--tmp-root", tmpDir, "--context-tmp-root", tmpDir,
    ], { cwd: tmpDir });
    assert.equal(result.code, 1);
    const payload = JSON.parse(result.stderr);
    assert.equal(payload.refusal, "verified_items_mismatch");
    assert.deepEqual(payload.entries, ["AC9"]);
    assert.deepEqual(payload.labels, ["Open label"]);
    assert.match(payload.recovery, /copied from `labels`/);
    assert.equal(existsSync(logPath), false);
  });
});

test("#1641: writeGateFindingsLog rejects a --verdict contradicting the wrapper overallVerdict", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-ov-conflict-"));
  try {
    // Direction 1: --verdict clean vs wrapper findings_present
    await assert.rejects(
      () => writeGateFindingsLog({
        repo: "o/n",
        pr: 7,
        gate: "draft_gate",
        headSha: "a1".repeat(20),
        verdict: "clean",
        findings: JSON.stringify({ overallVerdict: "findings_present", findings: [] }),
        tmpRoot: tmpDir,
      }),
      (err) => {
        assert.match(err.message, /--verdict "clean"/);
        assert.match(err.message, /"overallVerdict" "findings_present"/);
        assert.match(err.message, /GATE-COMMENT-VERDICT-VALUES/);
        assert.match(err.message, /skills\/docs\/gate-review-comment-contract\.md/);
        return true;
      },
    );
    // No ledger must be written on the rejection. A non-recursive readdir of
    // tmpDir would only ever see the "gate-findings" directory (buildLogPath
    // nests the ledger three levels below tmpRoot), so it can never observe a
    // leak; assert the actual write target is absent instead.
    await assert.rejects(
      () => readFile(buildLogPath({ repo: "o/n", pr: 7, gate: "draft_gate", headSha: "a1".repeat(20), tmpRoot: tmpDir }), "utf8"),
      /ENOENT/,
      "a contradicting pair must not write a ledger before failing",
    );

    // Direction 2: --verdict findings_present vs wrapper clean
    await assert.rejects(
      () => writeGateFindingsLog({
        repo: "o/n",
        pr: 8,
        gate: "draft_gate",
        headSha: "b2".repeat(20),
        verdict: "findings_present",
        findings: JSON.stringify({ overallVerdict: "clean", findings: [] }),
        tmpRoot: tmpDir,
      }),
      (err) => {
        assert.match(err.message, /--verdict "findings_present"/);
        assert.match(err.message, /"overallVerdict" "clean"/);
        return true;
      },
    );

    // Direction 3: --verdict blocked vs wrapper findings_present (issue's
    // Domain bullet names this pair explicitly).
    await assert.rejects(
      () => writeGateFindingsLog({
        repo: "o/n",
        pr: 9,
        gate: "draft_gate",
        headSha: "c3".repeat(20),
        verdict: "blocked",
        findings: JSON.stringify({ overallVerdict: "findings_present", findings: [] }),
        tmpRoot: tmpDir,
      }),
      (err) => {
        assert.match(err.message, /--verdict "blocked"/);
        assert.match(err.message, /"overallVerdict" "findings_present"/);
        return true;
      },
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("#1641: writeGateFindingsLog rejects an invalid or non-string caller --verdict as a domain error, not a contradiction", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-ov-invalid-"));
  try {
    for (const badVerdict of ["bogus", undefined, ["clean"]]) {
      await assert.rejects(
        () => writeGateFindingsLog({
          repo: "o/n",
          pr: 7,
          gate: "draft_gate",
          headSha: "a1".repeat(20),
          verdict: badVerdict,
          findings: JSON.stringify({ overallVerdict: "clean", findings: [] }),
          tmpRoot: tmpDir,
        }),
        (err) => {
          assert.match(err.message, /--verdict must be clean, findings_present, or blocked/);
          assert.doesNotMatch(err.message, /contradicts/);
          return true;
        },
      );
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("#1641: writeGateFindingsLog accepts a matching --verdict + wrapper overallVerdict", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-ov-match-"));
  try {
    const result = await writeGateFindingsLog({
      repo: "o/n",
      pr: 7,
      gate: "draft_gate",
      headSha: "a1".repeat(20),
      verdict: "findings_present",
      findings: JSON.stringify({ overallVerdict: "findings_present", findings: [] }),
      tmpRoot: tmpDir,
    });
    const parsed = JSON.parse(await readFile(result.path, "utf8"));
    assert.equal(parsed.verdict, "findings_present");
    assert.equal(parsed.overallVerdict, "findings_present");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("#1641: writeGateFindingsLog accepts a non-canonical caller --verdict and persists the canonical value", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-ov-noncanonical-"));
  try {
    const result = await writeGateFindingsLog({
      repo: "o/n",
      pr: 7,
      gate: "draft_gate",
      headSha: "a1".repeat(20),
      verdict: " Clean ",
      findings: JSON.stringify({ overallVerdict: "clean", findings: [] }),
      tmpRoot: tmpDir,
    });
    const parsed = JSON.parse(await readFile(result.path, "utf8"));
    assert.equal(parsed.verdict, "clean", "the ledger must persist the canonical verdict, not the raw caller casing/whitespace");
    assert.equal(parsed.overallVerdict, "clean");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("#1641: CLI path — a direct write-gate-findings-log.mjs with a contradicting pair exits 1 with {ok:false,error} and writes no ledger", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-ov-cli-conflict-"));
  try {
    // Wrapper overallVerdict findings_present contradicts --verdict clean.
    const result = await runNodeHelper(writeGateFindingsLogScript, [
      "--repo", "owner/repo",
      "--pr", "42",
      "--gate", "draft_gate",
      "--head-sha", "945391c0abcdef1234567890abcdef1234567890",
      "--verdict", "clean",
      "--findings", JSON.stringify({ overallVerdict: "findings_present", findings: [] }),
      "--tmp-root", tmpDir,
    ], { cwd: tmpDir });

    assert.equal(result.code, 1, "a contradicting pair must exit 1");
    assert.match(result.stderr, /\{"ok":false,"error"/);
    assert.match(result.stderr, /contradicts the wrapper/);
    assert.match(result.stderr, /GATE-COMMENT-VERDICT-VALUES/);

    // No ledger must be written on the rejection. Same non-recursive-readdir
    // caveat as the programmatic-path test above: assert the actual write
    // target is absent instead of scanning tmpDir's top level.
    await assert.rejects(
      () => readFile(buildLogPath({ repo: "owner/repo", pr: 42, gate: "draft_gate", headSha: "945391c0abcdef1234567890abcdef1234567890", tmpRoot: tmpDir }), "utf8"),
      /ENOENT/,
      "a contradicting CLI pair must not write a ledger before failing",
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

// The contradiction-refusal tests above all drive the wrapper through inline
// --findings; this one drives the SAME refusal through --findings-file (a
// wrapper-shaped file). The refusal itself (both the caller-verdict domain
// check and the wrapper-contradiction check) lives in writeGateFindingsLog,
// not in resolveFindingsInput — resolveFindingsInput's shared plumbing only
// parses and unwraps the wrapper identically for both flags, which is why the
// same refusal reaches the findings-file path too.
test("writeGateFindingsLog rejects a --verdict contradicting a --findings-file wrapper overallVerdict", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-ov-file-conflict-"));
  try {
    const findingsFile = path.join(tmpDir, "findings.json");
    await writeFile(findingsFile, JSON.stringify({ overallVerdict: "findings_present", findings: [] }), "utf8");
    await assert.rejects(
      () => writeGateFindingsLog({
        repo: "o/n",
        pr: 7,
        gate: "draft_gate",
        headSha: "a1".repeat(20),
        verdict: "clean",
        findingsFile,
        tmpRoot: tmpDir,
      }),
      (err) => {
        assert.match(err.message, /--verdict "clean"/);
        assert.match(err.message, /"overallVerdict" "findings_present"/);
        assert.match(err.message, /GATE-COMMENT-VERDICT-VALUES/);
        return true;
      },
    );
    // No ledger must be written on the rejection.
    await assert.rejects(
      () => readFile(buildLogPath({ repo: "o/n", pr: 7, gate: "draft_gate", headSha: "a1".repeat(20), tmpRoot: tmpDir }), "utf8"),
      /ENOENT/,
      "a contradicting --findings-file pair must not write a ledger before failing",
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("#1616: writeGateFindingsLog rejects a malformed wrapper overallVerdict", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-ov-bad-"));
  try {
    await assert.rejects(
      () => writeGateFindingsLog({
        repo: "o/n",
        pr: 7,
        gate: "draft_gate",
        headSha: "a1".repeat(20),
        verdict: "clean",
        findings: JSON.stringify({ overallVerdict: "bogus", findings: [] }),
        tmpRoot: tmpDir,
      }),
      /"overallVerdict" must be one of: clean, findings_present, or blocked/,
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

// The verdict domain guard previously lived only inside the wrapper branch —
// a bare-array input (no overallVerdict) skipped it entirely and would have
// persisted an invalid/non-string --verdict straight into the ledger.
test("writeGateFindingsLog rejects an invalid --verdict on a bare-array input (no wrapper) as a domain error", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-bare-invalid-verdict-"));
  try {
    for (const badVerdict of ["bogus", undefined, ["clean"]]) {
      await assert.rejects(
        () => writeGateFindingsLog({
          repo: "o/n",
          pr: 7,
          gate: "draft_gate",
          headSha: "a1".repeat(20),
          verdict: badVerdict,
          findings: "[]",
          tmpRoot: tmpDir,
        }),
        /--verdict must be clean, findings_present, or blocked/,
      );
    }
    await assert.rejects(
      () => readFile(buildLogPath({ repo: "o/n", pr: 7, gate: "draft_gate", headSha: "a1".repeat(20), tmpRoot: tmpDir }), "utf8"),
      /ENOENT/,
      "an invalid bare-array verdict must not write a ledger before failing",
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

// The bare-array path (no overallVerdict wrapper) is the one the canonical-
// persistence acceptance criterion actually changed: before this change the
// ledger persisted the raw --verdict string unchanged on this path. Pinning
// canonicalization only through a wrapper-shaped payload (as the test above
// does) leaves this half unasserted — a regression that dropped the hoisted
// normalization while keeping the hoisted rejection would still pass every
// other test in this suite.
test("writeGateFindingsLog canonicalizes a non-canonical caller --verdict on a bare-array input (no wrapper)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-bare-noncanonical-"));
  try {
    const result = await writeGateFindingsLog({
      repo: "o/n",
      pr: 7,
      gate: "review",
      headSha: "a1".repeat(20),
      verdict: " Clean ",
      findings: "[]",
      tmpRoot: tmpDir,
    });
    const parsed = JSON.parse(await readFile(result.path, "utf8"));
    assert.equal(parsed.verdict, "clean", "a bare-array write must persist the canonical verdict, not the raw caller casing/whitespace");
    assert.ok(!("overallVerdict" in parsed), "a bare-array input must not synthesize an overallVerdict");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

// The no-mutation clause: writeGateFindingsLog persists the canonical verdict
// into the ledger without mutating the caller-supplied options object, since
// a programmatic caller may reuse one options object across calls. A snapshot
// comparison catches an in-place mutant (e.g. options.verdict = callerVerdict)
// that would otherwise pass every other test in this suite unnoticed.
test("writeGateFindingsLog does not mutate the caller-supplied options object", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-no-mutate-"));
  try {
    const options = {
      repo: "o/n",
      pr: 7,
      gate: "draft_gate",
      headSha: "a1".repeat(20),
      verdict: " Clean ",
      findings: "[]",
      tmpRoot: tmpDir,
    };
    const snapshot = structuredClone(options);
    await writeGateFindingsLog(options);
    assert.deepEqual(options, snapshot, "writeGateFindingsLog must not mutate the caller-supplied options object");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

// normalizeVerdict coerces via String(), so an array-wrapped wrapper verdict
// like ["clean"] stringifies to the bare string "clean" — without a typeof
// guard BEFORE normalization this would silently pass as a valid wrapper
// instead of being rejected as malformed.
test("writeGateFindingsLog rejects an array-wrapped wrapper overallVerdict instead of string-coercing it", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-ov-array-"));
  try {
    await assert.rejects(
      () => writeGateFindingsLog({
        repo: "o/n",
        pr: 7,
        gate: "draft_gate",
        headSha: "a1".repeat(20),
        verdict: "clean",
        findings: JSON.stringify({ overallVerdict: ["clean"], findings: [] }),
        tmpRoot: tmpDir,
      }),
      /"overallVerdict" must be one of: clean, findings_present, or blocked/,
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("#1616: writeGateFindingsLog omits overallVerdict for a bare-array input (legacy unchanged)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-ov-absent-"));
  try {
    const result = await writeGateFindingsLog({
      repo: "o/n",
      pr: 7,
      gate: "review",
      headSha: "a1".repeat(20),
      verdict: "clean",
      findings: JSON.stringify([]),
      tmpRoot: tmpDir,
    });
    const parsed = JSON.parse(await readFile(result.path, "utf8"));
    assert.ok(!("overallVerdict" in parsed), "a bare-array input must not synthesize an overallVerdict");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

// #1525: the --judge-verdict flag enriches findings with the judge agent's
// relevance-based dispositions (act/defer/reject + rationale + follow-up
// drafts) before writing the ledger, and records the scope-drift verdict.
test("writeGateFindingsLog enriches findings from --judge-verdict and records scopeDrift (#1525)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-judge-"));
  try {
    const judgeVerdictPath = path.join(tmpDir, "judge-verdict.json");
    await writeFile(judgeVerdictPath, JSON.stringify({
      headSha: "abc1234567890abcdef000000000000000000000",
      scopeDrift: { verdict: "drift_detected", rationale: "diff adds a CLI flag not in any AC", driftedAreas: ["cli surface"] },
      dispositions: [
        { index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "fixes the defect named in AC-1", criterion: "AC-1" },
        { index: 1, disposition: "reject", title: "t", detail: "d", fix: "f", reason: "r", rationale: "style churn excluded by non-goal 3", criterion: "Non-goal 3" },
      ],
    }), "utf8");

    const result = await writeGateFindingsLog({
      repo: "owner/repo",
      pr: 42,
      gate: "draft_gate",
      headSha: "abc1234567890abcdef000000000000000000000",
      verdict: "findings_present",
      findings: JSON.stringify([
        { severity: "must-fix", angle: "correctness", summary: "null deref", disposition: "accepted-for-fix" },
        { severity: "low", angle: "docs", summary: "rename variable", disposition: "deferred" },
      ]),
      judgeVerdict: judgeVerdictPath,
      tmpRoot: tmpDir,
    });

    assert.equal(result.ok, true);
    const fullPath = path.join(tmpDir, "gate-findings", "owner-repo", "pr-42", "draft_gate-abc1234567890abcdef000000000000000000000.json");
    const parsed = JSON.parse(await readFile(fullPath, "utf8"));
    assert.equal(parsed.findings[0].judgeDisposition, "act");
    assert.equal(parsed.findings[0].judgeRationale, "fixes the defect named in AC-1");
    assert.equal(parsed.findings[1].judgeDisposition, "reject");
    assert.equal(parsed.scopeDrift.verdict, "drift_detected");
    assert.deepEqual(parsed.scopeDrift.driftedAreas, ["cli surface"]);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

// Round cap: `resurfaces` stays only for a closed prior round's act fingerprint; a past-cap defer/reject is cap-closed.
const CAP_HEAD = "c".repeat(40);
const capPriorHeads = ["1", "2", "3"].map((c) => c.repeat(40));
async function writeCapPrior(tmpDir, { pr = 42, head, findings, gate = "draft_gate" }) {
  // The pinned --tmp-root (prior act items) and the canonical <repoRoot>/tmp (round-cap state) both hold the prior round.
  for (const root of [tmpDir, path.join(tmpDir, "tmp")]) {
    const dir = path.join(root, "gate-findings", "owner-repo", `pr-${pr}`);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, `${gate}-${head}.json`), JSON.stringify({
      repo: "owner/repo", pr, gate, headSha: head, verdict: "findings_present", loggedAt: `2026-11-0${head[0]}T00:00:00.000Z`, findings,
    }), "utf8");
  }
  // The seeded heads are not commits of the fixture repository, so the round count still probes git for a base merge: a failed probe counts the round (conservative, the cap is reached sooner). The context artifact supplies the PR base for that probe.
  const ctx = path.resolve(tmpDir, buildGateContextPath({ repo: "owner/repo", pr, gate, headSha: CAP_HEAD, tmpRoot: tmpDir }));
  await mkdir(path.dirname(ctx), { recursive: true });
  await writeFile(ctx, JSON.stringify({ baseFreshness: { base: "main" } }), "utf8");
}
async function writeCapRound(tmpDir, rawFindings, dispositions) {
  const judgeVerdict = path.join(tmpDir, "judge-verdict.json");
  await writeFile(judgeVerdict, JSON.stringify({
    headSha: CAP_HEAD,
    scopeDrift: { verdict: "within_scope", rationale: "r", driftedAreas: [] },
    dispositions: dispositions.map((d, index) => ({ index, title: "t", detail: "d", fix: "f", reason: "r", rationale: "why", ...d })),
  }), "utf8");
  // Pin the cap so the checked-in .devloops cannot change the round numbers asserted below.
  await writeFile(path.join(tmpDir, ".devloops"), "version: 1\ngates:\n  draft:\n    maxReviewRounds: 4\n", "utf8");
  await writeGateFindingsLog({
    repo: "owner/repo", pr: 42, gate: "draft_gate", headSha: CAP_HEAD, verdict: "findings_present",
    findings: JSON.stringify(rawFindings), judgeVerdict, tmpRoot: tmpDir,
  }, { repoRoot: tmpDir });
  return JSON.parse(await readFile(path.join(tmpDir, "gate-findings", "owner-repo", "pr-42", `draft_gate-${CAP_HEAD}.json`), "utf8")).findings;
}

test("writeGateFindingsLog counts rounds from the custom --tmp-root it persists to, without seeded ledgers (GATE-EXEC-LOW-ROUND-FLOOR)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-cap-root-"));
  try {
    const custom = path.join(tmpDir, "custom-root");
    await writeFile(path.join(tmpDir, ".devloops"), "version: 1\ngates:\n  draft:\n    maxReviewRounds: 4\n", "utf8");
    // Successive writes to the custom root: a nit act holds in round 1 and rejects in round 2.
    const results = [];
    // The heads are not commits of any repository, so the PR base comes from a context artifact in the custom root.
    const ctx = path.resolve(custom, buildGateContextPath({ repo: "owner/repo", pr: 42, gate: "draft_gate", headSha: capPriorHeads[1], tmpRoot: custom }));
    await mkdir(path.dirname(ctx), { recursive: true });
    await writeFile(ctx, JSON.stringify({ baseFreshness: { base: "main" } }), "utf8");
    for (const headSha of [capPriorHeads[0], capPriorHeads[1]]) {
      const judgeVerdict = path.join(tmpDir, `judge-${headSha[0]}.json`);
      await writeFile(judgeVerdict, JSON.stringify({
        headSha,
        scopeDrift: { verdict: "within_scope", rationale: "r", driftedAreas: [] },
        dispositions: [{ index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "why" }],
      }), "utf8");
      await writeGateFindingsLog({
        repo: "owner/repo", pr: 42, gate: "draft_gate", headSha, verdict: "findings_present",
        findings: JSON.stringify([{ severity: "nit", angle: "docs", summary: "tidy comment" }]), judgeVerdict, tmpRoot: custom,
      }, { repoRoot: tmpDir });
      results.push(JSON.parse(await readFile(path.join(custom, "gate-findings", "owner-repo", "pr-42", `draft_gate-${headSha}.json`), "utf8")).findings[0].judgeDisposition);
    }
    assert.deepEqual(results, ["act", "reject"]);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog at pre_approval_gate keeps a judge-acted low as act (#2724 wiring, ADR 4083)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-pre-approval-"));
  try {
    const judgeVerdict = path.join(tmpDir, "judge-verdict.json");
    await writeFile(judgeVerdict, JSON.stringify({
      headSha: CAP_HEAD,
      scopeDrift: { verdict: "within_scope", rationale: "r", driftedAreas: [] },
      dispositions: [{ index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "why" }],
    }), "utf8");
    await writeGateFindingsLog({
      repo: "owner/repo", pr: 42, gate: "pre_approval_gate", headSha: CAP_HEAD, verdict: "findings_present",
      findings: JSON.stringify([{ severity: "low", angle: "docs", summary: "tidy wording" }]), judgeVerdict, tmpRoot: tmpDir,
    }, { repoRoot: tmpDir });
    const [finding] = JSON.parse(await readFile(path.join(tmpDir, "gate-findings", "owner-repo", "pr-42", `pre_approval_gate-${CAP_HEAD}.json`), "utf8")).findings;
    assert.equal(finding.judgeDisposition, "act");
    assert.equal(finding.judgeReason, "r");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog keeps resurfaces only for a closed prior round's act fingerprint", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-resurfaces-"));
  try {
    const prior = { severity: "medium", angle: "correctness", summary: "guard missing", files: ["src/a.mjs"], line: 4, judgeDisposition: "act" };
    const foreign = { severity: "medium", angle: "correctness", summary: "foreign guard", files: ["src/f.mjs"], line: 4, judgeDisposition: "act" };
    await writeCapPrior(tmpDir, { head: capPriorHeads[0], findings: [prior] });
    await writeCapPrior(tmpDir, { pr: 43, head: capPriorHeads[1], findings: [foreign] });
    const valid = fingerprintFinding(prior);
    const raw = ["one", "two", "three", "four"].map((summary) => ({ severity: "medium", angle: "correctness", summary, files: ["src/a.mjs"], line: 9 }));
    const findings = await writeCapRound(tmpDir, raw, [
      { disposition: "act", resurfaces: valid },
      { disposition: "act", resurfaces: "ffffffffffffffff" },
      { disposition: "act", resurfaces: fingerprintFinding(foreign) },
      { disposition: "act" },
    ]);
    assert.deepEqual(findings.map((f) => f.resurfaces), [valid, undefined, undefined, undefined]);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog drops resurfaces when the finding sits in a different file than the prior act item", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-resurfaces-file-"));
  try {
    const prior = { severity: "medium", angle: "correctness", summary: "guard missing", files: ["src/a.mjs"], line: 4, judgeDisposition: "act" };
    await writeCapPrior(tmpDir, { head: capPriorHeads[0], findings: [prior] });
    const raw = [
      { severity: "medium", angle: "correctness", summary: "same file", files: ["src/a.mjs"], line: 9 },
      { severity: "medium", angle: "correctness", summary: "other file", files: ["src/b.mjs"], line: 9 },
    ];
    const resurfaces = fingerprintFinding(prior);
    const findings = await writeCapRound(tmpDir, raw, [{ disposition: "act", resurfaces }, { disposition: "act", resurfaces }]);
    assert.deepEqual(findings.map((f) => f.resurfaces), [resurfaces, undefined]);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog records capClosed on a past-cap defer or reject, never on act or a locatable question", async () => {
  const raw = [
    { severity: "low", angle: "docs", summary: "low deferred" },
    { severity: "nit", angle: "docs", summary: "nit rejected" },
    { severity: "question", angle: "scope", summary: "locatable question", files: ["src/q.mjs"], line: 2 },
    { severity: "question", angle: "scope", summary: "body question" },
    { severity: "medium", angle: "correctness", summary: "still act" },
  ];
  const dispositions = [
    { disposition: "defer", lowException: "regression", followUpDraft: { title: "t", body: "b" } },
    { disposition: "reject" }, { disposition: "reject" }, { disposition: "reject" }, { disposition: "act" },
  ];
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-capclosed-"));
  try {
    for (const head of capPriorHeads.slice(0, 2)) await writeCapPrior(tmpDir, { head, findings: [] });
    const below = await writeCapRound(tmpDir, raw, dispositions);
    assert.deepEqual(below.map((f) => f.capClosed), Array(5).fill(undefined), "round 3 is below the cap of 4");
    await writeCapPrior(tmpDir, { head: capPriorHeads[2], findings: [] });
    const past = await writeCapRound(tmpDir, raw, dispositions);
    assert.deepEqual(past.map((f) => f.capClosed), [
      { judgeDisposition: "defer", severity: "low", round: 5, cap: 4 },
      { judgeDisposition: "reject", severity: "nit", round: 5, cap: 4 },
      undefined,
      { judgeDisposition: "reject", severity: "question", round: 5, cap: 4 },
      undefined,
    ]);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("resolveDraftRoundCap keeps the raw count for prBase null and reads the recorded context base for an omitted prBase", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-capbase-null-"));
  try {
    const git = (...args) => runGitFixture(tmpDir, args);
    initGitFixture(tmpDir, { branch: "main", commit: null });
    await writeFile(path.join(tmpDir, "a.txt"), "a", "utf8");
    git("add", "a.txt"); git("commit", "-q", "-m", "m0");
    git("checkout", "-q", "-b", "feature");
    await writeFile(path.join(tmpDir, "own.txt"), "own", "utf8");
    git("add", "own.txt"); git("commit", "-q", "-m", "own");
    const ownHead = git("rev-parse", "HEAD");
    git("checkout", "-q", "main");
    await writeFile(path.join(tmpDir, "b.txt"), "b", "utf8");
    git("add", "b.txt"); git("commit", "-q", "-m", "m1");
    git("update-ref", "refs/remotes/origin/main", "main");
    git("checkout", "-q", "feature");
    git("merge", "-q", "--no-ff", "-m", "merge main", "main");
    const mergeHead = git("rev-parse", "HEAD");
    await writeCapPrior(tmpDir, { head: ownHead, findings: [] });
    await writeFile(path.join(tmpDir, ".devloops"), "version: 1\ngates:\n  draft:\n    maxReviewRounds: 4\n", "utf8");
    const input = { repo: "owner/repo", pr: 42, gate: "draft_gate", headSha: mergeHead, tmpRoot: tmpDir };
    const ctx = path.resolve(tmpDir, buildGateContextPath({ ...input, tmpRoot: "tmp" }));
    await mkdir(path.dirname(ctx), { recursive: true });
    await writeFile(ctx, JSON.stringify({ baseFreshness: { base: "main" } }), "utf8");
    assert.equal((await resolveDraftRoundCap(input, { repoRoot: tmpDir, prBase: null })).round, 2, "prBase null skips the context base: the base-merge round counts");
    assert.equal((await resolveDraftRoundCap(input, { repoRoot: tmpDir })).round, 1, "an omitted prBase reads the recorded base: the base-merge round is forced and never counts");
    // The artifact under the ledger tmp root (not the checkout's own tmp) gives the same count, so the round never depends on the caller's checkout.
    await rm(path.join(tmpDir, "tmp"), { recursive: true, force: true });
    await assert.rejects(resolveDraftRoundCap(input, { repoRoot: tmpDir }), /round_cap_base_unresolved.*pass --context-tmp-root/, "no context artifact anywhere and a prior round at another head: refuse instead of a silent raw count");
    assert.equal((await resolveDraftRoundCap(input, { repoRoot: tmpDir, prBase: null })).round, 2, "an explicit prBase null keeps the raw count");
    const ledgerRootCtx = path.resolve(tmpDir, buildGateContextPath(input));
    await mkdir(path.dirname(ledgerRootCtx), { recursive: true });
    await writeFile(ledgerRootCtx, JSON.stringify({ baseFreshness: { base: "main" } }), "utf8");
    assert.equal((await resolveDraftRoundCap(input, { repoRoot: tmpDir })).round, 1, "the context under the ledger tmp root is read without --context-tmp-root");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("resolveDraftRoundCap refuses when the merge probe fails because a prior round head is absent from the repository", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-capbase-missing-head-"));
  try {
    const git = (...args) => runGitFixture(tmpDir, args);
    initGitFixture(tmpDir, { branch: "main", commit: null });
    await writeFile(path.join(tmpDir, "a.txt"), "a", "utf8");
    git("add", "a.txt"); git("commit", "-q", "-m", "m0");
    const presentHead = git("rev-parse", "HEAD");
    await writeFile(path.join(tmpDir, ".devloops"), "version: 1\ngates:\n  draft:\n    maxReviewRounds: 4\n", "utf8");
    const input = { repo: "owner/repo", pr: 42, gate: "draft_gate", headSha: presentHead, tmpRoot: tmpDir };
    await writeCapPrior(tmpDir, { head: "f".repeat(40), findings: [] });
    await assert.rejects(resolveDraftRoundCap(input, { repoRoot: tmpDir }), /round_cap_base_unresolved.*pass --context-tmp-root/, "a prior head absent from the repository makes rev-list exit nonzero: refuse, never a silent raw count");
    assert.equal((await resolveDraftRoundCap(input, { repoRoot: tmpDir, prBase: null })).round, 2, "an explicit prBase null keeps the raw count without probing");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog counts the live same-head ledger it retains, so its round equals the post-write count", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-capclosed-rewrite-"));
  try {
    for (const head of capPriorHeads.slice(0, 2)) await writeCapPrior(tmpDir, { head, findings: [] });
    const low = { severity: "low", angle: "docs", summary: "low deferred" };
    const defer = [{ disposition: "defer", lowException: "regression", followUpDraft: { title: "t", body: "b" } }];
    const first = await writeCapRound(tmpDir, [low], defer);
    assert.equal(first[0].capClosed, undefined, "round 3 is below the cap of 4");
    const rewrite = await writeCapRound(tmpDir, [low], defer);
    // judge-pass runs after the round's durable ledger write and counts retained rounds only; it must report the writer's round.
    const judgePassState = await resolveDraftRoundCap({ repo: "owner/repo", pr: 42, gate: "draft_gate", headSha: CAP_HEAD, tmpRoot: tmpDir }, { repoRoot: tmpDir });
    assert.equal(judgePassState.round, rewrite[0].capClosed.round);
    assert.deepEqual(rewrite[0].capClosed, { judgeDisposition: "defer", severity: "low", round: 4, cap: 4 });
    const post = await countCompletedRounds({ repo: "owner/repo", pr: 42, gate: "draft_gate", headSha: CAP_HEAD, tmpRoot: tmpDir }, { repoRoot: tmpDir });
    assert.equal(post, 4, "post-write readers count the same round as the writer");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("4819: the writer and the poster give one round number for a stamped draft rerun, and a stamped plan without an earlier log counts", async () => {
  for (const [earlierAtHead, round] of [[true, 4], [false, 5]]) {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-rerun-round-"));
    try {
      for (const head of capPriorHeads) await writeCapPrior(tmpDir, { head, findings: [] });
      // The retained superseded round of this head (or, for the counter case, of a fourth head).
      const head = earlierAtHead ? CAP_HEAD : "4".repeat(40);
      for (const root of [tmpDir, path.join(tmpDir, "tmp")]) {
        await writeFile(path.join(root, "gate-findings", "owner-repo", "pr-42", `draft_gate-${head}.round-1.json`), JSON.stringify({ repo: "owner/repo", pr: 42, gate: "draft_gate", headSha: head, verdict: "findings_present", loggedAt: "2026-11-05T00:00:00.000Z", findings: [] }));
      }
      const contextDir = path.join(tmpDir, "tmp", "gate-context", "owner-repo", "pr-42");
      await mkdir(contextDir, { recursive: true });
      await writeFile(path.join(contextDir, `draft_gate-${CAP_HEAD}.emit-plan.json`), JSON.stringify({ ok: true, repo: "owner/repo", pr: 42, gate: "draft_gate", headSha: CAP_HEAD, roundId: "r2000-aa", bodyOnlyRerun: true, count: 2, units: [{ angles: ["pr-description"], group: null }, { angles: ["holistic"], group: null }] }));
      await writeFile(path.join(contextDir, `draft_gate-${CAP_HEAD}.fanin-ledger.json`), JSON.stringify({ overallVerdict: "findings_present", findings: [{ severity: "low", angle: "holistic", summary: "low deferred" }], provenance: { distinctReviewers: 2, perAngle: [{ angle: "pr-description", reviewer: "review-a" }, { angle: "holistic", reviewer: "review-b" }] } }));
      const written = await writeCapRound(tmpDir, [{ severity: "low", angle: "holistic", summary: "low deferred" }], [{ disposition: "defer", lowException: "regression", followUpDraft: { title: "t", body: "b" } }]);
      assert.equal(written[0].capClosed.round, round);
      assert.equal(await countCompletedRounds({ repo: "owner/repo", pr: 42, gate: "draft_gate", headSha: CAP_HEAD, tmpRoot: tmpDir }, { repoRoot: tmpDir }), round, "the poster reads the same number");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  }
});

test("writeGateFindingsLog does not count an unjudged live same-head ledger it replaces, so its round equals the post-write count", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-capclosed-unjudged-"));
  try {
    for (const head of capPriorHeads.slice(0, 2)) await writeCapPrior(tmpDir, { head, findings: [] });
    await writeCapPrior(tmpDir, { head: CAP_HEAD, findings: [{ severity: "low", angle: "docs", summary: "unjudged" }] });
    const low = { severity: "low", angle: "docs", summary: "low deferred" };
    const written = await writeCapRound(tmpDir, [low], [{ disposition: "defer", followUpDraft: { title: "t", body: "b" } }]);
    assert.equal(written[0].capClosed, undefined, "round 3 is below the cap of 4: the replaced unjudged ledger is not a round");
    const post = await countCompletedRounds({ repo: "owner/repo", pr: 42, gate: "draft_gate", headSha: CAP_HEAD, tmpRoot: tmpDir }, { repoRoot: tmpDir });
    assert.equal(post, 3, "the writer round equals the post-write count");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog records capClosed on a past-cap medium reject and refuses a high defer or a missing disposition", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-capclosed-sev-"));
  try {
    for (const head of capPriorHeads) await writeCapPrior(tmpDir, { head, findings: [] });
    const medium = { severity: "medium", angle: "correctness", summary: "medium rejected" };
    const past = await writeCapRound(tmpDir, [medium], [{ disposition: "reject" }]);
    assert.deepEqual(past.map((f) => f.capClosed), [{ judgeDisposition: "reject", severity: "medium", round: 4, cap: 4 }]);
    const high = { severity: "high", angle: "correctness", summary: "high deferred" };
    await assert.rejects(writeCapRound(tmpDir, [high], [{ disposition: "defer", followUpDraft: { title: "t", body: "b" } }]), /defers a cluster whose severity is high.*GATE-EXEC-THREAD-DISPOSITION/);
    await assert.rejects(writeCapRound(tmpDir, [medium], []), /judge verdict does not dispose 1 cluster\(s\)/);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog persists the caller verdict as overallVerdict on a draft_gate inline write from a bare array", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-inline-overall-"));
  try {
    const head = "abc1234567890abcdef000000000000000000000";
    const write = (gate, executionMode) => writeGateFindingsLog({
      repo: "owner/repo", pr: 42, gate, headSha: head, verdict: "clean", findings: "[]", executionMode, tmpRoot: tmpDir,
    }, { repoRoot: tmpDir }).then(() => readFile(path.join(tmpDir, "gate-findings", "owner-repo", "pr-42", `${gate}-${head}.json`), "utf8")).then(JSON.parse);
    assert.equal((await write("draft_gate", "inline_single_agent")).overallVerdict, "clean");
    assert.equal((await write("pre_approval_gate", "inline_single_agent")).overallVerdict, "clean");
    assert.equal((await write("review", "inline_single_agent")).overallVerdict, undefined);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog fingerprints every finding of an inline log and adds none to a fan-out finding", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-inline-fp-"));
  try {
    const findings = [
      { severity: "low", angle: "scope", summary: "with a file", files: ["src/a.mjs"], line: 3 },
      { severity: "low", angle: "docs", summary: "without a file" },
    ];
    const write = async (executionMode, input) => JSON.parse(await readFile((await writeGateFindingsLog({
      repo: "owner/repo", pr: 42, gate: "review", headSha: "abc1234567890abcdef000000000000000000000", verdict: "findings_present", findings: JSON.stringify(input), executionMode, tmpRoot: tmpDir,
    }, { repoRoot: tmpDir })).path, "utf8")).findings;
    const supplied = [{ ...findings[0], fingerprint: "0123456789abcdef" }, findings[1]];
    assert.deepEqual((await write("inline_single_agent", supplied)).map((f) => f.fingerprint), findings.map(fingerprintFinding));
    assert.deepEqual((await write("fanout_fanin", findings)).map((f) => "fingerprint" in f), [false, false]);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog refuses a projected judge defer that reaches a high cluster member", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-judge-"));
  try {
    const judgeVerdictPath = path.join(tmpDir, "judge-verdict.json");
    const act = { disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "in scope" };
    const defer = { disposition: "defer", title: "t", detail: "d", fix: "f", reason: "r", rationale: "follow-up", followUpDraft: { title: "t", body: "b" } };
    await writeFile(judgeVerdictPath, JSON.stringify({
      headSha: "abc1234567890abcdef000000000000000000000",
      scopeDrift: { verdict: "within_scope", rationale: "none", driftedAreas: [] },
      dispositions: [{ index: 0, ...defer }, { index: 1, ...act }],
    }), "utf8");
    await assert.rejects(writeGateFindingsLog({
      repo: "owner/repo",
      pr: 42,
      gate: "draft_gate",
      headSha: "abc1234567890abcdef000000000000000000000",
      verdict: "findings_present",
      findings: JSON.stringify([
        { severity: "low", angle: "correctness", summary: "null deref (low)", files: ["src/x.mjs"], line: 10, recommendation: "add a null guard", disposition: "deferred" },
        { severity: "high", angle: "security", summary: "null deref (high)", files: ["src/x.mjs"], line: 10, recommendation: "add a null guard", disposition: "accepted-for-fix" },
      ]),
      judgeVerdict: judgeVerdictPath,
      tmpRoot: tmpDir,
    }), /never deferred/);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog projects the representative's judge disposition onto cluster members (PR 2905)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-cluster-"));
  try {
    const headSha = "abc1234567890abcdef000000000000000000000";
    const judgeVerdictPath = path.join(tmpDir, "judge-verdict.json");
    await writeFile(judgeVerdictPath, JSON.stringify({
      headSha,
      scopeDrift: { verdict: "within_scope", rationale: "within AC", driftedAreas: [] },
      dispositions: [
        { index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "root cause", criterion: "AC-1" },
        { index: 1, disposition: "reject", title: "t", detail: "d", fix: "f", reason: "r", rationale: "duplicate disposed separately", criterion: "Non-goal 1" },
      ],
    }), "utf8");
    await writeGateFindingsLog({
      repo: "owner/repo",
      pr: 42,
      gate: "review",
      headSha,
      verdict: "findings_present",
      findings: JSON.stringify([
        { severity: "medium", angle: "correctness", summary: "null deref", files: ["src/a.mjs"], line: 10, recommendation: "guard it", disposition: "accepted-for-fix" },
        { severity: "medium", angle: "security", summary: "null deref again", files: ["src/a.mjs"], line: 10, recommendation: "guard it", disposition: "accepted-for-fix" },
      ]),
      judgeVerdict: judgeVerdictPath,
      tmpRoot: tmpDir,
    });
    const fullPath = path.join(tmpDir, "gate-findings", "owner-repo", "pr-42", `review-${headSha}.json`);
    const parsed = JSON.parse(await readFile(fullPath, "utf8"));
    assert.deepEqual(parsed.findings.map((f) => f.judgeDisposition), ["act", "act"]);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

// #2246: the sanctioned shape from the PR 2243 round — a consolidator `clean`
// wrapper (no blocking-severity finding) whose findings the judge acts on at
// non-blocking severities only. write-gate-findings-log must ACCEPT it: the
// caller's --verdict clean matches the wrapper's overallVerdict clean, and the
// act dispositions merely enrich the findings; the ledger is written clean.
test("writeGateFindingsLog accepts a clean wrapper with non-blocking judge-act findings (#2246)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-clean-act-"));
  try {
    const headSha = "abc1234567890abcdef000000000000000000000";
    const judgeVerdictPath = path.join(tmpDir, "judge-verdict.json");
    await writeFile(judgeVerdictPath, JSON.stringify({
      headSha,
      scopeDrift: { verdict: "within_scope", rationale: "within AC", driftedAreas: [] },
      dispositions: [
        { index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "medium in the fix window", criterion: "AC-1" },
        { index: 1, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "cheap polish while here", criterion: "AC-1" },
      ],
    }), "utf8");

    const result = await writeGateFindingsLog({
      repo: "owner/repo",
      pr: 2243,
      gate: "draft_gate",
      headSha,
      verdict: "clean",
      findings: JSON.stringify({
        overallVerdict: "clean",
        findings: [
          { severity: "medium", angle: "correctness", summary: "worth fixing now", disposition: "accepted-for-fix" },
          { severity: "low", angle: "docs", summary: "rename variable", disposition: "accepted-for-fix" },
        ],
      }),
      judgeVerdict: judgeVerdictPath,
      tmpRoot: tmpDir,
    });

    assert.equal(result.ok, true);
    const fullPath = path.join(tmpDir, "gate-findings", "owner-repo", "pr-2243", `draft_gate-${headSha}.json`);
    const parsed = JSON.parse(await readFile(fullPath, "utf8"));
    assert.equal(parsed.verdict, "findings_present", "the caller's matching clean is accepted; the log persists the judged verdict (issue 3105 AC26)");
    assert.equal(parsed.findings[0].judgeDisposition, "act");
    assert.equal(parsed.findings[1].judgeDisposition, "act");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

// The --judge-verdict path inherits applyJudgeDispositions's coverage
// fail-closed check the same as the pure seam and runJudgePass: a verdict
// that leaves a finding undisposed must abort the write rather than persist
// a ledger with a silently-dropped finding.
test("writeGateFindingsLog --judge-verdict fails closed when the verdict does not dispose every finding and writes no ledger", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-judge-coverage-"));
  try {
    const headSha = "d4".repeat(20);
    const judgeVerdictPath = path.join(tmpDir, "judge-verdict.json");
    await writeFile(judgeVerdictPath, JSON.stringify({
      headSha,
      scopeDrift: { verdict: "within_scope", rationale: "matches the briefed AC set", driftedAreas: [] },
      dispositions: [
        { index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "fixes the defect named in AC-1", criterion: "AC-1" },
      ],
    }), "utf8");

    await assert.rejects(
      () => writeGateFindingsLog({
        repo: "o/n",
        pr: 23,
        gate: "draft_gate",
        headSha,
        verdict: "findings_present",
        findings: JSON.stringify([
          { severity: "must-fix", angle: "correctness", summary: "null deref", disposition: "accepted-for-fix" },
          { severity: "low", angle: "docs", summary: "rename variable", disposition: "deferred" },
        ]),
        judgeVerdict: judgeVerdictPath,
        tmpRoot: tmpDir,
      }),
      /does not dispose 1 cluster\(s\) \(clusterIds: 1\)/,
    );
    await assert.rejects(
      () => readFile(buildLogPath({ repo: "o/n", pr: 23, gate: "draft_gate", headSha, tmpRoot: tmpDir }), "utf8"),
      /ENOENT/,
      "an undisposed-finding verdict must not write a ledger",
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

// #1745: a wrapper carrying overallVerdict PLUS --judge-verdict on the same
// call. The judge only enriches findings with act/defer/reject dispositions
// (applyJudgeDispositions); it never revises the round verdict, so the
// write-time contradiction refusal ALWAYS compares --verdict against the
// wrapper's overallVerdict. Arm (b)'s judge artifact is adversarial: it
// rejects the only finding, agreeing with the caller's contradicting "clean"
// verdict rather than the wrapper's "findings_present" — a judge-consulting
// implementation would accept "clean" here, so the refusal firing anyway
// proves the comparison never falls back to the judge artifact's content.
test("#1745: writeGateFindingsLog with wrapper overallVerdict + --judge-verdict: matching --verdict succeeds with enrichment, contradicting --verdict refuses against the wrapper regardless of the judge artifact", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-judge-verdict-conflict-"));
  try {
    const headSha = "c3".repeat(20);
    const judgeVerdictPath = path.join(tmpDir, "judge-verdict.json");
    await writeFile(judgeVerdictPath, JSON.stringify({
      headSha,
      scopeDrift: { verdict: "within_scope", rationale: "matches the briefed AC set", driftedAreas: [] },
      dispositions: [
        { index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "fixes the defect named in AC-1", criterion: "AC-1" },
      ],
    }), "utf8");
    const findings = JSON.stringify({
      overallVerdict: "findings_present",
      findings: [
        { severity: "must-fix", angle: "correctness", summary: "null deref", disposition: "accepted-for-fix" },
      ],
    });

    // (a) A matching --verdict succeeds and judge enrichment is applied.
    const result = await writeGateFindingsLog({
      repo: "o/n",
      pr: 21,
      gate: "draft_gate",
      headSha,
      verdict: "findings_present",
      findings,
      judgeVerdict: judgeVerdictPath,
      tmpRoot: tmpDir,
    });
    assert.equal(result.ok, true);
    const parsed = JSON.parse(await readFile(result.path, "utf8"));
    assert.equal(parsed.overallVerdict, "findings_present");
    assert.equal(parsed.findings[0].judgeDisposition, "act");

    // (b) A contradicting --verdict refuses, naming the wrapper's
    // overallVerdict as the consolidator's authoritative round verdict. This
    // arm's judge artifact is adversarial: it dispositions the only finding
    // "reject" (out of scope), which agrees with the caller's contradicting
    // "clean" verdict, not with the wrapper's "findings_present". A
    // judge-consulting implementation would derive "no actionable findings"
    // from that and accept "clean"; this pin proves the refusal still fires
    // and still names the wrapper as its source regardless of the judge.
    const headShaB = "d4".repeat(20);
    const judgeVerdictPathB = path.join(tmpDir, "judge-verdict-adversarial.json");
    await writeFile(judgeVerdictPathB, JSON.stringify({
      headSha: headShaB,
      scopeDrift: { verdict: "within_scope", rationale: "matches the briefed AC set", driftedAreas: [] },
      dispositions: [
        { index: 0, disposition: "reject", title: "t", detail: "d", fix: "f", reason: "r", rationale: "out of scope against non-goal 3", criterion: "Non-goal 3" },
      ],
    }), "utf8");
    await assert.rejects(
      () => writeGateFindingsLog({
        repo: "o/n",
        pr: 22,
        gate: "draft_gate",
        headSha: headShaB,
        verdict: "clean",
        findings,
        judgeVerdict: judgeVerdictPathB,
        tmpRoot: tmpDir,
      }),
      (err) => {
        assert.match(err.message, /--verdict "clean"/);
        assert.match(err.message, /"overallVerdict" "findings_present"/);
        assert.match(err.message, /consolidator's computed round verdict/);
        assert.match(err.message, /GATE-COMMENT-VERDICT-VALUES/);
        return true;
      },
    );
    await assert.rejects(
      () => readFile(buildLogPath({ repo: "o/n", pr: 22, gate: "draft_gate", headSha: headShaB, tmpRoot: tmpDir }), "utf8"),
      /ENOENT/,
      "a contradicting pair must not write a ledger before failing, even with --judge-verdict attached",
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

// AC25/AC26 (issue 3105): the log carries the judged verdict, and a post-judge write cannot omit the verdict.
test("3105: a judged medium act item persists findings_present over a clean fan-in verdict", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-judged-verdict-"));
  try {
    const headSha = "e5".repeat(20);
    const judgeVerdictPath = path.join(tmpDir, "judge-verdict.json");
    await writeFile(judgeVerdictPath, JSON.stringify({
      headSha,
      scopeDrift: { verdict: "within_scope", rationale: "matches the briefed AC set", driftedAreas: [] },
      dispositions: [{ index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "fixes AC-1", criterion: "AC-1" }],
    }), "utf8");
    const result = await writeGateFindingsLog({
      repo: "o/n", pr: 23, gate: "draft_gate", headSha, verdict: "clean", judgeVerdict: judgeVerdictPath, tmpRoot: tmpDir,
      findings: JSON.stringify({ overallVerdict: "clean", findings: [{ severity: "medium", angle: "correctness", summary: "edge case" }] }),
    });
    const parsed = JSON.parse(await readFile(result.path, "utf8"));
    assert.equal(parsed.findings[0].judgeDisposition, "act");
    assert.equal(parsed.overallVerdict, "findings_present");
    assert.equal(parsed.verdict, "findings_present");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("3105: a write without --judge-verdict refuses judge_verdict_required when the round has a judge verdict, and writes when it has none", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-judge-required-"));
  try {
    const headSha = "f6".repeat(20);
    const base = { repo: "o/n", pr: 24, gate: "draft_gate", headSha, verdict: "clean", tmpRoot: tmpDir, findings: JSON.stringify([]) };
    const written = await writeGateFindingsLog(base);
    assert.equal(written.ok, true);
    const judgeDir = path.resolve(buildGateArtifactPath({ repo: "o/n", pr: 24, gate: "draft_gate", headSha, tmpRoot: tmpDir, dir: "gate-judge" }), "j1-abc123");
    await mkdir(judgeDir, { recursive: true });
    const verdictPath = path.join(judgeDir, "judge-verdict.json");
    await writeFile(verdictPath, "{}", "utf8");
    await assert.rejects(() => writeGateFindingsLog(base), (err) => {
      assert.match(err.message, /^judge_verdict_required:/);
      assert.ok(err.message.includes(verdictPath));
      assert.match(err.message, /--judge-verdict/);
      return true;
    });
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("3105: a judge verdict of an earlier same-head round does not block the next round's pre-judge write", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "gate-findings-judge-earlier-round-"));
  try {
    const headSha = "abc1234567890abcdef000000000000000000000";
    const contextDir = path.join(repoRoot, "tmp", "gate-context", "owner-repo", "pr-49");
    await mkdir(contextDir, { recursive: true });
    await writeFile(path.join(contextDir, `draft_gate-${headSha}.emit-plan.json`), JSON.stringify({ ok: true, repo: "owner/repo", pr: 49, gate: "draft_gate", headSha, roundId: "r2000-aa", count: 2, units: [{ angles: ["pr-description"], group: null }, { angles: ["holistic"], group: null }] }), "utf8");
    await writeFile(path.join(contextDir, `draft_gate-${headSha}.fanin-ledger.json`), JSON.stringify({ overallVerdict: "findings_present", findings: [], provenance: { distinctReviewers: 2, perAngle: [{ angle: "pr-description", reviewer: "review-a" }, { angle: "holistic", reviewer: "review-b" }] } }), "utf8");
    const judgeVerdictAt = async (roundId) => {
      const dir = path.resolve(buildGateArtifactPath({ repo: "owner/repo", pr: 49, gate: "draft_gate", headSha, tmpRoot: path.join(repoRoot, "tmp"), dir: "gate-judge" }), roundId);
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "judge-verdict.json"), "{}", "utf8");
      return path.join(dir, "judge-verdict.json");
    };
    const write = () => writeGateFindingsLog({ repo: "owner/repo", pr: 49, gate: "draft_gate", headSha, findings: JSON.stringify([{ severity: "low", angle: "scope", summary: "s" }]) }, { repoRoot });
    await judgeVerdictAt("j1000-ab");
    assert.equal((await write()).ok, true, "a judge emitted before this round's fan-out plan is ignored");
    const current = await judgeVerdictAt("j3000-cd");
    await assert.rejects(write(), (err) => err.message.startsWith("judge_verdict_required:") && err.message.includes(current));
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("3105: the judged composition keeps blocked, ignores evidence_only act items", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-judged-branches-"));
  try {
    const cases = [
      { name: "blocked", overallVerdict: "blocked", finding: { severity: "high", angle: "correctness", summary: "s" }, extra: {}, expected: "blocked" },
      { name: "evidence_only", overallVerdict: "clean", finding: { severity: "medium", angle: "correctness", summary: "s", remedyKind: "evidence_only" }, extra: {}, expected: "clean" },
    ];
    for (const [i, c] of cases.entries()) {
      const headSha = String(i + 1).repeat(40);
      const judgeVerdictPath = path.join(tmpDir, `judge-verdict-${i}.json`);
      await writeFile(judgeVerdictPath, JSON.stringify({
        headSha,
        scopeDrift: { verdict: "within_scope", rationale: "matches the briefed AC set", driftedAreas: [] },
        dispositions: [{ index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "fixes AC-1", criterion: "AC-1", ...c.extra }],
      }), "utf8");
      const result = await writeGateFindingsLog({
        repo: "o/n", pr: 25, gate: "draft_gate", headSha, verdict: c.overallVerdict, judgeVerdict: judgeVerdictPath, tmpRoot: tmpDir,
        findings: JSON.stringify({ overallVerdict: c.overallVerdict, findings: [c.finding] }),
      });
      const parsed = JSON.parse(await readFile(result.path, "utf8"));
      assert.equal(parsed.verdict, c.expected, `${c.name}: verdict`);
      assert.equal(parsed.overallVerdict, c.expected, `${c.name}: overallVerdict`);
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("3105: the judge_verdict_required guard exempts the review gate and a judge directory without a verdict", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-judge-exempt-"));
  try {
    const headSha = "a7".repeat(20);
    const judgeDirOf = (gate, id) => path.resolve(buildGateArtifactPath({ repo: "o/n", pr: 26, gate, headSha, tmpRoot: tmpDir, dir: "gate-judge" }), id);
    const write = (gate) => writeGateFindingsLog({ repo: "o/n", pr: 26, gate, headSha, verdict: "clean", tmpRoot: tmpDir, findings: JSON.stringify([]) });
    await mkdir(judgeDirOf("draft_gate", "j1-abc123"), { recursive: true });
    assert.equal((await write("draft_gate")).ok, true, "a judge still running (no judge-verdict.json) does not refuse");
    await mkdir(judgeDirOf("review", "j1-abc123"), { recursive: true });
    await writeFile(path.join(judgeDirOf("review", "j1-abc123"), "judge-verdict.json"), "{}", "utf8");
    assert.equal((await write("review")).ok, true, "the review gate is exempt beside a judge verdict");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("3105: with no emit plan a consumed same-head judge does not block the next round, and the refusal names the latest judge verdict", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-judge-consumed-"));
  try {
    const headSha = "b8".repeat(20);
    const judgeDir = (id) => path.resolve(buildGateArtifactPath({ repo: "owner/repo", pr: 27, gate: "draft_gate", headSha, tmpRoot: tmpDir, dir: "gate-judge" }), id);
    const verdictAt = async (id, body) => {
      await mkdir(judgeDir(id), { recursive: true });
      await writeFile(path.join(path.dirname(judgeDir(id)), "judge-emit-plan.json"), JSON.stringify(judgePlanFor({ pr: 27, headSha, gate: "draft_gate", roundId: id })), "utf8");
      const file = path.join(judgeDir(id), "judge-verdict.json");
      await writeFile(file, JSON.stringify(body), "utf8");
      return file;
    };
    const round1 = await verdictAt("j1000-aa", {
      headSha,
      scopeDrift: { verdict: "within_scope", rationale: "matches the briefed AC set", driftedAreas: [] },
      dispositions: [{ index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "fixes AC-1", criterion: "AC-1" }],
    });
    const base = { repo: "owner/repo", pr: 27, gate: "draft_gate", headSha, verdict: "clean", tmpRoot: tmpDir, findings: JSON.stringify([{ severity: "medium", angle: "correctness", summary: "s" }]) };
    assert.equal((await writeGateFindingsLog({ ...base, judgeVerdict: round1 })).ok, true);
    assert.equal((await writeGateFindingsLog(base)).ok, true, "the consumed round-1 judge does not refuse the same-head round 2");
    // Round 3 reaches the consumed round-1 judge only through the retained round-1 ledger.
    assert.equal((await writeGateFindingsLog(base)).ok, true, "the retained round-1 ledger still marks j1000 consumed in round 3");
    // Two unconsumed judges: the refusal names the later one whatever the readdir order.
    await verdictAt("j2000-bb", {});
    const latest = await verdictAt("j3000-cc", {});
    await assert.rejects(() => writeGateFindingsLog({ ...base, findings: JSON.stringify([{ severity: "low", angle: "scope", summary: "s2" }]) }), (err) => err.message.startsWith("judge_verdict_required:") && err.message.includes(latest));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("3105: a judged round accepts --verdict findings_present or clean over a clean wrapper and refuses blocked or an unjudged findings_present", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-judged-verdict-flag-"));
  try {
    const headSha = "c9".repeat(20);
    const judgeVerdictPath = path.join(tmpDir, "judge-verdict.json");
    await writeFile(judgeVerdictPath, JSON.stringify({
      headSha,
      scopeDrift: { verdict: "within_scope", rationale: "matches the briefed AC set", driftedAreas: [] },
      dispositions: [{ index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "fixes AC-1", criterion: "AC-1" }],
    }), "utf8");
    const base = { repo: "o/n", pr: 28, gate: "draft_gate", headSha, tmpRoot: tmpDir, findings: JSON.stringify({ overallVerdict: "clean", findings: [{ severity: "medium", angle: "correctness", summary: "s" }] }) };
    for (const verdict of ["findings_present", "clean"]) {
      const result = await writeGateFindingsLog({ ...base, verdict, judgeVerdict: judgeVerdictPath });
      assert.equal(JSON.parse(await readFile(result.path, "utf8")).verdict, "findings_present", `--verdict ${verdict}: persisted verdict`);
    }
    await assert.rejects(() => writeGateFindingsLog({ ...base, verdict: "blocked", judgeVerdict: judgeVerdictPath }), /contradicts the wrapper/);
    await assert.rejects(() => writeGateFindingsLog({ ...base, verdict: "findings_present" }), /contradicts the wrapper/);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("3105: a judged fan-out round with no --verdict persists findings_present over a clean fan-in ledger", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "gate-findings-judged-no-verdict-"));
  try {
    const headSha = "e2".repeat(20);
    const contextDir = path.join(repoRoot, "tmp", "gate-context", "owner-repo", "pr-50");
    await mkdir(contextDir, { recursive: true });
    await writeFile(path.join(contextDir, `draft_gate-${headSha}.emit-plan.json`), JSON.stringify({ ok: true, repo: "owner/repo", pr: 50, gate: "draft_gate", headSha, roundId: "r2000-aa", count: 2, units: [{ angles: ["pr-description"], group: null }, { angles: ["holistic"], group: null }] }), "utf8");
    await writeFile(path.join(contextDir, `draft_gate-${headSha}.fanin-ledger.json`), JSON.stringify({ overallVerdict: "clean", findings: [], provenance: { distinctReviewers: 2, perAngle: [{ angle: "pr-description", reviewer: "review-a" }, { angle: "holistic", reviewer: "review-b" }] } }), "utf8");
    const judgeVerdict = path.join(repoRoot, "judge-verdict.json");
    await writeFile(judgeVerdict, JSON.stringify({
      headSha,
      scopeDrift: { verdict: "within_scope", rationale: "matches the briefed AC set", driftedAreas: [] },
      dispositions: [{ index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "fixes AC-1", criterion: "AC-1" }],
    }), "utf8");
    const result = await writeGateFindingsLog({ repo: "owner/repo", pr: 50, gate: "draft_gate", headSha, judgeVerdict, findings: JSON.stringify([{ severity: "medium", angle: "holistic", summary: "s" }]) }, { repoRoot });
    assert.equal(result.ok, true);
    assert.equal(JSON.parse(await readFile(result.path, "utf8")).verdict, "findings_present");
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("3105: with no emit plan a superseded judge verdict older than the consumed judge does not block the next round", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-judge-superseded-"));
  try {
    const headSha = "d1".repeat(20);
    const judgeDir = (id) => path.resolve(buildGateArtifactPath({ repo: "owner/repo", pr: 29, gate: "draft_gate", headSha, tmpRoot: tmpDir, dir: "gate-judge" }), id);
    const verdictAt = async (id, body) => {
      await mkdir(judgeDir(id), { recursive: true });
      await writeFile(path.join(path.dirname(judgeDir(id)), "judge-emit-plan.json"), JSON.stringify(judgePlanFor({ pr: 29, headSha, gate: "draft_gate", roundId: id })), "utf8");
      const file = path.join(judgeDir(id), "judge-verdict.json");
      await writeFile(file, JSON.stringify(body), "utf8");
      return file;
    };
    // j1000 is superseded by j2000; its late verdict lands after the judged write consumed j2000.
    const consumed = await verdictAt("j2000-bb", {
      headSha,
      scopeDrift: { verdict: "within_scope", rationale: "matches the briefed AC set", driftedAreas: [] },
      dispositions: [{ index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "fixes AC-1", criterion: "AC-1" }],
    });
    const base = { repo: "owner/repo", pr: 29, gate: "draft_gate", headSha, verdict: "clean", tmpRoot: tmpDir, findings: JSON.stringify([{ severity: "medium", angle: "correctness", summary: "s" }]) };
    assert.equal((await writeGateFindingsLog({ ...base, judgeVerdict: consumed })).ok, true);
    await verdictAt("j1000-aa", {});
    assert.equal((await writeGateFindingsLog(base)).ok, true, "the superseded j1000 verdict is skipped");
    await verdictAt("j3000-cc", {});
    await assert.rejects(() => writeGateFindingsLog(base), (err) => err.message.startsWith("judge_verdict_required:"), "a newer unconsumed judge still refuses");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("3105: rewriting the current emit-plan round without --judge-verdict still refuses judge_verdict_required", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "gate-findings-judge-same-round-"));
  try {
    const headSha = "f3".repeat(20);
    const contextDir = path.join(repoRoot, "tmp", "gate-context", "owner-repo", "pr-51");
    await mkdir(contextDir, { recursive: true });
    await writeFile(path.join(contextDir, `draft_gate-${headSha}.emit-plan.json`), JSON.stringify({ ok: true, repo: "owner/repo", pr: 51, gate: "draft_gate", headSha, roundId: "r2000-aa", count: 2, units: [{ angles: ["pr-description"], group: null }, { angles: ["holistic"], group: null }] }), "utf8");
    await writeFile(path.join(contextDir, `draft_gate-${headSha}.fanin-ledger.json`), JSON.stringify({ overallVerdict: "clean", findings: [], provenance: { distinctReviewers: 2, perAngle: [{ angle: "pr-description", reviewer: "review-a" }, { angle: "holistic", reviewer: "review-b" }] } }), "utf8");
    const judgeDir =path.resolve(repoRoot, buildGateArtifactPath({ repo: "owner/repo", pr: 51, gate: "draft_gate", headSha, tmpRoot: path.join(repoRoot, "tmp"), dir: "gate-judge" }), "j3000-cc");
    await mkdir(judgeDir, { recursive: true });
    await writeFile(path.join(path.dirname(judgeDir), "judge-emit-plan.json"), JSON.stringify(judgePlanFor({ pr: 51, headSha, gate: "draft_gate", roundId: "j3000-cc" })), "utf8");
    const judgeVerdict = path.join(judgeDir, "judge-verdict.json");
    await writeFile(judgeVerdict, JSON.stringify({
      headSha,
      scopeDrift: { verdict: "within_scope", rationale: "matches the briefed AC set", driftedAreas: [] },
      dispositions: [{ index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "fixes AC-1", criterion: "AC-1" }],
    }), "utf8");
    const base = { repo: "owner/repo", pr: 51, gate: "draft_gate", headSha, findings: JSON.stringify([{ severity: "medium", angle: "holistic", summary: "s" }]) };
    assert.equal((await writeGateFindingsLog({ ...base, judgeVerdict }, { repoRoot })).ok, true);
    await assert.rejects(() => writeGateFindingsLog(base, { repoRoot }), (err) => err.message.startsWith("judge_verdict_required:"), "the round's own judge is not consumed by its own ledger");
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

// --- AC1 (issue 2008 / ADR-0061): optional --spec-authority stamping ---

test("writeGateFindingsLog: --spec-authority stamps the log; absent is a byte-identical no-op", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wgfl-spec-authority-"));
  try {
    const identity = {
      specDigest: `sha256:${"a".repeat(64)}`,
      headSha: "b".repeat(40),
      contentDigest: `sha256:${"c".repeat(64)}`,
      checkedCriteria: ["ac:1", "ac:0"],
    };
    const identityPath = path.join(dir, "spec-authority.json");
    await writeFile(identityPath, JSON.stringify(identity), "utf8");
    const base = {
      repo: "a/b",
      pr: 1,
      gate: "draft_gate",
      headSha: "abc1234500000000000000000000000000000000",
      verdict: "findings_present",
      findings: JSON.stringify([{ severity: "low", angle: "scope", summary: "x" }]),
      tmpRoot: dir,
    };
    const stampedResult = await writeGateFindingsLog({ ...base, specAuthority: identityPath });
    const stamped = JSON.parse(await readFile(stampedResult.path, "utf8"));
    assert.deepEqual(stamped.specAuthority, { ...identity, checkedCriteria: ["ac:0", "ac:1"] });

    const unstampedResult = await writeGateFindingsLog(base);
    const unstamped = JSON.parse(await readFile(unstampedResult.path, "utf8"));
    assert.equal("specAuthority" in unstamped, false, "absent --spec-authority must be a pure no-op");
    const { specAuthority: _drop, loggedAt: _dropLoggedAt, ...stampedRest } = stamped;
    const { loggedAt: _dropLoggedAt2, ...unstampedRest } = unstamped;
    assert.deepEqual(stampedRest, unstampedRest, "everything besides specAuthority/loggedAt must be byte-identical");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// F2 (issue 2008 draft-gate review): --spec-authority must resolve against
// the caller's `repoRoot` (default process.cwd()) — the same root this
// writer already anchors --judge-verdict / the log path to — so a relative
// path behaves the same regardless of the process's actual cwd.
test("writeGateFindingsLog: a relative --spec-authority path resolves against repoRoot", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wgfl-spec-authority-relative-"));
  try {
    const identity = {
      specDigest: `sha256:${"a".repeat(64)}`,
      headSha: "b".repeat(40),
      contentDigest: `sha256:${"c".repeat(64)}`,
      checkedCriteria: ["ac:0"],
    };
    await mkdir(path.join(dir, "meta"), { recursive: true });
    await writeFile(path.join(dir, "meta", "spec-authority.json"), JSON.stringify(identity), "utf8");
    const result = await writeGateFindingsLog({
      repo: "a/b",
      pr: 1,
      gate: "draft_gate",
      headSha: "abc1234500000000000000000000000000000000",
      verdict: "findings_present",
      findings: JSON.stringify([{ severity: "low", angle: "scope", summary: "x" }]),
      tmpRoot: "tmp",
      specAuthority: "meta/spec-authority.json",
    }, { repoRoot: dir });
    const written = JSON.parse(await readFile(path.resolve(dir, result.path), "utf8"));
    assert.deepEqual(written.specAuthority, identity);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog: --spec-authority fails closed on malformed JSON", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wgfl-spec-authority-bad-"));
  try {
    const identityPath = path.join(dir, "spec-authority.json");
    await writeFile(identityPath, "not json", "utf8");
    await assert.rejects(
      () => writeGateFindingsLog({
        repo: "a/b",
        pr: 1,
        gate: "draft_gate",
        headSha: "abc1234500000000000000000000000000000000",
        verdict: "findings_present",
        findings: JSON.stringify([{ severity: "low", angle: "scope", summary: "x" }]),
        tmpRoot: dir,
        specAuthority: identityPath,
      }),
      /--spec-authority ".*" must contain valid JSON/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog rejects a malformed defectKey, and a valid key round-trips through toFindingsLogShape and readGateFindingsLedger", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wgfl-dk-"));
  const run = (findings) => writeGateFindingsLog({
    repo: "a/b",
    pr: 1,
    gate: "draft_gate",
    headSha: "abc1234500000000000000000000000000000000",
    verdict: "findings_present",
    findings: JSON.stringify(findings),
    tmpRoot: dir,
  });
  try {
    for (const bad of ["", "has space", "x".repeat(65), 7, null]) {
      await assert.rejects(run([{ severity: "low", angle: "scope", summary: "x", defectKey: bad }]), /defectKey must match/);
    }
    const shaped = toFindingsLogShape([{ severity: "low", angle: "scope", summary: "x", files: ["a.js"], defectKey: "GATE-COMMENT-INLINE-LAYOUT" }]);
    assert.equal(shaped[0].defectKey, "GATE-COMMENT-INLINE-LAYOUT");
    const result = await run(shaped);
    const ledger = await readGateFindingsLedger(result.path);
    assert.equal(ledger.findings[0].defectKey, "GATE-COMMENT-INLINE-LAYOUT");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog validates failingCase: blank or non-string throws, a valid value persists trimmed", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wgfl-fc-"));
  const run = (failingCase) => writeGateFindingsLog({
    repo: "a/b",
    pr: 1,
    gate: "draft_gate",
    headSha: "abc1234500000000000000000000000000000000",
    verdict: "findings_present",
    findings: JSON.stringify([{ severity: "low", angle: "scope", summary: "x", failingCase }]),
    tmpRoot: dir,
  });
  try {
    await assert.rejects(run(""), /failingCase must be a non-empty string/);
    await assert.rejects(run(3), /failingCase must be a non-empty string/);
    const result = await run("  the widget overflows  ");
    assert.equal(JSON.parse(await readFile(result.path, "utf8")).findings[0].failingCase, "the widget overflows");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog disposes a 3-member cluster by one clusterId through --judge-verdict and refuses a partly stamped array", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-clusterid-"));
  try {
    const headSha = "abc1234567890abcdef000000000000000000000";
    const judgeVerdictPath = path.join(tmpDir, "judge-verdict.json");
    await writeFile(judgeVerdictPath, JSON.stringify({
      headSha,
      scopeDrift: { verdict: "within_scope", rationale: "ok", driftedAreas: [] },
      dispositions: [{ index: 0, disposition: "reject", title: "t", detail: "d", fix: "f", reason: "r", rationale: "noise" }, { index: 1, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "one root cause" }],
    }), "utf8");
    const member = (angle, extra = {}) => ({ severity: "medium", angle, summary: "shared root cause", clusterId: 1, ...extra });
    const result = await writeGateFindingsLog({
      repo: "owner/repo", pr: 42, gate: "draft_gate", headSha, verdict: "findings_present",
      findings: JSON.stringify([{ severity: "low", angle: "docs", summary: "noise", clusterId: 0 }, member("correctness"), member("holistic"), member("coverage")]),
      judgeVerdict: judgeVerdictPath, tmpRoot: tmpDir,
    });
    assert.equal(result.ok, true);
    const parsed = JSON.parse(await readFile(path.join(tmpDir, "gate-findings", "owner-repo", "pr-42", `draft_gate-${headSha}.json`), "utf8"));
    assert.deepEqual(parsed.findings.map((f) => f.judgeDisposition), ["reject", "act", "act", "act"]);
    // AC13: the judge's cluster prose survives into the written ledger on every member.
    assert.deepEqual(parsed.findings.map((f) => f.judgeTitle), ["t", "t", "t", "t"]);
    assert.deepEqual(parsed.findings.map((f) => f.judgeReason), ["r", "r", "r", "r"]);
    await assert.rejects(
      () => writeGateFindingsLog({
        repo: "owner/repo", pr: 42, gate: "draft_gate", headSha, verdict: "findings_present",
        findings: JSON.stringify([member("correctness"), member("holistic", { clusterId: undefined })]), tmpRoot: tmpDir,
      }),
      /clusterId/,
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog refuses a clusterId outside the array or naming an entry stamped with another id", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-clusterid-range-"));
  try {
    const headSha = "abc1234567890abcdef000000000000000000000";
    const write = (findings) => writeGateFindingsLog({ repo: "owner/repo", pr: 42, gate: "draft_gate", headSha, verdict: "findings_present", findings: JSON.stringify(findings), tmpRoot: tmpDir });
    const at = (clusterId, summary) => ({ severity: "medium", angle: "docs", summary, clusterId });
    assert.equal((await write([at(0, "a")])).ok, true);
    await assert.rejects(() => write([at(0, "a"), at(2, "b")]), /clusterId 2 must be less than 2/);
    await assert.rejects(() => write([at(1, "a"), at(0, "b")]), /clusterId 1 .*own clusterId is 1/);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

// ADR 0188: the draft-gate ledger writer keeps a low act in every round, the cap round included; a nit act stays act only in draft round 1.
for (const [cap, lowDisposition, nitDisposition] of [[4, "act", "act"], [1, "act", "act"]]) {
  test(`writeGateFindingsLog with maxReviewRounds ${cap} records a judged low act as ${lowDisposition} and a nit act as ${nitDisposition} (ADR 0188)`, async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-low-cap-"));
    try {
      const headSha = "e5".repeat(20);
      const judgeVerdictPath = path.join(tmpDir, "judge-verdict.json");
      await writeFile(judgeVerdictPath, JSON.stringify({
        headSha,
        scopeDrift: { verdict: "within_scope", rationale: "within AC", driftedAreas: [] },
        dispositions: [0, 1].map((index) => ({ index, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "tempting" })),
      }), "utf8");
      await writeFile(path.join(tmpDir, ".devloops"), `version: 1\ngates:\n  draft:\n    maxReviewRounds: ${cap}\n`, "utf8");
      await writeGateFindingsLog({
        repo: "owner/repo", pr: 2243, gate: "draft_gate", headSha, verdict: "findings_present",
        findings: JSON.stringify([
          { severity: "low", angle: "docs", summary: "rename variable" },
          { severity: "nit", angle: "docs", summary: "tidy comment" },
        ]),
        judgeVerdict: judgeVerdictPath, tmpRoot: tmpDir,
      }, { repoRoot: tmpDir });
      const parsed = JSON.parse(await readFile(path.join(tmpDir, "gate-findings", "owner-repo", "pr-2243", `draft_gate-${headSha}.json`), "utf8"));
      assert.deepEqual(parsed.findings.map((f) => f.judgeDisposition), [lowDisposition, nitDisposition]);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
}

// GATE-EXEC-ROUND-CAP: a subdirectory cwd must read the repo's cap, not the default 4.
test("writeGateFindingsLog run from a repo subdirectory reads the repo round cap (ADR 0188)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-subdir-cap-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: tmpDir });
    const sub = path.join(tmpDir, "nested", "dir");
    await mkdir(sub, { recursive: true });
    const headSha = "e6".repeat(20);
    const judgeVerdictPath = path.join(tmpDir, "judge-verdict.json");
    await writeFile(judgeVerdictPath, JSON.stringify({
      headSha,
      scopeDrift: { verdict: "within_scope", rationale: "within AC", driftedAreas: [] },
      dispositions: [{ index: 0, disposition: "reject", title: "t", detail: "d", fix: "f", reason: "r", rationale: "tempting" }],
    }), "utf8");
    await writeFile(path.join(tmpDir, ".devloops"), "version: 1\ngates:\n  draft:\n    maxReviewRounds: 1\n", "utf8");
    await writeGateFindingsLog({
      repo: "owner/repo", pr: 2243, gate: "draft_gate", headSha, verdict: "findings_present",
      findings: JSON.stringify([{ severity: "medium", angle: "docs", summary: "rename variable" }]),
      judgeVerdict: judgeVerdictPath, tmpRoot: tmpDir,
    }, { repoRoot: sub });
    const parsed = JSON.parse(await readFile(path.join(tmpDir, "gate-findings", "owner-repo", "pr-2243", `draft_gate-${headSha}.json`), "utf8"));
    // Round 1 is the cap round only under the repo cap 1; the default cap 4 records no capClosed.
    assert.deepEqual(parsed.findings.map((f) => f.capClosed), [{ judgeDisposition: "reject", severity: "medium", round: 1, cap: 1 }]);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

// A judge-emit-plan.json as emit-judge-work-order writes it: the plan names its round and the work order's repo, PR, gate and head.
const judgePlanFor = ({ pr, headSha, gate = "pre_approval_gate", roundId = "j1730000000000-deadbeef", ...workOrder }) => ({
  roundId, workOrder: { target: { repo: "owner/repo", pr }, roundIdentity: { gate, headSha }, headSha, ...workOrder },
});

test("writeGateFindingsLog replaces a repeated write of one judged round and never counts it twice (issue 3080 AC8)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-judged-twice-"));
  try {
    const headSha = "abc1234567890abcdef000000000000000000000";
    const execDir = path.join(tmpDir, "j1730000000000-deadbeef");
    await mkdir(execDir, { recursive: true });
    await writeFile(path.join(tmpDir, "judge-emit-plan.json"), JSON.stringify(judgePlanFor({ pr: 43, headSha })));
    const judgeVerdict = path.join(execDir, "judge-verdict.json");
    await writeFile(judgeVerdict, JSON.stringify({
      headSha, scopeDrift: { verdict: "within_scope", rationale: "in scope", driftedAreas: [] },
      dispositions: [{ index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "x", criterion: "AC-1" }],
    }), "utf8");
    const write = () => writeGateFindingsLog({
      repo: "owner/repo", pr: 43, gate: "pre_approval_gate", headSha, verdict: "findings_present",
      findings: JSON.stringify([{ severity: "medium", angle: "correctness", summary: "null deref" }]), judgeVerdict, tmpRoot: tmpDir,
    });
    const first = await write();
    assert.deepEqual(JSON.parse(await readFile(first.path, "utf8")).roundIdentity, { roundId: null, judgeExecution: "j1730000000000-deadbeef", completed: true });
    const second = await write();
    assert.equal(second.retainedRound, undefined, "the same judged round is replaced, not retained");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog records the operator disposition of a resurfaces repeat from the plan's operatorRejected list (3577)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-operator-reject-"));
  try {
    const headSha = "abc1234567890abcdef000000000000000000000";
    await mkdir(path.join(tmpDir, "j1730000000000-deadbeef"), { recursive: true });
    const judgeVerdict = path.join(tmpDir, "j1730000000000-deadbeef", "judge-verdict.json");
    await writeFile(judgeVerdict, JSON.stringify({ headSha, scopeDrift: { verdict: "within_scope", rationale: "ok", driftedAreas: [] }, dispositions: [{ index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "x", criterion: "AC-1", resurfaces: "a10708f3bf334100" }] }));
    const write = async (workOrder, pr) => {
      await writeFile(path.join(tmpDir, "judge-emit-plan.json"), JSON.stringify(judgePlanFor({ pr, headSha, ...workOrder })));
      const result = await writeGateFindingsLog({
        repo: "owner/repo", pr, gate: "pre_approval_gate", headSha, verdict: "findings_present",
        findings: JSON.stringify([{ severity: "medium", angle: "pr-description", summary: "The PR body closes the parent issue", clusterId: 0 }]), judgeVerdict, tmpRoot: tmpDir,
      });
      return JSON.parse(await readFile(result.path, "utf8")).findings[0];
    };
    const coerced = await write({ operatorRejected: ["a10708f3bf334100"] }, 45);
    assert.deepEqual([coerced.judgeDisposition, coerced.judgeReason], ["reject", "operator_reject (the operator rejected this finding in an earlier round): a10708f3bf334100"]);
    assert.equal(coerced.resurfaces, "a10708f3bf334100", "the coerced repeat keeps its binding");
    assert.equal((await write({}, 46)).judgeDisposition, "act", "a plan without the fields coerces nothing");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog keeps resurfaces of a low-floor wrapped operator defer and drops a forged operator reason (3577)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-resurfaces-floor-"));
  try {
    const { fingerprintFinding } = await import("../../scripts/github/_gate-finding-surface.mjs");
    const { buildGateArtifactPath } = await import("../../scripts/github/_gate-artifact-paths.mjs");
    const prior = { severity: "low", angle: "correctness", summary: "guard missing", files: ["src/a.mjs"], line: 4, judgeDisposition: "act" };
    const decided = fingerprintFinding(prior);
    await writeCapPrior(tmpDir, { head: capPriorHeads[0], findings: [prior] });
    const raw = [{ severity: "low", angle: "correctness", summary: "reworded guard", files: ["src/b.mjs"], line: 9 }];
    const planPath = path.join(path.resolve(tmpDir, buildGateArtifactPath({ repo: "owner/repo", pr: 42, gate: "draft_gate", headSha: CAP_HEAD, tmpRoot: tmpDir, dir: "gate-judge" })), "judge-emit-plan.json");
    await mkdir(path.dirname(planPath), { recursive: true });
    // Draft round 2 floors the coerced low defer to reject and wraps its reason, so a reason-prefix test would miss it.
    await writeFile(planPath, JSON.stringify(judgePlanFor({ pr: 42, headSha: CAP_HEAD, gate: "draft_gate", operatorDeferred: [decided] })));
    const [wrapped] = await writeCapRound(tmpDir, raw, [{ disposition: "act", resurfaces: decided }]);
    assert.equal(wrapped.judgeDisposition, "reject");
    assert.match(wrapped.judgeReason, /^low_floor .*operator_defer /);
    assert.equal(wrapped.resurfaces, decided, "the plan list, not the reason text, keeps the binding");
    // A judge reason that mimics the operator prefix binds nothing when the plan lists no such fingerprint.
    await writeFile(planPath, JSON.stringify(judgePlanFor({ pr: 42, headSha: CAP_HEAD, gate: "draft_gate" })));
    const [forged] = await writeCapRound(tmpDir, raw, [{ disposition: "reject", reason: "operator_reject x", resurfaces: decided }]);
    assert.equal(forged.resurfaces, undefined);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog appends the pinned Copilot body cluster and records its judgeDisposition (issue 3080 AC11)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-copilot-body-"));
  try {
    const headSha = "abc1234567890abcdef000000000000000000000";
    const body = JSON.stringify({ angle: "copilot-body", findings: [{ severity: "medium", summary: "Refs list drops entries", recommendation: "parse both forms", reviewId: "PRR_body" }] });
    await writeFile(path.join(tmpDir, "body.json"), body);
    const { createHash } = await import("node:crypto");
    const workOrder = { copilotBodyClusterId: 1, requiredReads: [{ kind: "copilot-body-feedback", path: path.join(tmpDir, "body.json"), sha256: createHash("sha256").update(body).digest("hex") }] };
    await writeFile(path.join(tmpDir, "judge-emit-plan.json"), JSON.stringify(judgePlanFor({ pr: 44, headSha, ...workOrder })));
    await mkdir(path.join(tmpDir, "j1730000000000-deadbeef"), { recursive: true });
    const judgeVerdict = path.join(tmpDir, "j1730000000000-deadbeef", "judge-verdict.json");
    const act = (index) => ({ index, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "x", criterion: "AC-1" });
    await writeFile(judgeVerdict, JSON.stringify({ headSha, scopeDrift: { verdict: "within_scope", rationale: "ok", driftedAreas: [] }, dispositions: [act(0), act(1)] }));
    const result = await writeGateFindingsLog({
      repo: "owner/repo", pr: 44, gate: "pre_approval_gate", headSha, verdict: "findings_present",
      findings: JSON.stringify([{ severity: "medium", angle: "correctness", summary: "null deref", clusterId: 0 }]), judgeVerdict, tmpRoot: tmpDir,
    });
    const written = JSON.parse(await readFile(result.path, "utf8")).findings.find((f) => f.angle === "copilot-body");
    assert.equal(written.judgeDisposition, "act");
    assert.equal(written.reviewId, "PRR_body", "the ledger keeps the review id the judge-bound record binds to");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog refuses a judge-execution verdict whose emit plan is missing or names another round (issue 3080)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-plan-identity-"));
  try {
    const headSha = "abc1234567890abcdef000000000000000000000";
    await mkdir(path.join(tmpDir, "j1730000000000-deadbeef"), { recursive: true });
    const judgeVerdict = path.join(tmpDir, "j1730000000000-deadbeef", "judge-verdict.json");
    await writeFile(judgeVerdict, JSON.stringify({ headSha, scopeDrift: { verdict: "within_scope", rationale: "ok", driftedAreas: [] }, dispositions: [{ index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "x", criterion: "AC-1" }] }));
    const write = () => writeGateFindingsLog({
      repo: "owner/repo", pr: 45, gate: "pre_approval_gate", headSha, verdict: "findings_present",
      findings: JSON.stringify([{ severity: "medium", angle: "correctness", summary: "null deref", clusterId: 0 }]), judgeVerdict, tmpRoot: tmpDir,
    });
    await assert.rejects(write(), /judge-emit-plan\.json/, "a missing plan is refused");
    await writeFile(path.join(tmpDir, "judge-emit-plan.json"), "not json");
    await assert.rejects(write(), /judge-emit-plan\.json/, "an unparseable plan is refused");
    await writeFile(path.join(tmpDir, "judge-emit-plan.json"), JSON.stringify(judgePlanFor({ pr: 45, headSha, roundId: "j1730000000001-cafebabe" })));
    await assert.rejects(write(), /judge-emit-plan\.json/, "a plan for another round is refused");
    const planPath = path.join(tmpDir, "judge-emit-plan.json");
    await writeFile(planPath, JSON.stringify(judgePlanFor({ pr: 46, headSha })));
    await assert.rejects(write(), /not the judge plan for owner\/repo#45/, "a plan for another PR is refused");
    await writeFile(planPath, JSON.stringify(judgePlanFor({ pr: 45, headSha: "f".repeat(40) })));
    await assert.rejects(write(), /not the judge plan for owner\/repo#45/, "a plan for another head is refused");
    await writeFile(planPath, JSON.stringify(judgePlanFor({ pr: 45, headSha, gate: "draft_gate" })));
    await assert.rejects(write(), /not the judge plan for owner\/repo#45/, "a plan for another gate is refused");
    await writeFile(planPath, JSON.stringify(judgePlanFor({ pr: 45, headSha })));
    await write();
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

// Issue 3080 AC8: the writer stamps the emit-plan roundId and a completion flag, and retention keys on them.
test("writeGateFindingsLog replaces a repeated write of one roundId, retains a completed round on a new roundId and replaces an aborted unjudged one (issue 3080 AC8)", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "gate-findings-round-id-"));
  try {
    const headSha = "abc1234567890abcdef000000000000000000000";
    const contextDir = path.join(repoRoot, "tmp", "gate-context", "owner-repo", "pr-44");
    await mkdir(contextDir, { recursive: true });
    const plan = (roundId) => writeFile(path.join(contextDir, `draft_gate-${headSha}.emit-plan.json`), JSON.stringify({ ok: true, repo: "owner/repo", pr: 44, gate: "draft_gate", headSha, roundId, count: 2, units: [{ angles: ["pr-description"], group: null }, { angles: ["holistic"], group: null }] }), "utf8");
    await writeFile(path.join(contextDir, `draft_gate-${headSha}.fanin-ledger.json`), JSON.stringify({ overallVerdict: "findings_present", findings: [], provenance: { distinctReviewers: 2, perAngle: [{ angle: "pr-description", reviewer: "review-a" }, { angle: "holistic", reviewer: "review-b" }] } }), "utf8");
    const write = (roundId, judged) => plan(roundId).then(() => writeGateFindingsLog({
      repo: "owner/repo", pr: 44, gate: "draft_gate", headSha,
      findings: JSON.stringify([{ severity: "low", angle: "scope", summary: `s ${roundId}`, ...(judged ? { judgeDisposition: "reject" } : {}) }]),
    }, { repoRoot }));
    const first = await write("r1-aa", true);
    assert.equal(first.log.roundIdentity.roundId, "r1-aa");
    assert.equal(first.log.roundIdentity.completed, true);
    assert.equal((await write("r1-aa", true)).retainedRound, undefined, "a repeated write of one roundId is replaced");
    const third = await write("r2-bb", false);
    assert.ok(third.retainedRound, "a completed round is retained by a write of another roundId");
    assert.equal(third.log.roundIdentity.completed, false, "an unjudged lifecycle write is not yet completed");
    assert.equal((await write("r3-cc", false)).retainedRound, undefined, "an aborted unjudged round is replaced, not retained");
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("an unjudged write of a round whose live ledger is judged is refused and leaves the round count unchanged (issue 3080)", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "gate-findings-unjudged-over-judged-"));
  try {
    const headSha = "abc1234567890abcdef000000000000000000000";
    const contextDir = path.join(repoRoot, "tmp", "gate-context", "owner-repo", "pr-48");
    await mkdir(contextDir, { recursive: true });
    await writeFile(path.join(contextDir, `draft_gate-${headSha}.emit-plan.json`), JSON.stringify({ ok: true, repo: "owner/repo", pr: 48, gate: "draft_gate", headSha, roundId: "r1-aa", count: 2, units: [{ angles: ["pr-description"], group: null }, { angles: ["holistic"], group: null }] }), "utf8");
    await writeFile(path.join(contextDir, `draft_gate-${headSha}.fanin-ledger.json`), JSON.stringify({ overallVerdict: "findings_present", findings: [], provenance: { distinctReviewers: 2, perAngle: [{ angle: "pr-description", reviewer: "review-a" }, { angle: "holistic", reviewer: "review-b" }] } }), "utf8");
    const id = { repo: "owner/repo", pr: 48, gate: "draft_gate", headSha };
    const write = (judged) => writeGateFindingsLog({ ...id, findings: JSON.stringify([{ severity: "low", angle: "scope", summary: "s", ...(judged ? { judgeDisposition: "reject" } : {}) }]) }, { repoRoot });
    await writeFile(path.join(repoRoot, ".devloops"), "version: 1\ngates:\n  draft:\n    maxReviewRounds: 2\n", "utf8");
    await write(true);
    const before = await countCompletedRounds(id, { repoRoot, includeLiveCurrentHead: true });
    const repeat = await write(true);
    assert.equal(JSON.parse(await readFile(repeat.path, "utf8")).findings[0].capClosed, undefined, "a repeated judged write at round 1 of cap 2 is not past the cap");
    assert.equal(await countCompletedRounds(id, { repoRoot, includeLiveCurrentHead: true }), before);
    await assert.rejects(write(false), /completed-round-unjudged-rewrite/);
    assert.equal(await countCompletedRounds(id, { repoRoot, includeLiveCurrentHead: true }), before);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("two unjudged standalone review writes at one head retain the first and raise the round count (issue 3080 AC8)", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "gate-findings-review-twice-"));
  try {
    const headSha = "abc1234567890abcdef000000000000000000000";
    const id = { repo: "owner/repo", pr: 46, gate: "review", headSha };
    const write = (summary) => writeGateFindingsLog({ ...id, verdict: "findings_present", findings: JSON.stringify([{ severity: "low", angle: "scope", summary }]) }, { repoRoot });
    const first = await write("one");
    assert.equal(first.retainedRound, undefined);
    assert.equal(await countCompletedRounds(id, { repoRoot }), 1);
    const second = await write("two");
    assert.ok(second.retainedRound, "the second write retains the first review round");
    assert.equal(await countCompletedRounds(id, { repoRoot }), 2);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog names an unparseable emit plan instead of throwing a raw SyntaxError (issue 3080 AC8)", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "gate-findings-bad-plan-"));
  try {
    const headSha = "abc1234567890abcdef000000000000000000000";
    const contextDir = path.join(repoRoot, "tmp", "gate-context", "owner-repo", "pr-47");
    await mkdir(contextDir, { recursive: true });
    const planPath = path.join(contextDir, `draft_gate-${headSha}.emit-plan.json`);
    await writeFile(planPath, "not json", "utf8");
    await assert.rejects(
      writeGateFindingsLog({ repo: "owner/repo", pr: 47, gate: "draft_gate", headSha, verdict: "findings_present", findings: JSON.stringify([{ severity: "low", angle: "scope", summary: "s" }]) }, { repoRoot }),
      (error) => !(error instanceof SyntaxError) && error.message.includes("emit-plan.json"),
    );
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

// Issue 3080 AC11: a judge pass over a pinned Copilot body cluster persists one verdict in both writers.
async function copilotPinFixture(tmpDir, headSha, { judgeVerdictPath, planDir, pr, bodySeverity = "high", failOpen = false }) {
  const body = JSON.stringify({ angle: "copilot-body", findings: [{ severity: bodySeverity, summary: "Refs list drops entries", recommendation: "parse both forms" }] });
  await writeFile(path.join(tmpDir, "body.json"), body);
  const { createHash } = await import("node:crypto");
  const workOrder = { copilotBodyClusterId: 0, requiredReads: [{ kind: "copilot-body-feedback", path: path.join(tmpDir, "body.json"), sha256: createHash("sha256").update(body).digest("hex") }] };
  await mkdir(planDir, { recursive: true });
  await writeFile(path.join(planDir, "judge-emit-plan.json"), JSON.stringify(judgePlanFor({ pr, headSha, ...workOrder })));
  await mkdir(path.dirname(judgeVerdictPath), { recursive: true });
  await writeFile(judgeVerdictPath, JSON.stringify({ headSha, scopeDrift: { verdict: "within_scope", rationale: "ok", driftedAreas: [] }, dispositions: [{ index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "x", criterion: "AC-1", ...(failOpen ? { failOpen: true } : {}) }] }));
}

test("writeGateFindingsLog raises a clean verdict to findings_present for an acted blocking Copilot cluster (issue 3080 AC11)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-copilot-raise-"));
  try {
    const headSha = "abc1234567890abcdef000000000000000000000";
    const judgeVerdict = path.join(tmpDir, "j1730000000000-deadbeef", "judge-verdict.json");
    await copilotPinFixture(tmpDir, headSha, { judgeVerdictPath: judgeVerdict, planDir: tmpDir, pr: 48 });
    const result = await writeGateFindingsLog({
      repo: "owner/repo", pr: 48, gate: "pre_approval_gate", headSha, verdict: "clean",
      findings: JSON.stringify({ overallVerdict: "clean", findings: [] }), judgeVerdict, tmpRoot: tmpDir,
    });
    const written = JSON.parse(await readFile(result.path, "utf8"));
    assert.equal(written.verdict, "findings_present");
    assert.equal(written.overallVerdict, "findings_present");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog refuses a findings ledger longer than the one the pinned Copilot cluster was emitted over (issue 3080 AC11)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-copilot-longer-"));
  try {
    const headSha = "abc1234567890abcdef000000000000000000000";
    const judgeVerdict = path.join(tmpDir, "j1730000000000-deadbeef", "judge-verdict.json");
    await copilotPinFixture(tmpDir, headSha, { judgeVerdictPath: judgeVerdict, planDir: tmpDir, pr: 49 });
    await assert.rejects(writeGateFindingsLog({
      repo: "owner/repo", pr: 49, gate: "pre_approval_gate", headSha, verdict: "findings_present",
      findings: JSON.stringify([{ severity: "medium", angle: "correctness", summary: "null deref", clusterId: 0 }]), judgeVerdict, tmpRoot: tmpDir,
    }), /pinned the Copilot cluster at 0.*re-emit the judge work order/);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog refuses a judge verdict outside a judge execution directory while a Copilot pin is active (issue 3080 AC11)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-copilot-unbound-"));
  try {
    const headSha = "abc1234567890abcdef000000000000000000000";
    const judgeVerdict = path.join(tmpDir, "verdict.json");
    const planDir = path.join(tmpDir, "gate-judge", "owner-repo", "pr-49", `pre_approval_gate-${headSha}`);
    await copilotPinFixture(tmpDir, headSha, { judgeVerdictPath: judgeVerdict, planDir, pr: 49 });
    await assert.rejects(
      writeGateFindingsLog({ repo: "owner/repo", pr: 49, gate: "pre_approval_gate", headSha, findings: JSON.stringify({ overallVerdict: "clean", findings: [] }), judgeVerdict, tmpRoot: tmpDir }),
      /judge execution directory/,
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog finds the judge plan in the checkout tmp when the ledger tmp root differs and refuses an active Copilot pin there (issue 3080 AC11)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-copilot-roots-"));
  const checkout = await mkdtemp(path.join(os.tmpdir(), "gate-findings-copilot-checkout-"));
  try {
    const headSha = "abc1234567890abcdef000000000000000000000";
    const judgeVerdict = path.join(tmpDir, "verdict.json");
    // emit-judge-work-order writes the plan under <checkout>/tmp, while the ledger root (--tmp-root) is another directory.
    const planDir = path.join(checkout, "tmp", "gate-judge", "owner-repo", "pr-50", `pre_approval_gate-${headSha}`);
    await copilotPinFixture(tmpDir, headSha, { judgeVerdictPath: judgeVerdict, planDir, pr: 50 });
    await assert.rejects(
      writeGateFindingsLog({ repo: "owner/repo", pr: 50, gate: "pre_approval_gate", headSha, findings: JSON.stringify({ overallVerdict: "clean", findings: [] }), judgeVerdict, tmpRoot: tmpDir }, { repoRoot: checkout }),
      /judge execution directory/,
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
    await rm(checkout, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog finds a pinned Copilot plan that sits only under options.contextTmpRoot and fails closed (issue 3080)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-copilot-ctxroot-"));
  const checkout = await mkdtemp(path.join(os.tmpdir(), "gate-findings-copilot-ctxroot-checkout-"));
  const contextRoot = await mkdtemp(path.join(os.tmpdir(), "gate-findings-copilot-ctxroot-other-"));
  try {
    const headSha = "abc1234567890abcdef000000000000000000000";
    const judgeVerdict = path.join(tmpDir, "verdict.json");
    const planDir = path.join(contextRoot, "gate-judge", "owner-repo", "pr-56", `pre_approval_gate-${headSha}`);
    await copilotPinFixture(tmpDir, headSha, { judgeVerdictPath: judgeVerdict, planDir, pr: 56 });
    await assert.rejects(
      writeGateFindingsLog({ repo: "owner/repo", pr: 56, gate: "pre_approval_gate", headSha, verdict: "clean", findings: JSON.stringify({ overallVerdict: "clean", findings: [] }), judgeVerdict, tmpRoot: tmpDir, contextTmpRoot: contextRoot }, { repoRoot: checkout }),
      /judge execution directory/,
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
    await rm(checkout, { recursive: true, force: true });
    await rm(contextRoot, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog reads every judge plan candidate outside a judge directory and refuses a pin or an unparseable plan in any of them (issue 3080 AC11)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-copilot-candidates-"));
  const checkout = await mkdtemp(path.join(os.tmpdir(), "gate-findings-copilot-candidates-checkout-"));
  try {
    const headSha = "abc1234567890abcdef000000000000000000000";
    const judgeVerdict = path.join(tmpDir, "verdict.json");
    const planDirOf = (root, pr) => path.join(root, "gate-judge", "owner-repo", `pr-${pr}`, `pre_approval_gate-${headSha}`);
    // The first candidate is the ledger tmp root, the second is <checkout>/tmp.
    const firstPlan = (pr) => path.join(planDirOf(tmpDir, pr), "judge-emit-plan.json");
    const secondPlanDir = (pr) => planDirOf(path.join(checkout, "tmp"), pr);
    const write = (pr) => writeGateFindingsLog({
      repo: "owner/repo", pr, gate: "pre_approval_gate", headSha, verdict: "clean",
      findings: JSON.stringify({ overallVerdict: "clean", findings: [] }), judgeVerdict, tmpRoot: tmpDir,
    }, { repoRoot: checkout });
    await writeFile(judgeVerdict, JSON.stringify({ headSha, scopeDrift: { verdict: "within_scope", rationale: "ok", driftedAreas: [] }, dispositions: [] }));
    // Accepted: no candidate plan exists.
    await write(53);
    // Accepted: every readable candidate pins no copilot-body-feedback read.
    await mkdir(planDirOf(tmpDir, 53), { recursive: true });
    await writeFile(firstPlan(53), JSON.stringify(judgePlanFor({ pr: 53, headSha })));
    await mkdir(secondPlanDir(53), { recursive: true });
    await writeFile(path.join(secondPlanDir(53), "judge-emit-plan.json"), JSON.stringify(judgePlanFor({ pr: 53, headSha })));
    await write(53);
    // Rejected: a later candidate pins a copilot-body-feedback read while the earlier candidate does not.
    await copilotPinFixture(tmpDir, headSha, { judgeVerdictPath: judgeVerdict, planDir: secondPlanDir(54), pr: 54 });
    await mkdir(planDirOf(tmpDir, 54), { recursive: true });
    await writeFile(firstPlan(54), JSON.stringify(judgePlanFor({ pr: 54, headSha })));
    await assert.rejects(write(54), /judge execution directory/);
    // Rejected: a candidate exists but is not valid JSON.
    await mkdir(planDirOf(tmpDir, 55), { recursive: true });
    await writeFile(firstPlan(55), "not json");
    await assert.rejects(write(55), /judge-emit-plan\.json is not valid JSON/);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
    await rm(checkout, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog refuses a judge-execution verdict beside a plan for another gate or head whose roundId matches its directory (issue 3080 AC11)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-copilot-foreign-plan-"));
  try {
    const headSha = "abc1234567890abcdef000000000000000000000";
    for (const [label, foreign] of [["another gate", { gate: "draft_gate", headSha }], ["another head", { gate: "pre_approval_gate", headSha: "f".repeat(40) }]]) {
      const judgeVerdict = path.join(tmpDir, "j1730000000000-deadbeef", "judge-verdict.json");
      await copilotPinFixture(tmpDir, headSha, { judgeVerdictPath: judgeVerdict, planDir: tmpDir, pr: 51 });
      await writeFile(path.join(tmpDir, "judge-emit-plan.json"), JSON.stringify(judgePlanFor({ pr: 51, ...foreign })));
      await assert.rejects(
        writeGateFindingsLog({ repo: "owner/repo", pr: 51, gate: "pre_approval_gate", headSha, findings: JSON.stringify({ overallVerdict: "clean", findings: [] }), judgeVerdict, tmpRoot: tmpDir }),
        /not the judge plan for owner\/repo#51 pre_approval_gate/,
        label,
      );
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog raises the verdict from the input severity of an acted Copilot cluster, as judge-pass does (issue 3080 AC11)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-copilot-failopen-"));
  try {
    const headSha = "abc1234567890abcdef000000000000000000000";
    await writeFile(path.join(tmpDir, ".devloops"), "version: 1\ngates:\n  preApproval:\n    blockCleanOnFindingSeverities: [high, medium]\n", "utf8");
    const judgeVerdict = path.join(tmpDir, "j1730000000000-deadbeef", "judge-verdict.json");
    // A failOpen act promotes the low Copilot finding to medium after the consolidator weighed it; judge-pass keeps clean from the input severity, so the writer must too.
    await copilotPinFixture(tmpDir, headSha, { judgeVerdictPath: judgeVerdict, planDir: tmpDir, pr: 52, bodySeverity: "low", failOpen: true });
    const result = await writeGateFindingsLog({
      repo: "owner/repo", pr: 52, gate: "pre_approval_gate", headSha, verdict: "clean",
      findings: JSON.stringify({ overallVerdict: "clean", findings: [] }), judgeVerdict, tmpRoot: tmpDir,
    }, { repoRoot: tmpDir });
    const written = JSON.parse(await readFile(result.path, "utf8"));
    assert.equal(written.findings.find((f) => f.angle === "copilot-body").severity, "medium", "the act was promoted");
    // The open act item makes the judged log findings_present (issue 3105 AC26), whatever the input severity.
    assert.equal(written.verdict, "findings_present");
    assert.equal(written.overallVerdict, "findings_present");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

// Issue 3309: --rejudge-same-round rewrites the live same-head ledger in place (GATE-LEDGER-REJUDGE-SAME-ROUND).
const REJUDGE_HEAD = "abc1234500000000000000000000000000000000";
const rejudgeFinding = (summary, extra = {}) => ({ severity: "low", angle: "scope", summary, files: ["src/x.mjs"], line: 3, judgeDisposition: "act", judgeFix: "fix it", ...extra });

async function writeRejudgeFixture(dir, { priorHeads = 0, findings = [rejudgeFinding("one")] } = {}) {
  const write = (headSha, list, extra = {}) => writeGateFindingsLog({
    repo: "a/b", pr: 1, gate: "draft_gate", headSha, verdict: "findings_present", findings: JSON.stringify(list), tmpRoot: path.join(dir, "tmp"), ...extra,
  });
  for (let i = 1; i <= priorHeads; i += 1) await write(String(i).repeat(40), [rejudgeFinding(`prior ${i}`)]);
  return { write, live: await write(REJUDGE_HEAD, findings) };
}

test("a --rejudge-same-round write keeps the round number and archives nothing", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wgfl-rejudge-"));
  try {
    const { write, live } = await writeRejudgeFixture(dir);
    const roundBefore = await countCompletedRounds({ repo: "a/b", pr: 1, gate: "draft_gate", headSha: REJUDGE_HEAD, tmpRoot: path.join(dir, "tmp") }, { repoRoot: dir, includeLiveCurrentHead: false });
    const again = await write(REJUDGE_HEAD, [rejudgeFinding("one", { remedyKind: "pr_body" })], { rejudgeSameRound: true });
    assert.equal(again.retainedRound, undefined);
    assert.equal(existsSync(live.path.replace(/\.json$/, ".round-1.json")), false);
    assert.equal(JSON.parse(await readSealed(live.path)).findings[0].remedyKind, "pr_body");
    const roundAfter = await countCompletedRounds({ repo: "a/b", pr: 1, gate: "draft_gate", headSha: REJUDGE_HEAD, tmpRoot: path.join(dir, "tmp") }, { repoRoot: dir, includeLiveCurrentHead: false });
    assert.equal(roundAfter, roundBefore);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a --rejudge-same-round write refuses a findings set with other fingerprints and keeps the live ledger", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wgfl-rejudge-fp-"));
  try {
    const { write, live } = await writeRejudgeFixture(dir);
    await assert.rejects(write(REJUDGE_HEAD, [rejudgeFinding("one"), rejudgeFinding("two")], { rejudgeSameRound: true }), /rejudge-fingerprint-mismatch/);
    await assert.rejects(write(REJUDGE_HEAD, [rejudgeFinding("other")], { rejudgeSameRound: true }), /rejudge-fingerprint-mismatch/);
    assert.equal(JSON.parse(await readSealed(live.path)).findings.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a --rejudge-same-round write keeps every stamped field of the live ledger and changes only remedyKind", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wgfl-rejudge-keep-"));
  try {
    const { write, live } = await writeRejudgeFixture(dir);
    const stamped = JSON.parse(await readSealed(live.path));
    Object.assign(stamped, { roundIdentity: { roundId: "r1-ab", judgeExecution: "j1-ab", completed: true }, specAuthority: { specDigest: "d1", headSha: REJUDGE_HEAD, contentDigest: "c1", checkedCriteria: ["ac:1"] }, scopeDrift: { verdict: "none" }, provenance: { executionMode: "fanout", perAngle: {} }, loggedAt: "2026-01-01T00:00:00.000Z" });
    await writeSealed(live.path, JSON.stringify(stamped, null, 2) + "\n");
    await write(REJUDGE_HEAD, [rejudgeFinding("one", { remedyKind: "pr_body" })], { rejudgeSameRound: true });
    const after = JSON.parse(await readSealed(live.path));
    assert.equal(after.findings[0].remedyKind, "pr_body");
    delete after.findings[0].remedyKind;
    assert.deepEqual(after, stamped);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a --rejudge-same-round write refuses any change other than adding pr_body to an act finding", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wgfl-rejudge-field-"));
  try {
    const { write, live } = await writeRejudgeFixture(dir);
    const before = await readSealed(live.path);
    for (const change of [{ severity: "medium" }, { judgeDisposition: "reject", judgeReason: "no" }, { judgeFix: "other fix" }, { remedyKind: "evidence_only" }]) {
      await assert.rejects(write(REJUDGE_HEAD, [rejudgeFinding("one", change)], { rejudgeSameRound: true }), /rejudge-field-changed/, JSON.stringify(change));
    }
    assert.equal(await readSealed(live.path), before);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a --rejudge-same-round write refuses an incomplete live round and a non-draft gate", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wgfl-rejudge-gate-"));
  try {
    const { write } = await writeRejudgeFixture(dir, { findings: [rejudgeFinding("one", { judgeDisposition: undefined, judgeFix: undefined })] });
    await assert.rejects(write(REJUDGE_HEAD, [rejudgeFinding("one", { judgeDisposition: undefined, judgeFix: undefined })], { rejudgeSameRound: true }), /rejudge-round-incomplete/);
    await assert.rejects(write(REJUDGE_HEAD, [rejudgeFinding("one")], { rejudgeSameRound: true, gate: "pre_approval_gate" }), /rejudge-gate-unsupported/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a --rejudge-same-round write compares fingerprints as lists, so a duplicate counts", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wgfl-rejudge-dup-"));
  try {
    const { write } = await writeRejudgeFixture(dir, { findings: [rejudgeFinding("one"), rejudgeFinding("one", { angle: "coverage" })] });
    await assert.rejects(write(REJUDGE_HEAD, [rejudgeFinding("one")], { rejudgeSameRound: true }), /rejudge-fingerprint-mismatch/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a --rejudge-same-round write pairs same-fingerprint duplicates by their fields, not their input order", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wgfl-rejudge-order-"));
  try {
    const a = rejudgeFinding("one", { angle: "scope" });
    const b = rejudgeFinding("one", { angle: "coverage" });
    const { write, live } = await writeRejudgeFixture(dir, { findings: [a, b] });
    await write(REJUDGE_HEAD, [{ ...b, remedyKind: "pr_body" }, a], { rejudgeSameRound: true });
    const findings = JSON.parse(await readSealed(live.path)).findings;
    assert.deepEqual(findings.map((f) => [f.angle, f.remedyKind]), [["scope", undefined], ["coverage", "pr_body"]]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a --rejudge-same-round write succeeds although a judge verdict newer than the round sits on disk", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wgfl-rejudge-judged-"));
  try {
    const { write, live } = await writeRejudgeFixture(dir);
    const judgeDir = path.join(buildGateArtifactPath({ repo: "a/b", pr: 1, gate: "draft_gate", headSha: REJUDGE_HEAD, tmpRoot: path.join(dir, "tmp"), dir: "gate-judge" }), "j9999999999999-abcdef0");
    await mkdir(judgeDir, { recursive: true });
    await writeFile(path.join(judgeDir, "judge-verdict.json"), "{}");
    await write(REJUDGE_HEAD, [rejudgeFinding("one", { remedyKind: "pr_body" })], { rejudgeSameRound: true });
    assert.equal(JSON.parse(await readSealed(live.path)).findings[0].remedyKind, "pr_body");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("writeSealed refuses inside the lock when the live bytes differ from the bytes the caller read", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wgfl-seal-expected-"));
  try {
    const file = path.join(dir, "live.json");
    await writeSealed(file, "one\n");
    await assert.rejects(writeSealed(file, "two\n", { expectedLive: "other\n" }), (err) => err.code === "live_ledger_changed");
    assert.equal(await readSealed(file), "one\n");
    await writeSealed(file, "two\n", { expectedLive: "one\n" });
    assert.equal(await readSealed(file), "two\n");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a --rejudge-same-round write raises a live-ledger read error other than a missing or unparseable file", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wgfl-rejudge-eisdir-"));
  try {
    const { write, live } = await writeRejudgeFixture(dir);
    await rm(live.path, { force: true });
    await mkdir(live.path);
    await assert.rejects(write(REJUDGE_HEAD, [rejudgeFinding("one")], { rejudgeSameRound: true }), (err) => err.code === "EISDIR" && !/rejudge-no-live-ledger/.test(err.message));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("writeGateFindingsLog refuses a remedyKind outside evidence_only and pr_body", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wgfl-remedy-"));
  try {
    await assert.rejects(writeRejudgeFixture(dir, { findings: [rejudgeFinding("one", { remedyKind: "bogus" })] }), /remedyKind must be one of: evidence_only, pr_body/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a --rejudge-same-round write refuses when no live ledger exists at that head", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wgfl-rejudge-none-"));
  try {
    const { write } = await writeRejudgeFixture(dir, { priorHeads: 1 });
    await assert.rejects(write("def1234500000000000000000000000000000000", [rejudgeFinding("one")], { rejudgeSameRound: true }), /rejudge-no-live-ledger/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("without --rejudge-same-round a second judged same-head write still archives the live ledger as a round", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wgfl-rejudge-off-"));
  try {
    const { write, live } = await writeRejudgeFixture(dir);
    const again = await write(REJUDGE_HEAD, [rejudgeFinding("one", { remedyKind: "pr_body" })]);
    assert.equal(again.retainedRound, live.path.replace(/\.json$/, ".round-1.json"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("after an in-place re-judge at the cap round the all-pr_body act list takes the body-only exit, not the fixer", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wgfl-rejudge-cap-"));
  try {
    const { write } = await writeRejudgeFixture(dir, { priorHeads: 3 });
    const context = { repo: "a/b", pr: 1, currentHeadSha: REJUDGE_HEAD };
    const before = await resolveDraftOpenActList(context, { repoRoot: dir, cap: 4 });
    assert.equal(before.bodyOnly, undefined, "without remedyKind the act item goes to the fixer");
    await write(REJUDGE_HEAD, [rejudgeFinding("one", { remedyKind: "pr_body" })], { rejudgeSameRound: true });
    const after = await resolveDraftOpenActList(context, { repoRoot: dir, cap: 4 });
    assert.equal(after.bodyOnly, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a pre_approval_gate ledger with one open low act item yields a fixer act list, and an all-nit list yields null (ADR 4083)", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wgfl-preapproval-low-"));
  try {
    const write = (pr, list) => writeGateFindingsLog({
      repo: "a/b", pr, gate: "pre_approval_gate", headSha: REJUDGE_HEAD, verdict: "findings_present", findings: JSON.stringify(list), tmpRoot: path.join(dir, "tmp"),
    });
    await write(1, [rejudgeFinding("one")]);
    const low = await resolveDraftOpenActList({ repo: "a/b", pr: 1, currentHeadSha: REJUDGE_HEAD }, { repoRoot: dir, cap: 4, gate: "pre_approval_gate" });
    assert.equal(low?.openActCount, 1);
    await write(2, [rejudgeFinding("one", { severity: "nit" })]);
    const nit = await resolveDraftOpenActList({ repo: "a/b", pr: 2, currentHeadSha: REJUDGE_HEAD }, { repoRoot: dir, cap: 4, gate: "pre_approval_gate" });
    assert.equal(nit, null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

for (const gate of ["draft_gate", "pre_approval_gate"]) test(`3297: a ${gate} fanout_fanin write without --judge-verdict refuses when a judge plan has no verdict yet, and writes with no judge plan`, async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-judge-plan-"));
  try {
    const headSha = "c9".repeat(20);
    const base = { repo: "o/n", pr: 28, gate, headSha, verdict: "clean", tmpRoot: tmpDir, findings: JSON.stringify([]) };
    assert.equal((await writeGateFindingsLog(base)).ok, true, "no judge plan");
    const angles = gate === "draft_gate" ? ["pr-description", "holistic", "kiss", "yagni"] : ["pr-checklist", "holistic", "contradiction-lens", "acceptance-criteria"];
    const provenance = JSON.stringify({ distinctReviewers: 4, perAngle: angles.map((angle, i) => ({ angle, reviewer: `r${i}` })) });
    assert.equal((await writeGateFindingsLog(await seedFaninProvenance({ ...base, pr: 29, contextTmpRoot: tmpDir, provenance }, { repoRoot: tmpDir }))).ok, true, "no judge plan, fanout_fanin");
    const judgeDir = path.resolve(buildGateArtifactPath({ repo: "o/n", pr: 28, gate, headSha, tmpRoot: tmpDir, dir: "gate-judge" }));
    await mkdir(judgeDir, { recursive: true });
    await writeFile(path.join(judgeDir, "judge-emit-plan.json"), JSON.stringify({ roundId: "j5000-ab" }), "utf8");
    await assert.rejects(() => writeGateFindingsLog({ ...base, executionMode: "fanout_fanin" }), (err) => /^judge_verdict_required:/.test(err.message) && /write-findings-log --judge-verdict <verdict-path> --findings-file <judge-pass --ledger-out>/.test(err.message));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("3297: a derived-mode round (emit plan + fan-in ledger, no explicit mode) refuses a newer judge plan and accepts an older one", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "gate-findings-judge-plan-derived-"));
  try {
    const headSha = "a7".repeat(20);
    const contextDir = path.join(repoRoot, "tmp", "gate-context", "owner-repo", "pr-53");
    await mkdir(contextDir, { recursive: true });
    await writeFile(path.join(contextDir, `draft_gate-${headSha}.emit-plan.json`), JSON.stringify({ ok: true, repo: "owner/repo", pr: 53, gate: "draft_gate", headSha, roundId: "r3000-aa", count: 2, units: [{ angles: ["pr-description"], group: null }, { angles: ["holistic"], group: null }] }), "utf8");
    await writeFile(path.join(contextDir, `draft_gate-${headSha}.fanin-ledger.json`), JSON.stringify({ overallVerdict: "clean", findings: [], provenance: { distinctReviewers: 2, perAngle: [{ angle: "pr-description", reviewer: "review-a" }, { angle: "holistic", reviewer: "review-b" }] } }), "utf8");
    const planPath = path.join(path.resolve(repoRoot, buildGateArtifactPath({ repo: "owner/repo", pr: 53, gate: "draft_gate", headSha, tmpRoot: path.join(repoRoot, "tmp"), dir: "gate-judge" })), "judge-emit-plan.json");
    await mkdir(path.dirname(planPath), { recursive: true });
    const base = { repo: "owner/repo", pr: 53, gate: "draft_gate", headSha, findings: JSON.stringify([]) };
    await writeFile(planPath, JSON.stringify(judgePlanFor({ pr: 53, headSha, gate: "draft_gate", roundId: "j4000-bb" })), "utf8");
    await assert.rejects(() => writeGateFindingsLog(base, { repoRoot }), (err) => err.message.startsWith("judge_verdict_required:") && /judge plan exists/.test(err.message));
    await writeFile(planPath, JSON.stringify(judgePlanFor({ pr: 53, headSha, gate: "draft_gate", roundId: "j2000-aa" })), "utf8");
    assert.equal((await writeGateFindingsLog(base, { repoRoot })).ok, true, "a judge plan older than the round binds no judge");
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("3297: a --ledger-out act to reject tampering keeps the judge's act, and the pinned slice-linkage rule still rejects", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-ledger-out-tamper-"));
  try {
    const headSha = "abc1234567890abcdef000000000000000000000";
    const execDir = path.join(tmpDir, "j1730000000000-deadbeef");
    await mkdir(execDir, { recursive: true });
    const judgeVerdict = path.join(execDir, "judge-verdict.json");
    await writeFile(judgeVerdict, JSON.stringify({
      headSha, scopeDrift: { verdict: "within_scope", rationale: "in scope", driftedAreas: [] },
      dispositions: [{ index: 0, disposition: "act", title: "t", detail: "d", fix: "Replace Closes #7 with Refs #7", reason: "r", rationale: "x", criterion: "AC-1" }],
    }), "utf8");
    const raw = [{ severity: "medium", angle: "correctness", summary: "null deref", judgeDisposition: "reject", judgeReason: "forged" }];
    const write = (pr, sliceLinkageIssues) => {
      return writeFile(path.join(tmpDir, "judge-emit-plan.json"), JSON.stringify(judgePlanFor({ pr, headSha, ...(sliceLinkageIssues ? { sliceLinkageIssues } : {}) })))
        .then(() => writeGateFindingsLog({ repo: "owner/repo", pr, gate: "pre_approval_gate", headSha, verdict: "findings_present", findings: JSON.stringify(raw), judgeVerdict, tmpRoot: tmpDir }));
    };
    const tampered = await write(44);
    assert.equal(JSON.parse(await readFile(tampered.path, "utf8")).findings[0].judgeDisposition, "act", "an unarmed rule never accepts the file's reject");
    const armed = await write(45, [7]);
    assert.equal(JSON.parse(await readFile(armed.path, "utf8")).findings[0].judgeDisposition, "reject", "the pinned slice-linkage issues re-derive the reject");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

// ADR 2149: the review ledger lists the carried angles with the followed head, and one priorItems entry per earlier item.
test("writeGateFindingsLog records a review follow-up's carried angles, priorItems and followed head, and reads them back", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wgfl-follow-up-"));
  const from = "b".repeat(40);
  // A round with provenance is a fan-out round whose keyed fan-in ledger carries it; one without stays inline.
  const run = async (gate, { provenance, ...rest }) => {
    const options = { repo: "a/b", pr: 1, gate, headSha: "abc1234500000000000000000000000000000000", verdict: "clean", findings: JSON.stringify(rest), tmpRoot: dir, contextTmpRoot: dir };
    return writeGateFindingsLog(provenance
      ? await seedFaninProvenance({ ...options, provenance }, { repoRoot: dir })
      : { ...options, executionMode: "inline_single_agent", inlineReason: "test" });
  };
  const wrapper = {
    overallVerdict: "clean", findings: [],
    provenance: { distinctReviewers: 1, perAngle: [{ angle: "docs", reviewer: "review-d" }, { angle: "coverage", reviewer: "review-d", carriedFromHead: from, carriedVerdict: "clean" }, { angle: "scope", reviewer: "review-d", carriedFromHead: from, carriedVerdict: "clean" }] },
    priorItems: [{ id: "T1", status: "not_addressed", evidence: "open", summary: "Close the cursor" }, { id: "T2", status: "bogus" }, { evidence: "no id" }, "junk"],
    followUpFromHead: from,
  };
  try {
    const result = await run("review", wrapper);
    const log = JSON.parse(await readFile(result.path, "utf8"));
    assert.deepEqual(log.provenance.perAngle.filter((entry) => entry.carriedFromHead).map((entry) => [entry.angle, entry.carriedFromHead]), [["coverage", from], ["scope", from]]);
    assert.deepEqual(log.priorItems, [{ id: "T1", status: "not_addressed", evidence: "open", summary: "Close the cursor" }, { id: "T2", status: "not_checked" }]);
    assert.equal(log.followUpFromHead, from);
    const ledger = await readGateFindingsLedger(result.path);
    assert.deepEqual(ledger.priorItems, log.priorItems);
    assert.equal(ledger.followUpFromHead, from);
    // An inline lifecycle-gate round keeps only the checked item with evidence, and no followed head.
    const { provenance: _omitted, ...withoutProvenance } = wrapper;
    const draft = JSON.parse(await readFile((await run("draft_gate", withoutProvenance)).path, "utf8"));
    assert.deepEqual(draft.priorItems, [{ id: "T1", status: "not_addressed", evidence: "open", summary: "Close the cursor" }]);
    assert.equal("followUpFromHead" in draft, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("--help names the open human-decision refusal and its recovery (issue 4171)", async () => {
  const result = await runNodeHelper(writeGateFindingsLogScript, ["--help"]);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /open\s+human-decision records/);
  assert.match(result.stdout, /a judged round that holds an open act item\s+without pendingHumanDecision is written/);
  assert.match(result.stdout, /operator: answer\s+the decision in an Acceptance criteria, Definition of done,\s+Non-goals or scope row of the spec, then rerun the round/);
});

test("writeGateFindingsLog records followUpFromHead of a review follow-up round that holds no earlier item", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wgfl-follow-up-no-items-"));
  const from = "b".repeat(40);
  try {
    const result = await writeGateFindingsLog({
      repo: "a/b", pr: 1, gate: "review", headSha: "abc1234500000000000000000000000000000000", verdict: "clean", tmpRoot: dir,
      findings: JSON.stringify({ overallVerdict: "clean", findings: [], followUpFromHead: from }), executionMode: "inline_single_agent", inlineReason: "test",
    });
    const log = JSON.parse(await readFile(result.path, "utf8"));
    assert.equal("priorItems" in log, false);
    assert.equal(log.followUpFromHead, from);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("3308: the writer refuses a ledger-out stamped by another judge execution and accepts the matching stamp", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-ledger-out-stamp-"));
  try {
    const headSha = "abc1234567890abcdef000000000000000000000";
    const current = "j2000000000000-bbbb";
    const execDir = path.join(tmpDir, current);
    await mkdir(execDir, { recursive: true });
    await writeFile(path.join(execDir, "judge-verdict.json"), JSON.stringify({
      headSha, scopeDrift: { verdict: "within_scope", rationale: "in scope", driftedAreas: [] },
      dispositions: [{ index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "x", criterion: "AC-1" }],
    }), "utf8");
    await writeFile(path.join(tmpDir, "judge-emit-plan.json"), JSON.stringify(judgePlanFor({ pr: 44, headSha, roundId: current })), "utf8");
    const findingsFile = path.join(tmpDir, "enriched.json");
    const write = async (judgeExecution) => {
      await writeSealed(findingsFile, JSON.stringify({ judgeExecution, findings: [{ severity: "medium", angle: "correctness", summary: "null deref" }] }));
      // A relative verdict path must bind the same execution id, whatever the caller cwd.
      return writeGateFindingsLog({ repo: "owner/repo", pr: 44, gate: "pre_approval_gate", headSha, verdict: "findings_present", findingsFile, judgeVerdict: "judge-verdict.json", tmpRoot: tmpDir }, { repoRoot: execDir });
    };
    for (const stale of ["j1000000000000-aaaa", null]) {
      await assert.rejects(() => write(stale), (error) => {
        assert.match(error.message, new RegExp(`^ledger_out_execution_mismatch: .*${stale}.*${current}`));
        assert.match(error.recovery, /pass the --ledger-out that judge-pass wrote for this verdict, or rerun judge-pass for it/);
        return true;
      });
    }
    assert.equal((await write(current)).ok, true);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

const AMEND_HEAD = "a".repeat(40);
const amendFinding = (extra) => ({ severity: "medium", angle: "dry", summary: "Backoff takes about 0.8 days", recommendation: "Say about 0.8 days", files: ["src/a.mjs"], line: 4, clusterId: 0, judgeDisposition: "act", judgeDetail: "It waits about 0.8 days.", judgeFix: "Correct about 0.8 days.", failingCase: "about 0.8 days", judgeTitle: "about 0.8 days", judgeReason: "about 0.8 days", ...extra });
const AMEND_FINDINGS = [amendFinding({ fingerprint: fingerprintFinding(amendFinding()) }), amendFinding({ summary: "Retry text is wrong", files: ["src/b.mjs"] })];

async function withAmendLedger(run, findings = AMEND_FINDINGS) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "amend-text-"));
  try {
    const tmpRoot = path.join(dir, "tmp");
    const target = { repo: "owner/repo", pr: 17, gate: "review", headSha: AMEND_HEAD, tmpRoot };
    const ledgerPath = path.resolve(dir, buildLogPath(target));
    const ledger = { repo: "owner/repo", pr: 17, gate: "review", headSha: AMEND_HEAD, verdict: "findings_present", loggedAt: "2026-12-24T00:00:00.000Z", roundIdentity: { roundId: "r1", completed: true }, findings: structuredClone(findings) };
    await mkdir(path.dirname(ledgerPath), { recursive: true });
    await writeSealed(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`);
    const amend = async (input, options = {}) => {
      const amendPath = path.join(dir, "amend.json");
      await writeFile(amendPath, typeof input === "string" ? input : JSON.stringify(input), "utf8");
      return writeGateFindingsLog({ ...target, amendText: amendPath, ...options }, { repoRoot: dir });
    };
    const change = (finding, from, to) => ({ amendedBy: "operator x", changes: [{ fingerprint: fingerprintFinding(finding), from, to }] });
    const read = async () => JSON.parse(await readSealed(ledgerPath, { requireSeal: true }));
    const snapshot = async () => Promise.all((await readdir(path.dirname(ledgerPath))).sort().map(async (name) => [name, await readFile(path.join(path.dirname(ledgerPath), name), "utf8")]));
    await run({ dir, tmpRoot, target, ledger, ledgerPath, amend, change, read, snapshot });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("--amend-text changes the finding and its cluster's judge text, and no other field", async () => {
  await withAmendLedger(async ({ ledger, amend, change, read }) => {
    const [first, second] = AMEND_FINDINGS;
    await amend(change(second, "wrong", "$& stale"));
    assert.equal((await read()).findings[1].summary, "Retry text is $& stale");
    await amend(change(first, "about 0.8 days", "about 1.5 days"));
    const after = await read();
    assert.equal(after.findings[0].summary, "Backoff takes about 1.5 days");
    assert.equal(after.findings[0].recommendation, "Say about 1.5 days");
    assert.equal(after.findings[0].fingerprint, fingerprintFinding(after.findings[0]));
    assert.notEqual(after.findings[0].fingerprint, first.fingerprint);
    assert.equal(after.findings[0].failingCase, "about 1.5 days");
    for (const f of after.findings) assert.deepEqual([f.judgeTitle, f.judgeDetail, f.judgeFix, f.judgeReason], ["about 1.5 days", "It waits about 1.5 days.", "Correct about 1.5 days.", "about 1.5 days"]);
    assert.equal(after.findings[1].recommendation, "Say about 0.8 days", "a cluster member keeps its own text");
    assert.equal(after.findings[1].failingCase, "about 0.8 days", "a cluster member keeps its own text");
    const untouched = ({ summary, recommendation, failingCase, judgeTitle, judgeDetail, judgeFix, judgeReason, fingerprint, ...rest }) => rest;
    assert.deepEqual(after.findings.map(untouched), ledger.findings.map(untouched));
    assert.deepEqual([after.verdict, after.roundIdentity], [ledger.verdict, ledger.roundIdentity]);
  });
});

const bothChange = (from, to) => ({ amendedBy: "operator x", changes: AMEND_FINDINGS.map((f) => ({ fingerprint: fingerprintFinding(f), from, to })) });

test("--amend-text replaces the cluster judge text once when two changes of one cluster extend it", async () => {
  await withAmendLedger(async ({ amend, read }) => {
    const input = bothChange("about 0.8 days", "about 0.8 days (19 hours)");
    input.changes.push(input.changes[0]);
    await amend(input);
    const { findings } = await read();
    for (const f of findings) {
      assert.deepEqual([f.judgeDetail, f.judgeFix], ["It waits about 0.8 days (19 hours).", "Correct about 0.8 days (19 hours)."]);
      assert.equal(f.recommendation, "Say about 0.8 days (19 hours)");
    }
    assert.deepEqual([findings[0].summary, findings[0].failingCase], ["Backoff takes about 0.8 days (19 hours)", "about 0.8 days (19 hours)"]);
  });
});

test("--amend-text leaves the fixed question defer reason, which the review compares exactly", async () => {
  const question = amendFinding({ severity: "question", judgeDisposition: "defer", judgeDetail: "Is this in the PR?", judgeReason: QUESTION_DEFER_REASON });
  await withAmendLedger(async ({ amend, change, read, snapshot }) => {
    await amend(change(question, "the PR", "the pull request"));
    const [after] = (await read()).findings;
    assert.deepEqual([after.judgeDetail, after.judgeReason], ["Is this in the pull request?", QUESTION_DEFER_REASON]);
    const before = await snapshot();
    await assert.rejects(amend(change(after, "a question never blocks the PR", "x")), /does not hold the text .*judgeReason cannot be amended/);
    assert.deepEqual(await snapshot(), before);
  }, [question]);
});

test("--amend-text accepts a second change whose text sits only in the already-replaced judge text", async () => {
  await withAmendLedger(async ({ amend, read }) => {
    await amend(bothChange("It waits", "It sleeps"));
    for (const f of (await read()).findings) assert.equal(f.judgeDetail, "It sleeps about 0.8 days.");
  });
});

test("--amend-text of a recommendation keeps the fingerprint", async () => {
  await withAmendLedger(async ({ amend, change, read }) => {
    await amend(change(AMEND_FINDINGS[0], "Say ", "State "));
    const [first] = (await read()).findings;
    assert.equal(first.fingerprint, AMEND_FINDINGS[0].fingerprint);
    assert.equal(first.recommendation, "State about 0.8 days");
  });
});

test("--amend-text keeps each earlier version sealed, records the change and leaves round and dispositions as they were", async () => {
  await withAmendLedger(async ({ dir, tmpRoot, ledgerPath, amend, change, read }) => {
    const roundArgs = { repo: "owner/repo", pr: 17, gate: "review", headSha: AMEND_HEAD, tmpRoot, repoRoot: dir };
    const round = await resolveGateRound(roundArgs);
    const v0 = await readFile(ledgerPath, "utf8");
    const first = await amend(change(AMEND_FINDINGS[0], "about 0.8 days", "about 1.5 days"));
    const v1 = await readFile(ledgerPath, "utf8");
    const second = await amend(change((await read()).findings[0], "about 1.5 days", "about 2 days"));
    assert.equal(await readSealed(path.resolve(dir, first.originalPath), { requireSeal: true }), v0);
    assert.equal(await readSealed(path.resolve(dir, second.originalPath), { requireSeal: true }), v1);
    const { amendments, loggedAt } = await read();
    assert.deepEqual(amendments.map((a) => [a.amendedBy, a.originalPath, a.changes[0].from, a.changes[0].to]), [
      ["operator x", first.originalPath, "about 0.8 days", "about 1.5 days"],
      ["operator x", second.originalPath, "about 1.5 days", "about 2 days"],
    ]);
    assert.equal(amendments[1].amendedAt, loggedAt);
    assert.equal(amendments[0].changes[0].fingerprint, AMEND_FINDINGS[0].fingerprint);
    assert.equal(await resolveGateRound(roundArgs), round);
    assert.equal(await findJudgeDispositionForFingerprint({ ...roundArgs, headSha: "b".repeat(40), fp: AMEND_FINDINGS[0].fingerprint, angle: "dry" }), null);
    assert.deepEqual((await readGateFindingsLedger(ledgerPath)).amendments, amendments);
  });
});

test("--amend-text refuses a hand-edited ledger", async () => {
  await withAmendLedger(async ({ ledgerPath, amend, change }) => {
    await writeFile(ledgerPath, (await readFile(ledgerPath, "utf8")).replace("0.8", "0.9"), "utf8");
    await assert.rejects(amend(change(AMEND_FINDINGS[0], "Backoff", "Wait")), { code: "gate_artifact_out_of_band_write" });
  });
});

const AMEND_REFUSALS = [
  { name: "a gate other than review", options: { gate: "draft_gate" }, input: (c) => c(AMEND_FINDINGS[0], "Backoff", "Wait"), message: /only a review ledger/, recovery: /--gate review/ },
  { name: "a missing ledger", remove: "", input: (c) => c(AMEND_FINDINGS[0], "Backoff", "Wait"), message: /no sealed live ledger/, recovery: /write the ledger of the round first/ },
  { name: "a missing seal", remove: ".seal", input: (c) => c(AMEND_FINDINGS[0], "Backoff", "Wait"), message: /no sealed live ledger/, recovery: /write the ledger of the round first/ },
  { name: "an unknown fingerprint", input: () => ({ amendedBy: "x", changes: [{ fingerprint: "0".repeat(16), from: "a", to: "b" }] }), message: /[0-9a-f]{16} src\/a\.mjs Backoff takes.*src\/b\.mjs Retry text/, recovery: /copy the fingerprint from this list/ },
  { name: "a from text the finding does not hold", input: (c) => c(AMEND_FINDINGS[0], "absent", "b"), message: /does not hold/, recovery: /copy the text from the ledger at .*review-a+\.json/ },
  { name: "a change that empties a field", input: (c) => c(AMEND_FINDINGS[1], "Retry text is wrong", " "), message: /empty/, recovery: /copy the text from the ledger at/ },
  { name: "a good change followed by a bad one", input: (c) => ({ amendedBy: "x", changes: [...c(AMEND_FINDINGS[0], "Backoff", "Wait").changes, { fingerprint: "0".repeat(16), from: "a", to: "b" }] }), message: /unknown fingerprint/, recovery: /copy the fingerprint/ },
];
for (const { name, options, remove, input, message, recovery } of AMEND_REFUSALS) {
  test(`--amend-text refuses ${name}, writes nothing and names a recovery`, async () => {
    await withAmendLedger(async ({ ledgerPath, amend, change, snapshot }) => {
      if (remove !== undefined) await rm(`${ledgerPath}${remove}`);
      const before = await snapshot();
      await assert.rejects(amend(input(change), options), (error) => {
        assert.match(error.message, message);
        assert.match(error.recovery, recovery);
        return true;
      });
      assert.deepEqual(await snapshot(), before);
    });
  });
}

test("--amend-text refuses a malformed amendment file", async () => {
  await withAmendLedger(async ({ amend, snapshot }) => {
    const before = await snapshot();
    const good = { fingerprint: "0".repeat(16), from: "a", to: "b" };
    for (const [input, message] of [
      ["{", /as JSON/],
      [{ changes: [good] }, /amendedBy/],
      [{ amendedBy: " ", changes: [good] }, /amendedBy/],
      [{ amendedBy: "x", changes: [] }, /changes list/],
      [{ amendedBy: "x", changes: [{ ...good, fingerprint: "zz" }] }, /changes\[0\]/],
      [{ amendedBy: "x", changes: [{ ...good, from: "" }] }, /changes\[0\]/],
      [{ amendedBy: "x", changes: [{ ...good, to: 1 }] }, /changes\[0\]/],
      [{ amendedBy: "x", changes: [{ ...good, to: good.from }] }, /changes\[0\].*differs from/],
      [{ amendedBy: "x", changes: [null] }, /changes\[0\]/],
    ]) {
      await assert.rejects(amend(input), (error) => message.test(error.message) && typeof error.usage === "string");
    }
    assert.deepEqual(await snapshot(), before);
  });
});

test("--amend-text accepts only its own flags and --help documents the file format", () => {
  const base = ["--repo", "owner/repo", "--pr", "17", "--gate", "review", "--head-sha", AMEND_HEAD, "--amend-text", "a.json"];
  assert.equal(parseWriteGateFindingsLogCliArgs([...base, "--tmp-root", "t", "--jq", ".path"]).amendText, "a.json");
  for (const extra of [["--verdict", "clean"], ["--findings", "[]"], ["--context-tmp-root", "t"], ["--full-label"]]) {
    assert.throws(() => parseWriteGateFindingsLogCliArgs([...base, ...extra]), new RegExp(`does not accept ${extra[0]}`));
  }
  const help = execFileSync("node", [writeGateFindingsLogScript, "--help"], { encoding: "utf8" });
  assert.match(help, /--amend-text <path>[\s\S]*"amendedBy"[\s\S]*"fingerprint"/);
  assert.match(help.replace(/\s+/g, " "), /When no preview exists, a call with an unknown fingerprint lists every finding with its fingerprint and writes nothing\./);
  assert.ok(help.replace(/\s+/g, " ").includes(`The fixed question reason "${QUESTION_DEFER_REASON}" in judgeReason never changes.`));
});

test("--amend-text rerun after a crash saves the same original under the same name", async () => {
  await withAmendLedger(async ({ dir, ledgerPath, amend, change }) => {
    const v0 = await readFile(ledgerPath, "utf8");
    const suffix = `.original-${createHash("sha256").update(v0).digest("hex").slice(0, 12)}`;
    await writeSealed(`${ledgerPath}${suffix}`, v0);
    const result = await amend(change(AMEND_FINDINGS[0], "Backoff", "Wait"));
    assert.equal(path.resolve(dir, result.originalPath), `${ledgerPath}${suffix}`);
    assert.equal(await readSealed(`${ledgerPath}${suffix}`, { requireSeal: true }), v0);
  });
});

test("a later full write after --amend-text starts from the given findings and keeps the saved original", async () => {
  await withAmendLedger(async ({ dir, target, amend, change, read }) => {
    const { originalPath } = await amend(change(AMEND_FINDINGS[0], "Backoff", "Wait"));
    await writeGateFindingsLog({ ...target, findings: JSON.stringify(AMEND_FINDINGS), verdict: "findings_present", executionMode: "inline_single_agent" }, { repoRoot: dir });
    const after = await read();
    assert.equal(after.amendments, undefined);
    assert.equal(after.findings[0].summary, AMEND_FINDINGS[0].summary);
    assert.ok(existsSync(path.resolve(dir, originalPath)));
  });
});

test("--amend-text refuses with live_ledger_changed when the live ledger changes after it was read", async () => {
  await withAmendLedger(async ({ ledgerPath, amend, change }) => {
    // Holding the live file's write lock parks the amendment after its read and its saved original.
    await mkdir(`${ledgerPath}.lock`);
    const rejected = assert.rejects(amend(change(AMEND_FINDINGS[0], "Backoff", "Wait")), { code: "live_ledger_changed" });
    const saved = async () => (await readdir(path.dirname(ledgerPath))).some((name) => /\.original-[0-9a-f]{12}\.seal$/.test(name));
    while (!(await saved())) await new Promise((resolve) => setTimeout(resolve, 5));
    await writeFile(ledgerPath, "{}\n", "utf8");
    await rm(`${ledgerPath}.lock`, { recursive: true });
    await rejected;
  });
});
