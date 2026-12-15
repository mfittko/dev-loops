// Single-wave gate fan-out: every planned round under the shipped group table,
// the 5-angle reviewer-unit bound and gates.fanout.maxConcurrent: 5 emits at
// most 5 dispatch units and releases them in exactly one wave, with no primer or
// lead-reviewer step before it. write-gate-context.mjs packs whole base units
// when a round has more units than the effective concurrency, and refuses a
// round above maxConcurrent x 5 angles. The same holds under the Claude clamp
// (5) and a Pi env (one runs.all call per wave).
import assert from "node:assert/strict";
import { copyFile, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "bun:test";
import { expandDispatchUnits, isPackedUnitName, packDispatchUnits } from "../../scripts/github/_dispatch-units.mjs";
import { dispatchUnitScope } from "../../scripts/github/_dispatch-units.mjs";
import { DISPATCH_POINTER_MAX_BYTES, filterTemplateSections } from "../../scripts/github/_work-order-protocol.mjs";
import { buildGateContextPath, mapGateToConfigKey, parseWriteGateContextCliArgs, resolveFanoutDispatch, writeGateContext } from "../../scripts/github/write-gate-context.mjs";
import {
  loadDevLoopConfig,
  resolveFanoutEffectiveConcurrency,
  resolveFanoutGroups,
  resolveGateAngleContract,
  RESERVED_PACKED_FANOUT_GROUP_NAME_RE,
} from "@dev-loops/core/config";
import { angleReviewSurface } from "@dev-loops/core/loop/gate-carry-forward";
import { fanoutReviewerPairingError, scheduleFanoutWaves } from "@dev-loops/core/loop/gate-fanin";
import { REVIEWER_UNIT_MAX_ANGLES } from "@dev-loops/core/loop/reviewer-unit-bound";
import { NEUTRAL_RUN_ID_VAR, RUN_ID_MARKERS } from "@dev-loops/core/loop/run-context";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const emitCliPath = path.resolve(REPO_ROOT, "scripts/github/emit-fanout-dispatch.mjs");
const REPO = "o/r";
const PR = "7";
const HEAD_SHA = "c".repeat(40);

// The CI fixture lives in a per-process temp dir, so concurrent runs never share the file.
const CI_DIR = mkdtempSync(path.join(os.tmpdir(), "dev-loops-single-wave-ci-"));
process.on("exit", () => rmSync(CI_DIR, { recursive: true, force: true }));

// A draft_gate fan-out needs the settled-green wait-pr-checks result (issue 3414).
function withGreenCi(argv) {
  if (argv[argv.indexOf("--gate") + 1] !== "draft_gate") return argv;
  const file = path.join(CI_DIR, `ci-${HEAD_SHA}.json`);
  writeFileSync(file, JSON.stringify({ ok: true, status: "success", settled: true, ciStatus: "success", headSha: HEAD_SHA }));
  return [...argv, "--ci-file", file];
}

const piRunIdMarker = RUN_ID_MARKERS.find((m) => m !== NEUTRAL_RUN_ID_VAR);
function claudeEnv() {
  return { ...process.env, CLAUDECODE: "1" };
}
function piEnv() {
  const env = { ...process.env, [piRunIdMarker]: "pi-run-1" };
  delete env.CLAUDECODE;
  return env;
}
const HARNESS_ENVS = [["claude", claudeEnv], ["pi", piEnv]];

const { config: REPO_CONFIG, errors: REPO_CONFIG_ERRORS } = await loadDevLoopConfig({ repoRoot: REPO_ROOT });
const SHIPPED_DIR = await mkdtemp(path.join(os.tmpdir(), "dev-loops-shipped-config-"));
const { config: SHIPPED_CONFIG } = await loadDevLoopConfig({ repoRoot: SHIPPED_DIR });
await rm(SHIPPED_DIR, { recursive: true, force: true });

// The round's first N angles in shipped catalog order, always including the
// mandatory holistic angle: the first N-1 non-holistic pool angles + holistic.
function roundAngles(configGate, n, config = REPO_CONFIG) {
  const { pool } = resolveGateAngleContract(config, configGate);
  const others = pool.filter((a) => a !== "holistic");
  return n >= pool.length ? [...pool] : [...others.slice(0, n - 1), "holistic"];
}

// The repo's draft pool without three leftover angles. The shipped groups hold 7
// base units of 3, 2, 4, 3, 3, 5 and 4 angles for the whole 24-angle pool, and
// those do not bin-pack into 5 units of 5 angles without size evidence.
const FULL_DRAFT_ROUND = resolveGateAngleContract(REPO_CONFIG, "draft").pool.filter((a) => !["no-op", "packaging-runtime", "pr-comments"].includes(a));

function configuredNames(config) {
  return new Set((config.gates.fanout.groups ?? []).map((g) => g.name));
}

// The units the emitter dispatches (--pending) for a round planned by
// write-gate-context.mjs: resolveFanoutDispatch (packing) then the emitter's
// own cap-split.
function plannedUnits(config, configGate, angles, env, options = {}) {
  const plan = resolveFanoutDispatch(config, configGate, angles, { env, ...options });
  return { plan, units: expandDispatchUnits(plan.pendingGroups, configuredNames(config)) };
}

function assertSingleWave(config, units, env, label) {
  const maxConcurrent = resolveFanoutEffectiveConcurrency(config, env);
  assert.ok(units.length <= maxConcurrent, `${label}: ${units.length} units exceed maxConcurrent ${maxConcurrent}`);
  assert.equal(scheduleFanoutWaves(units, maxConcurrent).length, 1, `${label}: exactly one wave`);
  for (const u of units) assert.ok(u.angles.length <= REVIEWER_UNIT_MAX_ANGLES, `${label}: unit ${u.name} has ${u.angles.length} angles`);
}

function assertCoverage(units, angles) {
  // Breadth unchanged: every resolved angle is dispatched exactly once, and
  // holistic keeps its own angle entry inside exactly one unit.
  assert.deepEqual(units.flatMap((u) => u.angles).sort(), [...angles].sort());
  if (angles.includes("holistic")) assert.equal(units.filter((u) => u.angles.includes("holistic")).length, 1);
}

describe("single-wave fan-out under the shipped group table and maxConcurrent 5", () => {
  test("this repo configures maxConcurrent 5 and keeps queue.maxParallel 3; the shipped default is 5", () => {
    assert.deepEqual(REPO_CONFIG_ERRORS, []);
    assert.equal(REPO_CONFIG.gates.fanout.maxConcurrent, 5);
    assert.equal(SHIPPED_CONFIG.gates.fanout.maxConcurrent, 5);
    assert.equal(REPO_CONFIG.queue.maxParallel, 3);
    assert.equal(REPO_CONFIG.gates.fanout.maxAnglesPerGroup, 5);
    assert.equal(REVIEWER_UNIT_MAX_ANGLES, 5);
  });

  const ROUNDS = [
    ["draft", 10],
    ["draft", 12],
    ["preApproval", 10],
    ["preApproval", 12],
  ];
  for (const [configGate, n] of ROUNDS) {
    for (const [harness, env] of HARNESS_ENVS) {
      test(`${configGate}, first ${n} shipped angles incl. holistic (${harness}): at most maxConcurrent units, exactly one wave`, () => {
        const angles = roundAngles(configGate, n);
        assert.equal(angles.length, n);
        assert.ok(angles.includes("holistic"));
        const { units } = plannedUnits(REPO_CONFIG, configGate, angles, env());
        assert.equal(resolveFanoutEffectiveConcurrency(REPO_CONFIG, env()), 5);
        assertSingleWave(REPO_CONFIG, units, env(), `${configGate}/${n}`);
        assertCoverage(units, angles);
      });
    }
  }

  for (const [label, config, expectedPool] of [["shipped 24-angle draft catalog", SHIPPED_CONFIG, 24], ["this repo's 23-angle draft pool plus the seam-only threat-model", REPO_CONFIG, 24]]) {
    for (const [harness, env] of HARNESS_ENVS) {
      test(`full round, ${label} (${harness}): packed into one grouped wave of at most 5 units`, () => {
        const { pool: fullPool } = resolveGateAngleContract(config, "draft");
        assert.equal(fullPool.length, expectedPool);
        const pool = config === REPO_CONFIG ? FULL_DRAFT_ROUND : fullPool;
        const baseUnits = expandDispatchUnits(resolveFanoutGroups(config, "draft", pool), configuredNames(config));
        assert.ok(baseUnits.length > 5, "the unpacked full round exceeds one wave");
        const { units } = plannedUnits(config, "draft", pool, env());
        assertSingleWave(config, units, env(), label);
        assert.ok(units.some((u) => u.angles.length > 1), "grouped dispatch");
        assertCoverage(units, pool);
      });
    }
  }

  // Same-head resume after a partial wave: the packed grouping is derived from
  // the round's FULL resolved angle set, so re-planning with some packed units
  // already complete re-derives the IDENTICAL membership and the recorded
  // provenance still admits the wave-1 reviewers. Before this, packing keyed on
  // the pending set, so a resume re-planned the unpacked grouping, recorded it
  // as provenance.dispatchUnits, and fanoutReviewerPairingError refused a
  // legitimate round (the documented resume contract became unreachable).
  for (const [harness, env] of HARNESS_ENVS) {
    test(`same-head resume after a partial packed wave (${harness}): stable membership, one pending wave`, () => {
      const pool = FULL_DRAFT_ROUND;
      const resolvedGroups = resolveFanoutGroups(REPO_CONFIG, "draft", pool);
      const first = resolveFanoutDispatch(REPO_CONFIG, "draft", pool, { env: env() });
      const wave1 = expandDispatchUnits(first.pendingGroups, configuredNames(REPO_CONFIG));
      const shared = wave1.find((u) => u.angles.length > 1);
      assert.ok(shared, "the packed round shares at least one unit");

      // Wave-1 provenance: one reviewer per emitted unit, the packed unit's own
      // name as its recorded group (the emitter's rule for a packed unit).
      const perAngle = wave1.flatMap((unit, index) => unit.angles.map((angle) => ({
        angle,
        reviewer: `r${index}`,
        ...(unit.angles.length > 1 ? { group: unit.name } : {}),
      })));
      assert.equal(fanoutReviewerPairingError(perAngle, resolvedGroups, first.pendingGroups), null, "wave 1 records a membership that admits its own reviewers");

      // Resume at the same head with that unit's angles already complete.
      const resumed = resolveFanoutDispatch(REPO_CONFIG, "draft", pool, { env: env(), completedAngles: [...shared.angles] });
      assert.deepEqual(resumed.groups, first.groups, "the packed membership is stable under a pending-set change");
      assert.equal(fanoutReviewerPairingError(perAngle, resolvedGroups, resumed.groups), null, "the wave-1 reviewer is still admitted after the resume");

      const wave2 = expandDispatchUnits(resumed.pendingGroups, configuredNames(REPO_CONFIG));
      assertSingleWave(REPO_CONFIG, wave2, env(), `resume ${harness}`);
      assert.equal(wave2.length, wave1.length - 1, "the shortfall is exactly the completed unit");
      assert.equal(wave2.some((u) => u.name === shared.name), false);

      // Differential: against the unpacked full grouping — what the pending-keyed
      // packing recorded on a resume before this fix — the same provenance is refused.
      const unpacked = expandDispatchUnits(resolveFanoutGroups(REPO_CONFIG, "draft", pool), configuredNames(REPO_CONFIG));
      assert.notEqual(fanoutReviewerPairingError(perAngle, null, unpacked), null, "the unpacked grouping cannot admit the packed wave's shared reviewer");
    });
  }

  // Carry-forward re-gate: the round resolves the full pool, the carry-forward
  // seam proves the carriable angles carried, and only N stay fresh.
  function carriable(config, configGate, angle) {
    const { mandatoryAngles } = resolveGateAngleContract(config, configGate);
    return angleReviewSurface(angle, { alwaysRerun: mandatoryAngles }).kind === "kinds";
  }
  for (const fresh of [2, 3, 4]) {
    for (const [harness, env] of HARNESS_ENVS) {
      test(`carry-forward round with ${fresh} fresh angles (${harness}): carried angles stripped per angle, one wave`, () => {
        const { pool } = resolveGateAngleContract(REPO_CONFIG, "draft");
        const carriableAngles = pool.filter((a) => carriable(REPO_CONFIG, "draft", a));
        const freshAngles = ["holistic", ...carriableAngles.slice(0, fresh - 1)];
        const carried = carriableAngles.filter((a) => !freshAngles.includes(a));
        const angles = pool.filter((a) => freshAngles.includes(a) || carried.includes(a));
        const { plan, units } = plannedUnits(REPO_CONFIG, "draft", angles, env(), { carriedAngles: carried });
        assertSingleWave(REPO_CONFIG, units, env(), `carry-forward ${fresh}`);
        assert.ok(units.length >= 1 && units.length <= fresh);
        // Issue 2511: carried angles are stripped per angle, so exactly the fresh
        // angles are dispatched (a mixed unit no longer re-briefs its carried angle).
        const dispatched = units.flatMap((u) => u.angles);
        assert.deepEqual([...dispatched].sort(), [...freshAngles].sort(), "only fresh angles dispatch");
        for (const angle of freshAngles) assert.equal(dispatched.filter((a) => a === angle).length, 1);
        assert.equal(new Set(dispatched).size, dispatched.length);
        assert.deepEqual(plan.preflight.carriedAngles.sort(), [...carried].sort());
      });
    }
  }

  // Act index 2 (round 4): a packed re-gate must not re-dispatch a
  // fully-carried base unit. The full resolved set still holds it, but the
  // dispatch plan is packed from the DISPATCHABLE set (resolved units minus
  // fully-carried groups), so a fully-carried group is never merged into a
  // fresh unit and re-reviewed. A partially-carried group keeps its recorded
  // membership (`groups`) but its pending unit drops the carried angle (issue 2511).
  test("packed re-gate drops a fully-carried group and strips the carried angle from a partially-carried group", () => {
    const pool = FULL_DRAFT_ROUND;
    const fullUnits = expandDispatchUnits(resolveFanoutGroups(REPO_CONFIG, "draft", pool), configuredNames(REPO_CONFIG));
    assert.ok(fullUnits.length > 5, "the full resolved round exceeds one wave (6 base units)");

    // correctness-input is a configured 4-angle group, so carrying all four angles
    // makes it a FULLY-carried base unit the plan must not dispatch at all.
    const fullyCarried = ["correctness", "input-validation", "scope", "threat-model"];
    const dropped = resolveFanoutDispatch(REPO_CONFIG, "draft", pool, { env: {}, carriedAngles: fullyCarried });
    const dispatched = dropped.pendingGroups.flatMap((u) => u.angles);
    for (const angle of fullyCarried) assert.ok(!dispatched.includes(angle), `fully-carried ${angle} is not re-dispatched`);
    assert.ok(
      !dropped.groups.some((g) => g.angles.every((a) => fullyCarried.includes(a))),
      "the fully-carried group is absent from the dispatch plan",
    );
    assertSingleWave(REPO_CONFIG, expandDispatchUnits(dropped.pendingGroups, configuredNames(REPO_CONFIG)), {}, "fully-carried dropped");

    // Carrying only one angle of the group keeps it partially fresh: the
    // recorded unit keeps both angles, the pending unit holds only the fresh one.
    const partial = resolveFanoutDispatch(REPO_CONFIG, "draft", pool, { env: {}, carriedAngles: ["correctness"] });
    const partialUnit = partial.groups.find((g) => g.angles.includes("input-validation"));
    assert.ok(partialUnit, "the partially-carried group's fresh angle is planned");
    assert.ok(partialUnit.angles.includes("correctness"), "the recorded unit keeps its carried angle");
    const pendingAngles = partial.pendingGroups.flatMap((g) => g.angles);
    assert.ok(pendingAngles.includes("input-validation"), "the fresh angle is pending");
    assert.ok(!pendingAngles.includes("correctness"), "pendingGroups excludes the carried angle");
  });

  // Act index 2 (round 3): a carry-forward round whose FULL resolved set exceeds
  // capacity but whose DISPATCHABLE plan fits one wave is not refused. Before
  // this, the refusal keyed on the full resolved set — which can never shrink
  // below the carried angles — so a legitimate carry-forward re-gate was refused
  // fail-closed with no plan at all.
  test("carry-forward round above the full-set capacity is planned when the dispatchable plan fits one wave", () => {
    // Zero-padded so catalog-less ordering (lexicographic) matches the array.
    const angles = Array.from({ length: 30 }, (_, i) => `angle-${String(i).padStart(2, "0")}`);
    const carried = angles.slice(0, 25);
    // Over-refusal trigger: the full resolved set (30 angles > capacity 25) cannot pack.
    assert.throws(() => resolveFanoutDispatch(null, "draft", angles, { env: {} }), /GATE-EXEC-FANOUT-CAPACITY/);

    const plan = resolveFanoutDispatch(null, "draft", angles, { env: {}, carriedAngles: carried });
    const fresh = angles.slice(25);
    assert.deepEqual(plan.groups, [{ name: `group:${fresh.join("+")}`, angles: fresh }], "only the dispatchable unit remains");
    // pendingGroups are cap-split dispatch units and also carry their `group`.
    assert.deepEqual(plan.pendingGroups.map(({ name, angles: a }) => ({ name, angles: a })), plan.groups);
    assertSingleWave(null, plan.pendingGroups, {}, "carry-forward above full capacity");
    // The recorded membership admits the wave's shared reviewer against the
    // ledger's re-derived base units (the fresh angles only).
    const perAngle = plan.groups.flatMap((u) => u.angles.map((angle) => ({ angle, reviewer: "r-shared", group: u.name })));
    assert.equal(fanoutReviewerPairingError(perAngle, resolveFanoutGroups(null, "draft", fresh), plan.groups), null, "the recorded dispatchable membership admits the wave's shared reviewer");

    // Resume stability: a same-head resume after that unit completes re-derives
    // the IDENTICAL dispatchable plan (carried is fixed for the round).
    const resumed = resolveFanoutDispatch(null, "draft", angles, { env: {}, carriedAngles: carried, completedAngles: [...fresh] });
    assert.deepEqual(resumed.groups, plan.groups, "the dispatchable membership is stable under a same-head resume");
    assert.deepEqual(resumed.pendingGroups, [], "the completed unit leaves nothing pending");
  });

  // Act index 7 (round 3): the refusal names the set it actually counted — the
  // resolved angle count and the fresh (non-carried) subset — never labeling
  // carried angles as fresh.
  test("capacity refusal names the resolved angle count and the fresh subset separately", () => {
    const allFresh = Array.from({ length: 26 }, (_, i) => `angle-${String(i).padStart(2, "0")}`);
    assert.throws(
      () => resolveFanoutDispatch(null, "draft", allFresh, { env: {} }),
      /GATE-EXEC-FANOUT-CAPACITY: refusing — the round resolves 26 angles \(26 fresh, 0 carried forward\) .*capacity 25\)/,
    );
    // A dispatchable plan that still cannot pack reports the carried subset too.
    const config = { version: 1, gates: { fanout: { groups: [], maxAnglesPerGroup: 2, maxConcurrent: 5 } } };
    const angles = Array.from({ length: 30 }, (_, i) => `angle-${String(i).padStart(2, "0")}`);
    assert.throws(
      () => resolveFanoutDispatch(config, "draft", angles, { env: {}, carriedAngles: angles.slice(0, 4) }),
      /GATE-EXEC-FANOUT-CAPACITY: refusing — the round resolves 30 angles \(26 fresh, 4 carried forward\) .*capacity 25\)/,
    );
  });

  // One fresh angle in each of the 4 draft configured groups plus leftovers.
  function partialRound(config, leftoverCount) {
    const { pool } = resolveGateAngleContract(config, "draft");
    const grouped = new Set();
    const firsts = [];
    for (const group of config.gates.fanout.groups ?? []) {
      const member = group.angles.find((a) => pool.includes(a));
      if (member && firsts.length < 4) firsts.push(member);
      for (const a of group.angles) grouped.add(a);
    }
    assert.equal(firsts.length, 4);
    const leftovers = pool.filter((a) => !grouped.has(a) && a !== "holistic").slice(0, leftoverCount - 1);
    return [...firsts, "holistic", ...leftovers];
  }
  for (const [leftoverCount, maxConcurrent] of [[3, 5], [8, 5], [3, 4]]) {
    for (const [harness, env] of HARNESS_ENVS) {
      test(`partial round, one angle per draft configured group + ${leftoverCount} leftovers, maxConcurrent ${maxConcurrent} (${harness}): one wave`, () => {
        const config = structuredClone(REPO_CONFIG);
        config.gates.fanout.maxConcurrent = maxConcurrent;
        const angles = partialRound(config, leftoverCount);
        const { units } = plannedUnits(config, "draft", angles, env());
        assertSingleWave(config, units, env(), `partial ${leftoverCount}/${maxConcurrent}`);
        assertCoverage(units, angles);
      });
    }
  }

  for (const [harness, env] of HARNESS_ENVS) {
    test(`single-angle round (${harness}): one unit, one wave`, () => {
      const { units } = plannedUnits(REPO_CONFIG, "draft", ["holistic"], env());
      assert.deepEqual(units.map((u) => u.angles), [["holistic"]]);
      assertSingleWave(REPO_CONFIG, units, env(), "single-angle");
    });
  }

  test("packed names and scopes distinguish every bin from a configured name matching the old derived encoding", () => {
    const oldDerivedName = "packed:5b2261222c2262225d"; // old UTF-8 JSON hex for ["a","b"]
    const bins = packDispatchUnits([
      { name: oldDerivedName, angles: ["raw-1", "raw-2", "raw-3", "raw-4", "raw-5"] },
      { name: "a", angles: ["a-1", "a-2"] },
      { name: "b", angles: ["b-1", "b-2"] },
    ], 2);
    assert.equal(bins.length, 2);
    assert.deepEqual(packDispatchUnits([
      { name: "b", angles: ["b-1", "b-2"] },
      { name: oldDerivedName, angles: ["raw-1", "raw-2", "raw-3", "raw-4", "raw-5"] },
      { name: "a", angles: ["a-1", "a-2"] },
    ], 2), bins, "bin identities are deterministic and member-order independent");
    assert.notEqual(bins[0].name, bins[1].name);
    assert.notEqual(dispatchUnitScope("draft_gate", bins[0]), dispatchUnitScope("draft_gate", bins[1]));
    for (const bin of bins) assert.match(bin.name, /^packed:sha256:[0-9a-f]{64}$/);
  });

  test("packing is deterministic: the same input gives the same units", () => {
    const pool = FULL_DRAFT_ROUND;
    const first = resolveFanoutDispatch(REPO_CONFIG, "draft", pool, { env: {} });
    const second = resolveFanoutDispatch(structuredClone(REPO_CONFIG), "draft", [...pool], { env: {} });
    assert.deepEqual(second.groups, first.groups);
    assert.deepEqual(second.pendingGroups, first.pendingGroups);
    // Input order never moves a unit boundary: angles are ordered by the pool.
    const reversed = resolveFanoutDispatch(REPO_CONFIG, "draft", [...pool].reverse(), { env: {} });
    assert.deepEqual(reversed.groups, first.groups);
    const unpackedAngles = pool.slice(0, 17);
    const unpacked = resolveFanoutDispatch(REPO_CONFIG, "draft", unpackedAngles, { env: {} });
    assert.deepEqual(resolveFanoutDispatch(REPO_CONFIG, "draft", [...unpackedAngles].reverse(), { env: {} }).groups, unpacked.groups);
  });

  // Property: for maxConcurrent 1..5 and 1..maxConcurrent x 5 fresh angles,
  // with singleton base units and with 5-angle auto-chunks (both always
  // packable), the plan is at most maxConcurrent units of at most 5 angles in
  // one wave covering every angle; one angle above capacity is refused. With
  // 2-angle base units FFD can also refuse below capacity (a base unit is never
  // split), and it refuses rather than planning a second wave.
  test("property: unit count <= maxConcurrent and no unit above 5 angles up to capacity; refusal above it", () => {
    for (let maxConcurrent = 1; maxConcurrent <= 5; maxConcurrent += 1) {
      for (const maxAnglesPerGroup of [1, 2, 5]) {
        const config = { version: 1, gates: { fanout: { groups: [], maxConcurrent, maxAnglesPerGroup } } };
        const capacity = maxConcurrent * REVIEWER_UNIT_MAX_ANGLES;
        for (let n = 1; n <= capacity; n += 1) {
          const angles = Array.from({ length: n }, (_, i) => `angle-${i}`);
          let units;
          try {
            ({ units } = plannedUnits(config, "draft", angles, {}));
          } catch (error) {
            assert.equal(maxAnglesPerGroup, 2, `M=${maxConcurrent} N=${maxAnglesPerGroup} n=${n}: unexpected refusal ${error.message}`);
            assert.match(error.message, /GATE-EXEC-FANOUT-CAPACITY/);
            continue;
          }
          assert.ok(units.length <= maxConcurrent, `M=${maxConcurrent} N=${maxAnglesPerGroup} n=${n}: ${units.length} units`);
          for (const u of units) assert.ok(u.angles.length <= REVIEWER_UNIT_MAX_ANGLES);
          assert.equal(scheduleFanoutWaves(units, maxConcurrent).length, 1);
          assert.deepEqual(units.flatMap((u) => u.angles).sort(), [...angles].sort());
        }
        const over = Array.from({ length: capacity + 1 }, (_, i) => `angle-${i}`);
        assert.throws(() => resolveFanoutDispatch(config, "draft", over, { env: {} }), new RegExp(`GATE-EXEC-FANOUT-CAPACITY: refusing — the round resolves ${capacity + 1} angles \\(${capacity + 1} fresh, 0 carried forward\\) .*capacity ${capacity}\\)`));
      }
    }
  });

  test("sequential dispatch stays an explicit serial opt-out: no packing, one unit per wave", () => {
    const config = structuredClone(REPO_CONFIG);
    config.gates.fanout.sequential = true;
    const { pool } = resolveGateAngleContract(config, "draft");
    const plan = resolveFanoutDispatch(config, "draft", pool, { env: {} });
    assert.equal(plan.effectiveConcurrency, 1);
    assert.ok(plan.pendingWavePlan.length > 1);
    assert.ok(plan.pendingWavePlan.every((w) => w.length === 1));
  });

  test("rollback: a repo gates.fanout.groups entry { name: holistic, angles: [holistic] } restores the holistic singleton unit, never packed when the round fits", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-holistic-rollback-"));
    try {
      // gates.fanout.groups merges wholesale; a real override restates the
      // shipped table too. The holistic entry alone is enough to pin placement.
      await writeFile(path.join(tmpDir, ".devloops"), [
        "version: 1",
        "gates:",
        "  fanout:",
        "    groups:",
        "      - name: holistic",
        "        angles: [holistic]",
        "",
      ].join("\n"), "utf8");
      const { config, errors } = await loadDevLoopConfig({ repoRoot: tmpDir });
      assert.deepEqual(errors, []);
      const angles = roundAngles("preApproval", 12, config);
      const { units } = plannedUnits(config, "preApproval", angles, claudeEnv());
      const holisticUnits = units.filter((u) => u.angles.includes("holistic"));
      assert.equal(holisticUnits.length, 1);
      assert.deepEqual(holisticUnits[0].angles, ["holistic"]);
      assertSingleWave(config, units, claudeEnv(), "rollback");
      assert.deepEqual(units.flatMap((u) => u.angles).sort(), [...angles].sort());
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

// Dispatch sequence as the gate coordinator runs it: emit, then release waves
// of the emitted units. The first wave carries reviewer 1 together with its
// siblings (no 1 -> wait -> N shape), no unit is a primer, and no primer
// artifact is written. Pi releases each wave as one runs.all call. The full
// 20-angle pool emits packed units whose holistic entry keeps its own prompt
// and findings artifact.
describe("no primer or lead-reviewer serialization precedes the first wave", () => {
  const CASES = [];
  for (const [gate, configGate] of [["draft_gate", "draft"], ["pre_approval_gate", "preApproval"]]) CASES.push([gate, configGate, 12]);
  CASES.push(["draft_gate", "draft", 20]);
  for (const [gate, configGate, n] of CASES) for (const [harness, env] of HARNESS_ENVS) {
    test(`${n}-angle ${configGate} round (${harness}): all emitted units release together in the first wave`, async () => {
      const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-single-wave-"));
      try {
        await copyFile(path.join(REPO_ROOT, ".devloops"), path.join(tmpDir, ".devloops"));
        const { config } = await loadDevLoopConfig({ repoRoot: tmpDir });
        const angles = roundAngles(configGate, n);
        assert.equal(angles.length, n);
        const options = parseWriteGateContextCliArgs([
          "--repo", REPO, "--pr", PR, "--gate", gate, "--head-sha", HEAD_SHA,
          "--angles", JSON.stringify(angles),
        ]);
        options.config = config;
        options.fanoutDispatch = resolveFanoutDispatch(config, mapGateToConfigKey(gate), angles, { env: env() });
        await writeGateContext(options, { repoRoot: tmpDir });

        const result = spawnSync("node", withGreenCi([emitCliPath, "--repo", REPO, "--pr", PR, "--gate", gate, "--head-sha", HEAD_SHA]), {
          cwd: tmpDir,
          encoding: "utf8",
          env: env(),
        });
        assert.equal(result.status, 0, result.stderr || result.stdout);
        const payload = JSON.parse(result.stdout);
        assert.equal(payload.maxConcurrent, 5);
        assert.ok(payload.count <= payload.maxConcurrent);
        const waves = scheduleFanoutWaves(payload.units, payload.maxConcurrent);
        // Pi: one runs.all call per wave; every round is one call.
        assert.equal(waves.length, 1);
        // Reviewer 1 is released with every sibling, never alone ahead of them.
        assert.deepEqual(waves[0].map((u) => u.scope), payload.units.map((u) => u.scope));
        assert.ok(waves[0].length > 1);
        for (const u of payload.units) assert.doesNotMatch(u.scope, /prime/);
        // Pull transport (#2416): the Agent prompt (Claude) and each runs.all
        // item task (Pi) is the compact envelope only, under the fixed cap.
        for (const u of payload.units) {
          assert.ok(Buffer.byteLength(u.dispatchPrompt) <= DISPATCH_POINTER_MAX_BYTES);
          // Self-describing: the pull command with concrete values, so a skewed reviewer definition still pulls.
          assert.match(u.dispatchPrompt, new RegExp(`\`dev-loops-run --repo-root /\\S+ scripts/github/pull-work-order\\.mjs ${u.executionIdentity}\``), u.dispatchPrompt);
          assert.match(u.dispatchPrompt, /follow its printed work order exactly/);
          assert.ok(u.promptBytes > 4 * Buffer.byteLength(u.dispatchPrompt), `${u.scope}: ${u.promptBytes} work-order bytes vs ${Buffer.byteLength(u.dispatchPrompt)} dispatch bytes`);
        }
        for (const u of payload.units) assert.ok(u.angles.length <= REVIEWER_UNIT_MAX_ANGLES);
        assert.deepEqual(payload.units.flatMap((u) => u.angles).sort(), [...angles].sort());
        // holistic keeps its own prompt, findings artifact and provenance slot
        // inside one shared unit.
        const holisticUnits = payload.units.filter((u) => u.workOrder.assignedAngles.includes("holistic"));
        assert.equal(holisticUnits.length, 1);
        const [holisticUnit] = holisticUnits;
        assert.ok(holisticUnit.angles.length > 1 && holisticUnit.angles.length <= REVIEWER_UNIT_MAX_ANGLES);
        assert.equal(typeof holisticUnit.group, "string");
        const angleText = filterTemplateSections(await readFile(holisticUnit.workOrder.roleTemplate.path, "utf8"), holisticUnit.workOrder.roleTemplate.keys);
        assert.match(angleText.split("### Angle: holistic")[1].split("### Angle:")[0], /holistic/i);
        assert.equal(holisticUnit.workOrder.outputRefs.filter((ref) => ref.endsWith("/holistic.json")).length, 1);
        const contextDir = path.join(tmpDir, "tmp", "gate-context", "o-r", "pr-7");
        const files = await readdir(contextDir);
        assert.equal(files.some((f) => f.includes("primer")), false, "no primer artifact is written");
      } finally {
        await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }
    });
  }
});

// Act index 6 follow-up (round-2 findings): the emitter's GATE-EXEC-FANOUT-CAPACITY
// half must be scoped to a genuinely cross-harness packed plan. An unconditional
// `emitted > effectiveConcurrency` check refused the three multi-wave shapes the
// gate-review contract exempts from packing/refusal — `gates.fanout.sequential`
// (effective 1), `mode: per-angle`, and the standalone `review` gate.
describe("emitter-side GATE-EXEC-FANOUT-CAPACITY is scoped to a cross-harness packed plan", () => {
  async function emitCase(devloops, angles, writeEnv, emitEnv) {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-emit-capacity-"));
    try {
      await writeFile(path.join(tmpDir, ".devloops"), devloops, "utf8");
      const { config } = await loadDevLoopConfig({ repoRoot: tmpDir });
      const options = parseWriteGateContextCliArgs([
        "--repo", REPO, "--pr", PR, "--gate", "draft_gate", "--head-sha", HEAD_SHA,
        "--angles", JSON.stringify(angles),
      ]);
      options.config = config;
      options.fanoutDispatch = resolveFanoutDispatch(config, "draft", angles, { env: writeEnv });
      await writeGateContext(options, { repoRoot: tmpDir });
      const result = spawnSync("node", withGreenCi([emitCliPath, "--repo", REPO, "--pr", PR, "--gate", "draft_gate", "--head-sha", HEAD_SHA]), {
        cwd: tmpDir,
        encoding: "utf8",
        env: emitEnv,
      });
      return { result, plan: options.fanoutDispatch };
    } finally {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  test("refuses a plan packed above this harness's effective concurrency", async () => {
    // Pi packs for 8; the Claude clamp resolves 5, so this harness would wave a
    // second wave. The refusal names the plan's bound and this harness's bound.
    const devloops = "version: 1\ngates:\n  fanout:\n    maxConcurrent: 8\n    maxAnglesPerGroup: 1\n    groups: []\n";
    const angles = ["a1", "a2", "a3", "a4", "a5", "a6"];
    const { result, plan } = await emitCase(devloops, angles, piEnv(), claudeEnv());
    assert.equal(plan.effectiveConcurrency, 8);
    assert.equal(result.status, 1, result.stderr || result.stdout);
    const output = `${result.stdout}${result.stderr}`;
    assert.match(output, /GATE-EXEC-FANOUT-CAPACITY/);
    assert.match(output, /effective maxConcurrent 8/);
    assert.match(output, /effective maxConcurrent 5/);
  });

  test("sequential: true keeps its documented one-unit-per-wave plan emittable", async () => {
    const devloops = "version: 1\ngates:\n  fanout:\n    sequential: true\n    maxAnglesPerGroup: 1\n    groups: []\n";
    // Real gate-pool angles: the emitter resolves each angle's reviewer persona,
    // so a synthetic name would fail past the capacity guard for an unrelated reason.
    const tmpConfig = await mkdtemp(path.join(os.tmpdir(), "dev-loops-emit-angles-"));
    await writeFile(path.join(tmpConfig, ".devloops"), devloops, "utf8");
    const { config: probeConfig } = await loadDevLoopConfig({ repoRoot: tmpConfig });
    await rm(tmpConfig, { recursive: true, force: true }).catch(() => {});
    const angles = resolveGateAngleContract(probeConfig, "draft").pool.slice(0, 3);
    const { result, plan } = await emitCase(devloops, angles, piEnv(), piEnv());
    assert.equal(plan.effectiveConcurrency, 1);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.equal(JSON.parse(result.stdout).count, 3);
  });

  test("a plan recorded above this harness's bound but emitting within it is not refused", async () => {
    // Pi plans maxConcurrent 8: 20 angles at 5/group resolve to 4 base units and
    // record effectiveConcurrency 8 (packing never ran — 4 <= 8). Emitted under
    // the Claude clamp (5) those 4 units still fit one wave, so a refusal keyed
    // on the recorded bound alone would be a false positive.
    const devloops = "version: 1\ngates:\n  fanout:\n    maxConcurrent: 8\n    maxAnglesPerGroup: 5\n    groups: []\n";
    const probeDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-emit-capacity-probe-"));
    await writeFile(path.join(probeDir, ".devloops"), devloops, "utf8");
    const { config: probeConfig } = await loadDevLoopConfig({ repoRoot: probeDir });
    await rm(probeDir, { recursive: true, force: true }).catch(() => {});
    const angles = resolveGateAngleContract(probeConfig, "draft").pool.slice(0, 20);
    const { result, plan } = await emitCase(devloops, angles, piEnv(), claudeEnv());
    assert.equal(plan.effectiveConcurrency, 8);
    assert.equal(plan.groups.length, 4);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.maxConcurrent, 5);
    assert.equal(payload.count, 4);
  });

  test("mode: per-angle keeps its multi-wave plan emittable across harnesses", async () => {
    // per-angle is the gate-review contract's explicit multi-wave opt-out: the
    // writer never packs it, so a recorded bound above this harness's must not
    // refuse the emitted singleton units under the tighter harness.
    const devloops = "version: 1\ngates:\n  fanout:\n    mode: per-angle\n    maxConcurrent: 8\n    maxAnglesPerGroup: 5\n    groups: []\n";
    const probeDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-emit-capacity-probe-"));
    await writeFile(path.join(probeDir, ".devloops"), devloops, "utf8");
    const { config: probeConfig } = await loadDevLoopConfig({ repoRoot: probeDir });
    await rm(probeDir, { recursive: true, force: true }).catch(() => {});
    const angles = resolveGateAngleContract(probeConfig, "draft").pool.slice(0, 9);
    const pi = await emitCase(devloops, angles, piEnv(), piEnv());
    assert.equal(pi.result.status, 0, pi.result.stderr || pi.result.stdout);
    assert.equal(JSON.parse(pi.result.stdout).count, 9);
    const claude = await emitCase(devloops, angles, piEnv(), claudeEnv());
    assert.equal(claude.plan.effectiveConcurrency, 8);
    assert.equal(claude.result.status, 0, claude.result.stderr || claude.result.stdout);
    assert.equal(JSON.parse(claude.result.stdout).count, 9);
  });

  // Write a context artifact with the sanctioned producer, mutate its `fanout`
  // record (to pin the guard's malformed/absent branches), then run the emitter.
  async function emitMutatedContext(devloops, angles, mutate) {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-emit-capacity-"));
    try {
      await writeFile(path.join(tmpDir, ".devloops"), devloops, "utf8");
      const { config } = await loadDevLoopConfig({ repoRoot: tmpDir });
      const options = parseWriteGateContextCliArgs([
        "--repo", REPO, "--pr", PR, "--gate", "draft_gate", "--head-sha", HEAD_SHA,
        "--angles", JSON.stringify(angles),
      ]);
      options.config = config;
      options.fanoutDispatch = resolveFanoutDispatch(config, "draft", angles, { env: piEnv() });
      await writeGateContext(options, { repoRoot: tmpDir });
      const artifactPath = path.join(tmpDir, buildGateContextPath({ repo: REPO, pr: PR, gate: "draft_gate", headSha: HEAD_SHA }));
      const artifact = JSON.parse(await readFile(artifactPath, "utf8"));
      mutate(artifact);
      await writeFile(artifactPath, JSON.stringify(artifact), "utf8");
      return spawnSync("node", withGreenCi([emitCliPath, "--repo", REPO, "--pr", PR, "--gate", "draft_gate", "--head-sha", HEAD_SHA]), {
        cwd: tmpDir,
        encoding: "utf8",
        env: claudeEnv(),
      });
    } finally {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  test("a present-but-non-positive-integer effectiveConcurrency refuses as malformed instead of failing open", async () => {
    const devloops = "version: 1\ngates:\n  fanout:\n    maxConcurrent: 8\n    maxAnglesPerGroup: 1\n    groups: []\n";
    const probeDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-emit-capacity-probe-"));
    await writeFile(path.join(probeDir, ".devloops"), devloops, "utf8");
    const { config: probeConfig } = await loadDevLoopConfig({ repoRoot: probeDir });
    await rm(probeDir, { recursive: true, force: true }).catch(() => {});
    const angles = resolveGateAngleContract(probeConfig, "draft").pool.slice(0, 6);
    // A non-integer, and the two present-but-non-positive integers (0, -1) that
    // Number.isInteger alone would pass and then silently skip the guard.
    for (const malformed of ["8", 0, -1]) {
      const result = await emitMutatedContext(devloops, angles, (artifact) => { artifact.fanout.effectiveConcurrency = malformed; });
      assert.equal(result.status, 1, `${JSON.stringify(malformed)}: ${result.stderr || result.stdout}`);
      assert.match(`${result.stdout}${result.stderr}`, /effectiveConcurrency is present but not a positive integer/);
    }
  });

  // Copilot review (PR #2450): the guard must key on the EMITTED unit count, not
  // on the recorded plan bound. A plan recording effectiveConcurrency EQUAL to
  // this harness's bound (here 5) whose emitted units exceed it was previously
  // waved as multiple waves. emitMutatedContext writes the artifact under piEnv
  // (6 angles / maxAnglesPerGroup: 1 => 6 base units, recorded bound 8) and emits
  // under claudeEnv (bound 5), so mutating the record to 5 gives exactly 6
  // emitted units > 5 with a record that no longer exceeds this harness's bound.
  test("a present plan recording a bound equal to this harness's but emitting more units refuses", async () => {
    const devloops = "version: 1\ngates:\n  fanout:\n    maxConcurrent: 8\n    maxAnglesPerGroup: 1\n    groups: []\n";
    const probeDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-emit-capacity-probe-"));
    await writeFile(path.join(probeDir, ".devloops"), devloops, "utf8");
    const { config: probeConfig } = await loadDevLoopConfig({ repoRoot: probeDir });
    await rm(probeDir, { recursive: true, force: true }).catch(() => {});
    const angles = resolveGateAngleContract(probeConfig, "draft").pool.slice(0, 6);
    const result = await emitMutatedContext(devloops, angles, (artifact) => { artifact.fanout.effectiveConcurrency = 5; });
    assert.equal(result.status, 1, result.stderr || result.stdout);
    const output = `${result.stdout}${result.stderr}`;
    assert.match(output, /GATE-EXEC-FANOUT-CAPACITY/);
    assert.match(output, /emits 6 dispatch units/);
    assert.match(output, /plan-time effective maxConcurrent 5/);
    assert.match(output, /this harness's effective maxConcurrent 5/);
  });

  // Act index 4 (round 3): the guard's fail-open branch — a genuinely ABSENT
  // field, i.e. a gate-context artifact written before this change — must stay
  // emittable. Pinning it stops a future edit from flipping that boundary (to a
  // refusal) with the suite still green.
  test("an ABSENT fanout.effectiveConcurrency (a pre-change artifact) skips the guard: the legacy multi-wave plan stays emittable", async () => {
    const devloops = "version: 1\ngates:\n  fanout:\n    maxConcurrent: 8\n    maxAnglesPerGroup: 1\n    groups: []\n";
    const probeDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-emit-capacity-probe-"));
    await writeFile(path.join(probeDir, ".devloops"), devloops, "utf8");
    const { config: probeConfig } = await loadDevLoopConfig({ repoRoot: probeDir });
    await rm(probeDir, { recursive: true, force: true }).catch(() => {});
    const angles = resolveGateAngleContract(probeConfig, "draft").pool.slice(0, 6);
    const result = await emitMutatedContext(devloops, angles, (artifact) => { delete artifact.fanout.effectiveConcurrency; });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.count, 6, "the legacy plan emits all six units");
    assert.equal(payload.maxConcurrent, 5, "this harness's clamp is still recorded");
    assert.equal(scheduleFanoutWaves(payload.units, payload.maxConcurrent).length, 2, "the guard is skipped, so the multi-wave plan stays emittable");
  });
});

// Copilot review (PR #2450): the reserved synthetic packed-bin name shape is
// declared authoritatively in scripts/github/_dispatch-units.mjs
// (PACKED_UNIT_NAME_RE, consumed by isPackedUnitName) and mirrored in
// packages/core/src/config/config.mjs (config validation must not import
// scripts/ — see test/core-runtime-boundary.test.mjs). Pin both declarations
// against the same samples so the two literals cannot silently drift.
test("the core reserved packed-group pattern and the dispatch-unit packed-name predicate agree", () => {
  const hex = "0123456789abcdef".repeat(4);
  const samples = [
    `packed:sha256:${hex}`,
    `packed:sha256:${hex.toUpperCase()}`,
    `packed:sha256:${hex.slice(0, 63)}`,
    `packed:sha256:${hex}0`,
    "packed:sha256:",
    `packed:sha256:${"g".repeat(64)}`,
    `group:packed:sha256:${hex}`,
    "docs-surface",
    "",
  ];
  for (const sample of samples) {
    assert.equal(
      RESERVED_PACKED_FANOUT_GROUP_NAME_RE.test(sample),
      isPackedUnitName(sample),
      `pattern/predicate disagree on ${JSON.stringify(sample)}`,
    );
  }
});
