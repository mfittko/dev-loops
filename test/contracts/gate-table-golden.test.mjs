// The golden answers of each function and command that maps a gate to settings, one row per
// surface and one column per gate. `gates.draft` and `gates.preApproval` differ in every value read.
// judge-pass keeps its own three-gate table in test/loop/judge-pass.test.mjs.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, test } from "bun:test";

import { loadDevLoopConfig } from "@dev-loops/core/config";
import { GATE_CONFIG_KEY, resolveGateAngleCatalogKey } from "@dev-loops/core/loop/gate-fanin";
import { resolveOperationAnglePool } from "@dev-loops/core/loop/review-operation";

import { mapGateToConfigKey } from "../../scripts/github/_gate-artifact-paths.mts";
import { LIFECYCLE_GATES } from "../../scripts/github/_gate-names.mts";
import { closeGateFindings } from "../../scripts/github/close-gate-findings.mts";
import { resolveHeadAngles } from "../../scripts/github/_gate-angles.mts";
import { checkProvenanceAngleCoverage } from "../../scripts/github/write-gate-findings-log.mts";
import { consolidateGateFanin } from "../../scripts/loop/consolidate-fanin.mts";
import { run as printGates } from "../../scripts/loop/print-gates.mts";
import { DEFAULT_TEST_PR_BODY, NO_APPROVAL_KEY_ENV, runIdFreeEnv, spawnSyncTrusted as spawnSync, useGhBridge } from "../_helpers.mjs";
import { seedJudgeSources } from "../loop/_judge-delivery-fixture.mjs";
import { emitJudgeWorkOrder } from "../../scripts/loop/emit-judge-work-order.mts";
import { buildFanoutEnforcement } from "../../scripts/github/detect-checkpoint-evidence.mts";
import { parseUpsertCheckpointVerdictCliArgs, upsertCheckpointVerdict } from "../../scripts/github/upsert-checkpoint-verdict.mts";
import { runHandoff } from "../../scripts/loop/copilot-pr-handoff.mts";
import { resolveCapBrakes } from "../../scripts/loop/detect-pr-gate-coordination-state.mts";

const GATES = ["draft_gate", "pre_approval_gate", "review"];
const HEAD = "a".repeat(40);
const script = (name) => fileURLToPath(new URL(`../../scripts/${name}`, import.meta.url));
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

// A directory with its own `.devloops.json`, for a row that reads a setting the shared file does not vary.
async function gateRepo(gates) {
  const cwd = await mkdtemp(path.join(root, "repo-"));
  await writeFile(path.join(cwd, ".devloops.json"), JSON.stringify({ version: 1, refinement: { maxCopilotRounds: 0 }, gates }));
  return cwd;
}
const settingsOf = async (cwd) => (await loadDevLoopConfig({ repoRoot: cwd })).config;

