import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, realpath, rm,symlink, utimes, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, test } from "bun:test";
import { createHash } from "node:crypto";
import { readSealed } from "../../scripts/github/_gate-artifact-seal.mjs";

import {
  consolidateGateFanin as consolidateGateFaninAt,
  deriveFaninProvenance,
  detectMisplacedFindingsDiagnostic,
  fitsRenderBudget,
  parseConsolidateFaninCliArgs,
} from "../../scripts/loop/consolidate-fanin.mjs";
import { execFileSync } from "node:child_process";
import { loadDevLoopConfig } from "@dev-loops/core/config";
import { buildGateContextPath, buildGateEmitPlanPath, buildGateFaninLedgerPath, buildGateReviewsDir, parseWriteGateContextCliArgs, resolveFanoutDispatch, writeGateContext } from "../../scripts/github/write-gate-context.mjs";
import { buildLogPath } from "../../scripts/github/_gate-artifact-paths.mjs";
import { retireGateRound } from "../../scripts/github/retire-gate-round.mjs";
import { writeGateFindingsLog } from "../../scripts/github/write-gate-findings-log.mjs";
import { normalizeStructuredFindings, renderGateReviewCommentBody } from "../../scripts/github/upsert-checkpoint-verdict.mjs";
import { checkFanoutAngleCoverage } from "@dev-loops/core/loop/gate-fanin";
import { guardCommentBodyNoIssuePrIds } from "@dev-loops/core/github/comment-id-guard";
import { buildCacheTelemetryEvidence } from "@dev-loops/core/loop/cache-telemetry-evidence";
import { buildReviewDispatchPlan, CACHE_BOUNDARY_AFTER_SHARED_PREFIX, renderBriefingPointerLine, sha256Hex } from "@dev-loops/core/loop/review-dispatch-plan";
import { dispatchPromptLayoutRecordPath } from "../../scripts/github/record-dispatch-prompt-layout.mjs";
import { pullReceiptPath, templateReceiptPath } from "../../scripts/github/_work-order-protocol.mjs";
import { writeJson } from "@dev-loops/core/loop/phase-files";
import { addLocalOrigin, initGitFixture, runNode, withTempDir } from "../_helpers.mjs";

// #1592: several fixtures below deliberately keep pre-rename severity
// spellings ("must-fix"/"worth-fixing-now"/"nice-to-have") as INPUT — this is
// intentional backward-compat coverage (normalizeSeverity normalizes them on
// read), not stale fixture drift; do not mass-rewrite them to the canonical
// spelling.

// Drive the REAL renderer upsert-checkpoint-verdict.mjs itself uses — the
// structured findings sub-block is what enforcePostedCommentLimit bounds at
// 2000 chars (and throws above), not the whole comment body (which also
// carries the header/digest/next-action text and is always > 2000 chars for
// a wide round). "renders" therefore means "does not throw", matching this
// file's own pre-existing convention (see the "large fan-ins are budgeted…"
// test below).
function assertRendersWithoutThrowing(findingsJson) {
  const body = renderGateReviewCommentBody({
    gate: "draft_gate",
    headSha: "0123456789abcdef0123456789abcdef01234567",
    verdict: "findings_present",
    findingsSummary: "digest",
    nextAction: "fix",
    blockCleanOnFindingSeverities: ["must-fix"],
    structuredFindings: findingsJson,
  });
  assert.ok(typeof body === "string" && body.length > 0);
}

// Shared wide-angle fixture: `angleCount` angles, each carrying
// `findingsPerAngle` findings whose summary is padded well past the
// render-budget shrink floor — used by every test below that needs a round
// large enough to force some degree of budget degradation. The exact
// generated shape (padding length, filename pattern) is calibrated against
// the real renderer (see fitsRenderBudget); retune HERE (once) if the
// marker/renderer text changes, rather than in each call site.
function wideAngleFiles({ angleCount, findingsPerAngle = 30, severity = "worth-fixing-now" }) {
  const files = {};
  for (let i = 0; i < angleCount; i++) {
    files[`angle-${i}.json`] = {
      angle: `angle-${i}`,
      verdict: "findings_present",
      findings: Array.from({ length: findingsPerAngle }, (_, j) => ({
        severity,
        summary: `finding ${i}-${j} ${"z".repeat(150)}`,
        file: `src/f${i}.mjs`,
        line: j + 1,
      })),
    };
  }
  return files;
}

// Default repoRoot for every call: a temp dir with a minimal .devloops, so no test reads the checkout's .devloops.
const defaultRepoRoot = await mkdtemp(path.join(os.tmpdir(), "consolidate-fanin-default-root-"));
await writeFile(path.join(defaultRepoRoot, ".devloops"), "version: 1\n", "utf8");
afterAll(() => rm(defaultRepoRoot, { recursive: true, force: true }));
const consolidateGateFanin = (options) => consolidateGateFaninAt({ repoRoot: defaultRepoRoot, ...options });

async function withFindingsDir(files, fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "consolidate-fanin-"));
  try {
    for (const [name, content] of Object.entries(files)) {
      // Object fixtures carry the stamp of matchingEmitPlan()'s unit; a fixture that sets its own key keeps it.
      await writeFile(path.join(dir, name), typeof content === "string" ? content : JSON.stringify({ executionIdentity: "r1-ab-u0", ...content }), "utf8");
    }
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// CLI arg parsing
// ---------------------------------------------------------------------------

test("parseConsolidateFaninCliArgs parses required + optional args", () => {
  const result = parseConsolidateFaninCliArgs([
    "--findings-dir", "/tmp/x",
    "--gate", "draft_gate",
    "--out", "/tmp/out.json",
    "--ledger-out", "/tmp/ledger.json",
    "--pr-checklist", "clean",
  ]);
  assert.equal(result.findingsDir, "/tmp/x");
  assert.equal(result.gate, "draft_gate");
  assert.equal(result.out, "/tmp/out.json");
  assert.equal(result.ledgerOut, "/tmp/ledger.json");
  assert.equal(result.prChecklist, "clean");
});

test("parseConsolidateFaninCliArgs accepts --cache-telemetry path", () => {
  const result = parseConsolidateFaninCliArgs(["--findings-dir", "/tmp/x", "--cache-telemetry", "/tmp/cache-telemetry.json"]);
  assert.equal(result.cacheTelemetry, "/tmp/cache-telemetry.json");
});

test("parseConsolidateFaninCliArgs rejects missing or blank --cache-telemetry path", () => {
  assert.throws(
    () => parseConsolidateFaninCliArgs(["--findings-dir", "/tmp/x", "--cache-telemetry"]),
    /Missing value for --cache-telemetry/,
  );
  assert.throws(
    () => parseConsolidateFaninCliArgs(["--findings-dir", "/tmp/x", "--cache-telemetry", "   "]),
    /--cache-telemetry requires a non-empty path/,
  );
});

test("parseConsolidateFaninCliArgs rejects a whitespace-only --ledger-out value", () => {
  assert.throws(
    () => parseConsolidateFaninCliArgs(["--findings-dir", "/tmp/x", "--ledger-out", "   "]),
    /non-empty path/,
  );
});

// --out and --ledger-out must never resolve to the same path: the withheld
// tier writes --ledger-out first, then rm()s --out, so an identical path
// would delete the ledger it just wrote while still returning ok:true — a
// success envelope over zero durable evidence, the exact class of failure
// this CLI exists to eliminate. Compared as RESOLVED paths, not raw strings,
// so "./out.json" vs "out.json" is caught too.
test("parseConsolidateFaninCliArgs rejects --out and --ledger-out resolving to the same path (#1513)", () => {
  assert.throws(
    () => parseConsolidateFaninCliArgs(["--findings-dir", "/tmp/x", "--out", "/tmp/same.json", "--ledger-out", "/tmp/same.json"]),
    /--out and --ledger-out must not resolve to the same path/,
  );
});

test("parseConsolidateFaninCliArgs rejects --out and --ledger-out that resolve to the same path via different spellings (#1513)", () => {
  assert.throws(
    () => parseConsolidateFaninCliArgs(["--findings-dir", "/tmp/x", "--out", "/tmp/dir/../same.json", "--ledger-out", "/tmp/same.json"]),
    /--out and --ledger-out must not resolve to the same path/,
  );
});

// --out/--ledger-out must not resolve to a direct TOP-LEVEL sibling of
// --findings-dir's own artifacts: the withheld tier rm()s --out outright
// (deleting a real artifact if it were aliased in), and a .json write
// directly under --findings-dir would be picked up as a per-angle findings
// artifact by the NEXT consolidation of that same directory.
test("parseConsolidateFaninCliArgs rejects --out resolving to a direct top-level sibling inside --findings-dir", () => {
  assert.throws(
    () => parseConsolidateFaninCliArgs(["--findings-dir", "/tmp/x", "--out", "/tmp/x/out.json"]),
    /--out must not resolve to a direct sibling of the artifacts inside --findings-dir/,
  );
});

test("parseConsolidateFaninCliArgs rejects --ledger-out resolving to a direct top-level sibling inside --findings-dir", () => {
  assert.throws(
    () => parseConsolidateFaninCliArgs(["--findings-dir", "/tmp/x", "--ledger-out", "/tmp/x/ledger.json"]),
    /--ledger-out must not resolve to a direct sibling of the artifacts inside --findings-dir/,
  );
});

// A same-named SIBLING directory ("/tmp/x-2") must not be mistaken for a
// path inside "/tmp/x" — the containment check compares the resolved parent
// directory exactly, not a bare string-prefix match.
test("parseConsolidateFaninCliArgs allows --out in a sibling directory that merely shares --findings-dir's name as a prefix", () => {
  assert.doesNotThrow(
    () => parseConsolidateFaninCliArgs(["--findings-dir", "/tmp/x", "--out", "/tmp/x-2/out.json"]),
  );
});

// Artifact discovery only reads TOP-LEVEL *.json entries in --findings-dir
// (never recursive), so a path in a SUBdirectory of --findings-dir can never
// be re-read as a per-angle artifact and must stay allowed — this is exactly
// the shape this module's own tests use for --out/--ledger-out.
test("parseConsolidateFaninCliArgs allows --out/--ledger-out in a subdirectory of --findings-dir", () => {
  assert.doesNotThrow(
    () => parseConsolidateFaninCliArgs(["--findings-dir", "/tmp/x", "--out", "/tmp/x/out/findings.json", "--ledger-out", "/tmp/x/out/ledger.json"]),
  );
});

test("parseConsolidateFaninCliArgs rejects missing --findings-dir", () => {
  assert.throws(() => parseConsolidateFaninCliArgs([]), /findings-dir/);
});

test("parseConsolidateFaninCliArgs rejects invalid --gate", () => {
  assert.throws(
    () => parseConsolidateFaninCliArgs(["--findings-dir", "/tmp/x", "--gate", "bogus_gate"]),
    /draft_gate, pre_approval_gate, review/,
  );
});

// ---------------------------------------------------------------------------
// Happy path
// ---------------------------------------------------------------------------

test("consolidateGateFanin consolidates 3 angle artifacts into the shapes downstream tools accept", async () => {
  await withFindingsDir(
    {
      "scope.json": { angle: "scope", verdict: "clean", findings: [] },
      "dry.json": {
        angle: "dry",
        verdict: "findings_present",
        findings: [{ severity: "must-fix", summary: "bad dry", file: "src/a.mjs", line: 12 }],
      },
      "kiss.json": {
        angle: "kiss",
        verdict: "findings_present",
        findings: [{ severity: "worth-fixing-now", summary: "too clever" }],
      },
    },
    async (dir) => {
      const result = await consolidateGateFanin({ findingsDir: dir, gate: "pre_approval_gate" });
      assert.equal(result.ok, true);
      assert.equal(result.gate, "pre_approval_gate");
      assert.equal(result.overallVerdict, "findings_present");
      assert.deepEqual(
        result.angles.sort((a, b) => a.angle.localeCompare(b.angle)),
        [
          { angle: "dry", verdict: "findings_present", findingCount: 1 },
          { angle: "kiss", verdict: "findings_present", findingCount: 1 },
          { angle: "scope", verdict: "clean", findingCount: 0 },
        ],
      );
      assert.deepEqual(result.severityCounts, { high: 1, medium: 1, low: 0, question: 0, nit: 0 });
      assert.equal(result.findings.length, 2);
      for (const finding of result.findings) {
        assert.ok(typeof finding.angle === "string" && finding.angle.length > 0);
      }

      // Validate the emitted shape against write-gate-findings-log.mjs's actual
      // documented enums/validation by feeding it straight through, end to end.
      const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "consolidate-fanin-ledger-"));
      try {
        const written = await writeGateFindingsLog({
          repo: "owner/repo",
          pr: 1,
          gate: "pre_approval_gate",
          headSha: "abc1234567890abcdef000000000000000000000",
          verdict: result.overallVerdict,
          findings: JSON.stringify(result.findings),
          tmpRoot,
        });
        assert.equal(written.ok, true);
      } finally {
        await rm(tmpRoot, { recursive: true, force: true });
      }
    },
  );
});

// AC2 DoD (#1971): the idempotent single-write guarantee GATE-EXEC-COLLECTABLE-
// DISPATCH already provides — a retried dispatch OVERWRITES its per-angle
// findings artifact at the same deterministic path rather than minting a
// second file — so a retry can never double-count at fan-in. This confirms
// the existing guarantee (no product change): writing an angle's artifact,
// then overwriting the SAME path with a different (retry) result, still
// consolidates to exactly one entry for that angle, carrying the LATEST
// (overwritten) content.
test("consolidateGateFanin: a retry that overwrites the same per-angle artifact path yields exactly one entry for that angle (#1971)", async () => {
  await withFindingsDir(
    {
      "scope.json": {
        angle: "scope",
        verdict: "findings_present",
        findings: [{ severity: "must-fix", summary: "first attempt (pre-429)" }],
      },
    },
    async (dir) => {
      // Simulate the retry: the SAME dispatch unit's artifact path is
      // overwritten in place with the post-retry result — never a second file.
      await writeFile(
        path.join(dir, "scope.json"),
        JSON.stringify({
          angle: "scope",
          verdict: "findings_present",
          findings: [{ severity: "must-fix", summary: "retried attempt (post-429)" }],
        }),
        "utf8",
      );
      const result = await consolidateGateFanin({ findingsDir: dir });
      const scopeEntries = result.angles.filter((a) => a.angle === "scope");
      assert.equal(scopeEntries.length, 1, "no double-count: exactly one entry for the retried angle");
      assert.equal(result.findings.length, 1);
      assert.equal(result.findings[0].summary, "retried attempt (post-429)");
    },
  );
});

// Regression: the under-budget result shape is unchanged by the render-budget
// split — same keys, same values, and critically NO "commentBudgetExceeded"
// field at all (not even `false`) for a round that fits. Asserted against the
// exact literal shape rather than a partial match, so an accidental shape
// change on the unaffected path fails this test.
test("consolidateGateFanin under-budget output is byte-identical to the pre-split shape (no commentBudgetExceeded field)", async () => {
  await withFindingsDir(
    { "scope.json": { angle: "scope", verdict: "findings_present", findings: [{ severity: "must-fix", summary: "x" }] } },
    async (dir) => {
      const result = await consolidateGateFanin({ findingsDir: dir });
      assert.deepEqual(Object.keys(result), ["ok", "angles", "findingsJson", "findings", "severityCounts", "overallVerdict"]);
      assert.equal("commentBudgetExceeded" in result, false);
      assert.deepEqual(result, {
        ok: true,
        angles: [{ angle: "scope", verdict: "findings_present", findingCount: 1 }],
        findingsJson: [{
          angle: "scope",
          verdict: "findings_present",
          findings: [{ severity: "high", summary: "x", disposition: "unjudged" }],
        }],
        findings: [{ severity: "high", angle: "scope", summary: "x", disposition: "unjudged", clusterId: 0 }],
        severityCounts: { high: 1, medium: 0, low: 0, question: 0, nit: 0 },
        overallVerdict: "findings_present",
      });
    },
  );
});

// FIX E + multi-member clusterId wiring: two angles reporting the SAME root
// cause (identical file/line/recommendation) get the SAME clusterId (the
// representative's index), and a third, distinct finding gets its own.
test("consolidateGateFanin: two findings sharing file/line/recommendation get the same clusterId; a distinct one gets its own", async () => {
  const headSha = "abc1234567890abcdef000000000000000000000";
  await withFindingsDir(
    {
      "dry.json": {
        angle: "dry",
        verdict: "findings_present",
        headSha,
        findings: [{ severity: "must-fix", summary: "reported by dry", file: "src/a.mjs", line: 12, recommendation: "guard the null case" }],
      },
      "kiss.json": {
        angle: "kiss",
        verdict: "findings_present",
        headSha,
        findings: [
          { severity: "must-fix", summary: "reported by kiss", file: "src/a.mjs", line: 12, recommendation: "guard the null case" },
          { severity: "must-fix", summary: "unrelated defect", file: "src/b.mjs", line: 3, recommendation: "fix the other thing" },
        ],
      },
    },
    async (dir) => {
      const result = await consolidateGateFanin({ findingsDir: dir, headSha });
      assert.equal(result.findings.length, 3);
      const byAngle = Object.fromEntries(result.findings.map((f) => [`${f.angle}:${f.summary}`, f]));
      const dry = byAngle["dry:reported by dry"];
      const kiss = byAngle["kiss:reported by kiss"];
      const distinct = byAngle["kiss:unrelated defect"];
      assert.ok(dry && kiss && distinct);
      // Same root cause -> same clusterId (the representative's index).
      assert.equal(dry.clusterId, kiss.clusterId);
      // A genuinely distinct finding gets its own clusterId.
      assert.notEqual(distinct.clusterId, dry.clusterId);
    },
  );
});

test("consolidateGateFanin writes --out as the nested findingsJson shape", async () => {
  await withFindingsDir(
    {
      "scope.json": { angle: "scope", verdict: "findings_present", findings: [{ severity: "must-fix", summary: "x" }] },
      "dry.json": { angle: "dry", verdict: "clean", findings: [] },
    },
    async (dir) => {
      const outPath = path.join(dir, "out", "findings.json");
      const result = await consolidateGateFanin({ findingsDir: dir, out: outPath });
      const written = JSON.parse(await readFile(outPath, "utf8"));
      assert.deepEqual(written, result.findingsJson);
      // Clean angles are preserved with an empty findings array, not dropped.
      assert.deepEqual(
        result.findingsJson.find((a) => a.angle === "dry"),
        { angle: "dry", verdict: "clean", findings: [] },
      );
      assert.equal(result.findingsJson.find((a) => a.angle === "scope").findings.length, 1);
    },
  );
});

test("consolidateGateFanin writes --ledger-out as the { overallVerdict, findings } wrapper write-gate-findings-log.mjs/post-gate-findings.mjs accept", async () => {
  await withFindingsDir(
    { "scope.json": { angle: "scope", verdict: "findings_present", findings: [{ severity: "must-fix", summary: "x" }] } },
    async (dir) => {
      const ledgerPath = path.join(dir, "out", "ledger.json");
      const result = await consolidateGateFanin({ findingsDir: dir, ledgerOut: ledgerPath });
      const written = JSON.parse(await readFile(ledgerPath, "utf8"));
      // --ledger-out carries the consolidator's computed overallVerdict
      // alongside the flat findings, so it flows downstream to the durable
      // ledger (and upsert-checkpoint-verdict.mjs's enforcement) without an
      // orchestrator hand-off (#1616).
      // overallVerdictBasis marks the value as the pre-judge severity verdict (#3573).
      assert.deepEqual(written, { overallVerdict: result.overallVerdict, overallVerdictBasis: "severity", findings: result.findings });
      assert.equal("overallVerdictBasis" in result, false, "the stdout result does not carry the key");
      assert.equal(result.findings.length, 1);
    },
  );
});

const VERIFIED_HEAD = "b7".repeat(20);
const STALE_HEAD = "a".repeat(40);

async function consolidateLedger(dir, options) {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "consolidate-fanin-verified-"));
  try {
    const ledgerPath = path.join(dir, "out", "ledger.json");
    await consolidateGateFanin({ findingsDir: dir, ledgerOut: ledgerPath, tmpRoot, ...options });
    return JSON.parse(await readFile(ledgerPath, "utf8"));
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
}

test("consolidateGateFanin writes the deduplicated, trimmed verifiedItems union into --ledger-out", async () => {
  await withFindingsDir(
    {
      "acceptance-criteria.json": { angle: "acceptance-criteria", verdict: "clean", findings: [], headSha: VERIFIED_HEAD, verifiedItems: [" item one ", "item two"] },
      "pr-checklist.json": { angle: "pr-checklist", verdict: "clean", findings: [], headSha: VERIFIED_HEAD, verifiedItems: ["item two", "item three"] },
      "scope.json": { angle: "scope", verdict: "clean", findings: [], headSha: VERIFIED_HEAD },
    },
    async (dir) => {
      const written = await consolidateLedger(dir, { headSha: VERIFIED_HEAD });
      assert.deepEqual(written.verifiedItems, ["item one", "item two", "item three"]);
      // Without --head-sha no artifact is bound to the round head, so none counts.
      assert.equal("verifiedItems" in await consolidateLedger(dir, {}), false);
    },
  );
});

// A pre_approval_gate round whose context holds verifiedItemLabels; `labels` undefined writes a context without the field.
async function withLabelContext(labels, files, fn) {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "consolidate-fanin-labels-"));
  try {
    const round = { repo: "owner/repo", pr: 42, gate: "pre_approval_gate", headSha: VERIFIED_HEAD };
    const contextPath = buildGateContextPath({ ...round, tmpRoot });
    await mkdir(path.dirname(contextPath), { recursive: true });
    await writeFile(contextPath, JSON.stringify(labels === undefined ? { resolvedAngles: [] } : { verifiedItemLabels: labels }), "utf8");
    await withFindingsDir(files, async (dir) => {
      const ledgerOut = path.join(dir, "out", "ledger.json");
      await fn({ options: { ...round, findingsDir: dir, tmpRoot, ledgerOut, out: path.join(dir, "out", "findings.json") }, ledgerOut, dir });
    });
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
}

const mismatchFiles = () => ({
  "acceptance-criteria.json": { angle: "acceptance-criteria", verdict: "clean", findings: [], headSha: VERIFIED_HEAD, verifiedItems: ["AC9", "Checked label"] },
  "pr-checklist.json": { angle: "pr-checklist", verdict: "clean", findings: [], headSha: VERIFIED_HEAD, verifiedItems: ["ac:11", "Open label"] },
});

test("consolidateGateFanin refuses verified_items_mismatch for a row id or ac:<n> entry, lists each angle, names the replacement pass and writes nothing", async () => {
  await withLabelContext(["Checked label", "Open label"], mismatchFiles(), async ({ options, ledgerOut }) => {
    const refusal = await consolidateGateFanin(options).then(() => null, (error) => error);
    assert.deepEqual(refusal?.refusalPayload, {
      ok: false,
      refusal: "verified_items_mismatch",
      error: refusal?.message,
      recovery: `dev-loops-run scripts/github/emit-fanout-dispatch.mjs --repo owner/repo --pr 42 --gate pre_approval_gate --head-sha ${VERIFIED_HEAD} --pending --retry-pending --tmp-root ${options.tmpRoot}`,
      angles: [{ angle: "acceptance-criteria", entries: ["AC9"] }, { angle: "pr-checklist", entries: ["ac:11"] }],
    });
    assert.equal(existsSync(ledgerOut), false);
    assert.equal(existsSync(options.out), false);
  });
});

test("consolidateGateFanin quotes a --tmp-root with a space in the verified_items_mismatch recovery", async () => {
  await withLabelContext(["Checked label", "Open label"], mismatchFiles(), async ({ options }) => {
    const spaced = path.join(options.tmpRoot, "with space", "tmp");
    await mkdir(path.dirname(buildGateContextPath({ ...options, tmpRoot: spaced })), { recursive: true });
    await writeFile(buildGateContextPath({ ...options, tmpRoot: spaced }), JSON.stringify({ verifiedItemLabels: ["Checked label", "Open label"] }), "utf8");
    const refusal = await consolidateGateFanin({ ...options, tmpRoot: spaced }).then(() => null, (error) => error);
    assert.ok(refusal?.refusalPayload?.recovery.endsWith(` --tmp-root '${spaced}'`));
  });
});

test("consolidateGateFanin writes the ledger when every verifiedItems entry is an exact label, a checked one included", async () => {
  const files = {
    "acceptance-criteria.json": { angle: "acceptance-criteria", verdict: "clean", findings: [], headSha: VERIFIED_HEAD, verifiedItems: [" Checked label "] },
    "pr-checklist.json": { angle: "pr-checklist", verdict: "clean", findings: [], headSha: VERIFIED_HEAD, verifiedItems: ["Open label"] },
  };
  await withLabelContext(["Checked label", "Open label"], files, async ({ options, ledgerOut }) => {
    await consolidateGateFanin(options);
    assert.deepEqual(JSON.parse(await readFile(ledgerOut, "utf8")).verifiedItems, ["Checked label", "Open label"]);
  });
});

// ADR 2149: a `review` round whose context holds a known-findings read of earlier items; only the pr-comments angle answers them.
async function withEarlierItems(prCommentsArtifact, fn, { items = [{ threadId: "T1", summary: "First" }, { threadId: "T2", summary: "Second" }, { threadId: "T3", summary: "Third" }, { threadId: "T4", summary: "Fourth" }], context = {} } = {}) {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "consolidate-fanin-earlier-"));
  try {
    const round = { repo: "owner/repo", pr: 44, gate: "review", headSha: VERIFIED_HEAD };
    const itemsPath = path.join(tmpRoot, "known-findings.json");
    await writeFile(itemsPath, JSON.stringify(items), "utf8");
    const contextPath = buildGateContextPath({ ...round, tmpRoot });
    await mkdir(path.dirname(contextPath), { recursive: true });
    await writeFile(contextPath, JSON.stringify({ requiredReads: [{ kind: "known-findings", path: itemsPath }], scope: { followUpRound: { fromHead: "c".repeat(40) } }, ...context }), "utf8");
    const files = { "pr-comments.json": { angle: "pr-comments", verdict: "clean", findings: [], headSha: VERIFIED_HEAD, ...prCommentsArtifact } };
    await withFindingsDir(files, async (dir) => {
      const ledgerOut = path.join(dir, "out", "ledger.json");
      await fn({ options: { ...round, findingsDir: dir, tmpRoot, ledgerOut, out: path.join(dir, "out", "findings.json") }, ledgerOut });
    });
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
}

test("consolidateGateFanin records one priorItems entry per earlier item: a valid answer keeps its status, a missing, invalid or unknown answer leaves not_checked", async () => {
  const priorItems = [
    { id: "T1", status: "addressed", evidence: "fixed in src/a.mjs" },
    { id: "T3", status: "maybe", evidence: "invalid status" },
    { id: "T-unknown", status: "addressed", evidence: "no such item" },
    { id: "T4", status: "not_addressed", evidence: "still open" },
    "not an object",
  ];
  await withEarlierItems({ priorItems }, async ({ options, ledgerOut }) => {
    await consolidateGateFanin(options);
    const ledger = JSON.parse(await readFile(ledgerOut, "utf8"));
    assert.deepEqual(ledger.priorItems, [
      { id: "T1", status: "addressed", evidence: "fixed in src/a.mjs", summary: "First" },
      { id: "T2", status: "not_checked", summary: "Second" },
      { id: "T3", status: "not_checked", summary: "Third" },
      { id: "T4", status: "not_addressed", evidence: "still open", summary: "Fourth" },
    ]);
    assert.equal(ledger.followUpFromHead, "c".repeat(40));
  });
});

test("consolidateGateFanin leaves an addressed answer without nonempty string evidence as not_checked", async () => {
  const priorItems = [{ id: "T1", status: "addressed" }, { id: "T2", status: "addressed", evidence: "   " }, { id: "T3", status: "addressed", evidence: 7 }, { id: "T4", status: "addressed", evidence: "fixed" }];
  await withEarlierItems({ priorItems }, async ({ options, ledgerOut }) => {
    await consolidateGateFanin(options);
    const ledger = JSON.parse(await readFile(ledgerOut, "utf8"));
    assert.deepEqual(ledger.priorItems.map((item) => [item.id, item.status]), [["T1", "not_checked"], ["T2", "not_checked"], ["T3", "not_checked"], ["T4", "addressed"]]);
  });
});

test("consolidateGateFanin never refuses a review round for priorItems content, and records no priorItems without a known-findings read", async () => {
  await withEarlierItems({ priorItems: { not: "an array" } }, async ({ options, ledgerOut }) => {
    await consolidateGateFanin(options);
    assert.deepEqual(JSON.parse(await readFile(ledgerOut, "utf8")).priorItems.map((item) => item.status), ["not_checked", "not_checked", "not_checked", "not_checked"]);
  });
  await withEarlierItems({}, async ({ options, ledgerOut }) => {
    await consolidateGateFanin(options);
    assert.equal("priorItems" in JSON.parse(await readFile(ledgerOut, "utf8")), false);
  }, { context: { requiredReads: [] } });
  // Another gate never reads the earlier items.
  await withEarlierItems({ priorItems: [{ id: "T1", status: "addressed" }] }, async ({ options, ledgerOut }) => {
    await consolidateGateFanin({ ...options, gate: "draft_gate" });
    assert.equal("priorItems" in JSON.parse(await readFile(ledgerOut, "utf8")), false);
  });
});

test("consolidateGateFanin reports a truncated context file as one not_checked entry and keeps the empty result for an absent context", async () => {
  await withEarlierItems({}, async ({ options, ledgerOut }) => {
    await writeFile(buildGateContextPath(options), '{"requiredReads":[', "utf8");
    await consolidateGateFanin(options);
    const ledger = JSON.parse(await readFile(ledgerOut, "utf8"));
    assert.deepEqual(ledger.priorItems.map((item) => [item.id, item.status]), [["known-findings", "not_checked"]]);
    assert.match(ledger.priorItems[0].summary, /could not be read/);
  });
  await withEarlierItems({}, async ({ options, ledgerOut }) => {
    await consolidateGateFanin({ ...options, pr: 4444 });
    assert.equal("priorItems" in JSON.parse(await readFile(ledgerOut, "utf8")), false);
  });
});

test("consolidateGateFanin bounds a priorItems evidence text to the 300-character evidence limit", async () => {
  await withEarlierItems({ priorItems: [{ id: "T1", status: "not_addressed", evidence: "e".repeat(5000) }] }, async ({ options, ledgerOut }) => {
    await consolidateGateFanin(options);
    const [first] = JSON.parse(await readFile(ledgerOut, "utf8")).priorItems;
    assert.equal(first.evidence.length, 300);
    assert.ok(first.evidence.endsWith(" …"));
  });
});

test("consolidateGateFanin keeps followUpFromHead and reports an unreadable or non-array known-findings file as one not_checked entry", async () => {
  const unreadable = { requiredReads: [{ kind: "known-findings", path: "/nonexistent/known-findings.json" }] };
  await withEarlierItems({}, async ({ options, ledgerOut }) => {
    await consolidateGateFanin(options);
    const ledger = JSON.parse(await readFile(ledgerOut, "utf8"));
    assert.equal(ledger.followUpFromHead, "c".repeat(40));
    assert.deepEqual(ledger.priorItems.map((item) => [item.id, item.status]), [["known-findings", "not_checked"]]);
    assert.match(ledger.priorItems[0].summary, /could not be read/);
  }, { context: unreadable });
  await withEarlierItems({}, async ({ options, ledgerOut }) => {
    await consolidateGateFanin(options);
    const ledger = JSON.parse(await readFile(ledgerOut, "utf8"));
    assert.equal(ledger.followUpFromHead, "c".repeat(40));
    assert.deepEqual(ledger.priorItems.map((item) => item.status), ["not_checked"]);
  }, { items: { not: "an array" } });
});

test("consolidateGateFanin records followUpFromHead of a follow-up round that holds no earlier item", async () => {
  await withEarlierItems({}, async ({ options, ledgerOut }) => {
    await consolidateGateFanin(options);
    const ledger = JSON.parse(await readFile(ledgerOut, "utf8"));
    assert.equal("priorItems" in ledger, false);
    assert.equal(ledger.followUpFromHead, "c".repeat(40));
  }, { context: { requiredReads: [] } });
});

test("consolidateGateFanin carries a review angle with no declared surface from a plan, and still refuses an always-run angle", async () => {
  const files = { "correctness.json": { angle: "correctness", verdict: "clean", findings: [], headSha: VERIFIED_HEAD } };
  await withFindingsDir(files, async (dir) => {
    const base = { repo: "owner/repo", pr: 45, gate: "review", headSha: VERIFIED_HEAD, findingsDir: dir, ledgerOut: path.join(dir, "out", "ledger.json") };
    const entry = (angle) => ({ angle, carriedFromHead: "c".repeat(40), prevVerdict: "clean" });
    const result = await consolidateGateFanin({ ...base, carriedAngles: ["no-declared-surface-angle"], carryForwardPlan: [entry("no-declared-surface-angle")] });
    assert.equal(result.angles.find((a) => a.angle === "no-declared-surface-angle").carriedFromHead, "c".repeat(40));
    await assert.rejects(consolidateGateFanin({ ...base, carriedAngles: ["renderer-security"], carryForwardPlan: [entry("renderer-security")] }), /can never legitimately carry forward/);
    await assert.rejects(consolidateGateFanin({ ...base, gate: "draft_gate", carriedAngles: ["no-declared-surface-angle"], carryForwardPlan: [entry("no-declared-surface-angle")] }), /can never legitimately carry forward/);
  });
});

test("consolidateGateFanin keeps today's behavior when the context holds no verifiedItemLabels or no context exists", async () => {
  await withLabelContext(undefined, mismatchFiles(), async ({ options, ledgerOut }) => {
    await consolidateGateFanin(options);
    assert.deepEqual(JSON.parse(await readFile(ledgerOut, "utf8")).verifiedItems, ["AC9", "Checked label", "ac:11", "Open label"]);
    await consolidateGateFanin({ ...options, pr: 43 });
  });
});

