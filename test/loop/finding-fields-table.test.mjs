// Tables, recorded against the code before the field table existed. Every cell of finding-fields-table.json is
// the real output of the named function.
// `fieldByCaller`: one full finding goes into each caller, once per field and per value of VALUES. A cell is "=" when
// the output equals the output for the full finding, the refusal text, or the output keys that differ.
// `faninRefusalPairs`: two causes apply to one `consolidate-fanin` round; the row holds the refusal that wins.
// `addedRows`: cases that the full finding cannot reach, recorded against the same earlier code.
// No row runs the `--findings-json` projection of upsert-checkpoint-verdict, which only the command reaches.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";

import { projectClusterDisposition } from "@dev-loops/core/loop/finding-cluster";
import { consolidateFanin, toFindingsLogShape } from "@dev-loops/core/loop/gate-fanin";

import { buildGateContextPath, buildGateEmitPlanPath } from "../../scripts/github/_gate-artifact-paths.mts";
import { findJudgeDispositionForFingerprint } from "../../scripts/github/_round-ledger.mts";
import { fingerprintFinding } from "../../scripts/github/_gate-finding-text.mts";
import { normalizeStructuredFindings } from "../../scripts/github/_verdict-body.mts";
import { parseFindings } from "../../scripts/github/post-gate-findings.mts";
import { writeGateFindingsLog } from "../../scripts/github/write-gate-findings-log.mts";
import { consolidateGateFanin } from "../../scripts/loop/consolidate-fanin.mts";

const EXPECTED_URL = new URL("./finding-fields-table.json", import.meta.url);
const expected = async (name) => JSON.parse(await readFile(EXPECTED_URL, "utf8"))[name];
const HEAD = "a1".repeat(20);

const FULL = Object.freeze({
  severity: "low", angle: "correctness", summary: "s", file: "a.js", files: ["b.js"], line: 3, recommendation: " r ", failingCase: " f ",
  defectKey: "k.1", disposition: "disputed", operatorVisible: true, resolvedIn: "abcdef1", judgeDisposition: "act", remedyKind: "pr_body",
  failOpen: true, pendingHumanDecision: true, resurfaces: "0123456789abcdef", judgeRationale: " jr ", judgeCriterion: " jc ", judgeTitle: " jt ",
  judgeDetail: " jd ", judgeFix: " jx ", judgeReason: " jn ", fingerprint: "fedcba9876543210", followUpIssueNumber: 5,
  followUpDraft: { title: "t", body: "b" }, clusterId: 0, openSince: HEAD, checkedCriteria: ["ac:1"],
});
// `undefined` leaves the field out.
const VALUES = [undefined, null, "", "  ", " padded ", "bogus", "defer", "reject", "high", 0, 1.5, -1, 7, true, false, [], ["x", " ", 3], {}];

const show = (value) => (value === undefined ? "-" : JSON.stringify(value));
const differences = (base, out) => {
  if (base === null || out === null || typeof out !== "object") return show(out);
  const keys = [...new Set([...Object.keys(base), ...Object.keys(out)])].sort().filter((key) => show(base[key]) !== show(out[key]));
  return keys.length === 0 ? "=" : keys.map((key) => `${key}:${show(out[key])}`).join(" ");
};

async function writeLog(finding, root) {
  const { log } = await writeGateFindingsLog(
    { repo: "o/r", pr: 7, gate: "review", headSha: HEAD, verdict: "findings_present", findings: JSON.stringify([finding]), tmpRoot: path.join(root, "log") },
    { repoRoot: root },
  );
  return log.findings[0];
}

const CALLERS = {
  consolidateFanin: (finding) => {
    const result = consolidateFanin({ angleResults: [{ angle: "correctness", verdict: "findings_present", findings: [finding] }] });
    if (result.verdict === "blocked") throw new Error(result.malformed[0].reason);
    return result.findings[0];
  },
  toFindingsLogShape: (finding) => toFindingsLogShape([finding])[0],
  findingsLog: async (finding, root) => {
    await rm(path.join(root, "log"), { recursive: true, force: true });
    return writeLog(finding, root);
  },
  postGateFindings: (finding) => parseFindings(JSON.stringify([finding]))[0],
  // A finding without a summary renders as an unparseable marker or not at all.
  verdictBody: (finding) => normalizeStructuredFindings([finding])?.[0] ?? null,
  clusterProjection: (finding) => projectClusterDisposition(
    [finding, { severity: "low", angle: "docs", summary: "member", judgeDisposition: "reject", judgeTitle: "old", resurfaces: "old", failOpen: true, followUpDraft: { title: "o", body: "o" } }],
    [{ representativeIndex: 0, memberIndices: [0, 1] }],
  )[1],
};

