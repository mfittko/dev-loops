import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, utimes, writeFile } from "node:fs/promises";
import { fingerprintFinding } from "../../scripts/github/_gate-finding-text.mts";
import { initGitFixture, runForCode, runInProcess, seedFaninProvenance, spawnSyncTrusted as spawnSync } from "../_helpers.mjs";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { REVIEWER_WORK_ORDER_MAX_BYTES, buildAngleNamingSuffix, main as emitMain, unitBudgetBasis, unitTemplateKeys } from "../../scripts/github/emit-fanout-dispatch.mts";
import { countCapRounds, listPriorFindingsLogHeads } from "../../scripts/github/_gate-rounds.mts";
import { dispatchUnitScope, expandDispatchUnits, packDispatchUnits, sanitizeScopeSegment, splitSubUnitName, unitScopeSegment } from "../../scripts/github/_dispatch-units.mts";
import { buildSourceTemplate, registerRoleTemplate, roleTemplateBuilder } from "../../scripts/github/_role-template.mts";
import { buildGateContextPath, buildGateEmitPlanPath, buildGateFaninLedgerPath, buildGateReviewsDir, mapGateToConfigKey } from "../../scripts/github/_gate-artifact-paths.mts";
import { readCompletedAnglesForHead, renderPrBodyRead, renderRequiredReadLine } from "../../scripts/github/_gate-context-reader.mts";
import { parseWriteGateContextCliArgs, resolveFanoutDispatch, writeGateContext } from "../../scripts/github/write-gate-context.mts";
import { OUT_OF_BAND_WRITE, writeSealed } from "../../scripts/github/_gate-artifact-seal.mts";
import { buildLogPath } from "../../scripts/github/_gate-artifact-paths.mts";
import { loadDevLoopConfig } from "@dev-loops/core/config";
import { resolveReviewerRole } from "@dev-loops/core/config/role-routing";
import { resolveGateAnglesDynamic } from "@dev-loops/core/loop/gate-angle-selection";
import { resolveGateAngles } from "@dev-loops/core/loop/gate-dispatch-policy";
import { fileURLToPath } from "node:url";
import { buildCarryForwardPlan } from "../../scripts/github/resolve-angle-carry-forward.mts";
import { countFreshDispatchUnits } from "@dev-loops/core/loop/fanout-provenance";
import { consolidateGateFanin, parseConsolidateFaninCliArgs } from "../../scripts/loop/consolidate-fanin.mts";
import { verifyEmitPlanProvenance, writeGateFindingsLog } from "../../scripts/github/write-gate-findings-log.mts";
import { PROHIBITED_REVIEWER_OPERATIONS, REVIEWER_UNIT_BUDGET, REVIEWER_UNIT_MAX_ANGLES } from "@dev-loops/core/loop/reviewer-unit-bound";
import { VALID_SCOPE_RE } from "../../scripts/github/record-dispatch-prompt-layout.mts";
import { verifyDispatchPromptLayoutForHead } from "../../scripts/github/verify-dispatch-prompt-layout.mts";
import { CHECKPOINT_SENTINEL_PREFIX } from "../../scripts/lib/checkpoint-sentinel.mts";
import { verifyBriefingPrefixesForHead } from "../../scripts/github/verify-briefing-prefixes.mts";
import { createHash } from "node:crypto";
import { runCli as pullCli } from "../../scripts/github/pull-work-order.mts";
import { runCli as priorHeadsCli } from "../../scripts/loop/gate-prior-heads.mts";
import { TOOLCHAIN_ROOT } from "../../scripts/loop/_repo-root-resolver.mts";

const pullMain = (argv, io) => runForCode(pullCli, argv, io);
const priorHeadsMain = (argv, io) => runForCode(priorHeadsCli, argv, io);
import { executionIndexPath, filterTemplateSections, pullReceiptPath, writeExecutionIndex } from "../../scripts/github/_work-order-protocol.mts";

// The angle sections a unit's pinned template prints (ADR 2482): the persona and focus prompt of each angle of the unit.
const unitAngleText = async (unit) => filterTemplateSections(await readFile(unit.workOrder.roleTemplate.path, "utf8"), unit.workOrder.roleTemplate.keys);

const emitCliPath = path.resolve("scripts/github/emit-fanout-dispatch.mts");

// The writer takes provenance only from the keyed fan-in ledger, so these guard
// tests place their hand-built provenance there before the write.
async function writeWithFaninProvenance(options, ctx) {
  return writeGateFindingsLog(options.provenance === undefined ? options : await seedFaninProvenance(options, ctx), ctx);
}

// A draft_gate fan-out needs the settled-green wait-pr-checks result (issue 3414), so a test that is not about the CI step passes one for its head.
const greenCiDir = mkdtempSync(path.join(os.tmpdir(), "dev-loops-emit-fanout-ci-"));
process.on("exit", () => rmSync(greenCiDir, { recursive: true, force: true }));
function withGreenCi(argv) {
  if (argv[argv.indexOf("--gate") + 1] !== "draft_gate" || argv.includes("--ci-file")) return argv;
  const headSha = argv[argv.indexOf("--head-sha") + 1];
  const file = path.join(greenCiDir, `${headSha}.json`);
  writeFileSync(file, JSON.stringify({ ok: true, status: "success", settled: true, ciStatus: "success", headSha }));
  return [...argv, "--ci-file", file];
}
function spawnEmitCli(args, opts = {}) {
  return spawnSync("node", [emitCliPath, ...withGreenCi(args)], { encoding: "utf8", ...opts });
}
const main = (argv, ...rest) => emitMain(withGreenCi(argv), ...rest);

const runEmitInProcess = (args = [], { noGreenCi = false, ...opts } = {}) => runInProcess(() => (noGreenCi ? emitMain : main)(args), opts);

// The reviewer's first step (#2416): pull its work order with the compact reference.
// A reviewer unit counts only with its template receipt too (ADR 2482), so a successful context pull is followed by the bound template pull.
async function runPullCli(unit, opts = {}) {
  const context = await runInProcess(() => pullMain([unit.executionIdentity]), opts);
  if (context.status === 0) await runInProcess(() => pullMain(["--role", "review", unit.executionIdentity]), opts);
  return context;
}

async function withTmpDir(fn) {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-emit-fanout-dispatch-"));
  try {
    return await fn(tmpDir);
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

const HEAD_SHA = "c".repeat(40);

// An artifact stamped as a real reviewer writes it: with the identity of the current plan unit that holds the angle.
async function reviewArtifact(planPath, angle, extra = {}) {
  const plan = await readFile(planPath, "utf8").then(JSON.parse, () => ({ units: [] }));
  const executionIdentity = plan.units.find((unit) => unit.angles.includes(angle))?.executionIdentity;
  return JSON.stringify({ angle, verdict: "clean", headSha: HEAD_SHA, findings: [], executionIdentity, ...extra });
}
const GATE = "pre_approval_gate";
const REPO = "o/r";
const PR = "7";
const PREFIX_BYTES = "## Invariant prefix\nrepo: o/r\nhead: c\n";
const VOLATILE_BYTES = "# volatile tail\ngate: pre_approval_gate\n";

// A CONFIGURED group (design-simplicity — in the shipped gates.fanout.groups),
// an AUTO-CHUNK leftover unit (group:...), and a singleton. Both multi-angle
// units — configured or auto-chunk — share one reviewer each (issue 2180 /
// ADR 0048); only the genuine singleton stays a singleton.
const FANOUT = {
  groups: [
    { name: "design-simplicity", angles: ["dry", "kiss"] },
    { name: "group:determinism+state-concurrency", angles: ["determinism", "state-concurrency"] },
    { name: "contradiction-lens", angles: ["contradiction-lens"] },
  ],
  pendingGroups: [{ name: "contradiction-lens", angles: ["contradiction-lens"] }],
};


// The emitter carries each angle's resolved prompt in the work order and
// refuses a prompt-less angle, so fixtures using synthetic angle names give
// them a prompt through the repo config layer.
async function writeAnglePrompts(tmpDir, angles) {
  const entries = angles.map((angle) => `      - name: ${JSON.stringify(angle)}\n        persona: review\n        prompt: Review the ${JSON.stringify(angle).slice(1, -1)} angle.`);
  await writeFile(path.join(tmpDir, ".devloops"), `version: 1\ngates:\n  preApproval:\n    angles:\n${entries.join("\n")}\n`, "utf8");
}

async function seedBundle(tmpDir, { fanout = FANOUT, withPrefix = true, gate = GATE, artifactExtra = {} } = {}) {
  const dir = path.join(tmpDir, "tmp", "gate-context", "o-r", "pr-7");
  await mkdir(dir, { recursive: true });
  if (withPrefix) await writeFile(path.join(dir, `${gate}-${HEAD_SHA}.briefing-prefix.txt`), PREFIX_BYTES, "utf8");
  await writeFile(path.join(dir, `${gate}-${HEAD_SHA}.briefing-volatile.txt`), VOLATILE_BYTES, "utf8");
  const artifact = fanout === null ? { ...artifactExtra } : { fanout, ...artifactExtra };
  await writeFile(path.join(dir, `${gate}-${HEAD_SHA}.json`), JSON.stringify(artifact), "utf8");
  return dir;
}

test("emit-fanout-dispatch.mjs --help exits 0", () => {
  const result = spawnEmitCli(["--help"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /emit-fanout-dispatch/);
});

test("verification emission stamps the plan and cannot resume another verification", async () => {
  await withTmpDir(async (cwd) => {
    const gate = "review";
    const args = ["--repo", REPO, "--pr", PR, "--gate", gate, "--head-sha", HEAD_SHA];
    const contextDir = await seedBundle(cwd, { gate, artifactExtra: { preApprovalVerificationId: "first-plan" } });
    const fresh = spawnEmitCli(args, { cwd }); // the one spawned success
    assert.equal(fresh.status, 0, fresh.stderr);
    const emitPlanPath = path.join(contextDir, `${gate}-${HEAD_SHA}.emit-plan.json`);
    assert.equal(JSON.parse(await readFile(emitPlanPath, "utf8")).preApprovalVerificationId, "first-plan");
    await seedBundle(cwd, { gate, artifactExtra: { preApprovalVerificationId: "second-plan" } });
    const resumed = await runEmitInProcess([...args, "--pending"], { cwd });
    assert.equal(resumed.status, 1, resumed.stderr);
    const refusal = JSON.parse(resumed.stdout);
    assert.match(refusal.error, /different verification round/);
    assert.match(refusal.recovery, /without --pending/);
  });
});

test("the carry-plan refusal names the resolver command with the latest closed prior head as --prev-head, not the last file name or a blocked head", async () => {
  await withTmpDir(async (repoRoot) => {
    await seedBundle(repoRoot);
    const findingsDir = path.join(repoRoot, "tmp", "gate-findings", "o-r", "pr-7");
    await mkdir(findingsDir, { recursive: true });
    const ledger = (headSha, verdict, loggedAt) => ({ headSha, repo: REPO, pr: Number(PR), gate: GATE, verdict, loggedAt, findings: [] });
    // File-name order is a, b, f; the closed rounds by loggedAt are b then a, and f is blocked.
    const closedLatest = "a".repeat(40);
    for (const [sha, verdict, loggedAt] of [[closedLatest, "clean", "2026-01-03T00:00:00Z"], ["b".repeat(40), "findings_present", "2026-01-01T00:00:00Z"], ["f".repeat(40), "blocked", "2026-01-04T00:00:00Z"]]) {
      await writeFile(path.join(findingsDir, `${GATE}-${sha}.json`), JSON.stringify(ledger(sha, verdict, loggedAt)), "utf8");
    }
    const refused = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA], { cwd: repoRoot });
    assert.equal(refused.status, 1, refused.stderr || refused.stdout);
    assert.ok(JSON.parse(refused.stdout).error.includes(`resolve-angle-carry-forward.mjs --repo ${REPO} --pr ${PR} --gate ${GATE} --prev-head ${closedLatest} --head-sha ${HEAD_SHA}`));
  });
});

test("the carry-plan refusal prints the dev-loops-run launcher and appends --tmp-root only when the caller passed one", async () => {
  await withTmpDir(async (repoRoot) => {
    await seedBundle(repoRoot);
    const findingsDir = path.join(repoRoot, "tmp", "gate-findings", "o-r", "pr-7");
    await mkdir(findingsDir, { recursive: true });
    const prior = "a".repeat(40);
    await writeFile(path.join(findingsDir, `${GATE}-${prior}.json`), JSON.stringify({ headSha: prior, repo: REPO, pr: Number(PR), gate: GATE, verdict: "clean", loggedAt: "2026-01-03T00:00:00Z", findings: [] }), "utf8");
    const args = ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA];
    const plain = JSON.parse((await runEmitInProcess(args, { cwd: repoRoot })).stdout).error;
    assert.ok(plain.includes(`Run dev-loops-run scripts/github/resolve-angle-carry-forward.mjs --repo ${REPO} --pr ${PR} --gate ${GATE} --prev-head ${prior} --head-sha ${HEAD_SHA} from`));
    const tmpRoot = path.join(repoRoot, "tmp");
    const rooted = JSON.parse((await runEmitInProcess([...args, "--tmp-root", tmpRoot], { cwd: repoRoot })).stdout).error;
    assert.ok(rooted.includes(`--head-sha ${HEAD_SHA} --tmp-root ${tmpRoot} from`));
  });
});

test("a closed round written before the latest quarantine and a blocked round make no re-gate", async () => {
  await withTmpDir(async (repoRoot) => {
    await seedBundle(repoRoot);
    const findingsDir = path.join(repoRoot, "tmp", "gate-findings", "o-r", "pr-7");
    await mkdir(findingsDir, { recursive: true });
    const ledger = (headSha, verdict, loggedAt) => ({ headSha, repo: REPO, pr: Number(PR), gate: GATE, verdict, loggedAt, findings: [] });
    const before = "a".repeat(40);
    const after = "f".repeat(40);
    await writeFile(path.join(findingsDir, `${GATE}-${before}.json`), JSON.stringify(ledger(before, "clean", "2026-01-01T00:00:00Z")), "utf8");
    await writeFile(path.join(findingsDir, `${GATE}-${after}.json`), JSON.stringify(ledger(after, "blocked", "2026-01-03T00:00:00Z")), "utf8");
    const quarantineDir = path.join(repoRoot, "tmp", "quarantined-gate-findings", "o-r", "pr-7", `${GATE}-q1`);
    await mkdir(quarantineDir, { recursive: true });
    await writeFile(path.join(quarantineDir, "quarantine.json"), JSON.stringify({ status: "complete", quarantinedAt: "2026-01-02T00:00:00Z", prevHead: "b".repeat(40) }), "utf8");
    const emitted = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA], { cwd: repoRoot });
    assert.equal(emitted.status, 0, emitted.stderr || emitted.stdout);
    assert.doesNotMatch(emitted.stdout + emitted.stderr, /GATE-EXEC-CARRY-FORWARD-PLAN-REQUIRED/);
  });
});

for (const [kind, unclosed] of [
  ["blocked", { verdict: "blocked" }],
  ["unfinished", { verdict: "findings_present", roundIdentity: { completed: false } }],
]) {
  test(`a ${kind} ledger alone makes no re-gate, and gate prior-heads prints no head for it`, async () => {
    await withTmpDir(async (repoRoot) => {
      await seedBundle(repoRoot);
      const tmpRoot = path.join(repoRoot, "tmp");
      const findingsDir = path.join(tmpRoot, "gate-findings", "o-r", "pr-7");
      await mkdir(findingsDir, { recursive: true });
      const prior = "a".repeat(40);
      await writeFile(path.join(findingsDir, `${GATE}-${prior}.json`), JSON.stringify({ headSha: prior, repo: REPO, pr: Number(PR), gate: GATE, loggedAt: "2026-01-01T00:00:00Z", findings: [], ...unclosed }), "utf8");

      const emitted = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA], { cwd: repoRoot });
      assert.equal(emitted.status, 0, emitted.stderr || emitted.stdout);
      assert.doesNotMatch(emitted.stdout + emitted.stderr, /GATE-EXEC-CARRY-FORWARD-PLAN-REQUIRED/);

      const listed = await runInProcess(() => priorHeadsMain(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA, "--tmp-root", tmpRoot]), { cwd: repoRoot });
      assert.equal(listed.status, 0, listed.stderr);
      assert.deepEqual(JSON.parse(listed.stdout).priorHeads, []);
    });
  });
}

test("a clean inline prior round with the resolver's fallback plan emits the full dispatch", async () => {
  await withTmpDir(async (repoRoot) => {
    const contextDir = await seedBundle(repoRoot);
    const findingsDir = path.join(repoRoot, "tmp", "gate-findings", "o-r", "pr-7");
    await mkdir(findingsDir, { recursive: true });
    const prior = "a".repeat(40);
    await writeFile(path.join(findingsDir, `${GATE}-${prior}.json`), JSON.stringify({ headSha: prior, repo: REPO, pr: Number(PR), gate: GATE, verdict: "clean", executionMode: "inline_single_agent", loggedAt: "2026-01-01T00:00:00Z", findings: [] }), "utf8");
    await writeFile(path.join(contextDir, `${GATE}-${HEAD_SHA}.carry-forward-plan.json`), JSON.stringify({ ok: false, fallback: true, repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, prevHead: prior, carried: [], mustRerun: [] }), "utf8");
    const emitted = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA], { cwd: repoRoot });
    assert.equal(emitted.status, 0, emitted.stderr || emitted.stdout);
    const payload = JSON.parse(await readFile(path.join(contextDir, `${GATE}-${HEAD_SHA}.emit-plan.json`), "utf8"));
    assert.ok(payload.count > 0);
  });
});

// The state a stop leaves between the retirement of head A's log and the first write of the new round: an older live log and head A's retained log.
test("a retired prior-head log gives a fallback plan that emits every unit, with no findings-log change", async () => {
  await withTmpDir(async (repoRoot) => {
    const contextDir = await seedBundle(repoRoot);
    const findingsDir = path.join(repoRoot, "tmp", "gate-findings", "o-r", "pr-7");
    await mkdir(findingsDir, { recursive: true });
    const older = "d".repeat(40);
    const prior = "a".repeat(40);
    const log = { repo: REPO, pr: Number(PR), gate: GATE, verdict: "clean", findings: [] };
    await writeSealed(path.join(findingsDir, `${GATE}-${older}.json`), JSON.stringify({ ...log, headSha: older, loggedAt: "2026-01-01T00:00:00Z" }));
    await writeSealed(path.join(findingsDir, `${GATE}-${prior}.round-1.json`), JSON.stringify({ ...log, headSha: prior, loggedAt: "2026-01-02T00:00:00Z" }));
    const snapshot = async () => Promise.all((await readdir(findingsDir)).sort().map(async (name) => [name, await readFile(path.join(findingsDir, name), "utf8")]));
    const before = await snapshot();

    const resolved = spawnSync("node", [path.resolve("scripts/github/resolve-angle-carry-forward.mts"), "--repo", REPO, "--pr", PR, "--gate", GATE, "--prev-head", prior, "--head-sha", HEAD_SHA, "--tmp-root", "tmp"], { encoding: "utf8", cwd: repoRoot });
    assert.equal(resolved.status, 1, resolved.stderr);
    const emitted = spawnEmitCli(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA], { cwd: repoRoot });
    assert.equal(emitted.status, 0, emitted.stderr || emitted.stdout);
    const angles = JSON.parse(emitted.stdout).units.flatMap((unit) => unit.angles).sort();
    assert.deepEqual(angles, FANOUT.groups.flatMap((group) => group.angles).sort());
    assert.ok(await readFile(path.join(contextDir, `${GATE}-${HEAD_SHA}.emit-plan.json`), "utf8"));
    assert.deepEqual(await snapshot(), before);
  });
});

test("listPriorFindingsLogHeads counts a retained log of another head and never the current head", async () => {
  await withTmpDir(async (repoRoot) => {
    const findingsDir = path.join(repoRoot, "tmp", "gate-findings", "o-r", "pr-7");
    await mkdir(findingsDir, { recursive: true });
    const prior = "a".repeat(40);
    await writeSealed(path.join(findingsDir, `${GATE}-${prior}.round-1.json`), JSON.stringify({ headSha: prior, repo: REPO, pr: Number(PR), gate: GATE, verdict: "clean" }));
    const list = async (headSha) => [...await listPriorFindingsLogHeads({ repo: REPO, pr: PR, gate: GATE, headSha, tmpRoot: path.join(repoRoot, "tmp") })];
    assert.deepEqual(await list(HEAD_SHA), [prior]);
    assert.deepEqual(await list(prior), []);
  });
});

test("the emitter stops on a changed retained log when it is the only prior ledger", async () => {
  await withTmpDir(async (repoRoot) => {
    const contextDir = await seedBundle(repoRoot);
    const findingsDir = path.join(repoRoot, "tmp", "gate-findings", "o-r", "pr-7");
    await mkdir(findingsDir, { recursive: true });
    const prior = "a".repeat(40);
    const retained = path.join(findingsDir, `${GATE}-${prior}.round-1.json`);
    const log = { headSha: prior, repo: REPO, pr: Number(PR), gate: GATE, verdict: "clean" };
    await writeSealed(retained, JSON.stringify(log));
    await writeFile(retained, JSON.stringify({ ...log, verdict: "findings_present" }), "utf8");
    const refused = spawnEmitCli(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA], { cwd: repoRoot });
    assert.notEqual(refused.status, 0);
    assert.ok((refused.stdout + refused.stderr).includes(OUT_OF_BAND_WRITE), refused.stdout + refused.stderr);
    await assert.rejects(() => readFile(path.join(contextDir, `${GATE}-${HEAD_SHA}.emit-plan.json`), "utf8"));
  });
});

test("the carry-plan refusal fails on a retained prior ledger that fails its seal and names no --prev-head", async () => {
  await withTmpDir(async (repoRoot) => {
    await seedBundle(repoRoot);
    const findingsDir = path.join(repoRoot, "tmp", "gate-findings", "o-r", "pr-7");
    await mkdir(findingsDir, { recursive: true });
    const prior = "a".repeat(40);
    const retained = path.join(findingsDir, `${GATE}-${prior}.round-1.json`);
    const log = { headSha: prior, repo: REPO, pr: Number(PR), gate: GATE, verdict: "clean", loggedAt: "2026-01-01T00:00:00Z", findings: [] };
    await writeSealed(retained, JSON.stringify(log));
    await writeFile(retained, JSON.stringify({ ...log, verdict: "findings_present" }), "utf8");
    // A live prior ledger makes the current head a re-gate.
    const live = "d".repeat(40);
    await writeFile(path.join(findingsDir, `${GATE}-${live}.json`), JSON.stringify({ ...log, headSha: live, loggedAt: "2026-01-02T00:00:00Z" }), "utf8");
    const refused = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA], { cwd: repoRoot });
    assert.notEqual(refused.status, 0);
    assert.ok((refused.stdout + refused.stderr).includes(OUT_OF_BAND_WRITE), refused.stdout + refused.stderr);
    assert.ok(!(refused.stdout + refused.stderr).includes("--prev-head"));
  });
});

test("re-gate emit refuses without a carry-forward plan artifact, proceeds once the resolver recorded one (issue #2251 AC2)", async () => {
  await withTmpDir(async (repoRoot) => {
    const contextDir = await seedBundle(repoRoot);
    // A prior findings-log for THIS gate at a DIFFERENT head makes head c a re-gate.
    const priorHead = "d".repeat(40);
    const findingsDir = path.join(repoRoot, "tmp", "gate-findings", "o-r", "pr-7");
    await mkdir(findingsDir, { recursive: true });
    await writeFile(path.join(findingsDir, `${GATE}-${priorHead}.json`), JSON.stringify({
      headSha: priorHead, repo: REPO, pr: Number(PR), gate: GATE, verdict: "findings_present",
      findings: [{ angle: "contradiction-lens", severity: "low", summary: "x" }],
      provenance: { perAngle: [{ angle: "contradiction-lens", reviewer: "r" }] },
    }), "utf8");

    // No carry-forward plan artifact at head c yet -> refuse, spawn zero reviewers.
    const refused = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA], { cwd: repoRoot });
    assert.equal(refused.status, 1, refused.stderr || refused.stdout);
    assert.match(refused.stdout, /GATE-EXEC-CARRY-FORWARD-PLAN-REQUIRED/);
    assert.ok(refused.stdout.includes(`--prev-head ${priorHead} --head-sha`), refused.stdout);
    assert.match(JSON.parse(refused.stdout).recovery, /resolve-angle-carry-forward\.mjs .*write-gate-context\.mjs .*--carried-angles.*plan\.carried\[\]\.angle.*re-run this fan-out, adding --pending --carry-forward-plan-file '?\/[^ ]*-c{40}\.carry-forward-plan\.json'? when the new plan\.carried is not empty/);
    // A refusal leaves no emit-plan (no reviewer prompt emitted).
    await assert.rejects(() => readFile(path.join(contextDir, `${GATE}-${HEAD_SHA}.emit-plan.json`), "utf8"));

    // A plan keyed to the right head/gate but naming a BOGUS prior head (not a
    // real findings-log) does NOT satisfy the guard — a wrong --prev-head cannot
    // be laundered into "the resolver ran".
    const planPath = path.join(contextDir, `${GATE}-${HEAD_SHA}.carry-forward-plan.json`);
    await writeFile(planPath, JSON.stringify({ ok: false, fallback: true, repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, prevHead: "e".repeat(40), carried: [], mustRerun: [] }), "utf8");
    const stillRefused = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA], { cwd: repoRoot });
    assert.equal(stillRefused.status, 1, stillRefused.stderr || stillRefused.stdout);
    assert.match(stillRefused.stdout, /GATE-EXEC-CARRY-FORWARD-PLAN-REQUIRED/);

    // Record the resolver's plan keyed at head c, naming the REAL prior head ->
    // the guard passes, units emit.
    await writeFile(planPath, JSON.stringify({ ok: true, repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, prevHead: priorHead, carried: [], mustRerun: [] }), "utf8");
    const emitted = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA], { cwd: repoRoot });
    assert.equal(emitted.status, 0, emitted.stderr || emitted.stdout);
    const payload = JSON.parse(await readFile(path.join(contextDir, `${GATE}-${HEAD_SHA}.emit-plan.json`), "utf8"));
    assert.ok(payload.count > 0);

    // main() reads plan.resolutionDeltaPaths and writes the Resolution scope into each angle suffix (#3284).
    await writeFile(planPath, JSON.stringify({ ok: true, repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, prevHead: priorHead, carried: [], mustRerun: [], resolutionDeltaPaths: ["src/resolved.mjs"], resolutionDeltaFullPaths: ["src/z.mjs"], resolutionDeltaMerges: ["c".repeat(40)] }), "utf8");
    const scoped = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA], { cwd: repoRoot });
    assert.equal(scoped.status, 0, scoped.stderr || scoped.stdout);
    const scopedUnit = JSON.parse(scoped.stdout).units[0];
    const suffix = await readFile(path.join(contextDir, `${GATE}-${HEAD_SHA}.angle-suffix-${scopedUnit.scope}.txt`), "utf8");
    assert.match(suffix, /Resolution files: "src\/resolved\.mjs"/);
    assert.ok(suffix.includes(`Resolution merges: ${"c".repeat(40)}`));
    assert.match(suffix, /Full-review files: "src\/z\.mjs"/);
    assert.deepEqual(scopedUnit.workOrder.roleTemplate.keys.filter((key) => !key.startsWith("angle:")), ["resolution-scope"]);
    const template = await readFile(scopedUnit.workOrder.roleTemplate.path, "utf8");
    assert.ok(template.includes("`git diff-tree --cc --no-ext-diff -p <merge>`"));
    assert.match(template, /findings outside those hunks are out of scope for the resolution files/);

    // A resolution file with a PR-own edit is listed only for full review: no resolution-hunk limit applies to it.
    await writeFile(planPath, JSON.stringify({ ok: true, repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, prevHead: priorHead, carried: [], mustRerun: [], resolutionDeltaPaths: [], resolutionDeltaFullPaths: ["src/foo.mjs"], resolutionDeltaMerges: ["c".repeat(40)] }), "utf8");
    const ownEdit = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA], { cwd: repoRoot });
    assert.equal(ownEdit.status, 0, ownEdit.stderr || ownEdit.stdout);
    const ownUnit = JSON.parse(ownEdit.stdout).units[0];
    const ownSuffix = await readFile(path.join(contextDir, `${GATE}-${HEAD_SHA}.angle-suffix-${ownUnit.scope}.txt`), "utf8");
    assert.doesNotMatch(ownSuffix, /Resolution files/);
  });
});

test("listPriorFindingsLogHeads rethrows a non-ENOENT readdir error (fail-closed, not laundered into first-round) (issue #2251)", async () => {
  await withTmpDir(async (repoRoot) => {
    // Make the findings-log DIR path a regular file so readdir hits ENOTDIR:
    // the enforcement-critical branch must rethrow, never fail-open to "no
    // prior round" (which would silently skip the carry-forward guard).
    const findingsDir = path.join(repoRoot, "tmp", "gate-findings", "o-r", "pr-7");
    await mkdir(path.dirname(findingsDir), { recursive: true });
    await writeFile(findingsDir, "not a directory", "utf8");
    await assert.rejects(
      () => listPriorFindingsLogHeads({ repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, tmpRoot: path.join(repoRoot, "tmp") }),
      (err) => err && err.code !== "ENOENT",
    );
  });
});

test("listPriorFindingsLogHeads returns the empty set on ENOENT (genuine first round)", async () => {
  await withTmpDir(async (repoRoot) => {
    const heads = await listPriorFindingsLogHeads({ repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, tmpRoot: path.join(repoRoot, "tmp") });
    assert.equal(heads.size, 0);
  });
});

test("listPriorFindingsLogHeads fails closed with gate_artifact_out_of_band_write on a hand-edited sealed prior log (AC2)", async () => {
  await withTmpDir(async (repoRoot) => {
    const findingsDir = path.join(repoRoot, "tmp", "gate-findings", "o-r", "pr-7");
    await mkdir(findingsDir, { recursive: true });
    const sha = "a".repeat(40);
    const file = path.join(findingsDir, `${GATE}-${sha}.json`);
    const log = { headSha: sha, gate: GATE, repo: REPO, pr: Number(PR), verdict: "clean" };
    await writeSealed(file, JSON.stringify(log));
    await writeFile(file, JSON.stringify({ ...log, verdict: "findings_present" }), "utf8");
    await assert.rejects(
      () => listPriorFindingsLogHeads({ repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, tmpRoot: path.join(repoRoot, "tmp") }),
      (err) => err.code === OUT_OF_BAND_WRITE,
    );
  });
});

test("listPriorFindingsLogHeads ignores a file whose recorded headSha does not match its filename (no filename trust) (issue #2251)", async () => {
  await withTmpDir(async (repoRoot) => {
    const findingsDir = path.join(repoRoot, "tmp", "gate-findings", "o-r", "pr-7");
    await mkdir(findingsDir, { recursive: true });
    const bogusSha = "d".repeat(40);
    // A file named like a prior log but whose OWN headSha disagrees with the
    // filename (or is absent) is not a genuine keyed ledger — it must not count.
    await writeFile(path.join(findingsDir, `${GATE}-${bogusSha}.json`), JSON.stringify({ headSha: "e".repeat(40), verdict: "clean" }), "utf8");
    await writeFile(path.join(findingsDir, `${GATE}-${"f".repeat(40)}.json`), "not json at all", "utf8");
    const heads = await listPriorFindingsLogHeads({ repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, tmpRoot: path.join(repoRoot, "tmp") });
    assert.equal(heads.size, 0, "neither the identity-mismatched nor the unparseable file counts as a prior round");
    // A file whose headSha matches its filename but whose recorded gate/repo/pr
    // belongs to another ledger must NOT count (full-identity validation).
    const foreignSha = "b".repeat(40);
    await writeFile(path.join(findingsDir, `${GATE}-${foreignSha}.json`), JSON.stringify({ headSha: foreignSha, gate: "draft_gate", repo: REPO, pr: PR, verdict: "clean" }), "utf8");
    const headsForeign = await listPriorFindingsLogHeads({ repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, tmpRoot: path.join(repoRoot, "tmp") });
    assert.equal(headsForeign.size, 0, "a ledger recording a different gate does not count for this gate");
    // A genuine keyed ledger (recorded headSha === filename, matching identity) DOES count.
    const realSha = "a".repeat(40);
    await writeFile(path.join(findingsDir, `${GATE}-${realSha}.json`), JSON.stringify({ headSha: realSha, gate: GATE, repo: REPO, pr: Number(PR), verdict: "clean" }), "utf8");
    const heads2 = await listPriorFindingsLogHeads({ repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, tmpRoot: path.join(repoRoot, "tmp") });
    assert.deepEqual([...heads2], [realSha]);
  });
});

test("re-gate emit refuses a plan artifact that is not a genuine resolver outcome (no ok:true / fallback:true) (issue #2251)", async () => {
  await withTmpDir(async (repoRoot) => {
    const contextDir = await seedBundle(repoRoot);
    const priorHead = "d".repeat(40);
    const findingsDir = path.join(repoRoot, "tmp", "gate-findings", "o-r", "pr-7");
    await mkdir(findingsDir, { recursive: true });
    await writeFile(path.join(findingsDir, `${GATE}-${priorHead}.json`), JSON.stringify({ headSha: priorHead, repo: REPO, pr: Number(PR), gate: GATE, verdict: "clean" }), "utf8");
    // A hand-written object carrying the five identity fields + a real prevHead,
    // but NO genuine resolver outcome flag, must not satisfy the guard.
    await writeFile(path.join(contextDir, `${GATE}-${HEAD_SHA}.carry-forward-plan.json`),
      JSON.stringify({ repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, prevHead: priorHead, carried: [], mustRerun: [] }), "utf8");
    const refused = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA], { cwd: repoRoot });
    assert.equal(refused.status, 1, refused.stderr || refused.stdout);
    assert.match(refused.stdout, /GATE-EXEC-CARRY-FORWARD-PLAN-REQUIRED/);
  });
});

test("first-round emit (no prior findings-log) never requires a carry-forward plan (issue #2251 AC2 negative)", async () => {
  await withTmpDir(async (repoRoot) => {
    await seedBundle(repoRoot);
    // No prior findings-log anywhere -> not a re-gate -> guard does not fire.
    const emitted = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA], { cwd: repoRoot });
    assert.equal(emitted.status, 0, emitted.stderr || emitted.stdout);
  });
});

test("write-gate-context --carried-angles records preflight.carriedAngles and excludes the fully-carried unit from pendingGroups (issue #2251 AC3)", async () => {
  await withTmpDir(async (repoRoot) => {
    await writeFile(path.join(repoRoot, ".devloops"), "version: 1\ngates:\n  draft:\n    angles:\n      - name: pr-description\n        enabled: false\n      - name: holistic\n        enabled: false\n", "utf8");
    const { config, errors } = await loadDevLoopConfig({ repoRoot });
    assert.deepEqual(errors, []);
    const carried = ["coverage", "correctness"];
    const fanout = resolveFanoutDispatch(config, "draft", carried, { carriedAngles: carried });
    assert.deepEqual([...fanout.preflight.carriedAngles].sort(), [...carried].sort());
    // Every dispatch unit is fully carried, so none remain pending.
    assert.deepEqual(fanout.pendingGroups, []);
    const opts = parseWriteGateContextCliArgs([
      "--repo", REPO, "--pr", PR, "--gate", "draft_gate", "--head-sha", HEAD_SHA,
      "--angles", JSON.stringify(carried), "--carried-angles", JSON.stringify(carried),
    ]);
    opts.config = config;
    opts.fanoutDispatch = fanout;
    await writeGateContext(opts, { repoRoot });
    const artifact = JSON.parse(await readFile(path.join(repoRoot, "tmp", "gate-context", "o-r", "pr-7", `draft_gate-${HEAD_SHA}.json`), "utf8"));
    assert.deepEqual([...artifact.fanout.preflight.carriedAngles].sort(), [...carried].sort());
    assert.deepEqual(artifact.fanout.pendingGroups, []);
  });
});