test("consolidate-fanin CLI refuses an unsupported --jq filter with exit 2 before it writes any output", async () => {
  await withFindingsDir({ "correctness.json": { angle: "correctness", verdict: "clean", findings: [], headSha: VERIFIED_HEAD } }, async (dir) => {
    const out = path.join(dir, "out", "findings.json");
    const ledgerOut = path.join(dir, "out", "ledger.json");
    const { code, stderr } = await runNode(
      path.join(import.meta.dirname, "..", "..", "scripts", "loop", "consolidate-fanin.mjs"),
      ["--findings-dir", dir, "--gate", "review", "--head-sha", VERIFIED_HEAD, "--repo", "owner/repo", "--pr", "45", "--tmp-root", path.join(dir, "tmp"), "--out", out, "--ledger-out", ledgerOut, "--jq", "{a:.b}"],
    );
    assert.equal(code, 2, stderr);
    assert.match(stderr, /--jq \(BASE-JQ-OUTPUT-GUARANTEE\)/);
    assert.equal(existsSync(out), false);
    assert.equal(existsSync(ledgerOut), false);
  });
});

test("consolidate-fanin CLI: the verified_items_mismatch refusal prints its typed JSON on stderr and exits 1", async () => {
  await withLabelContext(["Open label"], mismatchFiles(), async ({ options }) => {
    const cliResult = await runNode(
      path.join(import.meta.dirname, "..", "..", "scripts", "loop", "consolidate-fanin.mjs"),
      ["--findings-dir", options.findingsDir, "--gate", options.gate, "--head-sha", options.headSha, "--repo", options.repo, "--pr", String(options.pr), "--tmp-root", options.tmpRoot, "--ledger-out", options.ledgerOut],
    );
    assert.equal(cliResult.code, 1);
    const payload = JSON.parse(cliResult.stderr);
    assert.equal(payload.refusal, "verified_items_mismatch");
    assert.match(payload.recovery, /emit-fanout-dispatch\.mjs .*--pending --retry-pending/);
    assert.deepEqual(payload.angles.map((entry) => entry.angle), ["acceptance-criteria", "pr-checklist"]);
  });
});

test("consolidateGateFanin with --emit-plan refuses verified_items_mismatch and leaves no keyed ledger", async () => {
  await withLabelContext(["Open label"], mismatchFiles(), async ({ options }) => {
    const id = { repo: "owner/repo", pr: 42, gate: "pre_approval_gate", headSha: VERIFIED_HEAD, tmpRoot: options.tmpRoot };
    const planPath = buildGateEmitPlanPath(id);
    await mkdir(path.dirname(planPath), { recursive: true });
    await writeFile(planPath, JSON.stringify({ ok: true, gate: id.gate, headSha: id.headSha, repo: id.repo, pr: id.pr, count: 0, units: [] }), "utf8");
    const refusal = await consolidateGateFanin({ ...options, emitPlan: planPath, receiptTmpRoot: options.tmpRoot }).then(() => null, (error) => error);
    assert.equal(refusal?.refusalPayload?.refusal, "verified_items_mismatch");
    assert.equal(existsSync(buildGateFaninLedgerPath(id)), false);
  });
});

test("consolidateGateFanin ignores a verifiedItems entry on an angle outside VERIFIED_ITEMS_ANGLES", async () => {
  const files = { "soc.json": { angle: "soc", verdict: "clean", findings: [], headSha: VERIFIED_HEAD, verifiedItems: ["AC9"] } };
  await withLabelContext(["Open label"], files, async ({ options }) => {
    const refusal = await consolidateGateFanin(options).then(() => null, (error) => error);
    assert.equal(refusal?.refusalPayload, undefined);
  });
});

test("consolidateGateFanin: a stale-head artifact never contributes verifiedItems", async () => {
  await withFindingsDir(
    { "acceptance-criteria.json": { angle: "acceptance-criteria", verdict: "clean", findings: [], headSha: STALE_HEAD, verifiedItems: ["stale item"] } },
    async (dir) => {
      // Without --head-sha nothing binds the artifact to the round head.
      assert.equal("verifiedItems" in await consolidateLedger(dir, {}), false);
      // With --head-sha the stamp guard refuses the stale artifact outright.
      await assert.rejects(() => consolidateLedger(dir, { headSha: VERIFIED_HEAD }), /is stamped for head/);
    },
  );
});

test("consolidateGateFanin: the synthetic pr-checklist entry contributes no verifiedItems", async () => {
  await withFindingsDir(
    { "scope.json": { angle: "scope", verdict: "clean", findings: [], headSha: VERIFIED_HEAD } },
    async (dir) => {
      const written = await consolidateLedger(dir, { headSha: VERIFIED_HEAD, prChecklist: "clean" });
      assert.equal("verifiedItems" in written, false);
    },
  );
});

test("consolidateGateFanin: a carried entry contributes no verifiedItems", async () => {
  await withMinimalConfigRepoRoot(async (repoRoot) => {
    await withFindingsDir(
      { "acceptance-criteria.json": { angle: "acceptance-criteria", verdict: "clean", findings: [], headSha: VERIFIED_HEAD, verifiedItems: ["fresh item"] } },
      async (dir) => {
        // acceptance-criteria and pr-checklist can never carry forward, so a
        // carried entry is always another angle; its plan fields add nothing.
        const carried = JSON.parse(carryForwardPlanJson(["dry"], { carriedFromHead: STALE_HEAD })).carried;
        const written = await consolidateLedger(dir, {
          headSha: VERIFIED_HEAD,
          gate: "draft_gate",
          repoRoot,
          carriedAngles: ["dry"],
          carryForwardPlan: carried.map((entry) => ({ ...entry, verifiedItems: ["carried item"] })),
        });
        assert.deepEqual(written.verifiedItems, ["fresh item"]);
      },
    );
  });
});

test("consolidateGateFanin fails closed on verifiedItems from a non-AC angle", async () => {
  await withFindingsDir(
    { "scope.json": { angle: "scope", verdict: "clean", findings: [], verifiedItems: ["x"] } },
    async (dir) => {
      await assert.rejects(
        () => consolidateGateFanin({ findingsDir: dir, ledgerOut: path.join(dir, "out", "ledger.json") }),
        /verifiedItems/,
      );
    },
  );
});

// AC1 (issue 2008 / ADR-0061): optional --spec-authority stamping of --ledger-out.
test("consolidateGateFanin: --spec-authority stamps --ledger-out; absent is a byte-identical no-op", async () => {
  await withFindingsDir(
    { "scope.json": { angle: "scope", verdict: "findings_present", findings: [{ severity: "must-fix", summary: "x" }] } },
    async (dir) => {
      const identity = {
        specDigest: `sha256:${"a".repeat(64)}`,
        headSha: "b".repeat(40),
        contentDigest: `sha256:${"c".repeat(64)}`,
        checkedCriteria: ["ac:1", "ac:0"],
      };
      // A subdirectory of --findings-dir, not a direct sibling: artifact
      // discovery there is top-level-only, so this never gets misread as a
      // per-angle findings artifact.
      const identityPath = path.join(dir, "meta", "spec-authority.json");
      await mkdir(path.dirname(identityPath), { recursive: true });
      await writeFile(identityPath, JSON.stringify(identity));
      const stampedLedgerPath = path.join(dir, "out", "ledger-stamped.json");
      const unstampedLedgerPath = path.join(dir, "out", "ledger-unstamped.json");
      await consolidateGateFanin({ findingsDir: dir, ledgerOut: stampedLedgerPath, specAuthority: identityPath });
      await consolidateGateFanin({ findingsDir: dir, ledgerOut: unstampedLedgerPath });
      const stamped = JSON.parse(await readFile(stampedLedgerPath, "utf8"));
      const unstamped = JSON.parse(await readFile(unstampedLedgerPath, "utf8"));
      assert.deepEqual(stamped.specAuthority, { ...identity, checkedCriteria: ["ac:0", "ac:1"] });
      assert.equal("specAuthority" in unstamped, false, "absent --spec-authority must be a pure no-op");
      const { specAuthority: _drop, ...stampedRest } = stamped;
      assert.deepEqual(stampedRest, unstamped, "everything besides specAuthority must be byte-identical");
    },
  );
});

// F2 (issue 2008 draft-gate review): --spec-authority must resolve against
// --repo-root (default process.cwd()), the same root this function anchors
// its config load / misplaced-findings diagnostic to — not read cwd-relative
// only, which would silently miss the file whenever the caller's cwd differs
// from --repo-root.
test("consolidateGateFanin: a relative --spec-authority path resolves against --repo-root", async () => {
  await withFindingsDir(
    { "scope.json": { angle: "scope", verdict: "findings_present", findings: [{ severity: "must-fix", summary: "x" }] } },
    async (dir) => {
      const identity = {
        specDigest: `sha256:${"a".repeat(64)}`,
        headSha: "b".repeat(40),
        contentDigest: `sha256:${"c".repeat(64)}`,
        checkedCriteria: ["ac:0"],
      };
      await mkdir(path.join(dir, "meta"), { recursive: true });
      await writeFile(path.join(dir, "meta", "spec-authority.json"), JSON.stringify(identity));
      const ledgerPath = path.join(dir, "out", "ledger.json");
      await consolidateGateFanin({
        findingsDir: dir,
        ledgerOut: ledgerPath,
        repoRoot: dir,
        specAuthority: "meta/spec-authority.json",
      });
      const written = JSON.parse(await readFile(ledgerPath, "utf8"));
      assert.deepEqual(written.specAuthority, identity);
    },
  );
});