// An inline post, on a draft PR for every gate but pre_approval_gate: the verdict the poster writes, or its refusal.
async function postedVerdict(cwd, gate, extraArgs) {
  let posted = "";
  const pr = JSON.stringify({ number: 17, state: "OPEN", isDraft: gate !== "pre_approval_gate", headRefOid: HEAD, baseRefName: "main", baseRefOid: "b".repeat(40), body: DEFAULT_TEST_PR_BODY, closingIssuesReferences: [], reviews: [], statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS", name: "ci" }] });
  const runChild = async (command, args = [], _env, stdin = "") => {
    const line = args.join(" ");
    const ok = (stdout) => ({ code: 0, stdout: `${stdout}\n`, stderr: "" });
    if (command === "git") return ok("");
    if (line.includes("pulls/17/reviews") && line.includes("-X POST")) {
      posted = String(stdin);
      return ok('{"id":101,"html_url":"https://github.com/o/r/pull/17#pullrequestreview-101"}');
    }
    if (line.includes("requested_reviewers")) return ok('{"users":[],"teams":[]}');
    if (line.includes("/actions/runs?head_sha=")) return ok('[{"workflow_runs":[]}]');
    if (line === "api user") return ok('{"login":"gate-bot"}');
    if (line.includes("graphql")) return ok('{"data":{"repository":{"pullRequest":{"reviewThreads":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[]}}}}}');
    // A ready PR needs a clean draft_gate comment before pre_approval_gate can start.
    if (line.includes("issues/17/comments")) return ok(gate !== "pre_approval_gate" ? "[]" : JSON.stringify([[{ body: `Gate review: draft_gate\nReviewed head SHA: ${HEAD}\nVerdict: clean\nFindings summary: none\nNext action: mark ready`, id: 100, user: { login: "gate-bot" }, author_association: "OWNER", html_url: "https://github.com/o/r/pull/17#issuecomment-100", created_at: "2026-06-05T00:00:00Z", updated_at: "2026-06-05T00:00:00Z" }]]));
    if (/pulls\/17\/(reviews|files)/u.test(line)) return ok("[]");
    return ok(line.includes("--json") ? pr : "{}");
  };
  const options = parseUpsertCheckpointVerdictCliArgs(["--repo", "o/r", "--pr", "17", "--gate", gate, "--head-sha", HEAD,
    "--findings-summary", "golden", "--next-action", "follow", "--inline-reason", "golden", ...extraArgs]);
  // The size budget of pre_approval_gate reads git: a stub answers for the fixture head, for this post only.
  await writeFile(path.join(cwd, "git"), "#!/bin/sh\n[ \"$1\" = cat-file ] && exit 1\nexit 0\n", { mode: 0o755 });
  const originalPath = process.env.PATH;
  process.env.PATH = [cwd, originalPath].join(path.delimiter);
  try {
    await upsertCheckpointVerdict(options, { env: { ...runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ...NO_APPROVAL_KEY_ENV }, ghCommand: "gh", repoRoot: cwd, runChild: useGhBridge(runChild) });
  } finally {
    process.env.PATH = originalPath;
  }
  return /\*\*Verdict:\*\* (\w+)/u.exec(posted)?.[1] ?? "posted";
}
const counts = (medium) => ["--findings-severity-counts", JSON.stringify({ high: 0, medium, low: 0, question: 0, nit: 0 })];

async function posterBlocking(gate) {
  const cwd = await gateRepo({ requireFanoutEvidence: false, draft: { blockCleanOnFindingSeverities: ["high"] }, preApproval: { blockCleanOnFindingSeverities: ["high", "medium"] } });
  return postedVerdict(cwd, gate, ["--verdict", "clean", ...counts(1)]);
}

async function writeRounds(cwd, gate, heads, findings) {
  const dir = path.join(cwd, "tmp", "gate-findings", "o-r", "pr-17");
  await mkdir(dir, { recursive: true });
  for (const [i, head] of heads.entries()) {
    await writeFile(path.join(dir, `${gate}-${head}.json`), JSON.stringify({ repo: "o/r", pr: 17, gate, headSha: head, verdict: "findings_present", overallVerdict: "findings_present", loggedAt: `2026-11-0${i + 1}T00:00:00.000Z`, findings }));
  }
  return path.join(dir, `${gate}-${heads.at(-1)}.json`);
}
const PRIOR_HEADS = ["1", "2", "3"].map((c) => c.repeat(40));
const securityHigh = [{ severity: "high", angle: "security", summary: "token leak", judgeDisposition: "act", judgeRationale: "r", judgeFix: "fix it" }];

// Round 4: past a cap of 3 a security high blocks, under a cap of 9 it goes to the fixer.
async function posterRoundCap(gate) {
  const cwd = await gateRepo({ requireFanoutEvidence: false, draft: { maxReviewRounds: 3 }, preApproval: { maxReviewRounds: 9 } });
  await writeRounds(cwd, gate, PRIOR_HEADS, []);
  const ledger = await writeRounds(cwd, gate, [HEAD], securityHigh);
  return postedVerdict(cwd, gate, ["--findings-ledger", ledger, ...counts(0), ...(gate === "review" ? ["--judge-spec-source", "pr_body"] : [])]);
}

async function fanoutGate(cwd, gate) {
  const marker = { visible: true, headSha: HEAD, executionMode: "fanout_fanin" };
  const enforcement = await buildFanoutEnforcement({ repo: "o/r", pr: 17, currentHeadSha: HEAD, draftGateMarker: marker, preApprovalGateMarker: marker, config: await settingsOf(cwd), cwd });
  return enforcement.gates.find((entry) => entry.name === gate);
}
const fanoutAngles = async (gate) => only((await fanoutGate(root, gate))?.mandatoryAngles ?? []);
const fanoutRequired = async (gate) => Boolean(await fanoutGate(await gateRepo({ draft: { required: false }, preApproval: { required: true } }), gate));

async function emitStopsOnRedCi(gate) {
  const cwd = await gateRepo({ draft: { requireCi: false }, preApproval: { requireCi: true } });
  const ciFile = path.join(cwd, "ci.json");
  await writeFile(ciFile, JSON.stringify({ ok: true, status: "failure", settled: true, ciStatus: "failure", headSha: HEAD, failedChecks: [{ name: "build" }] }));
  const result = spawnSync("node", [script("github/emit-fanout-dispatch.mts"), "--repo", "o/r", "--pr", "17", "--gate", gate, "--head-sha", HEAD, "--tmp-root", path.join(cwd, "tmp"), "--ci-file", ciFile], { cwd, encoding: "utf8" });
  return `${result.stdout}${result.stderr}`.includes("ci_not_green");
}

async function capBrakesCap(gate) {
  // The detector reads the two lifecycle gates from the draft state of the PR; `review` cannot reach it.
  if (gate === "review") return null;
  const cwd = await gateRepo({ draft: { maxReviewRounds: 3 }, preApproval: { maxReviewRounds: 4 } });
  await writeRounds(cwd, gate, [HEAD], securityHigh);
  const facts = await resolveCapBrakes({ repo: "o/r", pr: 17, currentHeadSha: HEAD, prData: { isDraft: gate === "draft_gate" } }, { repoRoot: cwd, config: await settingsOf(cwd) });
  return facts.cap;
}

function dispatchAccepts(gate) {
  const key = GATE_CONFIG_KEY[gate] ?? gate;
  const result = spawnSync("node", [script("loop/resolve-gate-dispatch.mts"), "--gate", key], { cwd: root, encoding: "utf8" });
  return result.status === 0 ? JSON.parse(result.stdout).gate : `refused: ${key}`;
}

// The Codex preflight hands the settings key to resolve-gate-dispatch; the gate action reaches the two lifecycle gates only.
async function handoffDispatchKey(gate) {
  const action = { draft_gate: "run_draft_gate", pre_approval_gate: "run_pre_approval_gate" }[gate];
  if (!action) return null;
  let key = null;
  await runHandoff({ repo: "o/r", pr: 17, codexReviewerSpawnUnavailable: true }, {
    repoRoot: root,
    env: { CODEX_THREAD_ID: "golden" },
    execPreflight(_command, args) {
      if (args[0].endsWith("detect-pr-gate-coordination-state.mts")) return JSON.stringify({ ok: true, nextAction: action, currentHeadSha: HEAD });
      if (args[0].endsWith("view-pr.mts")) return JSON.stringify({ ok: true, pr: { headRefOid: HEAD, baseRefName: "main", labels: [] } });
      key = args[args.indexOf("--gate") + 1];
      return JSON.stringify({ ok: true, mode: "full_fanout" });
    },
  });
  return key;
}

test("each function and command that maps a gate to settings gives the recorded answer", async () => {
  const rows = {
    "upsert-checkpoint-verdict blocking severities": posterBlocking,
    "upsert-checkpoint-verdict round cap": posterRoundCap,
    "detect-checkpoint-evidence fan-out angles": fanoutAngles,
    "detect-checkpoint-evidence required gate": fanoutRequired,
    "emit-fanout-dispatch stops on red CI": emitStopsOnRedCi,
    "detector resolveCapBrakes cap": capBrakesCap,
    "resolve-gate-dispatch accepted key": dispatchAccepts,
    "copilot-pr-handoff dispatch key": handoffDispatchKey,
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
    // draft judges a medium clean, pre_approval_gate blocks on it, and `review` has no blocking severities.
    "upsert-checkpoint-verdict blocking severities": ["clean", "refused: Cannot set verdict \"clean\" for pre_approval_gate", "clean"],
    // `review` has no cap.
    "upsert-checkpoint-verdict round cap": ["blocked", "findings_present", "findings_present"],
    "detect-checkpoint-evidence fan-out angles": [["draft-only"], ["pre-only"], []],
    "detect-checkpoint-evidence required gate": [false, true, false],
    "emit-fanout-dispatch stops on red CI": [false, true, true],
    "detector resolveCapBrakes cap": [3, 4, null],
    "resolve-gate-dispatch accepted key": ["draft", "preApproval", "refused: review"],
    "copilot-pr-handoff dispatch key": ["draft", "preApproval", null],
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
    "pre-approval gate:", "requireCi: true", "pre-only",
  ]);
});
