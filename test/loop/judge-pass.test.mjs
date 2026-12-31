import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { readSealed } from "../../scripts/github/_gate-artifact-seal.mts";

import {
  judgePassCli as judgePassCliRaw,
  parseJudgePassCliArgs,
  runJudgePass,
  questionsForHandback,
  validateCliArgs,
} from "../../scripts/loop/judge-pass.mts";
import { trustCommentFixtures, useGhBridge } from "../_helpers.mjs";
import { fingerprintFinding } from "../../scripts/github/_gate-finding-text.mts";
import { buildDeferredFindingsComment } from "../../scripts/github/_finding-markers.mts";
import { buildGateArtifactPath, buildGateContextPath, buildGateEmitPlanPath } from "../../scripts/github/_gate-artifact-paths.mts";
import { writeGateFindingsLog } from "../../scripts/github/write-gate-findings-log.mts";
import { hasReopenLine, rejectClosingRefRemoval, sliceLinkageIssues } from "../../scripts/loop/_slice-linkage.mts";
import { resolveDraftRoundCap } from "../../scripts/github/_gate-round-cap.mts";
import { dedupeActListByCluster } from "@dev-loops/core/loop/finding-cluster";
import { shellQuote } from "../../scripts/_cli-primitives.mts";
import { TOOLCHAIN_ROOT } from "../../scripts/loop/_repo-root-resolver.mts";
import { executionIndexPath, pullWorkOrder, templateReceiptPath } from "../../scripts/github/_work-order-protocol.mts";
import { emitJudgeWorkOrder } from "../../scripts/loop/emit-judge-work-order.mts";
import { copilotBodyJudgePath, withPinnedCopilotBodyCluster } from "../../scripts/github/_copilot-body-disposition.mts";
import { createHash } from "node:crypto";
import { writeJson } from "@dev-loops/core/loop/phase-files";
import { sha256Hex } from "@dev-loops/core/loop/review-dispatch-plan";
import { consolidateGateFanin } from "../../scripts/loop/consolidate-fanin.mts";
import { buildGateReviewsDir } from "../../scripts/github/_gate-artifact-paths.mts";
import { dispatchPromptLayoutRecordPath } from "../../scripts/github/record-dispatch-prompt-layout.mts";
import { pullReceiptPath } from "../../scripts/github/_work-order-protocol.mts";
import { deliveredJudgePassCli as judgePassCli, deliverJudge, seedJudgeSources, writeVerdictAfterPull } from "./_judge-delivery-fixture.mjs";

const HEAD = "0123456789abcdef".padEnd(40, "0");

const HEAD_8 = HEAD.slice(0, 8);

function ledger(...findings) {
  return findings;
}

function finding(over = {}) {
  return {
    severity: "high",
    angle: "correctness",
    summary: "a defect",
    disposition: "accepted-for-fix",
    ...over,
  };
}

function verdict({ headSha = HEAD, dispositions = [], scopeDrift } = {}) {
  return {
    headSha,
    scopeDrift: scopeDrift ?? { verdict: "within_scope", rationale: "within AC", driftedAreas: [] },
    dispositions:
      dispositions.length > 0
        ? dispositions
        : [
            { index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "fixes AC-1" },
          ],
  };
}

test("runJudgePass derives the fixer act list and scopeDrift verdict (#1658)", () => {
  const findings = ledger(
    finding({ summary: "in-scope defect" }),
    finding({ severity: "low", summary: "real but follow-up", disposition: "deferred" }),
    finding({ severity: "medium", summary: "out of non-goal", disposition: "deferred" }),
    finding({ severity: "medium" }),
  );
  const v = verdict({
    dispositions: [
      { index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "fixes AC-1", criterion: "AC-1" },
      { index: 1, disposition: "defer", title: "t", detail: "d", fix: "f", reason: "r", rationale: "belongs in follow-up", followUpDraft: { title: "t", body: "b" } },
      { index: 2, disposition: "reject", title: "t", detail: "d", fix: "f", reason: "r", rationale: "out of non-goal NG-2", criterion: "NG-2" },
      { index: 3, disposition: "defer", title: "t", detail: "d", fix: "f", reason: "r", rationale: "duplicate of round 1", followUpDraft: { title: "t", body: "b" } },
    ],
  });
  const result = runJudgePass(findings, v, HEAD);
  assert.equal(result.act.length, 1);
  assert.equal(result.act[0].summary, "in-scope defect");
  assert.equal(result.act[0].judgeDisposition, "act");
  assert.equal(result.act[0].judgeCriterion, "AC-1");
  assert.equal(result.enriched.length, 4);
  assert.equal(result.enriched[1].judgeDisposition, "defer");
  assert.deepEqual(result.enriched[1].followUpDraft, { title: "t", body: "b" });
  assert.equal(result.enriched[2].judgeDisposition, "reject");
  assert.deepEqual(result.counts, { act: 1, defer: 2, reject: 1 });
  assert.equal(result.scopeDrift.verdict, "within_scope");
});

test("runJudgePass passes the prior ledger disposition through unchanged (relevance axis, #1525)", () => {
  const findings = ledger(finding({ severity: "medium", disposition: "accepted-for-fix" }), finding({ disposition: "deferred" }));
  const v = verdict({
    dispositions: [
      { index: 0, disposition: "defer", title: "t", detail: "d", fix: "f", reason: "r", rationale: "follow-up", followUpDraft: { title: "t", body: "b" } },
      { index: 1, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "in scope now" },
    ],
  });
  const result = runJudgePass(findings, v, HEAD);
  // The prior ledger disposition field passes through unchanged.
  assert.equal(result.enriched[0].disposition, "accepted-for-fix");
  assert.equal(result.enriched[0].judgeDisposition, "defer");
  assert.equal(result.enriched[1].disposition, "deferred");
  assert.equal(result.enriched[1].judgeDisposition, "act");
});

test("runJudgePass fails closed on a stale verdict headSha (#1658)", () => {
  const findings = ledger(finding());
  const stale = verdict({ headSha: "deadbeef" });
  assert.throws(
    () => runJudgePass(findings, stale, HEAD),
    /headSha.*does not match current head/i,
  );
});

test("runJudgePass fails closed on a malformed verdict artifact (validateJudgeVerdict)", () => {
  const findings = ledger(finding());
  assert.throws(() => runJudgePass(findings, { headSha: HEAD }, HEAD), /scopeDrift must be an object/);
  assert.throws(() => runJudgePass(findings, [], HEAD), /judge verdict must be a JSON object/);
});

test("runJudgePass fails closed on an out-of-range disposition index", () => {
  const findings = ledger(finding());
  const v = verdict({ dispositions: [{ index: 5, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "nope" }] });
  assert.throws(() => runJudgePass(findings, v, HEAD), /out of range/);
});

test("runJudgePass fails closed when the verdict does not dispose every finding (#1658)", () => {
  // Disposition covers array position 0 only; position 1 is undisposed and
  // must fail closed rather than silently drop out of the fixer act list.
  // The findings' own vestigial `index` fields are deliberately set to NOT
  // coincide with array position, so a regression that reports the stale
  // `f.index` field instead of the 0-based array position is caught here.
  const findings = ledger(finding({ index: 7 }), finding({ index: 9, summary: "undisposed" }));
  const v = verdict({ dispositions: [{ index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "in scope" }] });
  assert.throws(() => runJudgePass(findings, v, HEAD), /does not dispose 1 cluster\(s\) \(clusterIds: 1\)/);
});

// issue 2156: duplicate root-cause findings (same file:line:recommendation at
// this head) are clustered so the judge's disposition on one member projects
// onto every other member reporting the same root cause.
function locatedFinding(over = {}) {
  return finding({ file: "src/x.mjs", line: 10, recommendation: "add a null guard", ...over });
}

test("runJudgePass projects the representative's judge disposition onto every duplicate-root-cause member (#2156)", () => {
  const findings = ledger(
    locatedFinding({ angle: "correctness", summary: "null deref (angle A)" }),
    locatedFinding({ angle: "security", summary: "null deref (angle B)" }),
    finding({ severity: "medium", summary: "distinct finding" }),
  );
  const v = verdict({
    dispositions: [
      { index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "fixes AC-1", criterion: "AC-1" },
      { index: 1, disposition: "reject", title: "t", detail: "d", fix: "f", reason: "r", rationale: "duplicate, judge saw it independently" },
      { index: 2, disposition: "defer", title: "t", detail: "d", fix: "f", reason: "r", rationale: "follow-up", followUpDraft: { title: "t", body: "b" } },
    ],
  });
  const result = runJudgePass(findings, v, HEAD);
  // Both cluster members carry the REPRESENTATIVE's (index 0) disposition.
  assert.equal(result.enriched[0].judgeDisposition, "act");
  assert.equal(result.enriched[1].judgeDisposition, "act");
  assert.equal(result.enriched[1].judgeRationale, "fixes AC-1");
  assert.equal(result.enriched[1].judgeCriterion, "AC-1");
  assert.equal(result.enriched[2].judgeDisposition, "defer");
  assert.equal(result.counts.act, 2, "the raw tally counts every acted finding, one per reviewer report");
  assert.equal(result.act.length, 2);
});

// FIX 1 (#2156, Copilot round 2): applied.findings' recommendation/file text
// may already have been TRUNCATED by the ledger pipeline (consolidate-fanin
// truncates AFTER it clusters on lossless pre-truncation text and stamps
// `clusterId`). runJudgePass must consume that stamp, not recompute the
// cluster key from the (possibly truncated) ledger text.
test("runJudgePass consumes the stamped clusterId rather than recomputing from (truncated) recommendation text (#2156 FIX 1)", () => {
  const findings = ledger(
    // Same stamped clusterId (0), but DIFFERENT recommendation text — as if
    // truncation diverged their tails after the lossless cluster was formed.
    // A recompute would treat these as two separate root causes; consuming
    // the stamp still collapses them into one cluster.
    locatedFinding({ angle: "correctness", summary: "null deref (angle A)", recommendation: "add a null guard AAA", clusterId: 0 }),
    locatedFinding({ angle: "security", summary: "null deref (angle B)", recommendation: "add a null guard BBB", clusterId: 0 }),
    // IDENTICAL recommendation text but DISTINCT stamped clusterIds — a
    // recompute would wrongly merge these; consuming the stamp keeps them
    // separate clusters.
    locatedFinding({ angle: "performance", summary: "distinct root cause C", recommendation: "shared truncated tail", clusterId: 2 }),
    locatedFinding({ angle: "style", summary: "distinct root cause D", recommendation: "shared truncated tail", clusterId: 3 }),
  );
  const v = verdict({
    dispositions: [
      { index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "fixes AC-1", criterion: "AC-1" },
      { index: 2, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "fixes AC-2" },
      { index: 3, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "fixes AC-2 too" },
    ],
  });
  const result = runJudgePass(findings, v, HEAD);
  // Three clusters: {0,1} (shared stamp, different text), {2}, {3} (distinct
  // stamps, identical text) — grouped strictly by the stamped clusterId.
  assert.equal(result.clusters.length, 3);
  const clusterOf = (index) => result.clusters.find((c) => c.memberIndices.includes(index));
  assert.deepEqual(clusterOf(0).memberIndices, [0, 1]);
  assert.deepEqual(clusterOf(2).memberIndices, [2]);
  assert.deepEqual(clusterOf(3).memberIndices, [3]);
  // Raw tally still counts every acted finding, one per reviewer report.
  assert.equal(result.act.length, 4);
  const deduped = dedupeActListByCluster(result.act, result.clusters, result.enriched);
  // Same stamped clusterId (0/1) collapses to ONE remediation; distinct
  // stamped clusterIds (2, 3) stay TWO — regardless of the (truncated)
  // recommendation text.
  assert.equal(deduped.length, 3);
  assert.equal(deduped[0].summary, "null deref (angle A)");
  assert.equal(deduped[1].summary, "distinct root cause C");
  assert.equal(deduped[2].summary, "distinct root cause D");
});

test("validateCliArgs accepts a full invocation and canonicalizes the gate", () => {
  const opts = parseJudgePassCliArgs([
    "--repo", "mfittko/dev-loops",
    "--pr", "1658",
    "--gate", "PRE_APPROVAL_GATE",
    "--head-sha", HEAD_8,
    "--findings-file", "tmp/ledger.json",
    "--judge-verdict", "tmp/gate-judge/judge-verdict.json",
    "--out", "tmp/act.json",
  ]);
  assert.equal(opts.gate, "pre_approval_gate");
  assert.equal(opts.headSha, HEAD_8.toLowerCase());
  assert.equal(opts.repo, "mfittko/dev-loops");
});

test("validateCliArgs fails closed on bad gate / head-sha / missing required", () => {
  assert.throws(
    () =>
      parseJudgePassCliArgs([
        "--repo", "mfittko/dev-loops",
        "--pr", "1",
        "--gate", "bogus",
        "--head-sha", HEAD,
        "--findings-file", "a",
        "--judge-verdict", "b",
      ]),
    /--gate must be one of/,
  );
  assert.throws(
    () =>
      parseJudgePassCliArgs([
        "--repo", "mfittko/dev-loops",
        "--pr", "1",
        "--gate", "draft_gate",
        "--head-sha", "not-a-sha",
        "--findings-file", "a",
        "--judge-verdict", "b",
      ]),
    /--head-sha must be a 7-64 char hex SHA/,
  );
  assert.throws(
    () => validateCliArgs({ repo: "mfittko/dev-loops", pr: "1" }),
    /Missing required arguments/,
  );
});

test("judge-pass.mjs --help prints usage and exits 0 without the required arguments", () => {
  const stdout = execFileSync(process.execPath, [path.resolve("scripts/loop/judge-pass.mts"), "--help"], { encoding: "utf8" });
  assert.match(stdout, /^Usage: judge-pass\.mjs/);
  assert.match(stdout, /no decidable open act\s+cluster remains, the pass FAILS CLOSED/);
  assert.equal(parseJudgePassCliArgs(["-h"]).help, true);
});

test("validateCliArgs rejects empty-string path flags and pairwise collisions", () => {
  const base = ["--repo", "mfittko/dev-loops", "--pr", "1", "--gate", "draft_gate", "--head-sha", HEAD];
  assert.throws(
    () => parseJudgePassCliArgs([...base, "--findings-file", "", "--judge-verdict", "b"]),
    /Missing value for --findings-file/,
  );
  assert.throws(
    () => parseJudgePassCliArgs([...base, "--findings-file", "a", "--judge-verdict", ""]),
    /Missing value for --judge-verdict/,
  );
  assert.throws(() => parseJudgePassCliArgs([...base, "--bogus"]), /Unknown argument: --bogus/);
  assert.throws(
    () => parseJudgePassCliArgs([...base, "--findings-file", "a", "--judge-verdict", "b", "--out", "x", "--ledger-out", "x"]),
    /--out and --ledger-out must be different paths/,
  );
  assert.throws(
    () => parseJudgePassCliArgs([...base, "--findings-file", "a", "--judge-verdict", "a"]),
    /--findings-file and --judge-verdict must be different paths/,
  );
});

test("parseJudgePassCliArgs refuses two spellings of one output file", async () => {
  const base = ["--repo", "mfittko/dev-loops", "--pr", "1", "--gate", "draft_gate", "--head-sha", HEAD, "--findings-file", "a", "--judge-verdict", "b"];
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "judge-pass-spellings-")));
  try {
    await mkdir(path.join(root, "real"));
    await symlink(path.join(root, "real"), path.join(root, "link"));
    for (const [out, ledgerOut, extra = []] of [
      ["./x.json", "x.json"],
      ["x.json", path.join(root, "x.json"), ["--repo-root", root]],
      [path.join(root, "link", "x.json"), path.join(root, "real", "x.json")],
    ]) {
      assert.throws(
        () => parseJudgePassCliArgs([...base, ...extra, "--out", out, "--ledger-out", ledgerOut]),
        /--out and --ledger-out must be different paths/,
        `${out} vs ${ledgerOut}`,
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("judgePassCli resolves a relative findings-file against repo-root (#1658)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-root-"));
  await writeFile(
    path.join(tmpDir, "ledger.json"),
    JSON.stringify({ overallVerdict: "findings_present", findings: [finding({ summary: "resolve me" })] }),
  );
  await writeFile(
    path.join(tmpDir, "judge-verdict.json"),
    JSON.stringify(verdict({ dispositions: [{ index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "in scope" }] })),
  );
  // Run from a cwd that is NOT tmpDir (<repo-root>); findings/judge/out are all
  // relative and must resolve against tmpDir, not the process cwd.
  const payload = await judgePassCli(
    {
      repo: "mfittko/dev-loops",
      pr: "1658",
      gate: "draft_gate",
      headSha: HEAD,
      findingsFile: "./ledger.json",
      judgeVerdict: "./judge-verdict.json",
      out: "./act.json",
      ledgerOut: "./enriched.json",
    },
    { repoRoot: tmpDir },
  );
  assert.equal(payload.ok, true);
  assert.equal(payload.actCount, 1);
  assert.deepEqual(JSON.parse(await readFile(path.join(tmpDir, "act.json"), "utf8")).length, 1);
  assert.equal(JSON.parse(await readFile(path.join(tmpDir, "enriched.json"), "utf8")).findings[0].judgeDisposition, "act");
});

test("judgePassCli --out is deduped to one remediation per acted cluster; --ledger-out keeps every acted finding (#2156)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-dedup-"));
  await writeFile(
    path.join(tmpDir, "ledger.json"),
    JSON.stringify({
      overallVerdict: "findings_present",
      findings: [
        locatedFinding({ angle: "correctness", summary: "null deref (angle A)" }),
        locatedFinding({ angle: "security", summary: "null deref (angle B)" }),
        finding({ summary: "distinct finding" }),
        finding({ severity: "low", summary: "out of scope for this PR", disposition: "deferred" }),
      ],
    }),
  );
  await writeFile(
    path.join(tmpDir, "judge-verdict.json"),
    JSON.stringify(
      verdict({
        dispositions: [
          { index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "fixes AC-1", criterion: "AC-1" },
          { index: 1, disposition: "reject", title: "t", detail: "d", fix: "f", reason: "r", rationale: "duplicate" },
          { index: 2, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "also in scope" },
          { index: 3, disposition: "defer", title: "t", detail: "d", fix: "f", reason: "r", rationale: "valid but out of scope", followUpDraft: { title: "t", body: "b" } },
        ],
      }),
    ),
  );
  // Index 3 defers with a followUpDraft, which drives applyDeferralComment; stub
  // the gh deps (as the sibling tests do) so it never hits the real GitHub
  // API.
  const { deps } = stubDeferralDeps();
  const payload = await judgePassCli(
    {
      repo: "mfittko/dev-loops",
      pr: "1",
      gate: "draft_gate",
      headSha: HEAD,
      findingsFile: "./ledger.json",
      judgeVerdict: "./judge-verdict.json",
      out: "./act.json",
      ledgerOut: "./enriched.json",
    },
    { repoRoot: tmpDir, ...deps },
  );
  assert.equal(payload.ok, true);
  // Raw tally: both duplicate-cluster members (0, 1 via projection) plus the
  // distinct finding (2) were all acted on — one entry per reviewer report.
  assert.equal(payload.actCount, 3);
  const writtenAct = JSON.parse(await readFile(path.join(tmpDir, "act.json"), "utf8"));
  // Deduped fixer act list: exactly one entry per acted root cause.
  assert.equal(writtenAct.length, 2);
  assert.equal(writtenAct[0].summary, "null deref (angle A)");
  assert.equal(writtenAct[1].summary, "distinct finding");
  const enrichedLedger = JSON.parse(await readFile(path.join(tmpDir, "enriched.json"), "utf8"));
  // The durable ledger is NOT deduped — every acted finding is still present.
  assert.equal(enrichedLedger.findings.filter((f) => f.judgeDisposition === "act").length, 3);
  // The ledger verdict is the pre-judge severity verdict and says so (#3573).
  assert.equal(enrichedLedger.overallVerdict, "findings_present");
  assert.equal(enrichedLedger.overallVerdictBasis, "severity");
});

// #2246: a "clean" consolidator verdict means no BLOCKING-severity finding
// remains open (this repo blocks clean only on "high"). Under
// GATE-EXEC-BLOCKING-ONLY-FIX the fix cycle still acts on non-blocking findings
// (mediums in the fix window, triaged lows), so a clean verdict routinely
// carries non-blocking act findings and MUST NOT fail closed — it must produce
// the fixer act list and the enriched ledger like any other round. This
// reproduces the PR 2243 draft_gate round (consolidator clean, judge acts on
// mediums/lows only).
test("judgePassCli accepts a clean verdict whose acts are all non-blocking, producing the act list and ledger (#2246)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-clean-nonblocking-"));
  await writeFile(
    path.join(tmpDir, "ledger.json"),
    JSON.stringify({
      overallVerdict: "clean",
      findings: [
        finding({ severity: "medium", summary: "medium worth fixing now" }),
        finding({ severity: "low", summary: "cheap polish" }),
      ],
    }),
  );
  await writeFile(
    path.join(tmpDir, "judge-verdict.json"),
    JSON.stringify(verdict({ dispositions: [
      { index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "in the medium fix window" },
      { index: 1, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "fix while touching this code" },
    ] })),
  );
  const payload = await judgePassCli(
    {
      repo: "mfittko/dev-loops",
      pr: "2243",
      gate: "draft_gate",
      headSha: HEAD,
      findingsFile: "./ledger.json",
      judgeVerdict: "./judge-verdict.json",
      out: "./act.json",
      ledgerOut: "./enriched.json",
    },
    { repoRoot: tmpDir },
  );
  assert.equal(payload.ok, true);
  assert.equal(payload.actCount, 2);
  assert.equal(JSON.parse(await readFile(path.join(tmpDir, "act.json"), "utf8")).length, 2);
  assert.equal(
    JSON.parse(await readFile(path.join(tmpDir, "enriched.json"), "utf8")).findings.filter((f) => f.judgeDisposition === "act").length,
    2,
  );
});

for (const [label, maxReviewRounds, expectedActs] of [["at the round cap", 1, 4], ["in draft round 1 below the round cap", 4, 4]]) test(`judgePassCli: an act verdict on 3 low + 1 nit findings ${label} leaves ${expectedActs} act items (ADR 0188)`, async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-low-nit-"));
  await writeFile(path.join(tmpDir, ".devloops.json"), JSON.stringify({ version: 1, gates: { draft: { maxReviewRounds } } }));
  await writeFile(
    path.join(tmpDir, "ledger.json"),
    JSON.stringify({
      overallVerdict: "clean",
      findings: [
        finding({ severity: "low", summary: "low one" }),
        finding({ severity: "low", summary: "low two" }),
        finding({ severity: "low", summary: "low three" }),
        finding({ severity: "nit", summary: "a nit" }),
      ],
    }),
  );
  const act = { disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "tempting to fix" };
  await writeFile(
    path.join(tmpDir, "judge-verdict.json"),
    JSON.stringify(verdict({ dispositions: [0, 1, 2, 3].map((index) => ({ index, ...act })) })),
  );
  const payload = await judgePassCli(
    { repo: "mfittko/dev-loops", pr: "2243", gate: "draft_gate", headSha: HEAD, findingsFile: "./ledger.json", judgeVerdict: "./judge-verdict.json", out: "./act.json", ledgerOut: "./enriched.json" },
    { repoRoot: tmpDir, ...stubDeferralDeps().deps },
  );
  assert.equal(payload.ok, true);
  assert.equal(payload.actCount, expectedActs);
  assert.equal(JSON.parse(await readFile(path.join(tmpDir, "act.json"), "utf8")).length, expectedActs);
});