// #1922: a reviewer's own incidental `#<digits>` issue/PR reference in a finding
// summary/recommendation used to trip upsert-checkpoint-verdict.mjs's comment-id
// guard (fail-closed on a bare auto-link token), forcing the operator to hand-
// sanitize the consolidated JSON before the verdict could post. consolidateGateFanin
// now neutralizes bare refs at the fan-in seam, once, so BOTH downstream shapes
// (flat --ledger-out findings AND nested --out findingsJson) are guard-safe and a
// rendered verdict body no longer refuses to post.
test("consolidateGateFanin neutralizes bare #<digits> refs in finding summary/recommendation across both output shapes (#1922)", async () => {
  await withFindingsDir(
    {
      "scope.json": {
        angle: "scope",
        verdict: "findings_present",
        findings: [{
          severity: "must-fix",
          summary: "duplicates #1807 and ##1584 behavior",
          recommendation: "align with #1731 guard",
          failingCase: "fails when #1807 is reopened",
          file: "src/a.mjs",
        }],
      },
    },
    async (dir) => {
      const result = await consolidateGateFanin({ findingsDir: dir });
      // failingCase goes through the same neutralize seam and survives fan-in.
      assert.equal(result.findings.find((f) => f.angle === "scope").failingCase, "fails when 1807 is reopened");
      // Flat ledger shape: the leading `#`(s) are stripped, the id digits kept.
      const flat = result.findings.find((f) => f.angle === "scope");
      assert.equal(flat.summary, "duplicates 1807 and 1584 behavior");
      assert.equal(flat.recommendation, "align with 1731 guard");
      assert.doesNotMatch(flat.summary, /#\d/);
      assert.doesNotMatch(flat.recommendation, /#\d/);
      // Nested findingsJson shape (--out) carries the SAME neutralized text.
      const nested = result.findingsJson.find((a) => a.angle === "scope").findings[0];
      assert.equal(nested.summary, "duplicates 1807 and 1584 behavior");
      assert.equal(nested.recommendation, "align with 1731 guard");
      // End to end: the neutralized text now passes the comment-id guard that
      // used to fail-close on the raw `#1807` — the whole point of the fix.
      assert.doesNotThrow(() => guardCommentBodyNoIssuePrIds(nested.summary));
      assert.doesNotThrow(() => guardCommentBodyNoIssuePrIds(nested.recommendation));
      // The rendered verdict body (the real render path) no longer throws.
      assert.doesNotThrow(() => assertRendersWithoutThrowing(result.findingsJson));
    },
  );
});

// One-shot fan-in (AC4): a SINGLE consolidateGateFanin call with both --out
// and --ledger-out must report verdict, severityCounts, AND both artifact
// paths on its own return value, so a caller never needs a second call just
// to re-extract a different shape or rediscover a path it already passed in.
test("consolidateGateFanin echoes verdict, severityCounts, and both written artifact paths from one call", async () => {
  await withFindingsDir(
    { "scope.json": { angle: "scope", verdict: "findings_present", findings: [{ severity: "must-fix", summary: "x" }] } },
    async (dir) => {
      const outPath = path.join(dir, "out", "findings.json");
      const ledgerPath = path.join(dir, "out", "ledger.json");
      const result = await consolidateGateFanin({ findingsDir: dir, out: outPath, ledgerOut: ledgerPath });
      assert.equal(result.overallVerdict, "findings_present");
      assert.deepEqual(result.severityCounts, { high: 1, medium: 0, low: 0, question: 0, nit: 0 });
      assert.equal(result.out, outPath);
      assert.equal(result.ledgerOut, ledgerPath);
      // Both echoed paths are real, already-written files — a caller never
      // has to guess or re-derive them from a second invocation.
      assert.ok(JSON.parse(await readFile(outPath, "utf8")));
      assert.ok(JSON.parse(await readFile(ledgerPath, "utf8")));
    },
  );
});

// Same guarantee through the real CLI entrypoint with --jq: the ONE call that
// writes --out/--ledger-out to disk also prints just severityCounts on
// stdout via --jq, proving the shipped procedure (write both artifacts AND
// extract severityCounts) needs no second invocation.
test("consolidate-fanin CLI: one invocation with --out/--ledger-out/--jq writes both artifacts and prints severityCounts", async () => {
  await withFindingsDir(
    { "scope.json": { angle: "scope", verdict: "findings_present", findings: [{ severity: "must-fix", summary: "x" }] } },
    async (dir) => {
      const cliOutDir = await mkdtemp(path.join(os.tmpdir(), "consolidate-fanin-cli-oneshot-"));
      try {
        const outPath = path.join(cliOutDir, "findings.json");
        const ledgerPath = path.join(cliOutDir, "ledger.json");
        const cliResult = await runNode(
          path.join(import.meta.dirname, "..", "..", "scripts", "loop", "consolidate-fanin.mjs"),
          ["--findings-dir", dir, "--out", outPath, "--ledger-out", ledgerPath, "--jq", ".severityCounts"],
        );
        assert.equal(cliResult.code, 0, cliResult.stderr);
        assert.deepEqual(JSON.parse(cliResult.stdout), { high: 1, medium: 0, low: 0, question: 0, nit: 0 });
        assert.ok(JSON.parse(await readFile(outPath, "utf8")));
        assert.ok(JSON.parse(await readFile(ledgerPath, "utf8")));
      } finally {
        await rm(cliOutDir, { recursive: true, force: true });
      }
    },
  );
});

// Short errors (AC5): an argument error's stderr JSON is a one-line error +
// hint, never the CLI's own (multi-KB) USAGE text — that full text renders
// only under --help, which is unaffected.
test("consolidate-fanin CLI: an argument error prints a short hint (not the full USAGE text), exit 1", async () => {
  const cliResult = await runNode(
    path.join(import.meta.dirname, "..", "..", "scripts", "loop", "consolidate-fanin.mjs"),
    [],
  );
  assert.equal(cliResult.code, 1);
  assert.equal(cliResult.stdout, "");
  const payload = JSON.parse(cliResult.stderr);
  assert.deepEqual(Object.keys(payload), ["ok", "error", "hint"]);
  assert.equal(payload.ok, false);
  assert.match(payload.error, /Missing required argument: --findings-dir/);
  assert.equal(payload.hint, "run with --help for usage");
  assert.equal("usage" in payload, false);
});

test("consolidate-fanin CLI: --help still prints the full USAGE text on stdout, exit 0", async () => {
  const cliResult = await runNode(
    path.join(import.meta.dirname, "..", "..", "scripts", "loop", "consolidate-fanin.mjs"),
    ["--help"],
  );
  assert.equal(cliResult.code, 0);
  assert.equal(cliResult.stderr, "");
  assert.match(cliResult.stdout, /^Usage: consolidate-fanin\.mjs/);
  assert.match(cliResult.stdout, /--findings-dir <dir>/);
});

// parseConsolidateFaninCliArgs's --out/--ledger-out same-path guard is a
// STRING comparison over the CLI's own argv, so it protects only callers that
// go through the parser. consolidateGateFanin is exported and called directly
// (as this test file does throughout), so the shared function needs its own
// identity check right before the destructive --out rm/writeFile — otherwise
// a programmatic caller, or a same-file ALIAS (case-only spelling on a
// case-insensitive filesystem, or a symlink) that the parser's string compare
// cannot catch, still writes the ledger and then destroys it.
test("consolidateGateFanin rejects --out === --ledger-out even when the CLI parser is bypassed", async () => {
  await withFindingsDir(
    { "scope.json": { angle: "scope", verdict: "findings_present", findings: [{ severity: "must-fix", summary: "x" }] } },
    async (dir) => {
      const samePath = path.join(dir, "out", "same.json");
      await assert.rejects(
        () => consolidateGateFanin({ findingsDir: dir, out: samePath, ledgerOut: samePath }),
        /resolve to the same file/,
      );
      // The ledger must still be intact on disk, not deleted by the rm() the
      // guard exists to prevent from ever running against it.
      const written = JSON.parse(await readFile(samePath, "utf8"));
      assert.equal(written.findings.length, 1);
    },
  );
});

test("consolidateGateFanin rejects a --out that is a symlink alias of --ledger-out (same file, different spelling)", async () => {
  await withFindingsDir(
    { "scope.json": { angle: "scope", verdict: "findings_present", findings: [{ severity: "must-fix", summary: "x" }] } },
    async (dir) => {
      const ledgerPath = path.join(dir, "out", "ledger.json");
      const outAlias = path.join(dir, "aliases", "out-alias.json");
      await mkdir(path.dirname(ledgerPath), { recursive: true });
      await mkdir(path.dirname(outAlias), { recursive: true });
      await symlink(ledgerPath, outAlias);
      await assert.rejects(
        () => consolidateGateFanin({ findingsDir: dir, out: outAlias, ledgerOut: ledgerPath }),
        /resolve to the same file/,
      );
      const written = JSON.parse(await readFile(ledgerPath, "utf8"));
      assert.equal(written.findings.length, 1);
    },
  );
});

// ---------------------------------------------------------------------------
// recommendation passthrough + length cap
// ---------------------------------------------------------------------------

test("a reviewer-provided recommendation survives into both findingsJson and the flat findings shape", async () => {
  await withFindingsDir(
    {
      "scope.json": {
        angle: "scope",
        verdict: "findings_present",
        findings: [{ severity: "must-fix", summary: "x", recommendation: "do the thing" }],
      },
    },
    async (dir) => {
      const result = await consolidateGateFanin({ findingsDir: dir });
      assert.equal(result.findings[0].recommendation, "do the thing");
      assert.equal(
        result.findingsJson.find((a) => a.angle === "scope").findings[0].recommendation,
        "do the thing",
      );
    },
  );
});

test("a finding summary/recommendation over 2000 chars is truncated with a plain ellipsis suffix, never dropped", async () => {
  const longSummary = "s".repeat(2100);
  const longRecommendation = "r".repeat(2100);
  await withFindingsDir(
    {
      "scope.json": {
        angle: "scope",
        verdict: "findings_present",
        findings: [{ severity: "must-fix", summary: longSummary, recommendation: longRecommendation }],
      },
    },
    async (dir) => {
      const result = await consolidateGateFanin({ findingsDir: dir });
      const flat = result.findings[0];
      assert.equal(flat.summary.length, 2000);
      assert.ok(flat.summary.endsWith(" …"));
      const nested = result.findingsJson.find((a) => a.angle === "scope").findings[0];
      assert.equal(nested.recommendation.length, 2000);
      assert.ok(nested.recommendation.endsWith(" …"));
    },
  );
});

// Regression (renderer-security, PR#1513 gate review): unlike summary/
// recommendation, `file` was previously copied through verbatim with no
// length bound — a path reference never legitimately needs anywhere near
// MAX_FINDING_TEXT_LENGTH, and fitFindingsToRenderBudget only shrinks
// summary, so an oversized `file` could not be compressed and would force
// even a short, real finding into the marker/withheld tiers.
test("a finding's oversized file reference is truncated with a plain ellipsis suffix, never left unbounded", async () => {
  const longFile = "f".repeat(400);
  await withFindingsDir(
    {
      "scope.json": {
        angle: "scope",
        verdict: "findings_present",
        findings: [{ severity: "must-fix", summary: "short", file: longFile }],
      },
    },
    async (dir) => {
      const result = await consolidateGateFanin({ findingsDir: dir });
      const flat = result.findings[0];
      assert.equal(flat.files[0].length, 300);
      assert.ok(flat.files[0].endsWith(" …"));
      const nested = result.findingsJson.find((a) => a.angle === "scope").findings[0];
      assert.equal(nested.file.length, 300);
      assert.ok(nested.file.endsWith(" …"));
    },
  );
});

// ---------------------------------------------------------------------------
// Primer retirement: gate fan-out has no primer phase, so fan-in has no primer
// input. The retired primer flags are unknown arguments, so no caller can make
// primer evidence a consolidation precondition again.
// ---------------------------------------------------------------------------

const SHARED_FP = "sha256:" + "a".repeat(64);

test("parseConsolidateFaninCliArgs rejects the retired --primer-evidence / --primer-plan flags as unknown", () => {
  assert.throws(
    () => parseConsolidateFaninCliArgs(["--findings-dir", "/tmp/x", "--primer-evidence", "/tmp/e.json"]),
    /Unknown argument: --primer-evidence/,
  );
  assert.throws(
    () => parseConsolidateFaninCliArgs(["--findings-dir", "/tmp/x", "--primer-plan", "/tmp/p.json"]),
    /Unknown argument: --primer-plan/,
  );
});

// --------------------------------------------------------------------------
// GATE-EXEC-CACHE-TELEMETRY wiring (#1476): the fan-in enforces the before/after
// cache-telemetry evidence via enforceCacheTelemetryEvidence, failing closed on
// an opaque/over-claimed/unmeasured artifact — and proceeds unchanged when the
// flag is absent (progressive/optional recording).
// --------------------------------------------------------------------------

const TELEMETRY_HEAD = "abcdef1234567890abcdef1234567890abcdef12";

function makeTelemetryPlan() {
  return buildReviewDispatchPlan({
    gate: "pre_approval_gate",
    headSha: TELEMETRY_HEAD,
    sharedPrefixHash: SHARED_FP,
    requestGroups: [
      {
        model: "model-a",
        requestPrefixFingerprint: SHARED_FP,
        cacheBoundary: CACHE_BOUNDARY_AFTER_SHARED_PREFIX,
        ttlIntent: "1h",
        angles: ["scope"],
      },
    ],
    capabilities: { harness: "claude" },
  });
}

function makeTelemetryEvidence() {
  return buildCacheTelemetryEvidence({
    plan: makeTelemetryPlan(),
    primerCacheCreations: [{ model: "model-a", primerForm: "lead_reviewer", tokens: 12000 }],
    reviewerCacheReads: [
      { model: "model-a", angle: "scope", tokens: 200 },
      { model: "model-a", angle: "dry", tokens: 210 },
    ],
  });
}

async function withTelemetryFile(filename, content, fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cache-telemetry-"));
  try {
    await writeFile(path.join(dir, filename), typeof content === "string" ? content : JSON.stringify(content), "utf8");
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("consolidateGateFanin enforces valid cache-telemetry evidence (GATE-EXEC-CACHE-TELEMETRY)", async () => {
  const evidence = makeTelemetryEvidence();
  await withFindingsDir(
    { "scope.json": { angle: "scope", verdict: "clean", findings: [], headSha: TELEMETRY_HEAD } },
    async (dir) => {
      await withTelemetryFile("cache-telemetry.json", evidence, async (tdir) => {
        const result = await consolidateGateFanin({
          findingsDir: dir,
          cacheTelemetry: path.join(tdir, "cache-telemetry.json"),
          headSha: TELEMETRY_HEAD,
          gate: "pre_approval_gate",
        });
        assert.equal(result.ok, true);
      });
    },
  );
});

test("consolidateGateFanin fails closed on a cache-telemetry artifact stamped for a different head/gate", async () => {
  // The artifact is <gate>-<headSha>-scoped evidence: a stale/mismatched
  // artifact for a different head OR gate must fail closed rather than pass as
  // this round's telemetry when --head-sha/--gate are provided.
  const evidence = makeTelemetryEvidence(); // stamped for TELEMETRY_HEAD / pre_approval_gate
  const wrongHead = { ...evidence, headSha: "ffffffffffffffffffffffffffffffffffffffff" };
  const wrongGate = { ...evidence, gate: "draft_gate" };
  await withFindingsDir(
    { "scope.json": { angle: "scope", verdict: "clean", findings: [], headSha: TELEMETRY_HEAD } },
    async (dir) => {
      await withTelemetryFile("cache-telemetry.json", wrongHead, async (tdir) => {
        await assert.rejects(
          consolidateGateFanin({
            findingsDir: dir,
            cacheTelemetry: path.join(tdir, "cache-telemetry.json"),
            headSha: TELEMETRY_HEAD,
            gate: "pre_approval_gate",
          }),
          (err) => err.message.includes("stale/mismatched cache-telemetry artifact"),
        );
      });
      await withTelemetryFile("cache-telemetry.json", wrongGate, async (tdir) => {
        await assert.rejects(
          consolidateGateFanin({
            findingsDir: dir,
            cacheTelemetry: path.join(tdir, "cache-telemetry.json"),
            headSha: TELEMETRY_HEAD,
            gate: "pre_approval_gate",
          }),
          (err) => err.message.includes("mismatched cache-telemetry artifact"),
        );
      });
    },
  );
});

test("consolidateGateFanin fails closed on cache telemetry over-claiming opaque reuse", async () => {
  // Build under an opaque (pi) harness then mutate the verdict to simulate an
  // over-claim; the fan-in must refuse it as an opaque_veracity violation.
  const plan = buildReviewDispatchPlan({
    gate: "pre_approval_gate",
    headSha: TELEMETRY_HEAD,
    requestGroups: [
      {
        model: "model-a",
        requestPrefixFingerprint: SHARED_FP,
        cacheBoundary: CACHE_BOUNDARY_AFTER_SHARED_PREFIX,
        ttlIntent: "1h",
        angles: ["scope"],
      },
    ],
    capabilities: { harness: "pi" },
  });
  const honest = buildCacheTelemetryEvidence({
    plan,
    primerCacheCreations: [{ model: "model-a" }],
    reviewerCacheReads: [{ model: "model-a", angle: "scope" }],
  });
  const subverted = { ...honest, cacheReuseVerified: true };
  await withFindingsDir(
    { "scope.json": { angle: "scope", verdict: "clean", findings: [] } },
    async (dir) => {
      await withTelemetryFile("cache-telemetry.json", subverted, async (tdir) => {
        await assert.rejects(
          consolidateGateFanin({
            findingsDir: dir,
            cacheTelemetry: path.join(tdir, "cache-telemetry.json"),
          }),
          (err) => err.message.includes("GATE-EXEC-CACHE-TELEMETRY") && err.message.includes("opaque_veracity"),
        );
      });
    },
  );
});

test("consolidateGateFanin fails closed on an unreadable/malformed cache-telemetry artifact", async () => {
  await withFindingsDir(
    { "scope.json": { angle: "scope", verdict: "clean", findings: [] } },
    async (dir) => {
      await withTelemetryFile("cache-telemetry.json", "{ not json", async (tdir) => {
        await assert.rejects(
          consolidateGateFanin({
            findingsDir: dir,
            cacheTelemetry: path.join(tdir, "cache-telemetry.json"),
          }),
          (err) => err.message.includes("not valid JSON"),
        );
      });
    },
  );
});

test("consolidateGateFanin fails closed on a missing (unreadable) cache-telemetry path", async () => {
  await withFindingsDir(
    { "scope.json": { angle: "scope", verdict: "clean", findings: [] } },
    async (dir) => {
      await assert.rejects(
        consolidateGateFanin({
          findingsDir: dir,
          cacheTelemetry: "/nonexistent/cache-telemetry.json",
        }),
        (err) => err.message.includes("could not be read"),
      );
    },
  );
});

test("consolidateGateFanin proceeds unchanged without a cache-telemetry artifact", async () => {
  await withFindingsDir(
    { "scope.json": { angle: "scope", verdict: "clean", findings: [] } },
    async (dir) => {
      const result = await consolidateGateFanin({ findingsDir: dir });
      assert.equal(result.ok, true);
    },
  );
});

// ---------------------------------------------------------------------------
// GATE-EXEC-FANOUT-DISPATCH-EMIT / GATE-EXEC-ARTIFACT-HEAD-STAMP: the optional
// --emit-plan key guard. The emitter's keyed <gate>-<headSha>.emit-plan.json
// artifact must match the round being consolidated (gate + headSha) or the
// fan-in fails closed before any --out/--ledger-out write — a stale or foreign
// plan must never pass as this round's plan. Omitting the flag preserves the
// current behavior byte-for-byte (guard-only, never a findings source).
// ---------------------------------------------------------------------------

const EMIT_HEAD = "e5".repeat(20);

// An object plan written under the default filename lands at the canonical keyed
// path under `dir` (the fan-in binds --emit-plan to buildGateEmitPlanPath); a
// string plan, a custom filename or an uncomputable key falls back to dir/filename.
async function writeEmitPlan(dir, plan, filename = "emit-plan.json") {
  let planPath = path.join(dir, filename);
  if (typeof plan === "object" && filename === "emit-plan.json") {
    try {
      planPath = buildGateEmitPlanPath({ repo: plan.repo, pr: plan.pr, gate: String(plan.gate).trim().toLowerCase(), headSha: String(plan.headSha).toLowerCase(), tmpRoot: dir });
    } catch { /* keep the fallback path */ }
  }
  await mkdir(path.dirname(planPath), { recursive: true });
  await writeFile(planPath, typeof plan === "string" ? plan : JSON.stringify(plan), "utf8");
  // A draft_gate or pre_approval_gate fan-in reads the gate context beside its plan.
  if (typeof plan === "object" && ["draft_gate", "pre_approval_gate"].includes(plan.gate) && planPath !== path.join(dir, filename)) {
    await writeJson(buildGateContextPath({ repo: plan.repo, pr: plan.pr, gate: plan.gate, headSha: plan.headSha.toLowerCase(), tmpRoot: dir }), { scope: {} });
  }
  return planPath;
}

// Copies fixtures to the directory where write-gate-findings-log.mjs recomputes the artifact digests.
async function intoReviewsDir(dir, tmpRoot, { repo, pr, gate, headSha } = matchingEmitPlan()) {
  const canonical = buildGateReviewsDir({ repo, pr, gate: gate ?? "review", headSha: headSha.toLowerCase(), tmpRoot });
  await cp(dir, canonical, { recursive: true });
  return canonical;
}

function matchingEmitPlan() {
  return {
    ok: true,
    gate: "review",
    headSha: EMIT_HEAD,
    repo: "o/r",
    pr: "7",
    count: 1,
    maxConcurrent: 4,
    units: [{
      scope: "review-coverage", angles: ["coverage"], group: null, promptPath: "tmp/x",
      workOrderRef: `review:o/r#7:review:${EMIT_HEAD}:review-coverage`, workOrderDigest: "sha256:d", executionIdentity: "r1-ab-u0",
    }],
  };
}

// The pull receipt the reviewer's pull-work-order.mjs run leaves for a plan
// unit (#2416); `receipt` overrides the identity written at that unit's path.
// The receipt is a minute back (pulledAt and file mtime, the pull clock) so the fixture's result files count as post-pull.
async function writeEmitPlanReceipt(receiptTmpRoot, unit = matchingEmitPlan().units[0], receipt = unit) {
  const { workOrderRef, workOrderDigest, executionIdentity } = receipt;
  const pulledAt = new Date(Date.now() - 60_000);
  const receiptPath = pullReceiptPath(receiptTmpRoot, unit.workOrderRef, unit.executionIdentity);
  // Acceptance needs the pinned template digest and its matching template receipt (ADR 2482).
  await writeJson(receiptPath, { role: "review", workOrderRef, workOrderDigest, executionIdentity, templateDigest: "sha256:template", pulledAt: pulledAt.toISOString() });
  const templatePath = templateReceiptPath(receiptTmpRoot, unit.workOrderRef, unit.executionIdentity);
  await writeJson(templatePath, { role: "review", workOrderRef, workOrderDigest, executionIdentity, templateDigest: "sha256:template", pulledAt: pulledAt.toISOString() });
  // A result counts when it postdates the later of the two receipts, so both carry the pull time.
  await utimes(receiptPath, pulledAt, pulledAt);
  await utimes(templatePath, pulledAt, pulledAt);
}

// The dispatch-prompt record the emitter leaves for a plan unit (records-floor, #2526).
async function writeEmitPlanLayoutRecord(tmpRoot, unit = matchingEmitPlan().units[0], gate = "review", headSha = EMIT_HEAD) {
  const bytes = "## Invariant prefix\nrepo: o/r\n";
  await writeGateBriefingRecord(tmpRoot, gate, headSha, bytes);
  const prefixPath = path.join(tmpRoot, "gate-context", "mfittko-dev-loops", "pr-1646", `${gate}-${headSha}.briefing-prefix.txt`);
  await writeDispatchPromptRecord(tmpRoot, unit.scope, headSha, { prefixPath, leading: `${bytes}## Angle: ${unit.angles[0]}\n`, gate });
}

test("parseConsolidateFaninCliArgs: no --emit-plan flag leaves emitPlan undefined", () => {
  const result = parseConsolidateFaninCliArgs(["--findings-dir", "/tmp/x"]);
  assert.equal(result.emitPlan, undefined);
});

test("parseConsolidateFaninCliArgs parses --emit-plan with its --gate/--head-sha pair", () => {
  const result = parseConsolidateFaninCliArgs([
    "--findings-dir", "/tmp/x",
    "--emit-plan", "/tmp/plan.json",
    "--gate", "review",
    "--head-sha", EMIT_HEAD,
  ]);
  assert.equal(result.emitPlan, "/tmp/plan.json");
});

test("parseConsolidateFaninCliArgs rejects an empty --emit-plan value", () => {
  assert.throws(
    () => parseConsolidateFaninCliArgs(["--findings-dir", "/tmp/x", "--emit-plan", "  ", "--gate", "review", "--head-sha", EMIT_HEAD]),
    /--emit-plan requires a non-empty path/,
  );
});

// The pairing check lives in consolidateGateFanin's guard so programmatic and
// CLI callers receive the same validation.
test("parseConsolidateFaninCliArgs no longer pairs --emit-plan at parse time (the guard owns the pair check)", () => {
  // Parse-time pairing is deferred to the guard: a bare --emit-plan parses OK
  // so the CLI path reaches the same guard as programmatic callers.
  const result = parseConsolidateFaninCliArgs(["--findings-dir", "/tmp/x", "--emit-plan", "/tmp/p.json"]);
  assert.equal(result.emitPlan, "/tmp/p.json");
  assert.equal(result.gate, undefined);
  assert.equal(result.headSha, undefined);
});

test("consolidateGateFanin accepts a matching emit-plan key and proceeds unchanged", async () => {
  await withFindingsDir(
    { "coverage.json": { angle: "coverage", verdict: "clean", findings: [], headSha: EMIT_HEAD } },
    async (dir) => {
      const planDir = await mkdtemp(path.join(os.tmpdir(), "emit-plan-"));
      try {
        const planPath = await writeEmitPlan(planDir, matchingEmitPlan());
        await writeEmitPlanReceipt(planDir);
        await writeEmitPlanLayoutRecord(planDir);
        const result = await consolidateGateFanin({
          findingsDir: await intoReviewsDir(dir, planDir),
          emitPlan: planPath,
          gate: "review",
          headSha: EMIT_HEAD,
          tmpRoot: planDir,
          receiptTmpRoot: planDir,
        });
        assert.equal(result.ok, true);
        assert.equal(result.overallVerdict, "clean");
      } finally {
        await rm(planDir, { recursive: true, force: true }).catch(() => {});
      }
    },
  );
});

// #2416: fan-in requires a matching pull receipt for every freshly dispatched
// unit, and a receipt without a result is an interrupted reviewer. Carried-only
// rounds need no receipt (emit-fanout-dispatch.test.mjs zero-unit carry test).
test("consolidateGateFanin fails closed on a missing, wrong-execution, wrong-unit or wrong-digest pull receipt", async () => {
  const unit = matchingEmitPlan().units[0];
  const cases = [
    [null, /receipt_missing/],
    [{ ...unit, executionIdentity: "r2-cd-u0" }, /execution_mismatch/],
    [{ ...unit, workOrderRef: `review:o/r#7:review:${EMIT_HEAD}:review-docs` }, /unit_mismatch/],
    [{ ...unit, workOrderDigest: "sha256:other" }, /digest_mismatch/],
  ];
  for (const [receipt, reason] of cases) {
    await withFindingsDir({ "coverage.json": { angle: "coverage", verdict: "clean", findings: [], headSha: EMIT_HEAD } }, (dir) => withTempDir(async (planDir) => {
      const planPath = await writeEmitPlan(planDir, matchingEmitPlan());
      // Written at the plan unit's receipt path, carrying the wrong identity.
      if (receipt) await writeEmitPlanReceipt(planDir, unit, receipt);
      await assert.rejects(
        () => consolidateGateFanin({ findingsDir: dir, emitPlan: planPath, gate: "review", headSha: EMIT_HEAD, tmpRoot: planDir, receiptTmpRoot: planDir }),
        (err) => reason.test(err.message) && /incomplete delivery evidence/.test(err.message),
      );
    }));
  }
});

// A7 (ADR 2482): a context receipt alone does not complete a unit; fan-in also needs a template receipt of the pinned digest.
test("consolidateGateFanin fails closed on a missing or mismatched template receipt", async () => {
  const unit = matchingEmitPlan().units[0];
  for (const [mutate, reason] of [
    [(planDir) => rm(templateReceiptPath(planDir, unit.workOrderRef, unit.executionIdentity)), /template_receipt_missing/],
    [async (planDir) => {
      const file = templateReceiptPath(planDir, unit.workOrderRef, unit.executionIdentity);
      await writeJson(file, { ...JSON.parse(await readFile(file, "utf8")), templateDigest: "sha256:other-template" });
    }, /template_receipt_mismatch/],
  ]) {
    await withFindingsDir({ "coverage.json": { angle: "coverage", verdict: "clean", findings: [], headSha: EMIT_HEAD } }, (dir) => withTempDir(async (planDir) => {
      const planPath = await writeEmitPlan(planDir, matchingEmitPlan());
      await writeEmitPlanReceipt(planDir, unit);
      await mutate(planDir);
      await assert.rejects(
        () => consolidateGateFanin({ findingsDir: dir, emitPlan: planPath, gate: "review", headSha: EMIT_HEAD, tmpRoot: planDir, receiptTmpRoot: planDir }),
        (err) => reason.test(err.message) && /incomplete delivery evidence/.test(err.message),
      );
    }));
  }
});

// docs.json is a stale prior-round result (mtime before the pull), so it must not count.
test("consolidateGateFanin classifies a matching receipt without a post-pull result artifact as an interrupted reviewer, never complete", async () => {
  await withFindingsDir({ "coverage.json": { angle: "coverage", verdict: "clean", findings: [], headSha: EMIT_HEAD }, "docs.json": { angle: "docs", verdict: "clean", findings: [], headSha: EMIT_HEAD } }, (dir) => withTempDir(async (planDir) => {
    await utimes(path.join(dir, "docs.json"), new Date(0), new Date(0));
    const plan = matchingEmitPlan();
    const docsUnit = { ...plan.units[0], scope: "review-docs", angles: ["docs"], workOrderRef: `review:o/r#7:review:${EMIT_HEAD}:review-docs`, executionIdentity: "r1-ab-u1" };
    plan.units.push(docsUnit);
    const planPath = await writeEmitPlan(planDir, plan);
    await writeEmitPlanReceipt(planDir);
    await writeEmitPlanReceipt(planDir, docsUnit);
    await assert.rejects(
      () => consolidateGateFanin({ findingsDir: dir, emitPlan: planPath, gate: "review", headSha: EMIT_HEAD, tmpRoot: planDir, receiptTmpRoot: planDir }),
      /interrupted reviewer: unit review-docs .*no post-pull result for angle\(s\) docs/,
    );
  }));
});

test("consolidateGateFanin fails closed on an emit-plan gate mismatch (same head), writing no outputs", async () => {
  await withFindingsDir(
    { "coverage.json": { angle: "coverage", verdict: "clean", findings: [], headSha: EMIT_HEAD } },
    async (dir) => {
      const planDir = await mkdtemp(path.join(os.tmpdir(), "emit-plan-"));
      try {
        const wrongGate = { ...matchingEmitPlan(), gate: "draft_gate" };
        const planPath = await writeEmitPlan(planDir, wrongGate);
        const outPath = path.join(planDir, "out", "findings.json");
        const ledgerPath = path.join(planDir, "out", "ledger.json");
        await assert.rejects(
          consolidateGateFanin({
            findingsDir: dir,
            emitPlan: planPath,
            gate: "review",
            headSha: EMIT_HEAD,
            out: outPath,
            ledgerOut: ledgerPath,
          }),
          (err) => err.message.includes("is stamped for gate") && err.message.includes("draft_gate") && err.message.includes("this round consolidates gate review"),
        );
        assert.equal(existsSync(outPath), false);
        assert.equal(existsSync(ledgerPath), false);
      } finally {
        await rm(planDir, { recursive: true, force: true }).catch(() => {});
      }
    },
  );
});

test("consolidateGateFanin fails closed on an emit-plan head mismatch (same gate), naming both heads and writing no outputs", async () => {
  await withFindingsDir(
    { "coverage.json": { angle: "coverage", verdict: "clean", findings: [], headSha: EMIT_HEAD } },
    async (dir) => {
      const planDir = await mkdtemp(path.join(os.tmpdir(), "emit-plan-"));
      try {
        const wrongHead = { ...matchingEmitPlan(), headSha: "d4".repeat(20) };
        const planPath = await writeEmitPlan(planDir, wrongHead);
        const outPath = path.join(planDir, "out", "findings.json");
        const ledgerPath = path.join(planDir, "out", "ledger.json");
        await assert.rejects(
          consolidateGateFanin({
            findingsDir: dir,
            emitPlan: planPath,
            gate: "review",
            headSha: EMIT_HEAD,
            out: outPath,
            ledgerOut: ledgerPath,
          }),
          (err) => err.message.includes("is stamped for head") && err.message.includes("d4".repeat(20)) && err.message.includes(`this round consolidates head ${EMIT_HEAD}`),
        );
        assert.equal(existsSync(outPath), false);
        assert.equal(existsSync(ledgerPath), false);
      } finally {
        await rm(planDir, { recursive: true, force: true }).catch(() => {});
      }
    },
  );
});

test("consolidateGateFanin fails closed on a malformed/missing/unreadable emit-plan key (cannot-verify wording)", async () => {
  await withFindingsDir(
    { "coverage.json": { angle: "coverage", verdict: "clean", findings: [], headSha: EMIT_HEAD } },
    async (dir) => {
      const planDir = await mkdtemp(path.join(os.tmpdir(), "emit-plan-"));
      try {
        const base = { findingsDir: dir, gate: "review", headSha: EMIT_HEAD };
        // missing gate field
        const noGate = { ...matchingEmitPlan() };
        delete noGate.gate;
        await assert.rejects(
          consolidateGateFanin({ ...base, emitPlan: await writeEmitPlan(planDir, noGate, "no-gate.json") }),
          (err) => err.message.startsWith("cannot verify emit-plan key") && err.message.includes('"gate"'),
        );
        // whitespace-only gate field
        const blankGate = { ...matchingEmitPlan(), gate: "   " };
        await assert.rejects(
          consolidateGateFanin({ ...base, emitPlan: await writeEmitPlan(planDir, blankGate, "blank-gate.json") }),
          (err) => err.message.startsWith("cannot verify emit-plan key") && err.message.includes('"gate"'),
        );
        // non-hex headSha field
        const badSha = { ...matchingEmitPlan(), headSha: "zzz" };
        await assert.rejects(
          consolidateGateFanin({ ...base, emitPlan: await writeEmitPlan(planDir, badSha, "bad-sha.json") }),
          (err) => err.message.startsWith("cannot verify emit-plan key") && err.message.includes('"headSha"'),
        );
        // missing headSha field
        const noSha = { ...matchingEmitPlan() };
        delete noSha.headSha;
        await assert.rejects(
          consolidateGateFanin({ ...base, emitPlan: await writeEmitPlan(planDir, noSha, "no-sha.json") }),
          (err) => err.message.startsWith("cannot verify emit-plan key") && err.message.includes('"headSha"'),
        );
        // non-JSON file
        await assert.rejects(
          consolidateGateFanin({ ...base, emitPlan: await writeEmitPlan(planDir, "{ not json", "not-json.json") }),
          (err) => err.message.startsWith("cannot verify emit-plan key") && err.message.includes("not valid JSON"),
        );
        // unreadable path
        await assert.rejects(
          consolidateGateFanin({ ...base, emitPlan: path.join(planDir, "nonexistent.json") }),
          (err) => err.message.startsWith("cannot verify emit-plan key") && err.message.includes("could not be read"),
        );
      } finally {
        await rm(planDir, { recursive: true, force: true }).catch(() => {});
      }
    },
  );
});

// Normalization twin: a plan whose headSha differs only in CASE from the
// round's --head-sha is the same round key (GATE-EXEC-ARTIFACT-HEAD-STAMP
// trim+lowercase semantics) and must never false-reject.
test("consolidateGateFanin accepts an emit-plan headSha that differs only in case", async () => {
  await withFindingsDir(
    { "coverage.json": { angle: "coverage", verdict: "clean", findings: [], headSha: EMIT_HEAD } },
    async (dir) => {
      const planDir = await mkdtemp(path.join(os.tmpdir(), "emit-plan-"));
      try {
        const upper = { ...matchingEmitPlan(), headSha: EMIT_HEAD.toUpperCase() };
        await writeEmitPlanReceipt(planDir);
        await writeEmitPlanLayoutRecord(planDir);
        const result = await consolidateGateFanin({
          findingsDir: await intoReviewsDir(dir, planDir),
          emitPlan: await writeEmitPlan(planDir, upper),
          gate: "review",
          headSha: EMIT_HEAD,
          tmpRoot: planDir,
          receiptTmpRoot: planDir,
        });
        assert.equal(result.ok, true);
      } finally {
        await rm(planDir, { recursive: true, force: true }).catch(() => {});
      }
    },
  );
});

// Programmatic callers bypass the parser, so the in-function guard must
// itself require the pair a mismatched key can be checked against.
test("consolidateGateFanin fails closed when emitPlan is given programmatically without gate/headSha", async () => {
  await withFindingsDir(
    { "coverage.json": { angle: "coverage", verdict: "clean", findings: [], headSha: EMIT_HEAD } },
    async (dir) => {
      const planDir = await mkdtemp(path.join(os.tmpdir(), "emit-plan-"));
      try {
        const planPath = await writeEmitPlan(planDir, matchingEmitPlan());
        await assert.rejects(
          consolidateGateFanin({ findingsDir: dir, emitPlan: planPath }),
          (err) => err.message.includes("--emit-plan requires both --gate and --head-sha"),
        );
      } finally {
        await rm(planDir, { recursive: true, force: true }).catch(() => {});
      }
    },
  );
});

// Non-string round gate regression (Copilot review round 4,
// consolidate-fanin.mjs verifyEmitPlanKey): the guard used to treat only
// undefined as missing and String()-coerce everything else, so a programmatic
// call with gate: null plus a malformed plan stamped gate: "null" passed the
// key check. The round's --gate must be a canonical supported gate (string
// membership in VALID_GATES, no coercion) before any compare.
test("consolidateGateFanin fails closed on a programmatic non-string round gate (gate: null)", async () => {
  await withFindingsDir(
    { "coverage.json": { angle: "coverage", verdict: "clean", findings: [], headSha: EMIT_HEAD } },
    async (dir) => {
      const planDir = await mkdtemp(path.join(os.tmpdir(), "emit-plan-null-gate-"));
      try {
        // The exact adversarial shape: plan stamped gate: "null" would have
        // matched String(null) under the old coercion.
        const stampedNull = { ...matchingEmitPlan(), gate: "null" };
        const planPath = await writeEmitPlan(planDir, stampedNull);
        await assert.rejects(
          consolidateGateFanin({ findingsDir: dir, emitPlan: planPath, gate: null, headSha: EMIT_HEAD }),
          (err) => err.message.includes("--emit-plan requires a canonical supported gate") && err.message.includes("null"),
        );
        // A numeric gate fails closed identically.
        const planPath2 = await writeEmitPlan(planDir, matchingEmitPlan(), "num-round.json");
        await assert.rejects(
          consolidateGateFanin({ findingsDir: dir, emitPlan: planPath2, gate: 123, headSha: EMIT_HEAD }),
          (err) => err.message.includes("--emit-plan requires a canonical supported gate") && err.message.includes("123"),
        );
      } finally {
        await rm(planDir, { recursive: true, force: true }).catch(() => {});
      }
    },
  );
});

// Programmatic non-canonical gate SPELLING regression (Copilot review round 5,
// consolidate-fanin.mjs): verifyEmitPlanKey normalizes the round gate
// (trim+lowercase) only for its own key compare, but options.gate was never
// normalized — so a programmatic gate: "REVIEW" (or padded " review ") passed
// the key check yet every downstream `options.gate === ...` comparison
// (the cache-telemetry gate binding, the gate config resolution, the result's
// gate echo) saw a raw string that never equals "review". When emitPlan is
// present, the guard now normalizes options.gate before downstream use and
// rejects non-canonical strings without coercion. Omission keeps the legacy
// pass-through behavior covered below.
test("consolidateGateFanin normalizes a programmatic gate: 'REVIEW' and processes the round as review, not preApproval", async () => {
  await withFindingsDir(
    { "scope.json": { angle: "scope", verdict: "clean", findings: [], headSha: TELEMETRY_HEAD } },
    async (dir) => {
      const planDir = await mkdtemp(path.join(os.tmpdir(), "emit-plan-review-case-"));
      const tdir = await mkdtemp(path.join(os.tmpdir(), "cache-telemetry-review-case-"));
      try {
        const unit = { ...matchingEmitPlan().units[0], scope: "review-scope", angles: ["scope"], workOrderRef: `review:o/r#7:review:${TELEMETRY_HEAD}:review-scope` };
        const planPath = await writeEmitPlan(planDir, { ...matchingEmitPlan(), headSha: TELEMETRY_HEAD, units: [unit] });
        await writeEmitPlanReceipt(planDir, unit);
        await writeEmitPlanLayoutRecord(planDir, unit, "review", TELEMETRY_HEAD);
        // A cache-telemetry artifact stamped gate: "review" (this normalized
        // round's real gate). Under the old bug, gate: "REVIEW" reached the
        // cache-telemetry gate compare as the raw "REVIEW" string and was
        // REJECTED ("REVIEW" !== "review") even though the round was genuinely
        // review — the observable gate-dependent behavior the round spelling
        // drives.
        const evidence = buildCacheTelemetryEvidence({
          plan: buildReviewDispatchPlan({
            gate: "review",
            headSha: TELEMETRY_HEAD,
            sharedPrefixHash: SHARED_FP,
            requestGroups: [
              { model: "model-a", requestPrefixFingerprint: SHARED_FP, cacheBoundary: CACHE_BOUNDARY_AFTER_SHARED_PREFIX, ttlIntent: "1h", angles: ["scope"] },
            ],
            capabilities: { harness: "claude" },
          }),
          primerCacheCreations: [{ model: "model-a", primerForm: "lead_reviewer", tokens: 12000 }],
          reviewerCacheReads: [{ model: "model-a", angle: "scope", tokens: 200 }],
        });
        const telemetryPath = path.join(tdir, "cache-telemetry.json");
        await writeFile(telemetryPath, JSON.stringify(evidence), "utf8");
        const result = await consolidateGateFanin({
          findingsDir: await intoReviewsDir(dir, planDir, { ...matchingEmitPlan(), headSha: TELEMETRY_HEAD }),
          emitPlan: planPath,
          cacheTelemetry: telemetryPath,
          gate: "REVIEW",
          headSha: TELEMETRY_HEAD,
          tmpRoot: planDir,
          receiptTmpRoot: planDir,
        });
        // 1. The uppercase spelling passed the emit-plan key check (the guard
        //    normalizes for its compare) and the round proceeded — including
        //    the gate-bound cache-telemetry acceptance the raw "REVIEW"
        //    spelling used to break.
        assert.equal(result.ok, true);
        // 2. The round was processed as review: the result's gate echo is the
        //    normalized canonical spelling, not the caller's raw "REVIEW".
        assert.equal(result.gate, "review");
      } finally {
        await rm(planDir, { recursive: true, force: true }).catch(() => {});
        await rm(tdir, { recursive: true, force: true }).catch(() => {});
      }
    },
  );
});

test("consolidateGateFanin normalizes guarded gates but preserves gate pass-through when emitPlan is omitted", async () => {
  await withFindingsDir(
    { "coverage.json": { angle: "coverage", verdict: "clean", findings: [], headSha: EMIT_HEAD } },
    async (dir) => {
      const planDir = await mkdtemp(path.join(os.tmpdir(), "emit-plan-pad-gate-"));
      try {
        const planPath = await writeEmitPlan(planDir, matchingEmitPlan());
        await writeEmitPlanReceipt(planDir);
        await writeEmitPlanLayoutRecord(planDir);
        // Padded spelling: key check passes, gate normalized to "review".
        const result = await consolidateGateFanin({
          findingsDir: await intoReviewsDir(dir, planDir),
          emitPlan: planPath,
          gate: "  review  ",
          headSha: EMIT_HEAD,
          tmpRoot: planDir,
          receiptTmpRoot: planDir,
        });
        assert.equal(result.ok, true);
        assert.equal(result.gate, "review");
        // The guarded path still rejects a non-canonical gate.
        await assert.rejects(
          consolidateGateFanin({ findingsDir: dir, emitPlan: planPath, gate: "bogus", headSha: EMIT_HEAD }),
          (err) => err.message.includes("--emit-plan requires a canonical supported gate") && err.message.includes("bogus"),
        );
        // Without the optional guard, preserve the legacy programmatic path
        // exactly: the caller's gate string is passed through unchanged.
        const legacy = await consolidateGateFanin({ findingsDir: dir, gate: "bogus" });
        assert.equal(legacy.ok, true);
        assert.equal(legacy.gate, "bogus");
      } finally {
        await rm(planDir, { recursive: true, force: true }).catch(() => {});
      }
    },
  );
});

// Non-string plan gate regression (same finding): the plan's embedded gate must
// itself be a canonical gate string — e.g. gate: 123 in the plan file must
// fail closed, not coerce.
test("consolidateGateFanin fails closed on an emit-plan with a non-string gate (123)", async () => {
  await withFindingsDir(
    { "coverage.json": { angle: "coverage", verdict: "clean", findings: [], headSha: EMIT_HEAD } },
    async (dir) => {
      const planDir = await mkdtemp(path.join(os.tmpdir(), "emit-plan-num-plan-gate-"));
      try {
        const numericGate = { ...matchingEmitPlan(), gate: 123 };
        const planPath = await writeEmitPlan(planDir, numericGate);
        await assert.rejects(
          consolidateGateFanin({ findingsDir: dir, emitPlan: planPath, gate: "review", headSha: EMIT_HEAD }),
          (err) => err.message.startsWith("cannot verify emit-plan key") && err.message.includes('canonical string "gate"') && err.message.includes("123"),
        );
      } finally {
        await rm(planDir, { recursive: true, force: true }).catch(() => {});
      }
    },
  );
});

test("consolidateGateFanin preserves pre-existing --out/--ledger-out on emit-plan key mismatch", async () => {
  await withFindingsDir(
    { "coverage.json": { angle: "coverage", verdict: "clean", findings: [], headSha: EMIT_HEAD } },
    async (dir) => {
      const planDir = await mkdtemp(path.join(os.tmpdir(), "emit-plan-stale-out-"));
      try {
        const wrongGate = { ...matchingEmitPlan(), gate: "draft_gate" };
        const planPath = await writeEmitPlan(planDir, wrongGate);
        // Pre-existing outputs from an earlier round at the same paths.
        const outPath = path.join(planDir, "out", "findings.json");
        const ledgerPath = path.join(planDir, "out", "ledger.json");
        await mkdir(path.dirname(outPath), { recursive: true });
        const priorOut = JSON.stringify({ prior: "findings" });
        const priorLedger = JSON.stringify({ prior: "ledger" });
        await writeFile(outPath, priorOut, "utf8");
        await writeFile(ledgerPath, priorLedger, "utf8");
        await assert.rejects(
          consolidateGateFanin({
            findingsDir: dir,
            emitPlan: planPath,
            gate: "review",
            headSha: EMIT_HEAD,
            out: outPath,
            ledgerOut: ledgerPath,
          }),
          (err) => err.message.includes("is stamped for gate") && err.message.includes("this round consolidates gate review"),
        );
        assert.equal(await readFile(outPath, "utf8"), priorOut);
        assert.equal(await readFile(ledgerPath, "utf8"), priorLedger);
      } finally {
        await rm(planDir, { recursive: true, force: true }).catch(() => {});
      }
    },
  );
});

test("consolidate-fanin CLI: --emit-plan without --gate/--head-sha preserves pre-existing outputs", async () => {
  await withFindingsDir(
    { "coverage.json": { angle: "coverage", verdict: "clean", findings: [], headSha: EMIT_HEAD } },
    async (dir) => {
      const planDir = await mkdtemp(path.join(os.tmpdir(), "emit-plan-pair-cli-"));
      try {
        const planPath = await writeEmitPlan(planDir, matchingEmitPlan());
        // Pre-existing outputs from an earlier round at the same paths.
        const outPath = path.join(planDir, "out", "findings.json");
        const ledgerPath = path.join(planDir, "out", "ledger.json");
        await mkdir(path.dirname(outPath), { recursive: true });
        const priorOut = JSON.stringify({ prior: "findings" });
        const priorLedger = JSON.stringify({ prior: "ledger" });
        await writeFile(outPath, priorOut, "utf8");
        await writeFile(ledgerPath, priorLedger, "utf8");
        const cliResult = await runNode(
          path.join(import.meta.dirname, "..", "..", "scripts", "loop", "consolidate-fanin.mjs"),
          [
            "--findings-dir", dir,
            "--emit-plan", planPath,
            "--out", outPath,
            "--ledger-out", ledgerPath,
          ],
        );
        assert.equal(cliResult.code, 1);
        const payload = JSON.parse(cliResult.stderr);
        assert.equal(payload.ok, false);
        assert.match(payload.error, /--emit-plan requires both --gate and --head-sha/);
        assert.equal(await readFile(outPath, "utf8"), priorOut);
        assert.equal(await readFile(ledgerPath, "utf8"), priorLedger);
      } finally {
        await rm(planDir, { recursive: true, force: true }).catch(() => {});
      }
    },
  );
});

test("consolidate-fanin CLI: --emit-plan key mismatch preserves pre-existing outputs", async () => {
  await withFindingsDir(
    { "coverage.json": { angle: "coverage", verdict: "clean", findings: [], headSha: EMIT_HEAD } },
    async (dir) => {
      const planDir = await mkdtemp(path.join(os.tmpdir(), "emit-plan-stale-cli-"));
      try {
        const wrongGate = { ...matchingEmitPlan(), gate: "draft_gate" };
        const planPath = await writeEmitPlan(planDir, wrongGate);
        const outPath = path.join(planDir, "out", "findings.json");
        const ledgerPath = path.join(planDir, "out", "ledger.json");
        await mkdir(path.dirname(outPath), { recursive: true });
        const priorOut = JSON.stringify({ prior: "findings" });
        const priorLedger = JSON.stringify({ prior: "ledger" });
        await writeFile(outPath, priorOut, "utf8");
        await writeFile(ledgerPath, priorLedger, "utf8");
        const cliResult = await runNode(
          path.join(import.meta.dirname, "..", "..", "scripts", "loop", "consolidate-fanin.mjs"),
          [
            "--findings-dir", dir,
            "--emit-plan", planPath,
            "--gate", "review",
            "--head-sha", EMIT_HEAD,
            "--out", outPath,
            "--ledger-out", ledgerPath,
          ],
        );
        assert.equal(cliResult.code, 1);
        const payload = JSON.parse(cliResult.stderr);
        assert.equal(payload.ok, false);
        assert.match(payload.error, /is stamped for gate "draft_gate" but this round consolidates gate review/);
        assert.equal(await readFile(outPath, "utf8"), priorOut);
        assert.equal(await readFile(ledgerPath, "utf8"), priorLedger);
      } finally {
        await rm(planDir, { recursive: true, force: true }).catch(() => {});
      }
    },
  );
});

// End-to-end regression: the REAL emit CLI writes the keyed plan for a round,
// then the REAL consolidate-fanin CLI consumes it with a matching key and
// produces the expected consolidated outputs — the producer/consumer
// round-trip through the shared keyed path.
test("emit CLI then consolidate-fanin CLI with --emit-plan: one round end to end", async () => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), "emit-plan-e2e-"));
  try {
    const HEAD_SHA = "c".repeat(40);
    const GATE = "review";
    const REPO = "o/r";
    const PR = "7";
    const PREFIX_BYTES = "## Invariant prefix\nrepo: o/r\nhead: c\n";
    const dir = path.join(workDir, "tmp", "gate-context", "o-r", "pr-7");
    await mkdir(dir, { recursive: true });
    // A .devloops pins the pull's checkout root to workDir, even when TMPDIR sits inside a git checkout.
    await writeFile(path.join(workDir, ".devloops"), "version: 1\n", "utf8");
    await writeFile(path.join(dir, `${GATE}-${HEAD_SHA}.briefing-prefix.txt`), PREFIX_BYTES, "utf8");
    await writeFile(path.join(dir, `${GATE}-${HEAD_SHA}.briefing-volatile.txt`), "# volatile tail\n", "utf8");
    await writeFile(
      path.join(dir, `${GATE}-${HEAD_SHA}.json`),
      JSON.stringify({ fanout: { groups: [{ name: "coverage", angles: ["coverage"] }] } }),
      "utf8",
    );
    const emit = await runNode(
      path.join(import.meta.dirname, "..", "..", "scripts", "github", "emit-fanout-dispatch.mjs"),
      ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA],
      { cwd: workDir },
    );
    assert.equal(emit.code, 0, emit.stderr);
    const emitPayload = JSON.parse(emit.stdout);
    assert.equal(emitPayload.count, 1);
    const planPath = path.join(dir, `${GATE}-${HEAD_SHA}.emit-plan.json`);
    assert.ok(existsSync(planPath), "the keyed emit-plan artifact exists");
    const [unit] = emitPayload.units;
    const pulled = await runNode(
      path.join(import.meta.dirname, "..", "..", "scripts", "github", "pull-work-order.mjs"),
      [unit.executionIdentity],
      { cwd: workDir },
    );
    assert.equal(pulled.code, 0, pulled.stdout + pulled.stderr);
    const templatePulled = await runNode(path.join(import.meta.dirname, "..", "..", "scripts", "github", "pull-work-order.mjs"), ["--role", "review", unit.executionIdentity], { cwd: workDir });
    assert.equal(templatePulled.code, 0, templatePulled.stdout + templatePulled.stderr);

    // The canonical per-angle findings dir, stamped for the head.
    const findingsDir = buildGateReviewsDir({ repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, tmpRoot: path.join(workDir, "tmp") });
    await mkdir(findingsDir, { recursive: true });
    await writeFile(
      path.join(findingsDir, "coverage.json"),
      JSON.stringify({ angle: "coverage", verdict: "clean", findings: [], headSha: HEAD_SHA, executionIdentity: unit.executionIdentity }),
      "utf8",
    );
    const outPath = path.join(workDir, "out", "findings.json");
    const ledgerPath = path.join(workDir, "out", "ledger.json");
    const cliResult = await runNode(
      path.join(import.meta.dirname, "..", "..", "scripts", "loop", "consolidate-fanin.mjs"),
      [
        "--findings-dir", findingsDir,
        "--emit-plan", planPath,
        "--gate", GATE,
        "--head-sha", HEAD_SHA,
        "--out", outPath,
        "--ledger-out", ledgerPath,
        "--tmp-root", path.join(workDir, "tmp"),
      ],
      { cwd: workDir },
    );
    assert.equal(cliResult.code, 0, cliResult.stderr);
    const payload = JSON.parse(cliResult.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.overallVerdict, "clean");
    assert.deepEqual(payload.severityCounts, { high: 0, medium: 0, low: 0, question: 0, nit: 0 });
    assert.ok(JSON.parse(await readFile(outPath, "utf8")));
    assert.ok(JSON.parse(await readFile(ledgerPath, "utf8")));
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
});

// pr-checklist mandatory-angle upsert
// ---------------------------------------------------------------------------

test("consolidateGateFanin rejects a --pr-checklist value other than \"clean\"", async () => {
  await withFindingsDir(
    { "dry.json": { angle: "dry", verdict: "clean", findings: [] } },
    async (dir) => {
      await assert.rejects(
        () => consolidateGateFanin({ findingsDir: dir, prChecklist: '{"angle":"scope","verdict":"findings_present","findings":[]}' }),
        /accepts only "clean"/,
      );
    },
  );
});

test("consolidateGateFanin upserts a clean pr-checklist angle when missing", async () => {
  await withFindingsDir(
    { "dry.json": { angle: "dry", verdict: "clean", findings: [] } },
    async (dir) => {
      const result = await consolidateGateFanin({ findingsDir: dir, prChecklist: "clean" });
      assert.deepEqual(
        result.angles.find((a) => a.angle === "pr-checklist"),
        { angle: "pr-checklist", verdict: "clean", findingCount: 0 },
      );
      assert.equal(result.overallVerdict, "clean");
    },
  );
});

test("consolidateGateFanin does not upsert pr-checklist when an artifact already covers it", async () => {
  await withFindingsDir(
    {
      "pr-checklist.json": {
        angle: "pr-checklist",
        verdict: "findings_present",
        findings: [{ severity: "must-fix", summary: "checklist gap" }],
      },
    },
    async (dir) => {
      const result = await consolidateGateFanin({ findingsDir: dir, prChecklist: "clean" });
      assert.equal(result.angles.length, 1);
      assert.equal(result.angles[0].findingCount, 1);
    },
  );
});

// ---------------------------------------------------------------------------
// --carried-angles upsert: a carry-forward plan's `carried` angles got no
// Phase 2 artifact and would otherwise be invisible to findingsJson/
// checkFanoutAngleCoverage/the posted verdict comment — indistinguishable
// from a truncated fan-out.
//
// must-fix (gate-evidence): --carried-angles is proof-carrying, not a bare
// trust-me list — it REQUIRES --gate and --carry-forward-plan
// (resolve-angle-carry-forward.mjs's own "carried" evidence) and is checked
// against BOTH the gate's configured mandatory angles and the proven plan
// before it is allowed to mint a clean entry. See the fail-closed tests below.
// ---------------------------------------------------------------------------

