import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { classifyFile } from "@dev-loops/core/analysis/diff-analyzer";
import { loadDevLoopConfigStrict } from "@dev-loops/core/config";
import { resolveGateAngleContract } from "@dev-loops/core/loop/gate-dispatch-policy";

import {
  buildCarryForwardPlan,
  deriveBaseUnits,
  main,
  parseResolveAngleCarryForwardCliArgs,
  planOverWriterUnits,
  runGitCommand,
} from "../../scripts/github/resolve-angle-carry-forward.mts";
import { writeSealed } from "../../scripts/github/_gate-artifact-seal.mts";
import { resolveGateArtifactTmpRoot } from "../../scripts/loop/_repo-root-resolver.mts";
import { useGhBridge } from "../_helpers.mjs";
import { buildLogPath, checkProvenanceAngleCoverage, parseProvenanceJson } from "../../scripts/github/write-gate-findings-log.mts";
import { buildCarryForwardPlanPath } from "../../scripts/github/_gate-artifact-paths.mts";
import { readGateContext } from "../../scripts/github/_gate-context-reader.mts";
import { main as writeGateContextMain, unionMustRerunAngles, unionRationale } from "../../scripts/github/write-gate-context.mts";
import { readFullLabel, resolveHeadAngles } from "../../scripts/github/_gate-angles.mts";
import { captureDiffFromBase } from "../../scripts/lib/git-delta.mts";

// Scrub inherited global/system git config and any leaked GIT_DIR/GIT_WORK_TREE
// so host-side commit signing, hooks, templates, or an exported repo pointer
// cannot steer these fixtures. Same convention as the other CLI git fixtures.
const GIT_FIXTURE_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_DIR: undefined,
  GIT_WORK_TREE: undefined,
};

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: GIT_FIXTURE_ENV });
}

test("async Git runner waits for close after a spawn error", async () => {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  let settled = false;
  const result = runGitCommand(["status"], {
    repoRoot: process.cwd(),
    spawnImpl: () => child,
  });
  result.finally(() => { settled = true; }).catch(() => {});

  const spawnError = new Error("spawn failed");
  child.emit("error", spawnError);
  await Promise.resolve();
  assert.equal(settled, false);
  child.emit("close", -1);
  await assert.rejects(result, spawnError);
});

test("async Git runner preserves UTF-8 split across stream chunks", async () => {
  const child = new EventEmitter();
  child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
  const result = runGitCommand(["status"], { repoRoot: process.cwd(), spawnImpl: () => child });
  const bytes = Buffer.from("M\tdocs/café.md\n");
  child.stdout.emit("data", bytes.subarray(0, 11)); child.stdout.emit("data", bytes.subarray(11));
  child.emit("close", 0);
  assert.equal((await result).stdout, "M\tdocs/café.md\n");
});

test("async Git runner surfaces the close signal and keeps a null exit code as 1", async () => {
  const child = new EventEmitter();
  child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
  const result = runGitCommand(["merge-base"], { repoRoot: process.cwd(), spawnImpl: () => child });
  child.emit("close", null, "SIGTERM");
  const { code, signal } = await result;
  assert.equal(code, 1);
  assert.equal(signal, "SIGTERM");
  const clean = runGitCommand(["merge-base"], { repoRoot: process.cwd(), spawnImpl: () => child });
  child.emit("close", 1, null);
  assert.equal((await clean).signal, null);
});

// Run the CLI main() against a repoRoot and return the parsed JSON result it
// writes to stdout (default emitResult mode).
// No CLI test spawns gh: the GitHub bridge answers the label read like an offline host (fail closed to labelled) unless a test passes `run`.
const OFFLINE = { run: async () => ({ code: 1, stdout: "", stderr: "offline" }), evaluateSize: async () => null };

async function runMain(argv, { repoRoot, run = OFFLINE.run, ...deps }) {
  useGhBridge(run);
  const chunks = [];
  const orig = process.stdout.write;
  process.stdout.write = (chunk) => { chunks.push(String(chunk)); return true; };
  try {
    await main(argv, { repoRoot, evaluateSize: OFFLINE.evaluateSize, ...deps });
  } finally {
    process.stdout.write = orig;
  }
  return JSON.parse(chunks.join(""));
}

// Run main() capturing stdout+stderr and the exit code, WITHOUT parsing — for the
// fail-closed paths where main writes an error and sets process.exitCode = 1.
async function runMainRaw(argv, { repoRoot, run = OFFLINE.run, ...deps }) {
  useGhBridge(run);
  const out = [];
  const err = [];
  const origOut = process.stdout.write;
  const origErr = process.stderr.write;
  const origExit = process.exitCode;
  process.stdout.write = (chunk) => { out.push(String(chunk)); return true; };
  process.stderr.write = (chunk) => { err.push(String(chunk)); return true; };
  process.exitCode = 0;
  try {
    await main(argv, { repoRoot, evaluateSize: OFFLINE.evaluateSize, ...deps });
    return { stdout: out.join(""), stderr: err.join(""), exitCode: process.exitCode };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
    process.exitCode = origExit;
  }
}

async function makeCarryForwardRepo({ mandatoryAngles = [], optionalAngles = [], perAngle, mutate, verdict = "clean", findings = [], maxAnglesPerGroup = 1, noGroups = false, baseUnitsOnly = false,executionMode }) {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "carry-forward-cli-"));
  git(repoRoot, ["init", "-q"]);
  git(repoRoot, ["config", "user.email", "test@example.com"]);
  git(repoRoot, ["config", "user.name", "Test"]);
  const angleEntries = [
    ...mandatoryAngles.map((name) => `      - name: ${name}\n        mandatory: true`),
    // ADR 3977: every prior angle the fixture records sits in the draft pool, or the plan drops it.
    ...[...new Set([...optionalAngles, ...(perAngle ?? []).map((a) => a.angle)])].filter((name) => !mandatoryAngles.includes(name)).map((name) => `      - name: ${name}`),
  ];
  const angleLines = angleEntries.length > 0 ? angleEntries.join("\n") : "      []";
  await writeFile(
    path.join(repoRoot, ".devloops.yaml"),
    // maxAnglesPerGroup 1 keeps each ungrouped angle its own base unit, so a fresh mandatory angle never shares a unit with a carried one.
    `version: 1\ngates:\n  fanout:\n    maxAnglesPerGroup: ${maxAnglesPerGroup}\n${noGroups ? "    groups: []\n" : ""}${baseUnitsOnly ? "    sizeTiers: []\n    maxConcurrent: 25\n" : ""}  draft:\n    angles:\n${angleLines}\n`,
    "utf8",
  );
  const base = {
    "src/foo.mjs": "export function foo() { return 1; }\n",
    "docs/guide.md": "# Guide\n",
  };
  for (const [rel, content] of Object.entries(base)) {
    const abs = path.join(repoRoot, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, content, "utf8");
  }
  git(repoRoot, ["add", "-A"]);
  git(repoRoot, ["commit", "-q", "-m", "base"]);
  const prevHead = git(repoRoot, ["rev-parse", "HEAD"]).trim().toLowerCase();

  await mutate(repoRoot);
  git(repoRoot, ["add", "-A"]);
  git(repoRoot, ["commit", "-q", "-m", "delta"]);
  const headSha = git(repoRoot, ["rev-parse", "HEAD"]).trim().toLowerCase();

  // Prior findings-log recorded at prevHead (clean by default; a caller may
  // pass verdict: "findings_present" + matching findings to pin the same
  // fail-closed guard against a findings_present prior verdict, issue #2017).
  const logPath = path.join(repoRoot, buildLogPath({ repo: "o/n", pr: 7, gate: "draft_gate", headSha: prevHead, tmpRoot: "tmp" }));
  await mkdir(path.dirname(logPath), { recursive: true });
  await writeFile(logPath, JSON.stringify({
    headSha: prevHead,
    verdict,
    executionMode,
    // No perAngle means no provenance, the shape of a real inline ledger.
    provenance: perAngle && { distinctReviewers: perAngle.length, perAngle },
    findings,
  }), "utf8");

  return { repoRoot, prevHead, headSha };
}

const cleanLog = {
  headSha: "aaaaaaa",
  verdict: "clean",
  provenance: {
    distinctReviewers: 3,
    perAngle: [
      { angle: "correctness", reviewer: "review-a" },
      { angle: "coverage", reviewer: "review-b" },
      { angle: "docs", reviewer: "review-c" },
    ],
  },
};

test("runtime pin stays unknown and invalidates clean angle carry-forward", () => {
  assert.equal(classifyFile(".node-version"), "unknown");
  const plan = buildCarryForwardPlan({ log: cleanLog, changedFiles: [".node-version"] });
  assert.deepEqual(plan.carried, []);
  assert.deepEqual(plan.mustRerun.map((entry) => entry.angle), ["correctness", "coverage", "docs"]);
});

const bodyFinding = (angle) => ({ angle, severity: "major", summary: "x" });
const withFindings = (log, findings) => ({ ...log, verdict: "findings_present", findings });

test("buildCarryForwardPlan skips the synthetic copilot-body finding and leaves every angle clean", () => {
  const plan = buildCarryForwardPlan({ log: withFindings(cleanLog, [bodyFinding("copilot-body")]), changedFiles: ["docs/guide.md"] });
  assert.deepEqual(plan.carried.map((c) => c.angle).sort(), ["correctness", "coverage"]);
  for (const entry of plan.carried) {
    assert.equal(entry.prevVerdict, undefined);
    assert.equal(entry.findings, undefined);
  }
  assert.deepEqual(plan.mustRerun.map((m) => m.angle), ["docs"]);
});

test("buildCarryForwardPlan attributes copilot-body to configured perAngle rows of that name and re-runs them", () => {
  const log = withFindings({
    ...cleanLog,
    provenance: {
      distinctReviewers: 2,
      perAngle: [
        { angle: "copilot-body", reviewer: "review-z" },
        { angle: "copilot-body-delta-at-abc1234", reviewer: "review-z" },
      ],
    },
  }, [bodyFinding("copilot-body")]);
  const plan = buildCarryForwardPlan({ log, changedFiles: ["docs/guide.md"] });
  assert.deepEqual(plan.carried, []);
  assert.deepEqual(plan.mustRerun.map((m) => m.angle).sort(), ["copilot-body", "copilot-body-delta-at-abc1234"]);
  for (const entry of plan.mustRerun) assert.match(entry.reason, /not carry-forward-eligible/);
});

test("buildCarryForwardPlan re-runs non-synthetic or case-drifted copilot-body angles", () => {
  for (const angle of ["copilot-body-x", "Copilot-Body"]) {
    const plan = buildCarryForwardPlan({ log: withFindings(cleanLog, [bodyFinding(angle)]), changedFiles: ["docs/guide.md"] });
    assert.ok(plan.mustRerun.some((m) => m.angle === angle), `${angle} must re-run`);
  }
});

test("buildCarryForwardPlan carries a base unit whole or not at all (base_unit_rerun)", () => {
  const delta = { log: cleanLog, changedFiles: ["docs/guide.md"] };
  const names = (list) => list.map((e) => e.angle).sort();
  // A unit with a re-run member (docs) pulls every carried member into mustRerun.
  const whole = buildCarryForwardPlan({ ...delta, baseUnits: [["correctness", "coverage", "docs"]] });
  assert.deepEqual(whole.carried, []);
  assert.deepEqual(names(whole.mustRerun), ["correctness", "coverage", "docs"]);
  assert.deepEqual(whole.mustRerun.filter((m) => m.angle !== "docs").map((m) => m.reason), ["base_unit_rerun", "base_unit_rerun"]);
  // A unit with no re-run member still carries every eligible angle.
  const split = buildCarryForwardPlan({ ...delta, baseUnits: [["correctness", "coverage"], ["docs"]] });
  assert.deepEqual(names(split.carried), ["correctness", "coverage"]);
  // A mandatory angle and an operator --rerun-angle each pull their whole unit.
  const mandatory = buildCarryForwardPlan({ log: cleanLog, changedFiles: [], deltaComplete: true, alwaysRerun: ["docs"], baseUnits: [["correctness", "docs"], ["coverage"]] });
  assert.deepEqual(names(mandatory.carried), ["coverage"]);
  const operator = buildCarryForwardPlan({ log: cleanLog, changedFiles: [], deltaComplete: true, rerunAngles: ["coverage"], baseUnits: [["correctness", "coverage"], ["docs"]] });
  assert.deepEqual(names(operator.carried), ["docs"]);
  assert.equal(operator.mustRerun.find((m) => m.angle === "correctness").reason, "base_unit_rerun");
});

test("buildCarryForwardPlan moves the docs-surface unit whole when contract-surface, a fresh angle or a delta-suffixed angle re-runs", () => {
  const unit = [["link-check", "config-drift", "contract-surface"]];
  const log = { headSha: "aaaaaaa", verdict: "clean", provenance: { distinctReviewers: 3, perAngle: [
    { angle: "link-check", reviewer: "r1" }, { angle: "config-drift", reviewer: "r2" }, { angle: "contract-surface", reviewer: "r3" },
  ] } };
  const rerunOnly = (plan) => plan.mustRerun.map((m) => `${m.angle}:${m.reason}`).sort();
  const viaMandatory = buildCarryForwardPlan({ log, changedFiles: [], deltaComplete: true, alwaysRerun: ["contract-surface"], baseUnits: unit });
  assert.deepEqual(viaMandatory.carried, []);
  assert.deepEqual(rerunOnly(viaMandatory).filter((r) => !r.startsWith("contract-surface")), ["config-drift:base_unit_rerun", "link-check:base_unit_rerun"]);
  // A fresh always-re-run angle with no prior row re-runs its unit's carried members.
  const fresh = buildCarryForwardPlan({ log, changedFiles: [], deltaComplete: true, alwaysRerun: ["docs"], baseUnits: [[...unit[0], "docs"]] });
  assert.deepEqual(fresh.carried, []);
  assert.equal(fresh.mustRerun.length, 3);
  // A delta-suffixed angle re-runs and counts toward its base angle's unit, so a carried member moves with it.
  const suffixed = { ...log, provenance: { distinctReviewers: 3, perAngle: [
    { angle: "link-check-delta-at-abc1234", reviewer: "r1" }, { angle: "config-drift", reviewer: "r2" }, { angle: "contract-surface", reviewer: "r3" },
  ] } };
  const plan = buildCarryForwardPlan({ log: suffixed, changedFiles: [], deltaComplete: true, alwaysRerun: ["contract-surface"], baseUnits: unit });
  assert.deepEqual(plan.carried, []);
  assert.deepEqual(plan.mustRerun.map((m) => m.angle).sort(), ["config-drift", "contract-surface", "link-check-delta-at-abc1234"]);
  assert.equal(plan.mustRerun.find((m) => m.angle === "config-drift").reason, "base_unit_rerun");
});

test("buildCarryForwardPlan moves the docs-surface unit whole when a delta touches only contract-surface, and carries all three when it touches none", () => {
  const log = { headSha: "aaaaaaa", verdict: "clean", provenance: { distinctReviewers: 3, perAngle: [
    { angle: "link-check", reviewer: "r1" }, { angle: "config-drift", reviewer: "r2" }, { angle: "contract-surface", reviewer: "r3" },
  ] } };
  const baseUnits = [["link-check", "config-drift", "contract-surface"]];
  // A source file is claimed by contract-surface alone, so the delta drives the unit's re-run.
  const touched = buildCarryForwardPlan({ log, changedFiles: ["src/foo.mjs"], deltaComplete: true, baseUnits });
  assert.deepEqual(touched.carried, []);
  assert.deepEqual(touched.mustRerun.filter((m) => m.angle !== "contract-surface").map((m) => `${m.angle}:${m.reason}`).sort(), ["config-drift:base_unit_rerun", "link-check:base_unit_rerun"]);
  // A test file touches none of the three surfaces, so the unit has no re-run member and all three carry.
  const untouched = buildCarryForwardPlan({ log, changedFiles: ["test/foo.test.mjs"], deltaComplete: true, baseUnits });
  assert.deepEqual(untouched.carried.map((c) => c.angle).sort(), ["config-drift", "contract-surface", "link-check"]);
  assert.deepEqual(untouched.mustRerun, []);
});

