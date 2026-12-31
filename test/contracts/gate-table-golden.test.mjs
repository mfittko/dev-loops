// The golden answers of each function and command that maps a gate to settings, one row per
// surface and one column per gate. `gates.draft` and `gates.preApproval` differ in every value read.
// judge-pass keeps its own three-gate table in test/loop/judge-pass.test.mjs.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, test } from "bun:test";

import { loadDevLoopConfig } from "@dev-loops/core/config";
import { GATE_CONFIG_KEY, resolveGateAngleCatalogKey } from "@dev-loops/core/loop/gate-fanin";
import { resolveOperationAnglePool } from "@dev-loops/core/loop/review-operation";

import { mapGateToConfigKey } from "../../scripts/github/_gate-artifact-paths.mts";
import { LIFECYCLE_GATES } from "../../scripts/github/_gate-names.mts";
import { closeGateFindings } from "../../scripts/github/close-gate-findings.mts";
import { resolveHeadAngles } from "../../scripts/github/write-gate-context.mts";
import { checkProvenanceAngleCoverage } from "../../scripts/github/write-gate-findings-log.mts";
import { consolidateGateFanin } from "../../scripts/loop/consolidate-fanin.mts";
import { run as printGates } from "../../scripts/loop/print-gates.mts";
import { runIdFreeEnv, useGhBridge } from "../_helpers.mjs";
import { seedJudgeSources } from "../loop/_judge-delivery-fixture.mjs";
import { emitJudgeWorkOrder } from "../../scripts/loop/emit-judge-work-order.mts";

const GATES = ["draft_gate", "pre_approval_gate", "review"];
const HEAD = "a".repeat(40);
const root = await mkdtemp(path.join(os.tmpdir(), "gate-table-golden-"));
afterAll(() => rm(root, { recursive: true, force: true }));
await writeFile(path.join(root, ".devloops.json"), JSON.stringify({
  version: 1,
  gates: {
    draft: { angles: [{ name: "draft-only", mandatory: true }], blockCleanOnFindingSeverities: ["high"], mediumFixWindow: 1, inlineSeverityFloor: "low" },
    preApproval: { angles: [{ name: "pre-only", mandatory: true }], blockCleanOnFindingSeverities: ["high", "medium"], mediumFixWindow: 2, inlineSeverityFloor: "low" },
  },
}));
const { config } = await loadDevLoopConfig({ repoRoot: root });

const attempt = async (fn) => {
  try {
    return await fn();
  } catch (error) {
    return `refused: ${error.message.split(/[:(]/u)[0].trim()}`;
  }
};
const only = (angles) => angles.filter((angle) => angle.endsWith("-only"));

async function consolidatedVerdict(gate) {
  const dir = await mkdtemp(path.join(root, "fanin-"));
  await writeFile(path.join(dir, "kiss.json"), JSON.stringify({ angle: "kiss", verdict: "findings_present", findings: [{ severity: "medium", summary: "too clever" }] }));
  return (await consolidateGateFanin({ findingsDir: dir, gate, repoRoot: root })).overallVerdict;
}

async function judgeFixWindow(gate) {
  const cwd = await mkdtemp(path.join(root, "judge-"));
  await writeFile(path.join(cwd, ".devloops.json"), await readFile(path.join(root, ".devloops.json"), "utf8"));
  const plan = await emitJudgeWorkOrder(await seedJudgeSources(cwd, { gate, headSha: HEAD }));
  return plan.workOrder.mediumFixWindow;
}