test("all-carried rounds consume the real emitter's keyed zero-unit plan through fan-in and ledger writing", async () => {
  await withTmpDir(async (repoRoot) => {
    const gate = "draft_gate";
    await writeFile(path.join(repoRoot, ".devloops"), "version: 1\ngates:\n  draft:\n    angles:\n      - name: pr-description\n        enabled: false\n      - name: holistic\n        enabled: false\n", "utf8");
    const { config, errors } = await loadDevLoopConfig({ repoRoot });
    assert.deepEqual(errors, []);
    const plan = buildCarryForwardPlan({
      log: { headSha: "b".repeat(40), verdict: "clean", findings: [],
        provenance: { perAngle: ["coverage", "correctness"].map((angle) => ({ angle, reviewer: "prior-reviewer", model: "review-model" })) } },
      changedFiles: ["docs/readme.md"],
    });
    const carriedNames = ["coverage", "correctness"];
    assert.deepEqual(plan.carried.map((entry) => entry.angle), carriedNames);
    const fanout = resolveFanoutDispatch(config, "draft", carriedNames, { carriedAngles: carriedNames });
    assert.deepEqual(fanout.pendingGroups, []);
    const contextOptions = parseWriteGateContextCliArgs([
      "--repo", REPO, "--pr", PR, "--gate", gate, "--head-sha", HEAD_SHA,
      "--angles", JSON.stringify(carriedNames), "--carried-angles", JSON.stringify(carriedNames),
    ]);
    contextOptions.config = config;
    contextOptions.fanoutDispatch = fanout;
    await writeGateContext(contextOptions, { repoRoot });
    const contextDir = path.join(repoRoot, "tmp", "gate-context", "o-r", "pr-7");
    // The plan file input; the inline form is gone (issues 3415, 3436).
    const planFile = path.join(repoRoot, "carry-plan-input.json");
    await writeFile(planFile, JSON.stringify(plan), "utf8");
    const inline = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", gate, "--head-sha", HEAD_SHA, "--pending", "--carry-forward-plan", JSON.stringify(plan)], { cwd: repoRoot });
    assert.notEqual(inline.status, 0);
    assert.match(inline.stdout + inline.stderr, /Unknown argument: --carry-forward-plan/);
    assert.match(inline.stdout + inline.stderr, /recovery/);
    // Fail-closed plan file reads: unreadable, relative, and bound to another head.
    const staleFile = path.join(repoRoot, "carry-plan-stale.json");
    await writeFile(staleFile, JSON.stringify({ ...plan, headSha: "d".repeat(40) }), "utf8");
    for (const [label, badPath, expected] of [
      ["unreadable", path.join(repoRoot, "does-not-exist.json"), /zero-unit carry proof refused/],
      ["relative", "carry-plan-input.json", /must be an absolute path/],
      ["another head", staleFile, /does not match this round/],
    ]) {
      const refused = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", gate, "--head-sha", HEAD_SHA, "--pending", "--carry-forward-plan-file", badPath], { cwd: repoRoot });
      assert.notEqual(refused.status, 0, label);
      const out = refused.stdout + refused.stderr;
      assert.match(out, /zero-unit carry proof refused/, label);
      assert.match(out, expected, label);
      assert.match(out, /recovery/, label);
      if (label !== "unreadable") assert.match(out, /for --gate review, the keyed plan file is written by write-gate-context\.mjs/, label);
    }
    // A malformed plan file names the file flag, not the inline one.
    const shapeFile = path.join(repoRoot, "carry-plan-shape.json");
    await writeFile(shapeFile, JSON.stringify({ carried: "x" }), "utf8");
    const shapeRefused = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", gate, "--head-sha", HEAD_SHA, "--pending", "--carry-forward-plan-file", shapeFile], { cwd: repoRoot });
    assert.notEqual(shapeRefused.status, 0);
    assert.match(shapeRefused.stdout + shapeRefused.stderr, /--carry-forward-plan-file must have a .{1,3}carried.{1,3} array/);
    const emitted = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", gate, "--head-sha", HEAD_SHA, "--pending", "--carry-forward-plan-file", planFile], { cwd: repoRoot });
    assert.equal(emitted.status, 0, emitted.stderr || emitted.stdout);
    const emitPlan = path.join(contextDir, `${gate}-${HEAD_SHA}.emit-plan.json`);
    const payload = JSON.parse(await readFile(emitPlan, "utf8"));
    assert.equal(payload.count, 0);
    assert.deepEqual(payload.units, []);
    const findingsDir = path.join(repoRoot, "findings");
    await mkdir(findingsDir);
    const faninOptions = { repo: REPO, pr: Number(PR), repoRoot, tmpRoot: path.join(repoRoot, "tmp"), findingsDir, gate, headSha: HEAD_SHA, emitPlan,
      resolvedAngles: carriedNames, carriedAngles: carriedNames, carryForwardPlan: plan.carried };
    const parsedRound = parseConsolidateFaninCliArgs(["--findings-dir", findingsDir, "--repo", REPO, "--pr", PR]);
    assert.equal(parsedRound.repo, REPO);
    assert.equal(parsedRound.pr, PR);
    const fanin = await consolidateGateFanin(faninOptions);
    assert.equal(fanin.overallVerdict, "clean");
    assert.deepEqual(fanin.findings, []);
    const provenance = { distinctReviewers: 1, perAngle: plan.carried.map(({ angle, reviewer, model, carriedFromHead }) =>
      ({ angle, reviewer, model, carriedFromHead, carriedVerdict: "clean" })) };
    const writeOptions = { repo: REPO, pr: Number(PR), gate, headSha: HEAD_SHA,
      verdict: fanin.overallVerdict, findings: "[]", executionMode: "fanout_fanin",
      provenance: JSON.stringify(provenance), tmpRoot: path.join(repoRoot, "tmp") };
    const written = await writeWithFaninProvenance(writeOptions, { repoRoot });
    assert.deepEqual(written.log.findings, []);
    assert.deepEqual(written.log.provenance.perAngle, provenance.perAngle);
    // An all-carried round carries clean angles only, so a finding with no fresh review is refused.
    const newFinding = { angle: "coverage", severity: "high", summary: "New High without a fresh review", disposition: "unjudged" };
    await assert.rejects(() => writeWithFaninProvenance({ ...writeOptions, findings: JSON.stringify([newFinding]) }, { repoRoot }), /unproven findings/);
    for (const identity of [{ repo: "foreign/repo" }, { pr: Number(PR) + 1 }, { repo: undefined }, { pr: undefined }]) {
      await assert.rejects(() => consolidateGateFanin({ ...faninOptions, ...identity }), /round identities/);
    }
    const invalidCarries = [
      { name: "foreign angle", rows: [{ ...provenance.perAngle[0], angle: "foreign-angle" }, provenance.perAngle[1]], expected: /must cover exactly every resolved angle/ },
      { name: "stale prior head", rows: [{ ...provenance.perAngle[0], carriedFromHead: "e".repeat(40) }, provenance.perAngle[1]], expected: /differs from provenance for coverage\.carriedFromHead/ },
      { name: "changed reviewer", rows: [{ ...provenance.perAngle[0], reviewer: "unreviewed-identity" }, provenance.perAngle[1]], expected: /differs from provenance for coverage\.reviewer/ },
      { name: "missing angle", rows: [provenance.perAngle[0]], expected: /must cover exactly every resolved angle/ },
    ];
    for (const { name, rows, expected } of invalidCarries) {
      await assert.rejects(() => verifyEmitPlanProvenance(emitPlan, { distinctReviewers: 1, perAngle: rows },
        { repo: REPO, pr: Number(PR), gate, headSha: HEAD_SHA }, { repoRoot }), expected, name);
    }
    await assert.rejects(() => consolidateGateFanin({ ...faninOptions, carryForwardPlan: [] }), /zero-unit carry proof must cover exactly every resolved angle/);
    for (const replacement of [{ carriedFromHead: "e".repeat(40) }, { reviewer: "unreviewed-identity" }]) {
      await assert.rejects(() => consolidateGateFanin({ ...faninOptions,
        carryForwardPlan: [{ ...plan.carried[0], ...replacement }, plan.carried[1]] }), /zero-unit carry proof differs from the emitted round's carry-forward plan/);
    }
    await assert.rejects(() => consolidateGateFanin({ ...faninOptions, headSha: "d".repeat(40) }), /stamped for head/);
    await assert.rejects(() => writeWithFaninProvenance({ ...writeOptions,
      provenance: JSON.stringify({ distinctReviewers: 1, perAngle: [{ angle: "coverage", reviewer: "fresh-reviewer" }] }) }, { repoRoot }), /invalid dispatch unit membership: unit "correctness-input" contains angle "correctness" that is not a member of any re-derived base unit/);
    const cleanPlan = buildCarryForwardPlan({
      log: { headSha: "b".repeat(40), verdict: "clean", findings: [],
        provenance: { perAngle: provenance.perAngle.map(({ angle, reviewer, model }) => ({ angle, reviewer, model })) } },
      changedFiles: ["docs/readme.md"],
    });
    const cleanPlanFile = path.join(repoRoot, "carry-plan-clean.json");
    await writeFile(cleanPlanFile, JSON.stringify(cleanPlan), "utf8");
    const cleanEmitted = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", gate, "--head-sha", HEAD_SHA,
      "--pending", "--carry-forward-plan-file", cleanPlanFile], { cwd: repoRoot });
    assert.equal(cleanEmitted.status, 0, cleanEmitted.stderr || cleanEmitted.stdout);
    const cleanFanin = await consolidateGateFanin({ ...faninOptions, carryForwardPlan: cleanPlan.carried });
    assert.equal(cleanFanin.overallVerdict, "clean");
    assert.deepEqual(cleanFanin.findings, []);
    const cleanWriteOptions = { ...writeOptions, verdict: "clean", findings: "[]",
      provenance: JSON.stringify({ ...provenance, perAngle: provenance.perAngle.map((entry) => ({ ...entry, carriedVerdict: "clean" })) }) };
    const cleanWritten = await writeWithFaninProvenance(cleanWriteOptions, { repoRoot });
    assert.deepEqual(cleanWritten.log.findings, []);
    await assert.rejects(() => writeWithFaninProvenance({ ...cleanWriteOptions,
      verdict: "findings_present", findings: JSON.stringify([newFinding]) }, { repoRoot }), /unproven findings/);
    assert.deepEqual(JSON.parse(await readFile(cleanWritten.path, "utf8")), cleanWritten.log,
      "rejected findings must not overwrite the proven ledger");
    await rm(emitPlan);
    await assert.rejects(() => consolidateGateFanin(faninOptions), /could not be read/);
    for (const invalidProof of [null, [], [plan.carried[0]], [plan.carried[0], plan.carried[0]],
      [{ ...plan.carried[0], carriedFromHead: "bad" }, plan.carried[1]]]) {
      const invalidPlanFile = path.join(repoRoot, "carry-plan-invalid.json");
      await writeFile(invalidPlanFile, JSON.stringify(invalidProof), "utf8");
      const refused = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", gate, "--head-sha", HEAD_SHA,
        "--pending", "--carry-forward-plan-file", invalidPlanFile], { cwd: repoRoot });
      assert.equal(refused.status, 1, refused.stderr || refused.stdout);
      await assert.rejects(() => readFile(emitPlan), { code: "ENOENT" });
    }
    for (const carriedAngles of [[], ["different-angle"], "coverage"]) {
      await seedBundle(repoRoot, { gate, fanout: { ...fanout, preflight: { carriedAngles, completedAngles: ["coverage"] } } });
      const refused = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", gate, "--head-sha", HEAD_SHA, "--pending"], { cwd: repoRoot });
      assert.equal(refused.status, 1, refused.stderr || refused.stdout);
      await assert.rejects(() => readFile(emitPlan), { code: "ENOENT" });
    }
  });
});

test("a fully carried standalone review emits a zero-unit plan for an angle with no declared surface and still refuses an always-run angle (ADR 2149)", async () => {
  await withTmpDir(async (repoRoot) => {
    const gate = "review";
    const { config, errors } = await loadDevLoopConfig({ repoRoot });
    assert.deepEqual(errors, []);
    const base = buildCarryForwardPlan({
      log: { headSha: "b".repeat(40), verdict: "clean", findings: [],
        provenance: { perAngle: ["coverage"].map((angle) => ({ angle, reviewer: "prior-reviewer", model: "review-model" })) } },
      changedFiles: ["docs/readme.md"],
    });
    for (const [angle, expectedStatus] of [["made-up-angle", 0], ["gate-evidence", 1]]) {
      const names = ["coverage", angle];
      const plan = { ...base, carried: names.map((name) => ({ ...base.carried[0], angle: name })) };
      // resolveFanoutDispatch refuses an always-run carried angle at build time, so the refusing case swaps its angle into the built plan.
      const built = resolveFanoutDispatch(config, "draft", ["coverage", "made-up-angle"], { carriedAngles: ["coverage", "made-up-angle"] });
      const fanout = { ...built, groups: built.groups.map((unit) => ({ ...unit, angles: unit.angles.map((name) => (name === "made-up-angle" ? angle : name)) })) };
      await seedBundle(repoRoot, { gate, fanout: { ...fanout, preflight: { carriedAngles: names, completedAngles: [] } } });
      const planFile = path.join(repoRoot, `carry-plan-${angle}.json`);
      await writeFile(planFile, JSON.stringify(plan), "utf8");
      const emitted = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", gate, "--head-sha", HEAD_SHA, "--pending", "--carry-forward-plan-file", planFile], { cwd: repoRoot });
      assert.equal(emitted.status, expectedStatus, `${angle}: ${emitted.stderr || emitted.stdout}`);
      if (expectedStatus === 1) assert.match(emitted.stdout, /cannot carry mandatory, always-run, or unknown angles/);
    }
  });
});

test("requires --repo/--pr/--gate/--head-sha", async () => {
  assert.equal(spawnEmitCli([]).status, 2); // the one spawned refusal
  assert.equal((await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", GATE])).status, 2);
});

// Issue 2180 (Path A) / ADR 0048 reconciliation: a configured group AND an
// auto-chunk leftover bundle both dispatch as ONE shared reviewer recording
// the resolved unit's own name as provenance `group`; only the genuine
// singleton dispatches without a shared group.
test("shares a reviewer for a configured group AND an auto-chunk bundle alike; only a genuine singleton dispatches alone", async () => {
  await withTmpDir(async (tmpDir) => {
    await seedBundle(tmpDir);
    const result = await runEmitInProcess(
      ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA],
      { cwd: tmpDir },
    );
    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.ok, true);
    // design-simplicity (shared) + the auto-chunk bundle (shared) + contradiction-lens
    // — NOT one reviewer per angle (AC9 exact-count: 3 units, not 4 angles).
    assert.equal(payload.count, 3);
    // the coordinator waves the EMITTED units by this bound, not the stale wavePlan
    assert.equal(typeof payload.maxConcurrent, "number");
    assert.ok(payload.maxConcurrent >= 1);

    const bySc = Object.fromEntries(payload.units.map((u) => [u.scope, u]));
    // configured group → shared reviewer, group = configured name
    const cfg = bySc["pre-approval-gate-group-design-simplicity"];
    assert.ok(cfg, "configured group scope present");
    assert.deepEqual(cfg.angles, ["dry", "kiss"]);
    assert.equal(cfg.group, "design-simplicity");
    // auto-chunk bundle → ONE shared reviewer, group = the bundle's own resolved
    // name; the scope drops the auto-chunk `group:` marker before sanitizing,
    // so it carries no doubled `group-group-` prefix (#2372).
    const autoChunk = bySc["pre-approval-gate-group-determinism-state-concurrency"];
    assert.ok(autoChunk, "auto-chunk bundle scope present, shared not split");
    assert.deepEqual(autoChunk.angles, ["determinism", "state-concurrency"]);
    assert.equal(autoChunk.group, "group:determinism+state-concurrency");
    assert.ok(!("pre-approval-gate-group-group-determinism-state-concurrency" in bySc), "no doubled group-group- prefix");
    // no per-angle singleton was emitted for the bundled angles
    assert.ok(!("pre-approval-gate-determinism" in bySc));
    assert.ok(!("pre-approval-gate-state-concurrency" in bySc));
    // singleton stays a singleton
    assert.equal(bySc["pre-approval-gate-contradiction-lens"].group, null);

    for (const unit of payload.units) {
      // #2372: every emitted scope is a valid reviewer scope, and its composed
      // prompt states that exact scope as the --scope value to pass.
      assert.match(unit.scope, VALID_SCOPE_RE);
      const composed = await readFile(unit.promptPath, "utf8");
      assert.ok(composed.startsWith(PREFIX_BYTES), `prefix-first for ${unit.scope}`);
      for (const angle of unit.angles) assert.match(composed, new RegExp(angle));
      const angleText = await unitAngleText(unit);
      for (const angle of unit.angles) assert.ok(angleText.includes(`### Angle: ${angle} (persona:`), `${unit.scope} template prints the ${angle} section`);
      assert.ok(composed.includes(`Dispatch scope: \`${unit.scope}\``), `composed prompt for ${unit.scope} must state its own scope value verbatim`);
    }
  });
});

// #2372 AC row 4 (fan-in join): a reviewer sentinel written under an emitted
// unit's own scope must pair cleanly with the dispatch-prompt-layout record
// the emit CLI already wrote for that same scope (compose-reviewer-prompt.mjs's
// recordDispatchPromptLayout) — a doubled `group-group-` (or any other
// hand-derived) scope would strand the sentinel from its record and fail
// closed at consolidation.
test("fan-in join: sentinels written under the emitted scopes pair with the dispatch-prompt-layout records (verify-dispatch-prompt-layout + verify-briefing-prefixes both pass)", async () => {
  await withTmpDir(async (tmpDir) => {
    await seedBundle(tmpDir);
    const result = await runEmitInProcess(
      ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA],
      { cwd: tmpDir },
    );
    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    const tmpRoot = path.join(tmpDir, "tmp");

    // The dispatch-prompt-layout records the emit CLI itself wrote already
    // bind to these emitted scopes.
    const layout = await verifyDispatchPromptLayoutForHead(tmpRoot, HEAD_SHA);
    assert.equal(layout.verified, true, JSON.stringify(layout));

    // A reviewer sentinel written under each emitted scope, recording the
    // actual on-disk briefing-prefix hash, pairs cleanly with its per-gate record.
    const prefixHash = createHash("sha256").update(PREFIX_BYTES).digest("hex");
    for (const unit of payload.units) {
      await writeFile(
        path.join(tmpRoot, `${CHECKPOINT_SENTINEL_PREFIX}${unit.scope}-${HEAD_SHA}.json`),
        JSON.stringify({ scope: unit.scope, prefixHash }),
        "utf8",
      );
    }
    const prefixVerdict = await verifyBriefingPrefixesForHead(tmpRoot, HEAD_SHA);
    assert.equal(prefixVerdict.verified, true, JSON.stringify(prefixVerdict));
    assert.equal(prefixVerdict.reviewerCount, payload.units.length);
  });
});

// #2372 fan-in join, end to end: the sentinel/layout pairing above proves the
// dispatch join; this exercises the actual CONSOLIDATION join —
// consolidateGateFanin() consuming a real per-angle findings artifact for
// every emitted angle, including the auto-chunk bundle's own angles (whose
// unit scope is the normalized "...group-<angles>" form, never a per-angle
// scope, so nothing in its scope string names "determinism" or
// "state-concurrency" directly).
test("fan-in join: consolidateGateFanin consumes per-angle findings artifacts for every emitted angle, including the auto-chunk bundle's angles under its normalized group scope", async () => {
  await withTmpDir(async (tmpDir) => {
    await seedBundle(tmpDir);
    // A .devloops pins the pull's checkout root to tmpDir, even when TMPDIR sits inside a git checkout.
    await writeFile(path.join(tmpDir, ".devloops"), "version: 1\n", "utf8");
    const result = await runEmitInProcess(
      ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA],
      { cwd: tmpDir },
    );
    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    const tmpRoot = path.join(tmpDir, "tmp");

    // Same fresh-context evidence a real reviewer round leaves — required for
    // consolidateGateFanin's own briefing-prefix guard to pass.
    const prefixHash = createHash("sha256").update(PREFIX_BYTES).digest("hex");
    for (const unit of payload.units) {
      await writeFile(
        path.join(tmpRoot, `${CHECKPOINT_SENTINEL_PREFIX}${unit.scope}-${HEAD_SHA}.json`),
        JSON.stringify({ scope: unit.scope, prefixHash }),
        "utf8",
      );
    }
    assert.equal((await verifyDispatchPromptLayoutForHead(tmpRoot, HEAD_SHA)).verified, true);
    assert.equal((await verifyBriefingPrefixesForHead(tmpRoot, HEAD_SHA)).verified, true);

    // Reviewers pull first; a result only counts when written after its pull.
    for (const unit of payload.units) {
      assert.match(unit.dispatchPrompt, new RegExp(`^Run \`dev-loops-run --repo-root /\\S+ scripts/github/pull-work-order\\.mjs ${unit.executionIdentity}\`; follow its printed work order exactly\\. Exit 1: report its JSON verbatim, stop\\.$`));
      const pulled = await runPullCli(unit, { cwd: tmpDir });
      assert.equal(pulled.status, 0, pulled.stdout + pulled.stderr);
    }
    // One per-angle findings artifact per emitted angle at the canonical
    // per-angle path (packages/core/src/loop/gate-fanin.mts header docs) —
    // including determinism/state-concurrency, the auto-chunk bundle's own
    // angles, even though that unit's emitted scope is the group form
    // "pre-approval-gate-group-determinism-state-concurrency".
    const findingsDir = buildGateReviewsDir({ repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, tmpRoot });
    await mkdir(findingsDir, { recursive: true });
    const emittedAngles = payload.units.flatMap((u) => u.angles);
    for (const angle of emittedAngles) {
      await writeFile(
        path.join(findingsDir, `${angle}.json`),
        await reviewArtifact(buildGateEmitPlanPath({ repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, tmpRoot }), angle),
        "utf8",
      );
    }
    const emitPlan = buildGateEmitPlanPath({ repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, tmpRoot });
    const fanin = await consolidateGateFanin({
      findingsDir, repoRoot: tmpDir, tmpRoot, gate: GATE, headSha: HEAD_SHA,
      emitPlan, expectedDispatchUnits: payload.units.length, resolvedAngles: emittedAngles,
    });
    assert.equal(fanin.overallVerdict, "clean", JSON.stringify(fanin));
    assert.deepEqual([...fanin.findingsJson.map((a) => a.angle)].sort(), [...emittedAngles].sort());
    // The auto-chunk bundle's angles specifically consolidated, despite its
    // own unit scope carrying no per-angle name.
    for (const angle of ["determinism", "state-concurrency"]) {
      assert.ok(emittedAngles.includes(angle), `fixture must still emit the auto-chunk angle "${angle}"`);
      const section = fanin.findingsJson.find((a) => a.angle === angle);
      assert.ok(section, `consolidation must cover auto-chunk angle "${angle}"`);
      assert.equal(section.verdict, "clean");
    }
  });
});

// Invariant: every resolved gate angle carries a persona + prompt, and the
// emitter carries that resolved prompt inside the unit's work order, so a
// dispatched reviewer receives a defined task without loading config itself.
test("contradiction-lens's emitted unit leads with the invariant prefix and carries the resolved default prompt", async () => {
  await withTmpDir(async (tmpDir) => {
    await seedBundle(tmpDir);
    const result = await runEmitInProcess(
      ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA],
      { cwd: tmpDir },
    );
    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    const unit = payload.units.find((u) => u.scope === "pre-approval-gate-contradiction-lens");
    assert.ok(unit, "contradiction-lens singleton unit must be emitted");
    const composed = await readFile(unit.promptPath, "utf8");
    assert.ok(composed.startsWith(PREFIX_BYTES), "composed prompt must lead with the invariant prefix");
    assert.doesNotMatch(composed, /resolveReviewerRole/);

    // tmpDir has no .devloops of its own, so this resolves the shipped
    // extension-defaults — the same layer a real reviewer resolves from.
    const { config, errors } = await loadDevLoopConfig({ repoRoot: tmpDir });
    assert.deepEqual(errors, []);
    const role = resolveReviewerRole(config, "contradiction-lens");
    assert.equal(role.persona, "review");
    assert.ok(role.prompt && role.prompt.length > 0, "contradiction-lens must resolve a non-empty prompt");
    assert.match(role.prompt, /contradict/i);
    assert.ok((await unitAngleText(unit)).includes(`### Angle: contradiction-lens (persona: ${role.persona})\n${role.prompt}`), "the pinned template prints the resolved angle prompt");
  });
});

// A seam-added threat-model angle is resolved past `enabled: false`; the
// emitter must still find its prompt instead of refusing the round.
test("emits a unit for a resolved angle the config disables (SECURITY_SENSITIVE_SEAM override)", async () => {
  await withTmpDir(async (tmpDir) => {
    await writeFile(
      path.join(tmpDir, ".devloops"),
      "version: 1\ngates:\n  draft:\n    angles:\n      - name: threat-model\n        enabled: false\n",
      "utf8",
    );
    const fanout = { groups: [{ name: "threat-model", angles: ["threat-model"] }], pendingGroups: [{ name: "threat-model", angles: ["threat-model"] }] };
    await seedBundle(tmpDir, { fanout });
    const result = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA], { cwd: tmpDir });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const unit = JSON.parse(result.stdout).units.find((u) => u.scope === "pre-approval-gate-threat-model");
    assert.ok(unit, "threat-model unit must be emitted");
    assert.match(await unitAngleText(unit), /### Angle: threat-model \(persona: [^)]+\)\n[\s\S]*trust-boundary CHECKLIST/);
  });
});

// End-to-end split-path regression (#2155 wiring slice a, Copilot follow-up):
// a CONFIGURED group of 6 angles (over REVIEWER_UNIT_MAX_ANGLES) must come out
// of the REAL emitter (main(), not just expandDispatchUnits in isolation) as
// ceil(6/5)=2 split sub-units, alongside the other configured/singleton units
// unaffected by the cap.
//
// Round-2 Copilot follow-up: the earlier fixture hand-authored a "group" of 5
// angles (dry/kiss/srp/ocp/lsp) under the name "design-simplicity" directly
// in the gate-context artifact's fanout.groups — but the SHIPPED
// extension-defaults.yaml's real "design-simplicity" group is dry/kiss/yagni/
// deep (srp/ocp/lsp live in "design-solid"), and seedBundle writes fanout
// straight onto the artifact, bypassing resolveFanoutGroups entirely. That
// fixture only proved main() can split an already-resolved, hand-rolled plan
// — never that a genuinely CONFIGURED over-cap group survives resolveFanoutGroups
// (the config->groups resolution step) before the split. This test instead
// writes a REAL .devloops declaring a fanout group of 6 real angle names,
// loads it with loadDevLoopConfig, and produces the gate-context bundle via
// writeGateContext + resolveFanoutDispatch (which calls resolveFanoutGroups)
// — the SAME production seam write-gate-context.mjs's CLI drives — before
// running the emitter against that genuinely-resolved bundle.
async function seedRealConfiguredGroupBundle(tmpDir) {
  await writeFile(
    path.join(tmpDir, ".devloops"),
    [
      "version: 1",
      "gates:",
      "  fanout:",
      "    groups:",
      "      - name: design-solid",
      "        angles: [srp, soc, ocp, lsp, isp, dip]",
      "",
    ].join("\n"),
    "utf8",
  );
  const { config } = await loadDevLoopConfig({ repoRoot: tmpDir });
  const angles = ["srp", "soc", "ocp", "lsp", "isp", "dip", "contradiction-lens"];
  const options = parseWriteGateContextCliArgs([
    "--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA,
    "--angles", JSON.stringify(angles),
  ]);
  options.config = config;
  // The exact seam write-gate-context.mjs's main() calls: resolveFanoutDispatch
  // wraps resolveFanoutGroups(config, configGate, resolvedAngles), so the
  // group/leftover split below is the REAL config resolution, not a fixture.
  options.fanoutDispatch = resolveFanoutDispatch(config, mapGateToConfigKey(GATE), angles, {});
  await writeGateContext(options, { repoRoot: tmpDir });
}

test("main(): a configured group of 6 angles splits into -part1 (5) and -part2 (1) end-to-end, from a REAL resolveFanoutGroups-routed config", async () => {
  await withTmpDir(async (tmpDir) => {
    await seedRealConfiguredGroupBundle(tmpDir);
    const result = await runEmitInProcess(
      ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA],
      { cwd: tmpDir },
    );
    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.ok, true);
    // ceil(6/5)=2 split sub-units + 1 singleton (contradiction-lens)
    assert.equal(payload.count, 3);
    for (const unit of payload.units) {
      assert.ok(unit.angles.length <= REVIEWER_UNIT_MAX_ANGLES, `unit ${unit.scope} exceeds the cap`);
    }
    // No angle dropped, duplicated, reordered, or merged across the emitted units.
    const orderedAngles = payload.units.flatMap((u) => u.angles).filter((a) => a !== "contradiction-lens");
    assert.deepEqual(orderedAngles, ["srp", "soc", "ocp", "lsp", "isp", "dip"]);
    // 6 angles / cap 5 → part1 (5 angles) + part2 (1 angle). Both split
    // sub-units record the CONFIGURED group name as provenance, including the
    // one-angle tail — not their own synthetic `-partN` names.
    const splitUnits = payload.units.filter((u) => u.group === "design-solid");
    assert.deepEqual(splitUnits.map((u) => u.angles), [["srp", "soc", "ocp", "lsp", "isp"], ["dip"]]);
    assert.deepEqual(splitUnits.map((u) => u.scope), ["pre-approval-gate-group-design-solid-part1", "pre-approval-gate-dip"]);
  });
});

for (const configured of [true, false]) {
  test(`C17: ${configured ? "configured" : "auto-chunk"} singleton split tail retains its original group through emission and ledger writing`, async () => {
    await withTmpDir(async (repoRoot) => {
      const angles = ["srp", "soc", "ocp", "lsp", "isp", "dip", "pr-checklist"];
      await writeFile(path.join(repoRoot, ".devloops"), JSON.stringify({ version: 1, gates: {
        // Disable the shipped mandatory "holistic" angle so this fixture's
        // minimal seven-angle contract stays exact (same pattern used elsewhere
        // to isolate a test's angle set from the shipped defaults).
        preApproval: { angles: [{ name: "holistic", enabled: false }] },
        fanout: {
          groups: configured ? [{ name: "design-solid", angles: angles.slice(0, 6) }] : [],
          maxAnglesPerGroup: 6,
        },
      } }));
      const { config, errors } = await loadDevLoopConfig({ repoRoot });
      assert.deepEqual(errors, []);
      const fanout = resolveFanoutDispatch(config, mapGateToConfigKey(GATE), angles, {});
      // Dispatch orders angles by the gate pool: the mandatory pr-checklist leads
      // the leftover auto-chunk, and a configured group resolves first.
      const order = configured ? angles : ["pr-checklist", ...angles.slice(0, 6)];
      assert.deepEqual(fanout.groups.map((unit) => unit.angles), [order.slice(0, 6), order.slice(6)]);
      const options = parseWriteGateContextCliArgs([
        "--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA,
        "--angles", JSON.stringify(angles),
      ]);
      await writeGateContext({ ...options, config, fanoutDispatch: fanout }, { repoRoot });
      const emitted = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA], { cwd: repoRoot });
      assert.equal(emitted.status, 0, emitted.stderr || emitted.stdout);
      const payload = JSON.parse(emitted.stdout);
      const tmpRoot = path.join(repoRoot, "tmp");
      const emitPlan = buildGateEmitPlanPath({ repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, tmpRoot });
      assert.deepEqual(JSON.parse(await readFile(emitPlan, "utf8")), payload);
      assert.equal(payload.count, 3);
      assert.deepEqual(payload.units.map((unit) => unit.angles), [order.slice(0, 5), [order[5]], [order[6]]]);
      const group = fanout.groups[0].name;
      assert.deepEqual(payload.units.map((unit) => unit.group), [group, group, null]);
      assert.equal(payload.units[1].scope, `pre-approval-gate-${order[5]}`);
      const provenance = { distinctReviewers: 3, perAngle: payload.units.flatMap((unit, index) =>
        unit.angles.map((angle) => ({ angle, reviewer: `review-${index}`, ...(unit.group === null ? {} : { group: unit.group }) }))) };
      const writeOptions = { repo: REPO, pr: Number(PR), gate: GATE, headSha: HEAD_SHA, verdict: "clean",
        findings: "[]", provenance: JSON.stringify(provenance), tmpRoot };
      const written = await writeWithFaninProvenance(writeOptions, { repoRoot });
      // The ledger records the context's dispatch membership next to the
      // caller-supplied provenance.
      const { dispatchUnits, ...recorded } = written.log.provenance;
      assert.deepEqual(recorded, provenance);
      assert.deepEqual(dispatchUnits.map((unit) => unit.angles), payload.units.map((unit) => unit.angles));
      for (const replacement of [undefined, "wrong-group"]) {
        const changed = structuredClone(provenance);
        changed.perAngle[5].group = replacement;
        await assert.rejects(() => writeWithFaninProvenance({ ...writeOptions, provenance: JSON.stringify(changed) }, { repoRoot }), /records group/);
      }
      const mixedIdentity = structuredClone(provenance);
      mixedIdentity.perAngle[0].reviewer = "different-reviewer";
      mixedIdentity.distinctReviewers = 4;
      await assert.rejects(() => writeWithFaninProvenance({ ...writeOptions, provenance: JSON.stringify(mixedIdentity) }, { repoRoot }), /multiple reviewer identities/);
      const reusedIdentity = structuredClone(provenance);
      reusedIdentity.perAngle[5].reviewer = "review-0";
      reusedIdentity.distinctReviewers = 2;
      // One reviewer across the full-cap split sibling and its tail spans two
      // recorded dispatch units, so the pairing guard refuses before the
      // emit-plan reviewer-count check.
      await assert.rejects(() => writeWithFaninProvenance({ ...writeOptions, provenance: JSON.stringify(reusedIdentity) }, { repoRoot }), /recorded dispatch units does not place all of them in one group/);
      const nullTail = structuredClone(payload);
      nullTail.units[1].group = null;
      await writeFile(emitPlan, JSON.stringify(nullTail));
      await assert.rejects(() => writeWithFaninProvenance(writeOptions, { repoRoot }), /records group/);
      for (const invalidUnits of [
        // A matching plan/provenance claim cannot manufacture a split tail.
        [{ ...payload.units[1], group: "arbitrary-group" }],
        [payload.units[0], { ...payload.units[1], group: "wrong-group" }],
        [payload.units[1], payload.units[0]],
        [{ ...payload.units[0], angles: angles.slice(0, 2) }, payload.units[1]],
      ]) {
        await writeFile(emitPlan, JSON.stringify({ ...payload, count: invalidUnits.length, units: invalidUnits }));
        const invalidProvenance = { distinctReviewers: invalidUnits.length, perAngle: invalidUnits.flatMap((unit, index) =>
          unit.angles.map((angle) => ({ angle, reviewer: `review-${index}`, group: unit.group }))) };
        await assert.rejects(() => verifyEmitPlanProvenance(emitPlan, invalidProvenance,
          { repo: REPO, pr: Number(PR), gate: GATE, headSha: HEAD_SHA }, { repoRoot }), /preceding same-group full-cap split sibling/);
      }
      const malformed = structuredClone(payload);
      malformed.units[0].group = null;
      await writeFile(emitPlan, JSON.stringify(malformed));
      await assert.rejects(() => writeWithFaninProvenance(writeOptions, { repoRoot }), /non-empty for a multi-angle unit/);
    });
  });
}

