import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { spawnSyncTrusted as spawnSync } from "../_helpers.mjs";
import { resolveScriptPath } from "../../scripts/lib/command-routes.mts";
import { loadDevLoopConfig } from "@dev-loops/core/config";
import { buildGateContextPath, buildGateEmitPlanPath, buildGateReviewsDir } from "../../scripts/github/_gate-artifact-paths.mts";
import { parseWriteGateContextCliArgs, resolveFanoutDispatch, writeGateContext } from "../../scripts/github/write-gate-context.mts";

// Issue 3884, slice 2a: the replacement pass repairs a refused fan-in inside the same round.
const HEAD_SHA = "c".repeat(40);
const REPO = "o/r";
const PR = "7";
const GATE = "draft_gate";
const ANGLES = ["srp", "soc", "pr-description"];
const script = (name) => resolveScriptPath(name);

async function withRound(fn) {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "dev-loops-same-round-"));
  try {
    await writeFile(path.join(repoRoot, ".devloops"), JSON.stringify({ version: 1, gates: { fanout: { groups: ANGLES.map((angle) => ({ name: angle, angles: [angle] })), maxAnglesPerGroup: 6 } } }), "utf8");
    const { config } = await loadDevLoopConfig({ repoRoot });
    const id = { repo: REPO, pr: Number(PR), gate: GATE, headSha: HEAD_SHA };
    const tmpRoot = path.join(repoRoot, "tmp");
    const options = parseWriteGateContextCliArgs(["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA, "--angles", JSON.stringify(ANGLES), "--pr-body", "Body"]);
    await writeGateContext({ ...options, config, fanoutDispatch: resolveFanoutDispatch(config, "draft", ANGLES, { maxAnglesPerGroup: 6 }) }, { repoRoot });
    const ciFile = path.join(repoRoot, "ci.json");
    await writeFile(ciFile, JSON.stringify({ ok: true, status: "success", settled: true, ciStatus: "success", headSha: HEAD_SHA }), "utf8");
    const findingsDir = buildGateReviewsDir({ ...id, tmpRoot });
    const run = (cli, args) => spawnSync("node", [script(cli), ...args], { encoding: "utf8", cwd: repoRoot });
    const emit = (...extra) => {
      const result = run("scripts/github/emit-fanout-dispatch.mjs", ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA, "--ci-file", ciFile, ...extra]);
      assert.equal(result.status, 0, result.stderr || result.stdout);
      return JSON.parse(result.stdout);
    };
    // A unit counts as pulled only with both receipts (ADR 2482): the context pull and the bound template pull.
    const pull = (unit) => {
      for (const args of [[unit.executionIdentity], ["--role", "review", unit.executionIdentity]]) {
        const result = run("scripts/github/pull-work-order.mjs", args);
        assert.equal(result.status, 0, result.stdout + result.stderr);
      }
    };
    // A crash between the two pulls leaves the context receipt alone.
    const pullContextOnly = (unit) => {
      const result = run("scripts/github/pull-work-order.mjs", [unit.executionIdentity]);
      assert.equal(result.status, 0, result.stdout + result.stderr);
    };
    const fanin = (...extra) => run("scripts/loop/consolidate-fanin.mjs", ["--findings-dir", findingsDir, "--emit-plan", buildGateEmitPlanPath({ ...id, tmpRoot }), "--gate", GATE, "--head-sha", HEAD_SHA, "--out", path.join(repoRoot, "out", "findings.json"), "--ledger-out", path.join(repoRoot, "out", "ledger.json"), "--tmp-root", tmpRoot, ...extra]);
    // The full emission clears the findings directory, so each write recreates it.
    // Stamped like a real reviewer: with the identity of the unit the current plan names for the angle.
    const write = async (angle, verdict, stamp, extra) => {
      await mkdir(findingsDir, { recursive: true });
      const executionIdentity = stamp ?? (await readPlan()).units.find((unit) => unit.angles.includes(angle)).executionIdentity;
      await writeFile(path.join(findingsDir, `${angle}.json`), JSON.stringify({ angle, verdict, headSha: HEAD_SHA, executionIdentity, findings: [], ...extra }), "utf8");
    };
    const prefixHash = createHash("sha256").update(await readFile(buildGateContextPath({ ...id, tmpRoot }).replace(/\.json$/, ".briefing-prefix.txt"))).digest("hex");
    const writeSentinel = (unit) => writeFile(path.join(tmpRoot, `checkpoint-context-sentinel-${unit.scope}-${HEAD_SHA}.json`), JSON.stringify({ scope: unit.scope, prefixHash }), "utf8");
    // Every receipt and sentinel file under the round's tmp root, by path.
    const snapshot = async () => {
      const files = (await readdir(tmpRoot, { recursive: true })).filter((file) => /(work-order-receipts|checkpoint-context-sentinel).*\.json$/.test(file));
      return new Map(await Promise.all(files.map(async (file) => [file, await readFile(path.join(tmpRoot, file), "utf8")])));
    };
    const readPlan = async () => JSON.parse(await readFile(buildGateEmitPlanPath({ ...id, tmpRoot }), "utf8"));
    const writeLog = () => run("scripts/github/write-gate-findings-log.mjs", ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA, "--execution-mode", "fanout_fanin", "--findings-file", path.join(repoRoot, "out", "ledger.json"), "--tmp-root", path.join(repoRoot, "ledgers")]);
    // The reviewer's own guard call, as its work order states it.
    const contextPath = path.relative(repoRoot, buildGateContextPath({ ...id, tmpRoot }));
    const guard = (unit, ...extra) => run("scripts/github/verify-fresh-review-context.mjs", ["--scope", unit.scope, "--context-path", contextPath, "--prefix-file", contextPath.replace(/\.json$/, ".briefing-prefix.txt"), ...extra]);
    const retryPending = () => run("scripts/github/emit-fanout-dispatch.mjs", ["--repo", REPO, "--pr", PR, "--gate", GATE, "--head-sha", HEAD_SHA, "--ci-file", ciFile, "--pending", "--retry-pending"]);
    const readLedger = async () => JSON.parse(await readFile(path.join(repoRoot, "out", "ledger.json"), "utf8"));
    await fn({ emit, retryPending, pull, pullContextOnly, fanin, write, writeSentinel, writeLog, guard, snapshot, readPlan, readLedger, findingsDir });
  } finally {
    await rm(repoRoot, { recursive: true, force: true }).catch(() => {});
  }
}