test("judgePassCli: a completed live same-head ledger counts as an earlier round, so round 2 closes an all-nit act cluster as the writer does (GATE-EXEC-LOW-ROUND-FLOOR)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-own-ledger-"));
  await writeFile(path.join(tmpDir, ".devloops.json"), JSON.stringify({ version: 1, gates: { draft: { maxReviewRounds: 4 } } }));
  // The durable log is written after judge-pass: a completed ledger at the head is an earlier round of the same head.
  const ledgerDir = path.join(tmpDir, "tmp", "gate-findings", "mfittko-dev-loops", "pr-3080");
  await mkdir(ledgerDir, { recursive: true });
  await writeFile(path.join(ledgerDir, `draft_gate-${HEAD}.json`), JSON.stringify({
    repo: "mfittko/dev-loops", pr: 3080, gate: "draft_gate", headSha: HEAD, verdict: "findings_present", loggedAt: "2026-11-05T00:00:00.000Z",
    findings: [finding({ severity: "nit", summary: "a nit", judgeDisposition: "act" })],
  }));
  await writeFile(path.join(tmpDir, "ledger.json"), JSON.stringify({ overallVerdict: "findings_present", findings: [finding({ severity: "nit", summary: "a nit" })] }));
  await writeFile(path.join(tmpDir, "judge-verdict.json"), JSON.stringify(verdict({ dispositions: [{ index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "tidy" }] })));
  const payload = await judgePassCli(
    { repo: "mfittko/dev-loops", pr: "3080", gate: "draft_gate", headSha: HEAD, findingsFile: "./ledger.json", judgeVerdict: "./judge-verdict.json", out: "./act.json", ledgerOut: "./enriched.json", tmpRoot: "./tmp" },
    { repoRoot: tmpDir, ...stubDeferralDeps().deps },
  );
  assert.equal(payload.actCount, 0, "round 2 closes the all-nit act cluster");
  assert.equal(payload.overridden[0].applied, "reject");
});

test("judgePassCli: a re-judge in the same emit round (new j<id>, same roundId) counts the live ledger as the same round, as the writer does", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-same-round-"));
  await writeFile(path.join(tmpDir, ".devloops.json"), JSON.stringify({ version: 1, gates: { draft: { maxReviewRounds: 4 } } }));
  const ledgerDir = path.join(tmpDir, "tmp", "gate-findings", "mfittko-dev-loops", "pr-3080");
  await mkdir(ledgerDir, { recursive: true });
  await writeFile(path.join(ledgerDir, `draft_gate-${HEAD}.json`), JSON.stringify({
    repo: "mfittko/dev-loops", pr: 3080, gate: "draft_gate", headSha: HEAD, verdict: "findings_present", loggedAt: "2026-11-05T00:00:00.000Z",
    roundIdentity: { roundId: "r1-aa", judgeExecution: "j1-aa", completed: true },
    findings: [finding({ severity: "nit", summary: "a nit", judgeDisposition: "act" })],
  }));
  const planPath = path.join(tmpDir, buildGateEmitPlanPath({ repo: "mfittko/dev-loops", pr: 3080, gate: "draft_gate", headSha: HEAD }));
  await mkdir(path.dirname(planPath), { recursive: true });
  await writeFile(planPath, JSON.stringify({ roundId: "r1-aa" }));
  await mkdir(path.join(tmpDir, "j2-bb"));
  await writeFile(path.join(tmpDir, "ledger.json"), JSON.stringify({ overallVerdict: "findings_present", findings: [finding({ severity: "nit", summary: "a nit" })] }));
  await writeFile(path.join(tmpDir, "j2-bb", "judge-verdict.json"), JSON.stringify(verdict({ dispositions: [{ index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "tidy" }] })));
  const payload = await judgePassCli(
    { repo: "mfittko/dev-loops", pr: "3080", gate: "draft_gate", headSha: HEAD, findingsFile: "./ledger.json", judgeVerdict: "./j2-bb/judge-verdict.json", out: "./act.json", ledgerOut: "./enriched.json", tmpRoot: "./tmp" },
    { repoRoot: tmpDir, ...stubDeferralDeps().deps },
  );
  assert.equal(payload.actCount, 1, "round 1 keeps the all-nit act cluster");
});

test("4819: judgePassCli does not count a stamped body-only rerun, and counts a stamped plan without an earlier log of its head", async () => {
  for (const [head, actCount] of [[HEAD, 1], ["9".repeat(40), 0]]) {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-rerun-"));
    await writeFile(path.join(tmpDir, ".devloops.json"), JSON.stringify({ version: 1, gates: { draft: { maxReviewRounds: 4 } } }));
    const ledgerDir = path.join(tmpDir, "tmp", "gate-findings", "mfittko-dev-loops", "pr-3080");
    await mkdir(ledgerDir, { recursive: true });
    await writeFile(path.join(ledgerDir, `draft_gate-${head}.round-1.json`), JSON.stringify({ repo: "mfittko/dev-loops", pr: 3080, gate: "draft_gate", headSha: head, verdict: "findings_present", loggedAt: "2026-11-05T00:00:00.000Z", findings: [] }));
    // Plan and context live under their own --context-tmp-root, so the delivery fixture does not overwrite the recorded PR base (the merge probe of a prior round at another head needs it).
    const ids = { repo: "mfittko/dev-loops", pr: 3080, gate: "draft_gate", headSha: HEAD, tmpRoot: "ctx" };
    const planPath = path.join(tmpDir, buildGateEmitPlanPath(ids));
    await mkdir(path.dirname(planPath), { recursive: true });
    await writeFile(planPath, JSON.stringify({ roundId: "r2-aa", bodyOnlyRerun: true }));
    await writeFile(path.join(tmpDir, buildGateContextPath(ids)), JSON.stringify({ baseFreshness: { base: "main" } }));
    await writeFile(path.join(tmpDir, "ledger.json"), JSON.stringify({ overallVerdict: "findings_present", findings: [finding({ severity: "nit", summary: "a nit" })] }));
    await writeFile(path.join(tmpDir, "judge-verdict.json"), JSON.stringify(verdict({ dispositions: [{ index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "tidy" }] })));
    const payload = await judgePassCli(
      { repo: "mfittko/dev-loops", pr: "3080", gate: "draft_gate", headSha: HEAD, findingsFile: "./ledger.json", judgeVerdict: "./judge-verdict.json", out: "./act.json", ledgerOut: "./enriched.json", tmpRoot: "./tmp", contextTmpRoot: "ctx" },
      { repoRoot: tmpDir, ...stubDeferralDeps().deps },
    );
    assert.equal(payload.actCount, actCount, head === HEAD ? "the rerun is round 1" : "the stamped round without an earlier log is round 2");
  }
});

test("runJudgePass never defers an unstamped [low, medium] duplicate cluster through the low-nit coercion (ADR 0188)", () => {
  const findings = ledger(
    locatedFinding({ severity: "low", angle: "correctness", summary: "null deref (low report)" }),
    locatedFinding({ severity: "medium", angle: "security", summary: "null deref (medium report)" }),
  );
  const act = { disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "in scope" };
  const result = runJudgePass(findings, verdict({ dispositions: [{ index: 0, ...act }, { index: 1, ...act }] }), HEAD, { pastCap: true, round: 4 });
  assert.deepEqual(result.enriched.map((f) => f.judgeDisposition), ["act", "act"]);
});

for (const [label, severities, options] of [["[nit, low] in round 1", ["nit", "low"], { pastCap: false, round: 1 }], ["[low, medium] at the cap", ["low", "medium"], { pastCap: true, round: 4 }]]) test(`the deduped fixer act list keeps the full ${label} cluster severities (ADR 0188)`, () => {
  const findings = ledger(...severities.map((severity, i) => locatedFinding({ severity, angle: i === 0 ? "correctness" : "security", summary: `null deref (${severity} report)` })));
  const act = { disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "in scope" };
  const result = runJudgePass(findings, verdict({ dispositions: [{ index: 0, ...act }, { index: 1, ...act }] }), HEAD, options);
  const deduped = dedupeActListByCluster(result.act, result.clusters, result.enriched);
  assert.equal(deduped.length, 1);
  assert.deepEqual(deduped[0].clusterSeverities, severities);
});

test("judgePassCli accepts a clean low-only ledger whose failOpen act is promoted to medium (ADR 0188)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-failopen-clean-"));
  await writeFile(path.join(tmpDir, ".devloops.json"), JSON.stringify({ version: 1, gates: { draft: { maxReviewRounds: 4, blockCleanOnFindingSeverities: ["high", "medium"] } } }));
  await writeFile(path.join(tmpDir, "ledger.json"), JSON.stringify({ overallVerdict: "clean", findings: [finding({ severity: "low", summary: "low one" })] }));
  await writeFile(
    path.join(tmpDir, "judge-verdict.json"),
    JSON.stringify(verdict({ dispositions: [{ index: 0, disposition: "act", failOpen: true, title: "t", detail: "d", fix: "f", reason: "r", rationale: "fail open" }] })),
  );
  const payload = await judgePassCli(
    { repo: "mfittko/dev-loops", pr: "2243", gate: "draft_gate", headSha: HEAD, findingsFile: "./ledger.json", judgeVerdict: "./judge-verdict.json", out: "./act.json", ledgerOut: "./enriched.json" },
    { repoRoot: tmpDir, ...stubDeferralDeps().deps },
  );
  assert.equal(payload.ok, true);
  assert.equal(JSON.parse(await readFile(path.join(tmpDir, "act.json"), "utf8"))[0].severity, "medium");
});

test("runJudgePass keeps an unstamped [nit, low] duplicate act on both in round 1 and round 2 (ADR 4083)", () => {
  const findings = ledger(
    locatedFinding({ severity: "nit", angle: "correctness", summary: "null deref (nit report)" }),
    locatedFinding({ severity: "low", angle: "security", summary: "null deref (low report)" }),
  );
  const act = { disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "in scope" };
  const run = (round) => runJudgePass(findings, verdict({ dispositions: [{ index: 0, ...act }, { index: 1, ...act }] }), HEAD, { pastCap: false, round }).enriched.map((f) => f.judgeDisposition);
  assert.deepEqual(run(1), ["act", "act"]);
  assert.deepEqual(run(2), ["act", "act"]);
});

// ADR 0339, ADR 4083: from draft_gate round 2 on, a defer on a low cluster floors at reject, unless the judge names an exception. An act on a low stays act.
const lowFloorDispose = (disposition, options, extra = {}, severities = ["low"]) => {
  const findings = ledger(...severities.map((severity, i) => locatedFinding({ severity, angle: `angle-${i}`, summary: `null deref (${severity} report ${i})`, clusterId: 0 })));
  const base = disposition === "act" ? {} : { reason: "out of scope", followUpDraft: { title: "t", body: "b" } };
  const dispositions = [{ index: 0, disposition, title: "t", detail: "d", fix: "f", rationale: "in scope", ...base, ...extra }];
  return runJudgePass(findings, verdict({ dispositions }), HEAD, options).enriched.map((f) => [f.judgeDisposition, f.judgeReason?.split(" ")[0]]);
};

test("a low act stays act in draft round 1 (ADR 0339)", () => {
  assert.deepEqual(lowFloorDispose("act", { round: 1 }), [["act", undefined]]);
});

test("a low act stays act in draft round 2 and past the cap round, and a low defer floors at reject (ADR 0339, ADR 4083)", () => {
  assert.deepEqual(lowFloorDispose("act", { round: 2 }), [["act", undefined]]);
  assert.deepEqual(lowFloorDispose("act", { round: 4 }), [["act", undefined]]);
  assert.deepEqual(lowFloorDispose("defer", { round: 2 }), [["reject", "low_floor"]]);
  assert.deepEqual(lowFloorDispose("defer", { round: 4 }), [["reject", "low_floor"]]);
});

test("the low floor and question defer reasons read as a code and a plain explanation", () => {
  const reasonOf = (severity, round) => {
    const findings = ledger(locatedFinding({ severity, clusterId: 0 }));
    const dispositions = [{ index: 0, disposition: "act", title: "t", detail: "d", fix: "f", rationale: "in scope" }];
    return runJudgePass(findings, verdict({ dispositions }), HEAD, { round }).enriched[0].judgeReason;
  };
  assert.equal(reasonOf("nit", 2), "low_floor (a low or nit finding closes without a fix after round 1)");
  assert.equal(reasonOf("question", 1), "question_defer (a question never blocks the PR)");
});

test("a judged reject of a low keeps its own reason from round 2 on (ADR 0339)", () => {
  assert.deepEqual(lowFloorDispose("reject", { round: 3 }), [["reject", "out"]]);
});

for (const lowException of ["unmet_ac", "regression", "security"]) test(`a low marked ${lowException} keeps its judged disposition in round 2 and past the cap (ADR 0339)`, () => {
  assert.deepEqual(lowFloorDispose("act", { round: 2 }, { lowException }), [["act", undefined]]);
  assert.deepEqual(lowFloorDispose("act", { round: 5 }, { lowException }), [["act", undefined]]);
  assert.deepEqual(lowFloorDispose("defer", { round: 5 }, { lowException }), [["defer", "out"]]);
});

test("a [nit, low] cluster keeps act in round 2, and a defer on it floors at reject unless an exception names it (ADR 0339, ADR 4083)", () => {
  assert.deepEqual(lowFloorDispose("act", { round: 2 }, {}, ["nit", "low"]), [["act", undefined], ["act", undefined]]);
  assert.deepEqual(lowFloorDispose("defer", { round: 2 }, {}, ["nit", "low"]), [["reject", "low_floor"], ["reject", "low_floor"]]);
  assert.deepEqual(lowFloorDispose("defer", { round: 2 }, { lowException: "regression" }, ["nit", "low"]).map((r) => r[0]), ["defer", "defer"]);
});

test("a failOpen low keeps its medium act in round 2 (ADR 0188)", () => {
  assert.deepEqual(lowFloorDispose("act", { round: 2 }, { failOpen: true }), [["act", undefined]]);
});

test("a lowException other than unmet_ac, regression or security fails the judge verdict closed (ADR 0339)", () => {
  assert.throws(() => lowFloorDispose("act", { round: 2 }, { lowException: "tempting" }), /lowException/);
});

// #2246: the fail-closed half of the same rule — a clean verdict with an act on
// a BLOCKING severity (high, in this repo's block set) is genuinely invalid: an
// acted high is unresolved blocking work, so the round cannot be clean.
test("judgePassCli fails closed when a clean verdict carries an act on a blocking severity (#2246)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-clean-blocking-act-"));
  await writeFile(
    path.join(tmpDir, "ledger.json"),
    JSON.stringify({ overallVerdict: "clean", findings: [finding({ severity: "high", summary: "blocking defect" })] }),
  );
  await writeFile(
    path.join(tmpDir, "judge-verdict.json"),
    JSON.stringify(verdict({ dispositions: [{ index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "must fix now" }] })),
  );
  await assert.rejects(
    judgePassCli(
      {
        repo: "mfittko/dev-loops",
        pr: "1",
        gate: "draft_gate",
        headSha: HEAD,
        findingsFile: "./ledger.json",
        judgeVerdict: "./judge-verdict.json",
        out: "./act.json",
        ledgerOut: "./enriched.json",
      },
      { repoRoot: tmpDir },
    ),
    /clean verdict is invalid with .* at a blocking severity/,
  );
});

// #2246: end-to-end proof that judge-pass reads the gate's CONFIGURED
// blockCleanOnFindingSeverities and maps the gate name to the right config key
// (draft_gate->draft, else->preApproval). A repo that widens its block set to
// include `medium` must fail closed on a clean verdict with a medium act — the
// guard-level unit test covers the widened set in isolation, this covers the
// resolveBlockingSeverities config->gateKey->guard wiring the CLI actually runs.
test("judgePassCli reads a configured widened block set and fails a clean+medium-act round closed, per gate key (#2246)", async () => {
  // gate -> the .devloops config section resolveBlockingSeverities must select.
  // The informational `review` gate has no config section of its own and reuses
  // pre_approval_gate's blocking severities (matching consolidate-fanin.mjs).
  for (const [gate, section] of [["draft_gate", "draft"], ["pre_approval_gate", "preApproval"], ["review", "preApproval"]]) {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), `judge-pass-configured-block-${section}-`));
    await writeFile(
      path.join(tmpDir, ".devloops"),
      `version: 1\ngates:\n  ${section}:\n    blockCleanOnFindingSeverities: [high, medium]\n`,
    );
    await writeFile(
      path.join(tmpDir, "ledger.json"),
      JSON.stringify({ overallVerdict: "clean", findings: [finding({ severity: "medium", summary: "now-blocking medium" })] }),
    );
    await writeFile(
      path.join(tmpDir, "judge-verdict.json"),
      JSON.stringify(verdict({ dispositions: [{ index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "must fix now" }] })),
    );
    await assert.rejects(
      judgePassCli(
        {
          repo: "mfittko/dev-loops",
          pr: "1",
          gate,
          headSha: HEAD,
          findingsFile: "./ledger.json",
          judgeVerdict: "./judge-verdict.json",
          out: "./act.json",
          ledgerOut: "./enriched.json",
        },
        { repoRoot: tmpDir },
      ),
      /clean verdict is invalid with .* at a blocking severity \(medium\)/,
      `gate ${gate} must resolve gates.${section}.blockCleanOnFindingSeverities`,
    );
  }
});

// #2246: resolveBlockingSeverities fails CLOSED on a malformed .devloops rather
// than silently degrading to the ["high"] default — a broken config must not
// let a would-be-blocking act slip through as clean.
test("judgePassCli fails closed when the gate config cannot be loaded (#2246)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-bad-config-"));
  // A schema-invalid blockCleanOnFindingSeverities (unknown severity) makes
  // loadDevLoopConfig return a non-empty errors[]; resolveBlockingSeverities
  // must throw rather than fall back.
  await writeFile(
    path.join(tmpDir, "ledger.json"),
    JSON.stringify({ overallVerdict: "clean", findings: [finding({ severity: "low", summary: "x" })] }),
  );
  const options = {
    repo: "mfittko/dev-loops",
    pr: "1",
    gate: "draft_gate",
    headSha: HEAD,
    findingsFile: "./ledger.json",
  };
  // Deliver the judge work order under a valid config, then break the config so
  // only judge-pass's own resolveGateSettings guard can refuse.
  const sources = await seedJudgeSources(tmpDir, { ...options, pr: Number(options.pr) });
  const { plan, receiptTmpRoot } = await deliverJudge(tmpDir, sources);
  await writeVerdictAfterPull(
    plan.workOrder.outputRefs[0],
    Buffer.from(JSON.stringify(verdict({ dispositions: [{ index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "y" }] }))),
  );
  await writeFile(
    path.join(tmpDir, ".devloops"),
    "version: 1\ngates:\n  draft:\n    blockCleanOnFindingSeverities: [bogus-severity]\n",
  );
  await assert.rejects(
    judgePassCliRaw(
      { judgePlan: plan.planPath, ...options, judgeVerdict: plan.workOrder.outputRefs[0] },
      { repoRoot: tmpDir, receiptTmpRoot },
    ),
    /invalid dev-loops config/, // the round-cap resolver reads the config first and fails closed (ADR 0188)
  );
});

// FIX D (#2156): the clean+act invariant must fail BEFORE any durable side
// effect — neither the approvals record nor a deferral comment may be
// written for a round that is about to be rejected. Combines a clean
// ledger + nonzero act count (as above) with BOTH side-effect seams engaged
// (--approvals-out via --spec-file, and a deferred finding that would
// otherwise drive applyDeferralComment) to prove the ordering, not just the
// throw.
test("judgePassCli: rejecting a clean+act round posts no deferral comment and writes no approvals record (#2156)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-clean-act-no-side-effects-"));
  const { specDigest, contentDigest, criterionIds } = await specDigests();
  const findings = [finding(), finding({ severity: "low", summary: "would-be follow-up", disposition: "deferred" })];
  // A "clean" overallVerdict paired with an act-disposed finding (index 0) —
  // the invalid combination. Index 1 defers with a followUpDraft, which
  // would (pre-fix) reach applyDeferralComment before the assertion threw.
  await writeFile(path.join(tmpDir, "ledger.json"), JSON.stringify({ overallVerdict: "clean", findings }));
  await writeFile(
    path.join(tmpDir, "judge-verdict.json"),
    JSON.stringify(verdict({
      dispositions: [
        { index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "actually needs fixing now" },
        { index: 1, disposition: "defer", title: "t", detail: "d", fix: "f", reason: "r", rationale: "follow-up", followUpDraft: { title: "t", body: "b" } },
      ],
    })),
  );
  await writeFile(path.join(tmpDir, "spec.json"), JSON.stringify(SPEC_FIXTURE));
  await writeFile(
    path.join(tmpDir, "spec-authority.json"),
    JSON.stringify({ specDigest, headSha: HEAD, contentDigest, decisions: [
      { index: 0, outcome: "valid_compliant", specDigest, headSha: HEAD, contentDigest, checkedCriteria: criterionIds, rationale: "ok", authorizedRemediation: "x", defectClass: "c", siteQuery: "q" },
      { index: 1, outcome: "valid_compliant", specDigest, headSha: HEAD, contentDigest, checkedCriteria: criterionIds, rationale: "ok", authorizedRemediation: "x", defectClass: "c", siteQuery: "q" },
    ] }),
  );
  const { deps, runCalls, commentCalls } = stubDeferralDeps();
  const approvalsPath = path.join(tmpDir, "approvals.json");
  await assert.rejects(
    judgePassCli(
      {
        repo: "mfittko/dev-loops",
        pr: "2000",
        gate: "pre_approval_gate",
        headSha: HEAD,
        findingsFile: "./ledger.json",
        judgeVerdict: "./judge-verdict.json",
        specFile: "./spec.json",
        contentDigest,
        specAuthorityVerdict: "./spec-authority.json",
        approvalsOut: "./approvals.json",
      },
      { repoRoot: tmpDir, ...deps },
    ),
    /clean verdict is invalid with .* at a blocking severity/,
  );
  assert.equal(runCalls.length, 0, "no gh call before the round is rejected");
  assert.equal(commentCalls.length, 0, "no deferral comment posted before the round is rejected");
  assert.equal(existsSync(approvalsPath), false, "no approvals record written before the round is rejected");
});