// Issue 2511: carried angles strip from the CAP-SPLIT dispatch units, so a
// configured group above the cap with a carried angle still emits units that
// are subsets of the recorded `-partN` units and the ledger writer accepts them.
test("issue 2511: a carried angle in an over-cap configured group strips per cap-split unit through emitter and ledger writer", async () => {
  await withTmpDir(async (repoRoot) => {
    // pr-checklist is the gate's mandatory angle; it leads the leftover unit.
    const angles = ["srp", "soc", "ocp", "lsp", "isp", "dip", "pr-checklist"];
    await writeFile(path.join(repoRoot, ".devloops"), JSON.stringify({ version: 1, gates: {
      preApproval: { angles: [{ name: "holistic", enabled: false }] },
      fanout: { groups: [{ name: "design-solid", angles: angles.slice(0, 6) }], maxAnglesPerGroup: 6 },
    } }));
    const { config, errors } = await loadDevLoopConfig({ repoRoot });
    assert.deepEqual(errors, []);
    const fanout = resolveFanoutDispatch(config, mapGateToConfigKey(GATE), angles, { carriedAngles: ["srp"] });
    const options = parseWriteGateContextCliArgs(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA, "--angles", JSON.stringify(angles)]);
    await writeGateContext({ ...options, config, fanoutDispatch: fanout }, { repoRoot });
    const emitted = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA, "--pending"], { cwd: repoRoot });
    assert.equal(emitted.status, 0, emitted.stderr || emitted.stdout);
    const payload = JSON.parse(emitted.stdout);
    // Recorded membership is design-solid-part1 [srp..isp] + part2 [dip]; each
    // emitted unit is a subset of one of them.
    assert.deepEqual(payload.units.map((unit) => unit.angles), [["soc", "ocp", "lsp", "isp"], ["dip"], ["pr-checklist"]]);
    assert.deepEqual(payload.units.map((unit) => unit.group), ["design-solid", null, null]);
    const tmpRoot = path.join(repoRoot, "tmp");
    const provenance = { distinctReviewers: 3, perAngle: [
      ...payload.units.flatMap((unit, index) => unit.angles.map((angle) => ({ angle, reviewer: `review-${index}`, ...(unit.group === null ? {} : { group: unit.group }) }))),
      { angle: "srp", reviewer: "prior-reviewer", carriedFromHead: "b".repeat(40), carriedVerdict: "clean" },
    ] };
    const written = await writeWithFaninProvenance({ repo: REPO, pr: Number(PR), gate: GATE, headSha: HEAD_SHA, verdict: "clean",
      findings: "[]", executionMode: "fanout_fanin", provenance: JSON.stringify(provenance), tmpRoot }, { repoRoot });
    assert.deepEqual(written.log.provenance.dispatchUnits.map((unit) => unit.angles), [["srp", "soc", "ocp", "lsp", "isp"], ["dip"], ["pr-checklist"]]);
  });
});

// Issue 2511: --pending with an over-cap configured group and NO carry keeps the
// tail unit's `group` (expandDispatchUnits re-expands the already-split one-angle unit).
test("issue 2511: --pending without carry keeps group on the over-cap tail unit and the ledger writer accepts it", async () => {
  await withTmpDir(async (repoRoot) => {
    const angles = ["srp", "soc", "ocp", "lsp", "isp", "dip", "pr-checklist"];
    await writeFile(path.join(repoRoot, ".devloops"), JSON.stringify({ version: 1, gates: {
      preApproval: { angles: [{ name: "holistic", enabled: false }] },
      fanout: { groups: [{ name: "design-solid", angles: angles.slice(0, 6) }], maxAnglesPerGroup: 6 },
    } }));
    const { config, errors } = await loadDevLoopConfig({ repoRoot });
    assert.deepEqual(errors, []);
    const fanout = resolveFanoutDispatch(config, mapGateToConfigKey(GATE), angles, {});
    const options = parseWriteGateContextCliArgs(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA, "--angles", JSON.stringify(angles)]);
    await writeGateContext({ ...options, config, fanoutDispatch: fanout }, { repoRoot });
    const emitted = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA, "--pending"], { cwd: repoRoot });
    assert.equal(emitted.status, 0, emitted.stderr || emitted.stdout);
    const payload = JSON.parse(emitted.stdout);
    const tail = payload.units.find((unit) => unit.angles.length === 1 && unit.angles[0] === "dip");
    assert.equal(tail?.group, "design-solid");
    const tmpRoot = path.join(repoRoot, "tmp");
    const provenance = { distinctReviewers: payload.units.length, perAngle: payload.units.flatMap((unit, index) => unit.angles.map((angle) => ({ angle, reviewer: `review-${index}`, ...(unit.group === null ? {} : { group: unit.group }) }))) };
    await writeWithFaninProvenance({ repo: REPO, pr: Number(PR), gate: GATE, headSha: HEAD_SHA, verdict: "clean",
      findings: "[]", executionMode: "fanout_fanin", provenance: JSON.stringify(provenance), tmpRoot }, { repoRoot });
  });
});

// Issue 2511: a fully carried group is dropped from --pending: it is absent from
// the dispatched units (so no reviewer can create a sentinel for its scope), no
// angle-suffix artifact is written, and the surviving unit is unaffected.
test("--pending drops a fully carried group from units and writes no suffix artifact for it (issue 2511)", async () => {
  await withTmpDir(async (tmpDir) => {
    const config = { version: 1, gates: { fanout: { groups: [{ name: "design-simplicity", angles: ["dry", "kiss"] }, { name: "perf-pair", angles: ["perf", "memory"] }] } } };
    const fanout = resolveFanoutDispatch(config, mapGateToConfigKey(GATE), ["dry", "kiss", "perf", "memory"], { carriedAngles: ["dry", "kiss"] });
    await writeAnglePrompts(tmpDir, ["perf", "memory"]);
    const dir = await seedBundle(tmpDir, { fanout });
    const result = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA, "--pending"], { cwd: tmpDir });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const { units } = JSON.parse(result.stdout);
    assert.deepEqual(units.map((u) => u.angles), [["perf", "memory"]]);
    assert.equal(units[0].group, "perf-pair");
    assert.ok(!units.some((u) => u.angles.includes("dry") || u.angles.includes("kiss") || u.group === "design-simplicity"), "dropped unit is not dispatched");
    const names = await readdir(dir);
    assert.deepEqual(names.filter((n) => /(^|[-.])(dry|kiss|design-simplicity)([-.]|$)/.test(n)), [], `no suffix/sentinel artifacts for the dropped unit: ${names.join(", ")}`);
  });
});

// AC9 (issue 2180, Path A) end-to-end exact-count fixture: a NO-config-table
// angle set (no gates.fanout.groups match at all) routed through the REAL
// resolveFanoutGroups auto-chunk path (via resolveFanoutDispatch, the same
// seam write-gate-context.mjs's CLI drives) must dispatch ONE shared reviewer
// PER AUTO-CHUNK BUNDLE — never one reviewer per angle. 11 ungrouped angles at
// the default maxAnglesPerGroup=5 auto-chunk into exactly 3 bundles
// ([a..e], [f..j], [k]); the emitted count must be 3, not 11.
async function seedRealAutoChunkOnlyBundle(tmpDir, angles) {
  const { config } = await loadDevLoopConfig({ repoRoot: tmpDir }); // no .devloops
  // loadDevLoopConfig still layers in the shipped extension-defaults.yaml,
  // whose gates.fanout.groups table is NON-EMPTY (design-simplicity,
  // design-solid, etc.) — those just don't match angles a..g. Clear the
  // resolved table so this fixture literally models AC1/AC9's claimed
  // "repository with NO configured gates.fanout.groups table", not merely a
  // table that fails to match (Copilot review, PR 2233).
  if (config?.gates?.fanout) config.gates.fanout.groups = [];
  const options = parseWriteGateContextCliArgs([
    "--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA,
    "--angles", JSON.stringify(angles),
  ]);
  options.config = config;
  options.fanoutDispatch = resolveFanoutDispatch(config, mapGateToConfigKey(GATE), angles, {});
  await writeGateContext(options, { repoRoot: tmpDir });
}

test("main(): a no-config-table angle set dispatches ONE shared reviewer per auto-chunk bundle, not one per angle (AC9, issue 2180)", async () => {
  await withTmpDir(async (tmpDir) => {
    const angles = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k"];
    await writeAnglePrompts(tmpDir, angles);
    await seedRealAutoChunkOnlyBundle(tmpDir, angles);
    const result = await runEmitInProcess(
      ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA],
      { cwd: tmpDir },
    );
    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.ok, true);
    // 11 angles / cap 5 → 3 auto-chunk bundles ([a..e],[f..j],[k]), NOT 11
    // per-angle singletons.
    assert.equal(payload.count, 3);
    // Coverage (AC7): every input angle is dispatched exactly once.
    assert.deepEqual(payload.units.flatMap((u) => u.angles).sort(), [...angles].sort());
    // The two 5-angle bundles are shared reviewers recording their own
    // auto-chunk bundle name as provenance `group`; the trailing 1-angle
    // bundle is a genuine singleton with no shared group.
    const sharedUnits = payload.units.filter((u) => u.angles.length > 1);
    assert.equal(sharedUnits.length, 2);
    for (const u of sharedUnits) assert.match(u.group, /^group:/);
    const singleton = payload.units.find((u) => u.angles.length === 1);
    assert.equal(singleton.group, null);
  });
});

// #1971 (cap raised 2 -> 4 by #2366, 4 -> 5 by #2414) — caller-boundary coverage for the
// Claude-harness concurrency clamp: this CLI is the second (of two)
// resolveFanoutEffectiveConcurrency call sites, and reads process.env
// directly, so a caller-level test sets process.env for the call.
test("emits maxConcurrent 5 (configured default, unchanged by the cap) under a Claude-harness env (#2366)", async () => {
  await withTmpDir(async (tmpDir) => {
    await seedBundle(tmpDir);
    const result = await runEmitInProcess(
      ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA],
      { cwd: tmpDir, env: { ...process.env, CLAUDECODE: "1" } },
    );
    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    // no .devloops in tmpDir → default gates.fanout.maxConcurrent (5); min(5, 5) = 5.
    assert.equal(payload.maxConcurrent, 5);
  });
});

test("emits maxConcurrent clamped to 5 from a higher configured value under a Claude-harness env (#2366)", async () => {
  await withTmpDir(async (tmpDir) => {
    await writeFile(
      path.join(tmpDir, ".devloops"),
      JSON.stringify({ version: 1, gates: { fanout: { maxConcurrent: 8 } } }),
      "utf8",
    );
    await seedBundle(tmpDir);
    const result = await runEmitInProcess(
      ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA],
      { cwd: tmpDir, env: { ...process.env, CLAUDECODE: "1" } },
    );
    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.maxConcurrent, 5);
  });
});

test("emits the configured (unclamped) higher maxConcurrent under a non-Claude env (#2366)", async () => {
  await withTmpDir(async (tmpDir) => {
    await writeFile(
      path.join(tmpDir, ".devloops"),
      JSON.stringify({ version: 1, gates: { fanout: { maxConcurrent: 8 } } }),
      "utf8",
    );
    await seedBundle(tmpDir);
    const nonClaudeEnv = { ...process.env };
    delete nonClaudeEnv.CLAUDECODE;
    const result = await runEmitInProcess(
      ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA],
      { cwd: tmpDir, env: nonClaudeEnv },
    );
    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.maxConcurrent, 8);
  });
});

test("emits the configured (unclamped) maxConcurrent under a non-Claude env (#1971)", async () => {
  await withTmpDir(async (tmpDir) => {
    await seedBundle(tmpDir);
    const nonClaudeEnv = { ...process.env };
    delete nonClaudeEnv.CLAUDECODE;
    const result = await runEmitInProcess(
      ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA],
      { cwd: tmpDir, env: nonClaudeEnv },
    );
    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    // no config file in tmpDir → default gates.fanout.maxConcurrent (5), unclamped.
    assert.equal(payload.maxConcurrent, 5);
  });
});

const RETRY_ARGS = ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA];
const TWO_PENDING = {
  groups: FANOUT.groups,
  pendingGroups: [{ name: "contradiction-lens", angles: ["contradiction-lens"] }, { name: "design-simplicity", angles: ["dry", "kiss"] }],
};

async function composedPrompts(result) {
  const out = {};
  for (const unit of JSON.parse(result.stdout).units) out[unit.group ?? unit.angles[0]] = await readFile(unit.promptPath, "utf8");
  return out;
}

test("--pending --retry-crashed <unit> tells only the named unit to pass --same-head-retry with its --scope (#3642)", async () => {
  await withTmpDir(async (tmpDir) => {
    await seedBundle(tmpDir, { fanout: TWO_PENDING });
    const result = await runEmitInProcess([...RETRY_ARGS, "--pending", "--retry-crashed", "contradiction-lens"], { cwd: tmpDir });
    assert.equal(result.status, 0, result.stderr);
    const prompts = await composedPrompts(result);
    assert.match(prompts["contradiction-lens"], /Dispatch scope: `\S+`[\s\S]*Same-head retry: yes/);
    assert.equal(prompts["design-simplicity"].includes("Same-head retry"), false);
  });
});

test("a plain --pending and a first emission tell no unit to pass --same-head-retry (#3642)", async () => {
  for (const extra of [["--pending"], []]) {
    await withTmpDir(async (tmpDir) => {
      await seedBundle(tmpDir, { fanout: TWO_PENDING });
      const result = await runEmitInProcess([...RETRY_ARGS, ...extra], { cwd: tmpDir });
      assert.equal(result.status, 0, result.stderr);
      for (const text of Object.values(await composedPrompts(result))) assert.equal(text.includes("Same-head retry"), false);
    });
  }
});

test("--retry-crashed without --pending refuses with a recovery (#3642)", async () => {
  await withTmpDir(async (tmpDir) => {
    await seedBundle(tmpDir);
    const result = await runEmitInProcess([...RETRY_ARGS, "--retry-crashed", "contradiction-lens"], { cwd: tmpDir });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /--retry-crashed applies only to a --pending emission/);
    assert.match(JSON.parse(result.stderr).recovery, /--pending --retry-crashed/);
  });
});

test("--retry-crashed without --pending leaves a pre-existing keyed emit-plan file in place (#3642)", async () => {
  await withTmpDir(async (tmpDir) => {
    await seedBundle(tmpDir);
    const planPath = buildGateEmitPlanPath({ repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, tmpRoot: path.join(tmpDir, "tmp") });
    await mkdir(path.dirname(planPath), { recursive: true });
    await writeFile(planPath, '{"keep":true}', "utf8");
    const result = await runEmitInProcess([...RETRY_ARGS, "--retry-crashed", "contradiction-lens"], { cwd: tmpDir });
    assert.equal(result.status, 2);
    assert.equal(await readFile(planPath, "utf8"), '{"keep":true}');
  });
});

test("the --flag=value form of --retry-crashed keeps its refusal and the inline --carry-forward-plan is unknown (AC5)", async () => {
  await withTmpDir(async (tmpDir) => {
    await seedBundle(tmpDir, { fanout: TWO_PENDING });
    const ok = await runEmitInProcess([...RETRY_ARGS, "--pending", "--retry-crashed=contradiction-lens"], { cwd: tmpDir });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal((await composedPrompts(ok))["contradiction-lens"].includes("Same-head retry: yes"), true);
    const withoutPending = await runEmitInProcess([...RETRY_ARGS, "--retry-crashed=contradiction-lens"], { cwd: tmpDir });
    assert.equal(withoutPending.status, 2);
    assert.match(withoutPending.stderr, /--retry-crashed applies only to a --pending emission/);
    const inline = await runEmitInProcess([...RETRY_ARGS, "--carry-forward-plan=x"], { cwd: tmpDir });
    assert.notEqual(inline.status, 0);
    assert.match(inline.stdout + inline.stderr, /Unknown argument: --carry-forward-plan/);
  });
});

test("a flag-like value for --tmp-root exits 2 before any filesystem step (AC5)", async () => {
  await withTmpDir(async (tmpDir) => {
    for (const value of ["--pending", "-s"]) {
      // Seed a plan under the relative root the value names: a filesystem step before the refusal would delete it.
      const planPath = buildGateEmitPlanPath({ repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, tmpRoot: path.join(tmpDir, value) });
      await mkdir(path.dirname(planPath), { recursive: true });
      await writeFile(planPath, '{"keep":true}', "utf8");
      const result = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA, "--tmp-root", value], { cwd: tmpDir });
      assert.equal(result.status, 2);
      assert.match(result.stderr, /--tmp-root/);
      assert.equal(await readFile(planPath, "utf8"), '{"keep":true}');
    }
  });
});

async function retryFlags(result) {
  const out = {};
  for (const unit of JSON.parse(result.stdout).units) out[unit.scope] = (await readFile(unit.promptPath, "utf8")).includes("Same-head retry: yes");
  return out;
}

test("--retry-crashed accepts an emitted sub-unit name and refuses its raw parent name (#3642)", async () => {
  const angles = ["srp", "soc", "ocp", "lsp", "isp", "dip"];
  const fanout = { groups: [{ name: "big", angles }], pendingGroups: [{ name: "big", angles }] };
  await withTmpDir(async (tmpDir) => {
    await seedBundle(tmpDir, { fanout });
    const emitted = ["big-part1", "big-part2"];
    const ok = await runEmitInProcess([...RETRY_ARGS, "--pending", "--retry-crashed", emitted[0]], { cwd: tmpDir });
    assert.equal(ok.status, 0, ok.stderr);
    assert.deepEqual(JSON.parse(ok.stdout).units.map((unit) => unit.name), emitted);
    const flags = await retryFlags(ok);
    assert.deepEqual(Object.values(flags), [true, false]);
    const refused = await runEmitInProcess([...RETRY_ARGS, "--pending", "--retry-crashed", "big"], { cwd: tmpDir });
    assert.equal(refused.status, 1);
    assert.match(JSON.parse(refused.stdout).recovery, new RegExp(emitted[0]));
  });
});

test("--retry-crashed refuses a name that matches two emitted units and names them (#3642)", async () => {
  await withTmpDir(async (tmpDir) => {
    const pending = [{ name: "dry", angles: ["kiss", "yagni"] }, { name: "dry", angles: ["dry"] }];
    await seedBundle(tmpDir, { fanout: { groups: pending, pendingGroups: pending } });
    const result = await runEmitInProcess([...RETRY_ARGS, "--pending", "--retry-crashed", "dry"], { cwd: tmpDir });
    assert.equal(result.status, 1);
    const payload = JSON.parse(result.stdout);
    assert.match(payload.error, /more than one emitted unit/);
    assert.match(payload.recovery, /kiss,yagni/);
  });
});

test("--retry-crashed naming a unit that is not pending refuses and names the pending units (#3642)", async () => {
  await withTmpDir(async (tmpDir) => {
    await seedBundle(tmpDir);
    const result = await runEmitInProcess([...RETRY_ARGS, "--pending", "--retry-crashed", "design-simplicity"], { cwd: tmpDir });
    assert.equal(result.status, 1);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.ok, false);
    assert.match(payload.error, /GATE-EXEC-FANOUT-DISPATCH-EMIT.*design-simplicity/);
    assert.match(payload.recovery, /contradiction-lens/);
    assert.match(payload.recovery, /without result artifacts/);
  });
});

test("buildAngleNamingSuffix adds the same-head-retry instruction only when asked (#3642)", () => {
  const unit = { name: "coverage", angles: ["coverage"] };
  assert.doesNotMatch(buildAngleNamingSuffix(unit, "draft-gate-coverage"), /Same-head retry/);
  assert.match(buildAngleNamingSuffix(unit, "draft-gate-coverage", [], undefined, null, undefined, [], [], [], true), /Dispatch scope: `draft-gate-coverage`[\s\S]*Same-head retry: yes/);
});

test("--pending emits only the pendingGroups subset", async () => {
  await withTmpDir(async (tmpDir) => {
    await seedBundle(tmpDir);
    const result = await runEmitInProcess(
      ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA, "--pending"],
      { cwd: tmpDir },
    );
    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.count, 1);
    assert.equal(payload.units[0].angles[0], "contradiction-lens");
    assert.equal(payload.pending, true);
    // the persisted keyed plan body carries the same pending: true round marker
    const tmpRoot = path.join(tmpDir, "tmp");
    const planPath = buildGateEmitPlanPath({ repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, tmpRoot });
    const persisted = JSON.parse(await readFile(planPath, "utf8"));
    assert.equal(persisted.pending, true);
  });
});

test("--pending with pending units refuses a missing --carry-forward-plan-file before any unit is emitted (issue 3415)", async () => {
  await withTmpDir(async (tmpDir) => {
    await seedBundle(tmpDir);
    const result = await runEmitInProcess(
      ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA, "--pending", "--carry-forward-plan-file", path.join(tmpDir, "does-not-exist.json")],
      { cwd: tmpDir },
    );
    assert.notEqual(result.status, 0);
    const out = result.stdout + result.stderr;
    assert.match(out, /carry-forward plan file refused/);
    assert.match(out, /recovery/);
    assert.doesNotMatch(out, /"units"/);
  });
});

test("--pending with pending units refuses a malformed --carry-forward-plan-file shape before any unit is emitted (issue 3415)", async () => {
  await withTmpDir(async (tmpDir) => {
    await seedBundle(tmpDir);
    const shapeFile = path.join(tmpDir, "carry-plan-shape.json");
    await writeFile(shapeFile, JSON.stringify({ carried: "x" }), "utf8");
    const result = await runEmitInProcess(
      ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA, "--pending", "--carry-forward-plan-file", shapeFile],
      { cwd: tmpDir },
    );
    assert.notEqual(result.status, 0);
    const out = result.stdout + result.stderr;
    assert.match(out, /--carry-forward-plan-file must have a .{1,3}carried.{1,3} array/);
    assert.doesNotMatch(out, /"units"/);
  });
});

test("--pending refuses a pre-upgrade --carry-forward-plan-file whose carried entry holds prevVerdict findings_present, with a recovery", async () => {
  await withTmpDir(async (tmpDir) => {
    await seedBundle(tmpDir);
    const staleFile = path.join(tmpDir, "carry-plan-stale.json");
    await writeFile(staleFile, JSON.stringify({ carried: [{ angle: "correctness", carriedFromHead: "a".repeat(40), prevVerdict: "findings_present" }] }), "utf8");
    const result = await runEmitInProcess(
      ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA, "--pending", "--carry-forward-plan-file", staleFile],
      { cwd: tmpDir },
    );
    assert.notEqual(result.status, 0);
    const payload = JSON.parse(result.stdout);
    assert.match(payload.error, /prevVerdict must be "clean"/);
    assert.match(payload.recovery, /--carry-forward-plan-file/);
  });
});

// AC1 (issue 2175): end-to-end pipeline pin — write-gate-context.mjs's own
// --carried-angles narrows fanout.pendingGroups (resolveFanoutDispatch), and
// --pending here emits ONLY the changed-input angles' units into the
// persisted keyed emit-plan. Angles auto-chunk (unconfigured groups) into
// units of <= maxAnglesPerGroup (default 5): the first five angles chunk
// together and "yagni" chunks alone (with no configured angle pool the plan
// orders angles lexicographically). Carrying the WHOLE first chunk forward (a narrow bump whose delta provably never touched their
// surface) excludes it entirely from pendingGroups; "yagni" (the
// changed-input angle) is the only unit left to dispatch.
test("end-to-end: write-gate-context.mjs's --carried-angles narrows pendingGroups, and --pending emits only the changed-input angle's unit", async () => {
  await withTmpDir(async (tmpDir) => {
    const angles = ["correctness", "coverage", "docs", "dry", "kiss", "yagni"];
    const carriedAngles = ["correctness", "coverage", "docs", "dry", "kiss"];
    const options = parseWriteGateContextCliArgs([
      "--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA,
      "--angles", JSON.stringify(angles),
      "--carried-angles", JSON.stringify(carriedAngles),
    ]);
    // parseWriteGateContextCliArgs only parses flags — the fanout dispatch
    // plan is resolved by main() from the loaded config; drive it directly
    // here (same seam main() itself calls) so this stays a pure programmatic
    // pipeline test with no GitHub reads.
    options.fanoutDispatch = resolveFanoutDispatch({ version: 1 }, mapGateToConfigKey(GATE), angles, { carriedAngles });
    await writeGateContext(options, { repoRoot: tmpDir });

    const tmpRoot = path.join(tmpDir, "tmp");
    const exitCode = await main(
      ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA, "--pending"],
      // Inject ledgerTmpRootDefault too so the re-gate ledger scan stays inside
      // the sandbox instead of reading the real repo's tmp/gate-findings.
      { tmpRootDefault: tmpRoot, ledgerTmpRootDefault: tmpRoot },
    );
    assert.equal(exitCode, 0);

    const planPath = buildGateEmitPlanPath({ repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, tmpRoot });
    const persisted = JSON.parse(await readFile(planPath, "utf8"));
    assert.equal(persisted.pending, true);
    const emittedAngles = persisted.units.flatMap((u) => u.angles).sort();
    assert.deepEqual(emittedAngles, ["yagni"], "only the changed-input angle's unit is emitted — the carried angles never re-dispatch");
  });
});

// GATE-EXEC-FANOUT-DISPATCH-EMIT: a successful run persists the emitted round
// plan to the keyed <gate>-<headSha>.emit-plan.json sibling of the gate-context
// bundle (buildGateEmitPlanPath), body = the emitter's own result object — never a
// fixed-path stdout capture that concurrent gates would clobber.
test("a successful run persists the keyed emit-plan artifact with the full result body", async () => {
  await withTmpDir(async (tmpDir) => {
    await seedBundle(tmpDir);
    const result = await runEmitInProcess(
      ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA],
      { cwd: tmpDir },
    );
    assert.equal(result.status, 0, result.stderr);
    const stdoutPayload = JSON.parse(result.stdout);
    // The pr type is numeric in the stdout output too, not only the persisted file.
    assert.equal(typeof stdoutPayload.pr, "number");
    const tmpRoot = path.join(tmpDir, "tmp");
    const planPath = buildGateEmitPlanPath({ repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, tmpRoot });
    const persisted = JSON.parse(await readFile(planPath, "utf8"));
    assert.equal(persisted.ok, true);
    assert.equal(persisted.gate, GATE);
    assert.equal(persisted.headSha, HEAD_SHA);
    assert.equal(persisted.repo, REPO);
    // The persisted plan's own pr is a number, like every other gate artifact.
    assert.equal(persisted.pr, Number(PR));
    assert.equal(typeof persisted.pr, "number");
    assert.equal(persisted.pending, false);
    assert.equal(persisted.count, stdoutPayload.count);
    assert.equal(persisted.maxConcurrent, stdoutPayload.maxConcurrent);
    assert.deepEqual(persisted.units, stdoutPayload.units);
    for (const unit of persisted.units) {
      assert.deepEqual(Object.keys(unit).sort(), ["angles", "budget", "budgetBasis", "dispatchPrompt", "executionIdentity", "group", "materializationHash", "name", "promptBytes", "promptPath", "scope", "sectionBytes", "workOrder", "workOrderDigest", "workOrderRef"].sort());
      // The seeded bundle records no diff read, so every unit gets the floor.
      assert.deepEqual(unit.budgetBasis, { scope: "none", files: 0, changedLines: 0 });
      assert.deepEqual(unit.budget, { ...REVIEWER_UNIT_BUDGET });
      assert.deepEqual(unit.workOrder.executionRules.budget, unit.budget);
      // The unit's execution index entry (ADR 0115).
      assert.match(unit.executionIdentity, /^r\d+-[0-9a-f]{8}-u\d+$/);
      assert.deepEqual(JSON.parse(await readFile(executionIndexPath(tmpRoot, unit.executionIdentity), "utf8")),
        { executionIdentity: unit.executionIdentity, workOrderRef: unit.workOrderRef, workOrderDigest: unit.workOrderDigest, emitterRoot: TOOLCHAIN_ROOT });
    }
  });
});

test("a colliding execution index entry refuses the emission and persists no plan", async () => {
  await withTmpDir(async (tmpDir) => {
    await seedBundle(tmpDir);
    const tmpRoot = path.join(tmpDir, "tmp");
    const other = { executionIdentity: "r1-0000beef-u0", workOrderRef: "review:o/r#1:other", workOrderDigest: "sha256:0" };
    await writeExecutionIndex(tmpRoot, other);
    const out = [];
    const write = process.stdout.write;
    process.stdout.write = (chunk) => (out.push(String(chunk)), true);
    let status;
    try {
      status = await main(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA], { tmpRootDefault: tmpRoot, ledgerTmpRootDefault: tmpRoot, roundId: "r1-0000beef" });
    } finally {
      process.stdout.write = write;
    }
    assert.equal(status, 1);
    const body = JSON.parse(out.join(""));
    assert.equal(body.refusal, "execution_index_collision");
    assert.match(body.error, /^GATE-EXEC-FANOUT-DISPATCH-EMIT: refusing — execution index .* already names a different unit/);
    assert.deepEqual(JSON.parse(await readFile(executionIndexPath(tmpRoot, other.executionIdentity), "utf8")), { ...other, emitterRoot: TOOLCHAIN_ROOT });
    await assert.rejects(() => readFile(buildGateEmitPlanPath({ repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, tmpRoot }), "utf8"), { code: "ENOENT" });
  });
});

test("a unit key that the review template defines no section for refuses the emission with an operator recovery and persists no plan (A5)", async () => {
  await withTmpDir(async (tmpDir) => {
    await seedBundle(tmpDir, { fanout: { groups: [{ name: "acceptance-criteria", angles: ["acceptance-criteria"] }] } });
    const tmpRoot = path.join(tmpDir, "tmp");
    const real = roleTemplateBuilder("review");
    registerRoleTemplate("review", () => ({ ok: true, text: "# review role template\n\nNo keyed sections.\n" }));
    const out = [];
    const write = process.stdout.write;
    process.stdout.write = (chunk) => (out.push(String(chunk)), true);
    let status;
    try {
      status = await main(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA], { tmpRootDefault: tmpRoot, ledgerTmpRootDefault: tmpRoot, roundId: "r1-0000beef" });
    } finally {
      process.stdout.write = write;
      registerRoleTemplate("review", real);
    }
    assert.equal(status, 1);
    const body = JSON.parse(out.join(""));
    assert.deepEqual({ refusal: body.refusal, recovery: /^operator: /.test(body.recovery) }, { refusal: "role_template_key_unknown", recovery: true });
    assert.match(body.error, /defines no section keyed "angle:acceptance-criteria"/);
    await assert.rejects(() => readFile(buildGateEmitPlanPath({ repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, tmpRoot }), "utf8"), { code: "ENOENT" });
  });
});

test("a failed emit-plan write removes a partially-created final artifact", async () => {
  await withTmpDir(async (tmpDir) => {
    await seedBundle(tmpDir);
    const tmpRoot = path.join(tmpDir, "tmp");
    const planPath = buildGateEmitPlanPath({ repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, tmpRoot });
    const status = await main(
      ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA],
      {
        tmpRootDefault: tmpRoot,
        ledgerTmpRootDefault: tmpRoot,
        persistPlan: async (file, data) => {
          await writeFile(file, data.slice(0, 16), "utf8");
          throw Object.assign(new Error("simulated partial write"), { code: "ENOSPC" });
        },
      },
    );
    assert.equal(status, 2);
    await assert.rejects(() => readFile(planPath, "utf8"), { code: "ENOENT" });
  });
});

// Two gates at the same head/repo/pr write DISTINCT keyed plan files; the
// review plan stays byte-identical after the draft_gate emitter runs — the
// concurrent-emitter clobbering hazard the keyed artifact exists to remove.
test("two gates at the same head persist distinct, mutually-intact emit plans", async () => {
  await withTmpDir(async (tmpDir) => {
    await seedBundle(tmpDir, { gate: "review" });
    await seedBundle(tmpDir, { gate: "draft_gate" });
    const review = await runEmitInProcess(
      ["--repo", REPO, "--pr", PR, "--gate", "review", "--head-sha", HEAD_SHA],
      { cwd: tmpDir },
    );
    assert.equal(review.status, 0, review.stderr);
    const tmpRoot = path.join(tmpDir, "tmp");
    const reviewPlanPath = buildGateEmitPlanPath({ repo: REPO, pr: PR, gate: "review", headSha: HEAD_SHA, tmpRoot });
    const reviewPlanBefore = await readFile(reviewPlanPath, "utf8");

    const draft = await runEmitInProcess(
      ["--repo", REPO, "--pr", PR, "--gate", "draft_gate", "--head-sha", HEAD_SHA],
      { cwd: tmpDir },
    );
    assert.equal(draft.status, 0, draft.stderr);
    const draftPlanPath = buildGateEmitPlanPath({ repo: REPO, pr: PR, gate: "draft_gate", headSha: HEAD_SHA, tmpRoot });
    assert.notEqual(draftPlanPath, reviewPlanPath);
    assert.equal(JSON.parse(await readFile(reviewPlanPath, "utf8")).gate, "review");
    assert.equal(JSON.parse(await readFile(draftPlanPath, "utf8")).gate, "draft_gate");
    // The review plan is intact (byte-identical) after the draft_gate run.
    assert.equal(await readFile(reviewPlanPath, "utf8"), reviewPlanBefore);
  });
});

// Success-only placement: a refusal run (zero units) must leave NO plan file —
// never a half-persisted round.
test("a refusal run writes NO emit-plan artifact", async () => {
  await withTmpDir(async (tmpDir) => {
    await seedBundle(tmpDir, { fanout: { groups: [] } });
    const result = await runEmitInProcess(
      ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA],
      { cwd: tmpDir },
    );
    assert.equal(result.status, 1, result.stderr);
    const tmpRoot = path.join(tmpDir, "tmp");
    const planPath = buildGateEmitPlanPath({ repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, tmpRoot });
    await assert.rejects(() => readFile(planPath, "utf8"), { code: "ENOENT" });
  });
});

// Stale-plan regression (Copilot review, emit-fanout-dispatch.mjs:350): an
// earlier SUCCESSFUL run at the same (repo, pr, gate, head) key persists the
// keyed plan; a later failed emission at that key used to leave that stale
// plan on disk, and a downstream fan-in key-checks exactly that path — the
// stale plan passes the key guard even though the current emission never
// completed. The emitter must REMOVE the keyed plan BEFORE the emission loop,
// so every refusal/error return leaves it absent.
test("a failed re-run REMOVES a pre-existing keyed emit-plan from an earlier successful run", async () => {
  await withTmpDir(async (tmpDir) => {
    // 1. A successful run persists the keyed plan.
    await seedBundle(tmpDir);
    const okRun = await runEmitInProcess(
      ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA],
      { cwd: tmpDir },
    );
    assert.equal(okRun.status, 0, okRun.stderr);
    const tmpRoot = path.join(tmpDir, "tmp");
    const planPath = buildGateEmitPlanPath({ repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, tmpRoot });
    assert.equal(JSON.parse(await readFile(planPath, "utf8")).ok, true);

    // 2. A refusal at the SAME key (zero units — one of the exit-1 returns
    //    between the plan removal and the success-only persist).
    await seedBundle(tmpDir, { fanout: { groups: [] } });
    const refused = await runEmitInProcess(
      ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA],
      { cwd: tmpDir },
    );
    assert.equal(refused.status, 1, refused.stderr);

    // 3. The earlier round's keyed plan is GONE — the stale plan cannot pass a
    //    downstream fan-in key check as this round's plan.
    await assert.rejects(() => readFile(planPath, "utf8"), { code: "ENOENT" });
  });
});

// Early-refusal regression (Copilot review, emit-fanout-dispatch.mjs:276): the
// same contract must hold when the gate-context artifact carries NO fanout plan
// at all — the plan-removal runs before any validation/refusal return, so the
// no-fanout-plan refusal (an EARLIER return than the zero-units one) also
// removes a pre-existing keyed plan from an earlier successful run.
test("the no-fanout-plan EARLY refusal REMOVES a pre-existing keyed emit-plan too", async () => {
  await withTmpDir(async (tmpDir) => {
    // 1. A successful run persists the keyed plan.
    await seedBundle(tmpDir);
    const okRun = await runEmitInProcess(
      ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA],
      { cwd: tmpDir },
    );
    assert.equal(okRun.status, 0, okRun.stderr);
    const tmpRoot = path.join(tmpDir, "tmp");
    const planPath = buildGateEmitPlanPath({ repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, tmpRoot });
    assert.equal(JSON.parse(await readFile(planPath, "utf8")).ok, true);

    // 2. The EARLY refusal at the SAME key — artifact with no fanout plan at
    //    all (fanout: null seeds an empty artifact object).
    await seedBundle(tmpDir, { fanout: null });
    const refused = await runEmitInProcess(
      ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA],
      { cwd: tmpDir },
    );
    assert.equal(refused.status, 1, refused.stderr);
    assert.match(JSON.parse(refused.stdout).error, /carries no fanout dispatch plan/);

    // 3. The earlier round's keyed plan is GONE even on the early refusal path.
    await assert.rejects(() => readFile(planPath, "utf8"), { code: "ENOENT" });
  });
});