test("CLI derives base units over the prior angles plus the always-re-run angles", async () => {
  // docs is mandatory with no prior row; link-check shares its shipped docs-surface unit, so it must not carry.
  const { repoRoot, prevHead, headSha } = await makeCarryForwardRepo({
    mandatoryAngles: ["docs"],
    perAngle: [{ angle: "link-check", reviewer: "review-a" }, { angle: "correctness", reviewer: "review-b" }],
    mutate: async (root) => {
      await writeFile(path.join(root, "src/foo.mjs"), "export function foo() { return 2; }\n", "utf8");
    },
  });
  try {
    const result = await runMain([
      "--repo", "o/n", "--pr", "7", "--gate", "draft_gate", "--prev-head", prevHead, "--head-sha", headSha,
    ], { repoRoot });
    assert.equal(result.ok, true);
    assert.ok(!result.carried.some((c) => c.angle === "link-check"), "link-check shares docs-surface with the fresh docs angle");
    assert.equal(result.mustRerun.find((m) => m.angle === "link-check")?.reason, "base_unit_rerun");
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("buildCarryForwardPlan re-runs a carried angle whose unit holds a resolved angle that is new at this head", () => {
  const log = { headSha: "aaaaaaa", verdict: "clean", provenance: { distinctReviewers: 2, perAngle: [
    { angle: "link-check", reviewer: "r1" }, { angle: "config-drift", reviewer: "r2" },
  ] } };
  const baseUnits = [["link-check", "config-drift", "contract-surface"]];
  const args = { log, changedFiles: [], deltaComplete: true, baseUnits };
  assert.deepEqual(buildCarryForwardPlan(args).carried.map((c) => c.angle), ["link-check", "config-drift"]);
  const plan = buildCarryForwardPlan({ ...args, freshAngles: ["link-check", "contract-surface"] });
  assert.deepEqual(plan.carried, []);
  assert.deepEqual(plan.mustRerun.map((m) => `${m.angle}:${m.reason}`).sort(), ["config-drift:base_unit_rerun", "link-check:base_unit_rerun"]);
});

test("CLI derives base units over the angles the head resolves, so a group member new at this head re-runs its carried sibling", async () => {
  const { repoRoot, prevHead, headSha } = await makeCarryForwardRepo({
    optionalAngles: ["link-check", "contract-surface", "correctness"],
    perAngle: [{ angle: "link-check", reviewer: "review-a" }, { angle: "correctness", reviewer: "review-b" }],
    // No size tier and a unit count below maxConcurrent: nothing packs, so the writer's fanout.groups are the base units.
    baseUnitsOnly: true,
    mutate: async (root) => {
      await writeFile(path.join(root, "src/foo.mjs"), "export function foo() { return 2; }\n", "utf8");
    },
  });
  try {
    // The base diff (origin/main...HEAD) resolves the head's angles; the fixture has no remote, so point the ref at the first commit.
    git(repoRoot, ["update-ref", "refs/remotes/origin/main", prevHead]);
    // Resolver and writer read the same unlabelled PR, so neither applies gate:full.
    const run = async (_command, args) => ({ code: 0, stdout: JSON.stringify(args[1] === "view" ? { body: "b", closingIssuesReferences: [], baseRefName: "main", labels: [] } : { body: "b" }), stderr: "" });
    const result = await runMain([
      "--repo", "o/n", "--pr", "7", "--gate", "draft_gate", "--prev-head", prevHead, "--head-sha", headSha,
    ], { repoRoot, run });
    assert.equal(result.ok, true);
    assert.equal(result.mustRerun.find((m) => m.angle === "link-check")?.reason, "base_unit_rerun");
    // The writer at the same head derives the same base units as the resolver's own head resolution and grouping.
    useGhBridge(run);
    const id = { repo: "o/n", pr: 7, gate: "draft_gate", headSha };
    await writeGateContextMain(["--repo", id.repo, "--pr", "7", "--gate", id.gate, "--head-sha", headSha, "--base", "origin/main"], { repoRoot, run, checkBaseFreshness: async () => ({ ok: true, status: "base_current", base: "main" }) });
    const units = (await readGateContext(id, { repoRoot })).fanout.groups.map((g) => g.angles);
    const { config } = await loadDevLoopConfigStrict({ repoRoot });
    const { pool } = resolveGateAngleContract(config, "draft");
    const { recommendedAngles } = await resolveHeadAngles(config, id.gate, {
      diff: captureDiffFromBase("origin/main", { repoRoot }), fullLabel: false, sizeOutcome: await OFFLINE.evaluateSize(), checkFloors: true, seamInput: id,
    }, repoRoot);
    const unitAngles = [...recommendedAngles, ...[...result.carried, ...result.mustRerun].map((a) => a.angle)];
    assert.deepEqual(units, deriveBaseUnits(config, "draft", pool, unitAngles));
    assert.deepEqual([...units.find((angles) => angles.includes("link-check"))].sort(), ["contract-surface", "link-check"]);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("planOverWriterUnits derives the units over the writer's angle set: a touched prior angle the head no longer resolves does not shift the auto-chunk boundary", () => {
  // Default maxAnglesPerGroup (5), no configured groups: ungrouped angles chunk by position.
  const pool = ["link-check", "correctness", "coverage", "determinism", "state-concurrency", "input-validation"];
  const config = { gates: { fanout: { groups: [] } } };
  const deriveUnits = (angles) => deriveBaseUnits(config, "draft", pool, angles);
  const log = { headSha: "aaaaaaa", verdict: "clean", provenance: { distinctReviewers: 6, perAngle: pool.map((angle) => ({ angle, reviewer: `r-${angle}` })) } };
  // The delta touches link-check's docs surface; the head resolves the first four code angles, not link-check.
  const fixedAngles = pool.slice(1, 5);
  const plan = planOverWriterUnits({
    priorAngles: pool, fixedAngles, deriveUnits,
    buildPlan: (baseUnits) => buildCarryForwardPlan({ log, changedFiles: ["docs/guide.md"], deltaComplete: true, baseUnits, freshAngles: fixedAngles }),
  });
  assert.deepEqual(plan.mustRerun.map((m) => m.angle), ["link-check"]);
  const carried = new Set(plan.carried.map((c) => c.angle));
  assert.deepEqual([...carried].sort(), pool.slice(1).sort());
  // The writer sees the resolved angles plus the carried ones; every unit over that set is wholly carried, so no dispatch unit splits one.
  for (const unit of deriveUnits([...fixedAngles, ...carried])) assert.ok(unit.every((a) => carried.has(a)), `unit ${unit} is split`);
});

// The shipped groups keep code angles out of base units with always-run and mandatory angles, so a doc-only delta carries them whole (issue 2332).
test("a contract-doc-only delta carries the code angles and re-runs the doc and always-run angles under the shipped groups", async () => {
  const { config } = await loadDevLoopConfigStrict({ repoRoot: path.resolve(import.meta.dirname, "../..") });
  const { pool, mandatoryAngles } = resolveGateAngleContract(config, "draft");
  const codeAngles = ["scope", "correctness", "input-validation", "coverage", "determinism", "state-concurrency", "threat-model"];
  const rerunAngles = ["docs", "link-check", "contract-surface", "dry", "holistic", "kiss", "yagni", "pr-description", "gate-evidence"];
  const head = pool.filter((a) => [...codeAngles, ...rerunAngles].includes(a));
  assert.ok(codeAngles.every((a) => head.includes(a)), "the head resolves every code angle");
  const log = { headSha: "aaaaaaa", verdict: "clean", provenance: { distinctReviewers: head.length, perAngle: head.map((angle) => ({ angle, reviewer: `r-${angle}` })) } };
  const deriveUnits = (angles) => deriveBaseUnits(config, "draft", pool, angles);
  const plan = (changedFiles) => planOverWriterUnits({
    priorAngles: head, fixedAngles: [...mandatoryAngles, "pr-description", "gate-evidence"], deriveUnits,
    buildPlan: (baseUnits) => buildCarryForwardPlan({ log, changedFiles, deltaComplete: true, alwaysRerun: mandatoryAngles, baseUnits, freshAngles: [] }),
  });
  const docOnly = plan(["skills/docs/gate-review-comment-contract.md"]);
  assert.deepEqual(docOnly.carried.map((c) => c.angle).sort(), codeAngles.sort());
  assert.deepEqual(docOnly.mustRerun.map((m) => m.angle).sort(), head.filter((a) => !codeAngles.includes(a)).sort());
  assert.ok(docOnly.mustRerun.every((m) => m.reason !== "base_unit_rerun" || !codeAngles.includes(m.angle)));
  // A code-file delta re-runs every code angle.
  const codeDelta = plan(["packages/core/src/loop/gate-carry-forward.mts"]);
  assert.deepEqual(codeDelta.carried.map((c) => c.angle).filter((a) => codeAngles.includes(a)), []);
  assert.ok(codeAngles.every((a) => codeDelta.mustRerun.some((m) => m.angle === a)));
});

test("CLI label read: a labelled, an unlabelled and a failing gh read each resolve through the injected runner", async () => {
  const labelled = { code: 0, stdout: JSON.stringify({ labels: [{ name: "gate:full" }] }), stderr: "" };
  const unlabelled = { code: 0, stdout: JSON.stringify({ labels: [] }), stderr: "" };
  const calls = [];
  const resolved = async (run) => {
    const { repoRoot, prevHead, headSha } = await makeCarryForwardRepo({
      optionalAngles: ["link-check", "contract-surface", "correctness"],
      perAngle: [{ angle: "link-check", reviewer: "review-a" }, { angle: "correctness", reviewer: "review-b" }],
      mutate: async (root) => { await writeFile(path.join(root, "src/foo.mjs"), "export function foo() { return 2; }\n", "utf8"); },
    });
    try {
      git(repoRoot, ["update-ref", "refs/remotes/origin/main", prevHead]);
      return await runMain(["--repo", "o/n", "--pr", "7", "--gate", "draft_gate", "--prev-head", prevHead, "--head-sha", headSha], { repoRoot, run });
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  };
  const reasonOfLinkCheck = (result) => result.mustRerun.find((m) => m.angle === "link-check")?.reason;
  for (const answer of [labelled, unlabelled, { code: 1, stdout: "", stderr: "boom" }]) {
    const result = await resolved(async (...args) => { calls.push(args); return answer; });
    assert.equal(result.ok, true);
    if (answer !== unlabelled) assert.equal(reasonOfLinkCheck(result), "base_unit_rerun");
  }
  assert.equal(calls.length, 3);
});

test("readFullLabel reads the label: unlabelled is false, labelled is true, an ENOENT runner fails closed with the error", async () => {
  const answer = (labels) => async () => ({ code: 0, stdout: JSON.stringify({ labels }), stderr: "" });
  const read = (run) => {
    useGhBridge(run);
    return readFullLabel({ repo: "o/n", pr: 7 });
  };
  assert.deepEqual(await read(answer([])), { fullLabel: false });
  assert.deepEqual(await read(answer([{ name: "gate:full" }])), { fullLabel: true });
  // gate:adversarial is reported beside fullLabel, which stays false, so the angle selection does not change.
  assert.deepEqual(await read(answer([{ name: "gate:adversarial" }])), { fullLabel: false, secondModelLabel: true });
  const missing = Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" });
  const closed = await read(async () => { throw missing; });
  assert.equal(closed.fullLabel, true);
  assert.match(closed.error.message, /spawn gh ENOENT/);
  await assert.rejects(read(async () => { throw new ReferenceError("x is not defined"); }), ReferenceError);
});

test("CLI label read: an unreadable answer fails closed to labelled and a programming error propagates", async () => {
  const { repoRoot, prevHead, headSha } = await makeCarryForwardRepo({
    optionalAngles: ["link-check", "contract-surface", "correctness"],
    perAngle: [{ angle: "link-check", reviewer: "review-a" }, { angle: "correctness", reviewer: "review-b" }],
    mutate: async (root) => { await writeFile(path.join(root, "src/foo.mjs"), "export function foo() { return 2; }\n", "utf8"); },
  });
  try {
    git(repoRoot, ["update-ref", "refs/remotes/origin/main", prevHead]);
    const argv = ["--repo", "o/n", "--pr", "7", "--gate", "draft_gate", "--prev-head", prevHead, "--head-sha", headSha];
    const badJson = await runMain(argv, { repoRoot, run: async () => ({ code: 0, stdout: "not json", stderr: "" }) });
    assert.equal(badJson.mustRerun.find((m) => m.angle === "link-check")?.reason, "base_unit_rerun");
    const failed = await runMainRaw(argv, { repoRoot, run: async () => { throw new TypeError("not a gh failure"); } });
    assert.equal(failed.exitCode, 1);
    assert.match(failed.stderr, /not a gh failure/);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("CLI size-budget read: a throwing size-budget read does not abort the resolver", async () => {
  const { repoRoot, prevHead, headSha } = await makeCarryForwardRepo({
    optionalAngles: ["link-check", "contract-surface", "correctness"],
    perAngle: [{ angle: "link-check", reviewer: "review-a" }, { angle: "correctness", reviewer: "review-b" }],
    mutate: async (root) => { await writeFile(path.join(root, "src/foo.mjs"), "export function foo() { return 2; }\n", "utf8"); },
  });
  try {
    git(repoRoot, ["update-ref", "refs/remotes/origin/main", prevHead]);
    let asked = 0;
    const result = await runMain(["--repo", "o/n", "--pr", "7", "--gate", "draft_gate", "--prev-head", prevHead, "--head-sha", headSha], { repoRoot, evaluateSize: async () => { asked++; throw new Error("size read failed"); } });
    assert.equal(asked, 1);
    assert.equal(result.ok, true);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("buildCarryForwardPlan carries code angles on a doc-only delta, marks provenance honestly", () => {
  const plan = buildCarryForwardPlan({ log: cleanLog, changedFiles: ["docs/guide.md"] });
  assert.equal(plan.prevHead, "aaaaaaa");
  const carriedAngles = plan.carried.map((c) => c.angle).sort();
  assert.deepEqual(carriedAngles, ["correctness", "coverage"]);
  // Carried verdict records the prior head + the prior reviewer (not fabricated).
  const correctness = plan.carried.find((c) => c.angle === "correctness");
  assert.equal(correctness.carriedFromHead, "aaaaaaa");
  assert.equal(correctness.reviewer, "review-a");
  // docs angle's surface changed -> must re-run.
  assert.deepEqual(plan.mustRerun.map((m) => m.angle), ["docs"]);
});

test("buildCarryForwardPlan carries the FULL reviewer identity (dispatchId/model), not just reviewer", () => {
  // Prior entry recorded its identity under dispatchId (no `reviewer`) — the
  // provenance contract counts dispatchId as a reviewer identity, so the carried
  // entry must preserve it or distinctReviewers breaks at the new head.
  const log = {
    headSha: "aaaaaaa",
    verdict: "clean",
    provenance: {
      distinctReviewers: 2,
      perAngle: [
        { angle: "correctness", dispatchId: "dispatch-42", model: "opus" },
        { angle: "docs", reviewer: "review-c" },
      ],
    },
  };
  const plan = buildCarryForwardPlan({ log, changedFiles: ["docs/guide.md"] });
  const correctness = plan.carried.find((c) => c.angle === "correctness");
  assert.equal(correctness.carriedFromHead, "aaaaaaa");
  assert.equal(correctness.dispatchId, "dispatch-42");
  assert.equal(correctness.model, "opus");
  assert.ok(!("reviewer" in correctness), "no fabricated reviewer when the prior entry had none");
});

test("buildCarryForwardPlan re-runs code angles but carries the docs angle on a code delta", () => {
  const plan = buildCarryForwardPlan({ log: cleanLog, changedFiles: ["src/foo.mjs"] });
  // Code delta touches correctness + coverage surfaces; docs surface untouched.
  assert.deepEqual(plan.mustRerun.map((m) => m.angle).sort(), ["correctness", "coverage"]);
  assert.deepEqual(plan.carried.map((c) => c.angle), ["docs"]);
});

test("buildCarryForwardPlan re-runs every angle when an incremental config change was reduced away", () => {
  for (const incrementalFiles of [[".devloops"], [".devloops", "other.txt"]]) {
    const plan = buildCarryForwardPlan({ log: cleanLog, changedFiles: [], incrementalFiles, deltaComplete: true });
    assert.deepEqual(plan.carried, []);
    assert.deepEqual(plan.mustRerun.map((entry) => entry.angle), ["correctness", "coverage", "docs"]);
    assert.ok(plan.mustRerun.every((entry) => /config.source/i.test(entry.reason)));
  }
});

test("CLI re-runs all angles when reviewed config is reverted to base", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "carry-forward-config-revert-"));
  try {
    git(repoRoot, ["init", "-q", "-b", "main"]);
    git(repoRoot, ["config", "user.email", "test@example.com"]);
    git(repoRoot, ["config", "user.name", "Test"]);
    const configPath = path.join(repoRoot, ".devloops.yaml");
    const baseConfig = "version: 1\ngates:\n  draft:\n    angles:\n      - name: docs\n";
    await writeFile(configPath, baseConfig);
    git(repoRoot, ["add", "-A"]);
    git(repoRoot, ["commit", "-q", "-m", "base"]);
    git(repoRoot, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    await writeFile(configPath, `${baseConfig}  preApproval: {}\n`);
    git(repoRoot, ["add", "-A"]);
    git(repoRoot, ["commit", "-q", "-m", "reviewed config"]);
    const prevHead = git(repoRoot, ["rev-parse", "HEAD"]).trim().toLowerCase();
    await writeFile(configPath, baseConfig);
    git(repoRoot, ["add", "-A"]);
    git(repoRoot, ["commit", "-q", "-m", "revert config"]);
    const headSha = git(repoRoot, ["rev-parse", "HEAD"]).trim().toLowerCase();
    const logPath = path.join(repoRoot, buildLogPath({ repo: "o/n", pr: 7, gate: "draft_gate", headSha: prevHead, tmpRoot: "tmp" }));
    await mkdir(path.dirname(logPath), { recursive: true });
    await writeFile(logPath, JSON.stringify({ ...cleanLog, headSha: prevHead }));
    const result = await runMain(["--repo", "o/n", "--pr", "7", "--gate", "draft_gate", "--prev-head", prevHead, "--head-sha", headSha, "--tmp-root", "tmp"], { repoRoot });
    assert.equal(result.ok, true);
    assert.deepEqual(result.deltaChangedFiles, [".devloops.yaml"]);
    assert.deepEqual(result.carried, []);
    assert.deepEqual(result.mustRerun.map((entry) => entry.angle), ["correctness", "coverage", "docs"]);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("buildCarryForwardPlan fails closed on a non-carry-forward-eligible or missing prior log", () => {
  assert.throws(() => buildCarryForwardPlan({ log: null, changedFiles: ["docs/x.md"] }), /not found or unreadable/);
  assert.throws(
    () => buildCarryForwardPlan({ log: { ...cleanLog, verdict: "blocked" }, changedFiles: ["docs/x.md"] }),
    /not carry-forward-eligible \(clean or findings_present\)/,
  );
  assert.throws(
    () => buildCarryForwardPlan({ log: { headSha: "aaaaaaa", verdict: "clean", provenance: { distinctReviewers: 0, perAngle: [] } }, changedFiles: ["docs/x.md"] }),
    /no provenance\.perAngle reviewers/,
  );
  // A fan-out log with no reviewer rows is a corrupt ledger: the refusal stays untagged.
  assert.throws(
    () => buildCarryForwardPlan({ log: { headSha: "aaaaaaa", verdict: "clean", executionMode: "fanout_fanin", provenance: { distinctReviewers: 0, perAngle: [] } }, changedFiles: ["docs/x.md"] }),
    (error) => /no provenance\.perAngle reviewers/.test(error.message) && error.carryForwardRefusal === undefined,
  );
});

test("buildCarryForwardPlan refuses an inline prior round as an eligibility refusal", () => {
  const inline = { headSha: "aaaaaaa", verdict: "clean", executionMode: "inline_single_agent", findings: [] };
  for (const log of [inline, { ...inline, provenance: cleanLog.provenance }]) {
    assert.throws(
      () => buildCarryForwardPlan({ log, changedFiles: ["docs/x.md"] }),
      (error) => /inline_single_agent/.test(error.message) && error.carryForwardRefusal === true,
    );
  }
});

test("CLI records the full-fallback plan marker on an inline prior round", async () => {
  const { repoRoot, prevHead, headSha } = await makeCarryForwardRepo({
    executionMode: "inline_single_agent",
    mutate: async (root) => { await writeFile(path.join(root, "docs/guide.md"), "# Guide\n\nmore.\n", "utf8"); },
  });
  try {
    const { exitCode, stderr } = await runMainRaw([
      "--repo", "o/n", "--pr", "7", "--gate", "draft_gate", "--prev-head", prevHead, "--head-sha", headSha,
    ], { repoRoot });
    assert.equal(exitCode, 1);
    assert.match(stderr, /inline_single_agent/);
    const planPath = path.join(repoRoot, buildCarryForwardPlanPath({ repo: "o/n", pr: 7, gate: "draft_gate", headSha, tmpRoot: "tmp" }));
    const persisted = JSON.parse(await readFile(planPath, "utf8"));
    assert.equal(persisted.ok, false);
    assert.equal(persisted.fallback, true);
    assert.equal(persisted.headSha, headSha);
    assert.deepEqual(persisted.carried, []);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

// #2017: a prior findings_present ROUND (not just a clean one) is
// carry-forward-eligible at the overall-verdict guard when it carries proof —
// a non-empty `findings` array — of which angle(s) it is still blocking on
// (covered by the dedicated carry-with-findings tests below).
//
// Copilot review (PR #2019): a "findings_present" round with NO findings array
// (or an empty one) is inconsistent with fan-in semantics — findings_present
// implies at least one recorded finding — and is indistinguishable from a
// truncated/corrupt log. Accepting it would silently carry every angle forward
// as individually clean, dropping whatever finding the round actually raised.
// Refuse the whole plan instead (fail-closed, matching the other whole-log
// refusals in this file) so the round takes a full re-fan.
test("buildCarryForwardPlan fails closed on a findings_present prior log with no findings array (issue #2019 Copilot)", () => {
  assert.throws(
    () => buildCarryForwardPlan({ log: { ...cleanLog, verdict: "findings_present" }, changedFiles: ["docs/guide.md"] }),
    /verdict is "findings_present" but its findings field is/,
  );
});

test("buildCarryForwardPlan fails closed on a findings_present prior log with an empty findings array (issue #2019 Copilot)", () => {
  assert.throws(
    () => buildCarryForwardPlan({ log: { ...cleanLog, verdict: "findings_present", findings: [] }, changedFiles: ["docs/guide.md"] }),
    /verdict is "findings_present" but its findings field is/,
  );
});

test("buildCarryForwardPlan fails closed on a malformed prior-log headSha (no bad carriedFromHead stamp)", () => {
  for (const badHead of [undefined, null, "", "not-a-sha", "zzzz", "aaa", 1234567]) {
    assert.throws(
      () => buildCarryForwardPlan({ log: { ...cleanLog, headSha: badHead }, changedFiles: ["docs/guide.md"] }),
      /headSha .* not a 7-64 char hex SHA/,
      `headSha=${JSON.stringify(badHead)} must fail closed`,
    );
  }
});

test("buildCarryForwardPlan never carries an alwaysRerun angle even when the delta is outside its surface", () => {
  // `docs` surface is `docs`; a code-only delta does not touch it, so it would
  // carry — but passing it in alwaysRerun (a configured mandatory angle) forces
  // it to re-run.
  const plan = buildCarryForwardPlan({ log: cleanLog, changedFiles: ["src/foo.mjs"], alwaysRerun: ["docs"] });
  assert.ok(!plan.carried.some((c) => c.angle === "docs"), "docs must not be carried");
  assert.ok(plan.mustRerun.some((m) => m.angle === "docs"), "docs must re-run (mandatory)");
});

test("CLI loads the gate's configured mandatoryAngles and never carries them (fail-closed hole)", async () => {
  // `docs` is configured mandatory; the delta is code-only (outside docs' surface),
  // so without loading mandatoryAngles docs would be CARRIED. It must re-run.
  const { repoRoot, prevHead, headSha } = await makeCarryForwardRepo({
    mandatoryAngles: ["docs"],
    perAngle: [
      { angle: "correctness", reviewer: "review-a" },
      { angle: "docs", reviewer: "review-c" },
    ],
    mutate: async (root) => {
      await writeFile(path.join(root, "src/foo.mjs"), "export function foo() { return 2; }\n", "utf8");
    },
  });
  try {
    const result = await runMain([
      "--repo", "o/n", "--pr", "7", "--gate", "draft_gate", "--prev-head", prevHead, "--head-sha", headSha,
    ], { repoRoot });
    assert.equal(result.ok, true);
    const carried = result.carried.map((c) => c.angle);
    const rerun = result.mustRerun.map((m) => m.angle);
    assert.ok(!carried.includes("docs"), "configured mandatory docs must NOT be carried");
    assert.ok(rerun.includes("docs"), "configured mandatory docs must re-run");
    assert.ok(rerun.includes("correctness"), "code delta touches correctness surface");
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("CLI forces the RENAME_ONLY angles to re-run when the delta contains a rename", async () => {
  // Pure rename of a doc file: classifying the destination path alone would only
  // implicate docs; the rename must force scope/correctness/contract-surface/link-check too.
  const { repoRoot, prevHead, headSha } = await makeCarryForwardRepo({
    mandatoryAngles: [],
    perAngle: [
      { angle: "scope", reviewer: "review-a" },
      { angle: "correctness", reviewer: "review-b" },
      { angle: "determinism", reviewer: "review-c" },
    ],
    mutate: async (root) => {
      git(root, ["mv", "docs/guide.md", "docs/handbook.md"]);
    },
  });
  try {
    const result = await runMain([
      "--repo", "o/n", "--pr", "7", "--gate", "draft_gate", "--prev-head", prevHead, "--head-sha", headSha,
    ], { repoRoot });
    assert.equal(result.ok, true);
    const rerun = result.mustRerun.map((m) => m.angle);
    const carried = result.carried.map((c) => c.angle);
    // RENAME_ONLY-mapped angles present in the prior log must re-run.
    assert.ok(rerun.includes("scope"), "rename forces scope");
    assert.ok(rerun.includes("correctness"), "rename forces correctness");
    // determinism is not RENAME_ONLY-mapped, shares no base unit with scope or correctness, and its surface is untouched → carries.
    assert.ok(carried.includes("determinism"), "determinism carries (not a rename angle, surface untouched)");
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("CLI forces the RENAME_ONLY angles to re-run when the delta contains a rename (findings_present prior verdict)", async () => {
  // Same rename fail-closed guard as above, pinned against a findings_present
  // prior verdict (issue #2017): the rename guard must force RENAME_ONLY
  // angles to re-run regardless of whether the prior round was clean or
  // findings_present, and an unrelated angle's carried open finding must
  // re-run.
  const { repoRoot, prevHead, headSha } = await makeCarryForwardRepo({
    mandatoryAngles: [],
    perAngle: [
      { angle: "scope", reviewer: "review-a" },
      { angle: "correctness", reviewer: "review-b" },
      { angle: "coverage", reviewer: "review-c" },
    ],
    verdict: "findings_present",
    findings: [{ angle: "coverage", severity: "nice-to-have", summary: "still open" }],
    mutate: async (root) => {
      git(root, ["mv", "docs/guide.md", "docs/handbook.md"]);
    },
  });
  try {
    const result = await runMain([
      "--repo", "o/n", "--pr", "7", "--gate", "draft_gate", "--prev-head", prevHead, "--head-sha", headSha,
    ], { repoRoot });
    assert.equal(result.ok, true);
    const rerun = result.mustRerun.map((m) => m.angle);
    const carried = result.carried.map((c) => c.angle);
    // RENAME_ONLY-mapped angles present in the prior log must re-run even
    // though the prior round was findings_present, not clean.
    assert.ok(rerun.includes("scope"), "rename forces scope");
    assert.ok(rerun.includes("correctness"), "rename forces correctness");
    // coverage carries no clean verdict (it has an open finding), so it re-runs although its surface is untouched.
    assert.ok(!carried.includes("coverage"), "a findings_present angle never carries");
    assert.ok(rerun.includes("coverage"), "coverage re-runs");
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("CLI re-runs code angles on a DIVERGENT advance where the file equals the merge-base (two-dot delta, not three-dot)", async () => {
  // Divergent history: A reviews src/foo.mjs=v2; B is a SIBLING of the merge-base
  // where foo.mjs is back at v1 (== merge-base) plus a new doc. A three-dot diff
  // (base...HEAD == merge-base..B) would OMIT foo.mjs and wrongly carry the code
  // angles; the two-dot diff (base..HEAD) sees foo.mjs differs A vs B → re-run.
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "carry-forward-divergent-"));
  try {
    git(repoRoot, ["init", "-q"]);
    git(repoRoot, ["config", "user.email", "test@example.com"]);
    git(repoRoot, ["config", "user.name", "Test"]);
    await writeFile(path.join(repoRoot, ".devloops.yaml"), "version: 1\ngates:\n  draft: {}\n", "utf8");
    await mkdir(path.join(repoRoot, "src"), { recursive: true });
    await mkdir(path.join(repoRoot, "docs"), { recursive: true });
    // merge-base M: foo.mjs = v1
    await writeFile(path.join(repoRoot, "src/foo.mjs"), "export function foo() { return 1; }\n", "utf8");
    await writeFile(path.join(repoRoot, "docs/guide.md"), "# Guide\n", "utf8");
    git(repoRoot, ["add", "-A"]);
    git(repoRoot, ["commit", "-q", "-m", "merge-base"]);
    const mergeBase = git(repoRoot, ["rev-parse", "HEAD"]).trim();
    // Head A (reviewed): foo.mjs = v2
    git(repoRoot, ["checkout", "-q", "-b", "headA"]);
    await writeFile(path.join(repoRoot, "src/foo.mjs"), "export function foo() { return 2; }\n", "utf8");
    git(repoRoot, ["add", "-A"]);
    git(repoRoot, ["commit", "-q", "-m", "head A reviews foo=v2"]);
    const prevHead = git(repoRoot, ["rev-parse", "HEAD"]).trim().toLowerCase();
    // Head B: sibling of the merge-base — foo.mjs stays v1 (== merge-base), add a doc.
    git(repoRoot, ["checkout", "-q", "-b", "headB", mergeBase]);
    await writeFile(path.join(repoRoot, "docs/new.md"), "# New\n", "utf8");
    git(repoRoot, ["add", "-A"]);
    git(repoRoot, ["commit", "-q", "-m", "head B reverts foo, adds doc"]);
    const headSha = git(repoRoot, ["rev-parse", "HEAD"]).trim().toLowerCase();

    const perAngle = [
      { angle: "correctness", reviewer: "review-a" },
      { angle: "coverage", reviewer: "review-b" },
      { angle: "docs", reviewer: "review-c" },
    ];
    const logPath = path.join(repoRoot, buildLogPath({ repo: "o/n", pr: 7, gate: "draft_gate", headSha: prevHead, tmpRoot: "tmp" }));
    await mkdir(path.dirname(logPath), { recursive: true });
    await writeFile(logPath, JSON.stringify({ headSha: prevHead, verdict: "clean", provenance: { distinctReviewers: perAngle.length, perAngle } }), "utf8");

    const result = await runMain([
      "--repo", "o/n", "--pr", "7", "--gate", "draft_gate", "--prev-head", prevHead, "--head-sha", headSha,
    ], { repoRoot });
    assert.equal(result.ok, true);
    // Two-dot delta MUST contain foo.mjs even though it equals the merge-base on B's side.
    assert.ok(result.deltaChangedFiles.includes("src/foo.mjs"), "two-dot delta must include the file that differs A vs B");
    const rerun = result.mustRerun.map((m) => m.angle);
    const carried = result.carried.map((c) => c.angle);
    assert.ok(rerun.includes("correctness"), "correctness surface changed A→B → must re-run (would wrongly carry under three-dot)");
    assert.ok(rerun.includes("coverage"), "coverage surface changed A→B → must re-run");
    assert.ok(!carried.includes("correctness"), "correctness must NOT be carried on a divergent code change");
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("CLI carries code angles + Copilot convergence across an integrate-only base-move (#2292)", async () => {
  // Base-move re-gate: the PR (reviewed at prevHead touching docs only) merges
  // origin/main, which advanced another PR's src/other.mjs=v2. The merged-main
  // file must NOT force the code angles to re-run — every eligible angle and the
  // Copilot convergence carry forward, breaking the round-cap deadlock.
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "carry-forward-basemove-"));
  try {
    git(repoRoot, ["init", "-q", "-b", "main"]);
    git(repoRoot, ["config", "user.email", "test@example.com"]);
    git(repoRoot, ["config", "user.name", "Test"]);
    await writeFile(path.join(repoRoot, ".devloops.yaml"), "version: 1\ngates:\n  fanout:\n    maxAnglesPerGroup: 1\n  draft: {}\n", "utf8");
    await mkdir(path.join(repoRoot, "src"), { recursive: true });
    await mkdir(path.join(repoRoot, "docs"), { recursive: true });
    await writeFile(path.join(repoRoot, "src/foo.mjs"), "export const foo = 1;\n", "utf8");
    await writeFile(path.join(repoRoot, "src/other.mjs"), "export const other = 1;\n", "utf8");
    await writeFile(path.join(repoRoot, "docs/guide.md"), "# Guide\n", "utf8");
    git(repoRoot, ["add", "-A"]);
    git(repoRoot, ["commit", "-q", "-m", "fork"]);
    const fork = git(repoRoot, ["rev-parse", "HEAD"]).trim();

    // PR branch reviewed at prevHead: edits docs/guide.md only.
    git(repoRoot, ["checkout", "-q", "-b", "pr", fork]);
    await writeFile(path.join(repoRoot, "docs/guide.md"), "# Guide\n\nPR edit.\n", "utf8");
    git(repoRoot, ["add", "-A"]);
    git(repoRoot, ["commit", "-q", "-m", "PR round 1 (reviewed)"]);
    const prevHead = git(repoRoot, ["rev-parse", "HEAD"]).trim().toLowerCase();

    // main advances src/other.mjs=v2 (a file the PR never touched).
    git(repoRoot, ["checkout", "-q", "main"]);
    await writeFile(path.join(repoRoot, "src/other.mjs"), "export const other = 2;\n", "utf8");
    git(repoRoot, ["add", "-A"]);
    git(repoRoot, ["commit", "-q", "-m", "other PR merged to main"]);
    git(repoRoot, ["update-ref", "refs/remotes/origin/main", "HEAD"]);

    // Base-move: PR merges origin/main (clean, disjoint files).
    git(repoRoot, ["checkout", "-q", "pr"]);
    git(repoRoot, ["merge", "-q", "--no-edit", "origin/main"]);
    const headSha = git(repoRoot, ["rev-parse", "HEAD"]).trim().toLowerCase();

    const perAngle = [
      { angle: "correctness", reviewer: "review-a" },
      { angle: "coverage", reviewer: "review-b" },
    ];
    const logPath = path.join(repoRoot, buildLogPath({ repo: "o/n", pr: 7, gate: "draft_gate", headSha: prevHead, tmpRoot: "tmp" }));
    await mkdir(path.dirname(logPath), { recursive: true });
    await writeFile(logPath, JSON.stringify({ headSha: prevHead, verdict: "clean", provenance: { distinctReviewers: perAngle.length, perAngle } }), "utf8");

    const result = await runMain([
      "--repo", "o/n", "--pr", "7", "--gate", "draft_gate", "--prev-head", prevHead, "--head-sha", headSha,
    ], { repoRoot });
    assert.equal(result.ok, true);
    // The already-merged main file is excluded from the delta basis entirely.
    assert.deepEqual(result.deltaChangedFiles, [], "integrate-only base-move contributes no PR-own surface");
    const carried = result.carried.map((c) => c.angle).sort();
    assert.deepEqual(carried, ["correctness", "coverage"], "both code angles carry (no re-review of already-merged main code)");
    assert.equal(result.mustRerun.length, 0, "nothing must re-run on an integrate-only base-move");
    assert.equal(result.copilotConvergence.carryForward, true, "Copilot convergence carries across the base-move");
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("CLI excludes against the CONFIGURED base branch, not a hardcoded origin/main (#2292 fail-open fix)", async () => {
  // A repo whose base is `release-1` (workflow.baseBranch) must reduce against
  // origin/release-1. A stale/unrelated origin/main must NOT be used — else a
  // file identical to origin/main but different from the true base would be
  // wrongly excluded (unsafe carry). Here the merged-base file lands on
  // release-1; origin/main is a DECOY that never saw it.
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "carry-forward-basebranch-"));
  try {
    git(repoRoot, ["init", "-q", "-b", "release-1"]);
    git(repoRoot, ["config", "user.email", "test@example.com"]);
    git(repoRoot, ["config", "user.name", "Test"]);
    await writeFile(path.join(repoRoot, ".devloops.yaml"), "version: 1\nworkflow:\n  baseBranch: release-1\ngates:\n  fanout:\n    maxAnglesPerGroup: 1\n  draft: {}\n", "utf8");
    await mkdir(path.join(repoRoot, "src"), { recursive: true });
    await mkdir(path.join(repoRoot, "docs"), { recursive: true });
    await writeFile(path.join(repoRoot, "src/other.mjs"), "export const other = 1;\n", "utf8");
    await writeFile(path.join(repoRoot, "docs/guide.md"), "# Guide\n", "utf8");
    git(repoRoot, ["add", "-A"]);
    git(repoRoot, ["commit", "-q", "-m", "fork"]);
    const fork = git(repoRoot, ["rev-parse", "HEAD"]).trim();
    // A DECOY origin/main pinned at the fork (never sees other.mjs=v2).
    git(repoRoot, ["update-ref", "refs/remotes/origin/main", fork]);

    git(repoRoot, ["checkout", "-q", "-b", "pr", fork]);
    await writeFile(path.join(repoRoot, "docs/guide.md"), "# Guide\n\nPR edit.\n", "utf8");
    git(repoRoot, ["add", "-A"]);
    git(repoRoot, ["commit", "-q", "-m", "PR round 1 (reviewed)"]);
    const prevHead = git(repoRoot, ["rev-parse", "HEAD"]).trim().toLowerCase();

    // release-1 advances src/other.mjs=v2 (already-merged base commit).
    git(repoRoot, ["checkout", "-q", "release-1"]);
    await writeFile(path.join(repoRoot, "src/other.mjs"), "export const other = 2;\n", "utf8");
    git(repoRoot, ["add", "-A"]);
    git(repoRoot, ["commit", "-q", "-m", "other PR merged to release-1"]);
    git(repoRoot, ["update-ref", "refs/remotes/origin/release-1", "HEAD"]);

    // Base-move: PR merges origin/release-1.
    git(repoRoot, ["checkout", "-q", "pr"]);
    git(repoRoot, ["merge", "-q", "--no-edit", "origin/release-1"]);
    const headSha = git(repoRoot, ["rev-parse", "HEAD"]).trim().toLowerCase();

    const perAngle = [{ angle: "correctness", reviewer: "review-a" }, { angle: "coverage", reviewer: "review-b" }];
    const logPath = path.join(repoRoot, buildLogPath({ repo: "o/n", pr: 7, gate: "draft_gate", headSha: prevHead, tmpRoot: "tmp" }));
    await mkdir(path.dirname(logPath), { recursive: true });
    await writeFile(logPath, JSON.stringify({ headSha: prevHead, verdict: "clean", provenance: { distinctReviewers: perAngle.length, perAngle } }), "utf8");

    const result = await runMain([
      "--repo", "o/n", "--pr", "7", "--gate", "draft_gate", "--prev-head", prevHead, "--head-sha", headSha,
    ], { repoRoot });
    assert.equal(result.ok, true);
    // other.mjs's HEAD blob equals origin/release-1 (the true base) → excluded.
    assert.deepEqual(result.deltaChangedFiles, [], "integrate-only base-move against the CONFIGURED base contributes no PR-own surface");
    assert.deepEqual(result.carried.map((c) => c.angle).sort(), ["correctness", "coverage"], "code angles carry against the configured base branch");
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("CLI fails closed when --head-sha does not match the worktree HEAD (wrong worktree)", async () => {
  const { repoRoot, prevHead } = await makeCarryForwardRepo({
    mandatoryAngles: [],
    perAngle: [{ angle: "correctness", reviewer: "review-a" }],
    mutate: async (root) => {
      await writeFile(path.join(root, "src/foo.mjs"), "export function foo() { return 2; }\n", "utf8");
    },
  });
  try {
    // A syntactically valid SHA that is NOT the worktree HEAD → delta would resolve
    // against the wrong head while the plan claims to be for this --head-sha.
    const bogusHead = "0".repeat(40);
    const { stdout, stderr, exitCode } = await runMainRaw([
      "--repo", "o/n", "--pr", "7", "--gate", "draft_gate", "--prev-head", prevHead, "--head-sha", bogusHead,
    ], { repoRoot });
    assert.equal(exitCode, 1, "must fail closed");
    assert.equal(stdout, "", "no carry-forward plan is emitted on mismatch");
    // stderr may also carry ambient git warnings under the test env's GIT_CONFIG,
    // so match the fail-closed error substring rather than JSON-parsing the stream.
    assert.match(stderr, /"ok":false/);
    assert.match(stderr, /does not match --head-sha/);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

// AC4 (issue 2175): a genuine FIRST round has no prior findings-log at all —
// there is nothing to carry forward, so the CLI must fail closed rather than
// silently treating "no log" as "carry everything" or "carry nothing
// findings-wise". A caller reading this refusal threads NO --carried-angles
// into write-gate-context.mjs, so the round fans out in full — the same
// full-fan-out floor the "no prior verdict" cases already prove at the pure
// buildCarryForwardPlan layer, pinned here at the CLI's own file-read layer.
test("CLI fails closed (exit 1, prior gate findings-log not found) on a first round with no prior findings-log at all", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "carry-forward-first-round-"));
  try {
    git(repoRoot, ["init", "-q"]);
    git(repoRoot, ["config", "user.email", "test@example.com"]);
    git(repoRoot, ["config", "user.name", "Test"]);
    await writeFile(path.join(repoRoot, ".devloops.yaml"), "version: 1\ngates:\n  draft: {}\n", "utf8");
    git(repoRoot, ["add", "-A"]);
    git(repoRoot, ["commit", "-q", "-m", "base"]);
    const prevHead = git(repoRoot, ["rev-parse", "HEAD"]).trim().toLowerCase();
    await mkdir(path.join(repoRoot, "docs"), { recursive: true });
    await writeFile(path.join(repoRoot, "docs/guide.md"), "# Guide\n", "utf8");
    git(repoRoot, ["add", "-A"]);
    git(repoRoot, ["commit", "-q", "-m", "delta"]);
    const headSha = git(repoRoot, ["rev-parse", "HEAD"]).trim().toLowerCase();

    // Deliberately NO findings-log written at buildLogPath(prevHead, ...) —
    // the first round has no prior verdict to carry forward.
    const { stdout, stderr, exitCode } = await runMainRaw([
      "--repo", "o/n", "--pr", "7", "--gate", "draft_gate", "--prev-head", prevHead, "--head-sha", headSha,
    ], { repoRoot });
    assert.equal(exitCode, 1, "must fail closed");
    assert.equal(stdout, "", "no carry-forward plan is emitted when there is no prior log to carry from");
    assert.match(stderr, /"ok":false/);
    assert.match(stderr, /not found/);
    const { recovery } = JSON.parse(stderr);
    assert.ok(recovery.includes(`gate prior-heads`) && recovery.includes(`gate-prior-heads.mjs --repo o/n --pr 7 --gate draft_gate --head-sha ${headSha}`), recovery);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

// Move the fixture's live log at prevHead to its retained round-1 name, sealed and with a full ledger identity.
async function retireFixtureLog({ repoRoot, prevHead }, extra = {}) {
  const live = path.join(repoRoot, buildLogPath({ repo: "o/n", pr: 7, gate: "draft_gate", headSha: prevHead, tmpRoot: "tmp" }));
  const log = { ...JSON.parse(await readFile(live, "utf8")), repo: "o/n", pr: 7, gate: "draft_gate", ...extra };
  const retained = live.replace(/\.json$/, ".round-1.json");
  await writeSealed(retained, JSON.stringify(log));
  await rm(live);
  return { live, retained, log };
}

const resolveRetired = ({ repoRoot, prevHead, headSha }) => runMainRaw([
  "--repo", "o/n", "--pr", "7", "--gate", "draft_gate", "--prev-head", prevHead, "--head-sha", headSha,
], { repoRoot });

const retiredFixture = () => makeCarryForwardRepo({
  perAngle: [{ angle: "correctness", reviewer: "review-a" }],
  mutate: async (root) => { await writeFile(path.join(root, "docs/guide.md"), "# Guide\n\nmore.\n", "utf8"); },
});

const readPlan = async ({ repoRoot, headSha }) => JSON.parse(await readFile(path.join(repoRoot, buildCarryForwardPlanPath({ repo: "o/n", pr: 7, gate: "draft_gate", headSha, tmpRoot: "tmp" })), "utf8"));

test("CLI records the fallback plan when --prev-head has only a retained closed log", async () => {
  const fixture = await retiredFixture();
  try {
    await retireFixtureLog(fixture);
    const { exitCode, stderr } = await resolveRetired(fixture);
    assert.equal(exitCode, 1);
    assert.match(stderr, /retained/);
    const plan = await readPlan(fixture);
    assert.equal(plan.ok, false);
    assert.equal(plan.fallback, true);
    assert.equal(plan.prevHead, fixture.prevHead);
    assert.deepEqual(plan.carried, []);
  } finally {
    await rm(fixture.repoRoot, { recursive: true, force: true });
  }
});

test("CLI refuses with recovery and no plan when the only retained log of --prev-head is blocked", async () => {
  const fixture = await retiredFixture();
  try {
    await retireFixtureLog(fixture, { verdict: "blocked" });
    const { exitCode, stderr } = await resolveRetired(fixture);
    assert.equal(exitCode, 1);
    assert.match(stderr, /not found/);
    assert.match(JSON.parse(stderr).recovery, /gate prior-heads/);
    await assert.rejects(readPlan(fixture));
  } finally {
    await rm(fixture.repoRoot, { recursive: true, force: true });
  }
});

test("CLI stops on a retained log with a broken seal and records no plan", async () => {
  const fixture = await retiredFixture();
  try {
    const { retained, log } = await retireFixtureLog(fixture);
    await writeFile(retained, JSON.stringify({ ...log, verdict: "findings_present" }), "utf8");
    const { exitCode, stderr } = await resolveRetired(fixture);
    assert.equal(exitCode, 1);
    assert.equal(JSON.parse(stderr).code, "gate_artifact_out_of_band_write");
    await assert.rejects(readPlan(fixture));
  } finally {
    await rm(fixture.repoRoot, { recursive: true, force: true });
  }
});

test("CLI reads the live log when a retained log of --prev-head sits beside it", async () => {
  const fixture = await retiredFixture();
  try {
    const { live, log } = await retireFixtureLog(fixture);
    await writeFile(live, JSON.stringify(log), "utf8");
    const result = await runMain([
      "--repo", "o/n", "--pr", "7", "--gate", "draft_gate", "--prev-head", fixture.prevHead, "--head-sha", fixture.headSha,
    ], { repoRoot: fixture.repoRoot });
    assert.equal(result.ok, true);
    assert.deepEqual(result.carried.map((c) => c.angle), ["correctness"]);
  } finally {
    await rm(fixture.repoRoot, { recursive: true, force: true });
  }
});

test("--rerun-angle forces the named angle to re-run (operator_rerun), carries the rest, and records the reason in the plan (#2895 AC1, AC3)", async () => {
  // coverage shares the correctness-input base unit with correctness, so a clean determinism row is the carried one.
  const perAngle = [...cleanLog.provenance.perAngle, { angle: "determinism", reviewer: "review-d" }];
  const { repoRoot, prevHead, headSha } = await makeCarryForwardRepo({
    perAngle,
    mutate: (root) => writeFile(path.join(root, "docs/guide.md"), "# Guide\nmore\n", "utf8"),
  });
  try {
    const argv = ["--repo", "o/n", "--pr", "7", "--gate", "draft_gate", "--prev-head", prevHead, "--head-sha", headSha, "--tmp-root", "tmp"];
    const result = await runMain([...argv, "--rerun-angle", "correctness"], { repoRoot });
    assert.deepEqual(result.mustRerun.filter((m) => m.reason === "operator_rerun"), [{ angle: "correctness", reason: "operator_rerun" }]);
    assert.deepEqual(result.carried.map((c) => c.angle), ["determinism"]);
    const planPath = path.join(repoRoot, buildCarryForwardPlanPath({ repo: "o/n", pr: 7, gate: "draft_gate", headSha, tmpRoot: "tmp" }));
    assert.ok(JSON.parse(await readFile(planPath, "utf8")).mustRerun.some((m) => m.angle === "correctness" && m.reason === "operator_rerun"));

    // AC2: an unknown angle is refused with the typed error and no plan is left behind.
    assert.throws(() => buildCarryForwardPlan({ log: cleanLog, changedFiles: [], rerunAngles: ["nope"] }), { code: "unknown_rerun_angle" });
    const refused = await runMainRaw([...argv, "--rerun-angle", "nope"], { repoRoot });
    assert.equal(refused.exitCode, 1);
    const refusedErr = JSON.parse(refused.stderr);
    assert.equal(refusedErr.code, "unknown_rerun_angle");
    assert.match(refusedErr.error, /nope/);
    await assert.rejects(readFile(planPath, "utf8"), { code: "ENOENT" });
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("parseResolveAngleCarryForwardCliArgs collects a repeated --rerun-angle", () => {
  const opts = parseResolveAngleCarryForwardCliArgs([
    "--repo", "o/n", "--pr", "5", "--gate", "draft_gate", "--prev-head", "a".repeat(40), "--head-sha", "b".repeat(40),
    "--rerun-angle", "docs", "--rerun-angle", "coverage",
  ]);
  assert.deepEqual(opts.rerunAngles, ["docs", "coverage"]);
});

test("parseResolveAngleCarryForwardCliArgs requires the core args", () => {
  assert.throws(() => parseResolveAngleCarryForwardCliArgs(["--repo", "o/n"]), /Missing required arguments/);
  const fullPrevHead = "a".repeat(40);
  const fullHeadSha = "b".repeat(40);
  const opts = parseResolveAngleCarryForwardCliArgs([
    "--repo", "o/n", "--pr", "5", "--gate", "draft_gate", "--prev-head", fullPrevHead, "--head-sha", fullHeadSha,
  ]);
  assert.equal(opts.gate, "draft_gate");
  assert.equal(opts.prevHead, fullPrevHead);
  assert.equal(opts.headSha, fullHeadSha);
  // Default undefined (not "tmp") so an omitted --tmp-root reaches the
  // main-worktree ledger anchor at the prior-ledger read; a literal
  // "tmp" default would make that fallback dead for the normal CLI path and
  // hard-fail a re-gate from a linked worktree with "prior findings-log not found".
  assert.equal(opts.tmpRoot, undefined);
});

test("parseResolveAngleCarryForwardCliArgs rejects an abbreviated --head-sha (the resolver keys its plan artifact by the full SHA)", () => {
  assert.throws(
    () => parseResolveAngleCarryForwardCliArgs([
      "--repo", "o/n", "--pr", "5", "--gate", "draft_gate", "--prev-head", "a".repeat(40), "--head-sha", "bbbbbbb",
    ]),
    /--head-sha must be the FULL head commit SHA/,
  );
});

test("parseResolveAngleCarryForwardCliArgs rejects an abbreviated --prev-head (the log path is keyed by the full SHA)", () => {
  assert.throws(
    () => parseResolveAngleCarryForwardCliArgs([
      "--repo", "o/n", "--pr", "5", "--gate", "draft_gate", "--prev-head", "aaaaaaa", "--head-sha", "bbbbbbb",
    ]),
    /--prev-head must be the FULL head commit SHA/,
  );
});

test("round A→B: a clean angle the delta misses carries, gets no fresh reviewer, and still counts at head B", async () => {
  // Round 1 at head A: correctness/coverage/docs all clean, one reviewer each.
  // Round 2's delta is doc-only, so correctness and coverage carry and only
  // docs is re-dispatched — and the head-B provenance built from that plan
  // still passes the findings-log's consistency + one-reviewer-per-fresh-angle
  // checks, i.e. the carried verdicts genuinely count at head B.
  const { repoRoot, prevHead, headSha } = await makeCarryForwardRepo({
    mandatoryAngles: [],
    perAngle: [
      { angle: "correctness", reviewer: "review-a" },
      { angle: "coverage", reviewer: "review-b" },
      { angle: "docs", reviewer: "review-c" },
    ],
    mutate: async (root) => {
      await writeFile(path.join(root, "docs/guide.md"), "# Guide\n\nMore prose.\n", "utf8");
    },
  });
  try {
    const result = await runMain([
      "--repo", "o/n", "--pr", "7", "--gate", "draft_gate", "--prev-head", prevHead, "--head-sha", headSha,
    ], { repoRoot });
    assert.equal(result.ok, true);
    assert.deepEqual(result.carried.map((c) => c.angle).sort(), ["correctness", "coverage"]);
    assert.deepEqual(result.mustRerun.map((m) => m.angle), ["docs"]);
    // Carried entries name the PRIOR head and the PRIOR reviewer — not a fresh one.
    for (const entry of result.carried) {
      assert.equal(entry.carriedFromHead, prevHead);
    }
    assert.equal(result.carried.find((c) => c.angle === "correctness").reviewer, "review-a");
    assert.equal(result.carried.find((c) => c.angle === "coverage").reviewer, "review-b");

    // Head B's findings-log: carried entries passed through VERBATIM (every
    // identity field the plan carries, not a hand-picked subset — a
    // dispatchId-only prior entry would otherwise land identity-less), plus ONE
    // fresh reviewer for the single re-run angle. This is what the procedure records.
    const provenance = parseProvenanceJson(JSON.stringify({
      distinctReviewers: 3,
      perAngle: [
        ...result.carried.map(({ reason, ...entry }) => entry),
        { angle: "docs", reviewer: "review-d" },
      ],
    }));
    assert.deepEqual(provenance.perAngle.map((a) => a.angle).sort(), ["correctness", "coverage", "docs"]);
    assert.equal(provenance.perAngle.filter((a) => a.carriedFromHead === prevHead).length, 2);
    assert.equal(provenance.perAngle.filter((a) => !("carriedFromHead" in a)).length, 1);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("CLI persists a keyed carry-forward plan artifact at the CURRENT head before dispatch (issue #2251 AC1)", async () => {
  const { repoRoot, prevHead, headSha } = await makeCarryForwardRepo({
    mandatoryAngles: [],
    perAngle: [
      { angle: "correctness", reviewer: "review-a" },
      { angle: "docs", reviewer: "review-c" },
    ],
    mutate: async (root) => { await writeFile(path.join(root, "docs/guide.md"), "# Guide\n\nmore.\n", "utf8"); },
  });
  try {
    const planPath = path.join(repoRoot, buildCarryForwardPlanPath({ repo: "o/n", pr: 7, gate: "draft_gate", headSha, tmpRoot: "tmp" }));
    // No plan artifact exists until the resolver runs at head B.
    await assert.rejects(() => readFile(planPath, "utf8"));
    const result = await runMain([
      "--repo", "o/n", "--pr", "7", "--gate", "draft_gate", "--prev-head", prevHead, "--head-sha", headSha,
    ], { repoRoot });
    assert.equal(result.ok, true);
    // The stdout result reports the absolute path it wrote, for --carry-forward-plan-file.
    assert.equal(result.carryForwardPlanPath, planPath);
    // The resolver recorded its plan keyed to the CURRENT head, self-describing.
    const persisted = JSON.parse(await readFile(planPath, "utf8"));
    assert.equal(persisted.ok, true);
    assert.equal(persisted.headSha, headSha);
    assert.equal(persisted.gate, "draft_gate");
    // Producer/consumer field contract: the emitter's planOk gate validates
    // repo, pr, gate, headSha AND prevHead — assert the persisted plan carries
    // every one, so dropping any of them from the resolver result regresses here
    // (not silently at a real re-gate deadlock).
    assert.equal(persisted.repo, "o/n");
    assert.equal(String(persisted.pr), "7");
    assert.equal(persisted.prevHead, prevHead);
    assert.deepEqual(persisted.carried.map((c) => c.angle), result.carried.map((c) => c.angle));
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("CLI persists a fail-closed full-fallback plan marker on an ineligible prior verdict (issue #2251)", async () => {
  // A `blocked` prior verdict is not carry-forward-eligible: the resolver
  // refuses (exit 1) and the contract's outcome is a full re-dispatch. It still
  // records that the resolver RAN at head B, so the emitter's re-gate guard
  // proceeds (full dispatch) instead of deadlocking against a missing plan.
  const { repoRoot, prevHead, headSha } = await makeCarryForwardRepo({
    mandatoryAngles: [],
    perAngle: [{ angle: "correctness", reviewer: "review-a" }],
    verdict: "blocked",
    mutate: async (root) => { await writeFile(path.join(root, "docs/guide.md"), "# Guide\n\nmore.\n", "utf8"); },
  });
  try {
    const { exitCode } = await runMainRaw([
      "--repo", "o/n", "--pr", "7", "--gate", "draft_gate", "--prev-head", prevHead, "--head-sha", headSha,
    ], { repoRoot });
    assert.equal(exitCode, 1);
    const planPath = path.join(repoRoot, buildCarryForwardPlanPath({ repo: "o/n", pr: 7, gate: "draft_gate", headSha, tmpRoot: "tmp" }));
    const persisted = JSON.parse(await readFile(planPath, "utf8"));
    assert.equal(persisted.ok, false);
    assert.equal(persisted.fallback, true);
    assert.equal(persisted.headSha, headSha);
    assert.equal(persisted.gate, "draft_gate");
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("CLI removes a prior successful plan when a later run at the same head fails operationally (authoritative per-run) (issue #2251)", async () => {
  // A successful run writes the keyed plan. A later run at the SAME head with a
  // bogus --prev-head fails operationally and must leave NO stale plan — the
  // start-of-run removal makes each invocation authoritative, so a failed retry
  // is never laundered into "the resolver succeeded" via the earlier artifact.
  const { repoRoot, prevHead, headSha } = await makeCarryForwardRepo({
    mandatoryAngles: [],
    perAngle: [{ angle: "correctness", reviewer: "review-a" }, { angle: "docs", reviewer: "review-c" }],
    mutate: async (root) => { await writeFile(path.join(root, "docs/guide.md"), "# Guide\n\nmore.\n", "utf8"); },
  });
  const planPath = path.join(repoRoot, buildCarryForwardPlanPath({ repo: "o/n", pr: 7, gate: "draft_gate", headSha, tmpRoot: "tmp" }));
  try {
    const ok = await runMain(["--repo", "o/n", "--pr", "7", "--gate", "draft_gate", "--prev-head", prevHead, "--head-sha", headSha], { repoRoot });
    assert.equal(ok.ok, true);
    const first = JSON.parse(await readFile(planPath, "utf8"));
    assert.equal(first.ok, true);
    // Retry at the same head with a bogus --prev-head that resolves no log.
    const { exitCode } = await runMainRaw(["--repo", "o/n", "--pr", "7", "--gate", "draft_gate", "--prev-head", "f".repeat(40), "--head-sha", headSha], { repoRoot });
    assert.equal(exitCode, 1);
    await assert.rejects(() => readFile(planPath, "utf8"), "the failed retry must have removed the prior successful plan");
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("CLI refuses an unsupported --jq filter with exit 2, removing the stale plan and writing no new one", async () => {
  const { repoRoot, prevHead, headSha } = await makeCarryForwardRepo({
    perAngle: [{ angle: "docs", reviewer: "review-c" }],
    mutate: async (root) => { await writeFile(path.join(root, "docs/guide.md"), "# Guide\n\nmore.\n", "utf8"); },
  });
  const planPath = path.join(repoRoot, buildCarryForwardPlanPath({ repo: "o/n", pr: 7, gate: "draft_gate", headSha, tmpRoot: "tmp" }));
  try {
    await mkdir(path.dirname(planPath), { recursive: true });
    await writeFile(planPath, "{\"ok\":true}\n", "utf8");
    const { exitCode, stderr } = await runMainRaw(["--repo", "o/n", "--pr", "7", "--gate", "draft_gate", "--prev-head", prevHead, "--head-sha", headSha, "--jq", "{ok,carried:[.carried[].angle]}"], { repoRoot });
    assert.equal(exitCode, 2, stderr);
    assert.match(stderr, /--jq \(BASE-JQ-OUTPUT-GUARANTEE\)/);
    await assert.rejects(() => readFile(planPath, "utf8"), "a refused filter must leave no plan");
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("CLI removes a prior plan when the config load fails closed", async () => {
  const { repoRoot, prevHead, headSha } = await makeCarryForwardRepo({
    mandatoryAngles: [],
    perAngle: [{ angle: "correctness", reviewer: "review-a" }, { angle: "docs", reviewer: "review-c" }],
    mutate: async (root) => { await writeFile(path.join(root, "docs/guide.md"), "# Guide\n\nmore.\n", "utf8"); },
  });
  const planPath = path.join(repoRoot, buildCarryForwardPlanPath({ repo: "o/n", pr: 7, gate: "draft_gate", headSha, tmpRoot: "tmp" }));
  const argv = ["--repo", "o/n", "--pr", "7", "--gate", "draft_gate", "--prev-head", prevHead, "--head-sha", headSha];
  try {
    assert.equal((await runMain(argv, { repoRoot })).ok, true);
    await readFile(planPath, "utf8");
    await writeFile(path.join(repoRoot, ".devloops"), "version: 1\nfutureKnob: true\n", "utf8");
    const { exitCode, stderr } = await runMainRaw(argv, { repoRoot });
    assert.equal(exitCode, 1);
    assert.match(stderr, /config_load_failed/);
    await assert.rejects(() => readFile(planPath, "utf8"), "a config_load_failed run must leave no plan behind");
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("CLI leaves NO marker on a prior-log INTEGRITY failure (corrupt ledger is not an eligibility refusal) (issue #2251)", async () => {
  // A findings_present verdict with an empty findings array is an inconsistent/
  // corrupt ledger, NOT a carry-forward eligibility decision. It must be treated
  // like an operational failure: no fallback marker, so the emitter fails closed
  // rather than dispatching off an untrustworthy ledger.
  const { repoRoot, prevHead, headSha } = await makeCarryForwardRepo({
    mandatoryAngles: [],
    perAngle: [{ angle: "correctness", reviewer: "review-a" }],
    verdict: "findings_present",
    findings: [],
    mutate: async (root) => { await writeFile(path.join(root, "docs/guide.md"), "# Guide\n\nmore.\n", "utf8"); },
  });
  try {
    const { exitCode, stderr } = await runMainRaw([
      "--repo", "o/n", "--pr", "7", "--gate", "draft_gate", "--prev-head", prevHead, "--head-sha", headSha,
    ], { repoRoot });
    assert.equal(exitCode, 1);
    assert.match(stderr, /findings_present/);
    const planPath = path.join(repoRoot, buildCarryForwardPlanPath({ repo: "o/n", pr: 7, gate: "draft_gate", headSha, tmpRoot: "tmp" }));
    await assert.rejects(() => readFile(planPath, "utf8"), "integrity failure must leave no marker");
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("CLI re-runs a findings-present code angle on a narrow doc-only delta and carries only the clean one (issue #2251 AC4, ADR 3959)", async () => {
  const finding = { angle: "correctness", severity: "high", summary: "open defect", recommendation: "fix" };
  const { repoRoot, prevHead, headSha } = await makeCarryForwardRepo({
    mandatoryAngles: [],
    perAngle: [
      { angle: "correctness", reviewer: "review-a" },
      { angle: "determinism", reviewer: "review-b" },
      { angle: "docs", reviewer: "review-c" },
    ],
    verdict: "findings_present",
    findings: [finding],
    mutate: async (root) => { await writeFile(path.join(root, "docs/guide.md"), "# Guide\n\nnarrow doc fix.\n", "utf8"); },
  });
  try {
    const result = await runMain([
      "--repo", "o/n", "--pr", "7", "--gate", "draft_gate", "--prev-head", prevHead, "--head-sha", headSha,
    ], { repoRoot });
    assert.equal(result.ok, true);
    assert.ok(!result.carried.some((c) => c.angle === "correctness"), "a findings_present angle never carries");
    assert.ok(result.mustRerun.some((m) => m.angle === "correctness"), "correctness re-runs and re-checks its finding");
    assert.ok(result.carried.some((c) => c.angle === "determinism"), "a clean angle of the same round still carries");
    assert.ok(result.mustRerun.some((m) => m.angle === "docs"), "docs surface touched -> re-runs");
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("CLI leaves NO plan marker on an OPERATIONAL failure (a --prev-head that resolves no log), so the guard stays fail-closed (issue #2251)", async () => {
  // A real prior log exists at prevHead, but the driver passes a well-formed but
  // WRONG --prev-head with no log. That is not a carry-forward decision — the
  // resolver did not consult carry-forward — so it must persist NO marker; the
  // emitter then keeps refusing rather than being laundered into "resolver ran".
  const { repoRoot, headSha } = await makeCarryForwardRepo({
    mandatoryAngles: [],
    perAngle: [{ angle: "correctness", reviewer: "review-a" }],
    mutate: async (root) => { await writeFile(path.join(root, "docs/guide.md"), "# Guide\n\nmore.\n", "utf8"); },
  });
  const bogusPrev = "f".repeat(40);
  try {
    const { exitCode, stderr } = await runMainRaw([
      "--repo", "o/n", "--pr", "7", "--gate", "draft_gate", "--prev-head", bogusPrev, "--head-sha", headSha,
    ], { repoRoot });
    assert.equal(exitCode, 1);
    assert.match(stderr, /not found/);
    const planPath = path.join(repoRoot, buildCarryForwardPlanPath({ repo: "o/n", pr: 7, gate: "draft_gate", headSha, tmpRoot: "tmp" }));
    await assert.rejects(() => readFile(planPath, "utf8"), "operational failure must leave no marker");
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("carrying exempts the CARRIED entry from the reviewer-pairing floor, and nothing else", () => {
  // A carried entry reuses the identity that reviewed it at the PRIOR head, so it
  // is exempt from the one-scoped-reviewer-per-fresh-angle floor — even when a
  // fresh angle at this head names the same reviewer.
  const withCarriedCollision = parseProvenanceJson(JSON.stringify({
    distinctReviewers: 2,
    perAngle: [
      { angle: "correctness", reviewer: "review-a", carriedFromHead: "aaaaaaa" },
      { angle: "docs", reviewer: "review-a" },
      { angle: "scope", reviewer: "review-d" },
    ],
  }));
  assert.equal(withCarriedCollision.perAngle.length, 3);

  // The floor still binds between two FRESH angles: the exemption is for carrying,
  // never a licence to let one fresh reviewer cover two angles at this head.
  assert.throws(
    () => parseProvenanceJson(JSON.stringify({
      distinctReviewers: 2,
      perAngle: [
        { angle: "correctness", reviewer: "review-a", carriedFromHead: "aaaaaaa" },
        { angle: "docs", reviewer: "review-d" },
        { angle: "scope", reviewer: "review-d" },
      ],
    })),
    /reviewer/i,
  );
});

// ADR 3959: an angle with a prior finding re-runs even when the delta provably does not touch
// its declared review surface ("coverage" maps to the test/code surface, so a docs-only delta
// never touches it); only the clean angle of the same round carries.
test("buildCarryForwardPlan re-runs a findings-present angle when the delta does not touch its surface and carries the clean one (ADR 3959)", () => {
  const plan = buildCarryForwardPlan({
    log: {
      headSha: "aaaaaaa",
      verdict: "findings_present",
      findings: [{ angle: "coverage", severity: "nice-to-have", summary: "open nit" }],
      provenance: {
        distinctReviewers: 2,
        perAngle: [
          { angle: "correctness", reviewer: "review-a" },
          { angle: "coverage", reviewer: "review-b" },
        ],
      },
    },
    changedFiles: ["docs/guide.md"],
  });
  assert.deepEqual(plan.carried.map((c) => c.angle), ["correctness"]);
  assert.match(plan.mustRerun.find((m) => m.angle === "coverage").reason, /not carry-forward-eligible/);
  const correctness = plan.carried[0];
  assert.equal(correctness.carriedFromHead, "aaaaaaa");
  assert.equal(correctness.reviewer, "review-a");
  assert.equal(correctness.prevVerdict, undefined);
  assert.equal(correctness.findings, undefined);
});

// The mirror case: the SAME findings-present angle re-runs once the delta touches its declared surface.
test("buildCarryForwardPlan re-runs a findings-present angle when the delta touches its surface (issue #2017)", () => {
  const plan = buildCarryForwardPlan({
    log: {
      headSha: "aaaaaaa",
      verdict: "findings_present",
      findings: [{ angle: "coverage", severity: "nice-to-have", summary: "open nit" }],
      provenance: {
        distinctReviewers: 2,
        perAngle: [
          { angle: "correctness", reviewer: "review-a" },
          { angle: "coverage", reviewer: "review-b" },
        ],
      },
    },
    changedFiles: ["src/foo.mjs"],
  });
  assert.ok(!plan.carried.some((c) => c.angle === "coverage"), "coverage must NOT carry — its surface (test/code) was touched");
  const coverageRerun = plan.mustRerun.find((m) => m.angle === "coverage");
  assert.ok(coverageRerun, "coverage must re-run");
  assert.match(coverageRerun.reason, /not carry-forward-eligible/);
});

// gate-fanin's baseAngleName strips `-delta-at-...`; a finding recorded under
// that suffixed name still attributes to the base angle's provenance row
// and so still marks that angle for re-run.
test("a prior finding on a delta-suffixed re-review entry attributes to, and re-runs, its BASE angle", () => {
  const plan = buildCarryForwardPlan({
    log: {
      headSha: "aaaaaaa",
      verdict: "findings_present",
      findings: [{ angle: "coverage-delta-at-deadbeef", severity: "nice-to-have", summary: "still open" }],
      provenance: {
        distinctReviewers: 2,
        perAngle: [
          { angle: "correctness", reviewer: "review-a" },
          { angle: "coverage", reviewer: "review-b" },
        ],
      },
    },
    changedFiles: ["docs/guide.md"],
  });
  assert.deepEqual(plan.carried.map((c) => c.angle), ["correctness"]);
  assert.deepEqual(plan.mustRerun.map((m) => m.angle), ["coverage"]);
});

test("a prior finding attributes to its angle case-insensitively and re-runs it", () => {
  const plan = buildCarryForwardPlan({
    log: {
      headSha: "aaaaaaa",
      verdict: "findings_present",
      findings: [{ angle: "Coverage", severity: "nice-to-have", summary: "still open" }],
      provenance: {
        distinctReviewers: 2,
        perAngle: [
          { angle: "correctness", reviewer: "review-a" },
          { angle: "coverage", reviewer: "review-b" },
        ],
      },
    },
    changedFiles: ["docs/guide.md"],
  });
  assert.ok(!plan.carried.some((c) => c.angle === "coverage"), "case drift between the two authored lists must still attribute, so it must not carry");
  assert.ok(plan.mustRerun.some((m) => m.angle === "coverage"));
});

// ADR 3959: a findings log written before the upgrade records carriedVerdict "findings_present" on a
// carried row. It still reads, and the next round re-runs that angle.
test("a pre-upgrade findings log with carriedVerdict findings_present still reads and its angle re-runs", () => {
  const plan = buildCarryForwardPlan({
    log: {
      headSha: "aaaaaaa",
      verdict: "findings_present",
      findings: [{ angle: "coverage", severity: "nice-to-have", summary: "carried open finding" }],
      provenance: {
        distinctReviewers: 2,
        perAngle: [
          { angle: "correctness", reviewer: "review-a" },
          { angle: "coverage", reviewer: "review-b", carriedFromHead: "bbbbbbb", carriedVerdict: "findings_present" },
        ],
      },
    },
    changedFiles: ["docs/guide.md"],
  });
  assert.deepEqual(plan.carried.map((c) => c.angle), ["correctness"]);
  assert.deepEqual(plan.mustRerun.map((m) => m.angle), ["coverage"]);
});

// A base+lowercase key can legitimately collect MORE THAN ONE provenance.perAngle
// row (a base angle plus its `-delta-at-...` sibling, or a case-drifted pair —
// neither is caught by the exact-string duplicate guard). A finding naming that
// base must force EVERY colliding row to re-run, not just whichever one a
// last-wins Map happened to keep — and the outcome must not depend on row order.
for (const [label, perAngle] of [
  ["base row first", [
    { angle: "coverage", reviewer: "review-b" },
    { angle: "coverage-delta-at-cafe", reviewer: "review-d" },
  ]],
  ["delta-suffixed row first", [
    { angle: "coverage-delta-at-cafe", reviewer: "review-d" },
    { angle: "coverage", reviewer: "review-b" },
  ]],
]) {
  test(`a prior finding on "coverage" forces BOTH the base row and its -delta-at- sibling to re-run (${label})`, () => {
    const plan = buildCarryForwardPlan({
      log: {
        headSha: "aaaaaaa",
        verdict: "clean",
        findings: [{ angle: "coverage", severity: "nice-to-have", summary: "still open" }],
        provenance: {
          distinctReviewers: 3,
          perAngle: [{ angle: "correctness", reviewer: "review-a" }, ...perAngle],
        },
      },
      changedFiles: ["docs/guide.md"],
    });
    assert.deepEqual(plan.carried.map((c) => c.angle), ["correctness"]);
    const rerun = plan.mustRerun.map((m) => m.angle);
    assert.ok(rerun.includes("coverage"), `${label}: base row must re-run`);
    assert.ok(rerun.includes("coverage-delta-at-cafe"), `${label}: delta-suffixed sibling must re-run too`);
  });
}

test("a prior finding on a base angle forces every case-drifted row sharing it to re-run", () => {
  const plan = buildCarryForwardPlan({
    log: {
      headSha: "aaaaaaa",
      verdict: "clean",
      findings: [{ angle: "coverage", severity: "nice-to-have", summary: "still open" }],
      provenance: {
        distinctReviewers: 3,
        perAngle: [
          { angle: "correctness", reviewer: "review-a" },
          { angle: "coverage", reviewer: "review-b" },
          { angle: "Coverage", reviewer: "review-c" },
        ],
      },
    },
    changedFiles: ["docs/guide.md"],
  });
  assert.deepEqual(plan.carried.map((c) => c.angle), ["correctness"]);
  const rerun = plan.mustRerun.map((m) => m.angle);
  assert.ok(rerun.includes("coverage"), "the exact-cased row must re-run");
  assert.ok(rerun.includes("Coverage"), "the case-drifted sibling must re-run too, not silently carry");
});

const orphanLog = {
  headSha: "aaaaaaa",
  verdict: "clean",
  findings: [{ angle: "typo-ed-angle", severity: "nice-to-have", summary: "open nit" }],
  provenance: {
    distinctReviewers: 1,
    perAngle: [{ angle: "correctness", reviewer: "review-a" }],
  },
};

test("buildCarryForwardPlan re-runs a prior finding's angle that matches no provenance.perAngle entry", () => {
  const plan = buildCarryForwardPlan({ log: orphanLog, changedFiles: ["docs/guide.md"] });
  const orphan = plan.mustRerun.find((m) => m.angle === "typo-ed-angle");
  assert.ok(orphan, "the orphan angle must re-run");
  assert.match(orphan.reason, /no provenance\.perAngle entry/);
  assert.ok(!plan.carried.some((c) => c.angle === "typo-ed-angle"));
});

test("buildCarryForwardPlan accepts --rerun-angle for an orphan finding angle as operator_rerun", () => {
  const plan = buildCarryForwardPlan({ log: orphanLog, changedFiles: ["docs/guide.md"], rerunAngles: ["typo-ed-angle"] });
  assert.deepEqual(plan.mustRerun.find((m) => m.angle === "typo-ed-angle"), { angle: "typo-ed-angle", reason: "operator_rerun" });
});

test("buildCarryForwardPlan refuses --rerun-angle for a finding angle that matches a perAngle row or is the copilot-body skip", () => {
  for (const angle of ["Correctness", "correctness-delta-at-abc1234", "copilot-body"]) {
    const log = { ...orphanLog, findings: [{ angle, severity: "nice-to-have", summary: "x" }] };
    assert.throws(
      () => buildCarryForwardPlan({ log, changedFiles: ["docs/guide.md"], rerunAngles: [angle] }),
      { code: "unknown_rerun_angle" },
      angle,
    );
  }
});

test("buildCarryForwardPlan keeps the orphan angle in mustRerun on a dev-loop config-source delta", () => {
  const plan = buildCarryForwardPlan({ log: orphanLog, changedFiles: [".devloops"], incrementalFiles: [".devloops"] });
  assert.ok(plan.mustRerun.some((m) => m.angle === "typo-ed-angle"));
});

test("buildCarryForwardPlan fails closed when the prior log's findings field is not an array", () => {
  assert.throws(
    () => buildCarryForwardPlan({
      log: {
        headSha: "aaaaaaa",
        verdict: "clean",
        findings: { angle: "correctness" },
        provenance: {
          distinctReviewers: 1,
          perAngle: [{ angle: "correctness", reviewer: "review-a" }],
        },
      },
      changedFiles: ["docs/guide.md"],
    }),
    /findings field is not an array/,
  );
});

test("buildCarryForwardPlan fails closed on a prior log that records one angle twice", () => {
  assert.throws(
    () => buildCarryForwardPlan({
      log: {
        headSha: "aaaaaaa",
        verdict: "clean",
        provenance: {
          distinctReviewers: 2,
          perAngle: [
            { angle: "correctness", reviewer: "review-a" },
            { angle: "correctness", reviewer: "review-b" },
          ],
        },
      },
      changedFiles: ["docs/guide.md"],
    }),
    /records angle "correctness" more than once/,
  );
});

test("CLI fails closed when the prior log's own headSha is not --prev-head", async () => {
  // The log path is keyed by --prev-head while carriedFromHead is stamped from the
  // log's internal headSha; a disagreement would stamp a head that was never diffed.
  const { repoRoot, prevHead, headSha } = await makeCarryForwardRepo({
    mandatoryAngles: [],
    perAngle: [{ angle: "coverage", reviewer: "review-b" }],
    mutate: async (root) => {
      await writeFile(path.join(root, "docs/guide.md"), "# Guide\n\nMore.\n", "utf8");
    },
  });
  try {
    const logPath = path.join(repoRoot, buildLogPath({ repo: "o/n", pr: 7, gate: "draft_gate", headSha: prevHead, tmpRoot: "tmp" }));
    await writeFile(logPath, JSON.stringify({
      headSha: "0123456789abcdef0123456789abcdef01234567",
      verdict: "clean",
      provenance: { distinctReviewers: 1, perAngle: [{ angle: "coverage", reviewer: "review-b" }] },
    }), "utf8");
    const { stderr, exitCode } = await runMainRaw([
      "--repo", "o/n", "--pr", "7", "--gate", "draft_gate", "--prev-head", prevHead, "--head-sha", headSha,
    ], { repoRoot });
    assert.equal(exitCode, 1);
    assert.match(stderr, /is not --prev-head/);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("CLI's worktree guard and delta are pinned to repoRoot, not an inherited GIT_DIR/GIT_WORK_TREE pointing at a different repo", async () => {
  // Before the fix, assertWorktreeAtHead's `git rev-parse HEAD` inherited the raw
  // env: an exported GIT_DIR/GIT_WORK_TREE overrides `cwd` outright, so the guard
  // would read the OTHER repo's HEAD instead of repoRoot's — a syntactically valid
  // repo, so it fails EITHER by wrongly refusing (HEADs differ) or, if they
  // happened to match, by validating one repo while the (already-scrubbed) delta
  // capture diffs a different one. Either way the plan must be unaffected.
  const { repoRoot, prevHead, headSha } = await makeCarryForwardRepo({
    mandatoryAngles: [],
    perAngle: [{ angle: "correctness", reviewer: "review-a" }],
    mutate: async (root) => {
      await writeFile(path.join(root, "src/foo.mjs"), "export function foo() { return 2; }\n", "utf8");
    },
  });
  const otherRepo = await mkdtemp(path.join(os.tmpdir(), "carry-forward-other-"));
  git(otherRepo, ["init", "-q"]);
  git(otherRepo, ["config", "user.email", "other@example.com"]);
  git(otherRepo, ["config", "user.name", "Other"]);
  await writeFile(path.join(otherRepo, "unrelated.txt"), "unrelated\n", "utf8");
  git(otherRepo, ["add", "-A"]);
  git(otherRepo, ["commit", "-q", "-m", "unrelated"]);

  const savedGitDir = process.env.GIT_DIR;
  const savedWorkTree = process.env.GIT_WORK_TREE;
  process.env.GIT_DIR = path.join(otherRepo, ".git");
  process.env.GIT_WORK_TREE = otherRepo;
  try {
    const { stdout, stderr, exitCode } = await runMainRaw([
      "--repo", "o/n", "--pr", "7", "--gate", "draft_gate", "--prev-head", prevHead, "--head-sha", headSha,
    ], { repoRoot });
    assert.equal(exitCode, 0, `an inherited GIT_DIR pointing at a different repo must not break the CLI: ${stderr}`);
    const result = JSON.parse(stdout);
    assert.equal(result.ok, true);
    assert.deepEqual(result.deltaChangedFiles, ["src/foo.mjs"], "delta must resolve against repoRoot, not the redirected repo");
    assert.ok(result.mustRerun.some((m) => m.angle === "correctness"), "plan must match the un-redirected run");
  } finally {
    if (savedGitDir === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = savedGitDir;
    if (savedWorkTree === undefined) delete process.env.GIT_WORK_TREE; else process.env.GIT_WORK_TREE = savedWorkTree;
    await rm(repoRoot, { recursive: true, force: true });
    await rm(otherRepo, { recursive: true, force: true });
  }
});

// --- AC1 (issue 2008 / ADR-0061): optional --spec-authority stamping ---

test("CLI: --spec-authority stamps the plan's specAuthority block; absent is a byte-identical no-op", async () => {
  const { repoRoot, prevHead, headSha } = await makeCarryForwardRepo({
    mandatoryAngles: [],
    perAngle: [{ angle: "correctness", reviewer: "review-a" }],
    mutate: async (root) => {
      await writeFile(path.join(root, "src/foo.mjs"), "export function foo() { return 2; }\n", "utf8");
    },
  });
  try {
    const identity = {
      specDigest: `sha256:${"a".repeat(64)}`,
      headSha: "b".repeat(40),
      contentDigest: `sha256:${"c".repeat(64)}`,
      checkedCriteria: ["ac:1", "ac:0"],
    };
    const identityPath = path.join(repoRoot, "spec-authority.json");
    await writeFile(identityPath, JSON.stringify(identity), "utf8");

    const stamped = await runMain([
      "--repo", "o/n", "--pr", "7", "--gate", "draft_gate", "--prev-head", prevHead, "--head-sha", headSha,
      "--spec-authority", identityPath,
    ], { repoRoot });
    assert.equal(stamped.ok, true);
    assert.deepEqual(stamped.specAuthority, { ...identity, checkedCriteria: ["ac:0", "ac:1"] });

    const unstamped = await runMain([
      "--repo", "o/n", "--pr", "7", "--gate", "draft_gate", "--prev-head", prevHead, "--head-sha", headSha,
    ], { repoRoot });
    assert.equal("specAuthority" in unstamped, false, "absent --spec-authority must be a pure no-op");
    const { specAuthority: _drop, ...stampedWithoutSpecAuthority } = stamped;
    assert.deepEqual(stampedWithoutSpecAuthority, unstamped, "everything besides specAuthority must be byte-identical");
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

// F2 (issue 2008 draft-gate review): --spec-authority must resolve against
// `repoRoot` (default process.cwd()) — the same root this CLI already
// anchors --prev-head's log path to — so a relative path behaves the same
// regardless of the process's actual cwd.
test("CLI: a relative --spec-authority path resolves against repoRoot", async () => {
  const { repoRoot, prevHead, headSha } = await makeCarryForwardRepo({
    mandatoryAngles: [],
    perAngle: [{ angle: "correctness", reviewer: "review-a" }],
    mutate: async (root) => {
      await writeFile(path.join(root, "src/foo.mjs"), "export function foo() { return 2; }\n", "utf8");
    },
  });
  try {
    const identity = {
      specDigest: `sha256:${"d".repeat(64)}`,
      headSha: "e".repeat(40),
      contentDigest: `sha256:${"f".repeat(64)}`,
      checkedCriteria: ["ac:0"],
    };
    await mkdir(path.join(repoRoot, "meta"), { recursive: true });
    await writeFile(path.join(repoRoot, "meta", "spec-authority.json"), JSON.stringify(identity), "utf8");

    const result = await runMain([
      "--repo", "o/n", "--pr", "7", "--gate", "draft_gate", "--prev-head", prevHead, "--head-sha", headSha,
      "--spec-authority", "meta/spec-authority.json",
    ], { repoRoot });
    assert.equal(result.ok, true);
    assert.deepEqual(result.specAuthority, identity);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("parseResolveAngleCarryForwardCliArgs fails closed on a same-head carry", () => {
  const sha = "c3".repeat(20);
  assert.throws(
    () => parseResolveAngleCarryForwardCliArgs([
      "--repo", "o/n", "--pr", "7", "--gate", "draft_gate", "--prev-head", sha, "--head-sha", sha,
    ]),
    /same-head carry-forward/,
  );
  // An abbreviated --head-sha is now rejected outright (full SHA required for
  // the keyed plan artifact), before the same-head check — so it fails closed
  // with the full-SHA error rather than slipping past.
  assert.throws(
    () => parseResolveAngleCarryForwardCliArgs([
      "--repo", "o/n", "--pr", "7", "--gate", "draft_gate", "--prev-head", sha, "--head-sha", sha.slice(0, 7),
    ]),
    /--head-sha must be the FULL head commit SHA/,
  );
});

test("buildCarryForwardPlan: config-source early return keeps operator_rerun for a named angle only", () => {
  const plan = buildCarryForwardPlan({ log: cleanLog, changedFiles: [], incrementalFiles: [".devloops"], deltaComplete: true, rerunAngles: ["docs"] });
  assert.equal(plan.mustRerun.find((m) => m.angle === "docs").reason, "operator_rerun");
  for (const m of plan.mustRerun.filter((x) => x.angle !== "docs")) assert.match(m.reason, /config.source/i);
});

test("buildCarryForwardPlan: a named ambiguous-finding angle gets operator_rerun and still re-runs", () => {
  const plan = buildCarryForwardPlan({
    log: {
      headSha: "aaaaaaa",
      verdict: "clean",
      findings: [{ angle: "coverage", severity: "nice-to-have", summary: "still open" }],
      provenance: { distinctReviewers: 3, perAngle: [
        { angle: "correctness", reviewer: "review-a" },
        { angle: "coverage", reviewer: "review-b" },
        { angle: "Coverage", reviewer: "review-c" },
      ] },
    },
    changedFiles: ["docs/guide.md"],
    rerunAngles: ["coverage"],
  });
  assert.equal(plan.mustRerun.find((m) => m.angle === "coverage").reason, "operator_rerun");
});

test("buildCarryForwardPlan: an unknown rerun name is refused before the ineligible-verdict refusal", () => {
  assert.throws(
    () => buildCarryForwardPlan({ log: { ...cleanLog, verdict: "blocked" }, changedFiles: [], rerunAngles: ["nope"] }),
    (error) => error.code === "unknown_rerun_angle" && error.carryForwardRefusal !== true,
  );
});

test("buildCarryForwardPlan: duplicate rerun names are idempotent; case mismatch is refused", () => {
  const once = buildCarryForwardPlan({ log: cleanLog, changedFiles: ["docs/guide.md"], rerunAngles: ["docs"] });
  const twice = buildCarryForwardPlan({ log: cleanLog, changedFiles: ["docs/guide.md"], rerunAngles: ["docs", "docs"] });
  assert.deepEqual(twice, once);
  assert.throws(() => buildCarryForwardPlan({ log: cleanLog, changedFiles: [], rerunAngles: ["Docs"] }), { code: "unknown_rerun_angle" });
});

// Issue 3284: a same-file base merge or a resolved conflict reaches the plan through computeBaseMergeCarry.
async function sameFileBaseMergeRepo({ conflict, ownEdit = false, ownFooEdit = false, priorFindingAngle }) {
  const lines = Array.from({ length: 30 }, (_, i) => `line${i}\n`).join("");
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "carry-forward-samefile-"));
  git(repoRoot, ["init", "-q", "-b", "main"]);
  git(repoRoot, ["config", "user.email", "test@example.com"]);
  git(repoRoot, ["config", "user.name", "Test"]);
  await writeFile(path.join(repoRoot, ".devloops.yaml"), "version: 1\ngates:\n  draft:\n    angles:\n      - name: docs\n", "utf8");
  await mkdir(path.join(repoRoot, "src"), { recursive: true });
  await mkdir(path.join(repoRoot, "docs"), { recursive: true });
  await writeFile(path.join(repoRoot, "src/foo.mjs"), lines, "utf8");
  await writeFile(path.join(repoRoot, "docs/guide.md"), "# Guide\n", "utf8");
  git(repoRoot, ["add", "-A"]);
  git(repoRoot, ["commit", "-q", "-m", "fork"]);
  git(repoRoot, ["checkout", "-q", "-b", "pr"]);
  await writeFile(path.join(repoRoot, "src/foo.mjs"), `${lines.slice(0, -7)}PR\n`, "utf8");
  // The file is already in the PR diff at the reviewed head, so both heads yield a sound hunk digest.
  if (ownEdit) await writeFile(path.join(repoRoot, "src/z.mjs"), "export const z = 0;\n", "utf8");
  git(repoRoot, ["add", "-A"]);
  git(repoRoot, ["commit", "-q", "-m", "PR round 1 (reviewed)"]);
  const prevHead = git(repoRoot, ["rev-parse", "HEAD"]).trim().toLowerCase();
  if (ownEdit) {
    await writeFile(path.join(repoRoot, "src/z.mjs"), "export const z = 1;\n", "utf8");
    git(repoRoot, ["add", "-A"]);
    git(repoRoot, ["commit", "-q", "-m", "PR own edit after the reviewed head"]);
  }
  // A PR-own edit to the resolution file itself (top of the file), after the reviewed head.
  if (ownFooEdit) {
    await writeFile(path.join(repoRoot, "src/foo.mjs"), `OWN\n${lines.slice(0, -7)}PR\n`, "utf8");
    git(repoRoot, ["add", "-A"]);
    git(repoRoot, ["commit", "-q", "-m", "PR own edit to foo after the reviewed head"]);
  }
  git(repoRoot, ["checkout", "-q", "main"]);
  await writeFile(path.join(repoRoot, "src/foo.mjs"), conflict ? `${lines.slice(0, -7)}MAIN\n` : `TOP\n${lines}`, "utf8");
  git(repoRoot, ["add", "-A"]);
  git(repoRoot, ["commit", "-q", "-m", "main edits foo"]);
  git(repoRoot, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
  git(repoRoot, ["checkout", "-q", "pr"]);
  if (conflict) {
    try { git(repoRoot, ["merge", "--no-edit", "origin/main"]); } catch { /* conflict expected */ }
    await writeFile(path.join(repoRoot, "src/foo.mjs"), `${ownFooEdit ? "OWN\n" : ""}${lines.slice(0, -7)}PR\nMAIN\n`, "utf8");
    git(repoRoot, ["add", "-A"]);
    git(repoRoot, ["commit", "-q", "-m", "resolve"]);
  } else {
    git(repoRoot, ["merge", "-q", "--no-edit", "origin/main"]);
  }
  const headSha = git(repoRoot, ["rev-parse", "HEAD"]).trim().toLowerCase();
  const perAngle = [{ angle: "correctness", reviewer: "review-a" }, { angle: "docs", reviewer: "review-c" }];
  if (priorFindingAngle) perAngle.push({ angle: priorFindingAngle, reviewer: "review-d" });
  const findings = priorFindingAngle ? [{ angle: priorFindingAngle, severity: "must-fix", summary: "open finding" }] : undefined;
  const logPath = path.join(repoRoot, buildLogPath({ repo: "o/n", pr: 7, gate: "draft_gate", headSha: prevHead, tmpRoot: "tmp" }));
  await mkdir(path.dirname(logPath), { recursive: true });
  await writeFile(logPath, JSON.stringify({ headSha: prevHead, verdict: findings ? "findings_present" : "clean", ...(findings ? { findings } : {}), provenance: { distinctReviewers: perAngle.length, perAngle } }), "utf8");
  return { repoRoot, prevHead, headSha };
}

for (const [name, conflict, decision] of [["same-file line shift", false, "partial_carry"], ["resolved conflict", true, "resolution_delta"]]) {
  test(`CLI plans a ${decision} base merge (${name}): only the angle meeting the file re-runs`, async () => {
    const { repoRoot, prevHead, headSha } = await sameFileBaseMergeRepo({ conflict });
    try {
      const result = await runMain(["--repo", "o/n", "--pr", "7", "--gate", "draft_gate", "--prev-head", prevHead, "--head-sha", headSha], { repoRoot });
      assert.equal(result.baseMergeCarry, decision);
      assert.deepEqual(result.rerunPaths, ["src/foo.mjs"]);
      // docs shares a base unit with contract-surface, which this head resolves with no prior row, so docs re-runs with it.
      assert.deepEqual(result.mustRerun.map((m) => `${m.angle}:${m.reason === "base_unit_rerun"}`), ["correctness:false", "docs:true"]);
      assert.deepEqual(result.carried, []);
      assert.deepEqual(result.resolutionDeltaPaths, conflict ? ["src/foo.mjs"] : undefined);
      assert.equal(conflict ? result.resolutionDeltaMerges?.length : result.resolutionDeltaMerges, conflict ? 1 : undefined);
      assert.deepEqual(result.resolutionDeltaFullPaths, conflict ? [] : undefined);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });
}

test("CLI base merge re-runs an angle with a prior open finding even when no rerun path touches it", async () => {
  const { repoRoot, prevHead, headSha } = await sameFileBaseMergeRepo({ conflict: false, priorFindingAngle: "ci-guard" });
  try {
    const result = await runMain(["--repo", "o/n", "--pr", "7", "--gate", "draft_gate", "--prev-head", prevHead, "--head-sha", headSha], { repoRoot });
    assert.deepEqual(result.rerunPaths, ["src/foo.mjs"]);
    assert.ok(result.mustRerun.some((m) => m.angle === "ci-guard"), "the angle with a prior finding must re-run");
    assert.ok(!result.carried.some((c) => c.angle === "ci-guard"));
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("CLI plans a resolution_delta window with a PR-own edit: the edited file is listed for full review, not as a resolution file", async () => {
  const { repoRoot, prevHead, headSha } = await sameFileBaseMergeRepo({ conflict: true, ownEdit: true });
  try {
    const result = await runMain(["--repo", "o/n", "--pr", "7", "--gate", "draft_gate", "--prev-head", prevHead, "--head-sha", headSha], { repoRoot });
    assert.equal(result.baseMergeCarry, "resolution_delta");
    assert.deepEqual(result.rerunPaths, ["src/foo.mjs", "src/z.mjs"]);
    assert.deepEqual(result.resolutionDeltaPaths, ["src/foo.mjs"]);
    assert.deepEqual(result.resolutionDeltaFullPaths, ["src/z.mjs"]);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("CLI plans a resolution_delta window where a PR-own edit and the conflict share one file: the file gets a full PR-hunk review", async () => {
  const { repoRoot, prevHead, headSha } = await sameFileBaseMergeRepo({ conflict: true, ownFooEdit: true });
  try {
    const result = await runMain(["--repo", "o/n", "--pr", "7", "--gate", "draft_gate", "--prev-head", prevHead, "--head-sha", headSha], { repoRoot });
    assert.equal(result.baseMergeCarry, "resolution_delta");
    assert.deepEqual(result.resolutionDeltaPaths, []);
    assert.deepEqual(result.resolutionDeltaFullPaths, ["src/foo.mjs"]);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

// Issue 3284 round 4: one table over every file class the resolver can put in rerunPaths, so none goes unreviewed.
for (const [fileClass, opts, want] of [
  ["resolution only", { conflict: true }, { rerun: ["src/foo.mjs"], resolution: ["src/foo.mjs"], full: [] }],
  ["PR-own only (beside a resolution file)", { conflict: true, ownEdit: true }, { rerun: ["src/foo.mjs", "src/z.mjs"], resolution: ["src/foo.mjs"], full: ["src/z.mjs"] }],
  ["resolution and PR-own in one file", { conflict: true, ownFooEdit: true }, { rerun: ["src/foo.mjs"], resolution: [], full: ["src/foo.mjs"] }],
  ["shifted (clean same-file merge)", { conflict: false }, { rerun: ["src/foo.mjs"], resolution: undefined, full: undefined }],
]) {
  test(`CLI rerunPaths scope by file class: ${fileClass}`, async () => {
    const { repoRoot, prevHead, headSha } = await sameFileBaseMergeRepo(opts);
    try {
      const result = await runMain(["--repo", "o/n", "--pr", "7", "--gate", "draft_gate", "--prev-head", prevHead, "--head-sha", headSha], { repoRoot });
      assert.deepEqual(result.rerunPaths, want.rerun);
      assert.deepEqual(result.resolutionDeltaPaths, want.resolution);
      assert.deepEqual(result.resolutionDeltaFullPaths, want.full);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });
}

// Issue 3647: the dispatch set is the head-resolved angles plus every mustRerun angle of the keyed plan.
const planId = { repo: "owner/repo", pr: 12, gate: "draft_gate", headSha: "abc1234567890" };
const orphanRow = [{ angle: "orphan-angle", reason: "no_perangle_row" }];
// The union of the literal head angles (every fixture resolves only "correctness") and the keyed plan's mustRerun angles.
const unionAt = (input, repoRoot) => unionMustRerunAngles(["correctness"], input, { repoRoot, config: input.config });

async function withPlanContext(plan, gate, fn, orphanEntry = { name: "orphan-angle", persona: "review", prompt: "p" }) {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "gate-context-mustrerun-"));
  const id = { ...planId, gate };
  // orphan-angle sits in another gate's pool: configured with a prompt, yet not resolved at this head.
  const input = { config: { version: 1, gates: { draft: { angles: ["correctness"] }, spike: { angles: [orphanEntry] }, review: { angles: ["correctness"] } } }, ...id, hasFullLabel: true };
  try {
    await fn({
      writePlan: async () => {
        const planPath = path.resolve(repoRoot, buildCarryForwardPlanPath(id));
        await mkdir(path.dirname(planPath), { recursive: true });
        await writeFile(planPath, JSON.stringify({ ok: true, ...id, prevHead: "def4567890123", carried: [], ...plan }));
      },
      build: async () => (await unionAt(input, repoRoot)).angles,
      buildUnion: () => unionAt(input, repoRoot),
    });
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
}

test("the mustRerun union adds a mustRerun orphan angle only on the rebuild after the plan exists", async () => {
  await withPlanContext({ mustRerun: orphanRow }, "draft_gate", async ({ writePlan, build }) => {
    assert.deepEqual(await build(), ["correctness"]);
    await writePlan();
    assert.deepEqual(await build(), ["correctness", "orphan-angle"]);
  });
});

test("the mustRerun union names a union-added angle as added and an unconfigured one as skipped", async () => {
  const plan = { mustRerun: [...orphanRow, { angle: "ghost-angle", reason: "x" }] };
  await withPlanContext(plan, "draft_gate", async ({ writePlan, buildUnion }) => {
    await writePlan();
    const union = await buildUnion();
    assert.deepEqual(union.angles, ["correctness", "orphan-angle"]);
    assert.deepEqual(union.added, ["orphan-angle"]);
    assert.deepEqual(union.skipped, ["ghost-angle"]);
  });
});

test("the mustRerun union skips an angle whose only config entry is enabled false", async () => {
  await withPlanContext({ mustRerun: orphanRow }, "draft_gate", async ({ writePlan, buildUnion }) => {
    await writePlan();
    const union = await buildUnion();
    assert.deepEqual(union.angles, ["correctness"]);
    assert.deepEqual(union.skipped, ["orphan-angle"]);
  }, { name: "orphan-angle", persona: "review", prompt: "p", enabled: false });
});

// Issue 3817: a disabled mustRerun angle that holds an open act item in the latest closed round log is selected again.
// The log sits under the main checkout's tmp while the union runs from a linked worktree, as in the routed path.
async function disabledUnionWithPriorLog(findings, angle = "dry") {
  const mainRoot = await mkdtemp(path.join(os.tmpdir(), "gate-context-mustrerun-act-"));
  git(mainRoot, ["init", "-q"]);
  git(mainRoot, ["-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "--allow-empty", "-m", "init"]);
  const repoRoot = path.join(mainRoot, "tmp", "worktrees", "wt");
  git(mainRoot, ["worktree", "add", "-q", "-b", "wt", repoRoot]);
  const id = { ...planId, gate: "pre_approval_gate" };
  const config = { version: 1, gates: { draft: { angles: ["correctness"] }, preApproval: { angles: ["correctness", { name: "dry", persona: "review", prompt: "p", enabled: false }, { name: "threat-model", persona: "review", prompt: "p", enabled: false }] }, review: { angles: ["correctness"] } } };
  try {
    const planPath = path.resolve(repoRoot, buildCarryForwardPlanPath(id));
    await mkdir(path.dirname(planPath), { recursive: true });
    await writeFile(planPath, JSON.stringify({ ok: true, ...id, prevHead: "def4567890123", carried: [], mustRerun: [{ angle, reason: "x" }] }));
    const priorHead = "d".repeat(40);
    const logPath = path.resolve(repoRoot, buildLogPath({ ...id, headSha: priorHead, tmpRoot: resolveGateArtifactTmpRoot(repoRoot) }));
    await mkdir(path.dirname(logPath), { recursive: true });
    await writeFile(logPath, JSON.stringify({ repo: id.repo, pr: id.pr, gate: id.gate, headSha: priorHead, verdict: "findings_present", findings }), "utf8");
    return await unionAt({ config, ...id }, repoRoot);
  } finally {
    await rm(mainRoot, { recursive: true, force: true });
  }
}

test("the mustRerun union adds a disabled angle that holds an open act item in the latest closed round log", async () => {
  const union = await disabledUnionWithPriorLog([{ severity: "worth-fixing-now", angle: "dry", summary: "s", judgeDisposition: "act" }]);
  assert.deepEqual(union.added, ["dry"]);
  assert.deepEqual(union.skipped, []);
});

test("the mustRerun union adds a disabled angle whose open act item uses the delta-at-sha spelling", async () => {
  const union = await disabledUnionWithPriorLog([{ severity: "worth-fixing-now", angle: "dry-delta-at-abc1234", summary: "s", judgeDisposition: "act" }]);
  assert.deepEqual(union.added, ["dry"]);
});

test("the mustRerun union keeps a disabled angle skipped when the latest closed round log has no act item of it", async () => {
  const union = await disabledUnionWithPriorLog([]);
  assert.deepEqual(union.added, []);
  assert.deepEqual(union.skipped, ["dry"]);
});

test("the mustRerun union adds a disabled threat-model angle without an open act item", async () => {
  const union = await disabledUnionWithPriorLog([], "Threat-Model-delta-at-abc1234");
  assert.deepEqual(union.added, ["threat-model"]);
  assert.deepEqual(union.skipped, []);
});

test("the mustRerun union reads the prior act ledger under an explicit ledgerTmpRoot", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "gate-context-mustrerun-explicit-"));
  const id = { ...planId, gate: "pre_approval_gate" };
  const config = { version: 1, gates: { draft: { angles: ["correctness"] }, preApproval: { angles: ["correctness", { name: "dry", persona: "review", prompt: "p", enabled: false }] }, review: { angles: ["correctness"] } } };
  try {
    const planPath = path.resolve(repoRoot, buildCarryForwardPlanPath(id));
    await mkdir(path.dirname(planPath), { recursive: true });
    await writeFile(planPath, JSON.stringify({ ok: true, ...id, prevHead: "def4567890123", carried: [], mustRerun: [{ angle: "dry", reason: "x" }] }));
    const priorHead = "d".repeat(40);
    const logPath = path.resolve(repoRoot, buildLogPath({ ...id, headSha: priorHead, tmpRoot: "pinned-tmp" }));
    await mkdir(path.dirname(logPath), { recursive: true });
    await writeFile(logPath, JSON.stringify({ repo: id.repo, pr: id.pr, gate: id.gate, headSha: priorHead, verdict: "findings_present", findings: [{ severity: "worth-fixing-now", angle: "dry", summary: "s", judgeDisposition: "act" }] }), "utf8");
    const union = await unionAt({ config, ...id, ledgerTmpRoot: "pinned-tmp" }, repoRoot);
    assert.deepEqual(union.added, ["dry"]);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("the mustRerun union matches angle names case-insensitively across gates", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "gate-context-mustrerun-case-"));
  const id = { ...planId, gate: "draft_gate" };
  const config = { version: 1, gates: { draft: { angles: ["correctness", { name: "Foo", persona: "review", prompt: "p", enabled: false }] }, preApproval: { angles: [{ name: "foo", persona: "review", prompt: "p" }] }, review: { angles: ["correctness"] } } };
  try {
    const planPath = path.resolve(repoRoot, buildCarryForwardPlanPath(id));
    await mkdir(path.dirname(planPath), { recursive: true });
    await writeFile(planPath, JSON.stringify({ ok: true, ...id, prevHead: "def4567890123", carried: [], mustRerun: [{ angle: "foo", reason: "x" }] }));
    const union = await unionAt({ config, ...id }, repoRoot);
    assert.ok(union.angles.map((a) => a.toLowerCase()).includes("foo"));
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("unionRationale replaces the resolver dropped row of a union-added angle with the added row", () => {
  const rows = unionRationale([{ angle: "orphan-angle", action: "dropped", reason: "not relevant" }, { angle: "correctness", action: "kept", reason: "k" }], { added: ["orphan-angle"], skipped: [] });
  assert.deepEqual(rows.filter((r) => r.angle === "orphan-angle"), [{ angle: "orphan-angle", action: "added", reason: "carry_forward_must_rerun" }]);
});

test("write-gate-context main() adds the mustRerun orphan angle from the keyed plan", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "gate-context-main-mustrerun-"));
  const id = { ...planId, gate: "draft_gate" };
  try {
    await writeFile(path.join(repoRoot, ".devloops.yaml"), "version: 1\ngates:\n  draft:\n    angles:\n      - name: correctness\n  spike:\n    angles:\n      - name: orphan-angle\n        persona: review\n        prompt: p\n", "utf8");
    const planPath = path.resolve(repoRoot, buildCarryForwardPlanPath(id));
    await mkdir(path.dirname(planPath), { recursive: true });
    await writeFile(planPath, JSON.stringify({ ok: true, ...id, prevHead: "def4567890123", carried: [], mustRerun: [...orphanRow, { angle: "ghost-angle", reason: "x" }] }));
    const run = async (_command, args) => (args[0] === "pr" && args[1] === "view"
      ? { code: 0, stdout: JSON.stringify({ body: "b", closingIssuesReferences: [], baseRefName: "main", labels: [{ name: "gate:full" }] }), stderr: "" }
      : { code: 0, stdout: JSON.stringify({ body: "b" }), stderr: "" });
    useGhBridge(run);
    await writeGateContextMain(["--repo", id.repo, "--pr", String(id.pr), "--gate", id.gate, "--head-sha", id.headSha], { repoRoot, run, checkBaseFreshness: async () => ({ ok: true, status: "base_current", base: "main" }) });
    const artifact = await readGateContext(id, { repoRoot });
    assert.ok(artifact.resolvedAngles.includes("orphan-angle"));
    assert.deepEqual(artifact.rationale.filter((r) => ["orphan-angle", "ghost-angle"].includes(r.angle)), [
      { angle: "orphan-angle", action: "added", reason: "carry_forward_must_rerun" },
      { angle: "ghost-angle", action: "dropped", reason: "skipped: no_resolvable_prompt_or_disabled_entry" },
    ]);
    assert.ok(artifact.fanout.preflight.pendingGroups.some((g) => JSON.stringify(g).includes("orphan-angle")));
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

for (const [name, plan, gate, want] of [
  ["a sibling name maps to its base angle", { mustRerun: [{ angle: "orphan-angle-delta-at-abc1234", reason: "x" }] }, "draft_gate", ["correctness", "orphan-angle"]],
  ["copilot-body adds nothing", { mustRerun: [{ angle: "copilot-body", reason: "x" }] }, "draft_gate", ["correctness"]],
  ["case-differing duplicates add one angle", { mustRerun: [{ angle: "Correctness", reason: "x" }, { angle: "Orphan-Angle", reason: "x" }, { angle: "orphan-angle", reason: "x" }] }, "draft_gate", ["correctness", "orphan-angle"]],
  ["an unconfigured angle is skipped", { mustRerun: [{ angle: "ghost-angle", reason: "x" }] }, "draft_gate", ["correctness"]],
  ["a plan for another head adds nothing", { headSha: "fff9999999999", mustRerun: orphanRow }, "draft_gate", ["correctness"]],
  ["a plan with ok:false adds nothing", { ok: false, mustRerun: orphanRow }, "draft_gate", ["correctness"]],
  ["the review gate takes no union", { mustRerun: orphanRow }, "review", ["correctness"]],
]) {
  test(`the mustRerun union: ${name}`, async () => {
    await withPlanContext(plan, gate, async ({ writePlan, build }) => {
      await writePlan();
      assert.deepEqual(await build(), want);
    });
  });
}

// The plan names no angle outside the gate's contract pool (ADR 3977).
const POOL_ANGLES = ["acceptance-criteria", "contradiction-lens", "docs", "holistic", "renderer-security"];
async function poolBoundRepo(deltaPath, priorAngles, { maxAnglesPerGroup, withBaseRef = true } = {}) {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "carry-forward-pool-"));
  git(repoRoot, ["init", "-q", "-b", "main"]);
  git(repoRoot, ["config", "user.email", "test@example.com"]);
  git(repoRoot, ["config", "user.name", "Test"]);
  const poolYaml = POOL_ANGLES.map((name) => `      - name: ${name}\n        persona: review\n        prompt: p`).join("\n");
  await writeFile(path.join(repoRoot, ".devloops.yaml"), `version: 1\ngates:\n${maxAnglesPerGroup ? `  fanout:\n    maxAnglesPerGroup: ${maxAnglesPerGroup}\n    groups: []\n` : ""}  preApproval:\n    angles:\n${poolYaml}\n`, "utf8");
  await mkdir(path.join(repoRoot, path.dirname(deltaPath)), { recursive: true });
  await writeFile(path.join(repoRoot, deltaPath), "a\n", "utf8");
  git(repoRoot, ["add", "-A"]);
  git(repoRoot, ["commit", "-q", "-m", "base"]);
  if (withBaseRef) git(repoRoot, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
  const prevHead = git(repoRoot, ["rev-parse", "HEAD"]).trim().toLowerCase();
  await writeFile(path.join(repoRoot, deltaPath), "b\n", "utf8");
  git(repoRoot, ["add", "-A"]);
  git(repoRoot, ["commit", "-q", "-m", "delta"]);
  const headSha = git(repoRoot, ["rev-parse", "HEAD"]).trim().toLowerCase();
  const logPath = path.join(repoRoot, buildLogPath({ repo: "o/n", pr: 7, gate: "pre_approval_gate", headSha: prevHead, tmpRoot: "tmp" }));
  await mkdir(path.dirname(logPath), { recursive: true });
  const perAngle = priorAngles.map((angle) => ({ angle, reviewer: `review-${angle}` }));
  await writeFile(logPath, JSON.stringify({ headSha: prevHead, verdict: "clean", provenance: { distinctReviewers: perAngle.length, perAngle } }), "utf8");
  return { repoRoot, args: ["--repo", "o/n", "--pr", "7", "--gate", "pre_approval_gate", "--prev-head", prevHead, "--head-sha", headSha, "--tmp-root", "tmp"], headSha };
}

test("CLI plan drops prior angles outside the gate pool: the PR 3974 selection dispatches 7 angles the writer accepts (issue 3977)", async () => {
  const prior = ["dry", "yagni", ...POOL_ANGLES, "threat-model", "pr-checklist"];
  const { repoRoot, args, headSha } = await poolBoundRepo("packages/core/src/config/extension-defaults.yaml", prior);
  try {
    const result = await runMain(args, { repoRoot });
    assert.deepEqual(result.mustRerun.map((m) => m.angle).sort(), [...POOL_ANGLES, "pr-checklist", "threat-model"].sort());
    assert.deepEqual(result.carried, []);
    const { config } = await loadDevLoopConfigStrict({ repoRoot });
    const union = await unionMustRerunAngles([], { repo: "o/n", pr: 7, gate: "pre_approval_gate", headSha, tmpRoot: "tmp" }, { repoRoot, config });
    assert.equal(union.angles.length, 7);
    assert.deepEqual(await checkProvenanceAngleCoverage({ perAngle: union.angles.map((angle) => ({ angle })) }, "pre_approval_gate", { repoRoot }), { warning: null });
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("CLI plan never carries a clean prior angle outside the gate pool (issue 3977)", async () => {
  const { repoRoot, args } = await poolBoundRepo("docs/guide.md", ["dry", "docs", "holistic"]);
  try {
    const result = await runMain(args, { repoRoot });
    const names = [...result.carried, ...result.mustRerun].map((entry) => entry.angle);
    assert.ok(!names.includes("dry"));
    assert.ok(names.includes("holistic"));
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("CLI plan keeps a clean in-pool angle carried in its unit when a re-run angle outside the pool shares it (issue 3977)", async () => {
  const { repoRoot, args } = await poolBoundRepo("src/a.mjs", ["dry", "docs"], { maxAnglesPerGroup: 2, withBaseRef: false });
  try {
    const result = await runMain(args, { repoRoot });
    assert.ok(!result.mustRerun.some((m) => m.angle === "dry"), JSON.stringify(result));
    assert.ok(!result.carried.some((c) => c.angle === "dry"));
    // The carried angle keeps its unit: it is not demoted to a base_unit_rerun.
    assert.ok(result.carried.some((c) => c.angle === "docs"), JSON.stringify(result));
    assert.ok(!result.mustRerun.some((m) => m.angle === "docs"), JSON.stringify(result));
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});