// A `defer` disposition goes as ONE batched comment on the deferral comment
// target. `run` answers only the two reads (the closing-reference lookup and
// the target's comment list); any other gh call — `gh issue create` included —
// throws, so no test here can create an issue. `commentIssue` is stubbed so
// nothing hits the real API. `closing` lists the PR's closing issue numbers;
// `listed` holds the target's existing comment bodies.
// The stub is stateful like GitHub (ADR 3892): a posted comment joins the target's list, and a `pr edit` replaces
// the PR body and drops the closing relationship. `body` is the PR body.
function stubDeferralDeps({ closing = [], listed = [], body = "" } = {}) {
  const runCalls = [];
  const commentCalls = [];
  const posted = [...listed];
  const state = { closing, body };
  const run = async (_cmd, args) => {
    runCalls.push(args);
    if (args[0] === "pr" && args[1] === "view") {
      return { code: 0, stdout: JSON.stringify({ body: state.body, closingIssuesReferences: state.closing.map((number) => ({ number, repository: { name: "dev-loops", owner: { login: "mfittko" } } })) }), stderr: "" };
    }
    if (args[0] === "pr" && args[1] === "edit") {
      state.body = args[args.indexOf("--body") + 1];
      state.closing = [];
      return { code: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "api" && args.some((arg) => /\/issues\/\d+\/comments/.test(arg))) {
      return { code: 0, stdout: JSON.stringify(trustCommentFixtures([posted.map((text) => ({ body: text }))])), stderr: "" };
    }
    throw new Error(`unexpected gh call: ${args.join(" ")}`);
  };
  const commentIssue = async (opts) => {
    commentCalls.push(opts);
    posted.push(opts.body);
    return { ok: true, repo: opts.repo, issue: opts.issue, commentUrl: `https://github.com/${opts.repo}/issues/${opts.issue}#issuecomment-1` };
  };
  useGhBridge(run);
  return { deps: { run, commentIssue }, runCalls, commentCalls };
}

async function runDeferRound({ findings, dispositions, deps, config, pr = "1658", gate = "draft_gate", durable, focus }) {
  // The client's reads go to this round's stub, not to the one a case built last.
  useGhBridge(deps.run);
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-defer-"));
  // A durable findings log written before the pass (write-gate-findings-log --judge-verdict never records a defer target).
  const durablePath = path.join(tmpDir, "tmp", "gate-findings", "mfittko-dev-loops", `pr-${pr}`, `${gate}-${HEAD}.json`);
  if (durable) {
    await mkdir(path.dirname(durablePath), { recursive: true });
    await writeFile(durablePath, JSON.stringify(Array.isArray(durable) ? { repo: "mfittko/dev-loops", pr: Number(pr), gate, headSha: HEAD, verdict: "findings_present", findings: durable } : durable));
  }
  if (config) await writeFile(path.join(tmpDir, ".devloops.json"), JSON.stringify(config));
  await writeFile(path.join(tmpDir, "ledger.json"), JSON.stringify({ overallVerdict: "findings_present", findings }));
  await writeFile(path.join(tmpDir, "judge-verdict.json"), JSON.stringify(verdict({ dispositions })));
  const payload = await judgePassCli(
    { repo: "mfittko/dev-loops", pr, gate, headSha: HEAD, findingsFile: "./ledger.json", judgeVerdict: "./judge-verdict.json", ...(gate === "review" ? {} : { out: "./act.json" }), ledgerOut: "./enriched.json", ...(durable ? { tmpRoot: "./tmp" } : {}) },
    { repoRoot: tmpDir, ...(focus ? { pinned: { operatorFocusFile: await writeFocusFile(tmpDir, focus) } } : {}), ...deps },
  );
  const enriched = JSON.parse(await readFile(path.join(tmpDir, "enriched.json"), "utf8"));
  return { payload, enriched, tmpDir, durableLog: Array.isArray(durable) ? JSON.parse(await readFile(durablePath, "utf8")) : undefined };
}

test("judgePassCli: a round-2 pass at the same head leaves the round-1 live durable log byte-identical", async () => {
  const { deps } = stubDeferralDeps({ closing: [2425] });
  const durable = [finding({ summary: "defer this", severity: "medium", judgeDisposition: "defer" })];
  const { durableLog, enriched } = await runDeferRound({
    findings: [finding({ summary: "defer this", severity: "medium" })],
    dispositions: [{ index: 0, ...DEFER }],
    deps, durable,
  });
  assert.equal(enriched.findings[0].followUpIssueNumber, 2425, "the enriched ledger carries the target for the writer's --ledger-out merge");
  assert.deepEqual(durableLog.findings, durable, "judge-pass never writes the durable log");
});

const DEFER = { disposition: "defer", title: "t", detail: "d", fix: "f", reason: "r", rationale: "follow-up", followUpDraft: { title: "t", body: "b" } };

function assertNoIssueCreate(runCalls) {
  assert.equal(runCalls.some((args) => args.includes("create")), false, "no gh issue-create call");
}

test("judgePassCli: GitHub tracker + one closing reference — one batched comment on that issue, followUpIssueNumber is the issue", async () => {
  const { deps, runCalls, commentCalls } = stubDeferralDeps({ closing: [2425] });
  const { payload, enriched } = await runDeferRound({
    findings: [finding({ summary: "fix this" }), finding({ summary: "defer this", severity: "medium" }), finding({ summary: "defer that too", severity: "low" })],
    dispositions: [{ index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "in scope" }, { index: 1, ...DEFER }, { index: 2, ...DEFER }],
    deps,
  });
  assert.equal(payload.ok, true);
  assert.equal(payload.actCount, 1);
  assert.deepEqual(payload.scopeDrift, { verdict: "within_scope", rationale: "within AC", driftedAreas: [] });
  assert.equal(enriched.scopeDrift.verdict, "within_scope");
  assert.equal(commentCalls.length, 1, "ONE batched comment for the round's defers");
  assert.equal(commentCalls[0].issue, 2425);
  assert.match(commentCalls[0].body, /defer this/);
  assert.match(commentCalls[0].body, /defer that too/);
  assert.equal(enriched.findings[0].judgeDisposition, "act");
  assert.strictEqual(typeof enriched.findings[0].fingerprint, "string");
  assert.equal(enriched.findings[1].followUpIssueNumber, 2425);
  assert.equal(enriched.findings[2].followUpIssueNumber, 2425);
  assertNoIssueCreate(runCalls);
});

const prEdits = (runCalls) => runCalls.filter((args) => args[0] === "pr" && args[1] === "edit");

test("judgePassCli: a deferral to a closing issue releases it, prints closingRelationship, and a rerun records the issue through the slice line (ADR 3892)", async () => {
  // The Non-goals reopen line marks a non-last slice, the only kind the release applies to (ADR 4122).
  const stub = stubDeferralDeps({ closing: [2425], body: "## Non-goals\n\n- Reopens #2425 for the next slice.\n\nCloses #2425" });
  const round = () => runDeferRound({
    findings: [finding({ summary: "defer this", severity: "medium" }), finding({ summary: "defer that too", severity: "low" })],
    dispositions: [{ index: 0, ...DEFER }, { index: 1, ...DEFER }],
    deps: stub.deps,
  });
  const first = await round();
  assert.deepEqual(first.payload.closingRelationship, { issue: 2425, released: true, reason: null, recovery: null });
  assert.equal(prEdits(stub.runCalls).length, 1);
  const rerun = await round();
  assert.equal(rerun.payload.closingRelationship, undefined, "a Refs slice target holds no closing reference to release");
  assert.deepEqual(rerun.enriched.findings.map((f) => f.followUpIssueNumber), [2425, 2425]);
  assert.equal(stub.commentCalls.length, 1, "the rerun posts no new comment");
  assert.equal(prEdits(stub.runCalls).length, 1, "the rerun writes no body");
});

test("judgePassCli: the review gate posts no deferral comment and makes no PR body edit", async () => {
  const stub = stubDeferralDeps({ closing: [2425], body: "Closes #2425" });
  const { payload } = await runDeferRound({ findings: [finding({ summary: "defer this", severity: "medium" })], dispositions: [{ index: 0, ...DEFER }], deps: stub.deps, gate: "review" });
  assert.equal(stub.commentCalls.length, 0);
  assert.equal(prEdits(stub.runCalls).length, 0);
  assert.equal(payload.closingRelationship, undefined);
});

test("judgePassCli: the merged PR 3888 shape (a lone Refs slice line for issue 3884) keeps a pre_approval_gate low defer as defer, with no body write", async () => {
  const stub = stubDeferralDeps({ closing: [], body: "## Summary\n\nRefs #3884 [slice: s1]\n" });
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-3888-"));
  await writeFile(path.join(tmpDir, "ledger.json"), JSON.stringify({ overallVerdict: "clean", findings: [finding({ severity: "low", summary: "low one" })] }));
  await writeFile(path.join(tmpDir, "judge-verdict.json"), JSON.stringify(verdict({ dispositions: [{ index: 0, disposition: "defer", title: "t", detail: "d", fix: "f", reason: "r", rationale: "out of scope", followUpDraft: { title: "t", body: "b" } }] })));
  await judgePassCli(
    { repo: "mfittko/dev-loops", pr: "3888", gate: "pre_approval_gate", headSha: HEAD, findingsFile: "./ledger.json", judgeVerdict: "./judge-verdict.json", out: "./act.json", ledgerOut: "./enriched.json" },
    { repoRoot: tmpDir, ...stub.deps },
  );
  const enriched = JSON.parse(await readFile(path.join(tmpDir, "enriched.json"), "utf8")).findings[0];
  assert.equal(enriched.judgeDisposition, "defer");
  assert.equal(enriched.followUpIssueNumber, 3884);
  assert.equal(prEdits(stub.runCalls).length, 0);
});

for (const [label, closing] of [["no closing reference", []], ["more than one closing reference", [2425, 2426]]]) {
  test(`judgePassCli: ${label} — no deferral comment is posted, followUpIssueNumber is the PR number`, async () => {
    const { deps, runCalls, commentCalls } = stubDeferralDeps({ closing });
    const { enriched } = await runDeferRound({ findings: [finding({ summary: "defer this", severity: "low" })], dispositions: [{ index: 0, ...DEFER }], deps });
    assert.equal(commentCalls.length, 0);
    assert.equal(enriched.findings[0].followUpIssueNumber, 1658);
    assertNoIssueCreate(runCalls);
  });
}

test("runJudgePass fails closed when projecting a defer onto an unstamped cluster that holds a high (GATE-EXEC-THREAD-DISPOSITION)", () => {
  const findings = ledger(
    locatedFinding({ severity: "low", angle: "correctness", summary: "null deref (low report)" }),
    locatedFinding({ severity: "high", angle: "security", summary: "null deref (high report)" }),
  );
  const act = { disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "in scope" };
  for (const dispositions of [[{ index: 0, ...DEFER }, { index: 1, ...act }], [{ index: 0, ...act }, { index: 1, ...DEFER }]]) {
    assert.throws(() => runJudgePass(findings, verdict({ dispositions }), HEAD), /never deferred/);
  }
});

test("judgePassCli: the deferral comment omits the nit member of a deferred medium plus nit cluster", async () => {
  const { deps, commentCalls } = stubDeferralDeps({ closing: [2425] });
  await runDeferRound({
    findings: [finding({ severity: "medium", summary: "medium member", clusterId: 0 }), finding({ severity: "nit", summary: "nit member", clusterId: 0 })],
    dispositions: [{ index: 0, ...DEFER }],
    deps,
  });
  assert.equal(commentCalls.length, 1);
  assert.match(commentCalls[0].body, /medium member/);
  assert.doesNotMatch(commentCalls[0].body, /nit member/);
});

test("judgePassCli: tracker.provider other than github — no deferral comment, with no closing-reference lookup", async () => {
  const { deps, runCalls, commentCalls } = stubDeferralDeps({ closing: [2425] });
  const { enriched } = await runDeferRound({
    findings: [finding({ summary: "defer this", severity: "low" })],
    dispositions: [{ index: 0, ...DEFER }],
    deps,
    config: { version: 1, tracker: { provider: "jira" } },
  });
  assert.equal(runCalls.some((args) => args[0] === "pr"), false, "no closing-reference lookup for a non-GitHub tracker");
  assert.equal(commentCalls.length, 0);
  assert.equal(enriched.findings[0].followUpIssueNumber, 1658);
  assertNoIssueCreate(runCalls);
});

const writeFocusFile = async (dir, items) => {
  const file = path.join(dir, "operator-focus.json");
  await writeFile(file, JSON.stringify({ items }));
  return file;
};
const RESURFACE = (fingerprint, disposition = "act") => ({ index: 0, disposition, title: "t", detail: "d", fix: "f", reason: "r", rationale: "the same defect in other words", resurfaces: fingerprint, ...(disposition === "defer" ? { followUpDraft: { title: "t", body: "b" } } : {}) });

// GATE-EXEC-OPERATOR-FOCUS, PR 3693: the operator rejected the body-only pr-description finding in round 1; reviewers reworded it in round 2.
test("judgePassCli: a reworded finding that the operator rejected stays reject, leaves no act item and is written reject (PR 3693)", async () => {
  // The PR 3693 pr-description finding as the gate ledgers recorded it: round 1 (draft_gate at 902a2bde) and round 2 (draft_gate at 7fa02a32).
  const round1 = finding({ severity: "medium", angle: "pr-description", summary: "The Linked issue section says `Closes 2937`, but this PR is slice D3 of five. The body's own AC8 table assigns the remaining hits to D4 and D5, and issue 2937 lists AC9 to AC12 for those slices. A merge would close the umbrella issue while two slices remain open." });
  const round2 = finding({ severity: "medium", angle: "pr-description", summary: "The Linked issue section says \"Closes 2937\", but this PR is slice D3 of five. Slices D4 and D5 (AC9 to AC12) are still open, so merging this PR would close the umbrella issue before its remaining slices ship." });
  const fp = "a10708f3bf334100";
  assert.equal(fingerprintFinding(round1), fp);
  assert.equal(fingerprintFinding(round2), "6bd6b89fc0048af4");
  const first = await runDeferRound({ findings: [round1], dispositions: [{ index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "x" }], deps: stubDeferralDeps().deps });
  assert.equal(first.payload.actCount, 1);
  assert.equal(first.enriched.findings[0].fingerprint, fp);
  const { payload, enriched, tmpDir } = await runDeferRound({
    findings: [round2], dispositions: [RESURFACE(fp)], deps: stubDeferralDeps().deps,
    focus: [{ fingerprint: fp, decision: "reject: keep Closes" }],
  });
  assert.equal(payload.actCount, 0);
  assert.deepEqual([enriched.findings[0].judgeDisposition, enriched.findings[0].judgeReason], ["reject", `operator_reject (the operator rejected this finding in an earlier round): ${fp}`]);
  // The durable ledger: write-gate-findings-log reads the same emitted plan and the same verdict.
  const tmpRoot = path.join(tmpDir, "tmp");
  const judgeDir = buildGateArtifactPath({ repo: "mfittko/dev-loops", pr: 1658, gate: "draft_gate", headSha: HEAD, tmpRoot, dir: "gate-judge" });
  const [execution] = (await readdir(judgeDir)).filter((name) => /^j\d+-[0-9a-f]+$/.test(name));
  const written = await writeGateFindingsLog({
    repo: "mfittko/dev-loops", pr: 1658, gate: "draft_gate", headSha: HEAD, verdict: "findings_present",
    findings: JSON.stringify([round2]), judgeVerdict: path.join(judgeDir, execution, "judge-verdict.json"), tmpRoot,
  }, { repoRoot: tmpDir });
  const [logged] = JSON.parse(await readFile(written.path, "utf8")).findings;
  assert.deepEqual([logged.judgeDisposition, logged.judgeReason, logged.resurfaces], ["reject", `operator_reject (the operator rejected this finding in an earlier round): ${fp}`, fp]);
  assert.equal(fingerprintFinding(logged), "6bd6b89fc0048af4", "the written round 2 entry is the reworded finding");
});

test("judgePassCli: a reworded operator defer stays defer in rounds 2 and 3 and lists the round 1 fingerprint once", async () => {
  const round1 = finding({ severity: "medium", summary: "guard holder pid is never recorded" });
  const fp = fingerprintFinding(round1);
  const focus = [{ fingerprint: fp, decision: "defer" }];
  const roundTwo = stubDeferralDeps({ closing: [2425] });
  const second = await runDeferRound({ findings: [finding({ severity: "medium", summary: "the pid of the guard holder is missing" })], dispositions: [RESURFACE(fp)], deps: roundTwo.deps, focus });
  assert.equal(second.payload.actCount, 0);
  assert.deepEqual([second.enriched.findings[0].judgeDisposition, second.enriched.findings[0].judgeReason], ["defer", `operator_defer (the operator deferred this finding in an earlier round): ${fp}`]);
  assert.equal(roundTwo.commentCalls.length, 1);
  assert.match(roundTwo.commentCalls[0].body, new RegExp(fp), "the deferral entry carries the round 1 fingerprint");
  // Round 3: the target already lists the round 1 fingerprint, so a further rewording adds no comment.
  const listed = [`${buildDeferredFindingsComment({ repo: "mfittko/dev-loops", pr: 1658, entries: [] })}\n- \`${fp}\` **medium** (\`correctness\`): guard holder pid is never recorded`];
  const roundThree = stubDeferralDeps({ closing: [2425], listed });
  const third = await runDeferRound({ findings: [finding({ severity: "medium", summary: "no pid is stored for whoever holds the guard" })], dispositions: [RESURFACE(fp)], deps: roundThree.deps, focus });
  assert.equal(third.payload.actCount, 0);
  assert.equal(roundThree.commentCalls.length, 0);
});

test("judgePassCli: three rewordings of one operator defer list the decided fingerprint once", async () => {
  const round1 = finding({ severity: "medium", summary: "guard holder pid is never recorded" });
  const fp = fingerprintFinding(round1);
  const { deps, commentCalls } = stubDeferralDeps({ closing: [2425] });
  const summaries = ["the pid of the guard holder is missing", "no pid is stored for the guard holder", "guard holder identity is not persisted"];
  // Round 1: the judge keeps the original finding act; the operator then defers its fingerprint.
  const first = await runDeferRound({ findings: [round1], dispositions: [{ index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "x" }], deps: stubDeferralDeps().deps });
  assert.equal(first.payload.actCount, 1);
  assert.equal(first.enriched.findings[0].fingerprint, fp, "the decided fingerprint is the round 1 finding's own");
  const { payload } = await runDeferRound({ findings: summaries.map((summary) => finding({ severity: "medium", summary })), dispositions: summaries.map((_, index) => ({ ...RESURFACE(fp), index })), deps, focus: [{ fingerprint: fp, decision: "defer" }] });
  assert.equal(payload.actCount, 0);
  assert.equal(commentCalls.length, 1);
  assert.equal(commentCalls[0].body.split(fp).length - 1, 1, "one entry for the decided fingerprint");
});

test("judgePassCli: a judge defer with an operator_defer reason and no resurfaces lists the finding's own fingerprint", async () => {
  const f = finding({ severity: "medium", summary: "forged reason prefix" });
  const { deps, commentCalls } = stubDeferralDeps({ closing: [2425] });
  await runDeferRound({ findings: [f], dispositions: [{ index: 0, ...DEFER, reason: "operator_defer x" }], deps });
  assert.equal(commentCalls.length, 1);
  assert.match(commentCalls[0].body, new RegExp(fingerprintFinding(f)));
});

test("judgePassCli: a work order without operator lists coerces nothing", async () => {
  const { payload } = await runDeferRound({ findings: [finding({ severity: "medium", summary: "x" })], dispositions: [RESURFACE("0123456789abcdef")], deps: stubDeferralDeps().deps });
  assert.equal(payload.actCount, 1);
});

test("judgePassCli: a re-run does not re-append a fingerprint the target already lists", async () => {
  const deferred = finding({ summary: "defer this", severity: "medium" });
  const fp = fingerprintFinding(deferred);
  const { deps, runCalls, commentCalls } = stubDeferralDeps({ closing: [2425], listed: [`${buildDeferredFindingsComment({ repo: "mfittko/dev-loops", pr: 1658, entries: [] })}\n- \`${fp}\` **medium** (\`correctness\`): defer this`] });
  const { enriched } = await runDeferRound({ findings: [deferred], dispositions: [{ index: 0, ...DEFER }], deps });
  assert.equal(commentCalls.length, 0, "nothing new to append on a pure retry");
  assert.equal(enriched.findings[0].followUpIssueNumber, 2425, "still records the target");
  assertNoIssueCreate(runCalls);
});

// #1807 AC3: a `reject` disposition records fingerprint/severity/angle in the
// ledger and makes no gh call at all.
test("judgePassCli reject records a fingerprint audit entry and posts no comment", async () => {
  const { deps, runCalls, commentCalls } = stubDeferralDeps();
  const { enriched } = await runDeferRound({
    findings: [finding({ summary: "out of scope" })],
    dispositions: [{ index: 0, disposition: "reject", title: "t", detail: "d", fix: "f", reason: "r", rationale: "below the defer bar", criterion: "NG-1" }],
    deps,
  });
  assert.equal(runCalls.length, 0);
  assert.equal(commentCalls.length, 0);
  const [entry] = enriched.findings;
  assert.equal(entry.judgeDisposition, "reject");
  assert.equal(typeof entry.fingerprint, "string");
  assert.equal(entry.severity, "high");
  assert.equal(entry.angle, "correctness");
  assert.equal(entry.followUpIssueNumber, undefined);
});

// VALIDATE-COVERAGE-ADMISSION rehearsal: when the judge applies the
// coverage-admission rule, an already-covered coverage permutation is `reject`
// (dropped from the act list before fixer dispatch), a missing public-boundary
// behavior is `act`, and a demonstrated fail-open uncertainty defect is retained
// as `act`. This exercises the existing disposition pipeline — no new dispatch
// code — and mirrors the review-side accept/reject/retain outcome for the same
// three coverage findings.
test("runJudgePass coverage-admission rehearsal: reject an already-covered permutation, accept a missing public-boundary behavior, retain a fail-open defect", () => {
  const findings = ledger(
    finding({ angle: "coverage", summary: "add a permutation of an already-covered helper path" }),
    finding({ angle: "coverage", summary: "no test for the CLI argument-parsing boundary (public seam)" }),
    finding({ severity: "high", angle: "correctness", summary: "resolver accepts unverifiable input (fail-open)" }),
  );
  const v = verdict({
    dispositions: [
      { index: 0, disposition: "reject", title: "t", detail: "d", fix: "f", reason: "r", rationale: "equivalent permutation of covered behavior; fails VALIDATE-COVERAGE-ADMISSION", criterion: "VALIDATE-COVERAGE-ADMISSION" },
      { index: 1, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "distinct argument-parsing boundary, cheapest authoritative seam", criterion: "VALIDATE-COVERAGE-ADMISSION" },
      { index: 2, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "demonstrated fail-open uncertainty defect remains actionable" },
    ],
  });
  const result = runJudgePass(findings, v, HEAD);
  // The rejected already-covered permutation is absent from the act list; the
  // missing-public-boundary behavior and the fail-open defect are retained.
  assert.deepEqual(result.act.map((f) => f.summary), [
    "no test for the CLI argument-parsing boundary (public seam)",
    "resolver accepts unverifiable input (fail-open)",
  ]);
  assert.equal(result.enriched[0].judgeDisposition, "reject");
  assert.deepEqual(result.counts, { act: 2, defer: 0, reject: 1 });
});

// A repeated coverage demand stays `reject` across rounds absent new evidence,
// and the comparison rides the EXISTING finding fingerprint (the prior-round
// ledger), not a new durable rejection registry. Genuinely new evidence naming
// a distinct boundary is reconsidered and acted on.
test("runJudgePass two-round rehearsal: an unchanged coverage demand stays reject while new distinct-boundary evidence is acted on", () => {
  const coverageDemand = finding({ angle: "coverage", summary: "coverage is only 88%, add more tests" });

  // Round 1: the demand is rejected (percentage-only, non-actionable).
  const round1 = runJudgePass(
    ledger(coverageDemand),
    verdict({ dispositions: [{ index: 0, disposition: "reject", title: "t", detail: "d", fix: "f", reason: "r", rationale: "percentage-only demand; fails VALIDATE-COVERAGE-ADMISSION", criterion: "VALIDATE-COVERAGE-ADMISSION" }] }),
    HEAD,
  );
  assert.equal(round1.act.length, 0);

  // Round 2: the SAME demand recurs alongside a genuinely new boundary finding.
  const newBoundaryFinding = finding({ angle: "coverage", summary: "serialization boundary emits malformed JSON on NaN — uncovered" });
  const round2 = runJudgePass(
    ledger(coverageDemand, newBoundaryFinding),
    verdict({
      dispositions: [
        { index: 0, disposition: "reject", title: "t", detail: "d", fix: "f", reason: "r", rationale: "no new evidence since the prior-round rejection; still percentage-only", criterion: "VALIDATE-COVERAGE-ADMISSION" },
        { index: 1, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "distinct serialization boundary, names the protected behavior", criterion: "VALIDATE-COVERAGE-ADMISSION" },
      ],
    }),
    HEAD,
  );
  // Round 2 re-rejects the unchanged demand (no new evidence) and acts only on
  // the genuinely new distinct-boundary finding.
  assert.equal(round2.enriched[0].judgeDisposition, "reject");
  assert.deepEqual(round2.act.map((f) => f.summary), ["serialization boundary emits malformed JSON on NaN — uncovered"]);
  // The recurring demand is matched across rounds by its EXISTING finding
  // fingerprint (files[0] + normalized summary), not a new rejection registry:
  // the round-1 rejected entry and the round-2 recurrence share one fingerprint,
  // and judge enrichment (adding judgeDisposition) does not perturb it — so the
  // prior-round ledger alone lets the judge recognize the repeat.
  assert.equal(fingerprintFinding(round1.enriched[0]), fingerprintFinding(round2.enriched[0]));
});

// --- Immutable spec-authority enforcement (opt-in via --spec-file) ---

const SPEC_FIXTURE = {
  acceptanceCriteria: ["Remove repetitive A/B contrast scaffolding", "Ship a demo"],
  definitionOfDone: ["npm run verify passes"],
  nonGoals: ["Do not flatten the decks' voice"],
};

async function specDigests(content = "reviewed-impl") {
  const { computeSpecDigest, computeContentDigest, specCriterionIds } = await import(
    "@dev-loops/core/loop/spec-authority"
  );
  return {
    specDigest: computeSpecDigest(SPEC_FIXTURE),
    contentDigest: computeContentDigest(content),
    criterionIds: specCriterionIds(SPEC_FIXTURE),
  };
}

async function writeSpecAuthorityCase(tmpDir, { decisions, findings }) {
  await writeFile(path.join(tmpDir, "ledger.json"), JSON.stringify({ overallVerdict: "findings_present", findings }));
  await writeFile(
    path.join(tmpDir, "judge-verdict.json"),
    JSON.stringify(verdict({ dispositions: [...new Set(findings.map((f, i) => f.clusterId ?? i))].map((index) => ({ index, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "in scope" })) })),
  );
  await writeFile(path.join(tmpDir, "spec.json"), JSON.stringify(SPEC_FIXTURE));
  await writeFile(path.join(tmpDir, "spec-authority.json"), JSON.stringify({ ...decisions.identity, decisions: decisions.list }));
}

function specAuthorityArgs(tmpDir, contentDigest) {
  return [
    {
      repo: "mfittko/dev-loops",
      pr: "2000",
      gate: "pre_approval_gate",
      headSha: HEAD,
      findingsFile: "./ledger.json",
      judgeVerdict: "./judge-verdict.json",
      specFile: "./spec.json",
      contentDigest,
      specAuthorityVerdict: "./spec-authority.json",
    },
    { repoRoot: tmpDir },
  ];
}

test("judgePassCli passes when the whole-spec authority verdict is valid", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-spec-ok-"));
  const { specDigest, contentDigest, criterionIds } = await specDigests();
  await writeSpecAuthorityCase(tmpDir, {
    findings: [finding()],
    decisions: {
      identity: { specDigest, headSha: HEAD, contentDigest },
      list: [
        {
          index: 0,
          outcome: "valid_compliant",
          specDigest,
          headSha: HEAD,
          contentDigest,
          checkedCriteria: criterionIds,
          rationale: "finding valid and remedy compliant with the whole spec",
          authorizedRemediation: "apply voice-preserving dedup",
          defectClass: "c",
          siteQuery: "q",
        },
      ],
    },
  });
  const payload = await judgePassCli(...specAuthorityArgs(tmpDir, contentDigest));
  assert.equal(payload.ok, true);
  assert.equal(payload.specAuthority.specDigest, specDigest);
  assert.equal(payload.specAuthority.outcomeCounts.valid_compliant, 1);
  assert.equal(payload.specAuthority.humanDecisionRequired, false);
});