// Isolated repoRoot with a minimal .devloops: this repo's shipped
// extension-defaults.yaml always contributes the draft gate's own mandatory
// angle ("pr-description") regardless of repoRoot (D3 name-merge across
// config layers), so an empty/minimal override here is enough to get a real,
// known mandatoryAngles set without hand-writing angle entries.
async function withMinimalConfigRepoRoot(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "consolidate-fanin-cfgroot-"));
  try {
    await writeFile(path.join(dir, ".devloops"), "version: 1\n", "utf8");
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function carryForwardPlanJson(angles, { carriedFromHead = "a".repeat(40) } = {}) {
  return JSON.stringify({ carried: angles.map((angle) => ({ angle, carriedFromHead, reason: "test fixture" })) });
}

// Issue 3436: --carry-forward-plan-file is the one carry-forward input; a test passes the plan through a file.
async function withPlanFile(planJson, fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "carry-plan-input-"));
  try {
    const planFile = path.join(dir, "plan.json");
    await writeFile(planFile, planJson, "utf8");
    return await fn(planFile);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("parseConsolidateFaninCliArgs parses --carried-angles + --carry-forward-plan-file together", async () => {
  await withPlanFile(carryForwardPlanJson(["correctness", "docs"]), (planFile) => {
    const result = parseConsolidateFaninCliArgs([
      "--findings-dir", "/tmp/x",
      "--gate", "draft_gate",
      "--carried-angles", '["correctness","docs"]',
      "--carry-forward-plan-file", planFile,
    ]);
    assert.deepEqual(result.carriedAngles, ["correctness", "docs"]);
    assert.deepEqual(result.carryForwardPlan.map((e) => e.angle), ["correctness", "docs"]);
  });
});

test("parseConsolidateFaninCliArgs no longer accepts the inline --carry-forward-plan flag", () => {
  assert.throws(
    () => parseConsolidateFaninCliArgs(["--findings-dir", "/tmp/x", "--carry-forward-plan", carryForwardPlanJson(["docs"])]),
    (err) => /Unknown argument: --carry-forward-plan$/.test(err.message) && /--help/.test(err.recovery),
  );
});

test("parseConsolidateFaninCliArgs reads --carry-forward-plan-file off the command line", async () => {
  await withPlanFile(carryForwardPlanJson(["config-drift"]), (planFile) => {
    const fromFile = parseConsolidateFaninCliArgs(["--findings-dir", "/tmp/x", "--gate", "draft_gate", "--carried-angles", '["config-drift"]', "--carry-forward-plan-file", planFile]);
    assert.equal(fromFile.carryForwardPlan[0].angle, "config-drift");
  });
});

test("parseConsolidateFaninCliArgs refuses an unreadable plan file, naming a recovery", () => {
  assert.throws(
    () => parseConsolidateFaninCliArgs(["--findings-dir", "/tmp/x", "--carry-forward-plan-file", "/nonexistent/plan.json"]),
    /could not be read.*Recovery:/,
  );
});

test("parseConsolidateFaninCliArgs refuses a repeated --carry-forward-plan-file as given more than once", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "carry-plan-dup-"));
  try {
    const planFile = path.join(dir, "plan.json");
    await writeFile(planFile, carryForwardPlanJson(["docs"]), "utf8");
    assert.throws(
      () => parseConsolidateFaninCliArgs(["--findings-dir", "/tmp/x", "--carry-forward-plan-file", planFile, "--carry-forward-plan-file", planFile]),
      (err) => /given more than once/.test(err.message) && !/mutually exclusive/.test(err.message),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("parseConsolidateFaninCliArgs names a recovery for an empty or malformed --carry-forward-plan-file", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "carry-plan-bad-"));
  try {
    const empty = path.join(dir, "empty.json");
    await writeFile(empty, "", "utf8");
    assert.throws(
      () => parseConsolidateFaninCliArgs(["--findings-dir", "/tmp/x", "--carry-forward-plan-file", empty]),
      /must be JSON.*Recovery:.*resolve-angle-carry-forward\.mjs.*--gate review.*write-gate-context\.mjs/,
    );
    const wrongShape = path.join(dir, "shape.json");
    await writeFile(wrongShape, '{"nope":1}', "utf8");
    assert.throws(
      () => parseConsolidateFaninCliArgs(["--findings-dir", "/tmp/x", "--carry-forward-plan-file", wrongShape]),
      /--carry-forward-plan-file must have a "carried" array.*Recovery:.*resolve-angle-carry-forward\.mjs.*--gate review.*write-gate-context\.mjs/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("parseConsolidateFaninCliArgs refuses a relative --carry-forward-plan-file and accepts an absolute one", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "carry-plan-abs-"));
  try {
    const planFile = path.join(dir, "plan.json");
    await writeFile(planFile, carryForwardPlanJson(["docs"]), "utf8");
    const base = ["--findings-dir", "/tmp/x", "--gate", "draft_gate", "--carried-angles", '["docs"]'];
    assert.deepEqual(parseConsolidateFaninCliArgs([...base, "--carry-forward-plan-file", planFile]).carriedAngles, ["docs"]);
    for (const rejected of ["tmp/gate-context/o-r/pr-7/draft_gate-abc.carry-forward-plan.json", "./plan.json", ""]) {
      assert.throws(
        () => parseConsolidateFaninCliArgs([...base, "--carry-forward-plan-file", rejected]),
        /(must be an absolute path.*Recovery:|Missing value for --carry-forward-plan-file)/,
      );
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("parseConsolidateFaninCliArgs refuses a plan file whose identity differs from the round, in either flag order", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "carry-plan-id-"));
  try {
    const plan = JSON.parse(carryForwardPlanJson(["docs"]));
    const planFile = path.join(dir, "plan.json");
    await writeFile(planFile, JSON.stringify({ ...plan, headSha: "c".repeat(40), gate: "draft_gate" }), "utf8");
    const round = ["--findings-dir", "/tmp/x", "--gate", "draft_gate", "--carried-angles", '["docs"]'];
    assert.throws(
      () => parseConsolidateFaninCliArgs([...round, "--head-sha", "d".repeat(40), "--carry-forward-plan-file", planFile]),
      /headSha.*does not match this round.*Recovery:/,
    );
    assert.throws(
      () => parseConsolidateFaninCliArgs(["--carry-forward-plan-file", planFile, ...round, "--head-sha", "d".repeat(40)]),
      /does not match this round/,
    );
    assert.deepEqual(
      parseConsolidateFaninCliArgs([...round, "--head-sha", "c".repeat(40), "--carry-forward-plan-file", planFile]).carriedAngles,
      ["docs"],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("parseConsolidateFaninCliArgs rejects unparseable/non-array/empty-string --carried-angles", () => {
  assert.throws(
    () => parseConsolidateFaninCliArgs(["--findings-dir", "/tmp/x", "--carried-angles", "not json"]),
    /--carried-angles must be a JSON array/,
  );
  assert.throws(
    () => parseConsolidateFaninCliArgs(["--findings-dir", "/tmp/x", "--carried-angles", '{"angle":"docs"}']),
    /--carried-angles must be a JSON array of non-empty angle-name strings/,
  );
  assert.throws(
    () => parseConsolidateFaninCliArgs(["--findings-dir", "/tmp/x", "--carried-angles", '["docs",""]']),
    /--carried-angles must be a JSON array of non-empty angle-name strings/,
  );
});

test("parseConsolidateFaninCliArgs parses --resolved-angles", () => {
  const result = parseConsolidateFaninCliArgs([
    "--findings-dir", "/tmp/x",
    "--resolved-angles", '["correctness","dry"]',
  ]);
  assert.deepEqual(result.resolvedAngles, ["correctness", "dry"]);
});

test("parseConsolidateFaninCliArgs rejects unparseable/non-array/empty-string --resolved-angles", () => {
  assert.throws(
    () => parseConsolidateFaninCliArgs(["--findings-dir", "/tmp/x", "--resolved-angles", "not json"]),
    /--resolved-angles must be a JSON array/,
  );
  assert.throws(
    () => parseConsolidateFaninCliArgs(["--findings-dir", "/tmp/x", "--resolved-angles", '{"angle":"dry"}']),
    /--resolved-angles must be a JSON array of non-empty angle-name strings/,
  );
  assert.throws(
    () => parseConsolidateFaninCliArgs(["--findings-dir", "/tmp/x", "--resolved-angles", '["dry",""]']),
    /--resolved-angles must be a JSON array of non-empty angle-name strings/,
  );
});

// #1783: checkFanoutAngleCoverage's own mandatory-angle check misses a wrong
// carry-forward declaration naming only a NON-mandatory angle — it never
// looks past the caller-supplied mandatory subset. --resolved-angles is the
// fan-in-side backstop that protects every resolved angle, not just the
// mandatory ones.
test("consolidateGateFanin refuses a clean verdict when --resolved-angles names a wrongly-carried NON-mandatory angle with no artifact and no proven carry", async () => {
  await withFindingsDir(
    { "correctness.json": { angle: "correctness", verdict: "clean", findings: [] } },
    async (dir) => {
      // "dry" is part of this round's resolved set but was neither reviewed
      // (no artifact) nor declared carried — exactly the gap a wrong
      // write-gate-context.mjs --carried-angles list leaves behind.
      await assert.rejects(
        () => consolidateGateFanin({ findingsDir: dir, resolvedAngles: ["correctness", "dry"] }),
        /GATE-EXEC-RESOLVED-ANGLE-EVIDENCE.*"clean".*dry/s,
      );
    },
  );
});

test("consolidateGateFanin passes when every --resolved-angles angle has a real artifact or a proven carry", async () => {
  await withMinimalConfigRepoRoot(async (repoRoot) => {
    await withFindingsDir(
      { "correctness.json": { angle: "correctness", verdict: "clean", findings: [] } },
      async (dir) => {
        const result = await consolidateGateFanin({
          findingsDir: dir,
          gate: "draft_gate",
          repoRoot,
          carriedAngles: ["dry"],
          carryForwardPlan: JSON.parse(carryForwardPlanJson(["dry"])).carried,
          resolvedAngles: ["correctness", "dry"],
        });
        assert.equal(result.overallVerdict, "clean");
        assert.deepEqual(result.angles.map((a) => a.angle).sort(), ["correctness", "dry"]);
      },
    );
  });
});

// #1783: the resolved-angle-evidence backstop only guards a "clean" round — a
// round that already computed findings_present must NOT be refused for a
// missing resolved angle (that would mask the real findings behind a
// RESOLVED-ANGLE error). Pins the `consolidated.verdict === "clean"` skip.
test("consolidateGateFanin does NOT apply --resolved-angles refusal on a findings_present round", async () => {
  await withMinimalConfigRepoRoot(async (repoRoot) => {
    await withFindingsDir(
      {
        "correctness.json": {
          angle: "correctness",
          verdict: "findings_present",
          findings: [{ severity: "must-fix", summary: "real defect", file: "src/a.mjs", line: 1 }],
        },
      },
      async (dir) => {
        // "dry" has neither an artifact nor a proven carry — on a clean round
        // this refuses, but here the round is already findings_present.
        const result = await consolidateGateFanin({
          findingsDir: dir,
          gate: "draft_gate",
          repoRoot,
          resolvedAngles: ["correctness", "dry"],
        });
        assert.equal(result.overallVerdict, "findings_present");
      },
    );
  });
});

test("parseConsolidateFaninCliArgs rejects a malformed --carry-forward-plan-file", async () => {
  const refuse = (planJson, pattern) => withPlanFile(planJson, async (planFile) => {
    assert.throws(() => parseConsolidateFaninCliArgs(["--findings-dir", "/tmp/x", "--carry-forward-plan-file", planFile]), pattern);
  });
  await refuse("not json", /--carry-forward-plan-file must be JSON/);
  await refuse('["docs"]', /carried\[0\] must be an object with non-empty string "angle" and "carriedFromHead"/);
  await refuse('"not-an-object-or-array"', /--carry-forward-plan-file must be a JSON object with a "carried" array, or a bare JSON array/);
  await refuse('{"notCarried":[]}', /--carry-forward-plan-file must have a "carried" array/);
  await refuse('{"carried":[{"angle":"docs"}]}', /carried\[0\] must be an object with non-empty string "angle" and "carriedFromHead"/);
  await refuse('{"carried":[{"angle":"docs","carriedFromHead":"not-a-sha"}]}', /carried\[0\]\.carriedFromHead must be a 7-64 char hex SHA/);
});

// contract-surface (worth-fixing-now): the shipped Phase 3 procedure, this
// CLI's own --help, and its former error text all documented --carry-forward-plan
// as accepting "resolve-angle-carry-forward.mjs's own result, or at least its
// `carried` array" — but the parser rejected a bare array outright. Accept it
// (normalized to `{ carried: <array> }`) so that documented shorthand is true,
// rather than rewriting four doc/error-text sites to instead demand the
// wrapper object.
test("parseConsolidateFaninCliArgs accepts a bare JSON array as --carry-forward-plan-file", async () => {
  await withPlanFile('[{"angle":"docs","carriedFromHead":"AAA1234"}]', (planFile) => {
    const result = parseConsolidateFaninCliArgs([
      "--findings-dir", "/tmp/x",
      "--gate", "draft_gate",
      "--carried-angles", '["docs"]',
      "--carry-forward-plan-file", planFile,
    ]);
    assert.deepEqual(result.carryForwardPlan, [{ angle: "docs", carriedFromHead: "aaa1234" }]);
  });
});

test("parseConsolidateFaninCliArgs rejects --carried-angles / --carry-forward-plan-file / --gate given without each other", async () => {
  assert.throws(
    () => parseConsolidateFaninCliArgs(["--findings-dir", "/tmp/x", "--gate", "draft_gate", "--carried-angles", '["docs"]']),
    /--carried-angles requires --carry-forward-plan-file \(resolve-angle-carry-forward/,
  );
  await withPlanFile(carryForwardPlanJson(["docs"]), (planFile) => {
    assert.throws(
      () => parseConsolidateFaninCliArgs(["--findings-dir", "/tmp/x", "--gate", "draft_gate", "--carry-forward-plan-file", planFile]),
      /--carry-forward-plan-file was given without --carried-angles/,
    );
    assert.throws(
      () => parseConsolidateFaninCliArgs(["--findings-dir", "/tmp/x", "--carried-angles", '["docs"]', "--carry-forward-plan-file", planFile]),
      /--carried-angles requires --gate/,
    );
  });
});

test("consolidateGateFanin upserts a carriedFromHead-marked clean entry for every carried angle with no real artifact", async () => {
  await withMinimalConfigRepoRoot(async (repoRoot) => {
    await withFindingsDir(
      { "docs.json": { angle: "docs", verdict: "clean", findings: [] } },
      async (dir) => {
        const result = await consolidateGateFanin({
          findingsDir: dir,
          gate: "draft_gate",
          repoRoot,
          carriedAngles: ["correctness", "coverage"],
          carryForwardPlan: JSON.parse(carryForwardPlanJson(["correctness", "coverage"], { carriedFromHead: "b".repeat(40) })).carried,
        });
        assert.deepEqual(
          result.angles.map((a) => a.angle).sort(),
          ["correctness", "coverage", "docs"],
        );
        // Carried entries are marked; the freshly reviewed "docs" entry is not.
        assert.deepEqual(
          result.findingsJson.find((a) => a.angle === "correctness"),
          { angle: "correctness", verdict: "clean", findings: [], carriedFromHead: "b".repeat(40) },
        );
        assert.equal(result.angles.find((a) => a.angle === "correctness").carriedFromHead, "b".repeat(40));
        assert.equal(result.angles.find((a) => a.angle === "docs").carriedFromHead, undefined);
        assert.equal(result.overallVerdict, "clean");
      },
    );
  });
});

// ---------------------------------------------------------------------------
// ADR 3959: only a clean angle carries. A plan entry that carries a
// findings_present verdict or findings is refused, so the round re-runs it.
// ---------------------------------------------------------------------------

test("consolidateGateFanin refuses a --carry-forward-plan entry that carries a findings_present angle with its findings", async () => {
  await withMinimalConfigRepoRoot(async (repoRoot) => {
    await withFindingsDir({}, async (dir) => {
      await assert.rejects(
        () => consolidateGateFanin({
          findingsDir: dir,
          gate: "draft_gate",
          repoRoot,
          carriedAngles: ["coverage"],
          carryForwardPlan: [{ angle: "coverage", carriedFromHead: "b".repeat(40), prevVerdict: "findings_present", findings: [{ severity: "must-fix", summary: "still open from a prior round" }] }],
        }),
        /prevVerdict must be "clean" \(only a clean angle carries forward\)/,
      );
    });
  });
});

test("consolidateGateFanin upserts every carried angle clean with no findings", async () => {
  await withMinimalConfigRepoRoot(async (repoRoot) => {
    await withFindingsDir(
      { "docs.json": { angle: "docs", verdict: "clean", findings: [] } },
      async (dir) => {
        const result = await consolidateGateFanin({
          findingsDir: dir,
          gate: "draft_gate",
          repoRoot,
          carriedAngles: ["coverage"],
          carryForwardPlan: [{ angle: "coverage", carriedFromHead: "b".repeat(40), prevVerdict: "clean" }],
        });
        assert.deepEqual(result.findingsJson.find((a) => a.angle === "coverage"), { angle: "coverage", verdict: "clean", findings: [], carriedFromHead: "b".repeat(40) });
      },
    );
  });
});

// Fail-closed: a "clean" carry must never smuggle findings through — that would
// hide a real finding behind an approval-looking entry.
test("consolidateGateFanin refuses a --carry-forward-plan entry declaring clean with non-empty findings", async () => {
  await withMinimalConfigRepoRoot(async (repoRoot) => {
    await withFindingsDir({}, async (dir) => {
      await assert.rejects(
        () => consolidateGateFanin({
          findingsDir: dir,
          gate: "draft_gate",
          repoRoot,
          carriedAngles: ["correctness"],
          carryForwardPlan: [{ angle: "correctness", carriedFromHead: "a".repeat(40), prevVerdict: "clean", findings: [{ severity: "must-fix", summary: "smuggled" }] }],
        }),
        /carries a "findings" payload \(non-empty array\)/,
      );
    });
  });
});

// Fail-closed, the same defect from the omitted-field side: a plan entry
// carrying real findings but NO prevVerdict at all must not fall through the
// `entry.prevVerdict !== undefined` gate and get upserted as a clean/[] entry
// — that would silently convert an open finding into a pass, the exact class
// this whole contract exists to forbid.
test("consolidateGateFanin refuses a --carry-forward-plan entry with findings but no prevVerdict", async () => {
  await withMinimalConfigRepoRoot(async (repoRoot) => {
    await withFindingsDir({}, async (dir) => {
      await assert.rejects(
        () => consolidateGateFanin({
          findingsDir: dir,
          gate: "draft_gate",
          repoRoot,
          carriedAngles: ["correctness"],
          carryForwardPlan: [{ angle: "correctness", carriedFromHead: "a".repeat(40), findings: [{ severity: "must-fix", summary: "smuggled" }] }],
        }),
        /carries a "findings" payload \(non-empty array\)/,
      );
    });
  });
});

// Fail-closed, the malformed-payload variant of the same omitted-field gap:
// a plan entry with NO prevVerdict whose "findings" is present but not a
// well-formed non-empty array (a string/object payload, not an array at all)
// must not fall through to the clean/[] default either — only the exact
// non-empty-array shape is caught by the check above, so a malformed
// findings payload without prevVerdict would otherwise slip past silently.
test("consolidateGateFanin refuses a --carry-forward-plan entry with malformed (non-array) findings and no prevVerdict", async () => {
  await withMinimalConfigRepoRoot(async (repoRoot) => {
    await withFindingsDir({}, async (dir) => {
      await assert.rejects(
        () => consolidateGateFanin({
          findingsDir: dir,
          gate: "draft_gate",
          repoRoot,
          carriedAngles: ["correctness"],
          carryForwardPlan: [{ angle: "correctness", carriedFromHead: "a".repeat(40), findings: "not-an-array" }],
        }),
        /carried\[0\] carries a "findings" payload \(string\)/,
      );
    });
  });
});

test("consolidateGateFanin refuses a --carry-forward-plan entry with a malformed prevVerdict", async () => {
  await withMinimalConfigRepoRoot(async (repoRoot) => {
    await withFindingsDir({}, async (dir) => {
      await assert.rejects(
        () => consolidateGateFanin({
          findingsDir: dir,
          gate: "draft_gate",
          repoRoot,
          carriedAngles: ["correctness"],
          carryForwardPlan: [{ angle: "correctness", carriedFromHead: "a".repeat(40), prevVerdict: "somehow-clean" }],
        }),
        /prevVerdict must be "clean"/,
      );
    });
  });
});

test("parseConsolidateFaninCliArgs rejects a findings_present prevVerdict on --carry-forward-plan-file", async () => {
  const plan = JSON.stringify({ carried: [{ angle: "docs", carriedFromHead: "a".repeat(40), prevVerdict: "findings_present", findings: [] }] });
  await withPlanFile(plan, (planFile) => {
    assert.throws(
      () => parseConsolidateFaninCliArgs(["--findings-dir", "/tmp/x", "--carry-forward-plan-file", planFile]),
      /prevVerdict must be "clean"/,
    );
  });
});

test("consolidateGateFanin refuses to relabel a prior-head findings artifact as carried for a declared carried angle", async () => {
  await withMinimalConfigRepoRoot(async (repoRoot) => {
    await withFindingsDir(
      {
        "correctness.json": {
          angle: "correctness",
          verdict: "findings_present",
          findings: [{ severity: "must-fix", summary: "stale finding, not carried" }],
        },
      },
      async (dir) => {
        await assert.rejects(
          consolidateGateFanin({
            findingsDir: dir,
            gate: "draft_gate",
            repoRoot,
            carriedAngles: ["correctness"],
            carryForwardPlan: JSON.parse(carryForwardPlanJson(["correctness"])).carried,
          }),
          /prior-head artifact is not clean.*only a clean angle carries/,
        );
      },
    );
  });
});

// A real artifact whose angle collides with a carried name only by case or by
// a `-delta-at-...` suffix must still suppress the synthetic upsert (base-name
// + case-insensitive match, same rule resolve-angle-carry-forward.mjs's own
// attribution uses) — an exact-string check would duplicate the angle.
test("consolidateGateFanin suppresses the carried upsert for a case-drifted/delta-suffixed real artifact", async () => {
  await withMinimalConfigRepoRoot(async (repoRoot) => {
    await withFindingsDir(
      {
        "coverage.json": {
          angle: "Coverage-delta-at-abc123",
          verdict: "findings_present",
          findings: [{ severity: "worth-fixing-now", summary: "real, case/delta-drifted" }],
        },
      },
      async (dir) => {
        const result = await consolidateGateFanin({
          findingsDir: dir,
          gate: "draft_gate",
          repoRoot,
          carriedAngles: ["coverage"],
          carryForwardPlan: JSON.parse(carryForwardPlanJson(["coverage"])).carried,
        });
        assert.equal(result.angles.length, 1, "the real (case/delta-drifted) artifact must not get a duplicate synthetic clean row");
        assert.equal(result.angles[0].angle, "Coverage-delta-at-abc123");
        assert.equal(result.angles[0].findingCount, 1);
      },
    );
  });
});

// must-fix (gate-evidence, consolidate-fanin.mjs:641): a gate's configured
// MANDATORY angle can never legitimately appear in a carry-forward plan
// (resolve-angle-carry-forward.mjs always forces it into mustRerun), so
// naming one in --carried-angles can only be a fabricated or stale list —
// refuse it even when a (necessarily fabricated) plan entry claims it.
test("consolidateGateFanin refuses a --carried-angles entry that is the gate's configured MANDATORY angle", async () => {
  await withMinimalConfigRepoRoot(async (repoRoot) => {
    await withFindingsDir(
      { "scope.json": { angle: "scope", verdict: "clean", findings: [] } },
      async (dir) => {
        await assert.rejects(
          () => consolidateGateFanin({
            findingsDir: dir,
            gate: "draft_gate",
            repoRoot,
            carriedAngles: ["pr-description"],
            carryForwardPlan: JSON.parse(carryForwardPlanJson(["pr-description"])).carried,
          }),
          /MANDATORY angles.*pr-description|pr-description.*MANDATORY/s,
        );
      },
    );
  });
});

// must-fix (gate-evidence/correctness, round 2): the ALWAYS_INCLUDE surface
// (gate-evidence, renderer-security, pr-description) is refused UNCONDITIONALLY
// — angleReviewSurface returns { kind: "always" } for these regardless of the
// gate's CONFIGURED mandatoryAngles set, so checking only mandatoryAngles (as a
// prior version did) let a plan naming gate-evidence/renderer-security mint a
// clean entry at draft_gate, where neither is configured mandatory.
test("consolidateGateFanin refuses gate-evidence and renderer-security for draft_gate even though neither is a configured mandatory angle there", async () => {
  await withMinimalConfigRepoRoot(async (repoRoot) => {
    for (const angle of ["gate-evidence", "renderer-security"]) {
      await withFindingsDir(
        { "scope.json": { angle: "scope", verdict: "clean", findings: [] } },
        async (dir) => {
          await assert.rejects(
            () => consolidateGateFanin({
              findingsDir: dir,
              gate: "draft_gate",
              repoRoot,
              carriedAngles: [angle],
              carryForwardPlan: JSON.parse(carryForwardPlanJson([angle])).carried,
            }),
            new RegExp(`${angle}.*never legitimately carry forward|can never legitimately carry forward.*${angle}`, "s"),
          );
        },
      );
    }
  });
});

// Same predicate, at pre_approval_gate: pr-description is not in THIS repo's
// configured preApproval mandatoryAngles (acceptance-criteria/yagni/
// contradiction-lens/pr-checklist are), but it is still hardcoded
// ALWAYS_INCLUDE and must still be refused.
test("consolidateGateFanin refuses pr-description for pre_approval_gate even though it is not that gate's configured mandatory angle", async () => {
  await withMinimalConfigRepoRoot(async (repoRoot) => {
    await withFindingsDir(
      { "scope.json": { angle: "scope", verdict: "clean", findings: [] } },
      async (dir) => {
        await assert.rejects(
          () => consolidateGateFanin({
            findingsDir: dir,
            gate: "pre_approval_gate",
            repoRoot,
            carriedAngles: ["pr-description"],
            carryForwardPlan: JSON.parse(carryForwardPlanJson(["pr-description"])).carried,
          }),
          /pr-description.*never legitimately carry forward|can never legitimately carry forward.*pr-description/s,
        );
      },
    );
  });
});

// must-fix (gate-evidence, round 3): a MANDATORY angle configured with case
// drift (e.g. "Correctness") must be refused exactly like its lowercase form —
// the compared key is base+lowercase, so the configured mandatory set is
// lowercased before feeding angleReviewSurface's alwaysRerun.
test("consolidateGateFanin refuses a case-drifted configured mandatory angle from a carry plan", async () => {
  const dir0 = await mkdtemp(path.join(os.tmpdir(), "consolidate-fanin-cfgroot-"));
  try {
    await writeFile(
      path.join(dir0, ".devloops"),
      "version: 1\ngates:\n  draft:\n    angles:\n      - name: Correctness\n        mandatory: true\n",
      "utf8",
    );
    await withFindingsDir(
      { "scope.json": { angle: "scope", verdict: "clean", findings: [] } },
      async (dir) => {
        await assert.rejects(
          () => consolidateGateFanin({
            findingsDir: dir,
            gate: "draft_gate",
            repoRoot: dir0,
            carriedAngles: ["correctness"],
            carryForwardPlan: JSON.parse(carryForwardPlanJson(["correctness"])).carried,
          }),
          /correctness.*never legitimately carry forward|can never legitimately carry forward.*correctness/si,
        );
      },
    );
  } finally {
    await rm(dir0, { recursive: true, force: true });
  }
});

// Copilot round (exact-name plan proof): a carried sibling sharing the base
// key (coverage-delta-at-<sha>) must NOT vouch for a name the plan never
// carried — the presence proof is exact-name, not base-collapsed.
test("consolidateGateFanin refuses a carried angle whose only plan sibling shares the base key", async () => {
  await withMinimalConfigRepoRoot(async (repoRoot) => {
    await withFindingsDir(
      { "scope.json": { angle: "scope", verdict: "clean", findings: [] } },
      async (dir) => {
        await assert.rejects(
          () => consolidateGateFanin({
            findingsDir: dir,
            gate: "draft_gate",
            repoRoot,
            carriedAngles: ["coverage"],
            carryForwardPlan: JSON.parse(carryForwardPlanJson(["coverage-delta-at-abc1234"])).carried,
          }),
          /coverage.*not present in the carry-forward plan/s,
        );
      },
    );
  });
});

// An unmapped/unknown angle name (angleReviewSurface -> { kind: "unknown" })
// must also be refused — resolve-angle-carry-forward.mjs's own producer never
// carries such a name either (fail-closed default), so a plan claiming
// otherwise can only be fabricated.
test("consolidateGateFanin refuses an unmapped/unknown --carried-angles entry", async () => {
  await withMinimalConfigRepoRoot(async (repoRoot) => {
    await withFindingsDir(
      { "scope.json": { angle: "scope", verdict: "clean", findings: [] } },
      async (dir) => {
        await assert.rejects(
          () => consolidateGateFanin({
            findingsDir: dir,
            gate: "draft_gate",
            repoRoot,
            carriedAngles: ["totally-bogus-unmapped-angle"],
            carryForwardPlan: JSON.parse(carryForwardPlanJson(["totally-bogus-unmapped-angle"])).carried,
          }),
          /totally-bogus-unmapped-angle.*no declared review surface|no declared review surface.*totally-bogus-unmapped-angle/s,
        );
      },
    );
  });
});

// must-fix (gate-evidence, consolidate-fanin.mjs:641): a carried name absent
// from the proven carry-forward plan is refused — the plan is the evidence
// that an angle was actually resolved as carried, not just typed in.
test("consolidateGateFanin refuses a --carried-angles entry absent from the carry-forward plan's carried list", async () => {
  await withMinimalConfigRepoRoot(async (repoRoot) => {
    await withFindingsDir(
      { "scope.json": { angle: "scope", verdict: "clean", findings: [] } },
      async (dir) => {
        await assert.rejects(
          () => consolidateGateFanin({
            findingsDir: dir,
            gate: "draft_gate",
            repoRoot,
            carriedAngles: ["correctness"],
            carryForwardPlan: JSON.parse(carryForwardPlanJson(["coverage"])).carried, // plan proves "coverage", not "correctness"
          }),
          /not present in the carry-forward plan/,
        );
      },
    );
  });
});

test("consolidateGateFanin fails closed when --carried-angles is given without --gate or --carry-forward-plan (parser bypassed)", async () => {
  await withFindingsDir(
    { "scope.json": { angle: "scope", verdict: "clean", findings: [] } },
    async (dir) => {
      await assert.rejects(
        () => consolidateGateFanin({ findingsDir: dir, carriedAngles: ["correctness"] }),
        /--carried-angles requires --gate/,
      );
      await assert.rejects(
        () => consolidateGateFanin({ findingsDir: dir, gate: "draft_gate", carriedAngles: ["correctness"] }),
        /--carried-angles requires --carry-forward-plan-file \(resolve-angle-carry-forward/,
      );
    },
  );
});

// coverage (consolidate-fanin.mjs:587): an all-angles-carried round — Phase 2
// dispatched nothing because Phase 1.2 carried every resolved angle — has a
// legitimately empty --findings-dir; it must consolidate the carried entries
// instead of throwing "contains no *.json findings artifacts".
test("consolidateGateFanin consolidates an all-carried round even with an empty --findings-dir", async () => {
  await withMinimalConfigRepoRoot(async (repoRoot) => {
    const emptyDir = await mkdtemp(path.join(os.tmpdir(), "consolidate-fanin-allcarried-"));
    try {
      const result = await consolidateGateFanin({
        findingsDir: emptyDir,
        gate: "draft_gate",
        repoRoot,
        carriedAngles: ["correctness", "coverage"],
        carryForwardPlan: JSON.parse(carryForwardPlanJson(["correctness", "coverage"])).carried,
      });
      assert.deepEqual(result.angles.map((a) => a.angle).sort(), ["coverage", "correctness"].sort());
      assert.equal(result.overallVerdict, "clean");
    } finally {
      await rm(emptyDir, { recursive: true, force: true });
    }
  });
});

// determinism (worth-fixing-now): two DISTINCT carried names sharing a
// base+lowercase key (a base angle and its `-delta-at-<sha>` re-review
// sibling — both legal, independently carry-forward-eligible rows per
// resolve-angle-carry-forward.mjs's own bucketed attribution) must BOTH
// upsert, regardless of --carried-angles array order. A prior version's
// upsert-suppression set was mutated inside the loop and collapsed the
// second-listed name into a no-op.
test("consolidateGateFanin upserts both carried entries when two distinct names share a base+lowercase key, in either array order", async () => {
  await withMinimalConfigRepoRoot(async (repoRoot) => {
    for (const angles of [["coverage", "coverage-delta-at-abc1234"], ["coverage-delta-at-abc1234", "coverage"]]) {
      await withFindingsDir(
        { "docs.json": { angle: "docs", verdict: "clean", findings: [] } },
        async (dir) => {
          const result = await consolidateGateFanin({
            findingsDir: dir,
            gate: "draft_gate",
            repoRoot,
            carriedAngles: angles,
            carryForwardPlan: JSON.parse(carryForwardPlanJson(angles)).carried,
          });
          assert.deepEqual(
            result.angles.map((a) => a.angle).sort(),
            ["coverage", "coverage-delta-at-abc1234", "docs"].sort(),
            `order ${JSON.stringify(angles)} must not drop either carried sibling`,
          );
        },
      );
    }
  });
});

// coverage (worth-fixing-now): the entry-shape check must be enforced INSIDE
// consolidateGateFanin too, not only on the parse path — a programmatic caller
// bypasses parseConsolidateFaninCliArgs (and its validateCarryForwardPlanShape
// call) entirely. Three previously-untested shapes: missing carriedFromHead
// (the SILENT defect — minted an unmarked clean row indistinguishable from a
// fresh review instead of failing closed), missing angle, and a null entry.
test("consolidateGateFanin fails closed on a malformed programmatic --carry-forward-plan entry (parser bypassed)", async () => {
  await withMinimalConfigRepoRoot(async (repoRoot) => {
    await withFindingsDir(
      { "docs.json": { angle: "docs", verdict: "clean", findings: [] } },
      async (dir) => {
        await assert.rejects(
          () => consolidateGateFanin({
            findingsDir: dir,
            gate: "draft_gate",
            repoRoot,
            carriedAngles: ["correctness"],
            carryForwardPlan: [{ angle: "correctness" }], // missing carriedFromHead
          }),
          /carried\[0\] must be an object with non-empty string "angle" and "carriedFromHead"/,
        );
        await assert.rejects(
          () => consolidateGateFanin({
            findingsDir: dir,
            gate: "draft_gate",
            repoRoot,
            carriedAngles: ["correctness"],
            carryForwardPlan: [{ carriedFromHead: "a".repeat(40) }], // missing angle
          }),
          /carried\[0\] must be an object with non-empty string "angle" and "carriedFromHead"/,
        );
        await assert.rejects(
          () => consolidateGateFanin({
            findingsDir: dir,
            gate: "draft_gate",
            repoRoot,
            carriedAngles: ["correctness"],
            carryForwardPlan: [null],
          }),
          /carried\[0\] must be an object with non-empty string "angle" and "carriedFromHead"/,
        );
      },
    );
  });
});

test("e2e: a legitimately carried, non-mandatory angle fills a gate's pool coverage check alongside a real artifact", async () => {
  await withMinimalConfigRepoRoot(async (repoRoot) => {
    await withFindingsDir(
      {
        "scope.json": { angle: "scope", verdict: "clean", findings: [] },
        "pr-description.json": { angle: "pr-description", verdict: "clean", findings: [] },
      },
      async (dir) => {
        const result = await consolidateGateFanin({
          findingsDir: dir,
          gate: "draft_gate",
          repoRoot,
          carriedAngles: ["dry"],
          carryForwardPlan: JSON.parse(carryForwardPlanJson(["dry"])).carried,
        });
        const coverage = checkFanoutAngleCoverage(result.findingsJson, {
          mandatoryAngles: ["pr-description"],
          pool: ["scope", "dry", "pr-description"],
        });
        assert.deepEqual(coverage, { missingMandatory: [], foreignAngles: [] });
      },
    );
  });
});

// ---------------------------------------------------------------------------
// defer -> deferred disposition derivation
// ---------------------------------------------------------------------------

test("consolidateGateFanin leaves nice-to-have findings unjudged", async () => {
  await withFindingsDir(
    {
      "naming.json": {
        angle: "naming",
        verdict: "findings_present",
        findings: [{ severity: "nice-to-have", summary: "style nit" }],
      },
    },
    async (dir) => {
      const result = await consolidateGateFanin({ findingsDir: dir });
      assert.equal(result.findings.length, 1);
      assert.equal(result.findings[0].severity, "low"); // "nice-to-have" input normalizes to canonical "low"
      assert.equal(result.findings[0].disposition, "unjudged");
    },
  );
});

// ---------------------------------------------------------------------------
// Fail-closed paths
// ---------------------------------------------------------------------------

test("consolidateGateFanin fails closed on a missing --findings-dir", async () => {
  await assert.rejects(
    () => consolidateGateFanin({ findingsDir: "/nonexistent/does-not-exist" }),
    /could not be read/,
  );
});

test("consolidateGateFanin fails closed on an empty --findings-dir", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "consolidate-fanin-empty-"));
  try {
    await assert.rejects(() => consolidateGateFanin({ findingsDir: dir }), /contains no \*\.json/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("consolidateGateFanin fails closed on an unparseable artifact", async () => {
  await withFindingsDir({ "bad.json": "{ this is not json" }, async (dir) => {
    await assert.rejects(() => consolidateGateFanin({ findingsDir: dir }), /not valid JSON/);
  });
});

test("consolidateGateFanin fails closed on a missing angle", async () => {
  await withFindingsDir({ "bad.json": { verdict: "clean", findings: [] } }, async (dir) => {
    await assert.rejects(() => consolidateGateFanin({ findingsDir: dir }), /missing "angle"/);
  });
});

test("consolidateGateFanin fails closed on a missing verdict", async () => {
  await withFindingsDir({ "bad.json": { angle: "scope", findings: [] } }, async (dir) => {
    await assert.rejects(() => consolidateGateFanin({ findingsDir: dir }), /missing "verdict"/);
  });
});

// ---------------------------------------------------------------------------
// Symlinked artifacts (must-fix regression: silently dropped before)
// ---------------------------------------------------------------------------

test("consolidateGateFanin includes a symlinked *.json artifact (not silently dropped)", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "consolidate-fanin-symlink-"));
  const targetDir = await mkdtemp(path.join(os.tmpdir(), "consolidate-fanin-symlink-target-"));
  try {
    const targetPath = path.join(targetDir, "correctness-real.json");
    await writeFile(
      targetPath,
      JSON.stringify({ angle: "correctness", verdict: "findings_present", findings: [{ severity: "must-fix", summary: "auth bypass" }] }),
      "utf8",
    );
    await symlink(targetPath, path.join(dir, "correctness.json"));
    await writeFile(path.join(dir, "clean.json"), JSON.stringify({ angle: "clean-angle", verdict: "clean", findings: [] }), "utf8");

    const result = await consolidateGateFanin({ findingsDir: dir });
    assert.equal(result.overallVerdict, "findings_present");
    assert.equal(result.severityCounts.high, 1); // "must-fix" input normalizes to canonical "high"
    assert.ok(result.angles.some((a) => a.angle === "correctness"), "symlinked angle must be present, not dropped");
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(targetDir, { recursive: true, force: true });
  }
});

test("consolidateGateFanin fails closed on a dangling symlink *.json entry", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "consolidate-fanin-dangling-symlink-"));
  try {
    await symlink(path.join(dir, "does-not-exist-target.json"), path.join(dir, "dangling.json"));
    await assert.rejects(
      () => consolidateGateFanin({ findingsDir: dir }),
      /dangling\.json.*could not be resolved/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Duplicate angle names (must-fix regression: findings duplicated per file)
// ---------------------------------------------------------------------------

test("consolidateGateFanin fails closed on duplicate angle names across artifact files", async () => {
  await withFindingsDir(
    {
      "security.json": { angle: "security", verdict: "findings_present", findings: [{ severity: "must-fix", summary: "a" }] },
      "security-round2.json": { angle: "security", verdict: "findings_present", findings: [{ severity: "must-fix", summary: "b" }] },
    },
    async (dir) => {
      await assert.rejects(
        () => consolidateGateFanin({ findingsDir: dir }),
        /duplicate angle name.*"security"/,
      );
    },
  );
});

// ---------------------------------------------------------------------------
// --repo-root determinism + fail-closed config loading
// ---------------------------------------------------------------------------

test("--repo-root anchors config resolution regardless of process.cwd()", async () => {
  const configDir = await mkdtemp(path.join(os.tmpdir(), "consolidate-fanin-reporoot-"));
  const neutralCwd = await mkdtemp(path.join(os.tmpdir(), "consolidate-fanin-neutral-cwd-"));
  const prevCwd = process.cwd();
  try {
    await writeFile(
      path.join(configDir, ".devloops"),
      "version: 1\ngates:\n  draft:\n    blockCleanOnFindingSeverities:\n      - must-fix\n      - worth-fixing-now\n",
      "utf8",
    );
    await withFindingsDir(
      { "scope.json": { angle: "scope", verdict: "findings_present", findings: [{ severity: "worth-fixing-now", summary: "w" }] } },
      async (dir) => {
        process.chdir(neutralCwd);
        const overridden = await consolidateGateFanin({ findingsDir: dir, gate: "draft_gate", repoRoot: configDir });
        assert.equal(overridden.overallVerdict, "findings_present", "--repo-root's config must be honored, not process.cwd()'s");
        const usingCwd = await consolidateGateFaninAt({ findingsDir: dir, gate: "draft_gate" });
        assert.equal(usingCwd.overallVerdict, "clean", "omitting --repo-root falls back to process.cwd() (no .devloops there)");
      },
    );
  } finally {
    process.chdir(prevCwd);
    await rm(configDir, { recursive: true, force: true });
    await rm(neutralCwd, { recursive: true, force: true });
  }
});

test("--gate fails closed when this worktree's config could not be loaded/validated", async () => {
  const configDir = await mkdtemp(path.join(os.tmpdir(), "consolidate-fanin-badconfig-"));
  try {
    // Malformed YAML (unterminated flow mapping) makes loadDevLoopConfig
    // report a non-empty `errors` and fall back to the shipped defaults.
    await writeFile(path.join(configDir, ".devloops"), "gates: [this is not valid yaml\n", "utf8");
    await withFindingsDir(
      { "scope.json": { angle: "scope", verdict: "clean", findings: [] } },
      async (dir) => {
        await assert.rejects(
          () => consolidateGateFanin({ findingsDir: dir, gate: "draft_gate", repoRoot: configDir }),
          /could not be fully loaded\/validated/,
        );
      },
    );
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("consolidateGateFanin fails closed on an unknown severity", async () => {
  await withFindingsDir(
    { "bad.json": { angle: "scope", verdict: "findings_present", findings: [{ severity: "urgent", summary: "x" }] } },
    async (dir) => {
      await assert.rejects(() => consolidateGateFanin({ findingsDir: dir }), /unknown severity "urgent"/);
    },
  );
});

// must-fix (input-validation): a raw per-angle findings artifact that
// self-declares "carriedFromHead" must NOT flow that claim through — a fresh
// reviewer artifact is the least-trusted input in the flow (subagent-written,
// glob-discovered from --findings-dir) and, before this guard, this bypassed
// BOTH proof checks (--carried-angles's mandatory/ALWAYS_INCLUDE + plan checks)
// entirely: exit 0, angle marked carried, with NO --carried-angles given at
// all. Reproduces the reviewer's exact repro (a mandatory-angle artifact
// self-declaring carriedFromHead, no carry flags whatsoever).
test("consolidateGateFanin refuses a raw artifact that self-declares carriedFromHead, even with no --carried-angles at all", async () => {
  await withMinimalConfigRepoRoot(async (repoRoot) => {
    await withFindingsDir(
      {
        "acceptance-criteria.json": {
          angle: "acceptance-criteria",
          verdict: "clean",
          findings: [],
          carriedFromHead: "abc1234",
        },
      },
      async (dir) => {
        await assert.rejects(
          () => consolidateGateFanin({ findingsDir: dir, gate: "pre_approval_gate", repoRoot }),
          /must not declare "carriedFromHead"/,
        );
      },
    );
  });
});

// End-to-end acceptance: the emitted findingsJson must survive the REAL
// upsert-checkpoint-verdict parsing (normalizeStructuredFindings) and the
// REAL mandatory-angle coverage check (checkFanoutAngleCoverage) — including
// the two shapes that previously failed: an all-clean fan-out and a clean
// mandatory angle contributing zero flat findings.
test("e2e: all-clean fan-out with pr-checklist upsert passes upsert-verdict parsing + coverage", async () => {
  await withFindingsDir(
    {
      "scope.json": { angle: "scope", verdict: "clean", findings: [] },
      "dry.json": { angle: "dry", verdict: "clean", findings: [] },
    },
    async (dir) => {
      const result = await consolidateGateFanin({ findingsDir: dir, prChecklist: "clean" });
      const normalized = normalizeStructuredFindings(result.findingsJson);
      assert.ok(Array.isArray(normalized), "nested shape must normalize (not be rejected as unrenderable)");
      const { missingMandatory, foreignAngles } = checkFanoutAngleCoverage(result.findingsJson, {
        mandatoryAngles: ["pr-checklist"],
        pool: ["scope", "dry", "pr-checklist"],
      });
      assert.deepEqual(missingMandatory, []);
      assert.deepEqual(foreignAngles, []);
      assert.equal(result.overallVerdict, "clean");
    },
  );
});

test("e2e: clean mandatory angle survives alongside findings-bearing angles", async () => {
  await withFindingsDir(
    {
      "pr-description.json": { angle: "pr-description", verdict: "clean", findings: [] },
      "coverage.json": {
        angle: "coverage",
        verdict: "findings_present",
        findings: [{ severity: "worth-fixing-now", summary: "gap" }],
      },
    },
    async (dir) => {
      const result = await consolidateGateFanin({ findingsDir: dir });
      const normalized = normalizeStructuredFindings(result.findingsJson);
      assert.ok(Array.isArray(normalized));
      const { missingMandatory, foreignAngles } = checkFanoutAngleCoverage(result.findingsJson, {
        mandatoryAngles: ["pr-description"],
        pool: ["pr-description", "coverage"],
      });
      assert.deepEqual(missingMandatory, []);
      assert.deepEqual(foreignAngles, []);
    },
  );
});

test("--gate applies the worktree's configured blocking severities to the overall verdict", async () => {
  const cwdDir = await mkdtemp(path.join(os.tmpdir(), "consolidate-fanin-cwd-"));
  try {
    await writeFile(
      path.join(cwdDir, ".devloops"),
      "version: 1\ngates:\n  draft:\n    blockCleanOnFindingSeverities:\n      - must-fix\n      - worth-fixing-now\n",
      "utf8",
    );
    await withFindingsDir(
      {
        "scope.json": {
          angle: "scope",
          verdict: "findings_present",
          findings: [{ severity: "worth-fixing-now", summary: "w" }],
        },
      },
      async (dir) => {
        const gated = await consolidateGateFanin({ findingsDir: dir, gate: "draft_gate", repoRoot: cwdDir });
        assert.equal(gated.overallVerdict, "findings_present");
        const ungated = await consolidateGateFanin({ findingsDir: dir, repoRoot: cwdDir });
        assert.equal(ungated.overallVerdict, "clean");
      },
    );
  } finally {
    await rm(cwdDir, { recursive: true, force: true });
  }
});

// Regression (r2 must-fix): a blocked consolidation must FAIL CLOSED, never
// emit an all-clean findingsJson that silently discards real findings. Pair a
// findings-bearing artifact with each blocked/malformed variant.
test("blocked fan-in refuses to emit findingsJson/--out (fail closed), never an all-clean shape", async () => {
  // Each variant's detail message must be distinguishable: a "blocked"-verdict
  // artifact is a LEGAL reviewer signal (re-run the reviewer), never a schema
  // violation (fix the artifact) — see the input-validation regression below.
  const variants = {
    "blocked-verdict": {
      artifact: { angle: "scope", verdict: "blocked", findings: [] },
      detailPattern: /scope: reported verdict "blocked" — re-run that reviewer, then re-consolidate/,
    },
    // #1592: incidental whitespace around a RECOGNIZED severity is no longer
    // invalid (normalizeSeverity trims — but does NOT lowercase — before the
    // alias lookup; see gate-fanin.test.mjs's own
    // normalizeSeverity("HIGH") === "HIGH" pin, and the sibling "a severity
    // with incidental whitespace..." test in gate-fanin.test.mjs), and an
    // unrecognized severity token is now caught earlier, by this CLI's OWN
    // artifact-shape floor (a distinct,
    // unwrapped Error — not routed through consolidateFanin's "fan-in is
    // blocked" wrapper), which is exactly what a stricter shared floor should
    // do. This variant instead exercises a malformation the floor does NOT
    // check but consolidateFanin's OWN validation does — a mismatched
    // verdict/findings-count pair — so this test still pins two DISTINCT
    // "fan-in is blocked" detail messages.
    "findings-present-with-no-findings": {
      artifact: { angle: "scope", verdict: "findings_present", findings: [] },
      detailPattern: /scope: angle 'scope' reported findings_present but has no findings/,
    },
  };
  for (const [name, { artifact: badArtifact, detailPattern }] of Object.entries(variants)) {
    await withFindingsDir(
      {
        "correctness.json": {
          angle: "correctness",
          verdict: "findings_present",
          findings: [{ severity: "must-fix", summary: "auth bypass" }],
        },
        "bad.json": badArtifact,
      },
      async (dir) => {
        const outPath = path.join(dir, "out", "findings.json");
        await assert.rejects(
          () => consolidateGateFanin({ findingsDir: dir, out: outPath }),
          /fan-in is blocked/,
          `variant ${name} must fail closed`,
        );
        await assert.rejects(
          () => consolidateGateFanin({ findingsDir: dir, out: outPath }),
          detailPattern,
          `variant ${name} must render its own distinct detail message`,
        );
        await assert.rejects(() => readFile(outPath, "utf8"), undefined, `variant ${name} must not write --out`);
      },
    );
  }
});

test("--repo-root fails closed on a nonexistent directory and an empty value", async () => {
  await withFindingsDir(
    { "scope.json": { angle: "scope", verdict: "clean", findings: [] } },
    async (dir) => {
      await assert.rejects(
        () => consolidateGateFanin({ findingsDir: dir, gate: "draft_gate", repoRoot: path.join(dir, "no-such-root") }),
        /not an existing directory/,
      );
    },
  );
  assert.throws(
    () => parseConsolidateFaninCliArgs(["--findings-dir", "/tmp/x", "--repo-root", "   "]),
    /non-empty path/,
  );
});

test("--out rejects a whitespace-only value at parse time", () => {
  assert.throws(
    () => parseConsolidateFaninCliArgs(["--findings-dir", "/tmp/x", "--out", "   "]),
    /non-empty path/,
  );
});

// fitsRenderBudget must classify "over budget" ONLY by the length-exceeded
// throw (enforcePostedCommentLimit's "... exceeds N chars ..."); a shape
// error from normalizeStructuredFindings (producer drift: unrecognized
// items, mixed nested+flat) is a different failure class entirely and must
// propagate, not be silently reported as an over-budget round — which would
// otherwise degrade a malformed-input defect to a withheld/marker-collapsed
// round that still exits 0 (see the withheld-round
// --out deletion in consolidate-fanin).
test("fitsRenderBudget rethrows a non-length-bound error instead of misreporting it as over budget", () => {
  const shapeInvalid = [
    { angle: "correctness", verdict: "findings_present", findings: [] },
    { severity: "must-fix", summary: "a flat finding mixed into a per-angle array" },
  ];
  assert.throws(() => fitsRenderBudget(shapeInvalid), /mixes per-angle entries/);
});

// The consumer bounds the WHOLE rendered --findings-json block at 2000 chars
// and fails closed above it — so a large fan-in must be shrunk as a whole,
// not just per field. Prove acceptance by driving the REAL renderer.
test("large fan-ins are budgeted so upsert-verdict's whole-block render bound accepts them", async () => {
  const { renderGateReviewCommentBody } = await import("../../scripts/github/upsert-checkpoint-verdict.mjs");
  const files = {};
  for (let i = 0; i < 6; i++) {
    files[`angle-${i}.json`] = {
      angle: `angle-${i}`,
      verdict: "findings_present",
      findings: [
        { severity: "worth-fixing-now", summary: `finding ${i}: ${"x".repeat(1500)}`, file: `src/f${i}.mjs`, line: i + 1 },
      ],
    };
  }
  await withFindingsDir(files, async (dir) => {
    const result = await consolidateGateFanin({ findingsDir: dir });
    // This is the SHRINK-AND-FIT tier (summaries evenly shrunk, never marked):
    // the round fits after shrinking, so it must be indistinguishable from an
    // under-budget round — no "commentBudgetExceeded" flag, and every angle
    // keeps its real (truncated) summary text rather than an "omitted ... see
    // ledger" marker. A regression that bypasses the shrink loop and degrades
    // straight to markers would also render without throwing, so those two
    // properties (not "does not throw") are what actually pin this tier.
    assert.equal(result.commentBudgetExceeded, undefined);
    for (const [i, section] of result.findingsJson.entries()) {
      const summary = section.findings[0].summary;
      assert.ok(summary.startsWith(`finding ${i}: `), `angle-${i} must keep its real summary text, got: ${summary}`);
      assert.ok(!/omitted.*see (the disposition )?ledger/.test(summary), `angle-${i} must not be marker-collapsed, got: ${summary}`);
    }
    // Must not throw the fail-closed length error:
    const body = renderGateReviewCommentBody({
      gate: "pre_approval_gate",
      headSha: "0123456789abcdef0123456789abcdef01234567",
      verdict: "findings_present",
      findingsSummary: "digest",
      nextAction: "fix",
      blockCleanOnFindingSeverities: [],
      structuredFindings: result.findingsJson,
    });
    assert.ok(typeof body === "string" && body.length > 0);
  });
});

// Regression for a real reported false-negative: many SMALL findings, each
// carrying "file" + "line" + "disposition", whose per-finding decoration
// (path length, digits(line), the disposition wrap) an arithmetic size
// estimate can under-count without reproducing the renderer's exact
// formatting. Fit is now measured by actually rendering the candidate (see
// fitsRenderBudget), so this can no longer under-count: whatever
// "commentBudgetExceeded" says must match what the real renderer accepts.
// Reverting to an estimate-based check (even a well-tuned one) risks
// silently reintroducing this exact false negative.
// Regression for the estimate-vs-render false-negative defect class itself
// (not just "is the final shape renderable" — a fixture that resolves to the
// marker tier under BOTH an arithmetic estimate and the real renderer never
// exercises the discriminating branch). This fixture is a proven false
// negative under the PRIOR arithmetic estimator (estimateRenderSize, 1800
// budget from 068bc979): 34 must-fix findings with a trivial 3-char summary
// ("aaa"), short file ("src/a.mjs") and line (100+j) estimate at 1799 chars
// (fits comfortably under 1800) but the REAL renderer's structured-findings
// block is over 2000 chars (per-finding decoration — severity/file/line/
// disposition prefixes — not summary length, pushes it over) and throws.
// The prior estimator would therefore have shipped this round's 34 RAW
// findings unmarked with ok:true and no commentBudgetExceeded — exactly the
// defect this render-based rewrite exists to eliminate. Reverting
// fitsRenderBudget to that estimate fails the first assertion below (it
// would report commentBudgetExceeded as falsy).
test("a false-negative-under-estimation fixture is correctly flagged over budget by the real renderer", async () => {
  const FINDINGS_PER_ANGLE = 34;
  const files = { "angle-a.json": {
    angle: "angle-a",
    verdict: "findings_present",
    findings: Array.from({ length: FINDINGS_PER_ANGLE }, (_, j) => ({
      severity: "must-fix",
      summary: "aaa",
      file: "src/a.mjs",
      line: 100 + j,
    })),
  } };
  await withFindingsDir(files, async (dir) => {
    const result = await consolidateGateFanin({ findingsDir: dir, ledgerOut: path.join(dir, "ledger.json") });
    assert.equal(result.commentBudgetExceeded, true);
    // The marked shape this CLI actually emits must render.
    assertRendersWithoutThrowing(result.findingsJson);
    // Prove the RAW (unmarked) shape — what an arithmetic estimate would have
    // shipped unmarked, since it estimates this fixture as under budget —
    // really is unrenderable, pinning the false-negative reproduction itself.
    const rawFindingsJson = [{
      angle: "angle-a",
      verdict: "findings_present",
      findings: Array.from({ length: FINDINGS_PER_ANGLE }, (_, j) => ({
        severity: "must-fix",
        summary: "aaa",
        disposition: "accepted-for-fix",
        file: "src/a.mjs",
        line: 100 + j,
      })),
    }];
    assert.throws(
      () => renderGateReviewCommentBody({
        gate: "draft_gate",
        headSha: "0123456789abcdef0123456789abcdef01234567",
        verdict: "findings_present",
        findingsSummary: "digest",
        nextAction: "fix",
        blockCleanOnFindingSeverities: ["must-fix"],
        structuredFindings: rawFindingsJson,
      }),
      /exceeds \d+ chars/,
    );
  });
});

// A comfortably under-budget round (well under half the render bound) must
// stay raw/unmarked (commentBudgetExceeded absent) and render as-is.
test("a comfortably under-budget round stays raw/unmarked and renders", async () => {
  const files = { "angle-a.json": {
    angle: "angle-a",
    verdict: "findings_present",
    findings: Array.from({ length: 10 }, (_, j) => ({
      severity: "must-fix",
      summary: `tiny finding ${j}`,
      file: `src/module/nested/path/file${j}.mjs`,
      line: 123 + j,
    })),
  } };
  await withFindingsDir(files, async (dir) => {
    const result = await consolidateGateFanin({ findingsDir: dir });
    assert.equal(result.commentBudgetExceeded, undefined);
    assert.equal(result.findingsJson[0].findings.length, 10);
    assertRendersWithoutThrowing(result.findingsJson);
  });
});

// Near-boundary UNDER-budget companion to the false-negative fixture above: 26
// of the SAME shape (must-fix, 3-char summary, "src/a.mjs", 3-digit line,
// consolidateFanin's own derived "accepted-for-fix" disposition) renders at
// 1943 chars — just 57 chars of headroom, since one more (27) is exactly what
// tips it to 2012 and throws (measured against the real renderer; see
// fitsRenderBudget). A round that really does fit this close to the bound
// must still stay raw/unmarked (commentBudgetExceeded absent) and render
// as-is — unconditionally, not only "if the marker path wasn't taken" — so a
// reversion that starts marking everything, or an over-conservative estimate,
// fails this half of the pair.
test("a near-boundary under-budget round (one finding short of the false-negative fixture's throw) stays raw/unmarked and renders", async () => {
  const FINDINGS_PER_ANGLE = 26;
  const files = { "angle-a.json": {
    angle: "angle-a",
    verdict: "findings_present",
    findings: Array.from({ length: FINDINGS_PER_ANGLE }, (_, j) => ({
      severity: "must-fix",
      summary: "aaa",
      file: "src/a.mjs",
      line: 100 + j,
    })),
  } };
  await withFindingsDir(files, async (dir) => {
    const result = await consolidateGateFanin({ findingsDir: dir });
    assert.equal(result.commentBudgetExceeded, undefined);
    assert.equal(result.findingsJson[0].findings.length, FINDINGS_PER_ANGLE);
    assertRendersWithoutThrowing(result.findingsJson);
  });
});

// Regression for the fan-in disposition ledger vs. gate-comment render budget
// split: a round too large to render even at minimum summary length (#1942:
// there is no marker tier left to fall back to, so this is now the absolute
// structural floor) must still write a COMPLETE --ledger-out and succeed
// (ok: true, no throw — the CLI's exit code is derived from result.ok, so
// this also proves exit 0). --out is WITHHELD wholesale (never a per-angle
// budget-marker collapse) — a mandatory angle (e.g. draft_gate's
// "pr-description") is unaffected on "angles"/"findings"/the ledger, which
// stay complete regardless of what happens to --out. Proven against the REAL
// normalizeStructuredFindings/renderGateReviewCommentBody functions
// upsert-checkpoint-verdict.mjs itself uses, not a re-implementation.
test("a fan-in too large to render at minimum summary length withholds --out (never a per-angle marker) while the ledger/exit-0 contract holds", async () => {
  const FINDINGS_PER_ANGLE = 30;
  const angleNames = ["scope", "coverage", "correctness", "ci-guard", "contract-surface", "link-check", "config-drift", "gate-evidence"];
  const MIXED_ANGLE = "scope"; // 28 worth-fixing-now + 1 must-fix + 1 defer
  const PINNED_SUMMARY = "unshrunk-marker-59f2 the exact original finding text must survive in the ledger";
  const files = { "pr-description.json": { angle: "pr-description", verdict: "clean", findings: [] } };
  for (const [i, angle] of angleNames.entries()) {
    const findings = Array.from({ length: FINDINGS_PER_ANGLE }, (_, j) => ({
      severity: "worth-fixing-now",
      summary: j === 0 && angle === MIXED_ANGLE ? PINNED_SUMMARY : `finding ${angle}-${j} ${"y".repeat(200)}`,
      file: `src/f${angle}.mjs`,
      line: j + 1,
    }));
    if (angle === MIXED_ANGLE) {
      findings[1] = { ...findings[1], severity: "must-fix" };
      findings[2] = { ...findings[2], severity: "nice-to-have" };
    }
    files[`angle${i}.json`] = { angle, verdict: "findings_present", findings };
  }
  await withFindingsDir(files, async (dir) => {
    const outPath = path.join(dir, "out", "findings.json");
    const ledgerPath = path.join(dir, "out", "ledger.json");
    // No --gate: keep consolidateFanin's own default blockCleanOnFindingSeverities
    // (["must-fix"]) so the disposition assertions below are not entangled
    // with this worktree's own repo config.
    const result = await consolidateGateFanin({ findingsDir: dir, out: outPath, ledgerOut: ledgerPath });

    // Succeeds (no throw) with the fail-closed signal replaced by an
    // explicit flag — this is what makes the CLI exit 0.
    assert.equal(result.ok, true);
    assert.equal(result.commentBudgetExceeded, true);

    // The ledger is COMPLETE: every finding from every angle, unaffected by
    // the comment budget — including the exact, un-shrunk summary TEXT (not
    // just a count) for a specific finding.
    const totalFindings = angleNames.length * FINDINGS_PER_ANGLE;
    assert.equal(result.findings.length, totalFindings);
    // Legacy-spelled input ("worth-fixing-now"/"must-fix"/"nice-to-have")
    // normalizes to the canonical output vocabulary.
    assert.deepEqual(result.severityCounts, { high: 1, medium: totalFindings - 2, low: 1, question: 0, nit: 0 });
    const writtenLedger = JSON.parse(await readFile(ledgerPath, "utf8"));
    assert.deepEqual(writtenLedger, { overallVerdict: result.overallVerdict, overallVerdictBasis: "severity", findings: result.findings });
    assert.equal(writtenLedger.findings.length, totalFindings);
    const pinnedLedgerEntry = writtenLedger.findings.find((f) => f.summary === PINNED_SUMMARY);
    assert.ok(pinnedLedgerEntry, "the ledger must carry the exact, un-shrunk original summary text");
    assert.equal(pinnedLedgerEntry.angle, MIXED_ANGLE);

    // --out is WITHHELD wholesale — no per-angle budget-marker collapse, no
    // file written at all (#1942).
    assert.deepEqual(result.findingsJson, []);
    assert.equal(result.out, undefined);
    await assert.rejects(() => readFile(outPath, "utf8"), { code: "ENOENT" });

    // result.angles is the compact per-angle envelope surfaced on stdout,
    // unaffected by --out's withholding — it still reports each angle's REAL
    // findingCount (including the mandatory "pr-description" angle).
    const anglesByName = new Map(result.angles.map((a) => [a.angle, a]));
    assert.deepEqual(anglesByName.get("pr-description"), { angle: "pr-description", verdict: "clean", findingCount: 0 });
    for (const angle of angleNames) {
      assert.deepEqual(
        anglesByName.get(angle),
        { angle, verdict: "findings_present", findingCount: FINDINGS_PER_ANGLE },
      );
    }

    // The withheld (empty) shape still normalizes/renders trivially (falls
    // back to the free-text findings-summary path — see normalizeStructuredFindings's
    // own empty-array short circuit).
    const normalized = normalizeStructuredFindings(result.findingsJson);
    assert.equal(normalized, null);
    assertRendersWithoutThrowing(result.findingsJson);

    // The test name and this PR's AC both claim "exits 0" — pin that as an
    // actual CLI exit code and stdout envelope, not just result.ok inferred
    // in-process (the in-process consolidateGateFanin() call above never
    // exercises main()/emitResult()). Reruns the SAME on-disk fixture through
    // the real CLI entrypoint; --out/--ledger-out land OUTSIDE --findings-dir
    // (a sibling temp dir), since neither may resolve inside it.
    const cliOutDir = await mkdtemp(path.join(os.tmpdir(), "consolidate-fanin-cli-out-"));
    try {
      const cliResult = await runNode(
        path.join(import.meta.dirname, "..", "..", "scripts", "loop", "consolidate-fanin.mjs"),
        ["--findings-dir", dir, "--out", path.join(cliOutDir, "findings.json"), "--ledger-out", path.join(cliOutDir, "ledger.json")],
      );
      assert.equal(cliResult.code, 0, cliResult.stderr);
      const cliPayload = JSON.parse(cliResult.stdout);
      assert.equal(cliPayload.ok, true);
      assert.equal(cliPayload.commentBudgetExceeded, true);
    } finally {
      await rm(cliOutDir, { recursive: true, force: true });
    }
  });
});

// #1942 regression: a moderately over-budget round (fits only after
// hard-truncating every summary) must keep each finding's own REAL text,
// shortened — never a synthetic "N omitted — in ledger"/"N finding(s) omitted
// from this comment (...) — in the disposition ledger" marker sentence, at
// any severity. Calibrated to fit (no commentBudgetExceeded) purely by
// fitFindingsToRenderBudget's own shrink loop, never the
// withheld floor — proving the "shortens text" tier is reachable on its own,
// distinct from the "withholds the whole round" tier proven below.
test("a moderately over-budget round shortens every finding's real summary instead of degrading to a marker", async () => {
  const FINDINGS_PER_ANGLE = 15;
  const ANGLE_COUNT = 1;
  const files = wideAngleFiles({ angleCount: ANGLE_COUNT, findingsPerAngle: FINDINGS_PER_ANGLE, severity: "must-fix" });
  // Pad each summary well past MAX_FINDING_TEXT_LENGTH's shrink floor so the
  // round only fits after real truncation, not as a no-op.
  files["angle-0.json"].findings = files["angle-0.json"].findings.map((f, j) => ({
    ...f,
    summary: `finding 0-${j} ${"w".repeat(1000)}`,
  }));
  await withFindingsDir(files, async (dir) => {
    const result = await consolidateGateFanin({ findingsDir: dir, ledgerOut: path.join(dir, "ledger.json") });
    assert.equal(result.ok, true);
    // Fits without ever reaching the withheld floor.
    assert.equal(result.commentBudgetExceeded, undefined);
    assert.equal(result.findingsJson.length, ANGLE_COUNT);
    for (const finding of result.findingsJson[0].findings) {
      // Shorter than the original (real shrink happened)...
      assert.ok(finding.summary.length < 1011, `expected a shrunk summary, got length ${finding.summary.length}`);
      // ...but still a genuine PREFIX of the real text, never a marker sentence.
      assert.ok(/^finding 0-\d+ w+( …)?$/.test(finding.summary), `expected a truncated-real summary, got: ${finding.summary}`);
      assert.ok(!/omitted.*ledger/.test(finding.summary), "must not be marker-collapsed");
    }
    assertRendersWithoutThrowing(result.findingsJson);
  });
});

// #1942 regression: the exact "N omitted — in ledger" bare-marker sentence,
// and its verbose "N finding(s) omitted from this comment (...) — in the
// disposition ledger" sibling, must never appear ANYWHERE in a rendered
// candidate, at any round size — this is what buildAngleMarker used to emit
// and the withheld-round path has since removed entirely.
test("no rendered findingsJson ever contains the retired omitted-count marker sentence, at any round size", async () => {
  for (const [angleCount, findingsPerAngle] of [[1, 15], [3, 10], [14, 30], [25, 30]]) {
    const files = wideAngleFiles({ angleCount, findingsPerAngle });
    await withFindingsDir(files, async (dir) => {
      const result = await consolidateGateFanin({ findingsDir: dir, ledgerOut: path.join(dir, "ledger.json") });
      const rendered = JSON.stringify(result.findingsJson);
      assert.ok(!/omitted — in ledger/.test(rendered), `angleCount=${angleCount} findingsPerAngle=${findingsPerAngle}: ${rendered}`);
      assert.ok(!/omitted from this comment/.test(rendered), `angleCount=${angleCount} findingsPerAngle=${findingsPerAngle}: ${rendered}`);
    });
  }
});

// Structural-floor regression: a round with far more real angles than the
// default fan-out cap, wide enough that even the whole round hard-truncated
// to the 16-char summary floor still cannot fit the render budget — there is
// no smaller per-angle shape left to try (#1942 removed the marker ladder
// that used to offer one). --out must be withheld (never an ok:true shape
// the real renderer would reject), while the ledger stays complete.
test("a fan-in with far more angles than the render budget can hold even hard-truncated withholds --out instead of emitting an unrenderable shape", async () => {
  const FINDINGS_PER_ANGLE = 30;
  const ANGLE_COUNT = 25;
  const files = wideAngleFiles({ angleCount: ANGLE_COUNT, findingsPerAngle: FINDINGS_PER_ANGLE });
  await withFindingsDir(files, async (dir) => {
    const outPath = path.join(dir, "out", "findings.json");
    const ledgerPath = path.join(dir, "out", "ledger.json");
    const result = await consolidateGateFanin({ findingsDir: dir, out: outPath, ledgerOut: ledgerPath });
    assert.equal(result.ok, true);
    assert.equal(result.commentBudgetExceeded, true);
    assert.deepEqual(result.findingsJson, []);

    // --out is WITHHELD — no file written at all — rather than a shape the
    // real renderer would reject, and the result must not claim one.
    assert.equal("out" in result, false);
    assert.equal(result.ledgerOut, ledgerPath);
    await assert.rejects(() => readFile(outPath, "utf8"), { code: "ENOENT" });

    // The ledger is still written in full regardless.
    const writtenLedger = JSON.parse(await readFile(ledgerPath, "utf8"));
    assert.equal(writtenLedger.findings.length, ANGLE_COUNT * FINDINGS_PER_ANGLE);
    assert.deepEqual(writtenLedger, { overallVerdict: result.overallVerdict, overallVerdictBasis: "severity", findings: result.findings });
  });
});

// Regression: before this guard, an over-budget round with no --ledger-out
// returned ok:true with "findingsJson": [] and no durable record anywhere —
// the marker text even points at a "disposition ledger" that was never
// written. Pre-existing behavior (before the render-budget split) failed
// closed (exit 1) on exactly this input; this must too, naming the round size
// so the caller knows to re-run with --ledger-out rather than losing the
// round silently. This pins the fail-closed behavior for any caller that
// still omits --ledger-out; every sanctioned SKILL.md gate-comment example
// now includes it.
test("an over-budget round with no --ledger-out fails closed instead of returning ok:true over zero durable evidence", async () => {
  const FINDINGS_PER_ANGLE = 30;
  const ANGLE_COUNT = 25;
  const files = wideAngleFiles({ angleCount: ANGLE_COUNT, findingsPerAngle: FINDINGS_PER_ANGLE });
  await withFindingsDir(files, async (dir) => {
    const outPath = path.join(dir, "out", "findings.json");
    await assert.rejects(
      () => consolidateGateFanin({ findingsDir: dir, out: outPath }),
      /over the gate-comment render budget.*--ledger-out was not given/s,
    );
    // Nothing durable must be left behind by the rejected attempt.
    await assert.rejects(() => readFile(outPath, "utf8"), { code: "ENOENT" });
  });
});

// Stale-file regression: a withheld round must actively REMOVE a prior
// round's --out, not just skip writing a new one — otherwise a caller that
// unconditionally reads --out (rather than checking "commentBudgetExceeded")
// posts a PRIOR round's findings as though they were current. Reverting the
// fix (skip-write instead of remove) fails this test.
test("a withheld round removes a stale --out left on disk from a prior round", async () => {
  const FINDINGS_PER_ANGLE = 30;
  const ANGLE_COUNT = 25;
  const files = wideAngleFiles({ angleCount: ANGLE_COUNT, findingsPerAngle: FINDINGS_PER_ANGLE });
  await withFindingsDir(files, async (dir) => {
    const outPath = path.join(dir, "out", "findings.json");
    await mkdir(path.dirname(outPath), { recursive: true });
    const staleFromPriorRound = [{ angle: "angle-0", verdict: "clean", findings: [] }];
    await writeFile(outPath, JSON.stringify(staleFromPriorRound), "utf8");

    const ledgerPath = path.join(dir, "out", "ledger.json");
    const result = await consolidateGateFanin({ findingsDir: dir, out: outPath, ledgerOut: ledgerPath });
    assert.equal(result.ok, true);
    assert.deepEqual(result.findingsJson, []); // withheld tier

    await assert.rejects(() => readFile(outPath, "utf8"), { code: "ENOENT" });
  });
});

// Ledger-durability regression: --ledger-out must land on disk even when the
// --out path itself is unwritable, on BOTH the withheld-tier rm() path and
// the normal mkdir/writeFile path — the ledger is documented as "ALWAYS
// complete (never budgeted)" and must never be reachable only through the
// comment-output path. Reverting to writing --out before --ledger-out fails
// both of these (the throw from --out aborts the function before the ledger
// write runs).
test("a withheld-tier round still writes a complete ledger when --out is an existing directory (rm EISDIR)", async () => {
  const FINDINGS_PER_ANGLE = 30;
  const ANGLE_COUNT = 25;
  const files = wideAngleFiles({ angleCount: ANGLE_COUNT, findingsPerAngle: FINDINGS_PER_ANGLE });
  await withFindingsDir(files, async (dir) => {
    const outPath = path.join(dir, "out-is-a-dir"); // a directory, not a file
    await mkdir(outPath, { recursive: true });
    const ledgerPath = path.join(dir, "ledger.json");

    await assert.rejects(
      () => consolidateGateFanin({ findingsDir: dir, out: outPath, ledgerOut: ledgerPath }),
      { code: "ERR_FS_EISDIR" },
    );

    // The ledger must still be complete on disk despite the --out failure.
    const writtenLedger = JSON.parse(await readFile(ledgerPath, "utf8"));
    assert.equal(writtenLedger.findings.length, ANGLE_COUNT * FINDINGS_PER_ANGLE);
  });
});

// A comfortably under-budget round (never withheld, never even hard-truncated)
// still reaches the normal mkdir/writeFile --out path, so its own I/O failure
// modes (EEXIST here) are exercised independently of the withheld-tier rm()
// path above.
test("an under-budget round still writes a complete ledger when --out's parent directory is blocked by a regular file (mkdir EEXIST)", async () => {
  const FINDINGS_PER_ANGLE = 1;
  const ANGLE_COUNT = 1;
  const files = wideAngleFiles({ angleCount: ANGLE_COUNT, findingsPerAngle: FINDINGS_PER_ANGLE });
  await withFindingsDir(files, async (dir) => {
    const blockingFile = path.join(dir, "blocking-file");
    await writeFile(blockingFile, "not a directory", "utf8");
    const outPath = path.join(blockingFile, "findings.json"); // parent is a regular file
    const ledgerPath = path.join(dir, "ledger.json");

    await assert.rejects(
      () => consolidateGateFanin({ findingsDir: dir, out: outPath, ledgerOut: ledgerPath }),
      { code: "EEXIST" },
    );

    // The ledger must still be complete on disk despite the --out failure.
    const writtenLedger = JSON.parse(await readFile(ledgerPath, "utf8"));
    assert.equal(writtenLedger.findings.length, ANGLE_COUNT * FINDINGS_PER_ANGLE);
  });
});

// ---------------------------------------------------------------------------
// Head-stamp guard: a stale artifact staged from an earlier round must be
// distinguishable from a fresh verdict at the reviewed head.
// ---------------------------------------------------------------------------

const HEAD_A = "a1".repeat(20);
const HEAD_B = "b2".repeat(20);

test("parseConsolidateFaninCliArgs parses and normalizes --head-sha, rejecting non-hex", () => {
  const result = parseConsolidateFaninCliArgs(["--findings-dir", "/tmp/x", "--head-sha", HEAD_A.toUpperCase()]);
  assert.equal(result.headSha, HEAD_A);
  assert.throws(
    () => parseConsolidateFaninCliArgs(["--findings-dir", "/tmp/x", "--head-sha", "not-a-sha"]),
    /--head-sha must be a 7-64 char hex SHA/,
  );
});

test("consolidateGateFanin accepts an artifact stamped with the round's head", async () => {
  await withFindingsDir(
    { "scope.json": { angle: "scope", verdict: "clean", findings: [], headSha: HEAD_A } },
    async (dir) => {
      const result = await consolidateGateFanin({ findingsDir: dir, headSha: HEAD_A });
      assert.equal(result.overallVerdict, "clean");
    },
  );
});

test("consolidateGateFanin fails closed, naming the angle, on a mismatched undeclared head stamp", async () => {
  await withFindingsDir(
    { "scope.json": { angle: "scope", verdict: "clean", findings: [], headSha: HEAD_B } },
    async (dir) => {
      await assert.rejects(
        () => consolidateGateFanin({ findingsDir: dir, headSha: HEAD_A }),
        (err) => err.message.includes('"scope"') && err.message.includes(HEAD_B) && err.message.includes(HEAD_A),
      );
    },
  );
});

test("consolidateGateFanin fails closed on a missing head stamp (unknown provenance)", async () => {
  await withFindingsDir(
    { "scope.json": { angle: "scope", verdict: "clean", findings: [] } },
    async (dir) => {
      await assert.rejects(
        () => consolidateGateFanin({ findingsDir: dir, headSha: HEAD_A }),
        /angle "scope" has no valid "headSha" stamp/,
      );
      // A malformed stamp is the same unknown-provenance failure, not a bypass.
      await writeFile(path.join(dir, "scope.json"), JSON.stringify({ angle: "scope", verdict: "clean", findings: [], headSha: "zz-not-hex" }), "utf8");
      await assert.rejects(
        () => consolidateGateFanin({ findingsDir: dir, headSha: HEAD_A }),
        /angle "scope" has no valid "headSha" stamp/,
      );
    },
  );
});

test("consolidateGateFanin exempts a declared carried-forward angle from the head-stamp check", async () => {
  await withMinimalConfigRepoRoot(async (repoRoot) => {
    await withFindingsDir(
      {
        "scope.json": { angle: "scope", verdict: "clean", findings: [], headSha: HEAD_A },
        "coverage.json": { angle: "coverage", verdict: "clean", findings: [], headSha: HEAD_B },
      },
      async (dir) => {
        const result = await consolidateGateFanin({
          findingsDir: dir,
          headSha: HEAD_A,
          gate: "draft_gate",
          repoRoot,
          carriedAngles: ["coverage"],
          carryForwardPlan: JSON.parse(carryForwardPlanJson(["coverage"], { carriedFromHead: HEAD_B })).carried,
        });
        // The real artifact wins for the carried angle (existing behavior);
        // provenance stays the plan's carriedFromHead, no second field.
        assert.deepEqual(result.angles.map((a) => a.angle).sort(), ["coverage", "scope"]);
      },
    );
  });
});

test("consolidateGateFanin stamps carriedFromHead on an existing carried artifact only when its headSha is not the current head", async () => {
  await withMinimalConfigRepoRoot(async (repoRoot) => {
    await withFindingsDir(
      {
        "scope.json": { angle: "scope", verdict: "clean", findings: [], headSha: HEAD_A },
        "coverage.json": { angle: "coverage", verdict: "clean", findings: [], headSha: HEAD_B },
      },
      async (dir) => {
        const result = await consolidateGateFanin({
          findingsDir: dir,
          headSha: HEAD_A,
          gate: "draft_gate",
          repoRoot,
          carriedAngles: ["coverage", "scope"],
          carryForwardPlan: JSON.parse(carryForwardPlanJson(["coverage", "scope"], { carriedFromHead: HEAD_B })).carried,
        });
        assert.equal(result.angles.find((x) => x.angle === "coverage").carriedFromHead, HEAD_B);
        assert.equal(result.angles.find((x) => x.angle === "scope").carriedFromHead, undefined);
      },
    );
  });
});

test("consolidateGateFanin normalizes a mixed-case stamp and a programmatic mixed-case headSha", async () => {
  await withFindingsDir(
    { "scope.json": { angle: "scope", verdict: "clean", findings: [], headSha: `  ${HEAD_A.toUpperCase()}  ` } },
    async (dir) => {
      const result = await consolidateGateFanin({ findingsDir: dir, headSha: HEAD_A.toUpperCase() });
      assert.equal(result.overallVerdict, "clean");
      await assert.rejects(
        () => consolidateGateFanin({ findingsDir: dir, headSha: "not hex" }),
        /--head-sha must be a 7-64 char hex SHA/,
      );
    },
  );
});

test("consolidateGateFanin lets a blocked artifact reach the blocked-verdict path, not the stamp guard", async () => {
  await withFindingsDir(
    { "scope.json": { angle: "scope", verdict: "blocked", error: "sentinel refused", findings: [] } },
    async (dir) => {
      await assert.rejects(
        () => consolidateGateFanin({ findingsDir: dir, headSha: HEAD_A }),
        /fan-in is blocked .* re-run that reviewer/,
      );
    },
  );
});

test("consolidateGateFanin rejects a non-string programmatic headSha (no coercion)", async () => {
  await withFindingsDir(
    { "scope.json": { angle: "scope", verdict: "clean", findings: [], headSha: HEAD_A } },
    async (dir) => {
      for (const bad of [123, ["a1".repeat(20)], { sha: HEAD_A }]) {
        await assert.rejects(
          () => consolidateGateFanin({ findingsDir: dir, headSha: bad }),
          /--head-sha must be a 7-64 char hex SHA string/,
        );
      }
    },
  );
});

test("consolidateGateFanin exempts a carried angle case-insensitively but never a delta-sibling by base name", async () => {
  await withMinimalConfigRepoRoot(async (repoRoot) => {
    // Case-insensitive exact-name match: "Coverage" exempts a "coverage" artifact.
    await withFindingsDir(
      { "coverage.json": { angle: "coverage", verdict: "clean", findings: [], headSha: HEAD_B } },
      async (dir) => {
        const result = await consolidateGateFanin({
          findingsDir: dir,
          headSha: HEAD_A,
          gate: "draft_gate",
          repoRoot,
          carriedAngles: ["Coverage"],
          carryForwardPlan: JSON.parse(carryForwardPlanJson(["Coverage"], { carriedFromHead: HEAD_B })).carried,
        });
        assert.equal(result.ok, true);
      },
    );
    // No baseAngleName collapse: a fresh -delta-at-<sha> sibling is NOT exempted
    // by its base being carried — its stale stamp still fails closed.
    await withFindingsDir(
      { "coverage-delta.json": { angle: "coverage-delta-at-abc1234", verdict: "clean", findings: [], headSha: HEAD_B } },
      async (dir) => {
        await assert.rejects(
          () => consolidateGateFanin({
            findingsDir: dir,
            headSha: HEAD_A,
            gate: "draft_gate",
            repoRoot,
            carriedAngles: ["coverage"],
            carryForwardPlan: JSON.parse(carryForwardPlanJson(["coverage"], { carriedFromHead: HEAD_B })).carried,
          }),
          /coverage-delta-at-abc1234.*stamped for head/,
        );
      },
    );
  });
});

// ---------------------------------------------------------------------------
// GATE-EXEC-BRIEFING-PREFIX fan-in integration (#1618): consolidate-fanin MUST
// run verify-briefing-prefixes before consolidation. The verifier had ZERO
// callers before this. Each behavior below has a test that fails when reverted
// (proven by mutation). Sentinel files live directly under <tmpRoot>/ (the tmp/
// directory) and are read
// by verifyBriefingPrefixesForHead; the findings artifacts carry headSha stamps
// matching the round head so the head-stamp guard does not fire first.
// ---------------------------------------------------------------------------

async function writePrefixSentinel(tmpRoot, scope, headSha, prefixHash) {
  await mkdir(tmpRoot, { recursive: true });
  const body = { scope, ...(prefixHash === null ? {} : { prefixHash }) };
  await writeFile(
    path.join(tmpRoot, `checkpoint-context-sentinel-${scope}-${headSha}.json`),
    `${JSON.stringify(body)}\n`,
    "utf8",
  );
}

// A round whose reviewers all recorded the SAME prefix hash consolidates (the
// invariant-briefing prefix was byte-identical across reviewers). This is the
// baseline the fail-closed tests below mutate against.
test("#1618 AC: a round whose sentinels share one prefix hash consolidates", async () => {
  await withFindingsDir(
    {
      "coverage.json": { angle: "coverage", verdict: "clean", findings: [], headSha: HEAD_A },
      "correctness.json": { angle: "correctness", verdict: "clean", findings: [], headSha: HEAD_A },
    },
    async (dir) => {
      const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "consolidate-fanin-prefix-"));
      try {
        await writePrefixSentinel(tmpRoot, "draft-gate-coverage", HEAD_A, "a".repeat(64));
        await writePrefixSentinel(tmpRoot, "draft-gate-correctness", HEAD_A, "a".repeat(64));
        const result = await consolidateGateFanin({ findingsDir: dir, headSha: HEAD_A, tmpRoot, expectedDispatchUnits: 2 });
        assert.equal(result.overallVerdict, "clean");
      } finally {
        await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
      }
    },
  );
});

// AC4: a head with NO sentinels at all still consolidates — offline/inline/test
// paths where the fresh-context guard was never invoked stay byte-identical. The
// count check is skipped (reviewerCount === 0), even with expectedDispatchUnits.
test("#1618 AC4: a head with no sentinels still consolidates (offline/test path unchanged)", async () => {
  await withFindingsDir(
    { "scope.json": { angle: "scope", verdict: "clean", findings: [], headSha: HEAD_A } },
    async (dir) => {
      const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "consolidate-fanin-prefix-"));
      try {
        const result = await consolidateGateFanin({ findingsDir: dir, headSha: HEAD_A, tmpRoot, expectedDispatchUnits: 3 });
        assert.equal(result.overallVerdict, "clean");
      } finally {
        await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
      }
    },
  );
});

// AC1: two sentinels for the head recording DISTINCT prefix hashes → fail
// closed (a seeded-briefing divergence, the mid-flight-rebuild case). Mutation:
// revert the verifyBriefingPrefixesForHead call and this passes (the divergence
// is silently consolidated) — so the test fails when reverted.
test("#1618 AC1: consolidation fails closed when two sentinels record distinct prefix hashes", async () => {
  await withFindingsDir(
    {
      "coverage.json": { angle: "coverage", verdict: "clean", findings: [], headSha: HEAD_A },
      "correctness.json": { angle: "correctness", verdict: "clean", findings: [], headSha: HEAD_A },
    },
    async (dir) => {
      const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "consolidate-fanin-prefix-"));
      try {
        await writePrefixSentinel(tmpRoot, "draft-gate-coverage", HEAD_A, "a".repeat(64));
        await writePrefixSentinel(tmpRoot, "draft-gate-correctness", HEAD_A, "b".repeat(64));
        await assert.rejects(
          () => consolidateGateFanin({ findingsDir: dir, headSha: HEAD_A, tmpRoot }),
          (err) => err.message.includes("GATE-EXEC-BRIEFING-PREFIX") && /DIFFERENT.*prefix hash/i.test(err.message),
        );
      } finally {
        await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
      }
    },
  );
});

// AC2: any sentinel for the head recording NO prefix hash → fail closed (the
// proof was never established for that reviewer — never grandfathered).
test("#1618 AC2: consolidation fails closed when a sentinel is hashless", async () => {
  await withFindingsDir(
    {
      "coverage.json": { angle: "coverage", verdict: "clean", findings: [], headSha: HEAD_A },
      "correctness.json": { angle: "correctness", verdict: "clean", findings: [], headSha: HEAD_A },
    },
    async (dir) => {
      const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "consolidate-fanin-prefix-"));
      try {
        await writePrefixSentinel(tmpRoot, "draft-gate-coverage", HEAD_A, "a".repeat(64));
        await writePrefixSentinel(tmpRoot, "draft-gate-correctness", HEAD_A, null);
        await assert.rejects(
          () => consolidateGateFanin({ findingsDir: dir, headSha: HEAD_A, tmpRoot }),
          (err) => err.message.includes("GATE-EXEC-BRIEFING-PREFIX") && /no recorded prefix hash/i.test(err.message),
        );
      } finally {
        await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
      }
    },
  );
});

// AC3 (per-angle framing): expectedDispatchUnits = non-carried angle count, and
// the sentinel count is short of it → fail closed (a dispatched reviewer never
// ran the fresh-context guard). expectedDispatchUnits is the dispatch-UNIT
// count; in per-angle dispatch one unit == one angle, so it equals the angle
// count here.
test("#1618 AC3 (per-angle): fails closed when sentinel count < expected dispatch-unit count", async () => {
  await withFindingsDir(
    {
      "coverage.json": { angle: "coverage", verdict: "clean", findings: [], headSha: HEAD_A },
      "correctness.json": { angle: "correctness", verdict: "clean", findings: [], headSha: HEAD_A },
    },
    async (dir) => {
      const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "consolidate-fanin-prefix-"));
      try {
        // Only ONE of two dispatched reviewers wrote a sentinel.
        await writePrefixSentinel(tmpRoot, "draft-gate-coverage", HEAD_A, "a".repeat(64));
        await assert.rejects(
          () => consolidateGateFanin({ findingsDir: dir, headSha: HEAD_A, tmpRoot, expectedDispatchUnits: 2 }),
          (err) => err.message.includes("GATE-EXEC-BRIEFING-PREFIX")
            && /sentinel count \(1\) is short of the expected dispatch-unit count \(2\)/.test(err.message),
        );
      } finally {
        await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
      }
    },
  );
});