// The reader of a recorded judge disposition refuses a wrong remedy kind.
async function judgeRecord(finding, root) {
  const dir = path.join(root, "records");
  await rm(dir, { recursive: true, force: true });
  await writeLog({ severity: "low", angle: "correctness", summary: "s" }, root);
  const { buildLogPath } = await import("../../scripts/github/_gate-artifact-paths.mts");
  const file = buildLogPath({ repo: "o/r", pr: 7, gate: "draft_gate", headSha: HEAD, tmpRoot: dir });
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ repo: "o/r", pr: 7, gate: "draft_gate", headSha: HEAD, verdict: "findings_present", findings: [finding] }));
  const found = await findJudgeDispositionForFingerprint({ repo: "o/r", pr: 7, gate: "draft_gate", headSha: HEAD, tmpRoot: dir, repoRoot: root, fp: fingerprintFinding(finding), angle: "correctness" });
  if (!found) return null;
  const { finding: _input, loggedAtMs: _at, ...rest } = found;
  return rest;
}

async function fieldByCaller() {
  const root = await mkdtemp(path.join(os.tmpdir(), "finding-fields-"));
  try {
    await writeFile(path.join(root, ".devloops"), "version: 1\n");
    const table = {};
    for (const [name, call] of Object.entries({ ...CALLERS, judgeRecord })) {
      const outcome = async (finding, base) => {
        try {
          const out = await call(finding, root);
          return base === undefined ? out : differences(base, out);
        } catch (error) {
          return `refused: ${error.message.split(root).join("<root>").split("\n")[0]}`;
        }
      };
      const base = await outcome({ ...FULL });
      table[`${name}`] = differences({}, base);
      const fields = name === "judgeRecord" ? ["remedyKind", "judgeDisposition", "judgeReason", "judgeRationale"] : Object.keys(FULL);
      for (const field of fields) {
        const cells = [];
        for (const value of VALUES) {
          const finding = { ...FULL, [field]: value };
          if (value === undefined) delete finding[field];
          cells.push(await outcome(finding, base));
        }
        table[`${name}.${field}`] = cells;
      }
    }
    return table;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("each caller of a finding field keeps its answer for a missing or wrong value", async () => {
  assert.deepEqual(await fieldByCaller(), await expected("fieldByCaller"));
}, 60_000);

// Rows that FULL cannot reach: `files` without `file`, two wrong fields for the findings log, and `resurfaces` with a closed prior round.
async function addedRows() {
  const root = await mkdtemp(path.join(os.tmpdir(), "finding-added-"));
  const answer = async (call, show_) => {
    try {
      return show_(await call());
    } catch (error) {
      return `refused: ${error.message.split(root).join("<root>").split("\n")[0]}`;
    }
  };
  try {
    await writeFile(path.join(root, ".devloops"), "version: 1\n");
    const table = {};
    const { file: _file, ...noFile } = FULL;
    for (const name of ["consolidateFanin", "toFindingsLogShape"]) {
      const without = await CALLERS[name]({ ...noFile }, root);
      const cells = [];
      for (const value of VALUES) {
        const finding = { ...noFile, files: value };
        if (value === undefined) delete finding.files;
        cells.push(await answer(() => CALLERS[name](finding, root), (out) => differences(without, out)));
      }
      table[`${name} without file`] = differences({}, without);
      table[`${name}.files without file`] = cells;
    }

    const PAIRS_OF_FIELDS = {
      "defectKey, line": { defectKey: "a b", line: 0 },
      "remedyKind, fingerprint": { remedyKind: "bogus", fingerprint: "bogus" },
      "followUpDraft, clusterId": { followUpDraft: 7, clusterId: -1 },
    };
    for (const [name, wrong] of Object.entries(PAIRS_OF_FIELDS)) {
      table[`findingsLog ${name}`] = await answer(() => CALLERS.findingsLog({ ...FULL, ...wrong }, root), () => "accepted");
    }

    // `resurfaces` stays only when it names an act item of a closed prior round in the same file.
    const prior = { severity: "high", angle: "correctness", summary: "prior", files: ["b.js"], judgeDisposition: "act" };
    const fp = fingerprintFinding(prior);
    const resurfaced = async (value) => {
      await rm(path.join(root, "log"), { recursive: true, force: true });
      await writeGateFindingsLog(
        { repo: "o/r", pr: 7, gate: "review", headSha: "b2".repeat(20), verdict: "findings_present", findings: JSON.stringify([prior]), tmpRoot: path.join(root, "log") },
        { repoRoot: root },
      );
      const finding = { ...FULL, resurfaces: value };
      if (value === undefined) delete finding.resurfaces;
      return writeLog(finding, root);
    };
    const kept = await resurfaced(fp);
    table["findingsLog.resurfaces with a closed prior round"] = [show(kept.resurfaces === fp)];
    for (const value of [...VALUES, ` ${fp} `, fp.toUpperCase(), "0123456789abcdef"]) {
      table["findingsLog.resurfaces with a closed prior round"].push(await answer(() => resurfaced(value), (out) => differences(kept, out).split(fp).join("<fp>")));
    }
    return table;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("added rows: files without file, pairs of wrong findings-log fields, resurfaces against a prior round", async () => {
  assert.deepEqual(await addedRows(), await expected("addedRows"));
}, 60_000);

// ---------------------------------------------------------------------------
// consolidate-fanin refusal order
// ---------------------------------------------------------------------------

const OTHER = "b2".repeat(20);
const clean = (angle, extra = {}) => ({ angle, verdict: "clean", findings: [], headSha: HEAD, executionIdentity: "r1-u0", ...extra });

const plan = (gate) => ({
  gate, headSha: HEAD, repo: "o/r", pr: "7",
  units: [{ scope: `${gate}-coverage`, angles: ["coverage"], workOrderRef: `review:o/r#7:${gate}:${HEAD}:u0`, workOrderDigest: "sha256:d", executionIdentity: "r1-u0" }],
});

/** One round on disk: `files` by name, optionally an emit plan with its gate context. */
async function round(root, { files = {}, gate, emit, context = { scope: {} }, requestPlan, options = {} }) {
  const findingsDir = path.join(root, "findings");
  await mkdir(findingsDir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    if (content === "DIRECTORY") await mkdir(path.join(findingsDir, name));
    else await writeFile(path.join(findingsDir, name), typeof content === "string" ? content : JSON.stringify(content));
  }
  const tmpRoot = path.join(root, "tmp");
  const input = { findingsDir, tmpRoot, receiptTmpRoot: tmpRoot, repoRoot: root, headSha: HEAD, ledgerOut: path.join(root, "out", "ledger.json"), ...(gate ? { gate } : {}) };
  if (emit) {
    input.emitPlan = buildGateEmitPlanPath({ repo: "o/r", pr: "7", gate: emit, headSha: HEAD, tmpRoot });
    input.gate = emit;
    await mkdir(path.dirname(input.emitPlan), { recursive: true });
    await writeFile(input.emitPlan, JSON.stringify(plan(emit)));
    const contextPath = buildGateContextPath({ repo: "o/r", pr: "7", gate: emit, headSha: HEAD, tmpRoot });
    await mkdir(path.dirname(contextPath), { recursive: true });
    if (context) await writeFile(contextPath, JSON.stringify(context));
  }
  if (requestPlan) {
    const file = path.join(tmpRoot, "gate-context", "o-r", "pr-7", `draft_gate-${HEAD}.dispatch-plan.json`);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ requestGroups: [{ angles: ["coverage"] }] }));
  }
  return { ...input, ...options };
}

const carried = (angles, inPlan = angles) => ({ carriedAngles: angles, carryForwardPlan: inPlan.map((angle) => ({ angle, carriedFromHead: OTHER })) });
const blocked = { angle: "docs", verdict: "blocked", findings: [] };
const badShape = { verdict: "clean" };
const badStamp = clean("docs", { headSha: OTHER });
const labels = { scope: {}, verifiedItemLabels: ["Label"] };
const wrongLabel = { "acceptance-criteria.json": clean("acceptance-criteria", { verifiedItems: ["AC9"] }) };

const PAIRS = {
  "head-sha format, emit-plan key": { emit: "draft_gate", options: { headSha: "zz", gate: "review" } },
  "emit-plan key, findings-dir unreadable": { emit: "draft_gate", options: { gate: "review", findingsDir: "/nonexistent-findings" } },
  "emit-plan path, findings-dir unreadable": { emit: "draft_gate", options: { findingsDir: "/nonexistent-findings", emitPlan: "<copy>" } },
  "entry kind, invalid JSON": { files: { "a.json": "{", "b.json": "DIRECTORY" } },
  "empty dir, carried angle without a gate": { options: { carryForwardPlan: [] } },
  "invalid JSON in the first file, shape in the second": { files: { "a.json": "{", "b.json": badShape } },
  "shape in the first file, invalid JSON in the second": { files: { "a.json": badShape, "b.json": "{" } },
  "shape, head stamp in one artifact": { files: { "a.json": { verdict: "clean", headSha: OTHER } } },
  "head stamp, duplicate angle": { files: { "a.json": clean("docs"), "b.json": badStamp } },
  "duplicate angle, gate context unreadable": { emit: "draft_gate", context: null, files: { "a.json": clean("docs"), "b.json": clean("docs") } },
  "gate context unreadable, verified items": { emit: "pre_approval_gate", context: null, files: wrongLabel },
  "verified items, delivery receipt": { emit: "pre_approval_gate", context: labels, files: wrongLabel },
  "delivery receipt, records floor": { emit: "draft_gate", requestPlan: true, files: { "coverage.json": clean("coverage") } },
  "delivery receipt, carried angle": { emit: "draft_gate", files: { "coverage.json": clean("coverage") }, options: carried(["correctness"]) },
  "records floor, carried angle": { gate: "draft_gate", requestPlan: true, files: { "coverage.json": clean("coverage") }, options: carried(["docs"], []) },
  "carried angle without a gate, without a plan": { files: { "a.json": clean("coverage") }, options: { carriedAngles: ["docs"] } },
  "carry plan missing, never carried": { gate: "draft_gate", files: { "a.json": clean("coverage") }, options: { carriedAngles: ["pr-description"] } },
  "carry plan entry shape, never carried": { gate: "draft_gate", files: { "a.json": clean("coverage") }, options: { carriedAngles: ["pr-description"], carryForwardPlan: [{ angle: "pr-description" }] } },
  "never carried, not in the plan": { gate: "draft_gate", files: { "a.json": clean("coverage") }, options: carried(["pr-description"], []) },
  "not in the plan, then never carried": { gate: "draft_gate", files: { "a.json": clean("coverage") }, options: carried(["docs", "pr-description"], []) },
  "never carried, then not in the plan": { gate: "draft_gate", files: { "a.json": clean("coverage") }, options: carried(["pr-description", "docs"], []) },
  "prior artifact not clean, blocked": { gate: "draft_gate", files: { "a.json": blocked }, options: carried(["docs"]) },
  "not in the plan, blocked": { gate: "draft_gate", files: { "a.json": blocked }, options: carried(["docs"], []) },
  "blocked, missing resolved angle": { files: { "a.json": blocked }, options: { resolvedAngles: ["docs", "scope"] } },
};

async function refusalPairs() {
  const table = {};
  for (const [name, spec] of Object.entries(PAIRS)) {
    const root = await mkdtemp(path.join(os.tmpdir(), "fanin-pairs-"));
    try {
      await writeFile(path.join(root, ".devloops"), "version: 1\n");
      const input = await round(root, spec);
      if (input.emitPlan && spec.options?.emitPlan === "<copy>") {
        const copy = path.join(root, "plan.json");
        await writeFile(copy, JSON.stringify(plan("draft_gate")));
        input.emitPlan = copy;
      }
      const scrub = (text) => text?.split(root).join("<root>");
      table[name] = await consolidateGateFanin(input).then(
        () => "accepted",
        (error) => ({ error: scrub(error.message), ...(error.recovery ? { recovery: scrub(error.recovery) } : {}) }),
      );
      await assert.rejects(readFile(path.join(root, "out", "ledger.json")), { code: "ENOENT" }, `${name} wrote a ledger`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
  return table;
}

test("consolidate-fanin keeps the order of its refusals", async () => {
  assert.deepEqual(await refusalPairs(), await expected("faninRefusalPairs"));
}, 60_000);