test("judge-pass J5: a --spec-file or --content-digest other than the work order's pin refuses", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-spec-pin-"));
  const { specDigest, contentDigest, criterionIds } = await specDigests();
  await writeSpecAuthorityCase(tmpDir, {
    findings: [finding()],
    decisions: {
      identity: { specDigest, headSha: HEAD, contentDigest },
      list: [{ index: 0, outcome: "valid_compliant", specDigest, headSha: HEAD, contentDigest, checkedCriteria: criterionIds, rationale: "ok", authorizedRemediation: "x", defectClass: "c", siteQuery: "q" }],
    },
  });
  await writeFile(path.join(tmpDir, "spec-b.json"), JSON.stringify({ ...SPEC_FIXTURE, acceptanceCriteria: [...SPEC_FIXTURE.acceptanceCriteria, "Other"] }));
  const [options, deps] = specAuthorityArgs(tmpDir, contentDigest);
  const withOut = { ...options, out: "./act.json" };
  await assert.rejects(judgePassCli(withOut, { ...deps, pinned: { specFile: "./spec-b.json" } }), /pinned authority/);
  const { computeContentDigest } = await import("@dev-loops/core/loop/spec-authority");
  await assert.rejects(judgePassCli(withOut, { ...deps, pinned: { contentDigest: computeContentDigest("other-impl") } }), /pinned authority/);
  assert.equal(existsSync(path.join(tmpDir, "act.json")), false);
});

test("judgePassCli fails closed when a finding needs a human spec decision", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-spec-human-"));
  const { computeSpecDigest, computeContentDigest, specCriterionIds } = await import(
    "@dev-loops/core/loop/spec-authority"
  );
  const specDigest = computeSpecDigest(SPEC_FIXTURE);
  const contentDigest = computeContentDigest("reviewed-impl");
  const criterionIds = specCriterionIds(SPEC_FIXTURE);
  await writeFile(path.join(tmpDir, "ledger.json"), JSON.stringify({ overallVerdict: "findings_present", findings: [finding()] }));
  await writeFile(path.join(tmpDir, "judge-verdict.json"), JSON.stringify(verdict()));
  await writeFile(path.join(tmpDir, "spec.json"), JSON.stringify(SPEC_FIXTURE));
  await writeFile(
    path.join(tmpDir, "spec-authority.json"),
    JSON.stringify({
      specDigest,
      headSha: HEAD,
      contentDigest,
      decisions: [
        {
          index: 0,
          outcome: "spec_cannot_decide",
          specDigest,
          headSha: HEAD,
          contentDigest,
          checkedCriteria: criterionIds,
          rationale: "spec is internally contradictory on voice vs dedup",
        },
      ],
    }),
  );
  const payload = await judgePassCli(
    {
      repo: "mfittko/dev-loops",
      pr: "2000",
      gate: "pre_approval_gate",
      headSha: HEAD,
      findingsFile: "./ledger.json",
      judgeVerdict: "./judge-verdict.json",
      specFile: "./spec.json",
      contentDigest,
      specAuthorityVerdict: "./spec-authority.json",
    },
    { repoRoot: tmpDir },
  );
  assert.equal(payload.ok, false);
  assert.equal(payload.humanDecisionRequired, true);
  assert.deepEqual(payload.specAuthority.humanDecisionIndices, [0]);
});

test("judgePassCli writes the open human-decision record at the stop and replaces it at the same gate and head (issue 4171)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-human-record-"));
  await writeFile(path.join(tmpDir, "ledger.json"), JSON.stringify({ overallVerdict: "findings_present", findings: [finding()] }));
  await writeFile(path.join(tmpDir, "judge-verdict.json"), JSON.stringify(verdict()));
  const stop = async (spec) => {
    const { contentDigest, specDigest, body } = await specVerdictFor(spec, "spec_cannot_decide");
    await writeFile(path.join(tmpDir, "spec.json"), JSON.stringify(spec));
    await writeFile(path.join(tmpDir, "spec-authority.json"), body);
    const payload = await judgePassCli({ repo: "mfittko/dev-loops", pr: "2000", gate: "pre_approval_gate", headSha: HEAD, findingsFile: "./ledger.json", judgeVerdict: "./judge-verdict.json", specFile: "./spec.json", contentDigest, specAuthorityVerdict: "./spec-authority.json", tmpRoot: "./ledger-root" }, { repoRoot: tmpDir });
    assert.equal(payload.humanDecisionRequired, true);
    return specDigest;
  };
  const dir = path.join(tmpDir, "ledger-root", "gate-human-decisions", "mfittko-dev-loops", "pr-2000");
  const first = await stop(SPEC_FIXTURE);
  const record = JSON.parse(await readFile(path.join(dir, `pre_approval_gate-${HEAD}.json`), "utf8"));
  assert.deepEqual({ ...record, findings: undefined }, { repo: "mfittko/dev-loops", pr: 2000, gate: "pre_approval_gate", headSha: HEAD, specDigest: first, findings: undefined });
  assert.equal(record.findings.length, 1);
  assert.match(record.findings[0].fingerprint, /^[0-9a-f]{16}$/);
  assert.equal(record.findings[0].rationale, "spec is internally contradictory on voice vs dedup");
  const second = await stop({ ...SPEC_FIXTURE, nonGoals: ["Do not flatten the decks' voice, amended"] });
  assert.notEqual(second, first);
  assert.equal(JSON.parse(await readFile(path.join(dir, `pre_approval_gate-${HEAD}.json`), "utf8")).specDigest, second);
  assert.deepEqual(await readdir(dir), [`pre_approval_gate-${HEAD}.json`]);
});

test("a broken settings file refuses a spec_cannot_decide pre_approval pass before the human-decision record", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "judge-pass-broken-settings-"));
  const { contentDigest, body } = await specVerdictFor(SPEC_FIXTURE, "spec_cannot_decide");
  await writeFile(path.join(root, "ledger.json"), JSON.stringify({ overallVerdict: "findings_present", findings: [finding()] }));
  await writeFile(path.join(root, "spec.json"), JSON.stringify(SPEC_FIXTURE));
  const sources = await seedJudgeSources(root, { repo: "mfittko/dev-loops", pr: 2000, gate: "pre_approval_gate", headSha: HEAD, findingsFile: "ledger.json", specFile: "spec.json", contentDigest });
  const { plan, receiptTmpRoot } = await deliverJudge(root, sources);
  const [judgeVerdict, specAuthorityVerdict] = plan.workOrder.outputRefs;
  await writeVerdictAfterPull(judgeVerdict, JSON.stringify(verdict()));
  await writeVerdictAfterPull(specAuthorityVerdict, body);
  await writeFile(path.join(root, ".devloops"), "gates: [\n");
  await assert.rejects(
    judgePassCliRaw({ repo: "mfittko/dev-loops", pr: "2000", gate: "pre_approval_gate", headSha: HEAD, findingsFile: "./ledger.json", judgeVerdict, judgePlan: plan.planPath, specFile: "./spec.json", contentDigest, specAuthorityVerdict, tmpRoot: "./ledger-root" }, { repoRoot: root, receiptTmpRoot }),
    /\.devloops/,
  );
  assert.equal(existsSync(path.join(root, "ledger-root", "gate-human-decisions")), false);
});

// One spec-authority decision per outcome, over distinct findings judged `act`; the CLI writes --out and --ledger-out.
async function runMixedOutcomes(outcomes) {
  const { computeSpecDigest, computeContentDigest, specCriterionIds } = await import("@dev-loops/core/loop/spec-authority");
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-partial-"));
  const specDigest = computeSpecDigest(SPEC_FIXTURE);
  const contentDigest = computeContentDigest("reviewed-impl");
  const pinned = { specDigest, headSha: HEAD, contentDigest };
  const extra = {
    spec_cannot_decide: {},
    valid_compliant: { authorizedRemediation: "x", defectClass: "c", siteQuery: "q" },
    finding_conflicts: { conflictingCriteria: [specCriterionIds(SPEC_FIXTURE)[0]] },
  };
  const findings = outcomes.map((_, i) => finding({ severity: "medium", summary: `defect ${i}`, files: [`src/${i}.mjs`] }));
  await writeFile(path.join(tmpDir, "ledger.json"), JSON.stringify({ overallVerdict: "findings_present", findings }));
  await writeFile(path.join(tmpDir, "judge-verdict.json"), JSON.stringify(verdict({ dispositions: outcomes.map((_, index) => ({ index, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "in scope" })) })));
  await writeFile(path.join(tmpDir, "spec.json"), JSON.stringify(SPEC_FIXTURE));
  await writeFile(path.join(tmpDir, "spec-authority.json"), JSON.stringify({ ...pinned, decisions: outcomes.map((outcome, index) => ({ index, outcome, ...pinned, checkedCriteria: specCriterionIds(SPEC_FIXTURE), rationale: `why ${index}`, ...extra[outcome] })) }));
  const payload = await judgePassCli({ repo: "mfittko/dev-loops", pr: "2000", gate: "pre_approval_gate", headSha: HEAD, findingsFile: "./ledger.json", judgeVerdict: "./judge-verdict.json", specFile: "./spec.json", contentDigest, specAuthorityVerdict: "./spec-authority.json", tmpRoot: "./ledger-root", out: "./act.json", ledgerOut: "./enriched.json" }, { repoRoot: tmpDir });
  const record = () => readFile(path.join(tmpDir, "ledger-root", "gate-human-decisions", "mfittko-dev-loops", "pr-2000", `pre_approval_gate-${HEAD}.json`), "utf8").then(JSON.parse);
  return { tmpDir, payload, record };
}

test("judgePassCli keeps the decidable act clusters moving beside a spec_cannot_decide cluster and records the decision (issue 3056)", async () => {
  const { tmpDir, payload, record } = await runMixedOutcomes(["valid_compliant", "spec_cannot_decide", "valid_compliant", "valid_compliant"]);
  assert.equal(payload.ok, true);
  assert.equal(payload.specAuthority.humanDecisionRequired, true);
  assert.deepEqual(payload.specAuthority.humanDecisionIndices, [1]);
  assert.equal(payload.counts.act, 3);
  assert.equal(payload.actCount, 3);
  const act = JSON.parse(await readFile(path.join(tmpDir, "act.json"), "utf8"));
  assert.deepEqual(act.map((f) => f.summary), ["defect 0", "defect 2", "defect 3"]);
  const { findings } = JSON.parse(await readSealed(path.join(tmpDir, "enriched.json")));
  assert.equal(findings[1].pendingHumanDecision, true);
  assert.equal(findings[1].judgeDisposition, "act");
  assert.match(findings[1].judgeRationale, /^spec-authority spec_cannot_decide: pending human spec decision/);
  assert.deepEqual((await record()).findings, payload.specAuthority.humanDecisionFindings);
  assert.equal((await record()).findings[0].rationale, "why 1");
  assert.match((await record()).findings[0].fingerprint, /^[0-9a-f]{16}$/);
});

for (const [label, outcomes] of [["alone", ["spec_cannot_decide"]], ["beside only a finding_conflicts cluster", ["spec_cannot_decide", "finding_conflicts"]]]) {
  test(`judgePassCli stops with an operator recovery when a spec_cannot_decide cluster is ${label} (issue 3056)`, async () => {
    const { tmpDir, payload, record } = await runMixedOutcomes(outcomes);
    assert.equal(payload.ok, false);
    assert.equal(payload.humanDecisionRequired, true);
    assert.equal(payload.recovery, "operator: answer the decision in an Acceptance criteria, Definition of done, Non-goals or scope row of the spec, then rerun the round");
    assert.equal(existsSync(path.join(tmpDir, "act.json")), false);
    assert.equal(existsSync(path.join(tmpDir, "enriched.json")), false);
    assert.equal((await record()).findings.length, 1);
  });
}

// A spec-authority verdict for one finding, pinned to `spec`.
async function specVerdictFor(spec, outcome) {
  const { computeSpecDigest, computeContentDigest, specCriterionIds } = await import("@dev-loops/core/loop/spec-authority");
  const specDigest = computeSpecDigest(spec);
  const contentDigest = computeContentDigest("reviewed-impl");
  const decision = outcome === "spec_cannot_decide"
    ? { outcome, rationale: "spec is internally contradictory on voice vs dedup" }
    : { outcome, rationale: "ok", authorizedRemediation: "x", defectClass: "c", siteQuery: "q" };
  return { contentDigest, specDigest, body: JSON.stringify({ specDigest, headSha: HEAD, contentDigest, decisions: [{ index: 0, specDigest, headSha: HEAD, contentDigest, checkedCriteria: specCriterionIds(spec), ...decision }] }) };
}

test("judgePassCli re-judges the unchanged fan-in ledger against an amended spec after a spec-decision stop (ADR 3531)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-rejudge-"));
  await writeFile(path.join(tmpDir, "ledger.json"), JSON.stringify({ overallVerdict: "findings_present", findings: [finding()] }));
  await writeFile(path.join(tmpDir, "judge-verdict.json"), JSON.stringify(verdict()));
  const run = async (spec, outcome) => {
    const { contentDigest, specDigest, body } = await specVerdictFor(spec, outcome);
    await writeFile(path.join(tmpDir, "spec.json"), JSON.stringify(spec));
    await writeFile(path.join(tmpDir, "spec-authority.json"), body);
    const payload = await judgePassCli({ repo: "mfittko/dev-loops", pr: "2000", gate: "pre_approval_gate", headSha: HEAD, findingsFile: "./ledger.json", judgeVerdict: "./judge-verdict.json", specFile: "./spec.json", contentDigest, specAuthorityVerdict: "./spec-authority.json" }, { repoRoot: tmpDir });
    return { payload, specDigest };
  };
  const stopped = await run(SPEC_FIXTURE, "spec_cannot_decide");
  assert.equal(stopped.payload.humanDecisionRequired, true);
  // The operator amends the spec; the same ledger file goes to judge-pass with a verdict pinned to the new digest.
  // Each run goes through the judgePassCli helper above: it emits a judge work order on the unchanged ledger, pulls it, writes the verdict to the plan outputRef and passes judgePlan.
  // The findings-log identity binding is covered by write-gate-findings-log.mjs.
  const amended = { ...SPEC_FIXTURE, acceptanceCriteria: [...SPEC_FIXTURE.acceptanceCriteria, "Amended criterion"] };
  const rejudged = await run(amended, "valid_compliant");
  assert.equal(rejudged.payload.ok, true);
  assert.equal(rejudged.payload.specAuthority.specDigest, rejudged.specDigest);
  assert.notEqual(rejudged.specDigest, stopped.specDigest);
});

test("judgePassCli names role template step 3 and rejudge when the verdict pins a stale spec digest", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-stale-spec-"));
  await writeFile(path.join(tmpDir, "ledger.json"), JSON.stringify({ overallVerdict: "findings_present", findings: [finding()] }));
  await writeFile(path.join(tmpDir, "judge-verdict.json"), JSON.stringify(verdict()));
  const amended = { ...SPEC_FIXTURE, nonGoals: ["Do not flatten the decks' voice, amended"] };
  const stale = await specVerdictFor(SPEC_FIXTURE, "valid_compliant");
  await writeFile(path.join(tmpDir, "spec.json"), JSON.stringify(amended));
  await writeFile(path.join(tmpDir, "spec-authority.json"), stale.body);
  await assert.rejects(
    judgePassCli({ repo: "mfittko/dev-loops", pr: "2000", gate: "pre_approval_gate", headSha: HEAD, findingsFile: "./ledger.json", judgeVerdict: "./judge-verdict.json", specFile: "./spec.json", contentDigest: stale.contentDigest, specAuthorityVerdict: "./spec-authority.json" }, { repoRoot: tmpDir }),
    /does not match the current spec digest.*role template step 3.*rejudge/s,
  );
});

test("judgePassCli fails closed on a supportive-only (partial) criterion citation", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-spec-partial-"));
  const { computeSpecDigest, computeContentDigest } = await import("@dev-loops/core/loop/spec-authority");
  const specDigest = computeSpecDigest(SPEC_FIXTURE);
  const contentDigest = computeContentDigest("reviewed-impl");
  await writeFile(path.join(tmpDir, "ledger.json"), JSON.stringify({ overallVerdict: "findings_present", findings: [finding()] }));
  await writeFile(path.join(tmpDir, "judge-verdict.json"), JSON.stringify(verdict()));
  await writeFile(path.join(tmpDir, "spec.json"), JSON.stringify(SPEC_FIXTURE));
  await writeFile(
    path.join(tmpDir, "spec-authority.json"),
    JSON.stringify({
      specDigest,
      headSha: HEAD,
      contentDigest,
      decisions: [
        {
          index: 0,
          outcome: "valid_compliant",
          specDigest,
          headSha: HEAD,
          contentDigest,
          checkedCriteria: ["ac:0"],
          rationale: "cited one supportive criterion only",
          authorizedRemediation: "x",
        },
      ],
    }),
  );
  await assert.rejects(
    judgePassCli(
      {
        repo: "mfittko/dev-loops",
        pr: "2000",
        gate: "pre_approval_gate",
        headSha: HEAD,
        findingsFile: "./ledger.json",
        judgeVerdict: "./judge-verdict.json",
        specFile: "./spec.json",
        contentDigest,
        specAuthorityVerdict: "./spec-authority.json",
      },
      { repoRoot: tmpDir },
    ),
    /spec-authority verdict failed validation.*SPEC-AUTHORITY-WHOLE-SPEC-EVAL: decision did not evaluate the whole spec/,
  );
});

test("validateCliArgs: --spec-file requires --content-digest and --spec-authority-verdict", () => {
  assert.throws(
    () =>
      validateCliArgs({
        repo: "mfittko/dev-loops",
        pr: "2000",
        gate: "pre_approval_gate",
        headSha: HEAD,
        findingsFile: "./ledger.json",
        judgeVerdict: "./judge-verdict.json",
        specFile: "./spec.json",
      }),
    /--content-digest is required/,
  );
});

test("judgePassCli drops a finding_conflicts finding from the act list even if relevance marked it act", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-spec-conflict-"));
  const { specDigest, contentDigest, criterionIds } = await specDigests();
  // Two findings: index 0 relevance-act + spec finding_conflicts (must be dropped);
  // index 1 relevance-act + spec valid_compliant (must stay).
  const findings = [finding({ summary: "conflicts with a non-goal" }), finding({ summary: "legit defect" })];
  await writeFile(path.join(tmpDir, "ledger.json"), JSON.stringify({ overallVerdict: "findings_present", findings }));
  await writeFile(
    path.join(tmpDir, "judge-verdict.json"),
    JSON.stringify(verdict({ dispositions: [
      { index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "relevance act" },
      { index: 1, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "relevance act" },
    ] })),
  );
  await writeFile(path.join(tmpDir, "spec.json"), JSON.stringify(SPEC_FIXTURE));
  await writeFile(
    path.join(tmpDir, "spec-authority.json"),
    JSON.stringify({ specDigest, headSha: HEAD, contentDigest, decisions: [
      { index: 0, outcome: "finding_conflicts", specDigest, headSha: HEAD, contentDigest, checkedCriteria: criterionIds, conflictingCriteria: ["ng:0"], rationale: "conflicts with the preserve-voice non-goal" },
      { index: 1, outcome: "valid_compliant", specDigest, headSha: HEAD, contentDigest, checkedCriteria: criterionIds, rationale: "valid and compliant", authorizedRemediation: "fix it", defectClass: "c", siteQuery: "q" },
    ] }),
  );
  const [args, deps] = specAuthorityArgs(tmpDir, contentDigest);
  const payload = await judgePassCli({ ...args, ledgerOut: "./enriched.json" }, deps);
  assert.equal(payload.ok, true);
  assert.equal(payload.actCount, 1, "the finding_conflicts finding is removed; only the valid_compliant one acts");
  const [override] = payload.overridden;
  assert.equal(payload.overridden.length, 1);
  assert.deepEqual([override.index, override.judged, override.applied], [0, "act", "reject"]);
  assert.match(override.reason, /^finding_conflicts /);
  const [conflicted] = JSON.parse(await readFile(path.join(tmpDir, "enriched.json"), "utf8")).findings;
  assert.equal(conflicted.judgeReason, override.reason);
  assert.notEqual(conflicted.judgeReason, "r");
  assert.match(conflicted.judgeRationale, /relevance act$/);
  assert.equal(payload.act[0].summary, "legit defect");
  assert.deepEqual(payload.specAuthority.findingConflictIndices, [0]);
});

test("judgePassCli keeps an evidence-only valid_compliant finding off the fixer act list", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-evidence-only-"));
  const { specDigest, contentDigest, criterionIds } = await specDigests();
  await writeFile(path.join(tmpDir, "ledger.json"), JSON.stringify({ overallVerdict: "findings_present", findings: [finding({ summary: "confirm CI" }), finding({ summary: "legit defect" })] }));
  await writeFile(path.join(tmpDir, "judge-verdict.json"), JSON.stringify(verdict({ dispositions: [
    { index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "relevance act" },
    { index: 1, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "relevance act" },
  ] })));
  await writeFile(path.join(tmpDir, "spec.json"), JSON.stringify(SPEC_FIXTURE));
  const base = { specDigest, headSha: HEAD, contentDigest, checkedCriteria: criterionIds, rationale: "ok", authorizedRemediation: "x" };
  await writeFile(path.join(tmpDir, "spec-authority.json"), JSON.stringify({ specDigest, headSha: HEAD, contentDigest, decisions: [
    { index: 0, outcome: "valid_compliant", remedyKind: "evidence_only", ...base },
    { index: 1, outcome: "valid_compliant", defectClass: "c", siteQuery: "q", ...base },
  ] }));
  const payload = await judgePassCli(...specAuthorityArgs(tmpDir, contentDigest));
  assert.equal(payload.ok, true);
  assert.deepEqual(payload.act.map((f) => f.summary), ["legit defect"]);
  assert.equal(payload.actCount, 1);
});

test("judgePassCli accepts remedyKind pr_body without defectClass or siteQuery and keeps the finding on the act list", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-spec-pr-body-"));
  const { specDigest, contentDigest, criterionIds } = await specDigests();
  await writeFile(path.join(tmpDir, "ledger.json"), JSON.stringify({ overallVerdict: "findings_present", findings: [finding({ summary: "body drift" })] }));
  await writeFile(path.join(tmpDir, "judge-verdict.json"), JSON.stringify(verdict({ dispositions: [
    { index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "relevance act" },
  ] })));
  await writeFile(path.join(tmpDir, "spec.json"), JSON.stringify(SPEC_FIXTURE));
  const base = { specDigest, headSha: HEAD, contentDigest, checkedCriteria: criterionIds, rationale: "ok", authorizedRemediation: "x" };
  await writeFile(path.join(tmpDir, "spec-authority.json"), JSON.stringify({ specDigest, headSha: HEAD, contentDigest, decisions: [
    { index: 0, outcome: "valid_compliant", remedyKind: "pr_body", ...base },
  ] }));
  const payload = await judgePassCli(...specAuthorityArgs(tmpDir, contentDigest));
  assert.equal(payload.ok, true);
  assert.deepEqual(payload.act.map((f) => f.summary), ["body drift"]);
  assert.equal(payload.act[0].remedyKind, "pr_body");
});