// AC3 (grouped framing): grouped dispatch writes one sentinel per GROUP. Two
// angles in ONE group → expectedDispatchUnits=1, and one sentinel SATISFIES it
// (the non-regression case for #1579/#1601 grouped fan-out — comparing against
// the angle count would false-fail here). Two groups with only one sentinel →
// fail closed.
test("#1618 AC3 (grouped): one sentinel per group — count is the dispatch-UNIT count, not the angle count", async () => {
  await withFindingsDir(
    {
      "coverage.json": { angle: "coverage", verdict: "clean", findings: [], headSha: HEAD_A },
      "correctness.json": { angle: "correctness", verdict: "clean", findings: [], headSha: HEAD_A },
    },
    async (dir) => {
      const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "consolidate-fanin-prefix-"));
      try {
        // Two angles in ONE group → one sentinel satisfies expectedDispatchUnits=1.
        // (A literal "sentinel count < angle count" check would false-fail here —
        // this is the regression guard for grouped fan-out.)
        await writePrefixSentinel(tmpRoot, "draft-gate-group-correctness-input", HEAD_A, "a".repeat(64));
        const ok = await consolidateGateFanin({ findingsDir: dir, headSha: HEAD_A, tmpRoot, expectedDispatchUnits: 1 });
        assert.equal(ok.overallVerdict, "clean");
      } finally {
        await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
      }
    },
  );
});