// The two finished siblings pull, then write their clean results; the third unit is left to the scenario.
async function finishSiblings({ emit, pull, write, writeSentinel }) {
  const wave1 = emit().units;
  assert.equal(wave1.length, 3);
  const [srp, soc, third] = ANGLES.map((angle) => wave1.find((unit) => unit.angles[0] === angle));
  for (const unit of [srp, soc]) pull(unit);
  for (const unit of wave1) await writeSentinel(unit);
  for (const angle of ["srp", "soc"]) await write(angle, "clean");
  return third;
}

async function replaceAndFanIn(round, third, thirdWrites) {
  const { emit, pull, fanin, write, snapshot, readPlan, findingsDir } = round;
  const before = await snapshot();
  assert.ok([...before.keys()].filter((file) => /work-order-receipts/.test(file)).length >= 2);
  const siblingBytes = await Promise.all(["srp", "soc"].map((angle) => readFile(path.join(findingsDir, `${angle}.json`), "utf8")));
  const refused = fanin("--expected-dispatch-units", "3");
  assert.notEqual(refused.status, 0);
  assert.match(`${refused.stderr}${refused.stdout}`, new RegExp(`${third.scope}|receipt_missing|blocked|must not declare`));
  const replacement = emit("--pending", "--retry-pending");
  assert.deepEqual(replacement.units.map((unit) => unit.angles), [[third.angles[0]]]);
  pull(replacement.units[0]);
  await thirdWrites(write);
  const done = fanin("--expected-dispatch-units", String(replacement.count));
  assert.equal(done.status, 0, done.stderr || done.stdout);
  assert.equal(JSON.parse(done.stdout).overallVerdict, "clean");
  const after = await snapshot();
  // A replacement writes its own receipts, so every receipt file stays byte-identical, the replaced unit's included.
  // The replaced unit's sentinel names its scope and may be rewritten; every sibling sentinel stays byte-identical.
  for (const [file, bytes] of before) if (/work-order-receipts/.test(file) || !bytes.includes(third.scope)) assert.equal(after.get(file), bytes, file);
  assert.deepEqual(await Promise.all(["srp", "soc"].map((angle) => readFile(path.join(findingsDir, `${angle}.json`), "utf8"))), siblingBytes);
  assert.deepEqual((await readPlan()).units.map((unit) => unit.resumed === true), [true, true, false]);
}

test("issue 3884: a blocked unit is replaced in the same round, the siblings stay resumed, and fan-in passes", async () => {
  await withRound(async (round) => {
    const third = await finishSiblings(round);
    round.pull(third);
    await round.write("pr-description", "blocked");
    await replaceAndFanIn(round, third, (write) => write("pr-description", "clean"));
  });
}, 30_000);

test("a late write from a superseded execution is refused by fan-in, and the replacement pass accepts the replacement's own result", async () => {
  await withRound(async (round) => {
    const third = await finishSiblings(round);
    round.pull(third);
    await round.write("pr-description", "clean", "r0-superseded-u2");
    await replaceAndFanIn(round, third, (write) => write("pr-description", "clean"));
  });
}, 30_000);