test("judgePassCli wires resolveCriterionInvalidation: a spec change stales all prior approvals and persists a durable record", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-spec-invalidate-"));
  const { computeSpecDigest } = await import("@dev-loops/core/loop/spec-authority");
  const { specDigest, contentDigest, criterionIds } = await specDigests();
  const findings = [finding()];
  await writeFile(path.join(tmpDir, "ledger.json"), JSON.stringify({ overallVerdict: "findings_present", findings }));
  await writeFile(path.join(tmpDir, "judge-verdict.json"), JSON.stringify(verdict()));
  await writeFile(path.join(tmpDir, "spec.json"), JSON.stringify(SPEC_FIXTURE));
  await writeFile(
    path.join(tmpDir, "spec-authority.json"),
    JSON.stringify({ specDigest, headSha: HEAD, contentDigest, decisions: [
      { index: 0, outcome: "valid_compliant", specDigest, headSha: HEAD, contentDigest, checkedCriteria: criterionIds, rationale: "ok", authorizedRemediation: "x", defectClass: "c", siteQuery: "q" },
    ] }),
  );
  // Prior approvals under a DIFFERENT (superseded) specDigest -> all stale.
  const priorDigest = computeSpecDigest({ ...SPEC_FIXTURE, acceptanceCriteria: [...SPEC_FIXTURE.acceptanceCriteria, "old extra"] });
  await writeFile(path.join(tmpDir, "prior.json"), JSON.stringify({ specDigest: priorDigest, headSha: "f".repeat(40), contentDigest, approvedCriteria: criterionIds }));
  const payload = await judgePassCli(
    {
      repo: "mfittko/dev-loops", pr: "2000", gate: "pre_approval_gate", headSha: HEAD,
      findingsFile: "./ledger.json", judgeVerdict: "./judge-verdict.json",
      specFile: "./spec.json", contentDigest, specAuthorityVerdict: "./spec-authority.json",
      priorApprovals: "./prior.json", approvalsOut: "./approvals.json",
    },
    { repoRoot: tmpDir },
  );
  assert.equal(payload.ok, true);
  assert.equal(payload.specAuthority.invalidation.specChanged, true);
  assert.deepEqual(payload.specAuthority.invalidation.stale.sort(), [...criterionIds].sort());
  const persisted = JSON.parse(await readFile(path.join(tmpDir, "approvals.json"), "utf8"));
  assert.equal(persisted.specDigest, specDigest);
  // The single finding still relevance-acts, so the round is NOT clean and
  // approves nothing (no premature approval when open work remains).
  assert.deepEqual(persisted.approvedCriteria, []);
  assert.equal(persisted.invalidation.specChanged, true);
});

test("judgePassCli approves the whole criterion set only on a clean round (no act findings)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-spec-clean-approve-"));
  const { specDigest, contentDigest, criterionIds } = await specDigests();
  const findings = [finding()];
  await writeFile(path.join(tmpDir, "ledger.json"), JSON.stringify({ overallVerdict: "findings_present", findings }));
  // Relevance-reject the only finding so the act list is empty -> clean round.
  await writeFile(path.join(tmpDir, "judge-verdict.json"), JSON.stringify(verdict({ dispositions: [{ index: 0, disposition: "reject", title: "t", detail: "d", fix: "f", reason: "r", rationale: "out of scope NG" }] })));
  await writeFile(path.join(tmpDir, "spec.json"), JSON.stringify(SPEC_FIXTURE));
  await writeFile(
    path.join(tmpDir, "spec-authority.json"),
    JSON.stringify({ specDigest, headSha: HEAD, contentDigest, decisions: [
      { index: 0, outcome: "valid_compliant", specDigest, headSha: HEAD, contentDigest, checkedCriteria: criterionIds, rationale: "ok", authorizedRemediation: "x", defectClass: "c", siteQuery: "q" },
    ] }),
  );
  const payload = await judgePassCli(
    {
      repo: "mfittko/dev-loops", pr: "2000", gate: "pre_approval_gate", headSha: HEAD,
      findingsFile: "./ledger.json", judgeVerdict: "./judge-verdict.json",
      specFile: "./spec.json", contentDigest, specAuthorityVerdict: "./spec-authority.json",
      approvalsOut: "./approvals.json",
    },
    { repoRoot: tmpDir },
  );
  assert.equal(payload.actCount, 0);
  const persisted = JSON.parse(await readFile(path.join(tmpDir, "approvals.json"), "utf8"));
  assert.deepEqual(persisted.approvedCriteria, criterionIds);
});

test("judgePassCli rejects a finding_conflicts finding even when its relevance disposition is defer (no follow-up)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-spec-conflict-defer-"));
  const { specDigest, contentDigest, criterionIds } = await specDigests();
  const findings = [finding({ severity: "low", summary: "would-be follow-up" })];
  await writeFile(path.join(tmpDir, "ledger.json"), JSON.stringify({ overallVerdict: "findings_present", findings }));
  await writeFile(path.join(tmpDir, "judge-verdict.json"), JSON.stringify(verdict({ dispositions: [{ index: 0, disposition: "defer", title: "t", detail: "d", fix: "f", reason: "r", rationale: "belongs in follow-up", followUpDraft: { title: "t", body: "b" } }] })));
  await writeFile(path.join(tmpDir, "spec.json"), JSON.stringify(SPEC_FIXTURE));
  await writeFile(
    path.join(tmpDir, "spec-authority.json"),
    JSON.stringify({ specDigest, headSha: HEAD, contentDigest, decisions: [
      { index: 0, outcome: "finding_conflicts", specDigest, headSha: HEAD, contentDigest, checkedCriteria: criterionIds, conflictingCriteria: ["ng:0"], rationale: "conflicts with a non-goal" },
    ] }),
  );
  // Stub deferral deps: a finding_conflicts finding must NOT reach the deferral comment.
  const { deps, runCalls, commentCalls } = stubDeferralDeps();
  const [opts] = specAuthorityArgs(tmpDir, contentDigest);
  const payload = await judgePassCli(opts, { repoRoot: tmpDir, ...deps });
  assert.equal(payload.ok, true);
  assert.equal(payload.counts.reject, 1);
  assert.equal(payload.counts.defer, 0, "the defer was overridden to reject by finding_conflicts");
  assert.equal(runCalls.length, 0, "no gh call for a spec-rejected finding");
  assert.equal(commentCalls.length, 0, "no deferral comment for a spec-rejected finding");
});

test("judgePassCli flags a remediation_conflicts finding as remediationRejected but keeps it actionable", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-spec-remedy-"));
  const { specDigest, contentDigest, criterionIds } = await specDigests();
  const findings = [finding({ summary: "valid repetition finding" })];
  await writeFile(path.join(tmpDir, "ledger.json"), JSON.stringify({ overallVerdict: "findings_present", findings }));
  await writeFile(path.join(tmpDir, "judge-verdict.json"), JSON.stringify(verdict({ dispositions: [{ index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "real defect" }] })));
  await writeFile(path.join(tmpDir, "spec.json"), JSON.stringify(SPEC_FIXTURE));
  await writeFile(
    path.join(tmpDir, "spec-authority.json"),
    JSON.stringify({ specDigest, headSha: HEAD, contentDigest, decisions: [
      { index: 0, outcome: "remediation_conflicts", specDigest, headSha: HEAD, contentDigest, checkedCriteria: criterionIds, conflictingCriteria: ["ng:0"], rationale: "proposed remedy flattens voice; route to a compliant alternative" },
    ] }),
  );
  const payload = await judgePassCli(...specAuthorityArgs(tmpDir, contentDigest));
  assert.equal(payload.actCount, 1, "the finding stays actionable");
  assert.equal(payload.act[0].remediationRejected, true);
});

test("judgePassCli fails closed on a malformed --prior-approvals record", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-spec-badprior-"));
  const { specDigest, contentDigest, criterionIds } = await specDigests();
  await writeFile(path.join(tmpDir, "ledger.json"), JSON.stringify({ overallVerdict: "findings_present", findings: [finding()] }));
  await writeFile(path.join(tmpDir, "judge-verdict.json"), JSON.stringify(verdict()));
  await writeFile(path.join(tmpDir, "spec.json"), JSON.stringify(SPEC_FIXTURE));
  await writeFile(path.join(tmpDir, "spec-authority.json"), JSON.stringify({ specDigest, headSha: HEAD, contentDigest, decisions: [
    { index: 0, outcome: "valid_compliant", specDigest, headSha: HEAD, contentDigest, checkedCriteria: criterionIds, rationale: "ok", authorizedRemediation: "x", defectClass: "c", siteQuery: "q" },
  ] }));
  await writeFile(path.join(tmpDir, "prior.json"), JSON.stringify({ specDigest, approvedCriteria: "not-an-array" }));
  await assert.rejects(
    judgePassCli({
      repo: "mfittko/dev-loops", pr: "2000", gate: "pre_approval_gate", headSha: HEAD,
      findingsFile: "./ledger.json", judgeVerdict: "./judge-verdict.json",
      specFile: "./spec.json", contentDigest, specAuthorityVerdict: "./spec-authority.json", priorApprovals: "./prior.json",
    }, { repoRoot: tmpDir }),
    /prior-approvals record is malformed/,
  );
});

test("validateCliArgs: --content-digest and --approvals-out each require --spec-file", () => {
  const base = { repo: "mfittko/dev-loops", pr: "2000", gate: "pre_approval_gate", headSha: HEAD, findingsFile: "./ledger.json", judgeVerdict: "./judge-verdict.json" };
  assert.throws(() => validateCliArgs({ ...base, contentDigest: "sha256:" + "a".repeat(64) }), /--content-digest requires --spec-file/);
  assert.throws(() => validateCliArgs({ ...base, approvalsOut: "./a.json" }), /--approvals-out requires --spec-file/);
});

test("validateCliArgs: --prior-approvals requires --spec-file", () => {
  assert.throws(
    () => validateCliArgs({
      repo: "mfittko/dev-loops", pr: "2000", gate: "pre_approval_gate", headSha: HEAD,
      findingsFile: "./ledger.json", judgeVerdict: "./judge-verdict.json", priorApprovals: "./prior.json",
    }),
    /--prior-approvals requires --spec-file/,
  );
});

test("judgePassCli fails closed when the verdict's specDigest mismatches the computed spec (CLI stale-verdict seam)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-spec-staleverdict-"));
  const { computeSpecDigest } = await import("@dev-loops/core/loop/spec-authority");
  const { contentDigest, criterionIds } = await specDigests();
  const wrong = computeSpecDigest({ ...SPEC_FIXTURE, nonGoals: ["totally different non-goal"] });
  await writeFile(path.join(tmpDir, "ledger.json"), JSON.stringify({ overallVerdict: "findings_present", findings: [finding()] }));
  await writeFile(path.join(tmpDir, "judge-verdict.json"), JSON.stringify(verdict()));
  await writeFile(path.join(tmpDir, "spec.json"), JSON.stringify(SPEC_FIXTURE));
  // Verdict is internally consistent but pins a DIFFERENT (wrong) specDigest.
  await writeFile(path.join(tmpDir, "spec-authority.json"), JSON.stringify({ specDigest: wrong, headSha: HEAD, contentDigest, decisions: [
    { index: 0, outcome: "valid_compliant", specDigest: wrong, headSha: HEAD, contentDigest, checkedCriteria: criterionIds, rationale: "ok", authorizedRemediation: "x", defectClass: "c", siteQuery: "q" },
  ] }));
  await assert.rejects(judgePassCli(...specAuthorityArgs(tmpDir, contentDigest)), /does not match the current spec digest/);
});

test("judgePassCli --carry-forward-proof carries an unaffected criterion at the same specDigest", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-spec-carry-"));
  const { specDigest, contentDigest, criterionIds } = await specDigests();
  await writeFile(path.join(tmpDir, "ledger.json"), JSON.stringify({ overallVerdict: "findings_present", findings: [finding()] }));
  await writeFile(path.join(tmpDir, "judge-verdict.json"), JSON.stringify(verdict({ dispositions: [{ index: 0, disposition: "reject", title: "t", detail: "d", fix: "f", reason: "r", rationale: "out" }] })));
  await writeFile(path.join(tmpDir, "spec.json"), JSON.stringify(SPEC_FIXTURE));
  await writeFile(path.join(tmpDir, "spec-authority.json"), JSON.stringify({ specDigest, headSha: HEAD, contentDigest, decisions: [
    { index: 0, outcome: "valid_compliant", specDigest, headSha: HEAD, contentDigest, checkedCriteria: criterionIds, rationale: "ok", authorizedRemediation: "x", defectClass: "c", siteQuery: "q" },
  ] }));
  // Prior approvals at the SAME specDigest; proof carries ac:0, others stale.
  await writeFile(path.join(tmpDir, "prior.json"), JSON.stringify({ specDigest, headSha: "f".repeat(40), contentDigest, approvedCriteria: criterionIds }));
  await writeFile(path.join(tmpDir, "proof.json"), JSON.stringify({ "ac:0": { specTextUnchanged: true, coveredSurfaceUnchanged: true } }));
  const payload = await judgePassCli({
    repo: "mfittko/dev-loops", pr: "2000", gate: "pre_approval_gate", headSha: HEAD,
    findingsFile: "./ledger.json", judgeVerdict: "./judge-verdict.json",
    specFile: "./spec.json", contentDigest, specAuthorityVerdict: "./spec-authority.json",
    priorApprovals: "./prior.json", carryForwardProof: "./proof.json", approvalsOut: "./approvals.json",
  }, { repoRoot: tmpDir });
  assert.equal(payload.specAuthority.invalidation.specChanged, false);
  assert.deepEqual(payload.specAuthority.invalidation.carried, ["ac:0"]);
  assert.ok(payload.specAuthority.invalidation.stale.length >= 1);
});

test("validateCliArgs: --carry-forward-proof requires --prior-approvals", () => {
  assert.throws(
    () => validateCliArgs({
      repo: "mfittko/dev-loops", pr: "2000", gate: "pre_approval_gate", headSha: HEAD,
      findingsFile: "./ledger.json", judgeVerdict: "./judge-verdict.json",
      specFile: "./spec.json", contentDigest: "sha256:" + "a".repeat(64), specAuthorityVerdict: "./sa.json",
      carryForwardProof: "./proof.json",
    }),
    /--carry-forward-proof requires --prior-approvals/,
  );
});

// --- AC7: resolveAffectedCriteria wiring (issue 2008 / ADR-0061) ---

test("validateCliArgs: --changed-paths and --coverage-map must be supplied together", () => {
  const base = {
    repo: "mfittko/dev-loops", pr: "2000", gate: "pre_approval_gate", headSha: HEAD,
    findingsFile: "./ledger.json", judgeVerdict: "./judge-verdict.json",
    specFile: "./spec.json", contentDigest: "sha256:" + "a".repeat(64), specAuthorityVerdict: "./sa.json",
    priorApprovals: "./prior.json",
  };
  assert.throws(
    () => validateCliArgs({ ...base, changedPaths: "./changed.json" }),
    /--changed-paths and --coverage-map must be supplied together/,
  );
  assert.throws(
    () => validateCliArgs({ ...base, coverageMap: "./coverage.json" }),
    /--changed-paths and --coverage-map must be supplied together/,
  );
});

test("validateCliArgs: --changed-paths/--coverage-map require --prior-approvals", () => {
  assert.throws(
    () => validateCliArgs({
      repo: "mfittko/dev-loops", pr: "2000", gate: "pre_approval_gate", headSha: HEAD,
      findingsFile: "./ledger.json", judgeVerdict: "./judge-verdict.json",
      specFile: "./spec.json", contentDigest: "sha256:" + "a".repeat(64), specAuthorityVerdict: "./sa.json",
      changedPaths: "./changed.json", coverageMap: "./coverage.json",
    }),
    /require --prior-approvals/,
  );
});

test("validateCliArgs: --changed-paths/--coverage-map each require --spec-file", () => {
  const base = { repo: "mfittko/dev-loops", pr: "2000", gate: "pre_approval_gate", headSha: HEAD, findingsFile: "./ledger.json", judgeVerdict: "./judge-verdict.json" };
  assert.throws(() => validateCliArgs({ ...base, changedPaths: "./changed.json" }), /--changed-paths requires --spec-file/);
  assert.throws(() => validateCliArgs({ ...base, coverageMap: "./coverage.json" }), /--coverage-map requires --spec-file/);
});

async function writeAffectedCriteriaFixture(tmpDir, { affected, coverage }) {
  const { specDigest, contentDigest, criterionIds } = await specDigests();
  await writeFile(path.join(tmpDir, "ledger.json"), JSON.stringify({ overallVerdict: "findings_present", findings: [finding()] }));
  await writeFile(path.join(tmpDir, "judge-verdict.json"), JSON.stringify(verdict({ dispositions: [{ index: 0, disposition: "reject", title: "t", detail: "d", fix: "f", reason: "r", rationale: "out" }] })));
  await writeFile(path.join(tmpDir, "spec.json"), JSON.stringify(SPEC_FIXTURE));
  await writeFile(path.join(tmpDir, "spec-authority.json"), JSON.stringify({ specDigest, headSha: HEAD, contentDigest, decisions: [
    { index: 0, outcome: "valid_compliant", specDigest, headSha: HEAD, contentDigest, checkedCriteria: criterionIds, rationale: "ok", authorizedRemediation: "x", defectClass: "c", siteQuery: "q" },
  ] }));
  await writeFile(path.join(tmpDir, "prior.json"), JSON.stringify({ specDigest, headSha: "f".repeat(40), contentDigest, approvedCriteria: criterionIds }));
  await writeFile(path.join(tmpDir, "changed.json"), JSON.stringify(affected));
  await writeFile(path.join(tmpDir, "coverage.json"), JSON.stringify(coverage));
  return { specDigest, contentDigest, criterionIds };
}

test("judgePassCli AC7: changed-paths + coverage-map narrows affectedCriteria to only the touched criterion", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-ac7-narrow-"));
  const { contentDigest, criterionIds } = await writeAffectedCriteriaFixture(tmpDir, {
    affected: ["src/dedup.mjs"],
    coverage: { "ac:0": ["src/dedup.mjs"], "ac:1": ["src/demo.mjs"], "dod:0": ["package.json"], "ng:0": ["src/voice.mjs"] },
  });
  const payload = await judgePassCli({
    repo: "mfittko/dev-loops", pr: "2000", gate: "pre_approval_gate", headSha: HEAD,
    findingsFile: "./ledger.json", judgeVerdict: "./judge-verdict.json",
    specFile: "./spec.json", contentDigest, specAuthorityVerdict: "./spec-authority.json",
    priorApprovals: "./prior.json", changedPaths: "./changed.json", coverageMap: "./coverage.json",
  }, { repoRoot: tmpDir });
  assert.equal(payload.ok, true);
  // Only ac:0 is affected/stale; the rest of the criterion set is unaffected —
  // but resolveCriterionInvalidation still requires positive carry-forward
  // proof to CARRY (none supplied here), so those stay stale too, just for a
  // DIFFERENT (unproven, not "affected") reason.
  assert.deepEqual(payload.specAuthority.invalidation.stale.sort(), [...criterionIds].sort());
  assert.equal(payload.specAuthority.invalidation.reasons["ac:0"], "fixer push changed content covered by this criterion — approval stale, fresh review required");
  assert.match(payload.specAuthority.invalidation.reasons["ac:1"], /unaffected but carry-forward not positively proven/);
});

test("judgePassCli AC7: narrowed affectedCriteria + carry-forward-proof carries an unaffected criterion forward", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-ac7-carry-"));
  const { contentDigest } = await writeAffectedCriteriaFixture(tmpDir, {
    affected: ["src/dedup.mjs"],
    coverage: { "ac:0": ["src/dedup.mjs"], "ac:1": ["src/demo.mjs"], "dod:0": ["package.json"], "ng:0": ["src/voice.mjs"] },
  });
  await writeFile(path.join(tmpDir, "proof.json"), JSON.stringify({
    "ac:1": { specTextUnchanged: true, coveredSurfaceUnchanged: true },
    "dod:0": { specTextUnchanged: true, coveredSurfaceUnchanged: true },
    "ng:0": { specTextUnchanged: true, coveredSurfaceUnchanged: true },
  }));
  const payload = await judgePassCli({
    repo: "mfittko/dev-loops", pr: "2000", gate: "pre_approval_gate", headSha: HEAD,
    findingsFile: "./ledger.json", judgeVerdict: "./judge-verdict.json",
    specFile: "./spec.json", contentDigest, specAuthorityVerdict: "./spec-authority.json",
    priorApprovals: "./prior.json", changedPaths: "./changed.json", coverageMap: "./coverage.json",
    carryForwardProof: "./proof.json",
  }, { repoRoot: tmpDir });
  assert.deepEqual(payload.specAuthority.invalidation.stale, ["ac:0"]);
  assert.deepEqual(payload.specAuthority.invalidation.carried.sort(), ["ac:1", "dod:0", "ng:0"]);
  assert.deepEqual(payload.specAuthority.criterionCoverage, { "ac:0": ["src/dedup.mjs"], "ac:1": ["src/demo.mjs"], "dod:0": ["package.json"], "ng:0": ["src/voice.mjs"] });
});

test("judgePassCli AC7: an unmatched changed path is uncertain -> fails closed to all-stale over the full prior-approved set", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-ac7-uncertain-"));
  const { contentDigest, criterionIds } = await writeAffectedCriteriaFixture(tmpDir, {
    affected: ["src/dedup.mjs", "docs/unrelated.md"],
    coverage: { "ac:0": ["src/dedup.mjs"] },
  });
  // Even with proof for every OTHER criterion, uncertainty forces every
  // prior-approved criterion into affectedCriteria, so none can carry.
  await writeFile(path.join(tmpDir, "proof.json"), JSON.stringify({
    "ac:1": { specTextUnchanged: true, coveredSurfaceUnchanged: true },
    "dod:0": { specTextUnchanged: true, coveredSurfaceUnchanged: true },
    "ng:0": { specTextUnchanged: true, coveredSurfaceUnchanged: true },
  }));
  const payload = await judgePassCli({
    repo: "mfittko/dev-loops", pr: "2000", gate: "pre_approval_gate", headSha: HEAD,
    findingsFile: "./ledger.json", judgeVerdict: "./judge-verdict.json",
    specFile: "./spec.json", contentDigest, specAuthorityVerdict: "./spec-authority.json",
    priorApprovals: "./prior.json", changedPaths: "./changed.json", coverageMap: "./coverage.json",
    carryForwardProof: "./proof.json",
  }, { repoRoot: tmpDir });
  assert.deepEqual(payload.specAuthority.invalidation.stale.sort(), [...criterionIds].sort());
  assert.deepEqual(payload.specAuthority.invalidation.carried, []);
});

// F4 (issue 2008 draft-gate review): a malformed --changed-paths or
// --coverage-map artifact must fail closed (thrown error), never silently
// degrade to an empty/no-op affected-criteria resolution.
test("judgePassCli AC7: a malformed --changed-paths file fails closed", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-ac7-bad-changed-"));
  await writeAffectedCriteriaFixture(tmpDir, {
    affected: ["src/dedup.mjs"],
    coverage: { "ac:0": ["src/dedup.mjs"] },
  });
  await writeFile(path.join(tmpDir, "changed.json"), "not json");
  const { contentDigest } = await specDigests();
  await assert.rejects(
    judgePassCli({
      repo: "mfittko/dev-loops", pr: "2000", gate: "pre_approval_gate", headSha: HEAD,
      findingsFile: "./ledger.json", judgeVerdict: "./judge-verdict.json",
      specFile: "./spec.json", contentDigest, specAuthorityVerdict: "./spec-authority.json",
      priorApprovals: "./prior.json", changedPaths: "./changed.json", coverageMap: "./coverage.json",
    }, { repoRoot: tmpDir }),
    /--changed-paths ".*" must contain valid JSON/,
  );
});