// The folded low of a ledger is filed only when the gate's inline floor is above it.
async function closeFilesFoldedLow(gate) {
  const cwd = await mkdtemp(path.join(root, "close-"));
  await writeFile(path.join(cwd, ".devloops.json"), await readFile(path.join(root, ".devloops.json"), "utf8"));
  const ledgerPath = path.join(cwd, "ledger.json");
  const finding = { severity: "low", angle: "naming", summary: "casing nit", operatorVisible: true, judgeDisposition: "defer" };
  await writeFile(ledgerPath, JSON.stringify({ repo: "o/r", pr: 7, gate, headSha: HEAD, verdict: "findings_present", loggedAt: "2026-08-03T00:00:00.000Z", findings: [finding] }));
  let filing = false;
  const runChild = async (command, args) => {
    const line = args.join(" ");
    const ok = (value) => ({ code: 0, stdout: `${JSON.stringify(value)}\n`, stderr: "" });
    if (command !== "gh") return { code: 0, stdout: "", stderr: "" };
    if (line === "api user") return ok({ login: "gate-bot" });
    if (line.includes("per_page=100")) return ok([]);
    if (line.includes("reviewThreads")) return ok({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } } });
    filing = true;
    return { code: 1, stdout: "", stderr: "stop at the first filing call" };
  };
  await closeGateFindings({ ledgerPath, tmpRoot: path.join(cwd, "tmp") }, { env: runIdFreeEnv(), ghCommand: "gh", runChild: useGhBridge(runChild), repoRoot: cwd }).catch((error) => {
    if (!filing) throw error;
  });
  return filing;
}

async function catalogSection(gate) {
  const provenance = { perAngle: [{ angle: "draft-only" }, { angle: "pre-only" }] };
  try {
    await checkProvenanceAngleCoverage(provenance, gate, { repoRoot: root });
    return "covered";
  } catch (error) {
    return error.message.match(/gates\.(\w+)\./u)?.[1] ?? error.message;
  }
}

async function printedGates() {
  let text = "";
  await printGates({ stdout: { write: (chunk) => { text += chunk; } }, repoRoot: root });
  return text.split("\n").filter((line) => /gate:$|requireCi:|^ {2}\w+-only /u.test(line)).map((line) => line.trim().split(/\s{2,}/u)[0]);
}

test("each function and command that maps a gate to settings gives the recorded answer", async () => {
  const rows = {
    "GATE_CONFIG_KEY": (gate) => GATE_CONFIG_KEY[gate] ?? null,
    "lifecycle gate": (gate) => LIFECYCLE_GATES.includes(gate),
    "resolveGateAngleCatalogKey": (gate) => resolveGateAngleCatalogKey(gate),
    "mapGateToConfigKey": (gate) => mapGateToConfigKey(gate),
    "resolveOperationAnglePool": (gate) => only(resolveOperationAnglePool(config, gate)),
    "write-gate-context head angles": async (gate) => only((await resolveHeadAngles(config, gate, { fullLabel: false, sizeOutcome: null, checkFloors: false, seamInput: { gate } }, root)).recommendedAngles ?? []),
    "write-gate-findings-log provenance coverage": catalogSection,
    "consolidate-fanin verdict on a medium": consolidatedVerdict,
    "emit-judge-work-order mediumFixWindow": judgeFixWindow,
    "close-gate-findings files a folded low": closeFilesFoldedLow,
  };
  const actual = {};
  for (const [name, read] of Object.entries(rows)) {
    actual[name] = [];
    for (const gate of GATES) actual[name].push(await attempt(() => read(gate)));
  }
  const refused = "refused: Unknown gate";
  assert.deepEqual(actual, {
    "GATE_CONFIG_KEY": ["draft", "preApproval", null],
    "lifecycle gate": [true, true, false],
    "resolveGateAngleCatalogKey": ["draft", "preApproval", "draft"],
    "mapGateToConfigKey": ["draft", "preApproval", refused],
    "resolveOperationAnglePool": [["draft-only"], ["pre-only"], ["draft-only", "pre-only"]],
    "write-gate-context head angles": [["draft-only"], ["pre-only"], refused],
    "write-gate-findings-log provenance coverage": ["draft", "preApproval", "covered"],
    "consolidate-fanin verdict on a medium": ["clean", "findings_present", "findings_present"],
    "emit-judge-work-order mediumFixWindow": [1, 2, 2],
    // `review` has no section: the close reads the built-in floor `medium`, so the low is folded.
    "close-gate-findings files a folded low": [false, false, true],
  });
  assert.deepEqual(await printedGates(), [
    "draft gate:", "requireCi: true", "draft-only",
    "pre-approval gate:", "requireCi: true (always enforced)", "pre-only",
  ]);
});