test("#1618 AC3 (grouped): fails closed when sentinel count < group count", async () => {
  await withFindingsDir(
    {
      "coverage.json": { angle: "coverage", verdict: "clean", findings: [], headSha: HEAD_A },
      "correctness.json": { angle: "correctness", verdict: "clean", findings: [], headSha: HEAD_A },
    },
    async (dir) => {
      const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "consolidate-fanin-prefix-"));
      try {
        // Two groups dispatched, only one reviewer wrote a sentinel.
        await writePrefixSentinel(tmpRoot, "draft-gate-group-a", HEAD_A, "a".repeat(64));
        await assert.rejects(
          () => consolidateGateFanin({ findingsDir: dir, headSha: HEAD_A, tmpRoot, expectedDispatchUnits: 2 }),
          /sentinel count \(1\) is short of the expected dispatch-unit count \(2\)/,
        );
      } finally {
        await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
      }
    },
  );
});

// AC3 is skipped (not enforced) when expectedDispatchUnits is omitted — the hash
// checks (AC1/AC2) still run. This preserves backward compatibility for callers
// that have not yet threaded the dispatch-unit count.
test("#1618: without --expected-dispatch-units the count check is skipped (hash checks still run)", async () => {
  await withFindingsDir(
    { "scope.json": { angle: "scope", verdict: "clean", findings: [], headSha: HEAD_A } },
    async (dir) => {
      const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "consolidate-fanin-prefix-"));
      try {
        // One sentinel for a one-angle round; no expectedDispatchUnits declared.
        await writePrefixSentinel(tmpRoot, "draft-gate-scope", HEAD_A, "a".repeat(64));
        const result = await consolidateGateFanin({ findingsDir: dir, headSha: HEAD_A, tmpRoot });
        assert.equal(result.overallVerdict, "clean");
      } finally {
        await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
      }
    },
  );
});

// The briefing-prefix check only runs when --head-sha is given (the same
// boundary the artifact head-stamp guard uses). Without --head-sha, a divergent
// sentinel population does not block consolidation (offline/legacy path).
test("#1618: the briefing-prefix check only runs with --head-sha (no head-sha = no check)", async () => {
  await withFindingsDir(
    { "scope.json": { angle: "scope", verdict: "clean", findings: [] } },
    async (dir) => {
      const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "consolidate-fanin-prefix-"));
      try {
        // Divergent hashes that WOULD fail AC1 — but no headSha, so no check.
        await writePrefixSentinel(tmpRoot, "draft-gate-coverage", HEAD_A, "a".repeat(64));
        await writePrefixSentinel(tmpRoot, "draft-gate-correctness", HEAD_A, "b".repeat(64));
        const result = await consolidateGateFanin({ findingsDir: dir, tmpRoot });
        assert.equal(result.overallVerdict, "clean");
      } finally {
        await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
      }
    },
  );
});

// ADR 0117: run from another cwd through `dev-loops-run --repo-root <fixture>`, the fan-in reads
// the reviewer sentinels under <fixture>/tmp/ (the default --tmp-root follows the launcher cwd).
test("through dev-loops-run --repo-root, the fan-in counts the sentinels under <root>/tmp/", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "consolidate-fanin-reporoot-"));
  const shellCwd = await mkdtemp(path.join(os.tmpdir(), "consolidate-fanin-shell-"));
  try {
    initGitFixture(root, { branch: "main" });
    addLocalOrigin(root);
    await mkdir(path.join(root, "findings"), { recursive: true });
    for (const angle of ["coverage", "correctness"]) {
      await writeFile(path.join(root, "findings", `${angle}.json`), JSON.stringify({ angle, verdict: "clean", findings: [], headSha: HEAD_A }));
    }
    await writePrefixSentinel(path.join(root, "tmp"), "draft-gate-coverage", HEAD_A, "a".repeat(64));
    const launcher = fileURLToPath(new URL("../../.claude/bin/dev-loops-run", import.meta.url));
    const r = await runNode(launcher, ["--repo-root", root, "scripts/loop/consolidate-fanin.mjs", "--findings-dir", "findings", "--head-sha", HEAD_A, "--expected-dispatch-units", "2"], { cwd: shellCwd });
    assert.equal(r.code, 1, r.stderr);
    assert.match(r.stderr, /sentinel count \(1\) is short of the expected dispatch-unit count \(2\)/);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(shellCwd, { recursive: true, force: true });
  }
});

// CLI parsing: --expected-dispatch-units must be a positive integer.
test("parseConsolidateFaninCliArgs parses --expected-dispatch-units and rejects non-positive-int", () => {
  const ok = parseConsolidateFaninCliArgs(["--findings-dir", "/tmp/x", "--head-sha", HEAD_A, "--expected-dispatch-units", "3"]);
  assert.equal(ok.expectedDispatchUnits, 3);
  assert.equal(ok.tmpRoot, undefined);
  for (const bad of ["0", "-1", "1.5", "abc"]) {
    assert.throws(
      () => parseConsolidateFaninCliArgs(["--findings-dir", "/tmp/x", "--head-sha", HEAD_A, "--expected-dispatch-units", bad]),
      /--expected-dispatch-units must be a positive integer/,
    );
  }
});

test("parseConsolidateFaninCliArgs parses --tmp-root", () => {
  const ok = parseConsolidateFaninCliArgs(["--findings-dir", "/tmp/x", "--head-sha", HEAD_A, "--tmp-root", "/var/tmp"]);
  assert.equal(ok.tmpRoot, "/var/tmp");
});

// ---------------------------------------------------------------------------
// GATE-EXEC-BRIEFING-PREFIX records-floor (#1868): the round's persisted
// request-plan artifact (<gate>-<headSha>.dispatch-plan.json under
// tmp/gate-context/**) is the AUTHORITY for expected dispatch units. A round
// whose plan expects units but records ZERO sentinels fails closed (the
// vacuous-pass residual from #1468); a genuinely zero-unit round does not.
// ---------------------------------------------------------------------------

async function writeGateRequestPlan(tmpRoot, gate, headSha, plan) {
  const dir = path.join(tmpRoot, "gate-context", "mfittko-dev-loops", "pr-1646");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, `${gate}-${headSha}.dispatch-plan.json`), `${JSON.stringify(plan)}\n`, "utf8");
}

// AC (vacuous-pass-now-fails): the plan expects 2 pending angles but the round
// recorded zero sentinels and zero dispatch-prompt records — the exact
// coordinator-round shape #1868 closes. Mutation: revert the floor check and
// this test fails (the vacuous pass returns).
test("#1868: a round whose request plan expects units but recorded ZERO sentinels fails closed (records-floor)", async () => {
  await withFindingsDir(
    { "scope.json": { angle: "scope", verdict: "clean", findings: [], headSha: HEAD_A } },
    async (dir) => {
      const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "consolidate-fanin-floor-"));
      try {
        await writeGateRequestPlan(tmpRoot, "draft_gate", HEAD_A, {
          gate: "draft_gate",
          headSha: HEAD_A,
          requestGroups: [{ model: "test-model", angles: ["coverage", "correctness"] }],
        });
        await assert.rejects(
          () => consolidateGateFanin({ findingsDir: dir, headSha: HEAD_A, tmpRoot }),
          (err) => err.message.includes("GATE-EXEC-BRIEFING-PREFIX records-floor (#1868)")
            && /pends 2 pending angle\(s\)/.test(err.message)
            && /ZERO reviewer sentinels/.test(err.message),
        );
      } finally {
        await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
      }
    },
  );
});

// AC (compliant-passes): the plan expects units and the round recorded sentinels
// with a matching gate-record hash — consolidates clean, unchanged.
test("#1868: a compliant round (plan expects units, sentinels recorded with matching hashes) still consolidates", async () => {
  await withFindingsDir(
    {
      "coverage.json": { angle: "coverage", verdict: "clean", findings: [], headSha: HEAD_A },
      "correctness.json": { angle: "correctness", verdict: "clean", findings: [], headSha: HEAD_A },
    },
    async (dir) => {
      const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "consolidate-fanin-floor-"));
      try {
        await writeGateRequestPlan(tmpRoot, "draft_gate", HEAD_A, {
          gate: "draft_gate",
          headSha: HEAD_A,
          requestGroups: [{ model: "test-model", angles: ["coverage", "correctness"] }],
        });
        const hash = await writeGateBriefingRecord(tmpRoot, "draft_gate", HEAD_A, "invariant briefing bytes");
        await writePrefixSentinel(tmpRoot, "draft-gate-coverage", HEAD_A, hash);
        await writePrefixSentinel(tmpRoot, "draft-gate-correctness", HEAD_A, hash);
        const result = await consolidateGateFanin({ findingsDir: dir, headSha: HEAD_A, tmpRoot });
        assert.equal(result.overallVerdict, "clean");
      } finally {
        await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
      }
    },
  );
});

// AC (zero-unit-no-false-fail): an all-carried / genuinely zero-unit gate has
// a plan whose requestGroups carry no angles — the floor must NOT fire.
test("#1868: a genuinely zero-unit gate (plan with no pending angles, zero sentinels) is not forced to fail", async () => {
  await withFindingsDir(
    { "scope.json": { angle: "scope", verdict: "clean", findings: [], headSha: HEAD_A } },
    async (dir) => {
      const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "consolidate-fanin-floor-"));
      try {
        await writeGateRequestPlan(tmpRoot, "draft_gate", HEAD_A, {
          gate: "draft_gate",
          headSha: HEAD_A,
          requestGroups: [],
        });
        const result = await consolidateGateFanin({ findingsDir: dir, headSha: HEAD_A, tmpRoot });
        assert.equal(result.overallVerdict, "clean");
      } finally {
        await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
      }
    },
  );
});

// The floor is derived from the PERSISTED plan artifact, not a caller flag: a
// caller passing a positive --expected-dispatch-units cannot create a floor
// where no plan exists (that stays the exact-count reconciliation only), and
// conversely the plan floor applies with NO flag at all (covered by the first
// test, which passes no expectedDispatchUnits).
test("#1868: with no persisted request plan, zero sentinels still consolidate (floor is plan-derived, not flag-derived)", async () => {
  await withFindingsDir(
    { "scope.json": { angle: "scope", verdict: "clean", findings: [], headSha: HEAD_A } },
    async (dir) => {
      const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "consolidate-fanin-floor-"));
      try {
        const result = await consolidateGateFanin({ findingsDir: dir, headSha: HEAD_A, tmpRoot });
        assert.equal(result.overallVerdict, "clean");
      } finally {
        await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
      }
    },
  );
});

// A CORRUPT plan artifact cannot be silently ignored: the plan is the
// enforcement authority, so unparseable JSON fails closed.
test("#1868: an unparseable persisted request-plan artifact fails closed", async () => {
  await withFindingsDir(
    { "scope.json": { angle: "scope", verdict: "clean", findings: [], headSha: HEAD_A } },
    async (dir) => {
      const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "consolidate-fanin-floor-"));
      try {
        const dirPath = path.join(tmpRoot, "gate-context", "mfittko-dev-loops", "pr-1646");
        await mkdir(dirPath, { recursive: true });
        await writeFile(path.join(dirPath, `draft_gate-${HEAD_A}.dispatch-plan.json`), "{not json", "utf8");
        await assert.rejects(
          () => consolidateGateFanin({ findingsDir: dir, headSha: HEAD_A, tmpRoot }),
          (err) => err.message.includes("records-floor (#1868)") && /could not be read\/parsed/.test(err.message),
        );
      } finally {
        await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
      }
    },
  );
});

// A parseable plan whose SHAPE is drifted fails closed too — the plan is the
// enforcement authority, never silently ignorable (#1868 review finding).
test("#1868: a shape-drifted (non-array requestGroups) request-plan artifact fails closed", async () => {
  await withFindingsDir(
    { "scope.json": { angle: "scope", verdict: "clean", findings: [], headSha: HEAD_A } },
    async (dir) => {
      const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "consolidate-fanin-floor-"));
      try {
        await writeGateRequestPlan(tmpRoot, "draft_gate", HEAD_A, {
          gate: "draft_gate",
          headSha: HEAD_A,
          requestGroups: "drifted",
        });
        await assert.rejects(
          () => consolidateGateFanin({ findingsDir: dir, headSha: HEAD_A, tmpRoot }),
          (err) => err.message.includes("records-floor (#1868)") && /non-array requestGroups/.test(err.message),
        );
      } finally {
        await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
      }
    },
  );
});

test("#1868: a requestGroup with a non-array angles field fails closed", async () => {
  await withFindingsDir(
    { "scope.json": { angle: "scope", verdict: "clean", findings: [], headSha: HEAD_A } },
    async (dir) => {
      const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "consolidate-fanin-floor-"));
      try {
        await writeGateRequestPlan(tmpRoot, "draft_gate", HEAD_A, {
          gate: "draft_gate",
          headSha: HEAD_A,
          requestGroups: [{ model: "test-model", angles: "drifted" }],
        });
        await assert.rejects(
          () => consolidateGateFanin({ findingsDir: dir, headSha: HEAD_A, tmpRoot }),
          (err) => err.message.includes("records-floor (#1868)") && /non-array angles field/.test(err.message),
        );
      } finally {
        await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
      }
    },
  );
});

// ---------------------------------------------------------------------------
// #1618 record-matching path: when on-disk per-gate briefing-prefix records
// exist, consolidate-fanin's verifier exercises the record-matching branch
// (not only the flat fallback the tests above cover). A sentinel whose hash
// matches a gate record consolidates; a sentinel whose hash matches NO record
// fails closed (the production path — write-gate-context persists records).
// ---------------------------------------------------------------------------

async function writeGateBriefingRecord(tmpRoot, gate, headSha, bytes) {
  const dir = path.join(tmpRoot, "gate-context", "mfittko-dev-loops", "pr-1646");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, `${gate}-${headSha}.briefing-prefix.txt`), bytes);
  const { createHash } = await import("node:crypto");
  return createHash("sha256").update(bytes).digest("hex");
}