test("judgePassCli AC7: a malformed --coverage-map file fails closed", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-ac7-bad-coverage-"));
  await writeAffectedCriteriaFixture(tmpDir, {
    affected: ["src/dedup.mjs"],
    coverage: { "ac:0": ["src/dedup.mjs"] },
  });
  await writeFile(path.join(tmpDir, "coverage.json"), "{ not valid json");
  const { contentDigest } = await specDigests();
  await assert.rejects(
    judgePassCli({
      repo: "mfittko/dev-loops", pr: "2000", gate: "pre_approval_gate", headSha: HEAD,
      findingsFile: "./ledger.json", judgeVerdict: "./judge-verdict.json",
      specFile: "./spec.json", contentDigest, specAuthorityVerdict: "./spec-authority.json",
      priorApprovals: "./prior.json", changedPaths: "./changed.json", coverageMap: "./coverage.json",
    }, { repoRoot: tmpDir }),
    /--coverage-map ".*" must contain valid JSON/,
  );
});

// --- AC6: durable approval-record extensions (issue 2008 / ADR-0061) ---

test("judgePassCli AC6: approvals record persists humanDecision/authorizedRemediations/criterionCoverage", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-ac6-"));
  const { specDigest, contentDigest, criterionIds } = await writeAffectedCriteriaFixture(tmpDir, {
    affected: ["src/dedup.mjs"],
    coverage: { "ac:0": ["src/dedup.mjs"] },
  });
  // Round is clean (relevance-rejected the only finding) so approvedCriteria
  // is the full set, exercising the "clean round" persistence path.
  const payload = await judgePassCli({
    repo: "mfittko/dev-loops", pr: "2000", gate: "pre_approval_gate", headSha: HEAD,
    findingsFile: "./ledger.json", judgeVerdict: "./judge-verdict.json",
    specFile: "./spec.json", contentDigest, specAuthorityVerdict: "./spec-authority.json",
    priorApprovals: "./prior.json", changedPaths: "./changed.json", coverageMap: "./coverage.json",
    approvalsOut: "./approvals.json",
  }, { repoRoot: tmpDir });
  assert.equal(payload.ok, true);
  const persisted = JSON.parse(await readFile(path.join(tmpDir, "approvals.json"), "utf8"));
  assert.deepEqual(persisted.humanDecision, { required: false, indices: [], reason: null });
  assert.deepEqual(persisted.authorizedRemediations, [
    { index: 0, checkedCriteria: criterionIds, authorizedRemediation: "x" },
  ]);
  assert.deepEqual(persisted.criterionCoverage, { "ac:0": ["src/dedup.mjs"] });
  assert.equal(persisted.specDigest, specDigest);
});

test("judgePassCli AC6: humanDecision surfaces required+reason on a spec_cannot_decide round", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-ac6-human-"));
  const { specDigest, contentDigest, criterionIds } = await specDigests();
  await writeFile(path.join(tmpDir, "ledger.json"), JSON.stringify({ overallVerdict: "findings_present", findings: [finding()] }));
  await writeFile(path.join(tmpDir, "judge-verdict.json"), JSON.stringify(verdict()));
  await writeFile(path.join(tmpDir, "spec.json"), JSON.stringify(SPEC_FIXTURE));
  await writeFile(path.join(tmpDir, "spec-authority.json"), JSON.stringify({
    specDigest, headSha: HEAD, contentDigest, decisions: [
      { index: 0, outcome: "spec_cannot_decide", specDigest, headSha: HEAD, contentDigest, checkedCriteria: criterionIds, rationale: "spec is internally contradictory" },
    ],
  }));
  const payload = await judgePassCli({
    repo: "mfittko/dev-loops", pr: "2000", gate: "pre_approval_gate", headSha: HEAD,
    findingsFile: "./ledger.json", judgeVerdict: "./judge-verdict.json",
    specFile: "./spec.json", contentDigest, specAuthorityVerdict: "./spec-authority.json",
  }, { repoRoot: tmpDir });
  assert.equal(payload.ok, false);
  assert.deepEqual(payload.specAuthority.humanDecision, {
    required: true,
    indices: [0],
    reason: "spec is internally contradictory",
  });
});

// --- AC1: spec-authority identity stamped onto --ledger-out / --out ---

test("judgePassCli AC1: --ledger-out carries the specAuthority stamp when engaged; --out always stays a bare act-list array", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-ac1-stamp-"));
  const { specDigest, contentDigest, criterionIds } = await specDigests();
  await writeFile(path.join(tmpDir, "ledger.json"), JSON.stringify({ overallVerdict: "findings_present", findings: [finding()] }));
  await writeFile(path.join(tmpDir, "judge-verdict.json"), JSON.stringify(verdict({ dispositions: [{ index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "in scope" }] })));
  await writeFile(path.join(tmpDir, "spec.json"), JSON.stringify(SPEC_FIXTURE));
  await writeFile(path.join(tmpDir, "spec-authority.json"), JSON.stringify({
    specDigest, headSha: HEAD, contentDigest, decisions: [
      { index: 0, outcome: "valid_compliant", specDigest, headSha: HEAD, contentDigest, checkedCriteria: criterionIds, rationale: "ok", authorizedRemediation: "x", defectClass: "c", siteQuery: "q" },
    ],
  }));
  await judgePassCli({
    repo: "mfittko/dev-loops", pr: "2000", gate: "pre_approval_gate", headSha: HEAD,
    findingsFile: "./ledger.json", judgeVerdict: "./judge-verdict.json",
    specFile: "./spec.json", contentDigest, specAuthorityVerdict: "./spec-authority.json",
    out: "./act.json", ledgerOut: "./enriched.json",
  }, { repoRoot: tmpDir });
  const act = JSON.parse(await readFile(path.join(tmpDir, "act.json"), "utf8"));
  const enriched = JSON.parse(await readFile(path.join(tmpDir, "enriched.json"), "utf8"));
  // --out is ALWAYS the bare act-list array the fix pass consumes — never a
  // wrapped object — even when spec-authority is engaged (issue 2008 draft-
  // gate review finding F1): the durable revision-identity record lives on
  // --ledger-out only.
  assert.ok(Array.isArray(act), "--out is a bare array even when spec-authority is engaged");
  assert.equal(act.length, 1);
  assert.deepEqual(enriched.specAuthority, { specDigest, headSha: HEAD, contentDigest, checkedCriteria: criterionIds });
  assert.equal(enriched.overallVerdict, "findings_present");

  // No --spec-file: byte-identical to the pre-existing (bare array / unstamped) shape.
  const tmpDir2 = await mkdtemp(path.join(os.tmpdir(), "judge-pass-ac1-noop-"));
  await writeFile(path.join(tmpDir2, "ledger.json"), JSON.stringify({ overallVerdict: "findings_present", findings: [finding()] }));
  await writeFile(path.join(tmpDir2, "judge-verdict.json"), JSON.stringify(verdict({ dispositions: [{ index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "in scope" }] })));
  await judgePassCli({
    repo: "mfittko/dev-loops", pr: "2000", gate: "draft_gate", headSha: HEAD,
    findingsFile: "./ledger.json", judgeVerdict: "./judge-verdict.json",
    out: "./act.json", ledgerOut: "./enriched.json",
  }, { repoRoot: tmpDir2 });
  const actNoop = JSON.parse(await readFile(path.join(tmpDir2, "act.json"), "utf8"));
  const enrichedNoop = JSON.parse(await readFile(path.join(tmpDir2, "enriched.json"), "utf8"));
  assert.ok(Array.isArray(actNoop), "--out stays a bare array when spec-authority is not engaged");
  assert.equal("specAuthority" in enrichedNoop, false);
});

// Pull transport (ADR 0106, issue 2419 J5): the act list requires the emitted judge
// invocation, a matching judge pull receipt, and verdicts written after that pull
// to the work order's per-round outputRefs.
async function deliveryCase({ pull = true } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "judge-pass-delivery-"));
  await writeFile(path.join(root, "ledger.json"), JSON.stringify({ overallVerdict: "findings_present", findings: [finding()] }));
  const sources = await seedJudgeSources(root, { repo: "mfittko/dev-loops", pr: 1, gate: "draft_gate", headSha: HEAD, findingsFile: "ledger.json" });
  const { plan, receiptTmpRoot } = pull ? await deliverJudge(root, sources) : { plan: await emitJudgeWorkOrder(sources), receiptTmpRoot: path.join(root, "tmp") };
  const verdictPath = plan.workOrder.outputRefs[0];
  await writeVerdictAfterPull(verdictPath, JSON.stringify(verdict()));
  const options = { repo: "mfittko/dev-loops", pr: "1", gate: "draft_gate", headSha: HEAD, findingsFile: "./ledger.json", judgeVerdict: verdictPath, judgePlan: plan.planPath, out: "./act.json" };
  const runPass = (over = {}) => judgePassCliRaw({ ...options, ...over }, { repoRoot: root, receiptTmpRoot });
  return { root, plan, sources, verdictPath, runPass };
}

test("judge-pass J5: a matching receipt plus a post-pull current verdict yields the act list", async () => {
  const { root, runPass } = await deliveryCase();
  assert.equal((await runPass()).actCount, 1);
  assert.equal(JSON.parse(await readFile(path.join(root, "act.json"), "utf8")).length, 1);
});

test("judge-pass J5: prose-only, receipt-missing and foreign-invocation dispatches produce no act list", async () => {
  const unpulled = await deliveryCase({ pull: false });
  await assert.rejects(unpulled.runPass(), /receipt_missing/);
  await assert.rejects(unpulled.runPass({ judgePlan: undefined }), /--judge-plan is required/);
  const { root, plan, runPass } = await deliveryCase();
  for (const [key, value, reason] of [["executionIdentity", `${plan.executionIdentity}x`, /receipt_missing/], ["workOrderDigest", "f".repeat(64), /digest_mismatch/], ["workOrderRef", plan.workOrderRef.replace(/:j/, ":jx"), /receipt_missing/]]) {
    await writeFile(path.join(root, "forged-plan.json"), JSON.stringify({ ...plan, [key]: value }));
    await assert.rejects(runPass({ judgePlan: "./forged-plan.json" }), reason);
  }
  await writeFile(path.join(root, "review-plan.json"), JSON.stringify({ ...plan, workOrder: { ...plan.workOrder, role: "review" } }));
  await assert.rejects(runPass({ judgePlan: "./review-plan.json" }), /is not a judge invocation/);
  await assert.rejects(runPass({ gate: "pre_approval_gate" }), /is not a judge invocation/);
  assert.equal(existsSync(path.join(root, "act.json")), false);
});

test("judge-pass J5: a context receipt without a template receipt, or a template receipt of another digest, refuses (A7)", async () => {
  const { root, plan, runPass } = await deliveryCase();
  const receiptFile = templateReceiptPath(path.join(root, "tmp"), plan.workOrderRef, plan.executionIdentity);
  const receipt = await readFile(receiptFile, "utf8");
  await writeFile(receiptFile, JSON.stringify({ ...JSON.parse(receipt), templateDigest: `sha256:${"0".repeat(64)}` }));
  await assert.rejects(runPass(), /judge delivery evidence failed \(template_receipt_mismatch\)/);
  await rm(receiptFile);
  await assert.rejects(runPass(), /judge delivery evidence failed \(template_receipt_missing\)/);
  assert.equal(existsSync(path.join(root, "act.json")), false);
});

test("judge-pass J5: a verdict written before the pull (replayed or stale) and a swapped ledger refuse", async () => {
  const { root, plan, verdictPath, runPass } = await deliveryCase();
  await pullWorkOrder({ ref: plan.workOrderRef, digest: plan.workOrderDigest, execution: plan.executionIdentity, cwd: root, tmpRoots: [path.join(root, "tmp")], receiptTmpRoot: path.join(root, "tmp") });
  await utimes(verdictPath, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  await assert.rejects(runPass(), /result_predates_pull/);
  await writeVerdictAfterPull(verdictPath, JSON.stringify(verdict()));
  await writeFile(path.join(root, "ledger.json"), JSON.stringify({ overallVerdict: "findings_present", findings: [finding({ summary: "a different defect" })] }));
  await assert.rejects(runPass(), /not the ledger the judge work order pinned/);
});

test("judge-pass J5: a spec-authority verdict off its outputRef or written before the pull refuses", async () => {
  const { root, plan, runPass } = await deliveryCase();
  const specRef = plan.workOrder.outputRefs[1];
  await writeVerdictAfterPull(path.join(root, "spec-verdict.json"), "{}");
  await assert.rejects(runPass({ specAuthorityVerdict: "./spec-verdict.json" }), /--spec-authority-verdict \.\/spec-verdict\.json is not the judge work order's outputRef/);
  await writeVerdictAfterPull(specRef, "{}");
  await utimes(specRef, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  await assert.rejects(runPass({ specAuthorityVerdict: specRef }), /result_predates_pull\) for .*spec-authority-verdict\.json/);
  assert.equal(existsSync(path.join(root, "act.json")), false);
});

test("judge-pass J5: a superseded round's late verdict never counts as the current round's", async () => {
  // Round A's judge pulled; round B was emitted and pulled; A's judge then writes late.
  const { root, plan: roundA, sources, runPass } = await deliveryCase();
  const { plan: roundB } = await deliverJudge(root, sources);
  assert.notDeepEqual(roundA.workOrder.outputRefs, roundB.workOrder.outputRefs);
  await writeVerdictAfterPull(roundA.workOrder.outputRefs[0], JSON.stringify(verdict()));
  await assert.rejects(runPass({ judgePlan: roundB.planPath }), /is not the judge work order's outputRef/);
  await assert.rejects(runPass({ judgePlan: roundB.planPath, judgeVerdict: roundB.workOrder.outputRefs[0] }), /result_missing/);
  await assert.rejects(runPass({ judgePlan: roundB.planPath, judgeVerdict: "./judge-verdict.json" }), /is not the judge work order's outputRef/);
  await writeVerdictAfterPull(roundB.workOrder.outputRefs[0], JSON.stringify(verdict()));
  assert.equal((await runPass({ judgePlan: roundB.planPath, judgeVerdict: roundB.workOrder.outputRefs[0] })).actCount, 1);
});

test("judge-pass J5: a plan with forged authority or a saved copy of a superseded plan refuses", async () => {
  const { root, plan: roundA, sources, runPass } = await deliveryCase();
  // Same ref/digest/execution, so the receipt matches; the edited pin no longer reproduces the digest.
  const forged = { ...roundA, workOrder: { ...roundA.workOrder, authority: { ...roundA.workOrder.authority, findingsDigest: "0".repeat(64) } } };
  await writeFile(path.join(root, "forged-plan.json"), JSON.stringify(forged));
  await assert.rejects(runPass({ judgePlan: "./forged-plan.json" }), /does not reproduce the work order/);
  // Output refs are local-only digest fields; the rendered work order still binds them.
  const moved = { ...roundA, workOrder: { ...roundA.workOrder, outputRefs: [path.join(root, "elsewhere.json"), roundA.workOrder.outputRefs[1]] } };
  await writeVerdictAfterPull(path.join(root, "elsewhere.json"), JSON.stringify(verdict()));
  await writeFile(path.join(root, "moved-plan.json"), JSON.stringify(moved));
  await assert.rejects(runPass({ judgePlan: "./moved-plan.json", judgeVerdict: path.join(root, "elsewhere.json") }), /does not reproduce the work order/);
  await writeFile(path.join(root, "saved-plan-a.json"), JSON.stringify(roundA));
  await deliverJudge(root, sources);
  await writeVerdictAfterPull(roundA.workOrder.outputRefs[0], JSON.stringify(verdict()));
  await assert.rejects(runPass({ judgePlan: "./saved-plan-a.json" }), /is not the current emission.*superseded/);
  assert.equal(existsSync(path.join(root, "act.json")), false);
});

test("judge-pass J5: a plan that does not reproduce across two code trees names the skew (#2662 AC6)", async () => {
  const { root, plan, runPass } = await deliveryCase();
  const forged = { ...plan, workOrder: { ...plan.workOrder, authority: { ...plan.workOrder.authority, findingsDigest: "0".repeat(64) } } };
  await writeFile(path.join(root, "forged-plan.json"), JSON.stringify(forged));
  await assert.rejects(runPass({ judgePlan: "./forged-plan.json" }), (err) => /does not reproduce the work order/.test(err.message) && !/code-tree skew/.test(err.message));
  const emitter = await mkdtemp(path.join(os.tmpdir(), "judge-pass-emitter-"));
  const pullerVersion = JSON.parse(await readFile(path.join(TOOLCHAIN_ROOT, "package.json"), "utf8")).version;
  try {
    await writeFile(path.join(emitter, "package.json"), JSON.stringify({ name: "dev-loops", version: "9.9.9" }));
    const indexFile = executionIndexPath(path.join(root, "tmp"), plan.executionIdentity);
    await writeFile(indexFile, JSON.stringify({ ...JSON.parse(await readFile(indexFile, "utf8")), emitterRoot: emitter }));
    const argv = ["--repo", "mfittko/dev-loops", "--pr", "1", "--gate", "draft_gate", "--head-sha", HEAD, "--findings-file", "./ledger.json", "--judge-verdict", plan.workOrder.outputRefs[0], "--judge-plan", "./forged plan.json", "--out", "./act out.json"];
    const parsed = parseJudgePassCliArgs(argv);
    assert.deepEqual(parsed.args, argv);
    {
      const err = await runPass({ args: parsed.args, judgePlan: "./forged-plan.json" }).then(() => assert.fail("expected a refusal"), (e) => e);
      for (const part of [emitter, "dev-loops 9.9.9", TOOLCHAIN_ROOT, `dev-loops ${pullerVersion}`, `node ${shellQuote(path.join(emitter, `scripts/loop/judge-pass.mjs`))} ${argv.map(shellQuote).join(" ")}`]) assert.ok(err.message.includes(part), part);
      assert.doesNotMatch(err.message, /<the same arguments>/);
      await mkdir(path.join(emitter, "scripts/loop"), { recursive: true });
      await writeFile(path.join(emitter, `scripts/loop/judge-pass.mjs`), "console.log(JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }));\n");
      const out = JSON.parse(execFileSync("sh", ["-c", err.message.match(/`(node [^`]+)`/)[1]], { cwd: root, encoding: "utf8" }));
      assert.deepEqual({ ...out, cwd: await realpath(out.cwd) }, { cwd: await realpath(root), args: argv });
      assert.match(err.message, /does not reproduce the work order/);
    }
    {
      // With --repo-root the suggested rerun drops the flag (the emitter's guard would refuse it) and starts in the resolved root.
      const rooted = [...argv, "--repo-root", root];
      const err = await runPass({ args: rooted, judgePlan: "./forged-plan.json", repoRoot: root }).then(() => assert.fail("expected a refusal"), (e) => e);
      const command = err.message.match(/`(cd [^`]+)`/)[1];
      assert.ok(!command.includes("--repo-root"), command);
      const out = JSON.parse(execFileSync("sh", ["-c", command], { cwd: os.tmpdir(), encoding: "utf8" }));
      assert.deepEqual({ ...out, cwd: await realpath(out.cwd) }, { cwd: await realpath(root), args: argv });
    }
  } finally {
    await rm(emitter, { recursive: true, force: true });
  }
});

test("judge-pass J5: a non-ledger required read changed after the pull refuses at acceptance", async () => {
  const { root, runPass } = await deliveryCase();
  await writeFile(path.join(root, "judge-fixture", "evidence.md"), "## PR body\nDeclared scope: something else.\n");
  await assert.rejects(runPass(), /is not the current emission.*evidence changed or vanished/);
  assert.equal(existsSync(path.join(root, "act.json")), false);
});

test("judge-pass J5: a round retired after emission refuses at acceptance", async () => {
  const { root, runPass } = await deliveryCase();
  const retired = path.join(root, "tmp", "retired-gate-rounds", HEAD, "r1");
  await mkdir(retired, { recursive: true });
  await writeFile(path.join(retired, "retirement.json"), JSON.stringify({ gate: "draft_gate", retiredAt: new Date().toISOString() }));
  await assert.rejects(runPass(), /retired as r1/);
  assert.equal(existsSync(path.join(root, "act.json")), false);
});

test("judge-pass J5: a scoped (body-only rerun) retirement after emission refuses at acceptance", async () => {
  const { root, runPass } = await deliveryCase();
  const retired = path.join(root, "tmp", "retired-gate-rounds", HEAD, "r1");
  await mkdir(retired, { recursive: true });
  await writeFile(path.join(retired, "retirement.json"), JSON.stringify({ gate: "draft_gate", scopes: ["draft-gate-group-process"], retiredAt: new Date().toISOString() }));
  await assert.rejects(runPass(), /retired as r1/);
  assert.equal(existsSync(path.join(root, "act.json")), false);
});

// An act round whose decisions carry the remediation fields the fixer reads.
const GUARD_FILE = "src/guard.mjs";

async function remediationFieldsCase({ specFile = "spec.json", decisionExtra = {} } = {}) {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-remediation-"));
  const { specDigest, contentDigest, criterionIds } = await specDigests();
  const findings = [
    finding({ file: GUARD_FILE, summary: "`isSameDefect` still tuned to one fixture" }),
    finding({ file: "README.md", summary: "a doc line is stale" }),
  ];
  const decisions = findings.map((_f, index) => ({
    index, outcome: "valid_compliant", specDigest, headSha: HEAD, contentDigest, checkedCriteria: criterionIds,
    rationale: "ok", authorizedRemediation: "x", defectClass: "c", siteQuery: "q", ...decisionExtra,
  }));
  await writeSpecAuthorityCase(tmpDir, { findings, decisions: { identity: { specDigest, headSha: HEAD, contentDigest }, list: decisions } });
  const [options, deps] = specAuthorityArgs(tmpDir, contentDigest);
  const payload = await judgePassCli({ ...options, specFile: `./${specFile}`, out: "./act.json", ledgerOut: "./out-ledger.json" }, deps);
  return { tmpDir, payload };
}

test("judge-pass: every act item stays in the act list and the result carries no escalation fields", async () => {
  const { tmpDir, payload } = await remediationFieldsCase({});
  assert.equal(payload.ok, true);
  assert.equal("escalations" in payload, false);
  assert.equal("escalationsSkipped" in payload, false);
  assert.deepEqual(payload.act.map((f) => f.summary), ["`isSameDefect` still tuned to one fixture", "a doc line is stale"]);
  const ledgerOut = JSON.parse(await readFile(path.join(tmpDir, "out-ledger.json"), "utf8"));
  assert.equal("escalations" in ledgerOut, false);
});

test("judge-pass remediation fields: the act item carries its class and site query to the fixer", async () => {
  const { payload } = await remediationFieldsCase({});
  assert.equal(payload.act[0].defectClass, "c");
  assert.equal(payload.act[0].siteQuery, "q");
  assert.equal(payload.act[0].authorizedRemediation, "x");
});

test("judge-pass remediation fields: a matcher decision carries its accepted and rejected forms to the act list", async () => {
  const { tmpDir, payload } = await remediationFieldsCase({ decisionExtra: { defectKind: "matcher", acceptedForms: ["a"], rejectedForms: ["r"] } });
  assert.deepEqual(payload.act[0].acceptedForms, ["a"]);
  assert.deepEqual(payload.act[0].rejectedForms, ["r"]);
  const [first] = JSON.parse(await readFile(path.join(tmpDir, "act.json"), "utf8"));
  assert.deepEqual([first.acceptedForms, first.rejectedForms], [["a"], ["r"]]);
});

test("judge-pass remediation fields: matcher rejected forms reach the act list verbatim", async () => {
  for (const rejectedForms of [["", "abc"], [" 12 "]]) {
    const { payload } = await remediationFieldsCase({ decisionExtra: { defectKind: "matcher", acceptedForms: ["1"], rejectedForms } });
    assert.deepEqual(payload.act[0].rejectedForms, rejectedForms);
  }
});

test("judge-pass remediation fields: a doc_lag decision carries its stated surfaces to the act list", async () => {
  const { tmpDir, payload } = await remediationFieldsCase({ decisionExtra: { defectKind: "doc_lag", statedSurfaces: ["PR body"] } });
  assert.deepEqual(payload.act[0].statedSurfaces, ["PR body"]);
  const [first] = JSON.parse(await readFile(path.join(tmpDir, "act.json"), "utf8"));
  assert.deepEqual(first.statedSurfaces, ["PR body"]);
});

// --- Review gate (standalone review judge phase) ---

test("judge-pass review gate: a defer posts no deferral comment and no gh call, and the ledger carries the defer", async () => {
  const { deps, runCalls, commentCalls } = stubDeferralDeps({ closing: [2425] });
  const { payload, enriched } = await runDeferRound({
    gate: "review",
    findings: [finding({ summary: "defer this", severity: "medium" })],
    dispositions: [{ index: 0, ...DEFER }],
    deps,
  });
  assert.equal(payload.ok, true);
  assert.equal(commentCalls.length, 0, "the review round keeps one visible surface");
  assert.equal(runCalls.length, 0, "no closing-reference or comment-list lookup");
  assert.equal(enriched.findings[0].judgeDisposition, "defer");
  assert.strictEqual(typeof enriched.findings[0].fingerprint, "string");
});

test("judge-pass pre_approval_gate: the same defer still posts the batched deferral comment", async () => {
  const { deps, commentCalls } = stubDeferralDeps({ closing: [2425] });
  await runDeferRound({
    gate: "pre_approval_gate",
    findings: [finding({ summary: "defer this", severity: "medium" })],
    dispositions: [{ index: 0, ...DEFER }],
    deps,
  });
  assert.equal(commentCalls.length, 1);
});

test("validateCliArgs: --out is refused with --gate review", () => {
  const base = { repo: "mfittko/dev-loops", pr: "2000", headSha: HEAD, findingsFile: "./ledger.json", judgeVerdict: "./judge-verdict.json", out: "./act.json" };
  assert.throws(() => validateCliArgs({ ...base, gate: "review" }), /--out is not accepted with --gate review/);
  assert.doesNotThrow(() => validateCliArgs({ ...base, gate: "pre_approval_gate" }));
});

const PR_SCOPE_SPEC = {
  specKind: "pr_scope",
  scope: ["Fix the stale cache in reload()", "Leave the build scripts alone"],
  acceptanceCriteria: [],
  definitionOfDone: [],
  nonGoals: [],
};

// Three findings judged against a pr_scope spec: an in-scope runtime defect (act), a template-only
// medium (reject, scope:1 conflict) and a follow-up (defer).
async function runPrScopeRound(gate, deps = {}) {
  const { computeSpecDigest, computeContentDigest, specCriterionIds } = await import("@dev-loops/core/loop/spec-authority");
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-pr-scope-"));
  const specDigest = computeSpecDigest(PR_SCOPE_SPEC);
  const contentDigest = computeContentDigest("reviewed-impl");
  const checkedCriteria = specCriterionIds(PR_SCOPE_SPEC);
  assert.deepEqual(checkedCriteria, ["scope:0", "scope:1"]);
  const findings = [
    finding({ summary: "reload() returns the stale cache entry" }),
    finding({ severity: "medium", summary: "PR has no Acceptance criteria or Definition of done section" }),
    finding({ severity: "low", summary: "rename the helper later" }),
  ];
  const base = { specDigest, headSha: HEAD, contentDigest, checkedCriteria };
  await writeFile(path.join(tmpDir, "ledger.json"), JSON.stringify({ overallVerdict: "findings_present", findings }));
  await writeFile(path.join(tmpDir, "judge-verdict.json"), JSON.stringify(verdict({
    dispositions: [
      { index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "in scope:0" },
      { index: 1, disposition: "reject", title: "t", detail: "d", fix: "f", reason: "r", rationale: "template-only finding on a pr_scope spec" },
      { index: 2, ...DEFER },
    ],
  })));
  await writeFile(path.join(tmpDir, "spec.json"), JSON.stringify(PR_SCOPE_SPEC));
  await writeFile(path.join(tmpDir, "spec-authority.json"), JSON.stringify({
    ...base,
    decisions: [
      { index: 0, outcome: "valid_compliant", ...base, rationale: "real runtime defect inside scope:0", authorizedRemediation: "invalidate on reload", defectClass: "stale-cache", siteQuery: "reload" },
      { index: 1, outcome: "finding_conflicts", ...base, conflictingCriteria: ["scope:1"], rationale: "template sections are not part of the stated scope" },
      { index: 2, outcome: "valid_compliant", ...base, rationale: "real but a follow-up", authorizedRemediation: "rename", remedyKind: "evidence_only" },
    ],
  }));
  const run = () => judgePassCli(
    { repo: "mfittko/dev-loops", pr: "2000", gate, headSha: HEAD, findingsFile: "./ledger.json", judgeVerdict: "./judge-verdict.json", specFile: "./spec.json", contentDigest, specAuthorityVerdict: "./spec-authority.json", ledgerOut: "./enriched.json" },
    { repoRoot: tmpDir, ...deps },
  );
  return { tmpDir, run };
}

test("judge-pass review gate: a pr_scope spec judges the in-scope defect act and the template-only finding reject", async () => {
  const { deps, commentCalls } = stubDeferralDeps({ closing: [] });
  const { tmpDir, run } = await runPrScopeRound("review", deps);
  const payload = await run();
  assert.equal(payload.ok, true);
  const enriched = JSON.parse(await readFile(path.join(tmpDir, "enriched.json"), "utf8"));
  assert.deepEqual(enriched.findings.map((f) => f.judgeDisposition), ["act", "reject", "defer"]);
  assert.match(enriched.findings[1].judgeRationale, /template-only|finding_conflicts/);
  assert.equal(enriched.findings.length, 3, "every finding stays in the ledger");
  assert.equal(commentCalls.length, 0);
});

for (const gate of ["draft_gate", "pre_approval_gate"]) {
  test(`judge-pass ${gate}: a pr_scope spec is refused, naming the spec kind`, async () => {
    const { run } = await runPrScopeRound(gate);
    await assert.rejects(run(), /specKind "pr_scope".*only the review gate/);
  });
}

test("judgePassCli counts the round from --tmp-root, like the ledger writer and the fixer emitter (GATE-EXEC-LOW-ROUND-FLOOR)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-tmp-root-"));
  await writeFile(path.join(tmpDir, ".devloops.json"), JSON.stringify({ version: 1, gates: { draft: { maxReviewRounds: 4 } } }));
  await writeFile(path.join(tmpDir, "ledger.json"), JSON.stringify({ overallVerdict: "findings_present", findings: [finding({ severity: "nit", summary: "tidy comment" })] }));
  await writeFile(path.join(tmpDir, "judge-verdict.json"), JSON.stringify(verdict({ dispositions: [{ index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "tempting" }] })));
  // One closed prior round, written only to the custom root: this head is draft round 2 there and round 1 in the canonical root.
  const custom = path.join(tmpDir, "custom-root");
  const priorDir = path.join(custom, "gate-findings", "mfittko-dev-loops", "pr-2243");
  await mkdir(priorDir, { recursive: true });
  await writeFile(path.join(priorDir, `draft_gate-${"d".repeat(40)}.json`), JSON.stringify({ repo: "mfittko/dev-loops", pr: 2243, gate: "draft_gate", headSha: "d".repeat(40), verdict: "findings_present", findings: [] }));
  // The prior head is not a commit of the fixture repository, so the round count reads the PR base from a recorded gate-context artifact.
  const ctx = path.join(custom, "gate-context", "mfittko-dev-loops", "pr-2243", `draft_gate-${HEAD}.json`);
  await mkdir(path.dirname(ctx), { recursive: true });
  await writeFile(ctx, JSON.stringify({ baseFreshness: { base: "main" } }));
  const run = async (extra) => {
    const out = `./act-${extra.tmpRoot ? "custom" : "default"}.json`;
    const payload = await judgePassCli(
      { repo: "mfittko/dev-loops", pr: "2243", gate: "draft_gate", headSha: HEAD, findingsFile: "./ledger.json", judgeVerdict: "./judge-verdict.json", out, ...extra },
      { repoRoot: tmpDir, ...stubDeferralDeps().deps },
    );
    assert.equal(payload.ok, true);
    return payload.actCount;
  };
  assert.equal(await run({ tmpRoot: custom }), 0);
  assert.equal(await run({}), 1);
});

// GATE-EXEC-LOW-ROUND-FLOOR at pre_approval_gate (#2724 slice 0). Shape of the PR 2945 round 5 ledger at 77a28e84: 0 high, 0 medium, one judge-acted low.
const PR2945_ROUND5_LOW = { severity: "low", angle: "contradiction-lens", summary: "GATE-EXEC-FIXER-CYCLE-BOUND still names the draft round cap as the fixer stop", clusterId: 0, files: ["skills/docs/gate-review-sub-loop-contract.md"], line: 173 };
const pre2945Verdict = (extra) => ({ headSha: HEAD, scopeDrift: { verdict: "within_scope", rationale: "r", driftedAreas: [] }, dispositions: [{ index: 0, disposition: "act", title: "t", detail: "d", fix: "f", rationale: "r", ...extra }] });

test("pre_approval_gate resolves the low/nit coercion state with no round count", async () => {
  const state = await resolveDraftRoundCap({ gate: "pre_approval_gate" }, { repoRoot: process.cwd() });
  assert.deepEqual(state, { pastCap: false, round: 0, cap: 0, lowFixCapped: true });
});

test("PR 2945 round 5 replay: a judge-kept low at pre_approval_gate stays an act item (ADR 4083)", () => {
  const result = runJudgePass([PR2945_ROUND5_LOW], pre2945Verdict(), HEAD, { pastCap: true, round: 0 });
  assert.equal(result.act.length, 1);
  assert.equal(result.enriched[0].judgeDisposition, "act");
  assert.equal(result.enriched[0].judgeReason, undefined);
});

test("judgePassCli at pre_approval_gate keeps a low-only act verdict as act with no override (#2724 wiring, ADR 4083)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-pre-approval-"));
  await writeFile(path.join(tmpDir, "ledger.json"), JSON.stringify({ overallVerdict: "clean", findings: [finding({ severity: "low", summary: "low one" })] }));
  await writeFile(path.join(tmpDir, "judge-verdict.json"), JSON.stringify(verdict({ dispositions: [{ index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "tempting to fix" }] })));
  const payload = await judgePassCli(
    { repo: "mfittko/dev-loops", pr: "2724", gate: "pre_approval_gate", headSha: HEAD, findingsFile: "./ledger.json", judgeVerdict: "./judge-verdict.json", out: "./act.json", ledgerOut: "./enriched.json" },
    { repoRoot: tmpDir, ...stubDeferralDeps({ closing: [99] }).deps },
  );
  assert.equal(payload.ok, true);
  assert.equal(payload.actCount, 1);
  const enriched = JSON.parse(await readFile(path.join(tmpDir, "enriched.json"), "utf8")).findings[0];
  assert.equal(enriched.judgeDisposition, "act");
  assert.equal(enriched.followUpIssueNumber, undefined);
  assert.equal(payload.overridden, undefined);
});

test("judgePassCli names the stamped cluster index of an overridden nit among two stamped findings", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-stamped-override-"));
  const findings = [finding({ severity: "medium", summary: "med one", clusterId: 0 }), finding({ severity: "nit", summary: "nit one", clusterId: 1 })];
  await writeFile(path.join(tmpDir, "ledger.json"), JSON.stringify({ overallVerdict: "findings_present", findings }));
  const act = (index) => ({ index, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "real" });
  await writeFile(path.join(tmpDir, "judge-verdict.json"), JSON.stringify(verdict({ dispositions: [act(0), act(1)] })));
  const payload = await judgePassCli(
    { repo: "mfittko/dev-loops", pr: "2724", gate: "pre_approval_gate", headSha: HEAD, findingsFile: "./ledger.json", judgeVerdict: "./judge-verdict.json", out: "./act.json", ledgerOut: "./enriched.json" },
    { repoRoot: tmpDir, ...stubDeferralDeps({ closing: [99] }).deps },
  );
  assert.equal(payload.overridden.length, 1);
  assert.equal(payload.overridden[0].index, 1);
  assert.equal(payload.overridden[0].applied, "reject");
});