// Missing-artifact regression (Copilot review round 3): the keyed-plan removal
// must run BEFORE the gate-context artifact read/parse, so the
// missing-artifact refusal — the EARLIEST exit in the flow — cannot leave a
// stale keyed plan from an earlier successful run at the same key.
test("the missing-artifact refusal REMOVES a pre-existing keyed emit-plan too", async () => {
  await withTmpDir(async (tmpDir) => {
    // 1. A successful run persists the keyed plan.
    await seedBundle(tmpDir);
    const okRun = await runEmitInProcess(
      ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA],
      { cwd: tmpDir },
    );
    assert.equal(okRun.status, 0, okRun.stderr);
    const tmpRoot = path.join(tmpDir, "tmp");
    const planPath = buildGateEmitPlanPath({ repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, tmpRoot });
    assert.equal(JSON.parse(await readFile(planPath, "utf8")).ok, true);

    // 2. Remove the context artifact entirely, then re-run at the SAME key —
    //    the emitter refuses with "no gate-context artifact" before reading it.
    const artifactPath = path.join(tmpDir, "tmp", "gate-context", "o-r", "pr-7", `${GATE}-${HEAD_SHA}.json`);
    await rm(artifactPath, { force: true });
    const refused = await runEmitInProcess(
      ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA],
      { cwd: tmpDir },
    );
    assert.equal(refused.status, 1, refused.stderr);
    assert.match(JSON.parse(refused.stdout).error, /no gate-context artifact/);
    assert.ok(JSON.parse(refused.stdout).recovery.includes(`write-gate-context.mjs --repo ${REPO} --pr ${PR} --gate ${GATE} --head-sha ${HEAD_SHA}`), refused.stdout);
    assert.match(JSON.parse(refused.stdout).recovery, /repeating --carried-angles when the previous build passed it, then re-run this fan-out with the same flags/);
    assert.match(JSON.parse(refused.stdout).recovery, /from the current-head worktree with --base/);

    // 3. The earlier round's keyed plan is GONE even on the missing-artifact path.
    await assert.rejects(() => readFile(planPath, "utf8"), { code: "ENOENT" });
  });
});

test("the missing-artifact recovery drops a --tmp-root outside the working directory", async () => {
  await withTmpDir(async (tmpDir) => {
    await withTmpDir(async (outside) => {
      const refused = await runEmitInProcess(
        ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA, "--tmp-root", outside],
        { cwd: tmpDir },
      );
      assert.equal(refused.status, 1, refused.stderr);
      const { recovery } = JSON.parse(refused.stdout);
      assert.match(recovery, /write-gate-context\.mjs /);
      assert.ok(!recovery.includes(outside), recovery);
      assert.match(recovery, /then re-run this fan-out without --tmp-root$/);
    });
  });
});

// Malformed-artifact regression (Copilot review round 3): the same contract
// holds when the gate-context artifact exists but is NOT valid JSON — the
// JSON.parse throw exits (2) before any plan validation, and the keyed plan
// from an earlier successful run must already be removed by then.
test("the malformed (non-JSON) artifact refusal REMOVES a pre-existing keyed emit-plan too", async () => {
  await withTmpDir(async (tmpDir) => {
    // 1. A successful run persists the keyed plan.
    await seedBundle(tmpDir);
    const okRun = await runEmitInProcess(
      ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA],
      { cwd: tmpDir },
    );
    assert.equal(okRun.status, 0, okRun.stderr);
    const tmpRoot = path.join(tmpDir, "tmp");
    const planPath = buildGateEmitPlanPath({ repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, tmpRoot });
    assert.equal(JSON.parse(await readFile(planPath, "utf8")).ok, true);

    // 2. Corrupt the artifact to non-JSON, then re-run at the SAME key — the
    //    JSON.parse throw takes the exit-2 path.
    const artifactPath = path.join(tmpDir, "tmp", "gate-context", "o-r", "pr-7", `${GATE}-${HEAD_SHA}.json`);
    await writeFile(artifactPath, "{not valid json", "utf8");
    const refused = await runEmitInProcess(
      ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA],
      { cwd: tmpDir },
    );
    assert.equal(refused.status, 2, refused.stderr);

    // 3. The earlier round's keyed plan is GONE even on the malformed-artifact path.
    await assert.rejects(() => readFile(planPath, "utf8"), { code: "ENOENT" });
  });
});

test("--pending falls back to groups only when pendingGroups is ABSENT", async () => {
  await withTmpDir(async (tmpDir) => {
    await seedBundle(tmpDir, {
      fanout: {
        groups: [
          { name: "coverage", angles: ["coverage"] },
          { name: "correctness", angles: ["correctness"] },
        ],
      },
    });
    const result = await runEmitInProcess(
      ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA, "--pending"],
      { cwd: tmpDir },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).count, 2);
    // the fallback stamps pending: true over the full-group units in the
    // persisted keyed plan body — documented actual fallback semantics
    const tmpRoot = path.join(tmpDir, "tmp");
    const planPath = buildGateEmitPlanPath({ repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, tmpRoot });
    const persisted = JSON.parse(await readFile(planPath, "utf8"));
    assert.equal(persisted.pending, true);
    assert.equal(persisted.units.length, 2);
    assert.deepEqual(
      persisted.units.flatMap((unit) => unit.angles).sort(),
      ["correctness", "coverage"],
    );
  });
});

test("--pending with a PRESENT-but-empty pendingGroups refuses (does not re-emit groups)", async () => {
  await withTmpDir(async (tmpDir) => {
    await seedBundle(tmpDir, { fanout: { groups: [{ name: "coverage", angles: ["coverage"] }], pendingGroups: [] } });
    const result = await runEmitInProcess(
      ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA, "--pending"],
      { cwd: tmpDir },
    );
    assert.equal(result.status, 1, result.stderr);
    assert.match(JSON.parse(result.stdout).error, /zero units/);
  });
});

test("--pending fails closed (exit 1) when pendingGroups is present but not an array", async () => {
  await withTmpDir(async (tmpDir) => {
    await seedBundle(tmpDir, { fanout: { groups: [{ name: "coverage", angles: ["coverage"] }], pendingGroups: { bad: true } } });
    const result = await runEmitInProcess(
      ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA, "--pending"],
      { cwd: tmpDir },
    );
    assert.equal(result.status, 1, result.stderr);
    assert.match(JSON.parse(result.stdout).error, /present but not an array/);
  });
});

test("fails closed (exit 1) when the gate-context artifact is missing", async () => {
  await withTmpDir(async (tmpDir) => {
    const result = await runEmitInProcess(
      ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA],
      { cwd: tmpDir },
    );
    assert.equal(result.status, 1, result.stderr);
    assert.match(JSON.parse(result.stdout).error, /no gate-context artifact/);
  });
});

test("fails closed (exit 1) when the artifact carries no fanout plan", async () => {
  await withTmpDir(async (tmpDir) => {
    await seedBundle(tmpDir, { fanout: null });
    const result = await runEmitInProcess(
      ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA],
      { cwd: tmpDir },
    );
    assert.equal(result.status, 1, result.stderr);
    assert.match(JSON.parse(result.stdout).error, /no fanout dispatch plan/);
  });
});

test("fails closed (exit 1) when the fanout plan resolves zero units", async () => {
  await withTmpDir(async (tmpDir) => {
    await seedBundle(tmpDir, { fanout: { groups: [] } });
    const result = await runEmitInProcess(
      ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA],
      { cwd: tmpDir },
    );
    assert.equal(result.status, 1, result.stderr);
    assert.match(JSON.parse(result.stdout).error, /zero units/);
  });
});

test("fails closed (exit 1) on an angle-less dispatch unit", async () => {
  await withTmpDir(async (tmpDir) => {
    await seedBundle(tmpDir, { fanout: { groups: [{ name: "empty", angles: ["", "  "] }] } });
    const result = await runEmitInProcess(
      ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA],
      { cwd: tmpDir },
    );
    assert.equal(result.status, 1, result.stderr);
    assert.match(JSON.parse(result.stdout).error, /carries no angles/);
  });
});

test("fails closed (exit 1) when a unit's invariant-prefix record is missing", async () => {
  await withTmpDir(async (tmpDir) => {
    await seedBundle(tmpDir, { fanout: { groups: [{ name: "coverage", angles: ["coverage"] }] }, withPrefix: false });
    const result = await runEmitInProcess(
      ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA],
      { cwd: tmpDir },
    );
    assert.equal(result.status, 1, result.stderr);
    assert.match(JSON.parse(result.stdout).error, /failed to compose reviewer prompt/);
  });
});

test("fails closed (exit 1) when two distinct singleton units derive a colliding scope", async () => {
  await withTmpDir(async (tmpDir) => {
    // Two distinct single-angle units whose angle names sanitize to the same scope segment.
    await writeAnglePrompts(tmpDir, ["foo.bar", "foo-bar"]);
    await seedBundle(tmpDir, { fanout: { groups: [{ name: "foo.bar", angles: ["foo.bar"] }, { name: "foo-bar", angles: ["foo-bar"] }] } });
    const result = await runEmitInProcess(
      ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA],
      { cwd: tmpDir },
    );
    assert.equal(result.status, 1, result.stderr);
    assert.match(JSON.parse(result.stdout).error, /collides with an earlier unit/);
  });
});

test("work-order outputRefs use the canonical sanitized per-angle filename and stay inside the findings dir", async () => {
  await withTmpDir(async (tmpDir) => {
    const angle = "../evil/x";
    await writeAnglePrompts(tmpDir, [angle]);
    await seedBundle(tmpDir, { fanout: { groups: [{ name: "evil", angles: [angle] }] } });
    const result = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA], { cwd: tmpDir });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const [unit] = JSON.parse(result.stdout).units;
    const [ref] = unit.workOrder.outputRefs;
    const reviewsDir = buildGateReviewsDir({ repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, tmpRoot: "tmp" });
    assert.ok(ref.endsWith(path.join(reviewsDir, `${sanitizeScopeSegment(angle) || "angle"}.json`)), ref);
    assert.ok(!ref.includes("/evil/"), ref);
  });
});

test("fails closed (exit 1) when an angle sanitizes to an empty, invalid scope", async () => {
  await withTmpDir(async (tmpDir) => {
    await seedBundle(tmpDir, { fanout: { groups: [{ name: "u", angles: ["@@@"] }] } });
    const result = await runEmitInProcess(
      ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA],
      { cwd: tmpDir },
    );
    assert.equal(result.status, 1, result.stderr);
    assert.match(JSON.parse(result.stdout).error, /not a valid reviewer scope/);
  });
});

test("normalizes a unit's angles once: a blank angle is filtered, keeping scope/group consistent", async () => {
  await withTmpDir(async (tmpDir) => {
    await seedBundle(tmpDir, { fanout: { groups: [{ name: "coverage", angles: ["coverage", ""] }] } });
    const result = await runEmitInProcess(
      ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA],
      { cwd: tmpDir },
    );
    assert.equal(result.status, 0, result.stderr);
    const unit = JSON.parse(result.stdout).units[0];
    assert.deepEqual(unit.angles, ["coverage"]);
    assert.equal(unit.group, null); // singleton after normalization — shares no reviewer
    assert.equal(unit.scope, "pre-approval-gate-coverage");
  });
});

test("trims padded angle names so the dispatched angle and scope carry no whitespace", async () => {
  await withTmpDir(async (tmpDir) => {
    await seedBundle(tmpDir, { fanout: { groups: [{ name: "coverage", angles: ["  coverage  "] }] } });
    const result = await runEmitInProcess(
      ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA],
      { cwd: tmpDir },
    );
    assert.equal(result.status, 0, result.stderr);
    const unit = JSON.parse(result.stdout).units[0];
    assert.deepEqual(unit.angles, ["coverage"]);
    assert.equal(unit.scope, "pre-approval-gate-coverage");
  });
});

test("expandDispatchUnits: trims padded angles on a singleton", () => {
  assert.deepEqual(expandDispatchUnits([{ name: "u", angles: [" a "] }], new Set()), [
    { name: "a", angles: ["a"], group: null },
  ]);
});

test("expandDispatchUnits: trims padded angles on a multi-angle (shared) unit", () => {
  assert.deepEqual(expandDispatchUnits([{ name: "u", angles: [" a ", "b "] }], new Set()), [
    { name: "u", angles: ["a", "b"], group: "u" },
  ]);
});

test("expandDispatchUnits: a configured group AND an auto-chunk bundle both stay shared; only the genuine singleton splits alone", () => {
  const configured = new Set(["design-simplicity"]);
  const units = [
    { name: "design-simplicity", angles: ["dry", "kiss"] },
    { name: "group:a+b", angles: ["a", "b"] }, // auto-chunk leftover
    { name: "solo", angles: ["solo"] },
  ];
  const out = expandDispatchUnits(units, configured);
  assert.deepEqual(out, [
    { name: "design-simplicity", angles: ["dry", "kiss"], group: "design-simplicity" },
    { name: "group:a+b", angles: ["a", "b"], group: "group:a+b" },
    { name: "solo", angles: ["solo"], group: null },
  ]);
});

test("expandDispatchUnits: a configured group AT the angle cap stays one shared unit", () => {
  const configured = new Set(["backend"]);
  const out = expandDispatchUnits([{ name: "backend", angles: ["a", "b", "c", "d", "e"] }], configured);
  assert.equal(REVIEWER_UNIT_MAX_ANGLES, 5);
  assert.deepEqual(out, [{ name: "backend", angles: ["a", "b", "c", "d", "e"], group: "backend" }]);
});

test("expandDispatchUnits: a configured group OVER the cap splits into ordered ≤cap sub-units (even remainder)", () => {
  const configured = new Set(["backend"]);
  const out = expandDispatchUnits([{ name: "backend", angles: ["a", "b", "c", "d", "e", "f", "g"] }], configured);
  assert.deepEqual(out, [
    { name: "backend-part1", angles: ["a", "b", "c", "d", "e"], group: "backend" },
    { name: "backend-part2", angles: ["f", "g"], group: "backend" },
  ]);
});

test("expandDispatchUnits: a configured group of 6 angles cap-splits into -part1 (5) and a trailing singleton -part2 (1)", () => {
  const configured = new Set(["backend"]);
  const out = expandDispatchUnits([{ name: "backend", angles: ["a", "b", "c", "d", "e", "f"] }], configured);
  assert.deepEqual(out, [
    { name: "backend-part1", angles: ["a", "b", "c", "d", "e"], group: "backend" },
    { name: "backend-part2", angles: ["f"], group: "backend" },
  ]);
});

test("expandDispatchUnits: split never drops, duplicates, or reorders angles, and every unit is within the cap", () => {
  const configured = new Set(["big"]);
  const angles = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k"]; // 11 → 5 + 5 + 1
  const out = expandDispatchUnits([{ name: "big", angles }], configured);
  // No angle dropped/duplicated/merged: concatenation equals the input, in order.
  assert.deepEqual(out.flatMap((u) => u.angles), angles);
  // Every emitted unit is bounded by the reviewer-unit angle cap.
  for (const u of out) assert.ok(u.angles.length <= REVIEWER_UNIT_MAX_ANGLES, `unit ${u.name} exceeds cap`);
  assert.equal(out.length, 3);
});

// Unresolved review thread (critical): a config with a group "backend" (4
// angles, splits into "backend-part1"/"backend-part2") AND a SEPARATELY
// configured group literally named "backend-part1" makes two dispatch units
// derive the same scope, failing the whole round at the seenScopes guard.
// splitSubUnitName disambiguates the split sub-unit's name against every
// configured group name BEFORE dispatchUnitScope ever sees it; seenScopes
// stays the backstop for any residual collision it cannot predict (e.g. an
// upstream-composed name).
test("splitSubUnitName disambiguates a split sub-unit's name against a configured group name", () => {
  const configured = new Set(["backend", "backend-part1"]);
  assert.equal(splitSubUnitName("backend", 1, configured), "backend-part1-x1");
  assert.equal(splitSubUnitName("backend", 2, configured), "backend-part2");
});

test("splitSubUnitName is a no-op when the candidate name is not itself configured", () => {
  const configured = new Set(["backend"]);
  assert.equal(splitSubUnitName("backend", 1, configured), "backend-part1");
});

test("expandDispatchUnits: split sub-unit name avoids colliding with a separately-configured group name", () => {
  const configured = new Set(["backend", "backend-part1"]);
  const out = expandDispatchUnits([{ name: "backend", angles: ["a", "b", "c", "d", "e", "f"] }], configured);
  assert.deepEqual(out, [
    { name: "backend-part1-x1", angles: ["a", "b", "c", "d", "e"], group: "backend" },
    { name: "backend-part2", angles: ["f"], group: "backend" },
  ]);
  // Distinct dispatch scopes — the seenScopes guard never has to fire.
  const scopes = out.map((u) => dispatchUnitScope("pre_approval_gate", u));
  assert.equal(new Set(scopes).size, scopes.length);
});

// Path A (issue 2180) coverage gap: splitSubUnitName now disambiguates
// against collisionNames — configuredGroupNames PLUS every sibling unit
// resolved THIS ROUND, not just the configured table. This exercises that
// sibling-unit branch with an EMPTY configured set: an over-cap "backend"
// unit (5 angles) splits, and its part1 sub-unit would naturally be named
// "backend-part1" — colliding with a genuinely separate sibling singleton
// unit already named "backend-part1" this round.
test("expandDispatchUnits: split sub-unit name avoids colliding with a SIBLING unit's name (empty configured set)", () => {
  const units = [
    { name: "backend", angles: ["a", "b", "c", "d", "e", "f", "g"] },
    { name: "backend-part1", angles: ["backend-part1"] },
  ];
  const out = expandDispatchUnits(units, new Set());
  assert.deepEqual(out, [
    { name: "backend-part1-x1", angles: ["a", "b", "c", "d", "e"], group: "backend" },
    { name: "backend-part2", angles: ["f", "g"], group: "backend" },
    { name: "backend-part1", angles: ["backend-part1"], group: null },
  ]);
  // No angle dropped/duplicated: coverage equals the input, in order.
  assert.deepEqual(out.flatMap((u) => u.angles), ["a", "b", "c", "d", "e", "f", "g", "backend-part1"]);
  // Distinct dispatch scopes — the split sub-unit never collides with the sibling singleton.
  const scopes = out.map((u) => dispatchUnitScope("pre_approval_gate", u));
  assert.equal(new Set(scopes).size, scopes.length);
});

test("dispatchUnitScope: split sub-units of one group derive DISTINCT scopes (no collision)", () => {
  const configured = new Set(["backend"]);
  const out = expandDispatchUnits([{ name: "backend", angles: ["a", "b", "c", "d", "e", "f", "g"] }], configured);
  const scopes = out.map((u) => dispatchUnitScope("pre_approval_gate", u));
  assert.equal(new Set(scopes).size, scopes.length);
  assert.deepEqual(scopes, [
    "pre-approval-gate-group-backend-part1",
    "pre-approval-gate-group-backend-part2",
  ]);
});

// Round-2 Copilot follow-up (critical, PRRT_kwDOScHU786iZMYI): splitSubUnitName
// compared the generated `<name>-partN` candidate against the RAW configured
// group names, but dispatchUnitScope derives a multi-angle unit's scope as
// `group-${sanitizeScopeSegment(name)}` — so the collision that actually
// matters is on the SANITIZED form. A config with an over-cap "backend" group
// (4 angles) and a SEPARATELY configured "backend_part1" group (underscore,
// not hyphen) makes the generated "backend-part1" sub-unit and the configured
// "backend_part1" group BOTH sanitize to "group-backend-part1" — a raw-name
// comparison never sees this because the two strings differ. splitSubUnitName
// must disambiguate against sanitizeScopeSegment(name) over every configured
// name, not the raw name.
test("splitSubUnitName disambiguates against the SANITIZED form of a configured group name (underscore vs hyphen)", () => {
  const configured = new Set(["backend", "backend_part1"]);
  // Raw "backend-part1" is NOT itself a configured name, but it sanitizes to
  // the same segment as the configured "backend_part1" — must still bump.
  assert.equal(splitSubUnitName("backend", 1, configured), "backend-part1-x1");
  assert.equal(splitSubUnitName("backend", 2, configured), "backend-part2");
});

test("expandDispatchUnits: a split sub-unit's scope never collides with a separately-configured group's SANITIZED scope (backend / backend_part1)", () => {
  const configured = new Set(["backend", "backend_part1"]);
  const out = expandDispatchUnits([{ name: "backend", angles: ["a", "b", "c", "d", "e", "f"] }], configured);
  assert.deepEqual(out, [
    { name: "backend-part1-x1", angles: ["a", "b", "c", "d", "e"], group: "backend" },
    { name: "backend-part2", angles: ["f"], group: "backend" },
  ]);
  const splitScope = dispatchUnitScope("pre_approval_gate", out[0]);
  const configuredGroupScope = dispatchUnitScope("pre_approval_gate", { name: "backend_part1", angles: ["x", "y"] });
  assert.notEqual(splitScope, configuredGroupScope, "the split sub-unit's scope must not collide with the configured backend_part1 group's scope");
  // seenScopes never has to fire — every derived scope is already distinct.
  const scopes = out.map((u) => dispatchUnitScope("pre_approval_gate", u));
  assert.equal(new Set(scopes).size, scopes.length);
});

// #2372: splitSubUnitName must disambiguate on exactly the string
// dispatchUnitScope uses — including a candidate whose BASE NAME is itself an
// auto-chunk `group:` bundle. A configured "a-b-c-d-part1" group and the
// part1 candidate generated from splitting an oversized auto-chunk unit
// "group:a+b+c+d" both derive the segment "a-b-c-d-part1" once the marker is
// stripped, so the candidate must bump even though the raw strings (with and
// without the "group:" marker) differ.
test("splitSubUnitName bumps an auto-chunk split candidate colliding with a configured group's derived scope segment", () => {
  const configured = new Set(["a-b-c-d-part1"]);
  const name = splitSubUnitName("group:a+b+c+d", 1, configured);
  assert.equal(name, "group:a+b+c+d-part1-x1");
  const splitScope = dispatchUnitScope("pre_approval_gate", { name, angles: ["a", "b", "c", "d"] });
  const configuredScope = dispatchUnitScope("pre_approval_gate", { name: "a-b-c-d-part1", angles: ["x", "y"] });
  assert.notEqual(splitScope, configuredScope);
});

// Invalid---jq regression (Copilot review round 4, emit-fanout-dispatch.mjs): the
// keyed plan was persisted BEFORE finish(payload, true) evaluated the --jq
// filter, so an invalid filter (exit 2) left a keyed plan from a FAILED
// emitter invocation that a later fan-in would accept. The --jq syntax
// preflight now runs BEFORE the success-only persist (and after the
// start-of-flow plan removal), so an invalid filter exits 2 with the keyed
// plan ABSENT even when a prior successful run at the same key seeded one.
test("a pre-valid --jq filter does not affect a successful run", async () => {
  await withTmpDir(async (tmpDir) => {
    await seedBundle(tmpDir);
    const result = await runEmitInProcess(
      ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA, "--jq", ".count"],
      { cwd: tmpDir },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "3");
    const tmpRoot = path.join(tmpDir, "tmp");
    const planPath = buildGateEmitPlanPath({ repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, tmpRoot });
    assert.equal(JSON.parse(await readFile(planPath, "utf8")).ok, true);
  });
});

// AC2: the --jq syntax preflight now runs BEFORE the keyed-plan removal, so a
// re-run that fails only on its --jq argument has read no context, retired
// nothing and written nothing — the live round's keyed plan and its .prior
// sidecar survive byte-identical and no retirement directory is created, with
// and without --pending. The caller needs no recovery step.
for (const [label, jqValue] of [["an invalid --jq filter", "[unclosed"], ["an empty --jq value", ""]]) {
  test(`${label} exits 2 and leaves the keyed plan and its .prior sidecar byte-identical and retires nothing, with and without --pending`, async () => {
    await withTmpDir(async (tmpDir) => {
      // 1. A successful run persists the keyed plan and its .prior sidecar (seeds the live round).
      await seedBundle(tmpDir);
      const okRun = await runEmitInProcess(
        ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA],
        { cwd: tmpDir },
      );
      assert.equal(okRun.status, 0, okRun.stderr);
      const tmpRoot = path.join(tmpDir, "tmp");
      const planPath = buildGateEmitPlanPath({ repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, tmpRoot });
      const planBefore = await readFile(planPath, "utf8");
      const priorBefore = await readFile(`${planPath}.prior`, "utf8");
      const retiredRoot = path.join(tmpRoot, "retired-gate-rounds", HEAD_SHA);

      for (const extra of [[], ["--pending"]]) {
        // 2. Re-run at the SAME key with the failing --jq value — the preflight
        //    exits 2 BEFORE the keyed-plan removal, so the live round is untouched.
        const refused = await runEmitInProcess(
          ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA, "--jq", jqValue, ...extra],
          { cwd: tmpDir },
        );
        assert.equal(refused.status, 2, refused.stderr);
        assert.match(JSON.parse(refused.stderr).error, /--jq/);

        // 3. The keyed plan and its .prior sidecar are byte-identical, and no round was retired.
        assert.equal(await readFile(planPath, "utf8"), planBefore, "the keyed plan is unchanged by the failed re-run");
        assert.equal(await readFile(`${planPath}.prior`, "utf8"), priorBefore, "the .prior sidecar is unchanged by the failed re-run");
        assert.equal(existsSync(retiredRoot), false, "the failed re-run retires nothing");
      }
    });
  });
}

// Data-invalid --jq regression (Copilot review round 5,
// emit-fanout-dispatch.mjs final-emission path): a filter that is
// SYNTACTICALLY valid but fails against the payload's DATA (`.count | length`
// — a number is not a valid `length` input) passes the syntax preflight and
// evaluates only at finish(), AFTER the success-only persist. Before the fix,
// that exit 2 left the just-persisted keyed plan on disk — a key-valid plan
// from a FAILED invocation that a later fan-in key-check would accept. The
// final-emission failure path must remove the plan, then propagate the
// exit 2.
test("a data-invalid --jq filter exits 2 AFTER the persist and REMOVES the keyed plan", async () => {
  await withTmpDir(async (tmpDir) => {
    // 1. A successful run persists the keyed plan (seeds a valid plan).
    await seedBundle(tmpDir);
    const okRun = await runEmitInProcess(
      ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA],
      { cwd: tmpDir },
    );
    assert.equal(okRun.status, 0, okRun.stderr);
    const tmpRoot = path.join(tmpDir, "tmp");
    const planPath = buildGateEmitPlanPath({ repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, tmpRoot });
    assert.equal(JSON.parse(await readFile(planPath, "utf8")).ok, true);

    // 2. Re-run at the SAME key with a data-invalid (syntax-valid) --jq filter:
    //    it passes the preflight, the plan is re-persisted, finish() evaluates
    //    the filter against the payload and exits 2.
    const failed = await runEmitInProcess(
      ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA, "--jq", ".count | length"],
      { cwd: tmpDir },
    );
    assert.equal(failed.status, 2, failed.stderr);
    assert.match(JSON.parse(failed.stderr).error, /--jq/);

    // 3. The keyed plan is ABSENT — the persisted plan from the FAILED
    //    invocation did not survive the exit-2 emission failure.
    await assert.rejects(() => readFile(planPath, "utf8"), { code: "ENOENT" });
  });
});

test("expandDispatchUnits: a configured-name unit with one resolved angle is a singleton, not a shared group", () => {
  const out = expandDispatchUnits([{ name: "design-simplicity", angles: ["dry"] }], new Set(["design-simplicity"]));
  assert.deepEqual(out, [{ name: "dry", angles: ["dry"], group: null }]);
});

test("dispatchUnitScope: singleton uses the angle name; multi-angle sanitizes the unit name", () => {
  assert.equal(dispatchUnitScope("draft_gate", { name: "coverage", angles: ["coverage"] }), "draft-gate-coverage");
  assert.equal(dispatchUnitScope("pre_approval_gate", { name: "design-simplicity", angles: ["dry", "kiss"] }), "pre-approval-gate-group-design-simplicity");
});

test("packed identity stays bounded for long member names and the round emits without an oversized filename", async () => {
  await withTmpDir(async (tmpDir) => {
    const angles = Array.from({ length: 5 }, (_, i) => `member-${String(i).padStart(2, "0")}-${"x".repeat(10)}`);
    assert.ok(angles.every((angle) => Buffer.byteLength(angle) === 20));
    const [packed] = packDispatchUnits(angles.map((name) => ({ name, angles: [name] })), 1);
    assert.match(packed.name, /^packed:sha256:[0-9a-f]{64}$/);
    assert.equal(Buffer.byteLength(packed.name), 78);
    const scope = dispatchUnitScope(GATE, packed);
    assert.ok(Buffer.byteLength(scope) < 128, `bounded scope: ${scope}`);

    await writeAnglePrompts(tmpDir, angles);
    await seedBundle(tmpDir, { fanout: { groups: [packed], pendingGroups: [packed] } });
    const result = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA], { cwd: tmpDir });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.count, 1);
    assert.equal(payload.units[0].scope, scope);
    assert.ok(Buffer.byteLength(path.basename(payload.units[0].promptPath)) < 255);
  });
});

// #2372: an auto-chunk unit's name already starts with the literal `group:`
// marker, so dispatchUnitScope must drop it before sanitizing — otherwise the
// marker's `:` sanitizes into its own `group-` segment and doubles up with
// the prefix this function itself adds.
test("dispatchUnitScope: drops the leading group: auto-chunk marker so the scope carries no doubled group-group- prefix", () => {
  const unit = { name: "group:a+b+c", angles: ["a", "b", "c"] };
  assert.equal(dispatchUnitScope("draft_gate", unit), "draft-gate-group-a-b-c");
  assert.doesNotMatch(dispatchUnitScope("draft_gate", unit), /group-group-/);
  assert.match(dispatchUnitScope("draft_gate", unit), VALID_SCOPE_RE);
});

test("dispatchUnitScope: deterministic for the same unit; two distinct auto-chunk groups in one plan derive distinct scopes", () => {
  const a = { name: "group:contradiction-lens+acceptance-criteria+renderer-security", angles: ["contradiction-lens", "acceptance-criteria", "renderer-security"] };
  const b = { name: "group:another-angle+second-angle", angles: ["another-angle", "second-angle"] };
  assert.equal(dispatchUnitScope("draft_gate", a), dispatchUnitScope("draft_gate", a));
  assert.notEqual(dispatchUnitScope("draft_gate", a), dispatchUnitScope("draft_gate", b));
});

// #2372: a unit whose name is ONLY the `group:` marker (or the marker plus
// characters sanitizeScopeSegment itself strips) sanitizes to an EMPTY
// segment once the marker is stripped — unitScopeSegment must then fall back
// to sanitizing the UNSTRIPPED name so the derived scope still satisfies
// VALID_SCOPE_RE instead of collapsing to `<prefix>group-`.
test("dispatchUnitScope: falls back to the unstripped name when stripping the group: marker leaves nothing to sanitize", () => {
  const bare = dispatchUnitScope("draft_gate", { name: "group:", angles: ["a", "b"] });
  assert.match(bare, VALID_SCOPE_RE);
  const punctuated = dispatchUnitScope("draft_gate", { name: "group:!!", angles: ["a", "b"] });
  assert.match(punctuated, VALID_SCOPE_RE);
});

test("sanitizeScopeSegment collapses non-alphanumeric runs to single hyphens", () => {
  assert.equal(sanitizeScopeSegment("group:a+b+c"), "group-a-b-c");
  assert.equal(sanitizeScopeSegment("--edge--"), "edge");
});

test("buildAngleNamingSuffix names the angles and carries no angle prompt", () => {
  const single = buildAngleNamingSuffix({ name: "coverage", angles: ["coverage"] }, "draft-gate-coverage");
  assert.match(single, /## Your review angle: coverage/);
  const group = buildAngleNamingSuffix({ name: "design-simplicity", angles: ["dry", "kiss"] }, "pre-approval-gate-group-design-simplicity");
  assert.match(group, /dry, kiss/);
  assert.doesNotMatch(group, /### Angle:/);
});

// The review template source: the procedure, bounded contract and keyed optional sections of every reviewer unit (ADR 2482).
const REVIEW_TEMPLATE = readFileSync(path.resolve(import.meta.dirname, "../../agents/templates/review.md"), "utf8");

test("the verified-items section verifies a CI row from the validation record at that head", () => {
  const section = REVIEW_TEMPLATE.split("<!-- section: verified-items -->")[1].split("<!-- /section -->")[0];
  const sentence = section.match(/A row that asks for green CI at the PR head[^.]*\./)?.[0] ?? "";
  assert.ok(sentence.includes("`headSha`") && sentence.includes("is that head"), sentence);
  assert.ok(sentence.includes('`authority: "ci-authoritative"`'), sentence);
  assert.ok(sentence.includes('`currentHeadCi: "success"`'), sentence);
});

test("the review template names the Secret leaks check as an exception to the unassigned-angle prohibition", () => {
  assert.match(REVIEW_TEMPLATE, /reviewing an unassigned angle is prohibited\. The one exception: also apply the Secret leaks check/);
  assert.match(REVIEW_TEMPLATE, /it is never an unassigned angle/);
});

test("buildAngleNamingSuffix delivers the resolution_delta resolution paths to the re-run reviewer as unit context and adds nothing otherwise (#3284)", () => {
  const unit = { name: "coverage", angles: ["coverage"] };
  const none = buildAngleNamingSuffix(unit, "draft-gate-coverage");
  assert.doesNotMatch(none, /Resolution files/);
  const scoped = buildAngleNamingSuffix(unit, "draft-gate-coverage", [], undefined, null, undefined, ["src/foo.mjs"]);
  assert.match(scoped, /Resolution files: "src\/foo\.mjs"/);
  assert.doesNotMatch(scoped, /Full-review files/);
  const withFull = buildAngleNamingSuffix(unit, "draft-gate-coverage", [], undefined, null, undefined, ["src/foo.mjs"], ["a".repeat(40)], ["src/z.mjs"]);
  assert.match(withFull, /Full-review files: "src\/z\.mjs"/);
  assert.match(REVIEW_TEMPLATE, /also review the PR hunks of those re-run files in full/);
});

test("the review template requires the file-write tool for single-angle and grouped units and keeps the blocked invocation (#2510)", () => {
  assert.ok(REVIEW_TEMPLATE.includes("with the file-write tool (the `write` builtin, `Write` on Claude Code), never a shell write (redirect, heredoc, `tee`, or an inline script)"));
  assert.ok(REVIEW_TEMPLATE.includes("emit a durable blocked result via `dev-loops-run scripts/github/emit-reviewer-blocked.mjs --run <reviewed head sha> --head-sha <reviewed head sha> --angles <your assigned angles, comma-separated> --completed-angles <angles you finished>"));
  assert.match(REVIEW_TEMPLATE, /Write one findings artifact PER ANGLE at its per-angle path/);
});

test("unitTemplateKeys names the verified-items section for every unit carrying an AC angle, keyed on membership", () => {
  const units = [
    { name: "acceptance-criteria", angles: ["acceptance-criteria"] },
    { name: "pr-checklist", angles: ["pr-checklist"] },
    { name: "acceptance-criteria#2", angles: ["acceptance-criteria-delta-at-abc1234"] },
    ...packDispatchUnits([
      { name: "coverage", angles: ["coverage"] },
      { name: "pr-checklist", angles: ["pr-checklist"] },
      { name: "dry", angles: ["dry"] },
    ], 1),
  ];
  assert.equal(units[3].angles.length, 3, "a packed unit holding pr-checklist with other angles");
  const angleKeys = (angles) => angles.map((angle) => `angle:${angle}`);
  for (const unit of units) assert.deepEqual(unitTemplateKeys({ angles: unit.angles }), [...angleKeys(unit.angles), "verified-items"], unit.name);
  for (const unit of [{ name: "coverage", angles: ["coverage"] }, ...packDispatchUnits([{ name: "dry", angles: ["dry"] }, { name: "kiss", angles: ["kiss"] }], 1)]) {
    assert.deepEqual(unitTemplateKeys({ angles: unit.angles }), angleKeys(unit.angles), unit.name);
    assert.doesNotMatch(buildAngleNamingSuffix(unit, "pre-approval-gate-x"), /verifiedItems/, unit.name);
  }
  assert.match(REVIEW_TEMPLATE, /<!-- section: verified-items -->\nVerified items: in the findings artifact of each `acceptance-criteria` or `pr-checklist` angle you review/);
  // The verified-items section routes an unmet row to a finding keyed by its row label; the artifact paragraph states no second copy.
  assert.equal(REVIEW_TEMPLATE.match(/Report every item you judge unmet as a finding with `defectKey` set to its row label \(`AC1`, `DoD2`\)/g)?.length, 1);
  assert.doesNotMatch(REVIEW_TEMPLATE, /Omit every item you did not verify/);
});

test("a packed unit carrying acceptance-criteria emits the verifiedItems instruction and stays under the work-order ceiling", async () => {
  await withTmpDir(async (tmpDir) => {
    const angles = ["acceptance-criteria", "coverage", "dry", "kiss", "scope"];
    const [packed] = packDispatchUnits(angles.map((name) => ({ name, angles: [name] })), 1);
    await writeAnglePrompts(tmpDir, angles);
    await seedBundle(tmpDir, { fanout: { groups: [packed], pendingGroups: [packed] } });
    const result = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA], { cwd: tmpDir });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const payload = JSON.parse(result.stdout);
    const prompt = await readFile(payload.units[0].promptPath, "utf8");
    assert.deepEqual(payload.units[0].workOrder.roleTemplate.keys, [...angles.map((angle) => `angle:${angle}`), "verified-items"]);
    assert.ok(Buffer.byteLength(prompt) < REVIEWER_WORK_ORDER_MAX_BYTES, `${Buffer.byteLength(prompt)} bytes`);
  });
});