test("#1618 record-matching: sentinels whose hashes match an on-disk gate record consolidate", async () => {
  await withFindingsDir(
    {
      "coverage.json": { angle: "coverage", verdict: "clean", findings: [], headSha: HEAD_A },
      "correctness.json": { angle: "correctness", verdict: "clean", findings: [], headSha: HEAD_A },
    },
    async (dir) => {
      const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "consolidate-fanin-prefix-"));
      try {
        const hash = await writeGateBriefingRecord(tmpRoot, "draft_gate", HEAD_A, "invariant briefing bytes");
        // Both sentinels record the SAME hash that matches the draft_gate record.
        await writePrefixSentinel(tmpRoot, "draft-gate-coverage", HEAD_A, hash);
        await writePrefixSentinel(tmpRoot, "draft-gate-correctness", HEAD_A, hash);
        const result = await consolidateGateFanin({ findingsDir: dir, headSha: HEAD_A, tmpRoot, expectedDispatchUnits: 2 });
        assert.equal(result.overallVerdict, "clean");
      } finally {
        await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
      }
    },
  );
});

test("#1618 record-matching: a sentinel whose hash matches NO gate record fails closed", async () => {
  await withFindingsDir(
    {
      "coverage.json": { angle: "coverage", verdict: "clean", findings: [], headSha: HEAD_A },
      "correctness.json": { angle: "correctness", verdict: "clean", findings: [], headSha: HEAD_A },
    },
    async (dir) => {
      const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "consolidate-fanin-prefix-"));
      try {
        // A gate record exists, but the sentinels record a DIFFERENT hash.
        await writeGateBriefingRecord(tmpRoot, "draft_gate", HEAD_A, "invariant briefing bytes");
        await writePrefixSentinel(tmpRoot, "draft-gate-coverage", HEAD_A, "a".repeat(64));
        await writePrefixSentinel(tmpRoot, "draft-gate-correctness", HEAD_A, "a".repeat(64));
        await assert.rejects(
          () => consolidateGateFanin({ findingsDir: dir, headSha: HEAD_A, tmpRoot }),
          (err) => err.message.includes("GATE-EXEC-BRIEFING-PREFIX") && /matches no gate briefing-prefix record/i.test(err.message),
        );
      } finally {
        await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
      }
    },
  );
});

// ---------------------------------------------------------------------------
// #1841 (completes #1468): dispatch-prompt LAYOUT enforcement, wired into the
// SAME --head-sha fan-in block as the GATE-EXEC-BRIEFING-PREFIX hash checks
// above. The hash checks prove the recorded prefix is byte-identical; this
// proves whether the reviewer's ACTUAL prompt led with it — an angle-first
// prompt is caught mechanically here, not only documented.
// ---------------------------------------------------------------------------

// Write both the dispatch-prompt record AND (unless `emitted: null`) the
// sanctioned emitter's canonical `<gate>-<headSha>.dispatch-prompt-<scope>.txt`
// file the fan-in re-discovers to bind provenance. These test bodies are all
// below the leading cap, so `leading` here holds the full prompt and its
// promptContentHash (sha256 over `leading`) equals the emitted file's hash by
// default — the binding the fan-in checks. (In the real recorder `leading` is a
// capped capture and `promptContentHash` is hashed over the full prompt, so the
// two are not interchangeable for a >cap prompt.) `emitted` defaults to `leading`
// to model that same-bytes sanctioned case; pass a different `emitted` to
// simulate a delivered/hand-composed prompt that drifted from the emitted unit,
// or `emitted: null` to omit the emitted file entirely.
async function writeDispatchPromptRecord(tmpRoot, scope, headSha, { prefixPath, leading, emitted = leading, gate = "draft_gate" }) {
  await mkdir(tmpRoot, { recursive: true });
  await writeFile(
    dispatchPromptLayoutRecordPath(tmpRoot, scope, headSha),
    // The emitter binds the compact work-order reference into the record (#2416).
    JSON.stringify({ scope, headSha, prefixPath, leading, promptContentHash: sha256Hex(leading), compactReference: { workOrderRef: `review:o/r#1:${gate}:${headSha}:${scope}`, workOrderDigest: "sha256:d", executionIdentity: "r1-ab-u0" } }),
  );
  if (emitted !== null) {
    const dir = path.join(tmpRoot, "gate-context", "mfittko-dev-loops", "pr-1646");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, `${gate}-${headSha}.dispatch-prompt-${scope}.txt`), emitted);
  }
}

test("#1841 AC1/AC2: a round whose dispatched reviewer prompt is prefix-first (inline) consolidates", async () => {
  await withFindingsDir(
    { "coverage.json": { angle: "coverage", verdict: "clean", findings: [], headSha: HEAD_A } },
    async (dir) => {
      const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "consolidate-fanin-layout-"));
      try {
        const bytes = "## Invariant prefix\nrepo: o/r\n";
        await writeGateBriefingRecord(tmpRoot, "draft_gate", HEAD_A, bytes);
        const prefixPath = path.join(tmpRoot, "gate-context", "mfittko-dev-loops", "pr-1646", `draft_gate-${HEAD_A}.briefing-prefix.txt`);
        await writeDispatchPromptRecord(tmpRoot, "draft-gate-coverage", HEAD_A, {
          prefixPath,
          leading: `${bytes}## Angle: coverage\nDo the thing.`,
        });
        // #2416: a fan-out round (records on disk) without --emit-plan cannot skip the receipt check.
        await assert.rejects(() => consolidateGateFanin({ findingsDir: dir, headSha: HEAD_A, tmpRoot }), /no --emit-plan/);
        const unit = { ...matchingEmitPlan().units[0], scope: "draft-gate-coverage", workOrderRef: `review:o/r#1:draft_gate:${HEAD_A}:draft-gate-coverage` };
        await writeEmitPlanReceipt(tmpRoot, unit);
        const emitPlan = await writeEmitPlan(tmpRoot, { ...matchingEmitPlan(), gate: "draft_gate", headSha: HEAD_A, units: [unit] });
        const findingsDir = await intoReviewsDir(dir, tmpRoot, { ...matchingEmitPlan(), gate: "draft_gate", headSha: HEAD_A });
        const result = await consolidateGateFanin({ findingsDir, headSha: HEAD_A, tmpRoot, emitPlan, gate: "draft_gate", receiptTmpRoot: tmpRoot });
        assert.equal(result.overallVerdict, "clean");
      } finally {
        await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
      }
    },
  );
});

test("#2131: fails closed on a hand-composed POINTER-seeding emitted unit (not inline-aligned — no longer the sanctioned dispatch)", async () => {
  await withFindingsDir(
    { "coverage.json": { angle: "coverage", verdict: "clean", findings: [], headSha: HEAD_A } },
    async (dir) => {
      const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "consolidate-fanin-layout-"));
      try {
        const bytes = "## Invariant prefix\nrepo: o/r\n";
        await writeGateBriefingRecord(tmpRoot, "draft_gate", HEAD_A, bytes);
        const prefixPath = path.join(tmpRoot, "gate-context", "mfittko-dev-loops", "pr-1646", `draft_gate-${HEAD_A}.briefing-prefix.txt`);
        const pointerLine = renderBriefingPointerLine(prefixPath);
        await writeDispatchPromptRecord(tmpRoot, "draft-gate-coverage", HEAD_A, {
          prefixPath,
          leading: `${pointerLine}\n## Angle: coverage\nDo the thing.`,
        });
        await assert.rejects(
          () => consolidateGateFanin({ findingsDir: dir, headSha: HEAD_A, tmpRoot }),
          (err) => err.message.includes("GATE-EXEC") && /do not bind to the sanctioned emitter's inline-aligned emitted unit/.test(err.message),
        );
      } finally {
        await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
      }
    },
  );
});

test("#2131: fails closed when a present record binds to NO emitted unit on disk (hand-composed dispatch, via consolidateGateFanin)", async () => {
  await withFindingsDir(
    { "coverage.json": { angle: "coverage", verdict: "clean", findings: [], headSha: HEAD_A } },
    async (dir) => {
      const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "consolidate-fanin-layout-"));
      try {
        const bytes = "## Invariant prefix\nrepo: o/r\n";
        await writeGateBriefingRecord(tmpRoot, "draft_gate", HEAD_A, bytes);
        const prefixPath = path.join(tmpRoot, "gate-context", "mfittko-dev-loops", "pr-1646", `draft_gate-${HEAD_A}.briefing-prefix.txt`);
        // Record present, but emitted:null omits the canonical emitted-prompt file entirely.
        await writeDispatchPromptRecord(tmpRoot, "draft-gate-coverage", HEAD_A, {
          prefixPath,
          leading: `${bytes}## Angle: coverage\nDo the thing.`,
          emitted: null,
        });
        await assert.rejects(
          () => consolidateGateFanin({ findingsDir: dir, headSha: HEAD_A, tmpRoot }),
          (err) => err.message.includes("GATE-EXEC") && /do not bind to the sanctioned emitter's inline-aligned emitted unit/.test(err.message),
        );
      } finally {
        await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
      }
    },
  );
});

test("#2131: fails closed when the recorded prompt drifts from the emitted unit (altered suffix / mismatched delivered prompt)", async () => {
  await withFindingsDir(
    { "coverage.json": { angle: "coverage", verdict: "clean", findings: [], headSha: HEAD_A } },
    async (dir) => {
      const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "consolidate-fanin-layout-"));
      try {
        const bytes = "## Invariant prefix\nrepo: o/r\n";
        await writeGateBriefingRecord(tmpRoot, "draft_gate", HEAD_A, bytes);
        const prefixPath = path.join(tmpRoot, "gate-context", "mfittko-dev-loops", "pr-1646", `draft_gate-${HEAD_A}.briefing-prefix.txt`);
        await writeDispatchPromptRecord(tmpRoot, "draft-gate-coverage", HEAD_A, {
          prefixPath,
          leading: `${bytes}## Angle: coverage\nPARAPHRASED\n`,
          emitted: `${bytes}## Angle: coverage\nORIGINAL\n`, // emitted unit differs from what was recorded
        });
        await assert.rejects(
          () => consolidateGateFanin({ findingsDir: dir, headSha: HEAD_A, tmpRoot }),
          (err) => err.message.includes("GATE-EXEC") && /do not bind to the sanctioned emitter's inline-aligned emitted unit/.test(err.message),
        );
      } finally {
        await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
      }
    },
  );
});

test("#1841 AC1/AC2: fails closed when a dispatched reviewer prompt is ANGLE-FIRST (dynamic prose ahead of the invariant prefix)", async () => {
  await withFindingsDir(
    { "coverage.json": { angle: "coverage", verdict: "clean", findings: [], headSha: HEAD_A } },
    async (dir) => {
      const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "consolidate-fanin-layout-"));
      try {
        const bytes = "## Invariant prefix\nrepo: o/r\n";
        await writeGateBriefingRecord(tmpRoot, "draft_gate", HEAD_A, bytes);
        const prefixPath = path.join(tmpRoot, "gate-context", "mfittko-dev-loops", "pr-1646", `draft_gate-${HEAD_A}.briefing-prefix.txt`);
        // Angle-first: dynamic per-unit prose BEFORE the invariant prefix.
        await writeDispatchPromptRecord(tmpRoot, "draft-gate-coverage", HEAD_A, {
          prefixPath,
          leading: `## Angle: coverage\nDo the thing.\n${bytes}`,
        });
        await assert.rejects(
          () => consolidateGateFanin({ findingsDir: dir, headSha: HEAD_A, tmpRoot }),
          (err) => err.message.includes("GATE-EXEC") && /do not bind to the sanctioned emitter's inline-aligned emitted unit/.test(err.message),
        );
      } finally {
        await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
      }
    },
  );
});

// ---------------------------------------------------------------------------
// AC2 (#1978): a findings artifact stranded in the PRIMARY checkout tmp/ is
// named up front in the missing-evidence diagnostic, not left opaque.
// ---------------------------------------------------------------------------

async function makePrimaryAndWorktree() {
  const primary = await mkdtemp(path.join(os.tmpdir(), "fanin-primary-"));
  const git = (args, cwd) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  git(["init", "-q", "-b", "main"], primary);
  git(["config", "user.email", "t@t.t"], primary);
  git(["config", "user.name", "t"], primary);
  await writeFile(path.join(primary, "seed.txt"), "seed\n", "utf8");
  git(["add", "-A"], primary);
  git(["commit", "-qm", "seed"], primary);
  const worktree = path.join(primary, "tmp", "worktrees", "wt");
  await mkdir(path.dirname(worktree), { recursive: true });
  git(["worktree", "add", "-q", "-b", "wt", worktree], primary);
  return { primary, worktree };
}

test("detectMisplacedFindingsDiagnostic: names artifacts stranded in the primary checkout when run from a linked worktree (#1978)", async () => {
  const { primary, worktree } = await makePrimaryAndWorktree();
  try {
    const rel = "tmp/gate-reviews/owner-repo/pr-9/pre_approval_gate-abc123";
    // Reviewer wrote to the PRIMARY checkout's tmp/ (wrong), not the worktree's.
    await mkdir(path.join(primary, rel), { recursive: true });
    await writeFile(path.join(primary, rel, "security.json"), "{}", "utf8");
    await writeFile(path.join(primary, rel, "docs-surface.json"), "{}", "utf8");
    const diag = await detectMisplacedFindingsDiagnostic(path.join(worktree, rel), worktree);
    assert.match(diag, /MISPLACED FINDINGS/, "diagnostic flags the misplacement");
    assert.match(diag, /PRIMARY checkout/, "diagnostic names the primary checkout");
    assert.ok(diag.includes(path.join(primary, rel)), "diagnostic names the primary-checkout dir");
    assert.match(diag, /docs-surface\.json.*security\.json|security\.json.*docs-surface\.json/, "diagnostic lists the stray artifacts");
  } finally {
    await rm(primary, { recursive: true, force: true }).catch(() => {});
  }
});

test("detectMisplacedFindingsDiagnostic: empty string for a single-checkout run (no worktree) — AC3 unaffected (#1978)", async () => {
  const { primary } = await makePrimaryAndWorktree();
  try {
    const rel = "tmp/gate-reviews/owner-repo/pr-9/pre_approval_gate-abc123";
    await mkdir(path.join(primary, rel), { recursive: true });
    await writeFile(path.join(primary, rel, "security.json"), "{}", "utf8");
    // repoRoot IS the primary checkout — nothing was misplaced elsewhere.
    const diag = await detectMisplacedFindingsDiagnostic(path.join(primary, rel), primary);
    assert.equal(diag, "");
  } finally {
    await rm(primary, { recursive: true, force: true }).catch(() => {});
  }
});

test("detectMisplacedFindingsDiagnostic: empty string when the primary-checkout dir exists but holds no *.json (stray.length === 0 branch) (#1978)", async () => {
  const { primary, worktree } = await makePrimaryAndWorktree();
  try {
    const rel = "tmp/gate-reviews/owner-repo/pr-9/pre_approval_gate-abc123";
    // Dir PRESENT in the primary checkout, but only a non-JSON file — exercises
    // the `stray.length === 0` branch, distinct from the missing-dir readdir catch.
    await mkdir(path.join(primary, rel), { recursive: true });
    await writeFile(path.join(primary, rel, "notes.txt"), "not a findings artifact", "utf8");
    const diag = await detectMisplacedFindingsDiagnostic(path.join(worktree, rel), worktree);
    assert.equal(diag, "");
  } finally {
    await rm(primary, { recursive: true, force: true }).catch(() => {});
  }
});

test("detectMisplacedFindingsDiagnostic: empty string when --findings-dir is outside the worktree (rel guard) (#1978)", async () => {
  const { primary, worktree } = await makePrimaryAndWorktree();
  try {
    // An absolute findings dir that is NOT under the worktree — the rel guard
    // (rel.startsWith("..") || path.isAbsolute(rel)) short-circuits to "".
    const outside = path.join(os.tmpdir(), "fanin-outside-abc");
    const diag = await detectMisplacedFindingsDiagnostic(outside, worktree);
    assert.equal(diag, "");
  } finally {
    await rm(primary, { recursive: true, force: true }).catch(() => {});
  }
});

test("consolidateGateFanin: the empty --findings-dir error carries the misplaced-findings diagnostic (#1978)", async () => {
  const { primary, worktree } = await makePrimaryAndWorktree();
  try {
    const rel = "tmp/gate-reviews/owner-repo/pr-9/pre_approval_gate-abc123";
    await mkdir(path.join(primary, rel), { recursive: true });
    await writeFile(path.join(primary, rel, "security.json"), "{}", "utf8");
    const worktreeFindingsDir = path.join(worktree, rel);
    await mkdir(worktreeFindingsDir, { recursive: true }); // exists but empty
    await assert.rejects(
      () => consolidateGateFanin({ findingsDir: worktreeFindingsDir, repoRoot: worktree }),
      /contains no \*\.json findings artifacts.*MISPLACED FINDINGS.*PRIMARY checkout/s,
    );
  } finally {
    await rm(primary, { recursive: true, force: true }).catch(() => {});
  }
});

// #1978 (coverage medium): the GATE-EXEC-RESOLVED-ANGLE-EVIDENCE throw is the
// second, primary real-world wiring of the diagnostic — it is the exact failure
// mode PR #1976 surfaced. A round that is otherwise "clean" but names a resolved
// angle with no evidence, whose artifact was stranded in the primary checkout,
// must carry the misplaced-findings diagnostic in that throw too.
test("consolidateGateFanin: the GATE-EXEC-RESOLVED-ANGLE-EVIDENCE error carries the misplaced-findings diagnostic (#1978)", async () => {
  const { primary, worktree } = await makePrimaryAndWorktree();
  try {
    const rel = "tmp/gate-reviews/owner-repo/pr-9/pre_approval_gate-abc123";
    const worktreeFindingsDir = path.join(worktree, rel);
    await mkdir(worktreeFindingsDir, { recursive: true });
    // A clean artifact for one angle lives in the worktree (round computes "clean")...
    await writeFile(path.join(worktreeFindingsDir, "correctness.json"), JSON.stringify({ angle: "correctness", verdict: "clean", findings: [] }), "utf8");
    // ...but "security" (a resolved angle) has no worktree artifact — its
    // reviewer wrote it to the PRIMARY checkout instead.
    await mkdir(path.join(primary, rel), { recursive: true });
    await writeFile(path.join(primary, rel, "security.json"), "{}", "utf8");
    await assert.rejects(
      () => consolidateGateFanin({ findingsDir: worktreeFindingsDir, repoRoot: worktree, resolvedAngles: ["correctness", "security"] }),
      /GATE-EXEC-RESOLVED-ANGLE-EVIDENCE.*security.*MISPLACED FINDINGS.*PRIMARY checkout.*security\.json/s,
    );
  } finally {
    await rm(primary, { recursive: true, force: true }).catch(() => {});
  }
});

test("consolidateGateFanin flags reviewer filler as a non-blocking warning and leaves the text unchanged", async () => {
  const summary = "It is worth noting that `a()` skips the reset.";
  await withFindingsDir(
    { "dry.json": { angle: "dry", verdict: "findings_present", findings: [{ severity: "medium", summary, file: "src/a.mjs", line: 3 }] } },
    async (dir) => {
      const result = await consolidateGateFanin({ findingsDir: dir });
      assert.equal(result.ok, true);
      assert.deepEqual(result.fillerWarnings, [{ angle: "dry", field: "summary", phrase: "It is worth noting" }]);
      assert.equal(result.findings[0].summary, summary);
    },
  );
});

// Issue 2511: a carried angle stripped from a mixed grouped unit round-trips
// through fan-in and the ledger writer. The recorded context keeps the full
// `design-simplicity` membership (dry + kiss); the emit plan holds ONE dispatch
// unit with only the uncarried angle (kiss), so no sentinel exists for `dry`,
// whose carry is recorded as carried provenance.
test("issue 2511: a mixed-unit carry round-trips through consolidateGateFanin and write-gate-findings-log.mjs", async () => {
  await withMinimalConfigRepoRoot(async (repoRoot) => {
    const repo = "o/r";
    const gate = "draft_gate";
    const headSha = VERIFIED_HEAD;
    await writeFile(path.join(repoRoot, ".devloops"), "version: 1\ngates:\n  rejectForeignAngles: false\n  draft:\n    angles:\n      - name: pr-description\n        enabled: false\n      - name: holistic\n        enabled: false\n", "utf8");
    // Real plan: resolveFanoutDispatch builds the fan-out, writeGateContext
    // records the bundle, and the emitter CLI persists the keyed emit plan.
    const { config, errors } = await loadDevLoopConfig({ repoRoot });
    assert.deepEqual(errors, []);
    const fanout = resolveFanoutDispatch(config, "draft", ["dry", "kiss"], { carriedAngles: ["dry"] });
    const contextOptions = parseWriteGateContextCliArgs(["--repo", repo, "--pr", "7", "--gate", gate, "--head-sha", headSha, "--angles", JSON.stringify(["dry", "kiss"])]);
    await writeGateContext({ ...contextOptions, config, fanoutDispatch: fanout }, { repoRoot });
    const ciFile = path.join(repoRoot, "green-ci.json");
    await writeFile(ciFile, JSON.stringify({ ok: true, status: "success", settled: true, ciStatus: "success", headSha }), "utf8");
    const emitted = await runNode(path.join(import.meta.dirname, "..", "..", "scripts", "github", "emit-fanout-dispatch.mjs"), ["--repo", repo, "--pr", "7", "--gate", gate, "--head-sha", headSha, "--pending", "--ci-file", ciFile], { cwd: repoRoot });
    assert.equal(emitted.code, 0, emitted.stderr || emitted.stdout);
    const emitPlan = buildGateEmitPlanPath({ repo, pr: "7", gate, headSha, tmpRoot: path.join(repoRoot, "tmp") });
    const plan = JSON.parse(await readFile(emitPlan, "utf8"));
    assert.deepEqual(plan.units.map((unit) => unit.angles), [["kiss"]]);
    const carried = JSON.parse(carryForwardPlanJson(["dry"], { carriedFromHead: STALE_HEAD })).carried.map((entry) => ({ ...entry, reviewer: "prior-reviewer" }));
    await withFindingsDir(
      { "kiss.json": { angle: "kiss", verdict: "clean", findings: [], headSha } },
      async (dir) => {
        const ledger = await consolidateLedger(dir, { headSha, gate, repoRoot, repo, pr: 7, carriedAngles: ["dry"], carryForwardPlan: carried, resolvedAngles: ["dry", "kiss"] });
        assert.equal(ledger.overallVerdict, "clean");
        // The writer reads provenance from the keyed fan-in ledger.
        await writeFile(buildGateFaninLedgerPath({ repo, pr: 7, gate, headSha, tmpRoot: path.join(repoRoot, "tmp") }), JSON.stringify({
          overallVerdict: "clean",
          findings: [],
          provenance: { distinctReviewers: 1, perAngle: [
            { angle: "kiss", reviewer: "fresh-reviewer" },
            { angle: "dry", reviewer: "prior-reviewer", carriedFromHead: STALE_HEAD, carriedVerdict: "clean" },
          ] },
        }), "utf8");
        const written = await writeGateFindingsLog({
          repo, pr: 7, gate, headSha, verdict: "clean", findings: "[]", executionMode: "fanout_fanin",
          tmpRoot: path.join(repoRoot, "tmp"),
        }, { repoRoot });
        assert.equal(written.ok, true);
        assert.deepEqual(written.log.provenance.perAngle.map((e) => e.angle).sort(), ["dry", "kiss"]);
      },
    );
  });
});

// Retired dispatch records (#2709 AC 5): fan-in at a retired gate+head needs a fresh emission.
async function archiveDispatchRecord(tmpRoot, head, file, executionIdentity) {
  const dir = path.join(tmpRoot, "retired-gate-rounds", head, "round-1");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, file), JSON.stringify({ compactReference: { executionIdentity } }));
}

async function retiredHeadFanin(archive, { fresh = false, planIdentity = "r1-ab-u0", head = HEAD_A, gate = "draft_gate" } = {}) {
  let outcome;
  await withFindingsDir(
    { "coverage.json": { angle: "coverage", verdict: "clean", findings: [], headSha: head, executionIdentity: planIdentity } },
    async (dir) => {
      const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "consolidate-fanin-retired-"));
      try {
        await archive(tmpRoot);
        const options = { findingsDir: dir, headSha: head, tmpRoot, gate };
        if (fresh) {
          const bytes = "## Invariant prefix\nrepo: o/r\n";
          await writeGateBriefingRecord(tmpRoot, "draft_gate", HEAD_A, bytes);
          const prefixPath = path.join(tmpRoot, "gate-context", "mfittko-dev-loops", "pr-1646", `draft_gate-${HEAD_A}.briefing-prefix.txt`);
          await writeDispatchPromptRecord(tmpRoot, "draft-gate-coverage", HEAD_A, { prefixPath, leading: `${bytes}## Angle: coverage\nGo.` });
          const unit = { ...matchingEmitPlan().units[0], scope: "draft-gate-coverage", executionIdentity: planIdentity, workOrderRef: `review:o/r#1:draft_gate:${HEAD_A}:draft-gate-coverage` };
          await writeEmitPlanReceipt(tmpRoot, unit);
          options.emitPlan = await writeEmitPlan(tmpRoot, { ...matchingEmitPlan(), gate, headSha: HEAD_A, units: [unit] });
          options.receiptTmpRoot = tmpRoot;
          // The gate spelling may be null (the no --gate case), so the plan's gate names the dir.
          options.findingsDir = await intoReviewsDir(dir, tmpRoot, { ...matchingEmitPlan(), gate: gate ?? "draft_gate", headSha: HEAD_A });
        }
        outcome = await consolidateGateFanin(options).then((value) => ({ value }), (error) => ({ error }));
      } finally {
        await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
      }
    },
  );
  return outcome;
}

const archiveDraft = (identity) => (tmpRoot) => archiveDispatchRecord(tmpRoot, HEAD_A, `checkpoint-dispatch-prompt-draft-gate-coverage-${HEAD_A}.json`, identity);

test("#2709 AC5: a retired head with archived dispatch records and no fresh records or plan is refused", async () => {
  const { error } = await retiredHeadFanin(archiveDraft("r1-ab-u0"));
  assert.match(error?.message ?? "", /retired with archived dispatch records.*fresh --emit-plan/);
});

test("#2709 AC5: a fresh emission with fresh records passes at a retired head", async () => {
  const { value, error } = await retiredHeadFanin(archiveDraft("r0-old-u0"), { fresh: true });
  assert.equal(error, undefined);
  assert.equal(value.overallVerdict, "clean");
});

test("#2709 AC5: no --gate with an archived dispatch record at the head is refused", async () => {
  const { error } = await retiredHeadFanin(archiveDraft("r1-ab-u0"), { gate: null });
  assert.match(error?.message ?? "", /retired with archived dispatch records.*fresh --emit-plan/);
});

test("#2709 AC5: another gate's live records do not satisfy the retired gate's fresh-record requirement", async () => {
  const { error } = await retiredHeadFanin(
    (t) => archiveDispatchRecord(t, HEAD_A, `checkpoint-dispatch-prompt-pre-approval-gate-coverage-${HEAD_A}.json`, "r1-ab-u0"),
    { fresh: true, planIdentity: "r2-new-u0", gate: "pre_approval_gate" },
  );
  assert.match(error?.message ?? "", /retired with archived dispatch records.*fresh --emit-plan/);
});

test("#2709 AC5: a plan unit whose execution is in the archive is refused", async () => {
  const { error } = await retiredHeadFanin(archiveDraft("r1-ab-u0"), { fresh: true });
  assert.match(error?.message ?? "", /reuses execution r1-ab-u0 from a retired round/);
});

test("#2709 AC5: another gate's archive or another head's archive does not affect fan-in", async () => {
  const otherGate = await retiredHeadFanin((t) => archiveDispatchRecord(t, HEAD_A, `checkpoint-dispatch-prompt-review-coverage-${HEAD_A}.json`, "r1-ab-u0"));
  assert.equal(otherGate.value?.overallVerdict, "clean");
  const otherHead = await retiredHeadFanin((t) => archiveDispatchRecord(t, "c3".repeat(20), `checkpoint-dispatch-prompt-draft-gate-coverage-${"c3".repeat(20)}.json`, "r1-ab-u0"));
  assert.equal(otherHead.value?.overallVerdict, "clean");
});

test("#2709 AC5: a short head is refused when retirement audits exist", async () => {
  const { error } = await retiredHeadFanin(archiveDraft("r1-ab-u0"), { head: HEAD_A.slice(0, 12) });
  assert.match(error?.message ?? "", /not a full 40\/64-character SHA and retired gate rounds exist/);
});

test("#2709 AC5: a real retireGateRound archive refuses fan-in without a fresh --emit-plan", async () => {
  const { error } = await retiredHeadFanin(async (tmpRoot) => {
    const bytes = "## Invariant prefix\nrepo: o/r\n";
    await writeDispatchPromptRecord(tmpRoot, "draft-gate-coverage", HEAD_A, { prefixPath: path.join(tmpRoot, "p.txt"), leading: bytes });
    await retireGateRound({ gate: "draft_gate", headSha: HEAD_A, reason: "test retirement", noFindingsArtifacts: true, tmpRoot });
  });
  assert.match(error?.message ?? "", /retired with archived dispatch records.*fresh --emit-plan/);
});

test("#2709 AC5: an archived malformed record still triggers the retired-head requirement", async () => {
  const { error } = await retiredHeadFanin(async (tmpRoot) => {
    const dir = path.join(tmpRoot, "retired-gate-rounds", HEAD_A, "round-1");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, `checkpoint-dispatch-prompt-draft-gate-coverage-${HEAD_A}.json`), "{ malformed");
  });
  assert.match(error?.message ?? "", /retired with archived dispatch records.*fresh --emit-plan/);
});

// ---------------------------------------------------------------------------
// #2526 slice 1: fan-out provenance derived from head-stamped artifacts, the
// emit plan and the carry-forward plan; keyed fan-in ledger; records-floor.
// ---------------------------------------------------------------------------

const PROV_HEAD = "d4".repeat(20);
const PRIOR_HEAD = "b".repeat(40);
const fresh = (angle, headSha = PROV_HEAD) => ({ angle, verdict: "clean", findings: [], headSha });
const unitOf = (angles, group, executionIdentity) => ({ angles, group, executionIdentity });

test("deriveFaninProvenance: a whole singleton unit records its dispatchId and no group key", () => {
  const p = deriveFaninProvenance([fresh("scope")], { units: [unitOf(["scope"], null, "e0")] }, PROV_HEAD, undefined);
  assert.deepEqual(p, { distinctReviewers: 1, perAngle: [{ angle: "scope", dispatchId: "e0" }] });
  assert.equal("group" in p.perAngle[0], false);
});

test("deriveFaninProvenance: a grouped unit records the trimmed group on every angle, one reviewer", () => {
  const p = deriveFaninProvenance([fresh("scope"), fresh("coverage")], { units: [unitOf(["scope", "coverage"], " g ", "e0")] }, PROV_HEAD);
  assert.deepEqual(p.perAngle, [{ angle: "scope", dispatchId: "e0", group: "g" }, { angle: "coverage", dispatchId: "e0", group: "g" }]);
  assert.equal(p.distinctReviewers, 1);
});

test("deriveFaninProvenance: a cap-split unit with a one-angle tail keeps the group and counts two reviewers", () => {
  const head = ["a1", "a2", "a3", "a4", "a5"];
  const p = deriveFaninProvenance([...head, "a6"].map((a) => fresh(a)), { units: [unitOf(head, "g", "e0"), unitOf(["a6"], "g", "e1")] }, PROV_HEAD);
  assert.equal(p.perAngle.length, 6);
  assert.deepEqual(p.perAngle[5], { angle: "a6", dispatchId: "e1", group: "g" });
  assert.equal(p.distinctReviewers, 2);
});

test("deriveFaninProvenance: a carried angle records the prior reviewer identity, carriedFromHead and carriedVerdict", () => {
  const carried = { angle: "coverage", verdict: "clean", findings: [], carriedFromHead: PRIOR_HEAD };
  const plan = [{ angle: " coverage ", carriedFromHead: PRIOR_HEAD, reviewer: "rev-x", model: "m1", dispatchId: "  " }];
  const p = deriveFaninProvenance([fresh("scope"), carried], { units: [unitOf(["scope"], null, "e0")] }, PROV_HEAD, plan);
  assert.deepEqual(p.perAngle[1], { angle: "coverage", reviewer: "rev-x", model: "m1", carriedFromHead: PRIOR_HEAD, carriedVerdict: "clean" });
  assert.equal(p.distinctReviewers, 2);
});

test("deriveFaninProvenance: duplicate carried angles pair identity from the first plan entry, like the minted artifact", () => {
  const carried = { angle: "coverage", verdict: "clean", findings: [], carriedFromHead: PRIOR_HEAD };
  const plan = [{ angle: "coverage", carriedFromHead: PRIOR_HEAD, reviewer: "r1" }, { angle: "coverage", carriedFromHead: PROV_HEAD, reviewer: "r2" }];
  const p = deriveFaninProvenance([carried], { units: [] }, PROV_HEAD, plan);
  assert.deepEqual(p.perAngle, [{ angle: "coverage", reviewer: "r1", carriedFromHead: PRIOR_HEAD, carriedVerdict: "clean" }]);
});

test("deriveFaninProvenance: a planned angle without a head-stamped fresh artifact gets no fresh entry", () => {
  const unit = unitOf(["scope", "coverage", "docs"], "g", "e0");
  const artifacts = [fresh("scope"), fresh("coverage", PRIOR_HEAD), { angle: "docs", verdict: "clean", findings: [] }];
  const p = deriveFaninProvenance(artifacts, { units: [unit] }, PROV_HEAD);
  assert.deepEqual(p.perAngle.map((e) => e.angle), ["scope"]);
  assert.deepEqual(deriveFaninProvenance([], { units: [unit] }, PROV_HEAD), { distinctReviewers: 0, perAngle: [] });
});