test("judgePassCli reports no overridden field when a medium act stays act", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-no-override-"));
  await writeFile(path.join(tmpDir, "ledger.json"), JSON.stringify({ overallVerdict: "findings_present", findings: [finding({ severity: "medium", summary: "med one" })] }));
  await writeFile(path.join(tmpDir, "judge-verdict.json"), JSON.stringify(verdict({ dispositions: [{ index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "real" }] })));
  const payload = await judgePassCli(
    { repo: "mfittko/dev-loops", pr: "2724", gate: "pre_approval_gate", headSha: HEAD, findingsFile: "./ledger.json", judgeVerdict: "./judge-verdict.json", out: "./act.json", ledgerOut: "./enriched.json" },
    { repoRoot: tmpDir, ...stubDeferralDeps().deps },
  );
  assert.equal(payload.actCount, 1);
  assert.equal(payload.overridden, undefined);
});

test("judgePassCli reports no overridden field when a draft_gate low act stays act", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-draft-low-"));
  await writeFile(path.join(tmpDir, "ledger.json"), JSON.stringify({ overallVerdict: "findings_present", findings: [finding({ severity: "low", summary: "low one" })] }));
  await writeFile(path.join(tmpDir, "judge-verdict.json"), JSON.stringify(verdict({ dispositions: [{ index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "real" }] })));
  const payload = await judgePassCli(
    { repo: "mfittko/dev-loops", pr: "2724", gate: "draft_gate", headSha: HEAD, findingsFile: "./ledger.json", judgeVerdict: "./judge-verdict.json", out: "./act.json", ledgerOut: "./enriched.json" },
    { repoRoot: tmpDir, ...stubDeferralDeps().deps },
  );
  assert.equal(payload.actCount, 1);
  assert.equal(payload.overridden, undefined);
});

test("judgePassCli names a draft round 2 low defer that floors to reject as overridden", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-draft-r2-defer-"));
  const priorHead = "1".repeat(40);
  const priorDir = path.join(tmpDir, "tmp", "gate-findings", "mfittko-dev-loops", "pr-2724");
  await mkdir(priorDir, { recursive: true });
  await writeFile(path.join(priorDir, `draft_gate-${priorHead}.json`), JSON.stringify({
    repo: "mfittko/dev-loops", pr: 2724, gate: "draft_gate", headSha: priorHead, verdict: "findings_present", loggedAt: "2026-11-01T00:00:00.000Z", findings: [finding({ severity: "medium", summary: "prior one" })],
  }), "utf8");
  // The seeded heads are no commits here, so the round count still probes git for a base merge; the context artifact only supplies the PR base for that probe.
  const contextTmpRoot = path.join(tmpDir, "ctx");
  const ctx = path.resolve(contextTmpRoot, buildGateContextPath({ repo: "mfittko/dev-loops", pr: 2724, gate: "draft_gate", headSha: HEAD, tmpRoot: contextTmpRoot }));
  await mkdir(path.dirname(ctx), { recursive: true });
  await writeFile(ctx, JSON.stringify({ baseFreshness: { base: "main" } }), "utf8");
  await writeFile(path.join(tmpDir, "ledger.json"), JSON.stringify({ overallVerdict: "findings_present", findings: [finding({ severity: "low", summary: "low one" })] }));
  await writeFile(path.join(tmpDir, "judge-verdict.json"), JSON.stringify(verdict({ dispositions: [{ index: 0, disposition: "defer", title: "t", detail: "d", fix: "f", reason: "r", rationale: "tempting to fix", followUpDraft: { title: "t", body: "b" } }] })));
  const payload = await judgePassCli(
    { repo: "mfittko/dev-loops", pr: "2724", gate: "draft_gate", headSha: HEAD, findingsFile: "./ledger.json", judgeVerdict: "./judge-verdict.json", out: "./act.json", ledgerOut: "./enriched.json", contextTmpRoot },
    { repoRoot: tmpDir, ...stubDeferralDeps().deps },
  );
  assert.equal(payload.actCount, 0);
  assert.equal(payload.overridden.length, 1);
  assert.equal(payload.overridden[0].index, 0);
  assert.equal(payload.overridden[0].judged, "defer");
  assert.equal(payload.overridden[0].applied, "reject");
  assert.match(payload.overridden[0].reason, /^low_floor /);
});

test("judgePassCli at pre_approval_gate keeps every member of a mixed low+nit cluster act when the only deferral target is the PR itself (ADR 4083)", async () => {
  const low = finding({ severity: "low", summary: "low member", clusterId: 0 });
  const nit = finding({ severity: "nit", summary: "nit member", clusterId: 0 });
  const { enriched } = await runDeferRound({
    findings: [low, nit],
    dispositions: [{ index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "real defect" }],
    deps: stubDeferralDeps().deps, pr: "2724", gate: "pre_approval_gate",
  });
  assert.deepEqual(enriched.findings.map((f) => f.judgeDisposition), ["act", "act"]);
});

test("pre_approval_gate: failOpen low stays a medium act, mixed medium and low keeps both as act, a question stays open", () => {
  const failOpen = runJudgePass([PR2945_ROUND5_LOW], pre2945Verdict({ failOpen: true }), HEAD, { pastCap: true });
  assert.deepEqual(failOpen.act.map((f) => f.severity), ["medium"]);
  const mixed = runJudgePass([{ ...PR2945_ROUND5_LOW, severity: "medium", clusterId: 0 }, { ...PR2945_ROUND5_LOW, clusterId: 1, summary: "other" }], {
    ...pre2945Verdict(), dispositions: [0, 1].map((index) => ({ ...pre2945Verdict().dispositions[0], index })),
  }, HEAD, { pastCap: true });
  assert.deepEqual(mixed.enriched.map((f) => [f.severity, f.judgeDisposition]), [["medium", "act"], ["low", "act"]]);
  const question = runJudgePass([{ ...PR2945_ROUND5_LOW, severity: "question" }], pre2945Verdict(), HEAD, { pastCap: true });
  assert.equal(question.act.length, 0);
  assert.equal(question.enriched[0].judgeDisposition, "defer");
});

test("issue 3723: judgePassCli returns questions[] for a question disposed defer and omits it when there is none", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-questions-"));
  const act = (index) => ({ index, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "real" });
  const run = async (findings, dispositions) => {
    await writeFile(path.join(tmpDir, "ledger.json"), JSON.stringify({ overallVerdict: "findings_present", findings }));
    await writeFile(path.join(tmpDir, "judge-verdict.json"), JSON.stringify(verdict({ dispositions })));
    return judgePassCli(
      { repo: "mfittko/dev-loops", pr: "3723", gate: "draft_gate", headSha: HEAD, findingsFile: "./ledger.json", judgeVerdict: "./judge-verdict.json", out: "./act.json" },
      { repoRoot: tmpDir, ...stubDeferralDeps({ closing: [99] }).deps },
    );
  };
  const withQuestion = await run([finding({ severity: "question", summary: "why this shape", clusterId: 0 }), finding({ severity: "medium", summary: "med one", clusterId: 1 })], [act(0), act(1)]);
  assert.equal(withQuestion.actCount, 1);
  assert.equal(withQuestion.questions.length, 1);
  assert.equal(withQuestion.questions[0].summary, "why this shape");
  assert.match(withQuestion.questions[0].fingerprint, /^[0-9a-f]{16}$/);
  const onlyMedium = await run([finding({ severity: "medium", summary: "med one", clusterId: 0 })], [act(0)]);
  assert.equal("questions" in onlyMedium, false);
});

test("issue 3723: questionsForHandback lists a judge-deferred question once, including an operator_defer entry", () => {
  const q = (over) => ({ severity: "question", judgeDisposition: "defer", summary: "why", fingerprint: "aaaaaaaaaaaaaaaa", ...over });
  assert.deepEqual(questionsForHandback([q({}), q({}), q({ fingerprint: "bbbbbbbbbbbbbbbb", judgeReason: "operator_defer (the operator deferred this finding in an earlier round): fp-old" }), q({ judgeDisposition: "act", fingerprint: "cccccccccccccccc" }), q({ severity: "medium", fingerprint: "dddddddddddddddd" })]),
    [{ fingerprint: "aaaaaaaaaaaaaaaa", summary: "why" }, { fingerprint: "bbbbbbbbbbbbbbbb", summary: "why" }]);
});

async function clusterVerdictRun(indexes, overrides = {}) {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-spec-cluster-"));
  const { specDigest, contentDigest, criterionIds } = await specDigests();
  const dispositions = [0].map((index) => ({ index, disposition: "reject", title: "t", detail: "d", fix: "f", reason: "r", rationale: "out" }));
  await writeFile(path.join(tmpDir, "ledger.json"), JSON.stringify({ overallVerdict: "findings_present", findings: [finding({ clusterId: 0 }), finding({ clusterId: 0 })] }));
  await writeFile(path.join(tmpDir, "judge-verdict.json"), JSON.stringify(verdict({ dispositions })));
  await writeFile(path.join(tmpDir, "spec.json"), JSON.stringify(SPEC_FIXTURE));
  await writeFile(path.join(tmpDir, "spec-authority.json"), JSON.stringify({ specDigest, headSha: HEAD, contentDigest, decisions: indexes.map((index) => (
    { index, outcome: "valid_compliant", specDigest, headSha: HEAD, contentDigest, checkedCriteria: criterionIds, rationale: "ok", authorizedRemediation: "x", defectClass: "c", siteQuery: "q", ...(overrides[index] ?? {}) }
  )) }));
  return judgePassCli(...specAuthorityArgs(tmpDir, contentDigest));
}

test("judgePassCli keeps the cluster-conflict code in the refusal message", async () => {
  await assert.rejects(
    clusterVerdictRun([0, 1], { 1: { outcome: "spec_cannot_decide" } }),
    (e) => /\[spec_authority_cluster_conflict\]/.test(e.message) && e.code === "spec_authority_cluster_conflict",
  );
});

test("judgePassCli keeps the uncovered-finding code in the refusal message", async () => {
  await assert.rejects(
    clusterVerdictRun([]),
    (e) => /\[spec_authority_uncovered_finding\]/.test(e.message) && e.code === "spec_authority_uncovered_finding",
  );
});

const actFix = (judgeFix, over = {}) => ({ ...finding(), judgeDisposition: "act", judgeFix, ...over });
const coercedBy = (judgeFix, issues = [10, 2883], over = {}) => {
  const f = actFix(judgeFix, over);
  return rejectClosingRefRemoval([f], issues) === 1 && f.judgeDisposition === "reject";
};

test("a judge act that swaps Closes for Refs on a slice PR is coerced to reject naming closing_ref_kept", () => {
  const closesToRefs = actFix("Replace `Closes #10` with `Refs #10` in the PR body.", { summary: "AC unmet" });
  const realFix = actFix("Guard the null branch.", { summary: "bug" });
  assert.equal(rejectClosingRefRemoval([closesToRefs, realFix], [10]), 1);
  assert.equal(closesToRefs.judgeDisposition, "reject");
  assert.equal(closesToRefs.judgeReason, "closing_ref_kept: the remedy removes the PR's only closing reference to the issue a Non-goals reopen line names.");
  assert.equal(realFix.judgeDisposition, "act");
  const noReopen = actFix("Replace `Closes #10` with `Refs #10`.");
  assert.equal(rejectClosingRefRemoval([noReopen], []), 0);
  assert.equal(noReopen.judgeDisposition, "act");
});

test("hasReopenLine accepts every reopen inflection with an issue number and rejects the rest", () => {
  for (const line of [
    "Reopen #2883 on merge: slices 2+ remain",
    "AC1 ... are out of scope for this slice; 2971 is reopened after merge for slice 2.",
    "Reopen issue #10 after the merge",
    "Reopening 2883 on merge",
    "Reopens #10 after the merge",
    "#10 is reopened after the merge",
    "Reopen [#10](https://github.com/o/r/issues/10) after the merge",
    "Re-open 2883 after the merge",
  ]) assert.equal(hasReopenLine([line]), true, line);
  for (const line of [
    "Cannot reopen #10","Do not reopen the old design decision.", "no build changes", "Reopen the discussion in a later slice", "Do not reopen the ADR 0123 decision.", "Do not reopen #500.", "Reopen ADR 0123 later"]) assert.equal(hasReopenLine([line]), false, line);
  assert.equal(hasReopenLine(undefined), false);
});