// #2372: the suffix states the unit's own emitted scope verbatim as the
// --scope value, never a value derived from the unit name inside the suffix
// text itself (an auto-chunk unit's raw name is not a valid scope).
test("buildAngleNamingSuffix states the unit's emitted scope verbatim as the Dispatch scope of the unit context", () => {
  const scope = "pre-approval-gate-group-determinism-state-concurrency";
  const suffix = buildAngleNamingSuffix({ name: "group:determinism+state-concurrency", angles: ["determinism", "state-concurrency"] }, scope);
  assert.ok(suffix.includes(`Dispatch scope: \`${scope}\``));
  assert.match(REVIEW_TEMPLATE, /Replace `<scope>` with the exact `--scope` value your Unit context names as its Dispatch scope/);
});

// Copilot review on PR 2404: a caller that omits `scope` must not render the
// literal string "undefined" into the --scope instruction — fail closed.
test("buildAngleNamingSuffix throws when scope is missing", () => {
  const unit = { name: "coverage", angles: ["coverage"] };
  assert.throws(() => buildAngleNamingSuffix(unit), TypeError);
  assert.throws(() => buildAngleNamingSuffix(unit, ""), TypeError);
  assert.throws(() => buildAngleNamingSuffix(unit, undefined), TypeError);
});

// Issue 2155 AC row 2 (slice b): the emitted suffix also carries the bounded
// reviewer contract — budget numbers derived from REVIEWER_UNIT_BUDGET (never
// hard-coded), an instruction for every PROHIBITED_REVIEWER_OPERATIONS kind,
// the assigned-angles-only scope rule, and the blocked escape hatch, which
// covers BOTH ways a unit can fail its bound (budget exhaustion AND
// incomplete angle coverage — Copilot follow-up: the producer also writes a
// blocked artifact for reviewer_coverage_incomplete, not only budget
// exhaustion), named as a directly invokable command.
test("buildAngleNamingSuffix carries the bounded reviewer contract: budget, prohibited probes, scope, blocked escape hatch for both bound failures", () => {
  assert.equal(REVIEWER_UNIT_BUDGET.maxModelTurns, 45);
  assert.equal(REVIEWER_UNIT_BUDGET.maxToolCalls, 50);
  const context = buildAngleNamingSuffix({ name: "design-simplicity", angles: ["dry", "kiss"] }, "pre-approval-gate-group-design-simplicity");
  assert.match(context, new RegExp(`Budget: ${REVIEWER_UNIT_BUDGET.maxModelTurns} model turns, ${REVIEWER_UNIT_BUDGET.maxToolCalls} tool calls`));
  const suffix = REVIEW_TEMPLATE;
  assert.equal(PROHIBITED_REVIEWER_OPERATIONS.length, 7);
  const expectedProhibitedPhrases = [
    /poll PR state/,
    /poll CI state/,
    /poll Copilot state/,
    /network status probes/,
    /rerun validation/,
    /orchestration runtime/,
    /unassigned angles/,
  ];
  for (const phrase of expectedProhibitedPhrases) assert.match(suffix, phrase);
  assert.match(suffix, /review ONLY the angle\(s\) named in your execution context/);
  assert.match(suffix, /emit-reviewer-blocked\.mjs/);
  // Broadened wording: not limited to budget exhaustion — also covers being
  // unable to finish every assigned angle (reviewer_coverage_incomplete).
  assert.match(suffix, /exceed this budget/);
  assert.match(suffix, /cannot finish reviewing every assigned angle/);
  // The escape hatch is a directly invokable command, not just a pointer to
  // the script: it names --run/--head-sha/--angles/--completed-angles/
  // --model-turns/--tool-calls/--findings-dir, but every value is a
  // PLACEHOLDER the reviewer fills in — never a concrete angle name (or any
  // other concrete value) interpolated into the shell-command text, since an
  // angle name is only required to be a non-empty string and could otherwise
  // carry shell metacharacters into a copy-pasted command.
  assert.match(suffix, /--run <reviewed head sha>/);
  assert.match(suffix, /--head-sha <reviewed head sha>/);
  assert.match(suffix, /--angles <your assigned angles, comma-separated>/);
  assert.match(suffix, /--completed-angles <angles you finished>/);
  assert.match(suffix, /--model-turns <model turns you used>/);
  assert.match(suffix, /--tool-calls <tool calls you used>/);
  assert.match(suffix, /--findings-dir </);
  assert.doesNotMatch(suffix, /--angles "dry,kiss"/);
  // #2241: the escape-hatch invocation goes through the dev-loops-run launcher,
  // never a bare `node scripts/…` path (bare node is not portable to a consumer
  // plugin install that ships no scripts/ tree).
  assert.match(suffix, /dev-loops-run scripts\/github\/emit-reviewer-blocked\.mjs/);
  assert.doesNotMatch(suffix, /node scripts\/github\/emit-reviewer-blocked\.mjs/);
});

test("buildAngleNamingSuffix carries any unit-scoped required read", () => {
  const suffix = buildAngleNamingSuffix({ name: "design-simplicity", angles: ["dry", "kiss"] }, "pre-approval-gate-group-design-simplicity",
    [{ kind: "scoped-evidence", path: "/w/tmp/x.briefing-docs-only.txt", sha256: "f".repeat(64), bytes: 12, required: true }]);
  assert.ok(suffix.includes("/w/tmp/x.briefing-docs-only.txt") && suffix.includes("f".repeat(64)));
  assert.doesNotMatch(suffix, /resolveReviewerRole/);
});

test("emitter: the pinned template carries the merged-config resolved prompt of every covered angle as a keyed section", async () => {
  await withTmpDir(async (tmpDir) => {
    await writeFile(path.join(tmpDir, ".devloops"), "version: 1\ngates:\n  preApproval:\n    angles:\n      - name: kiss\n        persona: review\n        prompt: CUSTOM-KISS-PROMPT from the repo layer\n", "utf8");
    await seedBundle(tmpDir);
    const result = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA], { cwd: tmpDir });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const payload = JSON.parse(result.stdout);
    const { config } = await loadDevLoopConfig({ repoRoot: tmpDir });
    assert.equal(resolveReviewerRole(config, "kiss").prompt, "CUSTOM-KISS-PROMPT from the repo layer");
    for (const unit of payload.units) {
      assert.equal("angleInstructions" in unit.workOrder, false);
      const angleText = await unitAngleText(unit);
      for (const angle of unit.angles) {
        const role = resolveReviewerRole(config, angle);
        assert.ok(angleText.includes(`### Angle: ${angle} (persona: ${role.persona})\n${role.prompt}`), `${angle} prompt sits in the pinned template`);
      }
    }
  });
});

test("emitter: an angle with no resolvable prompt refuses (exit 1) naming the angle, and leaves no emit-plan", async () => {
  await withTmpDir(async (tmpDir) => {
    const contextDir = await seedBundle(tmpDir, { fanout: { groups: [{ name: "no-such-angle", angles: ["no-such-angle"] }, ...FANOUT.groups] } });
    const result = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA], { cwd: tmpDir });
    assert.equal(result.status, 1, result.stderr || result.stdout);
    assert.match(result.stdout, /no-such-angle/);
    assert.match(result.stdout, /no resolvable prompt/);
    await assert.rejects(() => readFile(path.join(contextDir, `${GATE}-${HEAD_SHA}.emit-plan.json`), "utf8"), { code: "ENOENT" });
  });
});

test("emitter: refuses a composed prompt over the work-order ceiling or carrying inline diff text", async () => {
  for (const [label, prefix, pattern] of [
    ["ceiling", `${PREFIX_BYTES}${"x".repeat(REVIEWER_WORK_ORDER_MAX_BYTES)}\n`, /REVIEWER_WORK_ORDER_MAX_BYTES|ceiling/],
    ["inline diff", `${PREFIX_BYTES}diff --git a/x b/x\n`, /inline diff/],
  ]) {
    await withTmpDir(async (tmpDir) => {
      const contextDir = await seedBundle(tmpDir);
      await writeFile(path.join(contextDir, `${GATE}-${HEAD_SHA}.briefing-prefix.txt`), prefix, "utf8");
      const result = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA], { cwd: tmpDir });
      assert.equal(result.status, 1, `${label}: ${result.stderr || result.stdout}`);
      assert.match(result.stdout, pattern);
      await assert.rejects(() => readFile(path.join(contextDir, `${GATE}-${HEAD_SHA}.emit-plan.json`), "utf8"), { code: "ENOENT" });
    });
  }
});

test("emitter: an oversized consumer-configured angle prompt stays in the pinned template and out of the composed prompt", async () => {
  await withTmpDir(async (tmpDir) => {
    await writeFile(path.join(tmpDir, ".devloops"), `version: 1\ngates:\n  preApproval:\n    angles:\n      - name: kiss\n        persona: review\n        prompt: ${"k".repeat(REVIEWER_WORK_ORDER_MAX_BYTES)}\n`, "utf8");
    await seedBundle(tmpDir);
    const result = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA], { cwd: tmpDir });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    for (const unit of JSON.parse(result.stdout).units) assert.ok(Buffer.byteLength(await readFile(unit.promptPath, "utf8")) < REVIEWER_WORK_ORDER_MAX_BYTES, unit.scope);
  });
});

function fileBlock(file, added, deleted = 0) {
  const body = [...Array.from({ length: added }, (_, i) => `+add ${i}`), ...Array.from({ length: deleted }, (_, i) => `-del ${i}`)];
  return [`diff --git a/${file} b/${file}`, `--- a/${file}`, `+++ b/${file}`, `@@ -1,${deleted} +1,${added} @@`, ...body].join("\n");
}

test("each unit's budget scales with the filtered diff it reads; a docs-only unit counts doc-file blocks, not code blocks", async () => {
  await withTmpDir(async (tmpDir) => {
    // One doc block (2 lines) and five code blocks (4 lines each).
    const diff = [fileBlock("README.md", 2), ...[1, 2, 3, 4, 5].map((n) => fileBlock(`src/f${n}.js`, 3, 1))].join("\n");
    await writeFile(path.join(tmpDir, "filtered.diff"), `${diff}\n`, "utf8");
    await seedBundle(tmpDir, {
      artifactExtra: {
        requiredReads: [{ kind: "diff", path: "filtered.diff", sha256: createHash("sha256").update(`${diff}\n`).digest("hex"), bytes: Buffer.byteLength(`${diff}\n`), required: true }],
        angleScopes: { "contradiction-lens": "docs-only" },
      },
    });
    const result = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA], { cwd: tmpDir });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const units = JSON.parse(result.stdout).units;
    const docsUnit = units.find((unit) => unit.angles.includes("contradiction-lens"));
    const fullUnit = units.find((unit) => unit.angles.includes("dry"));
    assert.deepEqual(docsUnit.budgetBasis, { scope: "docs-only", files: 1, changedLines: 2 });
    assert.deepEqual([docsUnit.budget.maxToolCalls, docsUnit.budget.maxModelTurns], [51, 46]);
    assert.deepEqual(fullUnit.budgetBasis, { scope: "full", files: 6, changedLines: 22 });
    assert.deepEqual([fullUnit.budget.maxToolCalls, fullUnit.budget.maxModelTurns], [52, 47]);
    assert.deepEqual(fullUnit.workOrder.executionRules.budget, fullUnit.budget);
    const suffix = await readFile(path.join(tmpDir, "tmp", "gate-context", "o-r", "pr-7", `${GATE}-${HEAD_SHA}.angle-suffix-${fullUnit.scope}.txt`), "utf8");
    assert.match(suffix, /Budget: 47 model turns, 52 tool calls/);
  });
});

test("a thin briefing (scope.diffSource none) gives every unit the floor budget", async () => {
  await withTmpDir(async (tmpDir) => {
    await seedBundle(tmpDir, { artifactExtra: { scope: { diffSource: "none" } } });
    const result = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA], { cwd: tmpDir });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    for (const unit of JSON.parse(result.stdout).units) {
      assert.deepEqual([unit.budget.maxToolCalls, unit.budget.maxModelTurns], [50, 45]);
      assert.equal(unit.budgetBasis.scope, "none");
    }
  });
});

test("an unreadable listed diff read exits 2 and leaves no emit plan", async () => {
  await withTmpDir(async (tmpDir) => {
    const contextDir = await seedBundle(tmpDir, {
      artifactExtra: { requiredReads: [{ kind: "diff", path: "missing.diff", sha256: "0".repeat(64), bytes: 1, required: true }] },
    });
    const result = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA], { cwd: tmpDir });
    assert.equal(result.status, 2, result.stderr || result.stdout);
    await assert.rejects(() => readFile(path.join(contextDir, `${GATE}-${HEAD_SHA}.emit-plan.json`), "utf8"), { code: "ENOENT" });
  });
});

test("unitBudgetBasis counts an unparsed-path block in a docs-only unit", () => {
  const basis = unitBudgetBasis({ angleScopes: { a: "docs-only" } }, ["a"], [
    { path: null, header: "", hunks: ["@@ -0,0 +1,1 @@\n+x"] },
    { path: "src/x.js", header: "", hunks: ["@@ -0,0 +1,1 @@\n+y"] },
  ]);
  assert.deepEqual(basis, { scope: "docs-only", files: 1, changedLines: 1 });
});

test("unitBudgetBasis counts every block when a unit mixes a docs-only angle with a full-scope angle", () => {
  const basis = unitBudgetBasis({ angleScopes: { a: "docs-only", b: "full" } }, ["a", "b"], [
    { path: "docs/x.md", header: "", hunks: ["@@ -0,0 +1,1 @@\n+x"] },
    { path: "src/x.js", header: "", hunks: ["@@ -0,0 +1,1 @@\n+y"] },
  ]);
  assert.deepEqual(basis, { scope: "full", files: 2, changedLines: 2 });
});

test("buildAngleNamingSuffix prints a scaled unit's computed budget, never the floor constants", () => {
  const suffix = buildAngleNamingSuffix({ name: "coverage", angles: ["coverage"] }, "pre-approval-gate-coverage", [], { maxModelTurns: 70, maxToolCalls: 75, maxAngles: 5 });
  assert.match(suffix, /Budget: 70 model turns, 75 tool calls/);
  assert.doesNotMatch(suffix, /\b45 model turns|\b50 tool calls/);
});

// Issue 2511: a carried angle in a mixed grouped unit is stripped before
// emission. The unit stays one dispatch unit; its work order briefs only the
// uncarried angle and the carried angle is never briefed again.
test("--pending emits a mixed unit's work order without the carried angle (issue 2511)", async () => {
  await withTmpDir(async (tmpDir) => {
    const config = { version: 1, gates: { fanout: { groups: [{ name: "design-simplicity", angles: ["dry", "kiss"] }] } } };
    const fanout = resolveFanoutDispatch(config, mapGateToConfigKey(GATE), ["dry", "kiss"], { carriedAngles: ["dry"] });
    await seedBundle(tmpDir, { fanout });
    const result = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA, "--pending"], { cwd: tmpDir });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const { units } = JSON.parse(result.stdout);
    assert.equal(units.length, 1, "dispatch units");
    assert.deepEqual(units[0].angles, ["kiss"]);
    const suffix = await readFile(path.join(tmpDir, "tmp", "gate-context", "o-r", "pr-7", `${GATE}-${HEAD_SHA}.angle-suffix-${units[0].scope}.txt`), "utf8");
    assert.match(suffix, /kiss/);
    assert.doesNotMatch(suffix, /\bdry\b/);
  });
});

test("listPriorFindingsLogHeads names the lexically first file when several sealed prior logs are hand-edited (AC2)", async () => {
  await withTmpDir(async (repoRoot) => {
    const findingsDir = path.join(repoRoot, "tmp", "gate-findings", "o-r", "pr-7");
    await mkdir(findingsDir, { recursive: true });
    for (const ch of ["c", "b"]) {
      const sha = ch.repeat(40);
      const file = path.join(findingsDir, `${GATE}-${sha}.json`);
      const log = { headSha: sha, gate: GATE, repo: REPO, pr: Number(PR), verdict: "clean" };
      await writeSealed(file, JSON.stringify(log));
      await writeFile(file, JSON.stringify({ ...log, verdict: "findings_present" }), "utf8");
    }
    await assert.rejects(
      () => listPriorFindingsLogHeads({ repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, tmpRoot: path.join(repoRoot, "tmp") }),
      (err) => err.code === OUT_OF_BAND_WRITE && err.file.endsWith(`${GATE}-${"b".repeat(40)}.json`),
    );
  });
});

test("operator focus: the round renders in every reviewer unit prompt and is pinned; absent focus leaves bytes unchanged (GATE-EXEC-OPERATOR-FOCUS)", async () => {
  await withTmpDir(async (tmpDir) => {
    await seedBundle(tmpDir);
    const base = ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA];
    const plain = await runEmitInProcess(base, { cwd: tmpDir });
    assert.equal(plain.status, 0, plain.stderr);
    const plainUnit = JSON.parse(plain.stdout).units[0];
    const plainText = await readFile(plainUnit.promptPath, "utf8");
    assert.ok(!plainText.includes("Operator focus") && !("operatorFocus" in plainUnit.workOrder) && !("operatorFocusDigest" in plainUnit.workOrder));

    const focusFile = path.join(tmpDir, "focus.json");
    await writeFile(focusFile, JSON.stringify({ round: "Round 8: no churn on docs lows" }));
    const focused = await runEmitInProcess([...base, "--operator-focus-file", focusFile], { cwd: tmpDir });
    assert.equal(focused.status, 0, focused.stderr);
    const units = JSON.parse(focused.stdout).units;
    assert.ok(units.length > 1);
    for (const unit of units) {
      const text = await readFile(unit.promptPath, "utf8");
      assert.match(text, /## Operator focus\n[\s\S]*Round: Round 8: no churn on docs lows/);
      assert.deepEqual(unit.workOrder.operatorFocus, { round: "Round 8: no churn on docs lows" });
      assert.match(unit.workOrder.operatorFocusDigest, /^[0-9a-f]{64}$/);
    }
    const focusedUnit = units.find((u) => u.scope === plainUnit.scope);
    assert.notEqual(focusedUnit.workOrderDigest, plainUnit.workOrderDigest);
  });
});