test("issue 3884: a terminal unit with no pull receipt is replaced in the same round and fan-in passes", async () => {
  await withRound(async (round) => {
    const third = await finishSiblings(round);
    await round.write("pr-description", "clean");
    await replaceAndFanIn(round, third, (write) => write("pr-description", "clean"));
  });
}, 30_000);

// A7 (ADR 3909): a reviewer unit that pulled its context but never its role template counts as receipt-less and is replaced.
test("A7: a unit with a context receipt and no template receipt is refused by fan-in and replaced in the same round", async () => {
  await withRound(async (round) => {
    const third = await finishSiblings(round);
    round.pullContextOnly(third);
    await round.write("pr-description", "clean");
    await replaceAndFanIn(round, third, (write) => write("pr-description", "clean"));
  });
}, 30_000);

// A digest refusal names a full emission; that emission must run while the round's sentinels are still present.
for (const [state, damage] of [["missing", (file) => rm(file)], ["truncated", (file) => writeFile(file, "{", "utf8")]]) {
  test(`an artifact ${state} after fan-in: the log write refuses and the named full emission retires the round`, async () => {
    await withRound(async (round) => {
      const third = await finishSiblings(round);
      round.pull(third);
      await round.write("pr-description", "clean");
      const done = round.fanin("--expected-dispatch-units", "3");
      assert.equal(done.status, 0, done.stderr || done.stdout);
      await damage(path.join(round.findingsDir, "pr-description.json"));
      const refused = round.writeLog();
      assert.notEqual(refused.status, 0);
      assert.match(refused.stderr, state === "missing" ? /pr-description \(unreadable:.*ENOENT/ : /pr-description \(changed: /);
      const again = round.emit();
      assert.ok(again.retiredRound);
      assert.equal(again.units.length, 3);
    });
  }, 30_000);
}

test("a pulled unit with a schema-invalid result is replaced in the same round, alone, and fan-in passes", async () => {
  await withRound(async (round) => {
    const third = await finishSiblings(round);
    round.pull(third);
    await round.write("pr-description", "clean", undefined, { verifiedItems: ["AC1"] });
    await replaceAndFanIn(round, third, (write) => write("pr-description", "clean"));
  });
}, 30_000);

test("a pulled unit whose result declares carriedFromHead is replaced in the same round, alone, and fan-in passes", async () => {
  await withRound(async (round) => {
    const third = await finishSiblings(round);
    round.pull(third);
    await round.write("pr-description", "clean", undefined, { carriedFromHead: "abc1234" });
    await replaceAndFanIn(round, third, (write) => write("pr-description", "clean"));
  });
}, 30_000);

test("schema-invalid results are named by angle and key, stay pending for --pending, and join the replacement plan once corrected", async () => {
  await withRound(async (round) => {
    const units = round.emit().units;
    for (const unit of units) {
      round.pull(unit);
      await round.writeSentinel(unit);
    }
    for (const angle of ["srp", "soc"]) await round.write(angle, "clean", undefined, { verifiedItems: ["AC1"] });
    await round.write("pr-description", "clean");

    const refused = round.fanin("--expected-dispatch-units", "3");
    assert.notEqual(refused.status, 0);
    const refusal = `${refused.stderr}${refused.stdout}`;
    for (const angle of ["srp", "soc"]) assert.match(refusal, new RegExp(`angle '${angle}' may not carry 'verifiedItems'`));
    assert.doesNotMatch(refusal, /pr-description/);

    const retry = round.retryPending();
    assert.equal(retry.status, 0, retry.stderr || retry.stdout);
    const replacement = JSON.parse(retry.stdout);
    assert.deepEqual(replacement.units.map((unit) => unit.angles), [["srp"], ["soc"]]);
    for (const unit of replacement.units) round.pull(unit);

    await round.write("srp", "findings_present", undefined, { findings: [{ severity: "low", summary: "kept srp finding" }] });
    await round.write("soc", "clean");
    const done = round.fanin("--expected-dispatch-units", String(replacement.count));
    assert.equal(done.status, 0, done.stderr || done.stdout);
    assert.match(JSON.stringify(await round.readLedger()), /kept srp finding/);
  });
}, 30_000);

test("the fresh-context guard admits a --retry-pending unit over its blocked artifacts", async () => {
  await withRound(async (round) => {
    const third = await finishSiblings(round);
    round.pull(third);
    await round.write("pr-description", "blocked");
    assert.notEqual(round.fanin("--expected-dispatch-units", "3").status, 0);
    // The first reviewer's sentinel, which the replacement must pass. Written after fan-in, whose test helper
    // turns the fixture directory into a git checkout and so fixes the guard's round key.
    assert.equal(round.guard(third).status, 0);
    const [unit] = round.emit("--pending", "--retry-pending").units;
    const result = round.guard(unit, "--same-head-retry");
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.fresh, true);
    assert.equal(output.sameHeadRetry, true);
  });
}, 30_000);