// Builds a complete fan-out round on disk (artifacts, plan, receipts, one dispatch record) and a
// repo root whose .devloops fixes the angle contract so write-gate-findings-log.mjs can validate it.
async function withProvenanceRound({ units, fanout, tmpDir = "" }, fn) {
  await withTempDir(async (root) => {
    const gate = "draft_gate";
    const tmpRoot = path.join(root, tmpDir);
    await writeFile(path.join(root, ".devloops"), `version: 1\ngates:\n  draft:\n    angles:\n      - scope\n      - coverage\n      - name: pr-description\n        mandatory: true\n      - name: holistic\n        enabled: false\n  fanout:\n${fanout}\n`, "utf8");
    // The canonical reviews dir: the ledger writer recomputes each artifact digest there.
    const dir = buildGateReviewsDir({ repo: "owner/repo", pr: 42, gate, headSha: PROV_HEAD, tmpRoot });
    await mkdir(dir, { recursive: true });
    const planUnits = units.map((u, i) => ({
      scope: `draft-gate-u${i}`, angles: u.angles, group: u.group, promptPath: "tmp/x",
      workOrderRef: `review:owner/repo#42:${gate}:${PROV_HEAD}:draft-gate-u${i}`, workOrderDigest: "sha256:d", executionIdentity: u.executionIdentity,
    }));
    for (const unit of planUnits) {
      await writeEmitPlanReceipt(tmpRoot, unit);
      for (const angle of unit.angles) await writeFile(path.join(dir, `${angle}.json`), JSON.stringify({ ...fresh(angle), executionIdentity: unit.executionIdentity }), "utf8");
    }
    await writeEmitPlanLayoutRecord(tmpRoot, planUnits[0], gate, PROV_HEAD);
    const planPath = await writeEmitPlan(tmpRoot, { ok: true, gate, headSha: PROV_HEAD, repo: "owner/repo", pr: 42, count: planUnits.length, units: planUnits });
    const base = { findingsDir: dir, emitPlan: planPath, gate, headSha: PROV_HEAD, tmpRoot, receiptTmpRoot: tmpRoot, repoRoot: root };
    await fn({ root, base, ledgerOut: path.join(root, "out", "ledger.json") });
  });
}

// The derived provenance must pass write-gate-findings-log.mjs unchanged, through
// the findings-file wrapper and the emit-plan guard.
async function assertWriterAccepts({ root, base, ledgerOut }, expectedReviewers) {
  const ledger = JSON.parse(await readFile(ledgerOut, "utf8"));
  assert.equal(ledger.provenance.distinctReviewers, expectedReviewers);
  assert.equal(JSON.stringify(ledger.provenance).includes('"group":null'), false);
  const written = await writeGateFindingsLog({
    repo: "owner/repo", pr: 42, gate: "draft_gate", headSha: PROV_HEAD, verdict: ledger.overallVerdict, executionMode: "fanout_fanin",
    findingsFile: ledgerOut, tmpRoot: path.join(root, "ledgers"), contextTmpRoot: root,
  }, { repoRoot: root });
  assert.equal(written.ok, true);
  assert.deepEqual(written.log.provenance.perAngle, ledger.provenance.perAngle);
}

test("#2526: grouped default derives provenance the writer accepts, and the keyed ledger is byte-identical to --ledger-out", async () => {
  const fanout = "    groups:\n      - name: sc\n        angles: [scope, coverage]\n      - name: pd\n        angles: [pr-description]";
  const units = [unitOf(["scope", "coverage"], "sc", "r1-u0"), unitOf(["pr-description"], null, "r1-u1")];
  await withProvenanceRound({ units, fanout }, async (round) => {
    const result = await consolidateGateFanin({ ...round.base, ledgerOut: round.ledgerOut });
    assert.equal(result.ok, true);
    await assertWriterAccepts(round, 2);
    const keyed = buildGateFaninLedgerPath({ repo: "owner/repo", pr: 42, gate: "draft_gate", headSha: PROV_HEAD, tmpRoot: round.root });
    assert.equal(await readFile(keyed, "utf8"), await readFile(round.ledgerOut, "utf8"));
  });
});

test("#2526: mode per-angle derives one dispatch identity per angle that the writer accepts", async () => {
  const units = [unitOf(["scope"], null, "r1-u0"), unitOf(["coverage"], null, "r1-u1"), unitOf(["pr-description"], null, "r1-u2")];
  await withProvenanceRound({ units, fanout: "    mode: per-angle" }, async (round) => {
    await consolidateGateFanin({ ...round.base, ledgerOut: round.ledgerOut });
    await assertWriterAccepts(round, 3);
  });
});

test("#2526: --emit-plan without --ledger-out still writes the keyed fan-in ledger; without --emit-plan the ledger has no provenance", async () => {
  const units = [unitOf(["scope"], null, "r1-u0")];
  await withProvenanceRound({ units, fanout: "    mode: per-angle" }, async ({ root, base, ledgerOut }) => {
    await consolidateGateFanin(base);
    const keyed = buildGateFaninLedgerPath({ repo: "owner/repo", pr: 42, gate: "draft_gate", headSha: PROV_HEAD, tmpRoot: root });
    assert.equal(JSON.parse(await readFile(keyed, "utf8")).provenance.perAngle[0].dispatchId, "r1-u0");
    // AC2: the keyed ledger carries a seal equal to the sha256 of its bytes.
    assert.equal((await readFile(`${keyed}.seal`, "utf8")).trim(), createHash("sha256").update(await readFile(keyed, "utf8")).digest("hex"));
    await consolidateGateFanin({ findingsDir: base.findingsDir, ledgerOut });
    assert.equal("provenance" in JSON.parse(await readFile(ledgerOut, "utf8")), false);
  });
});

test("a plain --ledger-out rewrite of the keyed ledger path leaves a seal that still verifies (AC2)", async () => {
  const units = [unitOf(["scope"], null, "r1-u0")];
  await withProvenanceRound({ units, fanout: "    mode: per-angle" }, async ({ root, base }) => {
    await consolidateGateFanin(base);
    const keyed = buildGateFaninLedgerPath({ repo: "owner/repo", pr: 42, gate: "draft_gate", headSha: PROV_HEAD, tmpRoot: root });
    await consolidateGateFanin({ findingsDir: base.findingsDir, ledgerOut: keyed });
    assert.equal("provenance" in JSON.parse(await readSealed(keyed)), false);
  });
});

test("#2526 records-floor: a fresh-unit plan with zero dispatch-prompt records fails closed before any write", async () => {
  const units = [unitOf(["scope"], null, "r1-u0")];
  await withProvenanceRound({ units, fanout: "    mode: per-angle" }, async ({ root, base, ledgerOut }) => {
    await rm(dispatchPromptLayoutRecordPath(root, "draft-gate-u0", PROV_HEAD));
    const out = path.join(root, "out", "findings.json");
    await assert.rejects(
      () => consolidateGateFanin({ ...base, out, ledgerOut }),
      /GATE-EXEC-FANOUT-DISPATCH-EMIT: --emit-plan has 1 fresh unit\(s\) .* zero draft_gate dispatch-prompt records/,
    );
    assert.equal(existsSync(out), false);
    assert.equal(existsSync(ledgerOut), false);
    assert.equal(existsSync(buildGateFaninLedgerPath({ repo: "owner/repo", pr: 42, gate: "draft_gate", headSha: PROV_HEAD, tmpRoot: root })), false);
  });
});

test("#2526 records-floor: only the other gate's dispatch-prompt record at the head still fails closed, and a stale keyed ledger is removed", async () => {
  const units = [unitOf(["scope"], null, "r1-u0")];
  await withProvenanceRound({ units, fanout: "    mode: per-angle" }, async ({ root, base, ledgerOut }) => {
    await rm(dispatchPromptLayoutRecordPath(root, "draft-gate-u0", PROV_HEAD));
    // A record exists at the head, but for the other gate only.
    await writeEmitPlanLayoutRecord(root, { scope: "pre-approval-gate-u0", angles: ["scope"] }, "pre_approval_gate", PROV_HEAD);
    const keyed = buildGateFaninLedgerPath({ repo: "owner/repo", pr: 42, gate: "draft_gate", headSha: PROV_HEAD, tmpRoot: root });
    await mkdir(path.dirname(keyed), { recursive: true });
    await writeFile(keyed, "stale", "utf8");
    const out = path.join(root, "out", "findings.json");
    await assert.rejects(
      () => consolidateGateFanin({ ...base, out, ledgerOut }),
      /GATE-EXEC-FANOUT-DISPATCH-EMIT: --emit-plan has 1 fresh unit\(s\) .* zero draft_gate dispatch-prompt records/,
    );
    assert.equal(existsSync(out), false);
    assert.equal(existsSync(ledgerOut), false);
    assert.equal(existsSync(keyed), false);
  });
});

test("#2526 records-floor: a zero-unit carried-only plan still consolidates and carries provenance", async () => {
  await withTempDir(async (root) => {
    const gate = "draft_gate";
    const dir = path.join(root, "findings");
    await mkdir(dir, { recursive: true });
    const entry = { angle: "coverage", carriedFromHead: PRIOR_HEAD, reviewer: "rev-x", prevVerdict: "clean", reason: "unchanged" };
    const planPath = await writeEmitPlan(root, { ok: true, gate, headSha: PROV_HEAD, repo: "owner/repo", pr: 42, pending: true, count: 0, units: [], carried: [entry] });
    const result = await consolidateGateFanin({
      findingsDir: dir, emitPlan: planPath, gate, headSha: PROV_HEAD, tmpRoot: root, receiptTmpRoot: root, repoRoot: root,
      repo: "owner/repo", pr: "42", carriedAngles: ["coverage"], carryForwardPlan: [entry], resolvedAngles: ["coverage"],
    });
    assert.equal(result.ok, true);
    const keyed = JSON.parse(await readFile(buildGateFaninLedgerPath({ repo: "owner/repo", pr: 42, gate, headSha: PROV_HEAD, tmpRoot: root }), "utf8"));
    assert.deepEqual(keyed.provenance.perAngle, [{ angle: "coverage", reviewer: "rev-x", carriedFromHead: PRIOR_HEAD, carriedVerdict: "clean" }]);
  });
});

test("#2526: zero-unit carried-only derived provenance (full identity) is accepted by the writer", async () => {
  await withTempDir(async (root) => {
    await writeFile(path.join(root, ".devloops"), "version: 1\ngates:\n  draft:\n    angles:\n      - coverage\n      - name: pr-description\n        enabled: false\n      - name: holistic\n        enabled: false\n", "utf8");
    const gate = "draft_gate";
    const dir = path.join(root, "findings");
    await mkdir(dir, { recursive: true });
    const entry = { angle: "coverage", carriedFromHead: PRIOR_HEAD, reviewer: "rev-x", prevVerdict: "clean", reason: "unchanged" };
    const planEntries = ["coverage"].map((angle) => ({ ...entry, angle, model: "m1", dispatchId: "d1" }));
    const planPath = await writeEmitPlan(root, { ok: true, gate, headSha: PROV_HEAD, repo: "owner/repo", pr: 42, pending: true, count: 0, units: [], carried: planEntries });
    const ledgerOut = path.join(root, "out", "ledger.json");
    const result = await consolidateGateFanin({
      findingsDir: dir, emitPlan: planPath, gate, headSha: PROV_HEAD, tmpRoot: root, receiptTmpRoot: root, repoRoot: root,
      repo: "owner/repo", pr: "42", carriedAngles: ["coverage"], carryForwardPlan: planEntries, resolvedAngles: ["coverage"], ledgerOut,
    });
    assert.equal(result.ok, true);
    const ledger = JSON.parse(await readFile(ledgerOut, "utf8"));
    assert.deepEqual(ledger.provenance.perAngle.map((e) => [e.angle, e.reviewer, e.model, e.dispatchId]), planEntries.map((e) => [e.angle, "rev-x", "m1", "d1"]));
    const written = await writeGateFindingsLog({
      repo: "owner/repo", pr: 42, gate, headSha: PROV_HEAD, verdict: ledger.overallVerdict, executionMode: "fanout_fanin",
      findingsFile: ledgerOut, tmpRoot: path.join(root, "ledgers"), contextTmpRoot: root,
    }, { repoRoot: root });
    assert.equal(written.ok, true);
    assert.deepEqual(written.log.provenance.perAngle, ledger.provenance.perAngle);
  });
});

// #2526 review fixes: the keyed fan-in ledger is bound to the verified plan location,
// and a keyed (durable) ledger target lifts the over-budget --ledger-out requirement.
async function zeroUnitCarriedPlan(root) {
  const gate = "draft_gate";
  const entry = { angle: "coverage", carriedFromHead: PRIOR_HEAD, reviewer: "rev-x", prevVerdict: "clean", reason: "unchanged" };
  const plan = { ok: true, gate, headSha: PROV_HEAD, repo: "owner/repo", pr: 42, pending: true, count: 0, units: [], carried: [entry] };
  const planPath = buildGateEmitPlanPath({ repo: "owner/repo", pr: 42, gate, headSha: PROV_HEAD, tmpRoot: root });
  await mkdir(path.dirname(planPath), { recursive: true });
  await writeFile(planPath, JSON.stringify(plan), "utf8");
  const dir = buildGateReviewsDir({ repo: "owner/repo", pr: 42, gate, headSha: PROV_HEAD, tmpRoot: root });
  await mkdir(dir, { recursive: true });
  const options = {
    findingsDir: dir, emitPlan: planPath, gate, headSha: PROV_HEAD, tmpRoot: root, receiptTmpRoot: root, repoRoot: root,
    repo: "owner/repo", pr: "42", carriedAngles: ["coverage"], carryForwardPlan: [entry], resolvedAngles: ["coverage"],
  };
  return { options, planPath, keyed: (tmpRoot) => buildGateFaninLedgerPath({ repo: "owner/repo", pr: 42, gate, headSha: PROV_HEAD, tmpRoot }) };
}

test("#2526 keyed ledger binding: an --emit-plan path equal to the canonical path is accepted, absolute and relative", async () => {
  await withTempDir(async (root) => {
    const { options, planPath } = await zeroUnitCarriedPlan(root);
    assert.equal((await consolidateGateFanin(options)).ok, true);
    const relative = path.relative(process.cwd(), planPath);
    assert.equal((await consolidateGateFanin({ ...options, emitPlan: relative })).ok, true);
  });
});

test("#2526 keyed ledger binding: a zero-unit plan under another tmp root is refused with no keyed write", async () => {
  await withTempDir(async (root) => {
    const other = path.join(root, "other-checkout-tmp");
    const { options, keyed } = await zeroUnitCarriedPlan(root);
    await assert.rejects(
      () => consolidateGateFanin({ ...options, tmpRoot: other, receiptTmpRoot: other }),
      /not the canonical emit-plan path/,
    );
    assert.equal(existsSync(keyed(other)), false);
    assert.equal(existsSync(keyed(root)), false);
  });
});

test("#2526 keyed ledger binding: a fresh-unit plan under another tmp root is refused before any write", async () => {
  const units = [unitOf(["scope"], null, "r1-u0")];
  await withProvenanceRound({ units, fanout: "    mode: per-angle" }, async ({ root, base, ledgerOut }) => {
    const other = path.join(root, "other-checkout-tmp");
    await assert.rejects(
      () => consolidateGateFanin({ ...base, tmpRoot: other, ledgerOut }),
      /not the canonical emit-plan path/,
    );
    assert.equal(existsSync(ledgerOut), false);
  });
});

test("#2526 keyed ledger binding: a plan whose repo/pr map to another pr directory than its location is refused", async () => {
  const units = [unitOf(["scope"], null, "r1-u0")];
  await withProvenanceRound({ units, fanout: "    mode: per-angle" }, async ({ base, ledgerOut }) => {
    // Re-stamp the plan as pr 43 in place: the file stays in the pr-42 directory.
    const plan = JSON.parse(await readFile(base.emitPlan, "utf8"));
    await writeFile(base.emitPlan, JSON.stringify({ ...plan, pr: 43 }), "utf8");
    await assert.rejects(() => consolidateGateFanin({ ...base, ledgerOut }), /not the canonical emit-plan path/);
    assert.equal(existsSync(ledgerOut), false);
  });
});

// An over-budget round: one unit that lists 25 angles, each with 30 findings.
async function withWideRound(fn) {
  const bodies = Object.values(wideAngleFiles({ angleCount: 25, findingsPerAngle: 30 }));
  await withProvenanceRound({ units: [unitOf(bodies.map((b) => b.angle), null, "r1-u0")], fanout: PER_ANGLE }, async ({ root, base }) => {
    for (const body of bodies) await writeFile(path.join(base.findingsDir, `${body.angle}.json`), JSON.stringify({ ...body, headSha: PROV_HEAD, executionIdentity: "r1-u0" }), "utf8");
    const keyed = (tmpRoot) => buildGateFaninLedgerPath({ repo: "owner/repo", pr: 42, gate: "draft_gate", headSha: PROV_HEAD, tmpRoot });
    await fn({ root, options: base, keyed });
  });
}

test("#2526: an over-budget --emit-plan round without --ledger-out succeeds with the durable keyed ledger", async () => {
  await withWideRound(async ({ root, options, keyed }) => {
    const result = await consolidateGateFanin(options);
    assert.equal(result.ok, true);
    assert.equal(result.commentBudgetExceeded, true);
    assert.equal(JSON.parse(await readFile(keyed(root), "utf8")).findings.length, 25 * 30);
  });
});

test("#2526: a declared carried angle with a prior-head clean artifact derives carried provenance the writer accepts", async () => {
  await withTempDir(async (root) => {
    await writeFile(path.join(root, ".devloops"), "version: 1\ngates:\n  draft:\n    angles:\n      - coverage\n      - name: pr-description\n        enabled: false\n      - name: holistic\n        enabled: false\n", "utf8");
    const { options, planPath } = await zeroUnitCarriedPlan(root);
    await writeFile(path.join(options.findingsDir, "coverage.json"), JSON.stringify({ angle: "coverage", verdict: "clean", findings: [], headSha: PRIOR_HEAD }), "utf8");
    const ledgerOut = path.join(root, "out", "ledger.json");
    const result = await consolidateGateFanin({ ...options, ledgerOut });
    assert.equal(result.angles[0].carriedFromHead, PRIOR_HEAD);
    const ledger = JSON.parse(await readFile(ledgerOut, "utf8"));
    assert.deepEqual(ledger.provenance.perAngle, [{ angle: "coverage", reviewer: "rev-x", carriedFromHead: PRIOR_HEAD, carriedVerdict: "clean" }]);
    const written = await writeGateFindingsLog({
      repo: "owner/repo", pr: 42, gate: "draft_gate", headSha: PROV_HEAD, verdict: ledger.overallVerdict, executionMode: "fanout_fanin",
      findingsFile: ledgerOut, tmpRoot: path.join(root, "ledgers"), contextTmpRoot: root,
    }, { repoRoot: root });
    assert.equal(written.ok, true);
    assert.deepEqual(written.log.provenance.perAngle, ledger.provenance.perAngle);
  });
});

test("#2526 records-floor: a directory named like a dispatch-prompt record does not satisfy the floor", async () => {
  const units = [unitOf(["scope"], null, "r1-u0")];
  await withProvenanceRound({ units, fanout: "    mode: per-angle" }, async ({ root, base }) => {
    const record = dispatchPromptLayoutRecordPath(root, "draft-gate-u0", PROV_HEAD);
    await rm(record);
    await mkdir(record);
    await assert.rejects(() => consolidateGateFanin(base), /zero draft_gate dispatch-prompt records/);
  });
});

test("#2526: --out aliasing the keyed ledger is refused without overwriting it (symlink alias too)", async () => {
  await withTempDir(async (root) => {
    const { options, keyed } = await zeroUnitCarriedPlan(root);
    const keyedPath = keyed(root);
    for (const out of [keyedPath, path.join(root, "alias.json")]) {
      if (out !== keyedPath) {
        await mkdir(path.dirname(keyedPath), { recursive: true });
        await writeFile(keyedPath, "x", "utf8");
        await symlink(keyedPath, out);
      }
      await assert.rejects(() => consolidateGateFanin({ ...options, out }), /--out resolves to a ledger target/);
      assert.equal(JSON.parse(await readFile(keyedPath, "utf8")).overallVerdict, "clean");
    }
  });
});

test("#2526: a withheld over-budget round with --out at the keyed ledger is refused and does not delete it", async () => {
  await withWideRound(async ({ root, options, keyed }) => {
    await assert.rejects(() => consolidateGateFanin({ ...options, out: keyed(root) }), /--out resolves to a ledger target/);
    assert.equal(JSON.parse(await readFile(keyed(root), "utf8")).findings.length, 25 * 30);
  });
});

const digestOf = async (file) => `sha256:${createHash("sha256").update(await readFile(file)).digest("hex")}`;
const PER_ANGLE = "    mode: per-angle";
const threeUnits = () => [unitOf(["scope"], null, "r1-u0"), unitOf(["coverage"], null, "r1-u1"), unitOf(["pr-description"], null, "r1-u2")];
const carriedOptions = { carriedAngles: ["coverage"], carryForwardPlan: [{ angle: "coverage", carriedFromHead: PRIOR_HEAD }] };

test("artifactDigests holds one digest per consumed artifact, omits carried angles, and a same-head re-run replaces it", async () => {
  await withProvenanceRound({ units: [unitOf(["scope"], null, "r1-u0")], fanout: PER_ANGLE }, async ({ base, ledgerOut }) => {
    const scope = path.join(base.findingsDir, "scope.json");
    await writeFile(path.join(base.findingsDir, "coverage.json"), JSON.stringify(fresh("coverage", PRIOR_HEAD)), "utf8");
    const run = async () => {
      await consolidateGateFanin({ ...base, ...carriedOptions, ledgerOut });
      return JSON.parse(await readFile(ledgerOut, "utf8")).artifactDigests;
    };
    const first = await run();
    assert.deepEqual(first, { scope: await digestOf(scope) });
    await writeFile(scope, JSON.stringify({ ...fresh("scope"), executionIdentity: "r1-u0", note: "rewritten" }), "utf8");
    const second = await run();
    assert.deepEqual(second, { scope: await digestOf(scope) });
    assert.notEqual(second.scope, first.scope);
  });
});

test("write-gate-findings-log refuses a changed or missing angle artifact, names the angle and the recovery, and writes no log", async () => {
  for (const [mutate, state] of [[(file) => writeFile(file, "{}", "utf8"), "changed"], [(file) => rm(file), "unreadable"]]) {
    await withProvenanceRound({ units: threeUnits(), fanout: PER_ANGLE }, async ({ root, base, ledgerOut }) => {
      await consolidateGateFanin({ ...base, ledgerOut });
      await mutate(path.join(base.findingsDir, "coverage.json"));
      const tmpRoot = path.join(root, "ledgers");
      await assert.rejects(
        () => writeGateFindingsLog({ repo: "owner/repo", pr: 42, gate: "draft_gate", headSha: PROV_HEAD, verdict: "clean", executionMode: "fanout_fanin", findingsFile: ledgerOut, tmpRoot, contextTmpRoot: root }, { repoRoot: root }),
        (err) => new RegExp(`coverage \\(${state}`).test(err.message) && /GATE-EXEC-ROUND-RETIREMENT/.test(err.message) && /emit-fanout-dispatch\.mjs --repo owner\/repo --pr 42 --gate draft_gate/.test(err.recovery),
      );
      assert.equal(existsSync(path.resolve(root, buildLogPath({ repo: "owner/repo", pr: 42, gate: "draft_gate", headSha: PROV_HEAD, tmpRoot }))), false);
    });
  }
});

const writeLogFrom = (root, base, findingsFile) => writeGateFindingsLog(
  { repo: "owner/repo", pr: 42, gate: "draft_gate", headSha: PROV_HEAD, verdict: "clean", executionMode: "fanout_fanin", findingsFile, tmpRoot: path.join(root, "ledgers"), contextTmpRoot: root }, { repoRoot: root });

test("the written findings log carries the artifact digests fan-in recorded", async () => {
  await withProvenanceRound({ units: threeUnits(), fanout: PER_ANGLE }, async ({ root, base, ledgerOut }) => {
    await consolidateGateFanin({ ...base, ledgerOut });
    const expected = Object.fromEntries(await Promise.all(["scope", "coverage", "pr-description"].map(async (angle) => [angle, await digestOf(path.join(base.findingsDir, `${angle}.json`))])));
    assert.deepEqual((await writeLogFrom(root, base, ledgerOut)).log.artifactDigests, expected);
  });
});

test("write-gate-findings-log refuses a malformed artifactDigests map with the full-emission recovery", async () => {
  await withProvenanceRound({ units: threeUnits(), fanout: PER_ANGLE }, async ({ root, base }) => {
    // A round with no keyed fan-in ledger is the only one that reads the wrapper file.
    await rm(base.emitPlan);
    const wrapper = path.join(root, "bad-ledger.json");
    await writeFile(wrapper, JSON.stringify({ overallVerdict: "clean", findings: [], artifactDigests: { scope: "nope" } }), "utf8");
    await assert.rejects(() => writeLogFrom(root, base, wrapper), (err) => /artifactDigests/.test(err.message) && /emit-fanout-dispatch\.mjs --repo owner\/repo/.test(err.recovery));
  });
});

test("fan-in refuses an artifact whose angle no plan unit lists, stamped by a superseded execution or unstamped", async () => {
  for (const stamp of [{ executionIdentity: "r0-old-u0" }, {}]) {
    await withProvenanceRound({ units: threeUnits(), fanout: PER_ANGLE }, async ({ base }) => {
      await writeFile(path.join(base.findingsDir, "extra.json"), JSON.stringify({ ...fresh("extra"), ...stamp }), "utf8");
      await assert.rejects(() => consolidateGateFanin(base),
        (err) => /no unit of the emit plan lists angle\(s\) extra/.test(err.message) && /emit-fanout-dispatch\.mjs/.test(err.recovery) && !/--pending/.test(err.recovery));
    });
  }
});

test("consolidate-fanin CLI: an unlisted-angle refusal prints the full-emission recovery field on stderr, exit 1", async () => {
  // The CLI derives the receipt root as <dirname(--tmp-root)>/tmp, so the round sits under tmp/.
  await withProvenanceRound({ units: threeUnits(), fanout: PER_ANGLE, tmpDir: "tmp" }, async ({ root, base }) => {
    await writeFile(path.join(base.findingsDir, "extra.json"), JSON.stringify(fresh("extra")), "utf8");
    // The CLI reads its comment trust config from the default branch.
    initGitFixture(root, { branch: "main" });
    addLocalOrigin(root);
    const cliResult = await runNode(
      path.join(import.meta.dirname, "..", "..", "scripts", "loop", "consolidate-fanin.mjs"),
      ["--findings-dir", base.findingsDir, "--emit-plan", base.emitPlan, "--gate", "draft_gate", "--head-sha", PROV_HEAD, "--tmp-root", base.tmpRoot, "--repo-root", root],
    );
    assert.equal(cliResult.code, 1, cliResult.stdout);
    const payload = JSON.parse(cliResult.stderr);
    assert.match(payload.error, /no unit of the emit plan lists angle\(s\) extra/);
    assert.match(payload.recovery, /emit-fanout-dispatch\.mjs/);
    assert.doesNotMatch(payload.recovery, /--pending/);
  });
});

test("without --emit-plan, the ledger carries no artifact digest", async () => {
  await withFindingsDir({ "scope.json": { angle: "scope", verdict: "clean", findings: [] } }, async (dir) => {
    const ledgerPath = path.join(dir, "out", "ledger.json");
    await consolidateGateFanin({ findingsDir: dir, ledgerOut: ledgerPath });
    assert.equal("artifactDigests" in JSON.parse(await readFile(ledgerPath, "utf8")), false);
  });
});

test("fan-in refuses a late write from a superseded execution, and an unstamped artifact, naming the angle", async () => {
  for (const stamp of [{ executionIdentity: "r0-old-u0" }, {}]) {
    await withProvenanceRound({ units: threeUnits(), fanout: PER_ANGLE }, async ({ base }) => {
      const file = path.join(base.findingsDir, "coverage.json");
      await writeFile(file, JSON.stringify({ ...fresh("coverage"), ...stamp }), "utf8");
      const later = new Date(Date.now() + 60_000);
      await utimes(file, later, later);
      await assert.rejects(() => consolidateGateFanin(base), /GATE-EXEC-ARTIFACT-HEAD-STAMP: unit draft-gate-u1 .*angle\(s\) coverage .*--pending --retry-pending/);
    });
  }
});

test("an artifact whose angle no plan unit lists keeps the blocked path when blocked, and passes when declared carried", async () => {
  await withProvenanceRound({ units: threeUnits(), fanout: PER_ANGLE }, async ({ base }) => {
    await writeFile(path.join(base.findingsDir, "extra.json"), JSON.stringify({ ...fresh("extra"), verdict: "blocked" }), "utf8");
    await assert.rejects(() => consolidateGateFanin(base), /fan-in is blocked/);
  });
  await withTempDir(async (root) => {
    const { options } = await zeroUnitCarriedPlan(root);
    await writeFile(path.join(options.findingsDir, "coverage.json"), JSON.stringify(fresh("coverage", PRIOR_HEAD)), "utf8");
    assert.equal((await consolidateGateFanin(options)).ok, true);
  });
});

test("a blocked artifact and a declared-carried angle need no execution stamp", async () => {
  await withProvenanceRound({ units: threeUnits(), fanout: PER_ANGLE }, async ({ base }) => {
    const file = path.join(base.findingsDir, "coverage.json");
    await writeFile(file, JSON.stringify({ ...fresh("coverage"), verdict: "blocked" }), "utf8");
    await assert.rejects(() => consolidateGateFanin(base), /fan-in is blocked/);
    await writeFile(file, JSON.stringify(fresh("coverage", PRIOR_HEAD)), "utf8");
    assert.equal((await consolidateGateFanin({ ...base, ...carriedOptions })).ok, true);
  });
});


test("the toolchain_root_mismatch refusal names its rerun as recovery", async () => {
  await withTempDir(async (dir) => {
    await mkdir(path.join(dir, "scripts"), { recursive: true });
    await writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "dev-loops" }));
    const script = fileURLToPath(new URL("../../scripts/loop/consolidate-fanin.mjs", import.meta.url));
    // The absolute-script launcher form keeps the cwd, so relative argv paths still resolve.
    const real = await realpath(dir);
    for (const root of [dir, "."]) {
      const run = await runNode(script, ["--findings-dir", dir, "--repo-root", root], { cwd: dir });
      assert.equal(run.code, 1, run.stderr);
      const target = path.join(root === "." ? real : dir, "scripts/loop/consolidate-fanin.mjs");
      assert.equal(JSON.parse(run.stderr).recovery, `dev-loops-run ${target} --findings-dir ${dir} --repo-root ${root}`);
    }
  });
});

// A draft_gate round with one fresh `coverage` unit, ready to consolidate under `tmpRoot`.
async function seedDraftRound(tmpRoot, artifact) {
  const plan = { ...matchingEmitPlan(), gate: "draft_gate" };
  plan.units[0].scope = "draft-gate-coverage";
  const planPath = await writeEmitPlan(tmpRoot, plan);
  await writeEmitPlanReceipt(tmpRoot);
  await writeEmitPlanLayoutRecord(tmpRoot, plan.units[0], "draft_gate");
  const findingsDir = buildGateReviewsDir({ repo: plan.repo, pr: plan.pr, gate: plan.gate, headSha: EMIT_HEAD, tmpRoot });
  await writeJson(path.join(findingsDir, "coverage.json"), { angle: "coverage", headSha: EMIT_HEAD, executionIdentity: plan.units[0].executionIdentity, ...artifact });
  const contextPath = buildGateContextPath({ repo: plan.repo, pr: plan.pr, gate: plan.gate, headSha: EMIT_HEAD, tmpRoot });
  return { contextPath, options: { findingsDir, emitPlan: planPath, gate: "draft_gate", headSha: EMIT_HEAD, tmpRoot, receiptTmpRoot: tmpRoot } };
}

test("a listed item joins a repeated finding by fingerprint and never a cluster by root-cause key", async () => {
  await withTempDir(async (tmpRoot) => {
    const shared = { file: "a.mjs", line: 3, recommendation: "guard it" };
    const { contextPath, options } = await seedDraftRound(tmpRoot, { verdict: "findings_present", findings: [{ severity: "nit", summary: "same defect", ...shared }] });
    const item = (over) => ({ angle: "correctness", severity: "low", failingCase: null, defectKey: null, failOpen: false, ...shared, ...over });
    await writeJson(contextPath, { scope: { openBeforeMerge: { fromHead: "a".repeat(40), items: [item({ summary: "same defect" }), item({ summary: "another defect", failOpen: true })] } } });

    await consolidateGateFanin({ ...options, ledgerOut: path.join(tmpRoot, "ledger.json") });
    const { findings } = JSON.parse(await readFile(path.join(tmpRoot, "ledger.json"), "utf8"));
    assert.deepEqual(findings.map((f) => [f.summary, f.clusterId, f.openSince, f.failOpen]), [
      ["same defect", 0, undefined, undefined],
      ["same defect", 0, "a".repeat(40), undefined],
      ["another defect", 2, "a".repeat(40), true],
    ]);
  });
});

test("a listed item of an angle outside the configured pool stays in findings and gets no findingsJson section", async () => {
  await withTempDir(async (tmpRoot) => {
    const { contextPath, options } = await seedDraftRound(tmpRoot, { verdict: "clean", findings: [] });
    const item = (angle) => ({ angle, severity: "low", summary: `${angle} defect`, file: "a.mjs", line: 3, recommendation: "guard it", failingCase: null, defectKey: null, failOpen: false });
    await writeJson(contextPath, { scope: { openBeforeMerge: { fromHead: "a".repeat(40), items: [item("adversarial"), item("removed-angle"), item("correctness")] } } });

    const result = await consolidateGateFanin(options);
    assert.deepEqual(result.findings.map((f) => f.angle), ["adversarial", "removed-angle", "correctness"]);
    assert.deepEqual(result.findingsJson.map((s) => s.angle), ["coverage", "correctness"]);
  });
});

test("fan-in refuses gate_context_unreadable beside an emit plan and passes once the context is back", async () => {
  await withTempDir(async (tmpRoot) => {
    const { contextPath, options } = await seedDraftRound(tmpRoot, { verdict: "clean", findings: [] });
    for (const bytes of [null, "{ truncated"]) {
      await rm(contextPath, { force: true });
      if (bytes !== null) await writeFile(contextPath, bytes);
      await assert.rejects(consolidateGateFanin(options), ({ refusalPayload }) => refusalPayload.refusal === "gate_context_unreadable" && refusalPayload.recovery.includes("write-gate-context.mjs --repo o/r --pr 7 --gate draft_gate") && /emit-fanout-dispatch\.mjs --repo o\/r --pr 7 --gate draft_gate .* --pending\b/.test(refusalPayload.recovery));
    }
    await writeJson(contextPath, { scope: {} });
    assert.equal((await consolidateGateFanin(options)).overallVerdict, "clean");
  });
});