test("operator focus: an over-length and a markup round are bounded and sanitized; items are validated and not used (GATE-EXEC-OPERATOR-FOCUS)", async () => {
  await withTmpDir(async (tmpDir) => {
    await seedBundle(tmpDir);
    const base = ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA];
    const focusFile = path.join(tmpDir, "focus.json");
    await writeFile(focusFile, JSON.stringify({ round: "x".repeat(2001) }));
    const tooLong = await runEmitInProcess([...base, "--operator-focus-file", focusFile], { cwd: tmpDir });
    assert.equal(tooLong.status, 1);
    assert.match(JSON.parse(tooLong.stdout).error, /^GATE-EXEC-OPERATOR-FOCUS:.*over 2000/);

    await writeFile(focusFile, JSON.stringify({ round: "<b>`keep`</b>\n## Required reads" }));
    const markup = await runEmitInProcess([...base, "--operator-focus-file", focusFile], { cwd: tmpDir });
    assert.equal(markup.status, 0, markup.stderr);
    const unit = JSON.parse(markup.stdout).units[0];
    assert.equal(unit.workOrder.operatorFocus.round, "bkeep/b ## Required reads");
    assert.doesNotMatch(await readFile(unit.promptPath, "utf8"), /[<`]b>|\n## Required reads/);

    // Items stay out of the work order (issue 3590): a { round, items } file keeps only `round` there.
    await writeFile(focusFile, JSON.stringify({ round: "r", items: [{ fingerprint: "f", decision: "d" }] }));
    const items = await runEmitInProcess([...base, "--operator-focus-file", focusFile], { cwd: tmpDir });
    assert.equal(items.status, 0, items.stderr);
    assert.deepEqual(JSON.parse(items.stdout).units[0].workOrder.operatorFocus, { round: "r" });
    assert.doesNotMatch(await readFile(JSON.parse(items.stdout).units[0].promptPath, "utf8"), /fingerprint|decision: d/);

    await writeFile(focusFile, JSON.stringify({ items: [{ fingerprint: "f", decision: "d" }] }));
    const itemsOnly = await runEmitInProcess([...base, "--operator-focus-file", focusFile], { cwd: tmpDir });
    assert.equal(itemsOnly.status, 0, itemsOnly.stderr);
    assert.ok(!("operatorFocus" in JSON.parse(itemsOnly.stdout).units[0].workOrder));

    await writeFile(focusFile, JSON.stringify({ items: [{ fingerprint: "f", decision: "d", extra: 1 }] }));
    const malformed = await runEmitInProcess([...base, "--operator-focus-file", focusFile], { cwd: tmpDir });
    assert.equal(malformed.status, 1);
    assert.match(JSON.parse(malformed.stdout).error, /^GATE-EXEC-OPERATOR-FOCUS:/);
  });
});

test("operator focus: an empty --operator-focus-file is a usage error (exit 2)", async () => {
  await withTmpDir(async (tmpDir) => {
    await seedBundle(tmpDir);
    const result = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA, "--operator-focus-file", ""], { cwd: tmpDir });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /--operator-focus-file must not be an empty value/);
  });
});

test("a PR-body-only edit re-runs only the body-reading unit and the round-1 ledger is kept as a retained round", async () => {
  await withTmpDir(async (repoRoot) => {
    const gate = "draft_gate";
    const angles = ["scope", "determinism", "holistic", "pr-description"];
    await writeFile(path.join(repoRoot, ".devloops"), JSON.stringify({ version: 1, gates: { fanout: { groups: [
      { name: "process", angles: ["scope", "pr-description"] },
      { name: "design-input", angles: ["determinism", "holistic"] },
    ] } } }), "utf8");
    const { config, errors } = await loadDevLoopConfig({ repoRoot });
    assert.deepEqual(errors, []);
    const tmpRoot = path.join(repoRoot, "tmp");
    const id = { repo: REPO, pr: Number(PR), gate, headSha: HEAD_SHA };
    const build = async (prBody) => {
      const completedAngles = await readCompletedAnglesForHead({ ...id, tmpRoot: "tmp", prBodySha256: createHash("sha256").update(renderPrBodyRead(prBody)).digest("hex") }, { repoRoot, config });
      const options = parseWriteGateContextCliArgs(["--repo", REPO, "--pr", PR, "--gate", gate, "--head-sha", HEAD_SHA, "--angles", JSON.stringify(angles), "--pr-body", prBody]);
      return writeGateContext({ ...options, config, fanoutDispatch: resolveFanoutDispatch(config, "draft", angles, { completedAngles }) }, { repoRoot });
    };
    const emit = async (pending) => {
      const out = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", gate, "--head-sha", HEAD_SHA, ...(pending ? ["--pending"] : [])], { cwd: repoRoot });
      assert.equal(out.status, 0, out.stderr || out.stdout);
      return JSON.parse(out.stdout);
    };
    const findingsDir = buildGateReviewsDir({ ...id, tmpRoot });
    const emitPlan = buildGateEmitPlanPath({ ...id, tmpRoot });
    const review = async (units, prefixHash) => {
      await mkdir(findingsDir, { recursive: true });
      for (const unit of units) {
        await writeFile(path.join(tmpRoot, `${CHECKPOINT_SENTINEL_PREFIX}${unit.scope}-${HEAD_SHA}.json`), JSON.stringify({ scope: unit.scope, prefixHash }), "utf8");
        const pulled = await runPullCli(unit, { cwd: repoRoot });
        assert.equal(pulled.status, 0, pulled.stdout + pulled.stderr);
        for (const angle of unit.angles) await writeFile(path.join(findingsDir, `${angle}.json`), await reviewArtifact(emitPlan, angle), "utf8");
      }
    };
    const closeRound = async () => {
      const fanin = await consolidateGateFanin({ findingsDir, repoRoot, tmpRoot, gate, headSha: HEAD_SHA, emitPlan, expectedDispatchUnits: JSON.parse(await readFile(emitPlan, "utf8")).units.length, resolvedAngles: angles });
      assert.equal(fanin.overallVerdict, "clean", JSON.stringify(fanin));
      return writeGateFindingsLog({ ...id, verdict: "clean", findings: "[]", executionMode: "fanout_fanin", tmpRoot }, { repoRoot });
    };

    const first = await build("Original");
    await review((await emit(false)).units, first.prefixHash);
    await closeRound();

    const second = await build("Edited");
    assert.equal(second.prefixHash, first.prefixHash);
    const pending = await emit(true);
    assert.deepEqual(pending.units.map((unit) => unit.angles), [["scope", "pr-description"]]);
    await review(pending.units, first.prefixHash);
    const written = await closeRound();
    assert.deepEqual(written.log.provenance.perAngle.map((entry) => entry.angle).sort(), [...angles].sort());
    assert.ok((await readdir(path.dirname(written.path ?? buildGateFaninLedgerPath({ ...id, tmpRoot })))).some((name) => name === `${gate}-${HEAD_SHA}.round-1.json`));
  });
});

test("a pending emit marks no unit resumed for another head or gate, a malformed prior plan or a partly completed unit, and survives a refused run", async () => {
  await withTmpDir(async (repoRoot) => {
    const gate = "draft_gate";
    const angles = ["srp", "soc", "ocp", "lsp", "isp", "pr-description"];
    await writeFile(path.join(repoRoot, ".devloops"), JSON.stringify({ version: 1, gates: { fanout: { groups: [{ name: "design-solid", angles }], maxAnglesPerGroup: 6 } } }), "utf8");
    const { config, errors } = await loadDevLoopConfig({ repoRoot });
    assert.deepEqual(errors, []);
    const tmpRoot = path.join(repoRoot, "tmp");
    const id = { repo: REPO, pr: Number(PR), gate, headSha: HEAD_SHA };
    const planPath = buildGateEmitPlanPath({ ...id, tmpRoot });
    const findingsDir = buildGateReviewsDir({ ...id, tmpRoot });
    const build = async (prBody) => {
      const completedAngles = await readCompletedAnglesForHead({ ...id, tmpRoot: "tmp", prBodySha256: createHash("sha256").update(renderPrBodyRead(prBody)).digest("hex") }, { repoRoot, config });
      const options = parseWriteGateContextCliArgs(["--repo", REPO, "--pr", PR, "--gate", gate, "--head-sha", HEAD_SHA, "--angles", JSON.stringify(angles), "--pr-body", prBody]);
      return writeGateContext({ ...options, config, fanoutDispatch: resolveFanoutDispatch(config, "draft", angles, { completedAngles, maxAnglesPerGroup: 6 }) }, { repoRoot });
    };
    const emitArgs = (extra = []) => ["--repo", REPO, "--pr", PR, "--gate", gate, "--head-sha", HEAD_SHA, ...extra];
    const emitPending = (extra = []) => runEmitInProcess(emitArgs(["--pending", ...extra]), { cwd: repoRoot });
    const readPlan = async () => JSON.parse(await readFile(planPath, "utf8"));
    const seedRound = async () => {
      await build("Original");
      const seeded = await runEmitInProcess(emitArgs(), { cwd: repoRoot });
      assert.equal(seeded.status, 0);
      // A delivered unit has a pull receipt and a result newer than it; an undelivered one is pending again.
      for (const unit of JSON.parse(seeded.stdout).units) assert.equal((await runPullCli(unit, { cwd: repoRoot })).status, 0);
      await mkdir(findingsDir, { recursive: true });
      for (const angle of angles) await writeFile(path.join(findingsDir, `${angle}.json`), await reviewArtifact(planPath, angle), "utf8");
      await build("Edited");
    };
    await seedRound();
    const full = await readPlan();
    const prior = JSON.stringify(full);
    const resumedOf = (plan) => plan.units.filter((unit) => unit.resumed === true);

    // A prior plan for another head or gate contributes no resumed unit.
    for (const foreign of [{ ...full, headSha: "f".repeat(40) }, { ...full, gate: "pre_approval_gate" }]) {
      await writeFile(planPath, JSON.stringify(foreign), "utf8");
      await rm(`${planPath}.prior`, { force: true });
      const out = await emitPending();
      assert.equal(out.status, 0, out.stderr || out.stdout);
      assert.deepEqual(resumedOf(await readPlan()), []);
    }
    // A malformed prior plan falls back to no resumed unit instead of aborting the emission.
    await writeFile(planPath, '{"gate":', "utf8");
    await rm(`${planPath}.prior`, { force: true });
    const malformed = await emitPending();
    assert.equal(malformed.status, 0, malformed.stderr || malformed.stdout);
    assert.deepEqual(resumedOf(await readPlan()), []);

    // A unit with one pending angle is re-emitted, never marked resumed.
    await writeFile(planPath, prior, "utf8");
    await rm(`${planPath}.prior`, { force: true });
    await rm(path.join(findingsDir, "srp.json"));
    await build("Edited");
    const partly = await emitPending();
    assert.equal(partly.status, 0, partly.stderr || partly.stdout);
    assert.ok(JSON.parse(partly.stdout).units.some((unit) => unit.angles.includes("srp")));
    assert.ok(!(await readPlan()).units.some((unit) => unit.resumed === true && unit.angles.includes("srp")));

    // A refused --pending run followed by a successful one keeps the resumed units.
    await rm(`${planPath}.prior`, { force: true });
    await writeFile(planPath, prior, "utf8");
    await writeFile(path.join(findingsDir, "srp.json"), await reviewArtifact(planPath, "srp"), "utf8");
    await rm(findingsDir, { recursive: true, force: true });
    await mkdir(findingsDir, { recursive: true });
    for (const angle of angles.filter((angle) => angle !== "pr-description")) await writeFile(path.join(findingsDir, `${angle}.json`), await reviewArtifact(planPath, angle), "utf8");
    await build("Edited again");
    const refused = await emitPending(["--operator-focus-file", path.join(repoRoot, "missing-focus.json")]);
    assert.notEqual(refused.status, 0);
    assert.equal(existsSync(planPath), false, "a refused run leaves no keyed plan");
    const retried = await emitPending();
    assert.equal(retried.status, 0, retried.stderr || retried.stdout);
    assert.ok(resumedOf(await readPlan()).length > 0, "the prior units survive the refused run");
  });
});

test("a pending emit keeps the prior plan's unit order when only the tail of a split group re-runs", async () => {
  await withTmpDir(async (repoRoot) => {
    const gate = "draft_gate";
    const angles = ["srp", "soc", "ocp", "lsp", "isp", "pr-description"];
    await writeFile(path.join(repoRoot, ".devloops"), JSON.stringify({ version: 1, gates: { fanout: { groups: [{ name: "design-solid", angles }], maxAnglesPerGroup: 6 } } }), "utf8");
    const { config, errors } = await loadDevLoopConfig({ repoRoot });
    assert.deepEqual(errors, []);
    const id = { repo: REPO, pr: Number(PR), gate, headSha: HEAD_SHA };
    const build = async (prBody) => {
      const completedAngles = await readCompletedAnglesForHead({ ...id, tmpRoot: "tmp", prBodySha256: createHash("sha256").update(renderPrBodyRead(prBody)).digest("hex") }, { repoRoot, config });
      const options = parseWriteGateContextCliArgs(["--repo", REPO, "--pr", PR, "--gate", gate, "--head-sha", HEAD_SHA, "--angles", JSON.stringify(angles), "--pr-body", prBody]);
      return writeGateContext({ ...options, config, fanoutDispatch: resolveFanoutDispatch(config, "draft", angles, { completedAngles, maxAnglesPerGroup: 6 }) }, { repoRoot });
    };
    const emit = async (pending) => {
      const out = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", gate, "--head-sha", HEAD_SHA, ...(pending ? ["--pending"] : [])], { cwd: repoRoot });
      assert.equal(out.status, 0, out.stderr || out.stdout);
      return JSON.parse(out.stdout);
    };
    await build("Original");
    const full = await emit(false);
    assert.equal(full.units.length, 2, "5 + 1 split");
    for (const unit of full.units) assert.equal((await runPullCli(unit, { cwd: repoRoot })).status, 0);
    const findingsDir =buildGateReviewsDir({ ...id, tmpRoot: path.join(repoRoot, "tmp") });
    await mkdir(findingsDir, { recursive: true });
    for (const angle of angles) await writeFile(path.join(findingsDir, `${angle}.json`), await reviewArtifact(buildGateEmitPlanPath({ ...id, tmpRoot: path.join(repoRoot, "tmp") }), angle), "utf8");
    await build("Edited");
    const pending = await emit(true);
    assert.deepEqual(pending.units.map((unit) => unit.angles), [["pr-description"]]);
    const plan = JSON.parse(await readFile(buildGateEmitPlanPath({ ...id, tmpRoot: path.join(repoRoot, "tmp") }), "utf8"));
    assert.deepEqual(plan.units.map((unit) => unit.scope), full.units.map((unit) => unit.scope), "the split siblings keep their order");
    assert.deepEqual(plan.units.map((unit) => unit.resumed === true), [true, false]);
  });
});

test("every successful emission, pending or not, refreshes the .prior sidecar with the persisted plan bytes", async () => {
  await withTmpDir(async (repoRoot) => {
    const gate = "draft_gate";
    const angles = ["srp", "soc", "pr-description"];
    await writeFile(path.join(repoRoot, ".devloops"), JSON.stringify({ version: 1, gates: { fanout: { groups: [{ name: "design-solid", angles }], maxAnglesPerGroup: 6 } } }), "utf8");
    const { config } = await loadDevLoopConfig({ repoRoot });
    const id = { repo: REPO, pr: Number(PR), gate, headSha: HEAD_SHA };
    const planPath = buildGateEmitPlanPath({ ...id, tmpRoot: path.join(repoRoot, "tmp") });
    const options = parseWriteGateContextCliArgs(["--repo", REPO, "--pr", PR, "--gate", gate, "--head-sha", HEAD_SHA, "--angles", JSON.stringify(angles), "--pr-body", "Body"]);
    await writeGateContext({ ...options, config, fanoutDispatch: resolveFanoutDispatch(config, "draft", angles, { maxAnglesPerGroup: 6 }) }, { repoRoot });
    const emitArgs = ["--repo", REPO, "--pr", PR, "--gate", gate, "--head-sha", HEAD_SHA];
    const full = await runEmitInProcess(emitArgs, { cwd: repoRoot });
    assert.equal(full.status, 0, full.stderr || full.stdout);
    assert.equal(await readFile(`${planPath}.prior`, "utf8"), await readFile(planPath, "utf8"), "a non-pending emission refreshes the sidecar");
    // A refused run removes the plan but leaves the latest sidecar for the next --pending run.
    const latest = await readFile(`${planPath}.prior`, "utf8");
    const refused = await runEmitInProcess([...emitArgs, "--operator-focus-file", path.join(repoRoot, "missing-focus.json")], { cwd: repoRoot });
    assert.notEqual(refused.status, 0);
    assert.equal(existsSync(planPath), false);
    assert.equal(await readFile(`${planPath}.prior`, "utf8"), latest);
  });
});

async function seedPendingEmitRound(repoRoot) {
  const gate = "draft_gate";
  const angles = ["srp", "soc", "pr-description"];
  await writeFile(path.join(repoRoot, ".devloops"), JSON.stringify({ version: 1, gates: { fanout: { groups: [{ name: "design-solid", angles }], maxAnglesPerGroup: 6 } } }), "utf8");
  const { config } = await loadDevLoopConfig({ repoRoot });
  const id = { repo: REPO, pr: Number(PR), gate, headSha: HEAD_SHA };
  const planPath = buildGateEmitPlanPath({ ...id, tmpRoot: path.join(repoRoot, "tmp") });
  const options = parseWriteGateContextCliArgs(["--repo", REPO, "--pr", PR, "--gate", gate, "--head-sha", HEAD_SHA, "--angles", JSON.stringify(angles), "--pr-body", "Body"]);
  await writeGateContext({ ...options, config, fanoutDispatch: resolveFanoutDispatch(config, "draft", angles, { maxAnglesPerGroup: 6 }) }, { repoRoot });
  const emitArgs = ["--repo", REPO, "--pr", PR, "--gate", gate, "--head-sha", HEAD_SHA];
  const full = await runEmitInProcess(emitArgs, { cwd: repoRoot });
  assert.equal(full.status, 0, full.stderr || full.stdout);
  return { planPath, emitArgs, gate };
}

test("a --pending emit refuses with exit 2 and keeps the prior keyed plan when the .prior sidecar cannot be written", async () => {
  await withTmpDir(async (repoRoot) => {
    const { planPath, emitArgs } = await seedPendingEmitRound(repoRoot);
    const before = await readFile(planPath, "utf8");
    // A directory at the sidecar path makes the backup write fail; the refusal precedes the removal of the keyed plan.
    await rm(`${planPath}.prior`, { force: true });
    await mkdir(`${planPath}.prior`);
    const refused = await runEmitInProcess([...emitArgs, "--pending"], { cwd: repoRoot });
    assert.equal(refused.status, 2, refused.stderr || refused.stdout);
    assert.equal(await readFile(planPath, "utf8"), before, "the keyed plan survives the refused run");
  });
});

test("a --pending emit tolerates a prior plan whose units hold non-objects and marks no unit resumed", async () => {
  await withTmpDir(async (repoRoot) => {
    const { planPath, emitArgs, gate } = await seedPendingEmitRound(repoRoot);
    await writeFile(planPath, JSON.stringify({ gate, headSha: HEAD_SHA, units: [null, 7, "x"] }), "utf8");
    await rm(`${planPath}.prior`, { force: true });
    const out = await runEmitInProcess([...emitArgs, "--pending"], { cwd: repoRoot });
    assert.equal(out.status, 0, out.stderr || out.stdout);
    const plan = JSON.parse(await readFile(planPath, "utf8"));
    assert.ok(plan.units.length > 0 && plan.units.every((unit) => unit !== null && typeof unit === "object" && unit.resumed !== true));
  });
});

// The recorded reviewer-unit bound (fanout.unitBound; missing means 5) governs
// every split and pack decision, so a packed unit above 5 angles survives the
// emitter and the emit-plan tail check.
test("expandDispatchUnits: a recorded bound of 10 keeps a 7-angle group whole and splits 11 angles into 10 + 1", () => {
  const configured = new Set(["backend"]);
  const seven = ["a", "b", "c", "d", "e", "f", "g"];
  assert.deepEqual(expandDispatchUnits([{ name: "backend", angles: seven }], configured, 10), [{ name: "backend", angles: seven, group: "backend" }]);
  const eleven = [...seven, "h", "i", "j", "k"];
  assert.deepEqual(expandDispatchUnits([{ name: "backend", angles: eleven }], configured, 10).map((u) => u.angles.length), [10, 1]);
  assert.deepEqual(expandDispatchUnits([{ name: "backend", angles: seven }], configured, undefined).map((u) => u.angles.length), [5, 2]);
  assert.deepEqual(expandDispatchUnits([{ name: "backend", angles: seven }], configured, 0).map((u) => u.angles.length), [5, 2]);
  assert.deepEqual(expandDispatchUnits([{ name: "backend", angles: eleven }], configured, 99).map((u) => u.angles.length), [10, 1]);
});

test("packDispatchUnits: the recorded bound sets bin capacity, a missing bound means 5, and base units are never split", () => {
  const unit = (name, count) => ({ name, angles: Array.from({ length: count }, (_, i) => `${name}${i}`) });
  const six = [unit("x", 6), unit("y", 6), unit("z", 6)];
  assert.equal(packDispatchUnits(six, 3, 10).length, 3);
  assert.equal(packDispatchUnits(six, 2, 10), null);
  assert.equal(packDispatchUnits(six, 3), null, "a 6-angle base unit does not fit the default bound of 5");
  const elevenAngles = [unit("p", 6), unit("q", 5)];
  const packed = packDispatchUnits([...elevenAngles], 2, 10);
  assert.equal(packed.length, 2);
  assert.deepEqual(packed.flatMap((u) => u.angles).sort(), elevenAngles.flatMap((u) => u.angles).sort());
  const fits = packDispatchUnits([unit("p", 4), unit("q", 6)], 1, 10);
  assert.equal(fits.length, 1);
  assert.equal(fits[0].angles.length, 10);
  assert.equal(packDispatchUnits([unit("p", 4), unit("q", 6)], 1), null);
});

const BOUND_ANGLES = ["srp", "soc", "ocp", "lsp", "isp", "dip", "docs", "kiss", "correctness-final", "deep", "determinism"];

// Writes a real context whose one configured group holds `groupAngles`, then
// stamps the recorded bound on the artifact's fanout plan like the producer.
async function seedBoundBundle(repoRoot, groupAngles, unitBound, extraAngles = []) {
  const angles = [...groupAngles, ...extraAngles];
  await writeFile(path.join(repoRoot, ".devloops"), JSON.stringify({ version: 1, gates: {
    preApproval: { angles: [{ name: "holistic", enabled: false }] },
    fanout: { groups: [{ name: "design-solid", angles: groupAngles }], maxAnglesPerGroup: 6 },
  } }));
  const { config, errors } = await loadDevLoopConfig({ repoRoot });
  assert.deepEqual(errors, []);
  const fanout = resolveFanoutDispatch(config, mapGateToConfigKey(GATE), angles, {});
  const options = parseWriteGateContextCliArgs(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA, "--angles", JSON.stringify(angles)]);
  await writeGateContext({ ...options, config, fanoutDispatch: unitBound === undefined ? fanout : { ...fanout, unitBound } }, { repoRoot });
  return fanout;
}

test("the producer records the default unit bound of 5 on the context fanout plan", async () => {
  await withTmpDir(async (repoRoot) => {
    const fanout = await seedBoundBundle(repoRoot, BOUND_ANGLES.slice(0, 6), undefined, ["pr-checklist"]);
    assert.equal(fanout.unitBound, 5);
    const artifactPath = path.join(repoRoot, "tmp", "gate-context", "o-r", "pr-7", `${GATE}-${HEAD_SHA}.json`);
    assert.equal(JSON.parse(await readFile(artifactPath, "utf8")).fanout.unitBound, 5);
  });
});

test("main(): a recorded bound of 10 emits the same packed unit membership and provenance under pi, claude and codex with the unchanged maxConcurrent", async () => {
  await withTmpDir(async (repoRoot) => {
    const groupAngles = BOUND_ANGLES.slice(0, 6);
    await seedBoundBundle(repoRoot, groupAngles, 10, ["pr-checklist"]);
    const harnessEnvs = {
      pi: {},
      claude: { CLAUDECODE: "1" },
      codex: { CODEX_THREAD_ID: "thread-1" },
    };
    for (const [harness, extra] of Object.entries(harnessEnvs)) {
      const env = { ...process.env };
      delete env.CLAUDECODE;
      delete env.CODEX_THREAD_ID;
      const emitted = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA], { cwd: repoRoot, env: { ...env, ...extra } });
      assert.equal(emitted.status, 0, `${harness}: ${emitted.stderr || emitted.stdout}`);
      const payload = JSON.parse(emitted.stdout);
      assert.equal(payload.unitBound, 10, harness);
      assert.deepEqual(payload.units.map((unit) => unit.angles), [groupAngles, ["pr-checklist"]], harness);
      assert.deepEqual(payload.units.map((unit) => unit.group), ["design-solid", null], harness);
      assert.equal(payload.maxConcurrent, 5, harness);
    }
  });
});

test("main(): a recorded bound of 10 emits a 6-angle packed unit whole with the per-angle budget step, and fan-in accepts one shared reviewer", async () => {
  await withTmpDir(async (repoRoot) => {
    const groupAngles = BOUND_ANGLES.slice(0, 6);
    await seedBoundBundle(repoRoot, groupAngles, 10, ["pr-checklist"]);
    const emitted = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA], { cwd: repoRoot });
    assert.equal(emitted.status, 0, emitted.stderr || emitted.stdout);
    const payload = JSON.parse(emitted.stdout);
    assert.equal(payload.unitBound, 10);
    assert.equal(payload.count, 2);
    assert.deepEqual(payload.units.map((unit) => unit.angles), [groupAngles, ["pr-checklist"]]);
    assert.deepEqual(payload.units.map((unit) => unit.group), ["design-solid", null]);
    // Floor 45/50 plus 9 turns and 10 calls for the one angle above 5; the one-angle unit keeps the floor.
    assert.deepEqual([payload.units[0].budget.maxModelTurns, payload.units[0].budget.maxToolCalls], [54, 60]);
    // maxAngles is the round's resolved bound on every unit.
    assert.deepEqual(payload.units[1].budget, { ...REVIEWER_UNIT_BUDGET, maxAngles: 10 });
    assert.equal(payload.units[0].workOrder.executionRules.budget.maxToolCalls, 60);
    const tmpRoot = path.join(repoRoot, "tmp");
    const emitPlan = buildGateEmitPlanPath({ repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, tmpRoot });
    assert.deepEqual(JSON.parse(await readFile(emitPlan, "utf8")), payload);
    const perAngle = payload.units.flatMap((unit, index) => unit.angles.map((angle) => ({ angle, reviewer: `review-${index}`, ...(unit.group === null ? {} : { group: unit.group }) })));
    const provenance = { distinctReviewers: 2, perAngle };
    assert.equal(countFreshDispatchUnits(perAngle), 2, "six angles under one shared reviewer count as one unit");
    const writeOptions = { repo: REPO, pr: Number(PR), gate: GATE, headSha: HEAD_SHA, verdict: "clean", findings: "[]", provenance: JSON.stringify(provenance), tmpRoot };
    const written = await writeWithFaninProvenance(writeOptions, { repoRoot });
    assert.equal(written.log.provenance.unitBound, 10);
    assert.deepEqual(written.log.provenance.dispatchUnits.map((unit) => unit.angles.length), [6, 1]);

    // AC3: a missing, duplicated, foreign or unreported angle fails the write and names the angle.
    const without = (angle) => ({ ...provenance, perAngle: perAngle.filter((entry) => entry.angle !== angle) });
    await assert.rejects(() => writeWithFaninProvenance({ ...writeOptions, provenance: JSON.stringify(without("dip")) }, { repoRoot }), /angle "dip"/);
    const foreign = { ...provenance, perAngle: [...perAngle, { angle: "zzz-foreign", reviewer: "review-0", group: "design-solid" }] };
    await assert.rejects(() => writeWithFaninProvenance({ ...writeOptions, provenance: JSON.stringify(foreign) }, { repoRoot }), /zzz-foreign/);
    const duplicated = { ...provenance, perAngle: [...perAngle, perAngle[0]] };
    await assert.rejects(() => writeWithFaninProvenance({ ...writeOptions, provenance: JSON.stringify(duplicated) }, { repoRoot }), /srp/);
  });
});

test("main(): a recorded bound of 10 emits an 11-angle group as 10 + 1 and the emit-plan tail rule reads the recorded bound", async () => {
  await withTmpDir(async (repoRoot) => {
    await seedBoundBundle(repoRoot, BOUND_ANGLES, 10);
    const emitted = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA], { cwd: repoRoot });
    assert.equal(emitted.status, 0, emitted.stderr || emitted.stdout);
    const payload = JSON.parse(emitted.stdout);
    assert.deepEqual(payload.units.map((unit) => unit.angles.length), [10, 1]);
    assert.deepEqual(payload.units.map((unit) => unit.group), ["design-solid", "design-solid"]);
    assert.deepEqual([payload.units[0].budget.maxModelTurns, payload.units[0].budget.maxToolCalls], [90, 100]);
    const emitPlan = buildGateEmitPlanPath({ repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, tmpRoot: path.join(repoRoot, "tmp") });
    const provenance = { distinctReviewers: 2, perAngle: payload.units.flatMap((unit, index) => unit.angles.map((angle) => ({ angle, reviewer: `review-${index}`, group: unit.group }))) };
    const round = { repo: REPO, pr: Number(PR), gate: GATE, headSha: HEAD_SHA };
    await verifyEmitPlanProvenance(emitPlan, provenance, round, { repoRoot });
    const { unitBound, ...unrecorded } = payload;
    assert.equal(unitBound, 10);
    await writeFile(emitPlan, JSON.stringify(unrecorded));
    await assert.rejects(() => verifyEmitPlanProvenance(emitPlan, provenance, round, { repoRoot }), /preceding same-group full-cap split sibling/);
  });
});

test("main(): a missing recorded bound splits the same 6-angle group at 5 and records no unitBound in the plan", async () => {
  await withTmpDir(async (repoRoot) => {
    const groupAngles = BOUND_ANGLES.slice(0, 6);
    await seedBoundBundle(repoRoot, groupAngles, undefined);
    const artifactPath = path.join(repoRoot, "tmp", "gate-context", "o-r", "pr-7", `${GATE}-${HEAD_SHA}.json`);
    const artifact = JSON.parse(await readFile(artifactPath, "utf8"));
    delete artifact.fanout.unitBound;
    await writeFile(artifactPath, JSON.stringify(artifact));
    const emitted = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA], { cwd: repoRoot });
    assert.equal(emitted.status, 0, emitted.stderr || emitted.stdout);
    const payload = JSON.parse(emitted.stdout);
    assert.equal("unitBound" in payload, false);
    assert.deepEqual(payload.units.map((unit) => unit.angles.length), [5, 1]);
  });
});

test("buildAngleNamingSuffix names the Unit bound only above the default bound, and the template tells the reviewer to pass it to the blocked command", () => {
  const unit = { name: "design-simplicity", angles: ["dry", "kiss"] };
  assert.match(buildAngleNamingSuffix(unit, "pre-approval-gate-group-design-simplicity", [], REVIEWER_UNIT_BUDGET, null, 10), /Unit bound: 10/);
  assert.doesNotMatch(buildAngleNamingSuffix(unit, "pre-approval-gate-group-design-simplicity"), /Unit bound/);
  assert.match(REVIEW_TEMPLATE, /When your Unit context has a Unit bound line, add `--unit-bound <that unit bound>`/);
});

// #3166 AC1: a size-tier plan recorded in the gate-context artifact survives emit-fanout-dispatch on both gates as one unit and one scope.
const TIER_ANGLES = BOUND_ANGLES.slice(0, 7);
for (const gate of ["draft_gate", "pre_approval_gate"]) {
  test(`main(): a size-tier plan for ${gate} emits one packed unit with one dispatch scope and the resolved angle set`, async () => {
    await withTmpDir(async (repoRoot) => {
      await writeFile(path.join(repoRoot, ".devloops"), JSON.stringify({ version: 1,
        localImplementation: { lightMode: { enabled: false, maxFiles: 3, maxLines: 200 } },
        gates: { fanout: { sizeTiers: [{ maxWholeLogicLoc: 100, maxAnglesPerUnit: 10 }] } } }));
      const { config, errors } = await loadDevLoopConfig({ repoRoot });
      assert.deepEqual(errors, []);
      const fanout = resolveFanoutDispatch(config, mapGateToConfigKey(gate), TIER_ANGLES, { env: {}, sizeOutcome: { outcome: "pass", wholeLogicLoc: 30, tierLogicLoc: { t1: 0 } }, changedFiles: ["docs/guide.md", "test/a.test.mjs"] });
      assert.notEqual(fanout.sizeTier?.tier, null, "the tier applies");
      const options = parseWriteGateContextCliArgs(["--repo", REPO, "--pr", PR, "--gate", gate, "--head-sha", HEAD_SHA, "--angles", JSON.stringify(TIER_ANGLES)]);
      await writeGateContext({ ...options, config, fanoutDispatch: fanout }, { repoRoot });
      const emitted = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", gate, "--head-sha", HEAD_SHA], { cwd: repoRoot });
      assert.equal(emitted.status, 0, emitted.stderr || emitted.stdout);
      const payload = JSON.parse(emitted.stdout);
      assert.equal(payload.count, 1);
      assert.equal(payload.units.length, 1);
      assert.deepEqual([...payload.units[0].angles].sort(), [...TIER_ANGLES].sort());
      assert.equal(new Set(payload.units.map((unit) => unit.scope)).size, 1);
    });
  });
}

// issue 3784 slice pack: the shipped size tier packs this repo's resolved draft and pre-approval sets.
const PACK_REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const { config: PACK_CONFIG } = await loadDevLoopConfig({ repoRoot: PACK_REPO_ROOT });
const RISK_FILE = "scripts/loop/consolidate-fanin.mjs";
const packDiff = (files, lines, seam) => ({
  nameStatusOutput: files.map((file) => `M\t${file}\n`).join(""),
  diffOutput: files.map((file) => {
    const body = file.endsWith(".md") ? Array.from({ length: 3 }, (_, i) => `+Line ${i} of the guide.`) : [...(seam ? ['+spawnSync("git", ["status"]);'] : []), ...Array.from({ length: lines }, (_, i) => `+const v${i} = ${i} * 2;`)];
    return `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1,1 +1,${body.length} @@\n${body.join("\n")}\n`;
  }).join(""),
});
const packSize = (wholeLogicLoc) => ({ outcome: wholeLogicLoc > 400 ? "escalate" : "pass", wholeLogicLoc, tierLogicLoc: { t1: 0 } });
const packEnv = (harness) => {
  const env = { ...process.env };
  delete env.CLAUDECODE;
  delete env.CODEX_THREAD_ID;
  if (harness === "claude") env.CLAUDECODE = "1";
  if (harness === "codex") env.CODEX_THREAD_ID = "codex-thread-1";
  return env;
};
const packUnits = (plan) => expandDispatchUnits(plan.groups, new Set(), plan.unitBound);
async function packRound(config, key, { files = [RISK_FILE], lines = 30, seam = false, fullLabel = false, harness = "pi" } = {}) {
  const sizeOutcome = packSize(lines);
  const resolved = await resolveGateAnglesDynamic(config, key, { diff: packDiff(files, lines, seam), hasFullLabel: fullLabel, checkFloors: true, sizeOutcome, seamFirstRound: true });
  const angles = resolved.recommendedAngles ?? resolveGateAngles(config, key);
  const plan = resolveFanoutDispatch(config, key, angles, { env: packEnv(harness), harness, fullLabel, sizeOutcome, changedFiles: files });
  return { angles, plan };
}

for (const lines of [30, 900]) {
  test(`issue 3784: a default draft_gate on a ${lines}-line risk-path diff packs every resolved angle into 2 dispatch units of at most 10`, async () => {
    const { angles, plan } = await packRound(PACK_CONFIG, "draft", { lines });
    const units = packUnits(plan);
    assert.equal(units.length, 2);
    assert.ok(units.every((unit) => unit.angles.length <= 10));
    assert.deepEqual(units.flatMap((unit) => unit.angles).sort(), [...angles].sort());
    assert.equal(plan.sizeTier.tier.maxAnglesPerUnit, 10);
    assert.ok(angles.includes("dry"), "dry is a normal draft pool angle");
    assert.ok(!angles.includes("threat-model"), "no seam, no threat-model");
  });
}

test("issue 3784: a security-seam diff adds threat-model inside the packed draft units", async () => {
  const { angles, plan } = await packRound(PACK_CONFIG, "draft", { seam: true });
  assert.ok(angles.includes("threat-model"));
  assert.ok(packUnits(plan).some((unit) => unit.angles.includes("threat-model")));
  assert.ok(packUnits(plan).length <= 2);
});

test("issue 3784: a gate:full round resolves threat-model on a seam diff, records no applied tier and fits one wave, as does the full static pool", async () => {
  const { angles, plan } = await packRound(PACK_CONFIG, "draft", { fullLabel: true, seam: true });
  assert.ok(angles.includes("dry") && angles.includes("threat-model"));
  for (const roundPlan of [plan, resolveFanoutDispatch(PACK_CONFIG, "draft", [...resolveGateAngles(PACK_CONFIG, "draft"), "threat-model"], { env: packEnv("pi"), fullLabel: true, sizeOutcome: packSize(30), changedFiles: [RISK_FILE] })]) {
    assert.equal(roundPlan.sizeTier.tier, null);
    assert.deepEqual(roundPlan.sizeTier.reasons, ["gate_full_label"]);
    assert.equal(roundPlan.unitBound, 5);
    assert.equal(roundPlan.wavePlan.length, 1);
  }
});

for (const seam of [false, true]) {
  test(`issue 3784: pre_approval_gate dispatches its six angles${seam ? " plus threat-model" : ""} in one dispatch unit, with neither dry nor yagni`, async () => {
    const { angles, plan } = await packRound(PACK_CONFIG, "preApproval", { seam, files: [RISK_FILE, "docs/guide.md"] });
    const expected = ["docs", "pr-checklist", "holistic", "contradiction-lens", "acceptance-criteria", "renderer-security", ...(seam ? ["threat-model"] : [])];
    assert.deepEqual([...angles].sort(), expected.sort());
    assert.equal(packUnits(plan).length, 1);
    assert.deepEqual(packUnits(plan)[0].angles.slice().sort(), [...angles].sort());
  });
}

test("issue 3784: a logic-change fixture under this repo's dynamic.subtractive resolves dry at draft_gate and packs it into a unit", async () => {
  assert.equal(PACK_CONFIG.gates.draft.dynamic.subtractive, true);
  const { angles, plan } = await packRound(PACK_CONFIG, "draft", { lines: 60 });
  assert.ok(angles.includes("dry"));
  assert.ok(packUnits(plan).some((unit) => unit.angles.includes("dry")));
});

// A consumer with no gates.fanout keys and no angle entries inherits the shipped tier, pool and groups on every harness.
for (const harness of ["pi", "claude", "codex"]) {
  test(`issue 3784 (${harness}): a consumer config with no fanout keys packs the same memberships, resolves dry at draft_gate and neither dry nor yagni at pre_approval_gate`, async () => {
    await withTmpDir(async (consumerRoot) => {
      const { config, errors } = await loadDevLoopConfig({ repoRoot: consumerRoot });
      assert.deepEqual(errors, []);
      const draft = await packRound(config, "draft", { files: ["src/app.mjs"], harness });
      assert.ok(draft.angles.includes("dry"));
      assert.equal(draft.plan.unitBound, 10);
      assert.ok(packUnits(draft.plan).every((unit) => unit.angles.length <= 10));
      assert.deepEqual(packUnits(draft.plan).flatMap((unit) => unit.angles).sort(), [...draft.angles].sort());
      const reference = await packRound(config, "draft", { files: ["src/app.mjs"], harness: "pi" });
      assert.deepEqual(draft.plan.groups.map((g) => [...g.angles].sort()), reference.plan.groups.map((g) => [...g.angles].sort()), "the same memberships on every harness");
      const preApproval = await packRound(config, "preApproval", { files: ["src/app.mjs"], harness });
      assert.ok(!preApproval.angles.includes("dry") && !preApproval.angles.includes("yagni"));
      assert.equal(packUnits(preApproval.plan).length, 1);
    });
  });
}

test("issue 3784: a consumer whose angles resolve to two model tiers keeps existing grouping with mixed_model_base_unit", async () => {
  await withTmpDir(async (consumerRoot) => {
    await writeFile(path.join(consumerRoot, ".devloops"), JSON.stringify({ version: 1, models: { tiers: { low: { claude: "sonnet" }, high: { claude: "opus" } } }, gates: { draft: { angles: [{ name: "link-check", tier: "low" }] } } }));
    const { config, errors } = await loadDevLoopConfig({ repoRoot: consumerRoot });
    assert.deepEqual(errors, []);
    const plan = resolveFanoutDispatch(config, "draft", ["link-check", "config-drift"], { env: packEnv("claude"), harness: "claude", sizeOutcome: packSize(30), changedFiles: ["src/app.mjs"] });
    assert.deepEqual(plan.sizeTier.reasons, ["mixed_model_base_unit"]);
    assert.equal(plan.sizeTier.tier, null);
    assert.equal(plan.unitBound, 5);
  });
});

test("a multi-part filtered diff: the unit prompt lists every diff part with its size, in order, and the budget counts the whole diff", async () => {
  await withTmpDir(async (tmpDir) => {
    const hunk = (n) => `@@ -${n},40 +${n},40 @@\n${Array.from({ length: 40 }, (_, i) => `+${n}-${i}-${"x".repeat(120)}`).join("\n")}\n`;
    const diffOutput = Array.from({ length: 5 }, (_, f) => `diff --git a/src/f${f}.mjs b/src/f${f}.mjs\n--- a/src/f${f}.mjs\n+++ b/src/f${f}.mjs\n${[1, 1001, 2001, 3001, 4001, 5001].map(hunk).join("")}`).join("");
    const options = parseWriteGateContextCliArgs(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA, "--angles", JSON.stringify(["dry", "contradiction-lens"])]);
    const { config } = await loadDevLoopConfig({ repoRoot: tmpDir });
    options.config = config;
    options.fanoutDispatch = resolveFanoutDispatch(config, mapGateToConfigKey(GATE), ["dry", "contradiction-lens"], {});
    options.diffOutput = diffOutput;
    options.angleScopes = { "contradiction-lens": "changed-files" };
    const { artifact } = await writeGateContext(options, { repoRoot: tmpDir });
    const parts = artifact.requiredReads.filter((read) => read.kind === "diff");
    assert.ok(parts.length >= 2);
    const result = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA], { cwd: tmpDir });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const { units } = JSON.parse(result.stdout);
    assert.equal(units.length, 2, "a full-scope unit and a changed-files scoped unit");
    const unit = units.find((u) => u.angles.includes("dry"));
    assert.equal(unit.budgetBasis.files, 5);
    const prompt = await readFile(path.resolve(tmpDir, unit.promptPath), "utf8");
    const lines = parts.map((part) => renderRequiredReadLine(part, tmpDir));
    for (const line of lines) assert.ok(prompt.includes(line), line);
    const positions = lines.map((line) => prompt.indexOf(line));
    assert.deepEqual(positions, [...positions].sort((a, b) => a - b), "parts are listed in order");
    for (const u of units) {
      assert.deepEqual(u.workOrder.requiredReads.filter((read) => read.kind === "diff").map((read) => read.path), parts.map((part) => part.path), u.scope);
    }
  });
});

test("the unit prompt holds no optional-field procedure (the review role template carries it), under the work-order ceiling", async () => {
  await withTmpDir(async (tmpDir) => {
    await seedRealConfiguredGroupBundle(tmpDir);
    const result = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA], { cwd: tmpDir });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const [unit] = JSON.parse(result.stdout).units;
    const prompt = await readFile(path.resolve(tmpDir, unit.promptPath), "utf8");
    assert.ok(!prompt.includes("## Optional read fields"));
    const fields = buildSourceTemplate("review").text;
    for (const field of ["adjacentCode.files[]", "`path`", "`role`", "`bytes`", "`allPassed`", "suites[]", "raw-diff"]) {
      assert.ok(fields.includes(field), field);
    }
    assert.ok(unit.promptBytes < REVIEWER_WORK_ORDER_MAX_BYTES);
  });
});

// A finished reviewer's findings artifact for the sentinel scope used by the 3416 tests.
async function writeAngleArtifact(tmpDir, tmpRoot) {
  const dir = path.join(tmpDir, buildGateReviewsDir({ repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, tmpRoot }));
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "contradiction-lens.json"), JSON.stringify({ angle: "contradiction-lens", verdict: "clean", headSha: HEAD_SHA, findings: [] }), "utf8");
}

test("a relative --tmp-root still yields the root form of the dispatch pointer", async () => {
  await withTmpDir(async (raw) => {
    const tmpDir = await realpath(raw);
    await seedBundle(tmpDir);
    const result = await runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA, "--tmp-root", "tmp"], { cwd: tmpDir });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    for (const unit of JSON.parse(result.stdout).units) assert.match(unit.dispatchPrompt, new RegExp(`--repo-root ${tmpDir} scripts/github/pull-work-order.mjs`));
  });
});

test("issue 3416: with a distinct --tmp-root the sentinels under cwd/tmp still retire and the findings follow --tmp-root", async () => {
  await withTmpDir(async (tmpDir) => {
    await seedBundle(tmpDir);
    await cp(path.join(tmpDir, "tmp", "gate-context"), path.join(tmpDir, "other-tmp", "gate-context"), { recursive: true });
    const args = ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA, "--tmp-root", "other-tmp"];
    assert.equal((await runEmitInProcess(args, { cwd: tmpDir })).status, 0);
    const sentinel = path.join(tmpDir, "tmp", `${CHECKPOINT_SENTINEL_PREFIX}pre-approval-gate-contradiction-lens-${HEAD_SHA}.json`);
    await writeFile(sentinel, "{}", "utf8");
    await writeAngleArtifact(tmpDir, "other-tmp");
    const second = await runEmitInProcess(args, { cwd: tmpDir });
    assert.equal(second.status, 0, second.stderr || second.stdout);
    assert.equal(JSON.parse(second.stdout).retiredRound.findingsDirRetired, true);
    assert.equal(JSON.parse(second.stdout).retiredRound.dispatchPromptRecords.length, 3); // the records follow --tmp-root
    assert.equal(existsSync(sentinel), false);
  });
});

test("issue 3416: an exit-2 failure after the retirement still reports retiredRound on stderr", async () => {
  await withTmpDir(async (tmpDir) => {
    const contextDir = await seedBundle(tmpDir);
    const args = ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA];
    assert.equal((await runEmitInProcess(args, { cwd: tmpDir })).status, 0);
    // A directory where the angle-suffix file belongs makes the suffix write fail with exit 2 after the retirement.
    const suffixDir = path.join(contextDir, `${GATE}-${HEAD_SHA}.angle-suffix-pre-approval-gate-contradiction-lens.txt`);
    await rm(suffixDir, { force: true });
    await mkdir(suffixDir, { recursive: true });
    const second = await runEmitInProcess(args, { cwd: tmpDir });
    assert.equal(second.status, 2, second.stderr || second.stdout);
    assert.equal(JSON.parse(second.stderr.trim().split("\n").at(-1)).retiredRound.dispatchPromptRecords.length, 3);
  });
});

// `stopped`: tmp/ without write permission stops the first emission's retirement at the sentinel rename, and the next emission retires the whole round.
for (const stopped of [false, true]) test(`issue 3604: a posted round of PR-body act items retires its body-reading unit and the unit of the body item's angle, keeps the other units and the ledger as a retained round, and emits only the retired units${stopped ? ", also after a retirement stopped between two files" : ""}`, { skip: stopped && process.getuid?.() === 0 }, async () => {
  await withTmpDir(async (tmpDir) => {
    const oldBody = "a".repeat(64);
    const newBody = "b".repeat(64);
    const units = [{ name: "contradiction-lens", angles: ["contradiction-lens"] }, { name: "dry", angles: ["dry"] }, { name: "kiss", angles: ["kiss"] }];
    await seedBundle(tmpDir, { fanout: { groups: units, pendingGroups: units }, artifactExtra: { requiredReads: [{ kind: "pr-body", path: "tmp/pr-body.md", sha256: newBody }] } });
    const args = ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA];
    assert.equal((await runEmitInProcess(args, { cwd: tmpDir })).status, 0);
    // All units finished: a sentinel and a valid newer artifact each. The `contradiction-lens` unit reads the PR body, the `dry` and `kiss` units do not.
    const reviews = path.join(tmpDir, buildGateReviewsDir({ repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, tmpRoot: "tmp" }));
    await mkdir(reviews, { recursive: true });
    const sentinels = ["contradiction-lens", "dry", "kiss"].map((scope) => path.join(tmpDir, "tmp", `${CHECKPOINT_SENTINEL_PREFIX}pre-approval-gate-${scope}-${HEAD_SHA}.json`));
    for (const sentinel of sentinels) await writeFile(sentinel, "{}", "utf8");
    for (const angle of ["contradiction-lens", "dry", "kiss"]) await writeFile(path.join(reviews, `${angle}.json`), await reviewArtifact(buildGateEmitPlanPath({ repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, tmpRoot: path.join(tmpDir, "tmp") }), angle), "utf8");
    const log = path.join(tmpDir, buildLogPath({ repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, tmpRoot: "tmp" }));
    await mkdir(path.dirname(log), { recursive: true });
    await writeFile(log, JSON.stringify({ repo: REPO, pr: Number(PR), gate: GATE, headSha: HEAD_SHA, verdict: "findings_present", prBodySha256: oldBody, findings: [{ angle: "dry", severity: "medium", summary: "body", judgeDisposition: "act", remedyKind: "pr_body" }] }), "utf8");
    const record = path.join(tmpDir, "tmp", `checkpoint-dispatch-prompt-pre-approval-gate-dry-${HEAD_SHA}.json`);
    const addedFiles = [sentinels[1], path.join(reviews, "dry.json"), record];
    const before = await Promise.all(addedFiles.map((file) => readFile(file, "utf8")));
    if (stopped) {
      await mkdir(path.join(tmpDir, "tmp", "retired-gate-rounds", HEAD_SHA), { recursive: true });
      await chmod(path.join(tmpDir, "tmp"), 0o555);
      try {
        const partial = await runEmitInProcess(args, { cwd: tmpDir });
        assert.equal(partial.status, 2, partial.stderr || partial.stdout);
        assert.match(partial.stderr, /partial retirement/);
      } finally {
        await chmod(path.join(tmpDir, "tmp"), 0o755);
      }
      // A sentinel rewritten after the stop is a running reviewer: the emission refuses and moves nothing, also with no keyed plan.
      await rm(path.join(tmpDir, buildGateEmitPlanPath({ repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, tmpRoot: "tmp" })), { force: true });
      const later = new Date(Date.now() + 60_000);
      await utimes(sentinels[1], later, later);
      const running = await runEmitInProcess(args, { cwd: tmpDir });
      assert.equal(running.status, 1, running.stderr || running.stdout);
      assert.match(JSON.parse(running.stdout).error, /may still be running/);
      for (const file of [...sentinels, record]) assert.equal(existsSync(file), true);
      await utimes(sentinels[1], new Date(0), new Date(0));
      await utimes(path.join(tmpDir, "tmp", "retired-gate-rounds", HEAD_SHA, "round-1", "findings-artifacts", "dry.json"), later, later);
    }
    const second = await runEmitInProcess(args, { cwd: tmpDir });
    assert.equal(second.status, 0, second.stderr || second.stdout);
    const payload = JSON.parse(second.stdout);
    // A stopped retirement reruns every unit.
    assert.deepEqual(payload.units.map((unit) => unit.name), stopped ? ["contradiction-lens", "dry", "kiss"] : ["contradiction-lens", "dry"]);
    // The saved plan keeps the kept unit as a resumed entry so fan-in derives its provenance.
    const savedPlan = JSON.parse(await readFile(path.join(tmpDir, buildGateEmitPlanPath({ repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, tmpRoot: "tmp" })), "utf8"));
    assert.deepEqual(savedPlan.units.map((unit) => [unit.name, unit.resumed === true]), [["contradiction-lens", false], ["dry", false], ["kiss", !stopped]]);
    assert.equal(existsSync(sentinels[0]), false);
    assert.equal(existsSync(path.join(reviews, "contradiction-lens.json")), false);
    // The added unit's old files moved to the retirement directory. The emission writes a new dispatch record at the live path.
    // After a stop the findings files sit in the stopped record's directory, beside the directory of this retirement.
    const retired = await Promise.all((await readdir(stopped ? path.dirname(payload.retiredRound.retirementDir) : payload.retiredRound.retirementDir,{ recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile()).map(async (entry) => [entry.name, await readFile(path.join(entry.parentPath, entry.name), "utf8")]));
    for (const [index, file] of addedFiles.entries()) {
      assert.ok(retired.some(([name, text]) => name === path.basename(file) && text === before[index]), `retired ${path.basename(file)}`);
    }
    assert.equal(existsSync(sentinels[1]), false);
    assert.equal(existsSync(path.join(reviews, "dry.json")), false);
    assert.equal(existsSync(sentinels[2]), !stopped);
    assert.equal(existsSync(path.join(reviews, "kiss.json")), !stopped);
    assert.equal(existsSync(log), false);
    assert.equal(existsSync(log.replace(/\.json$/, ".round-1.json")), true);
  });
});

test("issue 3416: re-emission at the same head retires the prior partial round and reports retiredRound; a posted verdict refuses", async () => {
  await withTmpDir(async (tmpDir) => {
    await seedBundle(tmpDir);
    const args = ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA];
    const first = await runEmitInProcess(args, { cwd: tmpDir });
    assert.equal(first.status, 0, first.stderr);
    assert.equal(JSON.parse(first.stdout).retiredRound, undefined);
    // A reviewer started on the first round: its sentinel stays at this head.
    const sentinel = path.join(tmpDir, "tmp", `${CHECKPOINT_SENTINEL_PREFIX}pre-approval-gate-contradiction-lens-${HEAD_SHA}.json`);
    await writeFile(sentinel, "{}", "utf8");
    // The reviewer has not written its findings: a full re-emission refuses and points to --pending.
    const planPath = path.join(tmpDir, buildGateEmitPlanPath({ repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, tmpRoot: "tmp" }));
    const livePlan = await readFile(planPath, "utf8");
    const live = await runEmitInProcess(args, { cwd: tmpDir });
    assert.equal(live.status, 1, live.stderr);
    assert.match(JSON.parse(live.stdout).error, /may still be running/);
    assert.match(JSON.parse(live.stdout).recovery, /--pending/);
    assert.equal(existsSync(sentinel), true);
    assert.equal(await readFile(planPath, "utf8"), livePlan, "the refused emission leaves the live round's keyed emit plan in place");
    // Once it finished (a valid artifact newer than the sentinel) the round retires.
    await writeAngleArtifact(tmpDir, "tmp");
    const second = await runEmitInProcess(args, { cwd: tmpDir });
    assert.equal(second.status, 0, second.stderr);
    const retired = JSON.parse(second.stdout).retiredRound;
    assert.equal(retired.retired, 1);
    assert.equal(retired.dispatchPromptRecords.length, 3);
    assert.equal(existsSync(sentinel), false);
    // A recorded verdict at the head is never retired.
    const ledger = path.join(tmpDir, buildGateFaninLedgerPath({ repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, tmpRoot: "tmp" }));
    await mkdir(path.dirname(ledger), { recursive: true });
    await writeFile(ledger, "{}", "utf8");
    await writeFile(sentinel, "{}", "utf8");
    const third = await runEmitInProcess(args, { cwd: tmpDir });
    assert.equal(third.status, 1);
    assert.match(JSON.parse(third.stdout).recovery, /retire-gate-round\.mjs/);
    assert.equal(existsSync(sentinel), true);
  });
});

test("issue 3416: a refusal after a full emission retired the stale round still reports retiredRound", async () => {
  await withTmpDir(async (tmpDir) => {
    const contextDir = await seedBundle(tmpDir);
    const args = ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA];
    assert.equal((await runEmitInProcess(args, { cwd: tmpDir })).status, 0);
    await writeFile(path.join(contextDir, `${GATE}-${HEAD_SHA}.briefing-prefix.txt`), `${PREFIX_BYTES}diff --git a/x b/x\n`, "utf8");
    const second = await runEmitInProcess(args, { cwd: tmpDir });
    assert.equal(second.status, 1, second.stderr || second.stdout);
    const payload = JSON.parse(second.stdout);
    assert.match(payload.error, /inline diff/);
    assert.equal(payload.retiredRound.dispatchPromptRecords.length, 3);
  });
});

// Issue 3414 ac:2: the pre-fan-out CI re-check stops the round with a typed observation before any unit is emitted.
for (const ciGate of ["draft_gate", "pre_approval_gate"]) for (const [label, ci, nextAction] of [
  ["pending", { ok: true, status: "pending", settled: false, ciStatus: "pending", headSha: HEAD_SHA }, "wait_for_ci"],
  ["red", { ok: true, status: "failure", settled: true, ciStatus: "failure", headSha: HEAD_SHA, failedChecks: [{ name: "build" }] }, "fix_ci_failure"],
  ["red CI at another head", { ok: true, status: "failure", settled: true, ciStatus: "failure", headSha: "d".repeat(40), failedChecks: [{ name: "build" }] }, "wait_for_ci"],
  ["another head", { ok: true, status: "success", settled: true, ciStatus: "success", headSha: "d".repeat(40) }, "wait_for_ci"],
]) {
  test(`emit-fanout-dispatch.mjs --gate ${ciGate} --ci-file with ${label} CI refuses with ci_not_green and ${nextAction} (issue 3414)`, async () => {
    await withTmpDir(async (tmp) => {
      const ciFile = path.join(tmp, "ci.json");
      await writeFile(ciFile, JSON.stringify(ci));
      const result = await runEmitInProcess(["--repo", REPO, "--pr", "7", "--gate", ciGate, "--head-sha", HEAD_SHA, "--tmp-root", tmp, "--ci-file", ciFile], { cwd: tmp });
      assert.equal(result.status, 1);
      const out = JSON.parse(result.stdout);
      assert.equal(out.ok, false);
      assert.equal(out.refusal, "ci_not_green");
      assert.equal(out.observation, "ci_not_green");
      assert.equal(out.nextAction, nextAction);
    });
  });
}

for (const ciGate of ["draft_gate", "pre_approval_gate"]) test(`emit-fanout-dispatch.mjs --gate ${ciGate} --ci-file with settled green CI passes the CI step and emits units (issue 3414)`, async () => {
  await withTmpDir(async (tmp) => {
    await seedBundle(tmp, { gate: ciGate });
    const ciFile = path.join(tmp, "ci.json");
    await writeFile(ciFile, JSON.stringify({ ok: true, status: "success", settled: true, ciStatus: "success", headSha: HEAD_SHA }));
    const result = await runEmitInProcess(["--repo", REPO, "--pr", "7", "--gate", ciGate, "--head-sha", HEAD_SHA, "--ci-file", ciFile], { cwd: tmp });
    assert.equal(result.status, 0, result.stderr);
    const out = JSON.parse(result.stdout);
    assert.equal(out.ok, true);
    assert.ok(out.units.length > 0);
  });
});

for (const ciGate of ["draft_gate", "pre_approval_gate"]) test(`emit-fanout-dispatch.mjs --gate ${ciGate} --ci-file with ciStatus none refuses with ci_not_green, as gate coordination does (issue 3414)`, async () => {
  await withTmpDir(async (tmp) => {
    const ciFile = path.join(tmp, "ci.json");
    await writeFile(ciFile, JSON.stringify({ ok: true, status: "none", settled: true, ciStatus: "none", headSha: HEAD_SHA }));
    const result = await runEmitInProcess(["--repo", REPO, "--pr", "7", "--gate", ciGate, "--head-sha", HEAD_SHA, "--tmp-root", tmp, "--ci-file", ciFile], { cwd: tmp });
    assert.equal(result.status, 1);
    const out = JSON.parse(result.stdout);
    assert.equal(out.refusal, "ci_not_green");
    assert.equal(out.ciStatus, "none");
    assert.match(out.recovery, /--ci-file/);
  });
});

test("emit-fanout-dispatch.mjs --ci-file with an empty value, a missing file or a non-JSON file is a usage error (issue 3414)", async () => {
  await withTmpDir(async (tmp) => {
    const bad = path.join(tmp, "bad.json");
    await writeFile(bad, "not json");
    for (const [label, value, pattern] of [["empty", "", /Missing value for --ci-file/], ["missing", path.join(tmp, "nope.json"), /not readable JSON/], ["non-JSON", bad, /not readable JSON/]]) {
      const result = await runEmitInProcess(["--repo", REPO, "--pr", "7", "--gate", GATE, "--head-sha", HEAD_SHA, "--tmp-root", tmp, "--ci-file", value], { cwd: tmp });
      assert.equal(result.status, 2, label);
      assert.match(result.stderr, pattern, label);
      assert.doesNotMatch(result.stdout, /ci_not_green/, label);
    }
  });
});

test("emit-fanout-dispatch.mjs pre_approval_gate with gates.preApproval.requireCi false and a red --ci-file does not refuse ci_not_green (issue 3414)", async () => {
  await withTmpDir(async (tmp) => {
    await writeFile(path.join(tmp, ".devloops.json"), JSON.stringify({ version: 1, gates: { preApproval: { requireCi: false } } }));
    const ciFile = path.join(tmp, "ci.json");
    await writeFile(ciFile, JSON.stringify({ ok: true, status: "failure", settled: true, ciStatus: "failure", headSha: HEAD_SHA, failedChecks: [{ name: "build" }] }));
    const result = await runEmitInProcess(["--repo", REPO, "--pr", "7", "--gate", "pre_approval_gate", "--head-sha", HEAD_SHA, "--tmp-root", tmp, "--ci-file", ciFile], { cwd: tmp, noGreenCi: true });
    assert.notEqual(JSON.parse(result.stdout).refusal, "ci_not_green");
  });
});

// On draft_gate without --ci-file the emitter reads current-head CI itself; a stubbed runChild returns wait-pr-checks' real exit codes (0 green, 1 red, 2 pending) with its JSON on stdout.
async function emitWithStubbedCi(gate, ciReadResult, tmp, extraArgs = []) {
  const calls = [];
  const runChild = async (command, args, env, stdin, opts) => { calls.push({ command, args, opts }); return ciReadResult; };
  const lines = [];
  const write = process.stdout.write;
  process.stdout.write = (chunk) => (lines.push(String(chunk)), true);
  let status;
  try {
    status = await emitMain(["--repo", REPO, "--pr", "7", "--gate", gate, "--head-sha", HEAD_SHA, "--tmp-root", tmp, ...extraArgs], { tmpRootDefault: tmp, ledgerTmpRootDefault: tmp, runChild });
  } finally {
    process.stdout.write = write;
  }
  return { status, calls, out: JSON.parse(lines.join("")) };
}
const ciRead = (code, body) => ({ code, stdout: JSON.stringify({ ok: true, headSha: HEAD_SHA, ...body }), stderr: "" });

test("emit-fanout-dispatch.mjs draft_gate without --ci-file reads current-head CI itself and passes the CI step on settled green CI", async () => {
  await withTmpDir(async (tmp) => {
    const { status, calls, out } = await emitWithStubbedCi("draft_gate", ciRead(0, { status: "success", settled: true, ciStatus: "success" }), tmp);
    assert.equal(status, 1);
    // The run gets past the CI step and fails on the unseeded gate-context artifact.
    assert.match(out.error, /no gate-context artifact/);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].args.slice(1), ["--repo", REPO, "--pr", "7", "--timeout", "0"]);
    assert.match(calls[0].args[0], /wait-pr-checks\.mts$/);
    assert.equal(typeof calls[0].opts.timeoutMs, "number");
  });
});