test("removesClosingRef accepts every Closes-to-Refs phrasing and rejects the rest", () => {
  for (const fix of [
    "Replace `Closes #10` with `Refs #10` in the PR body.",
    "Use `Refs 10` instead of `Closes 10`.",
    "Change `Closes 10` -> `Refs 10`.",
    "Closes 10 → Refs 10",
    "Swap Closes 10 for Refs 10",
    "Remove the `Closes 10` line; a slice PR must not close its parent.",
    "Drop `Closes 10`; the body should say `Refs 10`.",
    "Use `Refs 2883` instead of `Closes 2883`",
    "Change `Closes 10` to `Refs 10`",
    "Replace Closes #10 with Refs #10 to keep the parent issue open.",
    "Remove the Closes 10 line, because a slice PR must not close its parent.",
    "Remove the closes #10 line",
    "Keep the AC table and replace `Closes 10` with `Refs 10`.",
    "Never mind the nit, change Closes 10 to Refs 10",
    "Closes 10 becomes Refs 10",
    "To keep the parent open, replace Closes 10 with Refs 10",
    "Change `Closes` to `Refs` in the PR body.",
    "Replace Closes owner/repo#10 with Refs owner/repo#10",
    "Replace Closes https://github.com/o/r/issues/10 with Refs https://github.com/o/r/issues/10",
    "Remove \"Closes 10\" from the PR body.",
    "Remove 'Closes 10' from the PR body.",
    "Use Refs 10 rather than Closes 10.",
    "Say Refs 10, not Closes 10.",
    "Remove the closing reference Closes 10.",
    "Rewrite the footer so it says Refs 10 and drops Closes 10.",
    "The fix removes the Closes 10 line.",
    "Change Closes #2883 to Refs.",
    "Change Closes #2883 to a Refs reference.",
    "Replace Closes with Refs #2883.",
    "Fixes #2883 should become Refs #2883.",
  ]) assert.equal(coercedBy(fix), true, fix);
  for (const fix of [
    "Do not remove the Closes #10 line.",
    "Do not remove \"Closes 10\".",
    "Use Closes 10 rather than Refs 10.",
    "Remove the stale refs 10 line and keep Closes 10.",
    "Removed the unused import; Closes 10 stays.",
    "The previous fix removed Closes #10; restore it.",
    "Removing Closes #10 would orphan the issue, so keep it.",
    "Never change Closes 10 to Refs 10.",
    "Do not change Closes to Refs.",
    "Replace Closes owner/repo#10 with Refs owner/repo#11",
    "Change `Refs` to `Closes` in the PR body.",
    "Replace `Refs #10` with `Closes #10`.",
    "Keep Closes 10; add a pointer to the parent via Refs 5",
    "This fixes 2905 by adding the null guard; refs 2883 for context.",
    "Fixes 10 by adding a guard; refs 11 for context",
    "Move the Closes 10 check into the helper",
    "Guard the null branch.",
    "Resolve the path relative to the base ref",
    "Fix the parser to handle refs",
    "Remove the fixed sleep",
    "Keep Closes #10; do not change it to Refs #10.",
    "Tick AC3; do not remove the Closes #10 line.",
    "Change Closes #999 to Refs.",
    "Replace Closes with Refs #999.",
  ]) assert.equal(coercedBy(fix), false, fix);
  assert.equal(coercedBy("Replace `Refs #10` with `Closes #10`.", [10]), false);
  assert.equal(coercedBy("Replace `Closes #10` with `Refs #10`.", []), false);
});

test("the coercion reads only judgeFix, so cluster members with one judgeFix share one disposition", () => {
  const recommendation = "replace Closes 10 with Refs 10";
  const members = [actFix("Tick the AC box"), actFix("Tick the AC box", { recommendation })];
  assert.equal(rejectClosingRefRemoval(members, [10]), 0);
  assert.deepEqual(members.map((m) => m.judgeDisposition), ["act", "act"]);
  const dropped = actFix("Add the missing AC test", { recommendation: "Change `Closes 10` to `Refs 10`" });
  assert.equal(rejectClosingRefRemoval([dropped], [10]), 0);
  const shared = [actFix("Replace Closes #10 with Refs #10"), actFix("Replace Closes #10 with Refs #10", { recommendation })];
  assert.equal(rejectClosingRefRemoval(shared, [10]), 2);
});

test("the coercion scopes to the reopened issue and the PR's only closing reference", () => {
  // Accepted: a removal of the reopened issue's reference, number-less or numbered.
  assert.equal(coercedBy("Replace Closes 10 with Refs 10", [10]), true);
  assert.equal(coercedBy("Remove the Closes #10 line.", [10]), true);
  assert.equal(coercedBy("Change `Closes` to `Refs` in the PR body.", [2883]), true);
  // Rejected: a removal that names another issue number.
  assert.equal(coercedBy("Remove the `Closes 99` line; 99 is unrelated to this PR.", [10]), false);
  assert.equal(coercedBy("Replace Closes 11 with Refs 11", [10]), false);
  assert.equal(coercedBy("Replace Closes 2883 with Refs 2883 and keep Closes 2990", [2990]), false);
  assert.equal(rejectClosingRefRemoval([actFix("Replace Closes 10 with Refs 10")], undefined), 0);
});

test("sliceLinkageIssues arms only for exactly one closing reference that a reopen line names", () => {
  const body = (closing, reopen) => `${closing}\n\n## Non-goals\n\n- ${reopen}\n`;
  assert.deepEqual(sliceLinkageIssues([], body("Closes #10", "Reopen #10 on merge")), [10]);
  assert.deepEqual(sliceLinkageIssues(["Reopen #10 on merge"], "Closes #10\n"), [10]);
  assert.deepEqual(sliceLinkageIssues([], body("Closes #10\nCloses #99", "Reopen #10 on merge")), []);
  assert.deepEqual(sliceLinkageIssues([], body("Closes #2883\nCloses #2990", "Reopen #2883 on merge")), []);
  assert.deepEqual(sliceLinkageIssues([], body("Closes #10", "Reopen #12 later")), []);
  assert.deepEqual(sliceLinkageIssues([], body("Refs #10", "Reopen #10 on merge")), []);
  // A closing reference keys on repository and number: a same-number reference in another repository is a second reference, a lone foreign one is not local.
  assert.deepEqual(sliceLinkageIssues([], body("Closes #10\nCloses acme/lib#10", "Reopen #10 on merge"), "o/r"), []);
  assert.deepEqual(sliceLinkageIssues([], body("Closes other/repo#2883", "Reopen #2883 on merge"), "o/r"), []);
  assert.deepEqual(sliceLinkageIssues([], body("Closes #10\nCloses o/r#10", "Reopen #10 on merge"), "o/r"), [10]);
  // Inline code spans and fenced blocks do not close an issue on GitHub, so an example reference is not a second one.
  assert.deepEqual(sliceLinkageIssues([], body("Closes #10\nUse `Closes #99` as an example.", "Reopen #10 on merge")), [10]);
  assert.deepEqual(sliceLinkageIssues([], body("Closes #10\n```\nCloses #99\n```", "Reopen #10 on merge")), [10]);
});

async function sliceRound(tmpDir, { specNonGoals, prBody, specText }) {
  const spec = { ...SPEC_FIXTURE, nonGoals: specNonGoals };
  const { computeSpecDigest, computeContentDigest, specCriterionIds } = await import("@dev-loops/core/loop/spec-authority");
  const specDigest = computeSpecDigest(spec);
  const contentDigest = computeContentDigest("reviewed-impl");
  const criterionIds = specCriterionIds(spec);
  await writeFile(path.join(tmpDir, "ledger.json"), JSON.stringify({ overallVerdict: "findings_present", findings: [finding()] }));
  await writeFile(path.join(tmpDir, "judge-verdict.json"), JSON.stringify(verdict({ dispositions: [{ index: 0, disposition: "act", title: "t", detail: "d", fix: "Replace `Closes #10` with `Refs #10` in the PR body.", reason: "r", rationale: "in scope" }] })));
  await writeFile(path.join(tmpDir, "spec.json"), specText ?? JSON.stringify(spec));
  await writeFile(path.join(tmpDir, "spec-authority.json"), JSON.stringify({ specDigest, headSha: HEAD, contentDigest, decisions: [{ index: 0, outcome: "valid_compliant", specDigest, headSha: HEAD, contentDigest, checkedCriteria: criterionIds, rationale: "ok", authorizedRemediation: "x", defectClass: "c", siteQuery: "q" }] }));
  if (prBody !== undefined) await writeFile(path.join(tmpDir, "pr-body.md"), prBody);
  const [options, deps] = specAuthorityArgs(tmpDir, contentDigest);
  // The PR body is pinned in the judge work order; judge-pass takes no --pr-body-file.
  return judgePassCli(options, { ...deps, ...(prBody !== undefined ? { pinned: { prBodyFile: "./pr-body.md" } } : {}) });
}

test("judgePassCli coerces a Closes-to-Refs act to reject from the spec Non-goals reopen line and the pinned PR body, and recounts", async () => {
  const payload = await sliceRound(await mkdtemp(path.join(os.tmpdir(), "judge-pass-slice-")), { specNonGoals: ["Reopen #10 after the merge; later slices follow."], prBody: "Closes #10\n" });
  assert.equal(payload.act.length, 0);
  assert.equal(payload.counts.act, 0);
  assert.equal(payload.counts.reject, 1);
});

test("judgePassCli leaves the act when the spec Non-goals reopen line is not backed by a pinned single closing reference", async () => {
  for (const prBody of ["Declared scope.\n", "Closes #10\nCloses #11\n", "Closes #12\n"]) {
    const payload = await sliceRound(await mkdtemp(path.join(os.tmpdir(), "judge-pass-slice-open-")), { specNonGoals: ["Reopen #10 after the merge; later slices follow."], prBody });
    assert.equal(payload.act.length, 1, prBody);
    assert.equal(payload.counts.reject, 0, prBody);
  }
});

test("judgePassCli arms the coercion from the pinned work order sliceLinkage when an issue-derived spec has none and no PR body flag is passed", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-slice-body-"));
  const body = "Closes #10\n\n## Non-goals\n\n- Reopen #10 on merge: slices 2+ remain.\n";
  const payload = await sliceRound(dir, { specNonGoals: ["Do not flatten the decks' voice"], prBody: body });
  assert.equal(payload.act.length, 0);
  assert.equal(payload.counts.reject, 1);
  const kept = await sliceRound(await mkdtemp(path.join(os.tmpdir(), "judge-pass-slice-nobody-")), { specNonGoals: ["Do not flatten the decks' voice"] });
  assert.equal(kept.act.length, 1);
  assert.equal(kept.counts.reject, 0);
});

test("judgePassCli reports a null --spec-file as the typed parse error, not a bare TypeError", async () => {
  await assert.rejects(
    sliceRound(await mkdtemp(path.join(os.tmpdir(), "judge-pass-slice-null-")), { specText: "null" }),
    (e) => !(e instanceof TypeError) && /--spec-file/.test(e.message),
  );
});

// Issue 3080 AC11: a pinned Copilot body finding is a ledger cluster the judge must dispose (the PR 3129 pre_approval_gate shape).
async function copilotBodyRound(tmpDir, { dispositions, clusterIds = [0, 1, 2], overallVerdict = "findings_present", bodySeverity = "medium" }) {
  const findings = clusterIds.map((clusterId, n) => finding({ severity: "medium", summary: `defect ${n}`, recommendation: `fix ${n}`, clusterId }));
  await writeFile(path.join(tmpDir, "ledger.json"), JSON.stringify({ overallVerdict, findings }));
  const derived = copilotBodyJudgePath({ tmpRoot: path.join(tmpDir, "tmp"), repo: "mfittko/dev-loops", pr: 3129, headSha: HEAD });
  await mkdir(path.dirname(derived), { recursive: true });
  await writeFile(derived, JSON.stringify({ angle: "copilot-body", findings: [{ severity: bodySeverity, summary: "Refs list that mixes owner/repo#N and #N drops entries", recommendation: "parse both forms" }] }));
  const disposed = (index) => ({ index, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "in scope" });
  await writeFile(path.join(tmpDir, "judge-verdict.json"), JSON.stringify(verdict({
    scopeDrift: { verdict: "within_scope", rationale: "The Copilot body defect is confirmed here, not in a cluster.", driftedAreas: [] },
    dispositions: dispositions.map(disposed),
  })));
  return derived;
}
const copilotBodyArgs = { repo: "mfittko/dev-loops", pr: "3129", gate: "pre_approval_gate", headSha: HEAD, findingsFile: "./ledger.json", judgeVerdict: "./judge-verdict.json", ledgerOut: "./enriched.json" };

test("judgePassCli refuses a verdict that leaves the pinned Copilot body cluster undisposed and writes no ledger (issue 3080 AC11)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-copilot-body-"));
  try {
    await copilotBodyRound(tmpDir, { dispositions: [0, 1, 2] });
    await assert.rejects(judgePassCli(copilotBodyArgs, { repoRoot: tmpDir }), /does not dispose 1 cluster\(s\) \(clusterIds: 3\)/);
    assert.equal(existsSync(path.join(tmpDir, "enriched.json")), false);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("judgePassCli puts an acted Copilot body cluster in the --ledger-out ledger with its judgeDisposition (issue 3080 AC11)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-copilot-body-act-"));
  try {
    await copilotBodyRound(tmpDir, { dispositions: [0, 1, 2, 3] });
    const payload = await judgePassCli(copilotBodyArgs, { repoRoot: tmpDir });
    assert.equal(payload.ok, true);
    const written = JSON.parse(await readFile(path.join(tmpDir, "enriched.json"), "utf8")).findings;
    const body = written.find((f) => f.angle === "copilot-body");
    assert.equal(body.judgeDisposition, "act");
    assert.equal(body.clusterId, 3);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("judgePassCli raises a clean ledger verdict when an acted Copilot body cluster is blocking (issue 3080)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-copilot-body-clean-"));
  try {
    await copilotBodyRound(tmpDir, { dispositions: [0, 1, 2, 3], overallVerdict: "clean", bodySeverity: "high" });
    await judgePassCli(copilotBodyArgs, { repoRoot: tmpDir });
    assert.equal(JSON.parse(await readFile(path.join(tmpDir, "enriched.json"), "utf8")).overallVerdict, "findings_present");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("withPinnedCopilotBodyCluster refuses a changed pinned file and a plan without copilotBodyClusterId (issue 3080 AC11)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-copilot-body-changed-"));
  try {
    const file = path.join(tmpDir, "body.json");
    const bytes = JSON.stringify({ angle: "copilot-body", findings: [{ severity: "medium", summary: "s", recommendation: "r" }] });
    await writeFile(file, bytes);
    const order = { copilotBodyClusterId: 2, requiredReads: [{ kind: "copilot-body-feedback", path: file, sha256: createHash("sha256").update(bytes).digest("hex") }] };
    const two = [{ clusterId: 0 }, { clusterId: 1 }];
    assert.equal((await withPinnedCopilotBodyCluster(two, order))[2].clusterId, 2);
    await assert.rejects(withPinnedCopilotBodyCluster([...two, { clusterId: 2 }], order), /pinned the Copilot cluster at 2.*re-emit the judge work order/);
    await assert.rejects(withPinnedCopilotBodyCluster(two, { ...order, copilotBodyClusterId: undefined }), /re-emit the judge work order/);
    await writeFile(file, bytes.replace("medium", "low"));
    await assert.rejects(withPinnedCopilotBodyCluster(two, order), /changed since the judge work order pinned it/);
    assert.deepEqual(await withPinnedCopilotBodyCluster([1], { requiredReads: [] }), [1], "no pinned read leaves the findings unchanged");
    await rm(file);
    await assert.rejects(withPinnedCopilotBodyCluster(two, order), /body\.json is gone; re-emit the judge work order/);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("judgePassCli disposes the Copilot body cluster after a two-member cluster (issue 3080 representativeIndex shape)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-copilot-body-multi-"));
  try {
    await copilotBodyRound(tmpDir, { dispositions: [0, 2], clusterIds: [0, 0] });
    const payload = await judgePassCli(copilotBodyArgs, { repoRoot: tmpDir });
    assert.equal(payload.ok, true);
    const body = JSON.parse(await readFile(path.join(tmpDir, "enriched.json"), "utf8")).findings.find((f) => f.angle === "copilot-body");
    assert.equal(body.clusterId, 2);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("judgePassCli accepts a spec-authority verdict that also decides the pinned Copilot body cluster (issue 3148)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-copilot-body-spec-"));
  try {
    await copilotBodyRound(tmpDir, { dispositions: [0, 1], clusterIds: [0] });
    const { specDigest, contentDigest, criterionIds } = await specDigests();
    await writeFile(path.join(tmpDir, "spec.json"), JSON.stringify(SPEC_FIXTURE));
    const decide = (index) => ({ index, outcome: "valid_compliant", specDigest, headSha: HEAD, contentDigest, checkedCriteria: criterionIds, rationale: "valid and compliant", authorizedRemediation: "fix it", defectClass: "c", siteQuery: "q" });
    // Spec-authority covers the findings read only (index 0); the judge also keyed index 1, the pinned Copilot cluster.
    await writeFile(path.join(tmpDir, "spec-authority.json"), JSON.stringify({ specDigest, headSha: HEAD, contentDigest, decisions: [decide(0), decide(1)] }));
    const payload = await judgePassCli({ ...copilotBodyArgs, specFile: "./spec.json", contentDigest, specAuthorityVerdict: "./spec-authority.json" }, { repoRoot: tmpDir });
    assert.equal(payload.ok, true);
    assert.equal(payload.specAuthority.outcomeCounts.valid_compliant, 1);
    const written = JSON.parse(await readFile(path.join(tmpDir, "enriched.json"), "utf8")).findings;
    assert.equal(written.find((f) => f.angle === "copilot-body").judgeDisposition, "act");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("judgePassCli seals --ledger-out, stamps judgeExecution and replaces a stale pair", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "judge-pass-ledger-out-seal-"));
  try {
    await writeFile(path.join(tmpDir, "ledger.json"), JSON.stringify(ledger(finding())), "utf8");
    const sources = await seedJudgeSources(tmpDir, { repo: "owner/repo", pr: 7, gate: "draft_gate", headSha: HEAD, findingsFile: "ledger.json" });
    const { plan, receiptTmpRoot } = await deliverJudge(tmpDir, sources);
    const judgeVerdict = plan.workOrder.outputRefs[0];
    await writeVerdictAfterPull(judgeVerdict, Buffer.from(JSON.stringify(verdict())));
    const ledgerOut = path.join(tmpDir, "enriched.json");
    await writeFile(ledgerOut, "stale bytes", "utf8");
    await writeFile(`${ledgerOut}.seal`, "stale seal", "utf8");
    await judgePassCliRaw({ repo: "owner/repo", pr: "7", gate: "draft_gate", headSha: HEAD, findingsFile: "ledger.json", judgePlan: plan.planPath, judgeVerdict, ledgerOut }, { repoRoot: tmpDir, receiptTmpRoot });
    const record = JSON.parse(await readSealed(ledgerOut, { requireSeal: true }));
    assert.match(record.judgeExecution, /^j\d+-[0-9a-f]+$/);
    assert.equal(record.judgeExecution, path.basename(path.dirname(judgeVerdict)));
    assert.equal(record.findings[0].judgeDisposition, "act");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("a listed high whose angle did not run reaches the act list and the accepted findings log beside a clean reviewer", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "judge-pass-open-before-merge-")));
  try {
    const repo = "o/r";
    const pr = 7;
    const gate = "draft_gate";
    const tmpRoot = path.join(root, "tmp");
    // The one reviewer covers `coverage` only, so no shipped angle is mandatory here.
    await writeFile(path.join(root, ".devloops"), "version: 1\ngates:\n  draft:\n    angles:\n      - { name: pr-description, enabled: false }\n      - { name: holistic, enabled: false }\n");
    const unit = { scope: "draft-gate-coverage", angles: ["coverage"], group: null, promptPath: "tmp/x", workOrderRef: `review:o/r#7:${gate}:${HEAD}:draft-gate-coverage`, workOrderDigest: "sha256:d", executionIdentity: "r1-ab-u0" };
    const planPath = buildGateEmitPlanPath({ repo, pr, gate, headSha: HEAD, tmpRoot });
    await writeJson(planPath, { ok: true, gate, headSha: HEAD, repo, pr: "7", count: 1, maxConcurrent: 4, units: [unit] });
    const item = { angle: "correctness", severity: "high", summary: "lost act item", file: "a.mjs", line: 3, recommendation: null, failingCase: null, defectKey: null, failOpen: false };
    await writeJson(buildGateContextPath({ repo, pr, gate, headSha: HEAD, tmpRoot }), { scope: { openBeforeMerge: { fromHead: "a".repeat(40), items: [item] } } });
    const receipt = { role: "review", workOrderRef: unit.workOrderRef, workOrderDigest: unit.workOrderDigest, executionIdentity: unit.executionIdentity, templateDigest: "sha256:template", pulledAt: new Date(Date.now() - 60_000).toISOString() };
    for (const file of [pullReceiptPath(tmpRoot, unit.workOrderRef, unit.executionIdentity), templateReceiptPath(tmpRoot, unit.workOrderRef, unit.executionIdentity)]) {
      await writeJson(file, receipt);
      await utimes(file, new Date(receipt.pulledAt), new Date(receipt.pulledAt));
    }
    const prefix = "## Invariant prefix\n";
    const contextDir = path.dirname(buildGateContextPath({ repo, pr, gate, headSha: HEAD, tmpRoot }));
    const prefixPath = path.join(contextDir, `${gate}-${HEAD}.briefing-prefix.txt`);
    await writeFile(prefixPath, prefix);
    const leading = `${prefix}## Angle: coverage\n`;
    await writeFile(dispatchPromptLayoutRecordPath(tmpRoot, unit.scope, HEAD), JSON.stringify({ scope: unit.scope, headSha: HEAD, prefixPath, leading, promptContentHash: sha256Hex(leading), compactReference: { workOrderRef: unit.workOrderRef, workOrderDigest: unit.workOrderDigest, executionIdentity: unit.executionIdentity } }));
    await writeFile(path.join(contextDir, `${gate}-${HEAD}.dispatch-prompt-${unit.scope}.txt`), leading);
    const reviewsDir = buildGateReviewsDir({ repo, pr, gate, headSha: HEAD, tmpRoot });
    await writeJson(path.join(reviewsDir, "coverage.json"), { angle: "coverage", verdict: "clean", findings: [], headSha: HEAD, executionIdentity: unit.executionIdentity });

    const fanin = await consolidateGateFanin({ findingsDir: reviewsDir, emitPlan: planPath, gate, headSha: HEAD, tmpRoot, receiptTmpRoot: tmpRoot, repoRoot: root, ledgerOut: path.join(root, "ledger.json") });
    assert.equal(fanin.overallVerdict, "findings_present");
    assert.equal(fanin.severityCounts.high, 1);
    assert.equal(fanin.findingsJson.find((a) => a.angle === "correctness").findings.length, 1);
    assert.equal(JSON.parse(await readFile(path.join(root, "ledger.json"), "utf8")).provenance.perAngle.some((a) => a.angle === "correctness"), false);

    await writeFile(path.join(root, "judge-verdict.json"), JSON.stringify(verdict()));
    const judged = await judgePassCli({ repo, pr: "7", gate, headSha: HEAD, findingsFile: "./ledger.json", judgeVerdict: "./judge-verdict.json", out: "./act.json", ledgerOut: "./enriched.json" }, { repoRoot: root, ...stubDeferralDeps().deps });
    assert.equal(judged.ok, true);
    assert.equal(JSON.parse(await readFile(path.join(root, "act.json"), "utf8")).length, 1);

    const judgeDir = buildGateArtifactPath({ repo, pr, gate, headSha: HEAD, tmpRoot, dir: "gate-judge" });
    const [execution] = (await readdir(judgeDir)).filter((name) => /^j\d+-[0-9a-f]+$/.test(name));
    const written = await writeGateFindingsLog({ repo, pr, gate, headSha: HEAD, findingsFile: path.join(root, "enriched.json"), judgeVerdict: path.join(judgeDir, execution, "judge-verdict.json"), tmpRoot }, { repoRoot: root });
    const log = JSON.parse(await readFile(written.path, "utf8"));
    assert.equal(log.verdict, "findings_present");
    assert.deepEqual(log.findings.map((f) => [f.summary, f.judgeDisposition]), [["lost act item", "act"]]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