for (const [label, code, body, nextAction, ciStatus] of [
  ["red", 1, { status: "failure", settled: true, ciStatus: "failure", failedChecks: [{ name: "build" }] }, "fix_ci_failure", "failure"],
  ["pending", 2, { status: "pending", settled: false, ciStatus: "pending" }, "wait_for_ci", "pending"],
]) {
  test(`emit-fanout-dispatch.mjs draft_gate without --ci-file refuses ${label} CI read by the emitter with ci_not_green and ${nextAction}`, async () => {
    await withTmpDir(async (tmp) => {
      const { status, out } = await emitWithStubbedCi("draft_gate", ciRead(code, body), tmp);
      assert.equal(status, 1);
      assert.equal(out.refusal, "ci_not_green");
      assert.equal(out.nextAction, nextAction);
      assert.equal(out.ciStatus, ciStatus);
      assert.match(out.recovery, new RegExp(`route ${nextAction}`));
      assert.doesNotMatch(out.recovery, /--ci-file/);
    });
  });
}

for (const [label, read] of [
  ["a timed-out read", { code: null, stdout: "", stderr: "", timedOut: true }],
  ["a non-JSON read", { code: 0, stdout: "not json", stderr: "" }],
]) {
  test(`emit-fanout-dispatch.mjs draft_gate without --ci-file refuses ${label} with ci_not_green, ciStatus unknown and a --ci-file recovery`, async () => {
    await withTmpDir(async (tmp) => {
      const { status, out } = await emitWithStubbedCi("draft_gate", read, tmp);
      assert.equal(status, 1);
      assert.equal(out.refusal, "ci_not_green");
      assert.equal(out.ciStatus, "unknown");
      assert.equal(out.nextAction, "wait_for_ci");
      assert.match(out.recovery, /wait-pr-checks\.mjs --repo o\/r --pr 7 --timeout 0/);
      assert.match(out.recovery, /--ci-file <that file>/);
    });
  });
}

test("emit-fanout-dispatch.mjs draft_gate refuses a green CI read for another head, and --ci-file overrides the emitter's own read", async () => {
  await withTmpDir(async (tmp) => {
    const other = await emitWithStubbedCi("draft_gate", { code: 0, stdout: JSON.stringify({ ok: true, headSha: "d".repeat(40), status: "success", settled: true, ciStatus: "success" }), stderr: "" }, tmp);
    assert.equal(other.out.refusal, "ci_not_green");
    const ciFile = path.join(tmp, "ci.json");
    await writeFile(ciFile, JSON.stringify({ ok: true, status: "success", settled: true, ciStatus: "success", headSha: HEAD_SHA }));
    const overridden = await emitWithStubbedCi("draft_gate", ciRead(1, { ciStatus: "failure" }), tmp, ["--ci-file", ciFile]);
    assert.equal(overridden.calls.length, 0);
    assert.match(overridden.out.error, /no gate-context artifact/);
  });
});

test("emit-fanout-dispatch.mjs pre_approval_gate without --ci-file reads no CI", async () => {
  await withTmpDir(async (tmp) => {
    const { calls, out } = await emitWithStubbedCi("pre_approval_gate", ciRead(1, { ciStatus: "failure" }), tmp);
    assert.equal(calls.length, 0);
    assert.match(out.error, /no gate-context artifact/);
  });
});

test("emit-fanout-dispatch.mjs draft_gate with gates.draft.requireCi false reads no CI, with or without --ci-file", async () => {
  await withTmpDir(async (tmp) => {
    const args = ["--repo", REPO, "--pr", "7", "--gate", "draft_gate", "--head-sha", HEAD_SHA, "--tmp-root", tmp];
    // requireCi false opts the draft gate out of the CI stop, so a red result no longer refuses.
    await writeFile(path.join(tmp, ".devloops.json"), JSON.stringify({ version: 1, gates: { draft: { requireCi: false } } }));
    const ciFile = path.join(tmp, "ci.json");
    await writeFile(ciFile, JSON.stringify({ ok: true, status: "failure", settled: true, ciStatus: "failure", headSha: HEAD_SHA, failedChecks: [{ name: "build" }] }));
    for (const extra of [[], ["--ci-file", ciFile]]) {
      const optedOut = await runEmitInProcess([...args, ...extra], { cwd: tmp, noGreenCi: true });
      // The run gets past the CI step and fails on the unseeded gate-context artifact.
      assert.equal(optedOut.status, 1);
      assert.match(JSON.parse(optedOut.stdout).error, /no gate-context artifact/);
    }
  });
});

test("a --pending --retry-crashed emit against a stale context drops finished units and keeps their identity (#3661)", async () => {
  await withTmpDir(async (repoRoot) => {
    const round = await setupThreeAngleRound(repoRoot, ["srp", "soc"]);
    const { id, tmpRoot, emitArgs, wave1 } = round;
    await pullFinished(round, repoRoot, ["srp", "soc"]);
    const retry = await runEmitInProcess([...emitArgs, "--pending", "--retry-crashed", "pr-description"], { cwd: repoRoot });
    assert.equal(retry.status, 0, retry.stderr || retry.stdout);
    assert.deepEqual(JSON.parse(retry.stdout).units.map((unit) => unit.angles), [["pr-description"]]);
    const plan = JSON.parse(await readFile(buildGateEmitPlanPath({ ...id, tmpRoot }), "utf8"));
    assert.deepEqual(plan.units.map((unit) => unit.resumed === true), [true, true, false]);
    for (const unit of plan.units.filter((u) => u.resumed)) {
      assert.equal(unit.executionIdentity, wave1.find((w) => w.scope === unit.scope).executionIdentity);
    }
  });
});

test("issue 3884: --pending --retry-crashed resumes only a unit whose artifact is blocked and leaves the finished siblings' artifacts unchanged", async () => {
  await withTmpDir(async (repoRoot) => {
    const round = await setupThreeAngleRound(repoRoot, ["srp", "soc"]);
    const { id, tmpRoot, emitArgs, wave1, findingsDir } = round;
    await pullFinished(round, repoRoot, ["srp", "soc"]);
    await writeFile(path.join(findingsDir, "pr-description.json"), JSON.stringify({ angle: "pr-description", verdict: "blocked", headSha: HEAD_SHA, findings: [] }), "utf8");
    const before = await Promise.all(["srp", "soc"].map((angle) => readFile(path.join(findingsDir, `${angle}.json`), "utf8")));
    const retry = await runEmitInProcess([...emitArgs, "--pending", "--retry-crashed", "pr-description"], { cwd: repoRoot });
    assert.equal(retry.status, 0, retry.stderr || retry.stdout);
    assert.deepEqual(JSON.parse(retry.stdout).units.map((unit) => unit.angles), [["pr-description"]]);
    const plan = JSON.parse(await readFile(buildGateEmitPlanPath({ ...id, tmpRoot }), "utf8"));
    assert.deepEqual(plan.units.map((unit) => unit.resumed === true), [true, true, false]);
    for (const unit of plan.units.filter((u) => u.resumed)) {
      assert.equal(unit.executionIdentity, wave1.find((w) => w.scope === unit.scope).executionIdentity);
    }
    const after = await Promise.all(["srp", "soc"].map((angle) => readFile(path.join(findingsDir, `${angle}.json`), "utf8")));
    assert.deepEqual(after, before);
  });
});

const promptHasSameHeadRetry = async (unit) => (await readFile(unit.promptPath, "utf8")).includes("Same-head retry: yes");

test("issue 3884: --pending emits a receipt-less unit with newer clean artifacts, --retry-crashed accepts it, and a unit with a matching receipt stays resumed", async () => {
  await withTmpDir(async (repoRoot) => {
    const round = await setupThreeAngleRound(repoRoot, ["srp", "soc"]);
    const { id, tmpRoot, emitArgs } = round;
    await pullFinished(round, repoRoot, ["srp"]);
    const pending = await runEmitInProcess([...emitArgs, "--pending"], { cwd: repoRoot });
    assert.equal(pending.status, 0, pending.stderr || pending.stdout);
    assert.deepEqual(JSON.parse(pending.stdout).units.map((unit) => unit.angles).sort(), [["pr-description"], ["soc"]]);
    const retry = await runEmitInProcess([...emitArgs, "--pending", "--retry-crashed", "soc"], { cwd: repoRoot });
    assert.equal(retry.status, 0, retry.stderr || retry.stdout);
    const units = JSON.parse(retry.stdout).units;
    const soc = units.find((unit) => unit.angles[0] === "soc");
    assert.equal(await promptHasSameHeadRetry(soc), true);
    assert.equal(await promptHasSameHeadRetry(units.find((unit) => unit.angles[0] === "pr-description")), false);
    const plan = JSON.parse(await readFile(buildGateEmitPlanPath({ ...id, tmpRoot }), "utf8"));
    assert.deepEqual(plan.units.map((unit) => unit.resumed === true), [true, false, false]);
  });
});

test("issue 3884: --pending keeps a pulled unit pending when its result predates the pull receipt", async () => {
  await withTmpDir(async (repoRoot) => {
    const round = await setupThreeAngleRound(repoRoot, ["srp"]);
    // The context is older than the artifact, and the artifact is older than the receipt, regardless of filesystem timestamp granularity.
    const now = Date.now();
    await utimes(round.contextPath, new Date(now - 20_000), new Date(now - 20_000));
    await utimes(path.join(round.findingsDir, "srp.json"), new Date(now - 10_000), new Date(now - 10_000));
    const pulled = await runPullCli(round.wave1.find((unit) => unit.angles[0] === "srp"), { cwd: repoRoot });
    assert.equal(pulled.status, 0, pulled.stdout + pulled.stderr);
    const pending = await runEmitInProcess([...round.emitArgs, "--pending"], { cwd: repoRoot });
    assert.equal(pending.status, 0, pending.stderr || pending.stdout);
    assert.deepEqual(JSON.parse(pending.stdout).units.map((unit) => unit.angles).sort(), [["pr-description"], ["soc"], ["srp"]]);
  });
});

test("issue 3884: --pending --retry-pending emits each pending unit with --same-head-retry, and --retry-pending alone is a usage error", async () => {
  await withTmpDir(async (repoRoot) => {
    const round = await setupThreeAngleRound(repoRoot, ["srp"]);
    const { emitArgs } = round;
    await pullFinished(round, repoRoot, ["srp"]);
    const retry = await runEmitInProcess([...emitArgs, "--pending", "--retry-pending"], { cwd: repoRoot });
    assert.equal(retry.status, 0, retry.stderr || retry.stdout);
    const units = JSON.parse(retry.stdout).units;
    assert.deepEqual(units.map((unit) => unit.angles).sort(), [["pr-description"], ["soc"]]);
    for (const unit of units) assert.equal(await promptHasSameHeadRetry(unit), true);
    const usage = await runEmitInProcess([...emitArgs, "--retry-pending"], { cwd: repoRoot });
    assert.equal(usage.status, 2);
    assert.match(usage.stderr, /--retry-pending applies only to a --pending emission/);
  });
});

test("--pending --retry-pending emits only the delivered unit whose verifiedItems entry is outside the context's verifiedItemLabels, and keeps its siblings resumed", async () => {
  await withTmpDir(async (repoRoot) => {
    const angles = ["srp", "acceptance-criteria", "pr-description"];
    const round = await setupThreeAngleRound(repoRoot, angles, null, angles);
    const { contextPath, findingsDir, id, tmpRoot } = round;
    const context = JSON.parse(await readFile(contextPath, "utf8"));
    await writeFile(contextPath, JSON.stringify({ ...context, verifiedItemLabels: ["Open label"] }), "utf8");
    const past = new Date(Date.now() - 120_000);
    await utimes(contextPath, past, past);
    await pullFinished(round, repoRoot, angles);
    const verified = async (verifiedItems) => writeFile(path.join(findingsDir, "acceptance-criteria.json"), await reviewArtifact(buildGateEmitPlanPath({ ...id, tmpRoot }), "acceptance-criteria", { verifiedItems }), "utf8");
    await verified(["Open label"]);
    const finished = await runEmitInProcess([...round.emitArgs, "--pending", "--retry-pending"], { cwd: repoRoot });
    assert.equal(finished.status, 1, "exact labels leave every unit finished, so nothing is emitted");
    await verified(["AC9"]);
    const retry = await runEmitInProcess([...round.emitArgs, "--pending", "--retry-pending"], { cwd: repoRoot });
    assert.equal(retry.status, 0, retry.stderr || retry.stdout);
    assert.deepEqual(JSON.parse(retry.stdout).units.map((unit) => unit.angles), [["acceptance-criteria"]]);
    const plan = JSON.parse(await readFile(buildGateEmitPlanPath({ ...id, tmpRoot }), "utf8"));
    assert.deepEqual(plan.units.map((unit) => unit.resumed === true), [true, false, true]);
  });
});

test("agents/templates/review.md tells the reviewer once to copy each verifiedItems entry from the pr-body checklist line and never to write a row id", () => {
  const sentence = "Copy each `verifiedItems` entry from its checklist line in the `pr-body` read, and never write a row id such as `AC1`, `DoD2` or `ac:1` as an entry.";
  assert.equal(REVIEW_TEMPLATE.split(sentence).length - 1, 1);
});

// A same-head rebuild: the context lists as pending only the angles with no terminal artifact at the head.
async function rebuildThreeAngleContext(repoRoot, id) {
  const angles = ["srp", "soc", "pr-description"];
  const { config } = await loadDevLoopConfig({ repoRoot });
  const completedAngles = await readCompletedAnglesForHead({ ...id, tmpRoot: "tmp", prBodySha256: createHash("sha256").update(renderPrBodyRead("Body")).digest("hex") }, { repoRoot, config });
  const options = parseWriteGateContextCliArgs(["--repo", REPO, "--pr", PR, "--gate", id.gate, "--head-sha", HEAD_SHA, "--angles", JSON.stringify(angles), "--pr-body", "Body"]);
  return writeGateContext({ ...options, config, fanoutDispatch: resolveFanoutDispatch(config, "draft", angles, { completedAngles, maxAnglesPerGroup: 6 }) }, { repoRoot });
}

test("issue 3884: after a same-head rebuild --pending still emits a receipt-less clean unit, and --retry-pending emits it with --same-head-retry", async () => {
  await withTmpDir(async (repoRoot) => {
    const round = await setupThreeAngleRound(repoRoot, ["srp", "soc"]);
    await pullFinished(round, repoRoot, ["srp"]);
    const rebuilt = await rebuildThreeAngleContext(repoRoot, round.id);
    assert.deepEqual(rebuilt.artifact.fanout.pendingGroups.map((unit) => unit.angles), [["pr-description"]], "the receipt-less unit is no longer in the context's pending groups");
    const pending = await runEmitInProcess([...round.emitArgs, "--pending"], { cwd: repoRoot });
    assert.equal(pending.status, 0, pending.stderr || pending.stdout);
    assert.deepEqual(JSON.parse(pending.stdout).units.map((unit) => unit.angles).sort(), [["pr-description"], ["soc"]]);
    const retry = await runEmitInProcess([...round.emitArgs, "--pending", "--retry-pending"], { cwd: repoRoot });
    assert.equal(retry.status, 0, retry.stderr || retry.stdout);
    const units = JSON.parse(retry.stdout).units;
    assert.deepEqual(units.map((unit) => unit.angles).sort(), [["pr-description"], ["soc"]]);
    for (const unit of units) assert.equal(await promptHasSameHeadRetry(unit), true);
    const plan = JSON.parse(await readFile(buildGateEmitPlanPath({ ...round.id, tmpRoot: round.tmpRoot }), "utf8"));
    assert.deepEqual(plan.units.map((unit) => unit.resumed === true), [true, false, false], "the delivered sibling stays resumed");
  });
});

test("issue 3884: after a full emission from a rebuilt context --pending --retry-pending re-emits the unit that ended blocked, and the delivered siblings stay resumed", async () => {
  await withTmpDir(async (repoRoot) => {
    const round = await setupThreeAngleRound(repoRoot);
    const rebuilt = await rebuildThreeAngleContext(repoRoot, round.id);
    assert.deepEqual(rebuilt.artifact.fanout.pendingGroups, [], "every angle has a terminal artifact, so the context lists nothing as pending");
    const full = await runEmitInProcess(round.emitArgs, { cwd: repoRoot });
    assert.equal(full.status, 0, full.stderr || full.stdout);
    const wave = JSON.parse(full.stdout).units;
    assert.equal(wave.length, 3);
    for (const unit of wave) assert.equal((await runPullCli(unit, { cwd: repoRoot })).status, 0);
    await mkdir(round.findingsDir, { recursive: true });
    for (const angle of ["srp", "soc"]) await round.writeArtifact(angle);
    await writeFile(path.join(round.findingsDir, "pr-description.json"), JSON.stringify({ angle: "pr-description", verdict: "blocked", headSha: HEAD_SHA, findings: [] }), "utf8");
    const retry = await runEmitInProcess([...round.emitArgs, "--pending", "--retry-pending"], { cwd: repoRoot });
    assert.equal(retry.status, 0, retry.stderr || retry.stdout);
    const units = JSON.parse(retry.stdout).units;
    assert.deepEqual(units.map((unit) => unit.angles), [["pr-description"]]);
    assert.equal(await promptHasSameHeadRetry(units[0]), true);
    const plan = JSON.parse(await readFile(buildGateEmitPlanPath({ ...round.id, tmpRoot: round.tmpRoot }), "utf8"));
    assert.deepEqual(plan.units.map((unit) => [unit.angles[0], unit.resumed === true]), [["srp", true], ["soc", true], ["pr-description", false]]);
  });
});

test("issue 3884: after a same-head rebuild --pending emits each undelivered angle of a partly delivered prior unit once and names no delivered angle", async () => {
  await withTmpDir(async (repoRoot) => {
    const round = await setupThreeAngleRound(repoRoot, ["srp"], [{ name: "pair", angles: ["srp", "soc"] }, { name: "pr-description", angles: ["pr-description"] }]);
    await pullFinished(round, repoRoot, ["srp"]);
    // The rebuilt context repacks the angles as singletons, so the prior pair entry no longer matches any pending scope.
    await writeFile(path.join(repoRoot, ".devloops"), JSON.stringify({ version: 1, gates: { fanout: { groups: ["srp", "soc", "pr-description"].map((angle) => ({ name: angle, angles: [angle] })), maxAnglesPerGroup: 6 } } }), "utf8");
    const rebuilt = await rebuildThreeAngleContext(repoRoot, round.id);
    assert.deepEqual(rebuilt.artifact.fanout.pendingGroups.flatMap((unit) => unit.angles).sort(), ["pr-description", "soc"], "the context repacks the undelivered angles");
    const pending = await runEmitInProcess([...round.emitArgs, "--pending"], { cwd: repoRoot });
    assert.equal(pending.status, 0, pending.stderr || pending.stdout);
    const emitted = JSON.parse(pending.stdout).units.flatMap((unit) => unit.angles);
    assert.deepEqual([...emitted].sort(), ["pr-description", "soc"], "each undelivered angle appears once and delivered srp is not named");
    const plan = JSON.parse(await readFile(buildGateEmitPlanPath({ ...round.id, tmpRoot: round.tmpRoot }), "utf8"));
    assert.deepEqual(plan.units.filter((unit) => unit.resumed === true).map((unit) => unit.angles), [["srp"]], "the delivered angle stays in the persisted plan as a resumed unit");
    assert.deepEqual(plan.units.filter((unit) => unit.resumed !== true).flatMap((unit) => unit.angles).sort(), ["pr-description", "soc"]);
  });
});

test("issue 3884: --pending keeps the delivered angle of a prior unit as resumed when only its other angle is re-added, and trims its output refs", async () => {
  await withTmpDir(async (repoRoot) => {
    const round = await setupThreeAngleRound(repoRoot, ["soc"], [{ name: "pair", angles: ["srp", "soc"] }, { name: "pr-description", angles: ["pr-description"] }]);
    // The soc artifact predates the pull, so its pulled result fails the post-pull check.
    const past = new Date(Date.now() - 120_000);
    await utimes(path.join(round.findingsDir, "soc.json"), past, past);
    await pullFinished(round, repoRoot, ["srp"]);
    const rebuilt = await rebuildThreeAngleContext(repoRoot, round.id);
    assert.deepEqual(rebuilt.artifact.fanout.pendingGroups.flatMap((unit) => unit.angles), ["pr-description"], "srp and soc both hold a terminal artifact");
    const pending = await runEmitInProcess([...round.emitArgs, "--pending"], { cwd: repoRoot });
    assert.equal(pending.status, 0, pending.stderr || pending.stdout);
    assert.deepEqual(JSON.parse(pending.stdout).units.flatMap((unit) => unit.angles).sort(), ["pr-description", "soc"]);
    const plan = JSON.parse(await readFile(buildGateEmitPlanPath({ ...round.id, tmpRoot: round.tmpRoot }), "utf8"));
    const resumed = plan.units.filter((unit) => unit.resumed === true);
    assert.deepEqual(resumed.map((unit) => unit.angles), [["srp"]]);
    assert.equal((resumed[0].workOrder?.outputRefs ?? resumed[0].outputRefs).length, 1, "the output refs follow the kept angle");
    assert.deepEqual(plan.units.filter((unit) => unit.resumed !== true).flatMap((unit) => unit.angles).sort(), ["pr-description", "soc"]);
  });
});

test("issue 3884: a 3-angle group with one delivered angle keeps a distinct resumed unit and re-adds the other two, and the plan passes provenance and fan-in", async () => {
  await withTmpDir(async (repoRoot) => {
    const trio = [{ name: "trio", angles: ["srp", "soc", "pr-description"] }];
    const round = await setupThreeAngleRound(repoRoot, ["soc", "pr-description"], trio);
    // The soc and pr-description artifacts predate the pull, so their pulled results fail the post-pull check.
    const past = new Date(Date.now() - 120_000);
    for (const angle of ["soc", "pr-description"]) await utimes(path.join(round.findingsDir, `${angle}.json`), past, past);
    await pullFinished({ ...round, wave1: round.wave1.map((unit) => ({ ...unit, angles: ["srp"] })) }, repoRoot, ["srp"]);
    const rebuilt = await rebuildThreeAngleContext(repoRoot, round.id);
    assert.deepEqual(rebuilt.artifact.fanout.pendingGroups, [], "every angle holds a terminal artifact");
    const pending = await runEmitInProcess([...round.emitArgs, "--pending"], { cwd: repoRoot });
    assert.equal(pending.status, 0, pending.stderr || pending.stdout);
    const units = JSON.parse(pending.stdout).units;
    assert.deepEqual(units.map((unit) => unit.angles), [["soc", "pr-description"]]);
    const planPath = buildGateEmitPlanPath({ ...round.id, tmpRoot: round.tmpRoot });
    const plan = JSON.parse(await readFile(planPath, "utf8"));
    const resumed = plan.units.find((unit) => unit.resumed === true);
    assert.deepEqual(resumed.angles, ["srp"]);
    assert.equal(resumed.group ?? null, null, "a one-angle resumed remainder drops its group");
    assert.deepEqual(plan.units.filter((unit) => unit.resumed !== true).map((unit) => unit.group ?? null), units.map((unit) => unit.group ?? null), "the stdout groups match the plan");
    assert.deepEqual(resumed.workOrder.assignedAngles, ["srp"]);
    assert.notEqual(units[0].scope, resumed.scope, "the re-added unit does not share the resumed unit's scope");
    assert.equal(new Set(plan.units.map((unit) => unit.workOrderRef)).size, plan.units.length);
    // The provenance check refuses a grouped singleton without a full-cap sibling; this plan has none.
    const rows = [{ angle: "srp", reviewer: "r-srp", model: "m" }, ...["soc", "pr-description"].map((angle) => ({ angle, reviewer: "r-rest", model: "m", group: "trio" }))];
    await verifyEmitPlanProvenance(planPath, { distinctReviewers: 2, perAngle: rows }, { repo: REPO, pr: Number(PR), gate: round.id.gate, headSha: HEAD_SHA }, { repoRoot });
    assert.equal((await runPullCli(units[0], { cwd: repoRoot })).status, 0);
    for (const angle of ["soc", "pr-description"]) await round.writeArtifact(angle);
    const fanin = await consolidateGateFanin({ repo: REPO, pr: Number(PR), repoRoot, tmpRoot: round.tmpRoot, findingsDir: round.findingsDir, gate: round.id.gate, headSha: HEAD_SHA, emitPlan: planPath, resolvedAngles: ["srp", "soc", "pr-description"] });
    assert.equal(fanin.overallVerdict, "clean", "the delivered angle's receipt is still checked and passes");
  });
});

test("issue 3884: a re-added one-angle unit with no resumed unit in the plan loses its group in stdout and the plan, and the plan passes provenance", async () => {
  await withTmpDir(async (repoRoot) => {
    const round = await setupThreeAngleRound(repoRoot, ["soc"], [{ name: "pair", angles: ["srp", "soc"] }, { name: "pr-description", angles: ["pr-description"] }]);
    // The rebuilt context repacks srp as a pending singleton; soc holds a terminal artifact but no pull receipt.
    await writeFile(path.join(repoRoot, ".devloops"), JSON.stringify({ version: 1, gates: { fanout: { groups: ["srp", "soc", "pr-description"].map((angle) => ({ name: angle, angles: [angle] })), maxAnglesPerGroup: 6 } } }), "utf8");
    await rebuildThreeAngleContext(repoRoot, round.id);
    const pending = await runEmitInProcess([...round.emitArgs, "--pending"], { cwd: repoRoot });
    assert.equal(pending.status, 0, pending.stderr || pending.stdout);
    const units = JSON.parse(pending.stdout).units;
    assert.deepEqual(units.flatMap((unit) => unit.angles).sort(), ["pr-description", "soc", "srp"]);
    assert.equal(units.find((unit) => unit.angles[0] === "soc").group ?? null, null, "the stdout unit has no group");
    const planPath = buildGateEmitPlanPath({ ...round.id, tmpRoot: round.tmpRoot });
    const plan = JSON.parse(await readFile(planPath, "utf8"));
    assert.equal(plan.units.some((unit) => unit.resumed === true), false, "the plan holds no resumed unit");
    assert.equal(plan.units.find((unit) => unit.angles[0] === "soc").group ?? null, null, "the plan unit has no group");
    const rows = ["srp", "soc", "pr-description"].map((angle) => ({ angle, reviewer: `r-${angle}`, model: "m" }));
    await verifyEmitPlanProvenance(planPath, { distinctReviewers: 3, perAngle: rows }, { repo: REPO, pr: Number(PR), gate: round.id.gate, headSha: HEAD_SHA }, { repoRoot });
  });
});

test("issue 3884: trimming a full-cap split part keeps the one-angle same-group tail valid under verifyEmitPlanProvenance", async () => {
  await withTmpDir(async (repoRoot) => {
    const angles = ["srp", "soc", "ocp", "lsp", "isp", "dip"];
    await writeFile(path.join(repoRoot, ".devloops"), JSON.stringify({ version: 1, gates: { fanout: { groups: [{ name: "big", angles }], maxAnglesPerGroup: 6 } } }), "utf8");
    const { config } = await loadDevLoopConfig({ repoRoot });
    const id = { repo: REPO, pr: Number(PR), gate: "draft_gate", headSha: HEAD_SHA };
    const tmpRoot = path.join(repoRoot, "tmp");
    const contextArgs = ["--repo", REPO, "--pr", PR, "--gate", id.gate, "--head-sha", HEAD_SHA, "--angles", JSON.stringify(angles), "--pr-body", "Body"];
    await writeGateContext({ ...parseWriteGateContextCliArgs(contextArgs), config, fanoutDispatch: resolveFanoutDispatch(config, "draft", angles, { maxAnglesPerGroup: 6 }) }, { repoRoot });
    const emitArgs = ["--repo", REPO, "--pr", PR, "--gate", id.gate, "--head-sha", HEAD_SHA];
    const full = await runEmitInProcess(emitArgs, { cwd: repoRoot });
    assert.equal(full.status, 0, full.stderr || full.stdout);
    const wave1 = JSON.parse(full.stdout).units;
    assert.deepEqual(wave1.map((unit) => [unit.angles.length, unit.group]), [[5, "big"], [1, "big"]], "a full-cap part and its one-angle tail");
    const findingsDir = buildGateReviewsDir({ ...id, tmpRoot });
    await mkdir(findingsDir, { recursive: true });
    const writeArtifact = async (angle) => writeFile(path.join(findingsDir, `${angle}.json`), await reviewArtifact(buildGateEmitPlanPath({ ...id, tmpRoot }), angle), "utf8");
    // lsp and isp predate the pulls, so their pulled results fail the post-pull check and the part is delivered only in part.
    const past = new Date(Date.now() - 120_000);
    for (const angle of ["lsp", "isp"]) {
      await writeArtifact(angle);
      await utimes(path.join(findingsDir, `${angle}.json`), past, past);
    }
    for (const unit of wave1) assert.equal((await runPullCli(unit, { cwd: repoRoot })).status, 0);
    for (const angle of ["srp", "soc", "ocp", "dip"]) await writeArtifact(angle);
    const completedAngles = await readCompletedAnglesForHead({ ...id, tmpRoot: "tmp", prBodySha256: createHash("sha256").update(renderPrBodyRead("Body")).digest("hex") }, { repoRoot, config });
    await writeGateContext({ ...parseWriteGateContextCliArgs(contextArgs), config, fanoutDispatch: resolveFanoutDispatch(config, "draft", angles, { completedAngles, maxAnglesPerGroup: 6 }) }, { repoRoot });
    const pending = await runEmitInProcess([...emitArgs, "--pending"], { cwd: repoRoot });
    assert.equal(pending.status, 0, pending.stderr || pending.stdout);
    const units = JSON.parse(pending.stdout).units;
    assert.deepEqual(units.map((unit) => unit.angles), [["lsp", "isp"]]);
    assert.match(units[0].name, /-rest$/);
    const planPath = buildGateEmitPlanPath({ ...id, tmpRoot });
    const plan = JSON.parse(await readFile(planPath, "utf8"));
    assert.deepEqual(plan.units.map((unit) => [unit.angles.length, unit.group ?? null]), [[3, "big"], [1, null], [2, "big"]], "the tail loses its group once its predecessor is no longer full-cap");
    const rows = plan.units.flatMap((unit, index) => unit.angles.map((angle) => ({ angle, reviewer: `r${index}`, model: "m", ...(unit.group ? { group: unit.group } : {}) })));
    await verifyEmitPlanProvenance(planPath, { distinctReviewers: 3, perAngle: rows }, { repo: REPO, pr: Number(PR), gate: id.gate, headSha: HEAD_SHA }, { repoRoot });
  });
});

test("issue 3884: --pending counts a prior entry with a non-string work order reference or an empty executionIdentity as undelivered and does not throw", async () => {
  for (const patch of [{ workOrderRef: 7, workOrderDigest: null }, { executionIdentity: "" }]) {
    await withTmpDir(async (repoRoot) => {
      const round = await setupThreeAngleRound(repoRoot, ["srp"]);
      await pullFinished(round, repoRoot, ["srp"]);
      await rebuildThreeAngleContext(repoRoot, round.id);
      const planPath = buildGateEmitPlanPath({ ...round.id, tmpRoot: round.tmpRoot });
      const plan = JSON.parse(await readFile(planPath, "utf8"));
      plan.units[0] = { ...plan.units[0], ...patch };
      await writeFile(planPath, JSON.stringify(plan), "utf8");
      const pending = await runEmitInProcess([...round.emitArgs, "--pending"], { cwd: repoRoot });
      assert.equal(pending.status, 0, pending.stderr || pending.stdout);
      assert.ok(JSON.parse(pending.stdout).units.some((unit) => unit.angles.includes("srp")), "the malformed entry is undelivered, so srp is emitted again");
    });
  }
});

test("issue 3884: --pending after a same-head rebuild with every unit delivered restores the keyed plan and returns the fan-in recovery", async () => {
  await withTmpDir(async (repoRoot) => {
    const round = await setupThreeAngleRound(repoRoot, []);
    await pullFinished(round, repoRoot, ["srp", "soc", "pr-description"]);
    const rebuilt = await rebuildThreeAngleContext(repoRoot, round.id);
    assert.deepEqual(rebuilt.artifact.fanout.pendingGroups, [], "every angle has a terminal artifact, so the context lists nothing as pending");
    const planPath = buildGateEmitPlanPath({ ...round.id, tmpRoot: round.tmpRoot });
    const before = await readFile(planPath, "utf8");
    const pending = await runEmitInProcess([...round.emitArgs, "--pending"], { cwd: repoRoot });
    assert.equal(pending.status, 1, pending.stderr || pending.stdout);
    const refusal = JSON.parse(pending.stdout);
    assert.match(refusal.error, /already finished at this head/);
    assert.match(refusal.recovery, /consolidate-fanin/);
    assert.equal(await readFile(planPath, "utf8"), before, "the keyed plan is restored byte for byte");
  });
});

test("issue 3884: --pending adds no prior unit whose angles the context carried", async () => {
  await withTmpDir(async (repoRoot) => {
    const round = await setupThreeAngleRound(repoRoot, []);
    const contextPath = round.contextPath;
    const artifact = JSON.parse(await readFile(contextPath, "utf8"));
    artifact.fanout.preflight = { ...artifact.fanout.preflight, carriedAngles: ["soc"] };
    artifact.fanout.pendingGroups = [];
    await writeFile(contextPath, JSON.stringify(artifact), "utf8");
    const pending = await runEmitInProcess([...round.emitArgs, "--pending"], { cwd: repoRoot });
    assert.equal(pending.status, 0, pending.stderr || pending.stdout);
    assert.deepEqual(JSON.parse(pending.stdout).units.map((unit) => unit.angles).sort(), [["pr-description"], ["srp"]], "the carried angle is not re-added");
  });
});

test("issue 3884: --pending keeps a unit pending when no prior plan entry covers its angles", async () => {
  await withTmpDir(async (repoRoot) => {
    const round = await setupThreeAngleRound(repoRoot, ["srp", "soc"]);
    await pullFinished(round, repoRoot, ["srp", "soc"]);
    const planPath = buildGateEmitPlanPath({ ...round.id, tmpRoot: round.tmpRoot });
    const plan = JSON.parse(await readFile(planPath, "utf8"));
    plan.units = plan.units.filter((entry) => !entry.angles.includes("srp"));
    await writeFile(planPath, JSON.stringify(plan), "utf8");
    const pending = await runEmitInProcess([...round.emitArgs, "--pending"], { cwd: repoRoot });
    assert.equal(pending.status, 0, pending.stderr || pending.stdout);
    assert.deepEqual(JSON.parse(pending.stdout).units.map((unit) => unit.angles).sort(), [["pr-description"], ["srp"]]);
  });
});

test("issue 3884: --pending keeps a multi-angle unit pending when its prior entry covers only part of it", async () => {
  await withTmpDir(async (repoRoot) => {
    const round = await setupThreeAngleRound(repoRoot, ["srp", "soc"], [{ name: "pair", angles: ["srp", "soc"] }, { name: "pr-description", angles: ["pr-description"] }]);
    await pullFinished(round, repoRoot, ["srp"]);
    await round.writeArtifact("soc");
    const planPath = buildGateEmitPlanPath({ ...round.id, tmpRoot: round.tmpRoot });
    const plan = JSON.parse(await readFile(planPath, "utf8"));
    const pair = plan.units.find((entry) => entry.angles.includes("soc"));
    pair.angles = ["srp"];
    if (pair.workOrder?.outputRefs) pair.workOrder.outputRefs = pair.workOrder.outputRefs.slice(0, 1);
    if (pair.outputRefs) pair.outputRefs = pair.outputRefs.slice(0, 1);
    await writeFile(planPath, JSON.stringify(plan), "utf8");
    const pending = await runEmitInProcess([...round.emitArgs, "--pending"], { cwd: repoRoot });
    assert.equal(pending.status, 0, pending.stderr || pending.stdout);
    assert.deepEqual(JSON.parse(pending.stdout).units.map((unit) => unit.angles).sort(), [["pr-description"], ["srp", "soc"]]);
  });
});

// Pulls each finished unit's work order, then rewrites its artifact so the result is newer than the pull receipt.
async function pullFinished({ wave1, writeArtifact }, repoRoot, angles) {
  for (const unit of wave1.filter((w) => angles.includes(w.angles[0]))) {
    const pulled = await runPullCli(unit, { cwd: repoRoot });
    assert.equal(pulled.status, 0, pulled.stdout + pulled.stderr);
  }
  for (const angle of angles) await writeArtifact(angle);
}

// Builds the three-angle round, emits wave 1 and writes a clean artifact for each finished angle.
async function setupThreeAngleRound(repoRoot, finished = ["srp", "soc", "pr-description"], groups = null, angles = ["srp", "soc", "pr-description"]) {
  const gate = "draft_gate";
  // acceptance-criteria ships only for the pre-approval gate, so a draft round gives it a prompt through the repo layer.
  const preApproval = angles.includes("acceptance-criteria") ? { angles: [{ name: "acceptance-criteria", persona: "review", prompt: "Review the acceptance-criteria angle." }] } : undefined;
  await writeFile(path.join(repoRoot, ".devloops"), JSON.stringify({ version: 1, gates: { ...(preApproval ? { preApproval } : {}), fanout: { groups: groups ?? angles.map((angle) => ({ name: angle, angles: [angle] })), maxAnglesPerGroup: 6 } } }), "utf8");
  const { config } = await loadDevLoopConfig({ repoRoot });
  const id = { repo: REPO, pr: Number(PR), gate, headSha: HEAD_SHA };
  const tmpRoot = path.join(repoRoot, "tmp");
  const options = parseWriteGateContextCliArgs(["--repo", REPO, "--pr", PR, "--gate", gate, "--head-sha", HEAD_SHA, "--angles", JSON.stringify(angles), "--pr-body", "Body"]);
  await writeGateContext({ ...options, config, fanoutDispatch: resolveFanoutDispatch(config, "draft", angles, { maxAnglesPerGroup: 6 }) }, { repoRoot });
  const emitArgs = ["--repo", REPO, "--pr", PR, "--gate", gate, "--head-sha", HEAD_SHA];
  const full = await runEmitInProcess(emitArgs, { cwd: repoRoot });
  assert.equal(full.status, 0, full.stderr || full.stdout);
  const wave1 = JSON.parse(full.stdout).units;
  assert.equal(wave1.length, groups ? groups.length : 3);
  const findingsDir = buildGateReviewsDir({ ...id, tmpRoot });
  await mkdir(findingsDir, { recursive: true });
  const writeArtifact = async (angle) => writeFile(path.join(findingsDir, `${angle}.json`), await reviewArtifact(buildGateEmitPlanPath({ ...id, tmpRoot }), angle), "utf8");
  for (const angle of finished) await writeArtifact(angle);
  return { id, tmpRoot, emitArgs, wave1, findingsDir, writeArtifact, contextPath: buildGateContextPath({ ...id, tmpRoot }) };
}

test("each unit's emitted work order tells the reviewer to stamp its own executionIdentity on every angle artifact", async () => {
  await withTmpDir(async (repoRoot) => {
    const { wave1 } = await setupThreeAngleRound(repoRoot, []);
    for (const unit of wave1) {
      const prompt = await readFile(unit.promptPath.startsWith("/") ? unit.promptPath : path.join(repoRoot, unit.promptPath), "utf8");
      assert.match(prompt, new RegExp(`Stamp \`"executionIdentity": "${unit.executionIdentity}"\` on every angle findings artifact`));
    }
  });
});

test("each unit's dispatchPrompt names the checkout that holds its index entry, and a pull from another repository works", async () => {
  await withTmpDir(async (rawB) => withTmpDir(async (rawA) => {
    const [repoB, repoA] = [await realpath(rawB), await realpath(rawA)];
    initGitFixture(repoA, { branch: "main" });
    initGitFixture(repoB, { branch: "main" });
    const { wave1 } = await setupThreeAngleRound(repoB);
    for (const unit of wave1) {
      assert.equal(unit.dispatchPrompt, `Run \`dev-loops-run --repo-root ${repoB} scripts/github/pull-work-order.mjs ${unit.executionIdentity}\`; follow its printed work order exactly. Exit 1: report its JSON verbatim, stop.`);
      assert.ok(existsSync(executionIndexPath(path.join(repoB, "tmp"), unit.executionIdentity)));
    }
    const unit = wave1[0];
    const [, ...args] = /`([^`]+)`/.exec(unit.dispatchPrompt)[1].split(" ");
    const pulled = spawnSync("node", [path.resolve(".claude/bin/dev-loops-run"), ...args], { encoding: "utf8", cwd: repoA });
    assert.equal(pulled.status, 0, pulled.stdout + pulled.stderr);
    assert.equal(pulled.stdout, await readFile(unit.promptPath, "utf8"));
    assert.ok(existsSync(pullReceiptPath(path.join(repoB, "tmp"), unit.workOrderRef, unit.executionIdentity)));
    assert.equal(existsSync(path.join(repoA, "tmp", "work-order-receipts")), false);
  }));
});

test("fan-in accepts the resumed units and the retried unit of a --pending --retry-crashed round (#3661)", async () => {
  await withTmpDir(async (repoRoot) => {
    const { id, tmpRoot, emitArgs, wave1, findingsDir, writeArtifact, contextPath } =await setupThreeAngleRound(repoRoot, ["srp", "soc"]);
    // The wave-1 reviewers pulled their work orders before the retry round was emitted.
    const pull = async (unit) => {
      const pulled = await runPullCli(unit, { cwd: repoRoot });
      assert.equal(pulled.status, 0, pulled.stdout + pulled.stderr);
    };
    for (const unit of wave1.filter((w) => w.angles[0] !== "pr-description")) await pull(unit);
    for (const angle of ["srp", "soc"]) await writeArtifact(angle);
    const retry = await runEmitInProcess([...emitArgs, "--pending", "--retry-crashed", "pr-description"], { cwd: repoRoot });
    assert.equal(retry.status, 0, retry.stderr || retry.stdout);
    await pull(JSON.parse(retry.stdout).units[0]);
    // Results must be newer than their receipts, so they are written after the pulls.
    for (const angle of ["srp", "soc", "pr-description"]) await writeArtifact(angle);
    // The records-floor needs one reviewer sentinel that records the briefing prefix hash.
    const prefixHash = createHash("sha256").update(await readFile(contextPath.replace(/\.json$/, ".briefing-prefix.txt"))).digest("hex");
    await writeFile(path.join(tmpRoot, `checkpoint-context-sentinel-draft-gate-srp-${HEAD_SHA}.json`), JSON.stringify({ scope: "draft-gate-srp", prefixHash }), "utf8");
    const payload = await consolidateGateFanin({ ...parseConsolidateFaninCliArgs(["--findings-dir", findingsDir, "--emit-plan", buildGateEmitPlanPath({ ...id, tmpRoot }), "--gate", id.gate, "--head-sha", HEAD_SHA, "--out", path.join(repoRoot, "out", "findings.json"), "--ledger-out", path.join(repoRoot, "out", "ledger.json"), "--tmp-root", tmpRoot]), repoRoot });
    assert.equal(payload.ok, true);
    assert.equal(payload.overallVerdict, "clean");
  });
});

test("a --pending emit drops nothing when the context was rebuilt after the artifacts (#3661)", async () => {
  await withTmpDir(async (repoRoot) => {
    const { id, tmpRoot, emitArgs, contextPath } = await setupThreeAngleRound(repoRoot);
    const later = new Date(Date.now() + 60_000);
    await utimes(contextPath, later, later);
    const pending = await runEmitInProcess([...emitArgs, "--pending"], { cwd: repoRoot });
    assert.equal(pending.status, 0, pending.stderr || pending.stdout);
    assert.equal(JSON.parse(pending.stdout).units.length, 3);
    assert.equal(JSON.parse(await readFile(buildGateEmitPlanPath({ ...id, tmpRoot }), "utf8")).units.length, 3);
  });
});

test("a --pending emit with every unit finished refuses with fan-in recovery and keeps the keyed plan (#3661)", async () => {
  await withTmpDir(async (repoRoot) => {
    const round = await setupThreeAngleRound(repoRoot);
    const { id, tmpRoot, emitArgs, contextPath } = round;
    await pullFinished(round, repoRoot, ["srp", "soc", "pr-description"]);
    const past = new Date(Date.now() - 60_000);
    await utimes(contextPath, past, past);
    const pending = await runEmitInProcess([...emitArgs, "--pending"], { cwd: repoRoot });
    assert.notEqual(pending.status, 0);
    const refusal = JSON.parse(pending.stdout);
    assert.equal(refusal.ok, false);
    assert.match(refusal.error, /already finished at this head/);
    assert.match(refusal.recovery, /consolidate-fanin/);
    assert.equal(JSON.parse(await readFile(buildGateEmitPlanPath({ ...id, tmpRoot }), "utf8")).units.length, 3);
  });
});

test("a --pending emit whose keyed-plan restore fails returns the structured refusal (#3661)", async () => {
  await withTmpDir(async (repoRoot) => {
    const round = await setupThreeAngleRound(repoRoot);
    const { tmpRoot, contextPath } = round;
    await pullFinished(round, repoRoot, ["srp", "soc", "pr-description"]);
    const past = new Date(Date.now() - 60_000);
    await utimes(contextPath, past, past);
    const writes = [];
    const lines = [];
    const origWrite = process.stdout.write;
    process.stdout.write = (chunk) => { lines.push(String(chunk)); return true; };
    let status;
    try {
      status = await main(["--repo", REPO, "--pr", PR, "--gate", "draft_gate", "--head-sha", HEAD_SHA, "--pending"], {
        tmpRootDefault: tmpRoot,
        ledgerTmpRootDefault: tmpRoot,
        persistPlan: async (file) => { writes.push(file); throw Object.assign(new Error("simulated EACCES"), { code: "EACCES" }); },
      });
    } finally {
      process.stdout.write = origWrite;
    }
    assert.equal(status, 1);
    assert.equal(writes.length, 1);
    const refusal = JSON.parse(lines.join(""));
    assert.equal(refusal.ok, false);
    assert.match(refusal.error, /restoring the keyed emit plan failed: simulated EACCES/);
    assert.match(refusal.recovery, /\.prior sidecar/);
  });
});

test("a full emission whose context has no groups refuses with zero units and does not restore the prior plan (3884)", async () => {
  await withTmpDir(async (repoRoot) => {
    const { id, tmpRoot, emitArgs, contextPath } = await setupThreeAngleRound(repoRoot);
    const artifact = JSON.parse(await readFile(contextPath, "utf8"));
    artifact.fanout = { ...artifact.fanout, groups: [], pendingGroups: [] };
    await writeFile(contextPath, JSON.stringify(artifact), "utf8");
    const full = await runEmitInProcess(emitArgs, { cwd: repoRoot });
    assert.notEqual(full.status, 0);
    assert.match(JSON.parse(full.stdout).error, /resolves zero units/);
    assert.equal(existsSync(buildGateEmitPlanPath({ ...id, tmpRoot })), false, "no prior plan is restored outside --pending");
  });
});

// Review thread PRRT_kwDOScHU786_37ek: after a crash between judge re-emission and the findings-log write, the rebuild reports no `rejudge` and every angle has a completed artifact.
// With no keyed emit plan, runbook step 7 emits that round without --pending (the full emission retires it) and --pending resolves zero pending units and refuses.
// With a keyed plan and no findings log, step 7 adds --pending, which restores the plan and returns the fan-in recovery.
test("emitter re-entry at a head where every angle is completed and no rejudge is reported: the full emission succeeds, --pending refuses with zero units", async () => {
  await withTmpDir(async (repoRoot) => {
    const gate = "draft_gate";
    const angles = ["scope", "determinism"];
    await writeFile(path.join(repoRoot, ".devloops"), JSON.stringify({ version: 1, gates: { draft: { angles: [{ name: "holistic", enabled: false }, { name: "pr-description", enabled: false }] }, fanout: { groups: [{ name: "process", angles: ["scope"] }, { name: "design-input", angles: ["determinism"] }] } } }), "utf8");
    const { config, errors } = await loadDevLoopConfig({ repoRoot });
    assert.deepEqual(errors, []);
    const id = { repo: REPO, pr: Number(PR), gate, headSha: HEAD_SHA };
    const prBody = "## Summary\nA body.";
    const build = async () => {
      const completedAngles = await readCompletedAnglesForHead({ ...id, tmpRoot: "tmp", prBodySha256: createHash("sha256").update(renderPrBodyRead(prBody)).digest("hex") }, { repoRoot, config });
      const options = parseWriteGateContextCliArgs(["--repo", REPO, "--pr", PR, "--gate", gate, "--head-sha", HEAD_SHA, "--angles", JSON.stringify(angles), "--pr-body", prBody]);
      return writeGateContext({ ...options, config, fanoutDispatch: resolveFanoutDispatch(config, "draft", angles, { completedAngles }) }, { repoRoot });
    };
    const emit = (extra) => runEmitInProcess(["--repo", REPO, "--pr", PR, "--gate", gate, "--head-sha", HEAD_SHA, ...extra], { cwd: repoRoot });
    const first = await build();
    assert.equal(first.rejudge, undefined);
    const findingsDir = buildGateReviewsDir({ ...id, tmpRoot: path.join(repoRoot, "tmp") });
    await mkdir(findingsDir, { recursive: true });
    for (const angle of angles) await writeFile(path.join(findingsDir, `${angle}.json`), JSON.stringify({ angle, verdict: "clean", headSha: HEAD_SHA, findings: [] }), "utf8");
    // The crash resume rebuilds the context: every angle is completed, so nothing is pending and no rejudge is reported.
    const rebuilt = await build();
    assert.equal(rebuilt.rejudge, undefined);
    assert.deepEqual(rebuilt.artifact.fanout.pendingGroups, []);
    const pending = await emit(["--pending"]);
    assert.equal(pending.status, 1, pending.stdout);
    assert.match(pending.stdout, /resolves zero units/);
    const full = await emit([]);
    assert.equal(full.status, 0, full.stderr || full.stdout);
    const payload = JSON.parse(full.stdout);
    assert.equal(payload.count, 2);
    assert.deepEqual(payload.units.map((unit) => unit.angles).sort(), [["determinism"], ["scope"]]);
  });
});

// Issue 4819: the body-only rerun reads the operator decisions and stamps its round.
// `alpha` and `beta` are in no shipped group, and their prompts read no PR body.
const RERUN_UNITS = [{ name: "contradiction-lens", angles: ["contradiction-lens"] }, { name: "alpha", angles: ["alpha"] }, { name: "beta", angles: ["beta"] }];
const RERUN_BODY_ITEM = { angle: "alpha", severity: "medium", summary: "body", judgeDisposition: "act", remedyKind: "pr_body" };
const RERUN_CODE_ITEM = { angle: "beta", severity: "medium", summary: "code", files: ["src/a.mjs"], line: 1, judgeDisposition: "act" };
const RERUN_ARGS = ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA];
const rerunPlanPath = (tmpDir) => path.join(tmpDir, buildGateEmitPlanPath({ repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, tmpRoot: "tmp" }));
const rerunLogPath = (tmpDir) => path.join(tmpDir, buildLogPath({ repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, tmpRoot: "tmp" }));
const rerunReviewsDir = (tmpDir) => path.join(tmpDir, buildGateReviewsDir({ repo: REPO, pr: PR, gate: GATE, headSha: HEAD_SHA, tmpRoot: "tmp" }));
const readRerunPlan = async (tmpDir) => JSON.parse(await readFile(rerunPlanPath(tmpDir), "utf8"));

// A finished round at the head with a posted ledger of `findings` that read an older PR body.
async function postedRerunRound(tmpDir, findings) {
  await writeAnglePrompts(tmpDir, ["alpha", "beta"]);
  // Per-angle mode, so the ledger writer's base units are the emitted units.
  await writeFile(path.join(tmpDir, ".devloops"), `${await readFile(path.join(tmpDir, ".devloops"), "utf8")}      - name: pr-checklist\n        enabled: false\n      - name: holistic\n        enabled: false\n  fanout:\n    mode: per-angle\n`, "utf8");
  await seedBundle(tmpDir, { fanout: { groups: RERUN_UNITS, pendingGroups: RERUN_UNITS }, artifactExtra: { requiredReads: [{ kind: "pr-body", path: "tmp/pr-body.md", sha256: "b".repeat(64) }] } });
  const first = spawnEmitCli(RERUN_ARGS, { cwd: tmpDir });
  if (first.status !== 0) throw new Error(`first emission: ${first.stderr}${first.stdout}`);
  await mkdir(rerunReviewsDir(tmpDir), { recursive: true });
  for (const { name } of RERUN_UNITS) {
    await writeFile(path.join(tmpDir, "tmp", `${CHECKPOINT_SENTINEL_PREFIX}pre-approval-gate-${name}-${HEAD_SHA}.json`), "{}", "utf8");
    await writeFile(path.join(rerunReviewsDir(tmpDir), `${name}.json`), await reviewArtifact(rerunPlanPath(tmpDir), name), "utf8");
  }
  const { roundId, bodyOnlyRerun } = await readRerunPlan(tmpDir);
  assert.equal(bodyOnlyRerun, undefined);
  await mkdir(path.dirname(rerunLogPath(tmpDir)), { recursive: true });
  await writeFile(rerunLogPath(tmpDir), JSON.stringify({ repo: REPO, pr: Number(PR), gate: GATE, headSha: HEAD_SHA, verdict: "findings_present", loggedAt: "2026-01-01T00:00:00.000Z", prBodySha256: "a".repeat(64), roundIdentity: { roundId, completed: true }, findings }), "utf8");
}

const writeRerunFocus = async (tmpDir, decision) => {
  const focus = path.join(tmpDir, "focus.json");
  await writeFile(focus, JSON.stringify({ items: [{ fingerprint: fingerprintFinding(RERUN_CODE_ITEM), decision }] }), "utf8");
  return ["--operator-focus-file", focus];
};

// The ledger writer over the emitted plan: one reviewer per unit, no findings.
async function writeRerunLog(tmpDir) {
  const plan = await readRerunPlan(tmpDir);
  const perAngle = plan.units.flatMap((unit, i) => unit.angles.map((angle) => ({ angle, reviewer: `r${i}`, model: "m" })));
  return writeWithFaninProvenance({ repo: REPO, pr: Number(PR), gate: GATE, headSha: HEAD_SHA, verdict: "clean", findings: "[]", executionMode: "fanout_fanin",
    provenance: JSON.stringify({ distinctReviewers: plan.units.length, perAngle }), tmpRoot: path.join(tmpDir, "tmp") }, { repoRoot: tmpDir });
}

const rerunCounts = async (tmpDir) => Promise.all([false, true].map((includeLiveCurrentHead) =>
  countCapRounds({ repo: REPO, pr: Number(PR), gate: GATE, headSha: HEAD_SHA, tmpRoot: path.join(tmpDir, "tmp") }, { repoRoot: tmpDir, includeLiveCurrentHead })));

for (const decision of ["defer", "reject: not a defect"]) {
  test(`4819: a mixed ledger with an operator ${decision.split(":")[0]} retires the round and stamps the body-only rerun, which counts no cap round`, async () => {
    await withTmpDir(async (tmpDir) => {
      await postedRerunRound(tmpDir, [RERUN_BODY_ITEM, RERUN_CODE_ITEM]);
      const without = spawnEmitCli(RERUN_ARGS, { cwd: tmpDir });
      assert.equal(without.status, 1, without.stdout);
      assert.match(JSON.parse(without.stdout).error, /a verdict is already recorded/);
      // Before the rerun: the poster names round 1 for the posted round (no live read gives 2, the next one).
      assert.deepEqual(await rerunCounts(tmpDir), [1, 2]);
      const rerun = spawnEmitCli([...RERUN_ARGS, ...await writeRerunFocus(tmpDir, decision)], { cwd: tmpDir });
      assert.equal(rerun.status, 0, rerun.stderr || rerun.stdout);
      assert.deepEqual(JSON.parse(rerun.stdout).units.map((unit) => unit.name), ["contradiction-lens", "alpha"]);
      assert.equal((await readRerunPlan(tmpDir)).bodyOnlyRerun, true);
      assert.equal((await writeRerunLog(tmpDir)).log.bodyOnlyRerun, true);
      assert.deepEqual(await rerunCounts(tmpDir), [1, 2]);
    });
  });
}

test("4819: the rerun of a list with only PR-body items gives the same counts as before the rerun", async () => {
  await withTmpDir(async (tmpDir) => {
    await postedRerunRound(tmpDir, [RERUN_BODY_ITEM]);
    const rerun = spawnEmitCli(RERUN_ARGS, { cwd: tmpDir });
    assert.equal(rerun.status, 0, rerun.stderr || rerun.stdout);
    await writeRerunLog(tmpDir);
    assert.deepEqual(await rerunCounts(tmpDir), [1, 2]);
  });
});

test("4819: a --pending emission after a stop between the retirement and the new plan stamps the rerun, and a later --pending keeps the stamp", async () => {
  await withTmpDir(async (tmpDir) => {
    await postedRerunRound(tmpDir, [RERUN_BODY_ITEM, RERUN_CODE_ITEM]);
    await rename(rerunLogPath(tmpDir), rerunLogPath(tmpDir).replace(/\.json$/, ".round-1.json"));
    for (const { name } of RERUN_UNITS) await rm(path.join(rerunReviewsDir(tmpDir), `${name}.json`));
    const args = [...RERUN_ARGS, "--pending", ...await writeRerunFocus(tmpDir, "defer")];
    for (let run = 1; run <= 2; run++) {
      const resumed = spawnEmitCli(args, { cwd: tmpDir });
      assert.equal(resumed.status, 0, resumed.stderr || resumed.stdout);
      assert.equal((await readRerunPlan(tmpDir)).bodyOnlyRerun, true, `run ${run}`);
    }
  });
});

test("4819: a full round that started before the decision gets no stamp when --pending resumes it with the focus file", async () => {
  await withTmpDir(async (tmpDir) => {
    await postedRerunRound(tmpDir, [RERUN_BODY_ITEM, RERUN_CODE_ITEM]);
    await rename(rerunLogPath(tmpDir), rerunLogPath(tmpDir).replace(/\.json$/, ".round-1.json"));
    const full = spawnEmitCli(RERUN_ARGS, { cwd: tmpDir });
    assert.equal(full.status, 0, full.stderr || full.stdout);
    assert.equal((await readRerunPlan(tmpDir)).bodyOnlyRerun, undefined);
    const resumed = spawnEmitCli([...RERUN_ARGS, "--pending", ...await writeRerunFocus(tmpDir, "defer")], { cwd: tmpDir });
    assert.equal(resumed.status, 0, resumed.stderr || resumed.stdout);
    assert.equal((await readRerunPlan(tmpDir)).bodyOnlyRerun, undefined);
    assert.equal((await writeRerunLog(tmpDir)).log.bodyOnlyRerun, undefined);
  });
});

for (const [name, prior] of [["unreadable", "{"], ["without a roundId", "{}"]]) {
  test(`4819: a --pending emission with a prior plan that is ${name} gives no stamp`, async () => {
    await withTmpDir(async (tmpDir) => {
      await postedRerunRound(tmpDir, [RERUN_BODY_ITEM, RERUN_CODE_ITEM]);
      await rename(rerunLogPath(tmpDir), rerunLogPath(tmpDir).replace(/\.json$/, ".round-1.json"));
      for (const { name: unit } of RERUN_UNITS) await rm(path.join(rerunReviewsDir(tmpDir), `${unit}.json`));
      await writeFile(rerunPlanPath(tmpDir), prior, "utf8");
      const resumed = spawnEmitCli([...RERUN_ARGS, "--pending", ...await writeRerunFocus(tmpDir, "defer")], { cwd: tmpDir });
      assert.equal(resumed.status, 0, resumed.stderr || resumed.stdout);
      assert.equal((await readRerunPlan(tmpDir)).bodyOnlyRerun, undefined);
    });
  });
}

test("4819: a --pending emission whose prior plan cannot be read, other than absent, gives no stamp", async () => {
  await withTmpDir(async (tmpDir) => {
    await postedRerunRound(tmpDir, [RERUN_BODY_ITEM, RERUN_CODE_ITEM]);
    await rename(rerunLogPath(tmpDir), rerunLogPath(tmpDir).replace(/\.json$/, ".round-1.json"));
    for (const { name: unit } of RERUN_UNITS) await rm(path.join(rerunReviewsDir(tmpDir), `${unit}.json`));
    // The plan is absent (ENOENT) and its sidecar is a directory (EISDIR).
    await rm(rerunPlanPath(tmpDir));
    await rm(`${rerunPlanPath(tmpDir)}.prior`, { force: true });
    await mkdir(`${rerunPlanPath(tmpDir)}.prior`);
    const resumed = spawnEmitCli([...RERUN_ARGS, "--pending", ...await writeRerunFocus(tmpDir, "defer")], { cwd: tmpDir });
    assert.equal(resumed.status, 0, resumed.stderr || resumed.stdout);
    assert.equal((await readRerunPlan(tmpDir)).bodyOnlyRerun, undefined);
  });
});
