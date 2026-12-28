// dev-loops gate wait-for-units: the read-only join for a gate round's dispatched units.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { link, mkdir, open, readFile, readdir, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { resolveGateArtifactTmpRoot, resolveRepoRoot } from "../scripts/loop/_repo-root-resolver.mjs";
import { pullReceiptPath, templateReceiptPath } from "../scripts/github/_work-order-protocol.mjs";
import { SUBCOMMAND_ROUTES } from "../scripts/lib/command-routes.mts";
import { ARTIFACT_STALE_PENDING_REMEDY, ARTIFACT_STALE_REMEDY, ARTIFACT_TIMEOUT_REMEDY, DEAD_UNIT_REMEDY, main, parseWaitArgs, waitForUnits } from "../scripts/loop/wait-for-gate-units.mjs";
import { withTempDir } from "./_helpers.mjs";
import { claimRunnerOwnership } from "../scripts/loop/_pr-runner-coordination.mjs";
import { writeRunContext } from "@dev-loops/core/loop/run-context";

const SCRIPT = fileURLToPath(new URL("../scripts/loop/wait-for-gate-units.mjs", import.meta.url));
const HEAD = "a".repeat(40);
const GATE = "pre_approval_gate";
const withDir = (fn) => withTempDir(async (dir) => fn(await realpath(dir)), { prefix: "dev-loops-wait-units-" });
const writeJson = async (file, value) => { await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, JSON.stringify(value)); };
const setMtime = (file, seconds) => utimes(file, seconds, seconds);

function fakeClock() {
  let t = 0;
  return { now: () => t, delay: async (ms) => { t += ms; } };
}

function unitFixture(root, scope, angles, index) {
  const identity = { workOrderRef: `review:o/r#7:${GATE}:${HEAD}:${scope}`, workOrderDigest: `sha256:${scope}`, executionIdentity: `r1-u${index}` };
  const outputRefs = angles.map((angle) => path.join(root, "tmp", "findings", `${angle}.json`));
  for (const ref of outputRefs) stamps.set(ref, identity.executionIdentity);
  return { unit: { scope, angles, ...identity, workOrder: { outputRefs } }, identity, outputRefs };
}

async function seedReceipt(root, identity, role = "review", seconds = 100) {
  const file = pullReceiptPath(path.join(root, "tmp"), identity.workOrderRef, identity.executionIdentity);
  // Acceptance needs the pinned template digest and its matching template receipt (ADR 2482).
  await writeJson(file, { ...identity, role, templateDigest: "sha256:template" });
  const templateFile = templateReceiptPath(path.join(root, "tmp"), identity.workOrderRef, identity.executionIdentity);
  await writeJson(templateFile, { ...identity, role, templateDigest: "sha256:template" });
  // A result counts when it postdates the later of the two receipts, so both carry the pull time.
  await setMtime(file, seconds);
  await setMtime(templateFile, seconds);
}

const stamps = new Map(); // outputRef -> the executionIdentity of the unit that writes it
async function seedResult(file, seconds = 200) {
  await writeJson(file, { verdict: "clean", executionIdentity: stamps.get(file) });
  await setMtime(file, seconds);
}

async function seedPlan(root, specs) {
  const fixtures = specs.map(([scope, angles], index) => unitFixture(root, scope, angles, index));
  const planPath = path.join(root, "tmp", "plans", `${GATE}-${HEAD}.emit-plan.json`);
  await writeJson(planPath, { ok: true, gate: GATE, headSha: HEAD, units: fixtures.map((f) => f.unit) });
  return { planPath, fixtures };
}

const run = (root, planPath, extra = {}) => waitForUnits({ emitPlan: planPath, tmpRoot: path.join(root, "tmp"), receiptTmpRoot: path.join(root, "tmp"), timeoutMs: 10000, cwd: root, ...fakeClock(), ...extra });

async function snapshot(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    const full = path.join(entry.parentPath, entry.name);
    const s = await stat(full);
    out.push(`${full}:${s.size}:${s.mtimeMs}`);
  }
  return out.sort();
}

test("routes the gate subcommand to the script", () => {
  assert.equal(SUBCOMMAND_ROUTES.gate["wait-for-units"], "scripts/loop/wait-for-gate-units.mjs");
});

test("invalid input is rejected", async () => {
  assert.throws(() => parseWaitArgs(["--emit-plan", "a", "--judge-plan", "b", "--tmp-root", "t"]), /exactly one/);
  assert.throws(() => parseWaitArgs(["--tmp-root", "t"]), /exactly one/);
  assert.throws(() => parseWaitArgs(["--emit-plan", "a", "--tmp-root", "t", "--timeout", "571"]), /--timeout must be at most 570/);
  assert.throws(() => parseWaitArgs(["--emit-plan", "a", "--tmp-root", "t", "--timeout=-1"]), /--timeout must be/);
  assert.equal(parseWaitArgs(["--emit-plan", "a", "--tmp-root", "t", "--timeout", "0"]).timeoutMs, 0);
  assert.equal(parseWaitArgs(["--emit-plan", "a", "--tmp-root", "t", "--timeout", "0.1"]).timeoutMs, 100);
  assert.equal(parseWaitArgs(["--emit-plan", "a", "--tmp-root", "t", "--timeout", "30"]).timeoutMs, 30000);
  assert.equal(parseWaitArgs(["--emit-plan", "a", "--tmp-root", "t", "--timeout", "570"]).timeoutMs, 570000);
  assert.equal(parseWaitArgs(["--emit-plan", "a", "--tmp-root", "t"]).timeoutMs, 540000);
  await withDir(async (root) => {
    const { planPath } = await seedPlan(root, [["g1", ["a"]]]);
    await assert.rejects(run(root, planPath, { units: ["nope"] }), /unknown --unit/);
    const bad = path.join(root, "bad.json");
    await writeFile(bad, "{not json");
    await assert.rejects(run(root, bad), /malformed/);
    const cli = spawnSync(process.execPath, [SCRIPT, "--emit-plan", bad, "--tmp-root", path.join(root, "tmp")], { encoding: "utf8" });
    assert.equal(cli.status, 1);
    assert.equal(JSON.parse(cli.stdout).ok, false);
    const badJq = spawnSync(process.execPath, [SCRIPT, "--emit-plan", planPath, "--tmp-root", path.join(root, "tmp"), "--timeout", "0.001", "--jq", ".bad["], { encoding: "utf8" });
    assert.equal(badJq.status, 1);
    const noExecution = await seedPlan(root, [["g2", ["b"]]]);
    const broken = JSON.parse(await readFile(noExecution.planPath, "utf8"));
    delete broken.units[0].executionIdentity;
    await writeJson(noExecution.planPath, broken);
    await assert.rejects(run(root, noExecution.planPath), /executionIdentity/);
  });
});

test("CLI exit codes: timeout 2, round_retired 3", async () => {
  await withDir(async (root) => {
    assert.equal(spawnSync("git", ["init", "-q", root]).status, 0);
    const { planPath } = await seedPlan(root, [["g", ["a"]]]);
    await setMtime(planPath, 100);
    const cli = () => spawnSync(process.execPath, [SCRIPT, "--emit-plan", planPath, "--tmp-root", path.join(root, "tmp"), "--timeout", "0.001"], { encoding: "utf8" });
    const timeout = cli();
    assert.equal(timeout.status, 2);
    assert.equal(JSON.parse(timeout.stdout).outcome, "timeout");
    await writeJson(path.join(root, "tmp", "retired-gate-rounds", HEAD, "round-1", "retirement.json"), { gate: GATE, retiredAt: new Date(200000).toISOString() });
    const retired = cli();
    assert.equal(retired.status, 3);
    assert.equal(JSON.parse(retired.stdout).outcome, "round_retired");
  });
});

test("grouped unit: partial until every covered angle has a post-pull result", async () => {
  await withDir(async (root) => {
    const { planPath, fixtures } = await seedPlan(root, [["group-1", ["a", "b", "c"]]]);
    const [{ identity, outputRefs }] = fixtures;
    await seedReceipt(root, identity);
    await seedResult(outputRefs[0]);
    await seedResult(outputRefs[1]);
    const partial = await run(root, planPath);
    assert.equal(partial.outcome, "timeout");
    assert.equal(partial.unitCount, 1);
    assert.deepEqual(partial.missing, [{ scope: "group-1", executionIdentity: "r1-u0", state: "partial", missingAngles: ["c"] }]);
    await seedResult(outputRefs[2]);
    const done = await run(root, planPath);
    assert.equal(done.outcome, "all_done");
    assert.deepEqual(done.done, ["group-1"]);
  });
});

test("per-angle units: unitCount is the unit count and --unit narrows the wait", async () => {
  await withDir(async (root) => {
    const { planPath, fixtures } = await seedPlan(root, [["a", ["a"]], ["b", ["b"]], ["c", ["c"]]]);
    for (const f of fixtures.slice(0, 2)) { await seedReceipt(root, f.identity); await seedResult(f.outputRefs[0]); }
    const all = await run(root, planPath);
    assert.equal(all.unitCount, 3);
    assert.deepEqual(all.missing.map((m) => [m.scope, m.state]), [["c", "not_started"]]);
    const wave = await run(root, planPath, { units: ["a", "b"] });
    assert.equal(wave.outcome, "all_done");
    assert.equal(wave.unitCount, 2);
  });
});

test("a result older than its pull receipt never counts", async () => {
  await withDir(async (root) => {
    const { planPath, fixtures } = await seedPlan(root, [["g", ["a"]]]);
    const [{ identity, outputRefs }] = fixtures;
    await seedResult(outputRefs[0], 50);
    await seedReceipt(root, identity, "review", 100);
    const result = await run(root, planPath);
    assert.equal(result.outcome, "timeout");
    assert.equal(result.missing[0].state, "running");
  });
});

test("a review result without this execution's stamp stays missing, except a blocked one", async () => {
  await withDir(async (root) => {
    const { planPath, fixtures } = await seedPlan(root, [["g", ["a"]]]);
    const [{ identity, outputRefs: [file] }] = fixtures;
    await seedReceipt(root, identity);
    for (const body of [{ verdict: "clean" }, { verdict: "clean", executionIdentity: "r0-old-u0" }]) {
      await writeJson(file, body);
      await setMtime(file, 200);
      assert.deepEqual((await run(root, planPath, { timeoutMs: 0 })).missing.map((m) => m.missingAngles), [["a"]]);
    }
    await writeJson(file, { verdict: "blocked" });
    await setMtime(file, 200);
    assert.equal((await run(root, planPath, { timeoutMs: 0 })).outcome, "all_done");
  });
});

test("a unit completing mid-wait gives all_done", async () => {
  await withDir(async (root) => {
    const { planPath, fixtures } = await seedPlan(root, [["g", ["a"]]]);
    const [{ identity, outputRefs }] = fixtures;
    await writeJson(path.join(root, "tmp", `checkpoint-context-sentinel-g-${HEAD}.json`), {});
    const clock = fakeClock();
    let calls = 0;
    const delay = async (ms) => {
      await clock.delay(ms);
      if (++calls === 2) { await seedReceipt(root, identity); await seedResult(outputRefs[0]); }
    };
    const result = await run(root, planPath, { now: clock.now, delay });
    assert.equal(result.outcome, "all_done");
    assert.equal(result.elapsedMs, 4000);
    assert.equal(result.remedy, undefined);
    const early = await run(root, planPath, { timeoutMs: 1 });
    assert.equal(early.outcome, "all_done");
  });
});

test("timeout reports the pending unit with a sentinel as running", async () => {
  await withDir(async (root) => {
    const { planPath } = await seedPlan(root, [["g", ["a"]]]);
    await writeJson(path.join(root, "tmp", `checkpoint-context-sentinel-g-${HEAD}.json`), {});
    const result = await run(root, planPath, { timeoutMs: 5000 });
    assert.equal(result.outcome, "timeout");
    assert.equal(result.elapsedMs, 5000);
    assert.equal(result.missing[0].state, "running");
    assert.equal(result.remedy, DEAD_UNIT_REMEDY);
    assert.match(result.remedy, /re-dispatch/);
    assert.match(result.remedy, /--retry-crashed/);
    assert.match(result.remedy, /only when no other missing unit is still running/);
  });
});

test("round_retired: removed plan and a newer retirement record for the gate", async () => {
  await withDir(async (root) => {
    const { planPath } = await seedPlan(root, [["g", ["a"]]]);
    await setMtime(planPath, 100);
    const record = path.join(root, "tmp", "retired-gate-rounds", HEAD, "round-1", "retirement.json");
    await writeJson(record, { gate: "draft_gate", retiredAt: new Date(200000).toISOString() });
    assert.equal((await run(root, planPath, { timeoutMs: 1 })).outcome, "timeout");
    await writeJson(record, { gate: GATE, retiredAt: new Date(200000).toISOString() });
    const retiredResult = await run(root, planPath);
    assert.equal(retiredResult.outcome, "round_retired");
    assert.equal(retiredResult.remedy, undefined);
    await rm(path.join(root, "tmp", "retired-gate-rounds"), { recursive: true });
    const beforeRetired = await snapshot(root);
    assert.equal((await run(root, planPath, { timeoutMs: 1 })).outcome, "timeout");
    await writeJson(record, { gate: GATE, retiredAt: new Date(200000).toISOString() });
    const retiredSnapshot = await snapshot(root);
    assert.equal((await run(root, planPath)).outcome, "round_retired");
    assert.deepEqual(await snapshot(root), retiredSnapshot);
    assert.notDeepEqual(beforeRetired, retiredSnapshot);
    await rm(path.join(root, "tmp", "retired-gate-rounds"), { recursive: true });
    const removing = run(root, planPath, { delay: async () => { await rm(planPath); } });
    assert.equal((await removing).outcome, "round_retired");
  });
});

test("a scoped body-only retirement ends the wait only for a unit it names", async () => {
  await withDir(async (root) => {
    const { planPath } = await seedPlan(root, [["g", ["a"]], ["h", ["b"]]]);
    await setMtime(planPath, 100);
    const record = path.join(root, "tmp", "retired-gate-rounds", HEAD, "round-1", "retirement.json");
    await writeJson(record, { gate: GATE, retiredAt: new Date(200000).toISOString(), scopes: ["other"] });
    assert.equal((await run(root, planPath, { timeoutMs: 1 })).outcome, "timeout");
    await writeJson(record, { gate: GATE, retiredAt: new Date(200000).toISOString(), scopes: ["h"] });
    assert.equal((await run(root, planPath, { timeoutMs: 1 })).outcome, "round_retired");
    assert.equal((await run(root, planPath, { timeoutMs: 1, units: ["g"] })).outcome, "timeout");
  });
});

test("a partially written retirement record is not retired yet and is re-checked", async () => {
  await withDir(async (root) => {
    const { planPath } = await seedPlan(root, [["g", ["a"]]]);
    await setMtime(planPath, 100);
    const record = path.join(root, "tmp", "retired-gate-rounds", HEAD, "round-1", "retirement.json");
    await mkdir(path.dirname(record), { recursive: true });
    await writeFile(record, '{"gate":');
    const clock = fakeClock();
    let calls = 0;
    const delay = async (ms) => {
      await clock.delay(ms);
      if (++calls === 1) await writeJson(record, { gate: GATE, retiredAt: new Date(200000).toISOString() });
    };
    const result = await run(root, planPath, { now: clock.now, delay });
    assert.equal(result.outcome, "round_retired");
    assert.ok(calls >= 1);
  });
});

test("the dead-unit remedy replaces the judge by a new emission, never by its canonical envelope", () => {
  assert.match(DEAD_UNIT_REMEDY, /dead judge unit is never re-dispatched with its old envelope: re-run `emit-judge-work-order\.mjs`/);
  assert.doesNotMatch(DEAD_UNIT_REMEDY, /judge unit\) with its canonical envelope/);
});

test("the dead-unit remedy re-dispatches every review unit through --pending, never by a canonical envelope", () => {
  assert.match(DEAD_UNIT_REMEDY, /emit-fanout-dispatch\.mjs --pending/);
  assert.match(DEAD_UNIT_REMEDY, /not_started unit needs no flag/);
  assert.doesNotMatch(DEAD_UNIT_REMEDY, /canonical envelope/);
});

test("judge plan waits on the single judge unit with role judge", async () => {
  await withDir(async (root) => {
    const verdict = path.join(root, "tmp", "judge", "judge-verdict.json");
    const specAuthority = path.join(root, "tmp", "judge", "spec-authority-verdict.json");
    const identity = { workOrderRef: `judge:o/r#7:${GATE}:${HEAD}:r1`, workOrderDigest: "sha256:j", executionIdentity: "r1" };
    const planPath = path.join(root, "tmp", "judge", "judge-emit-plan.json");
    await writeJson(planPath, { ...identity, workOrder: { roundIdentity: { gate: GATE, headSha: HEAD }, outputRefs: [verdict, specAuthority] } });
    const opts = { judgePlan: planPath, tmpRoot: path.join(root, "tmp"), receiptTmpRoot: path.join(root, "tmp"), timeoutMs: 4000, ...fakeClock() };
    assert.equal((await waitForUnits(opts)).outcome, "timeout");
    await seedReceipt(root, identity, "judge");
    await seedResult(verdict);
    assert.equal((await waitForUnits({ ...opts, ...fakeClock() })).outcome, "timeout");
    await seedResult(specAuthority);
    const done =await waitForUnits({ ...opts, ...fakeClock() });
    assert.equal(done.outcome, "all_done");
    assert.equal(done.unitCount, 1);
  });
});

test("a scoped body-only retirement ends a judge-plan wait", async () => {
  await withDir(async (root) => {
    const verdict = path.join(root, "tmp", "judge", "judge-verdict.json");
    const identity = { workOrderRef: `judge:o/r#7:${GATE}:${HEAD}:r1`, workOrderDigest: "sha256:j", executionIdentity: "r1" };
    const planPath = path.join(root, "tmp", "judge", "judge-emit-plan.json");
    await writeJson(planPath, { ...identity, workOrder: { roundIdentity: { gate: GATE, headSha: HEAD }, outputRefs: [verdict] } });
    await setMtime(planPath, 100);
    await writeJson(path.join(root, "tmp", "retired-gate-rounds", HEAD, "round-1", "retirement.json"), { gate: GATE, retiredAt: new Date(200000).toISOString(), scopes: ["h"] });
    const opts = { judgePlan: planPath, tmpRoot: path.join(root, "tmp"), receiptTmpRoot: path.join(root, "tmp"), timeoutMs: 4000, ...fakeClock() };
    assert.equal((await waitForUnits(opts)).outcome, "round_retired");
  });
});

test("the command is read-only", async () => {
  await withDir(async (root) => {
    const { planPath, fixtures } = await seedPlan(root, [["g", ["a", "b"]]]);
    await seedReceipt(root, fixtures[0].identity);
    await seedResult(fixtures[0].outputRefs[0]);
    const before = await snapshot(root);
    assert.equal((await run(root, planPath, { timeoutMs: 5000 })).outcome, "timeout");
    assert.deepEqual(await snapshot(root), before);
    await seedResult(fixtures[0].outputRefs[1]);
    const mid = await snapshot(root);
    assert.equal((await run(root, planPath)).outcome, "all_done");
    assert.deepEqual(await snapshot(root), mid);
    assert.notDeepEqual(before, mid);
    const source = await readFile(SCRIPT, "utf8");
    assert.doesNotMatch(source, /child_process/);
    assert.doesNotMatch(source, /\b(writeFile|mkdir|rename|rm|unlink|appendFile|copyFile)\b\s*\(/);
  });
});

test("--fields prints the tab-separated scalar fields instead of JSON", async () => {
  await withDir(async (root) => {
    assert.equal(spawnSync("git", ["init", "-q", root]).status, 0);
    const { planPath } = await seedPlan(root, [["g", ["a"]]]);
    const cli = spawnSync(process.execPath, [SCRIPT, "--emit-plan", planPath, "--tmp-root", path.join(root, "tmp"), "--timeout", "0.001", "--fields", "outcome,unitCount"], { encoding: "utf8" });
    assert.equal(cli.stdout.trim(), "timeout\t1");
  });
});

test("a 64-hex head SHA in a plan is accepted", async () => {
  await withDir(async (root) => {
    const { planPath } = await seedPlan(root, [["g", ["a"]]]);
    const plan = JSON.parse(await readFile(planPath, "utf8"));
    plan.headSha = "b".repeat(64);
    await writeJson(planPath, plan);
    const result = await run(root, planPath, { timeoutMs: 1 });
    assert.equal(result.ok, true);
    assert.equal(result.headSha, "b".repeat(64));
    assert.equal(result.outcome, "timeout");
  });
});

test("a non-ENOENT stat failure propagates instead of reading as retired", async () => {
  await withDir(async (root) => {
    const { planPath } = await seedPlan(root, [["g", ["a"]]]);
    // tmpRoot below a regular file makes the sentinel stat fail with ENOTDIR (not ENOENT).
    const blocker = path.join(root, "blocker");
    await writeFile(blocker, "");
    const outcome = await run(root, planPath, { tmpRoot: blocker, timeoutMs: 1 }).then((r) => r, (error) => error);
    assert.notEqual(outcome?.outcome, "round_retired");
    assert.match(String(outcome?.code ?? outcome?.message), /ENOTDIR/);
  });
});

test("a round retired while the unit checks are in flight is round_retired, not all_done", async () => {
  await withDir(async (root) => {
    // Zero-angle unit: its only check is one receipt read, which blocks on a FIFO until the test releases it.
    const { planPath, fixtures } = await seedPlan(root, [["g", []]]);
    await setMtime(planPath, 100);
    const receipt = pullReceiptPath(path.join(root, "tmp"), fixtures[0].identity.workOrderRef, fixtures[0].identity.executionIdentity);
    await mkdir(path.dirname(receipt), { recursive: true });
    assert.equal(spawnSync("mkfifo", [receipt]).status, 0);
    const pending = run(root, planPath);
    const writer = await open(receipt, "w"); // resolves once the check's reader has opened the FIFO
    await writeJson(path.join(root, "tmp", "retired-gate-rounds", HEAD, "round-1", "retirement.json"), { gate: GATE, retiredAt: new Date(200000).toISOString() });
    await writer.writeFile(JSON.stringify({ ...fixtures[0].identity, role: "review" }));
    await writer.close();
    assert.equal((await pending).outcome, "round_retired");
  });
});

// GATE-EXEC-BOUNDED-WAIT-CAP: one call waits at most 170 s; a longer request returns pending with the re-issue command.
async function runMain(argv, wait) {
  const write = process.stdout.write;
  let out = "";
  process.stdout.write = (chunk) => { out += String(chunk); return true; };
  try { await main(argv, { wait }); } finally { process.stdout.write = write; }
  const code = process.exitCode;
  process.exitCode = 0; // an undefined reset leaves a lone run of this file exiting 2
  return { result: JSON.parse(out), code };
}

test("a --timeout above the cap is capped, returns pending (exit 2) and the re-issued command resumes the wait", async () => {
  await withDir(async (root) => {
    const { planPath } = await seedPlan(root, [["g", ["a"]]]);
    const argv = ["--emit-plan", planPath, "--tmp-root", path.join(root, "tmp"), "--timeout", "500"];
    // The real waitForUnits runs under an injected clock, so the cap (not the stub) bounds each call.
    const clock = fakeClock();
    const real = (options) => waitForUnits({ ...options, receiptTmpRoot: path.join(root, "tmp"), ...clock });
    const first = await runMain(argv, real);
    assert.equal(clock.now(), 170000);
    assert.equal(first.code, 2);
    assert.equal(first.result.outcome, "pending");
    assert.equal(first.result.remedy, DEAD_UNIT_REMEDY);
    assert.equal(first.result.reissue, `dev-loops-run --repo-root ${resolveRepoRoot(process.cwd())} scripts/loop/wait-for-gate-units.mjs --emit-plan ${planPath} --tmp-root ${path.join(root, "tmp")} --timeout 330`);
    // Resume: the re-issued args carry the remaining budget; it is capped again, then the last call times out for real.
    const second = await runMain(first.result.reissue.split(" ").slice(4), real);
    assert.equal(clock.now(), 340000);
    assert.equal(second.result.outcome, "pending");
    assert.equal(second.result.remainingTimeoutSeconds, 160);
    const third = await runMain(second.result.reissue.split(" ").slice(4), real);
    assert.equal(clock.now(), 500000);
    assert.equal(third.result.outcome, "timeout");
    assert.equal(third.code, 2);
  });
});

test("the re-issue resolves relative path args against the original cwd", async () => {
  await withDir(async (root) => {
    const { planPath } = await seedPlan(root, [["g", ["a"]]]);
    const rel = (p) => path.relative(process.cwd(), p);
    const argv = ["--emit-plan", rel(planPath), `--tmp-root=${rel(path.join(root, "tmp"))}`, "--timeout", "500"];
    const clock = fakeClock();
    const real = (options) => waitForUnits({ ...options, receiptTmpRoot: path.join(root, "tmp"), ...clock });
    const { result } = await runMain(argv, real);
    assert.match(result.reissue, new RegExp(`--emit-plan ${planPath.replaceAll(".", "\\.")} --tmp-root=${path.join(root, "tmp").replaceAll(".", "\\.")} --timeout 330$`));
  });
});

test("a --timeout at or under the cap and --timeout 0 stay timeout", async () => {
  const stub = async () => ({ ok: true, outcome: "timeout", missing: [] });
  const argv = ["--emit-plan", "a", "--tmp-root", "t"];
  assert.equal((await runMain([...argv, "--timeout", "170"], stub)).result.outcome, "timeout");
  assert.equal((await runMain([...argv, "--timeout", "0"], stub)).result.outcome, "timeout");
});

test("a capped --artifact wait on a stale artifact carries ARTIFACT_STALE_PENDING_REMEDY (no re-run sentence) and drops ARTIFACT_TIMEOUT_REMEDY", async () => {
  const argv = ["--artifact", "/x/report.json", "--after", "/x/ref", "--timeout", "540"];
  const stale = await runMain(argv, async () => ({ ok: true, outcome: "timeout", stale: true, remedy: ARTIFACT_STALE_REMEDY }));
  assert.equal(stale.result.outcome, "pending");
  assert.equal(stale.result.remedy, ARTIFACT_STALE_PENDING_REMEDY);
  assert.doesNotMatch(stale.result.remedy, /re-run|units_stalled/);
  const fresh = await runMain(argv, async () => ({ ok: true, outcome: "timeout", remedy: ARTIFACT_TIMEOUT_REMEDY }));
  assert.equal(fresh.result.outcome, "pending");
  assert.equal(fresh.result.remedy, undefined);
});

// COORDINATOR-SINGLE-CHILD-JOIN: --artifact joins one child by its hand-back file.
// The dispatch reference (--after): a file written before dispatch, here dated to the epoch's first second.
const referenceFile = async (root) => { const file = path.join(root, "dispatch.ref"); await writeFile(file, ""); await setMtime(file, 1); return file; };

test("--artifact: a file older than the --after reference is pending and reports stale: true; a newer one is done", async () => {
  await withDir(async (root) => {
    const file = path.join(root, "report.json");
    const after = path.join(root, "plan.json");
    await writeFile(after, "{}");
    await writeFile(file, JSON.stringify({ headSha: HEAD }));
    await setMtime(after, 2000);
    await setMtime(file, 1000);
    const stale = await waitForUnits({ artifact: file, after, timeoutMs: 0, ...fakeClock() });
    assert.equal(stale.outcome, "timeout");
    assert.equal(stale.stale, true);
    await setMtime(file, 3000);
    assert.equal((await waitForUnits({ artifact: file, after, timeoutMs: 0, ...fakeClock() })).outcome, "all_done");
    await setMtime(file, 2000);
    assert.equal((await waitForUnits({ artifact: file, after, timeoutMs: 0, ...fakeClock() })).outcome, "all_done", "an equal mtime is not stale");
    await assert.rejects(waitForUnits({ artifact: file, after: path.join(root, "missing.ref"), timeoutMs: 0, ...fakeClock() }), /--after .* does not exist/);
  });
});

test("--artifact requires an absolute --after with exit 1 and a remedy", () => {
  for (const extra of [[], ["--after", "rel.ref"], ["--after", ""]]) {
    assert.throws(() => parseWaitArgs(["--artifact", "/a.json", ...extra]), /--artifact requires --after <absolute path>.*Re-run with --after/, JSON.stringify(extra));
    const run = spawnSync(process.execPath, [SCRIPT, "--artifact", "/a.json", ...extra], { encoding: "utf8" });
    assert.equal(run.status, 1);
    assert.match(run.stdout, /Re-run with --after/);
  }
  assert.throws(() => parseWaitArgs(["--after", "/a.ref", "--emit-plan", "p", "--tmp-root", "t"]), /--after applies only to --artifact; drop --after, or pass --artifact <absolute hand-back path>/);
});

test("the artifact timeout remedy names the full-phase fixer fallback and a stale artifact gets its own branch", async () => {
  const result = await waitForUnits({ artifact: "/nonexistent/x.json", after: process.execPath, timeoutMs: 0, ...fakeClock() });
  assert.match(result.remedy, /^Full-phase fixer: read the queued notifications first.*If the final completion notification is there.*--timeout 0.*published report.*do not repeat the join.*Otherwise keep your turn open and run the original command again with its original --timeout.*COORDINATOR-SINGLE-CHILD-JOIN-NOTIFICATION-FALLBACK.*three consecutive timeout outcomes, pause in plain text/);
  assert.doesNotMatch(result.remedy, /end your turn once/);
  await withDir(async (root) => {
    const file = path.join(root, "report.json");
    const after = path.join(root, "plan.json");
    await writeFile(after, "{}");
    await writeFile(file, JSON.stringify({ outcome: "complete" }));
    await setMtime(after, 2000);
    await setMtime(file, 1000);
    const stale = await waitForUnits({ artifact: file, after, timeoutMs: 0, ...fakeClock() });
    assert.equal(stale.stale, true);
    assert.match(stale.remedy, /predates --after.*Fixer:.*current emission.*re-emit.*new joinRef.*follow COORDINATOR-SINGLE-CHILD-JOIN-NOTIFICATION-FALLBACK/);
  });
});

test("--after equal to --artifact, a directory, or a missing path is refused", async () => {
  assert.throws(() => parseWaitArgs(["--artifact", "/x/a.json", "--after", "/x/a.json"]), /--after must differ from --artifact.*emitted fixer plan/);
  assert.throws(() => parseWaitArgs(["--artifact", "/x/a.json", "--after", "/x/../x/a.json"]), /--after must differ from --artifact/);
  await withDir(async (root) => {
    await assert.rejects(waitForUnits({ artifact: path.join(root, "a.json"), after: root, timeoutMs: 0, ...fakeClock() }), /--after .* is not a regular file.*emitted fixer plan/);
    await assert.rejects(waitForUnits({ artifact: path.join(root, "a.json"), after: path.join(root, "missing.ref"), timeoutMs: 0, ...fakeClock() }), /--after .* does not exist/);
  });
  assert.equal(parseWaitArgs(["--artifact", "/x/a.json", "--after", "/x/plan.json"]).after, "/x/plan.json");
});

test("a stale artifact that the child rewrites fresh within one wait no longer reports stale", async () => {
  await withDir(async (root) => {
    const file = path.join(root, "report.json");
    const after = path.join(root, "plan.json");
    await writeFile(after, "{}");
    await writeFile(file, JSON.stringify({ interim: true }));
    await setMtime(after, 2000);
    await setMtime(file, 1000);
    const clock = fakeClock();
    let rewritten = false;
    const delay = async (ms) => {
      if (!rewritten) { rewritten = true; await writeFile(file, JSON.stringify({ interim: "fresh" })); }
      await clock.delay(ms);
    };
    const result = await waitForUnits({ artifact: file, after, timeoutMs: 4000, now: clock.now, delay });
    assert.equal(result.outcome, "timeout");
    assert.equal(result.stale, undefined);
    assert.equal(result.remedy, ARTIFACT_TIMEOUT_REMEDY);
  });
});
test("--artifact: a JSON write with the terminal field gives all_done at once; absent, empty, non-JSON and fresh interim writes stay pending with the remedy", async () => {
  await withDir(async (root) => {
    const file = path.join(root, "handback.json");
    const after = await referenceFile(root);
    const wait = (timeoutMs = 0) => waitForUnits({ artifact: file, after, timeoutMs, ...fakeClock() });
    const absent = await wait();
    assert.equal(absent.outcome, "timeout");
    assert.match(absent.remedy, /^Full-phase fixer: read the queued notifications first/);
    await writeFile(file, "");
    assert.equal((await wait()).outcome, "timeout", "an empty file is pending");
    await writeFile(file, "{not json");
    assert.equal((await wait()).outcome, "timeout", "a non-JSON file is pending");
    await writeFile(file, JSON.stringify({ candidateHead: HEAD }));
    assert.equal((await wait()).outcome, "timeout", "an interim parseable write without the terminal field is pending");
    await writeFile(file, JSON.stringify({ candidateHead: HEAD, outcome: "complete" }));
    assert.equal((await wait()).outcome, "all_done", "a final write with the terminal field satisfies the join");
  });
});

test("--artifact: a fixer handoff { headSha } newer than --after is terminal at once (#3777)", async () => {
  await withDir(async (root) => {
    const file = path.join(root, "handoff.json");
    await writeFile(file, JSON.stringify({ headSha: HEAD }));
    const after = await referenceFile(root);
    assert.equal((await waitForUnits({ artifact: file, after, timeoutMs: 0, ...fakeClock() })).outcome, "all_done");
    await writeFile(file, JSON.stringify({ headSha: HEAD, siteCoverage: [] }));
    assert.equal((await waitForUnits({ artifact: file, after, timeoutMs: 0, ...fakeClock() })).outcome, "all_done");
    for (const headSha of ["", 1]) {
      await writeFile(file, JSON.stringify({ headSha }));
      assert.equal((await waitForUnits({ artifact: file, after, timeoutMs: 0, ...fakeClock() })).outcome, "timeout", `headSha ${JSON.stringify(headSha)} is not terminal`);
    }
  });
});

test("--artifact: a hand-back with no terminal field is done only after it stays unchanged for 10 seconds", async () => {
  await withDir(async (root) => {
    const file = path.join(root, "record.json");
    await writeFile(file, JSON.stringify({ candidateHead: HEAD, siteCoverage: [] }));
    const after = await referenceFile(root);
    const wait = (timeoutMs, clock = fakeClock()) => waitForUnits({ artifact: file, after, timeoutMs, ...clock });
    assert.equal((await wait(9000)).outcome, "timeout", "unchanged for under 10 seconds is pending");
    assert.equal((await wait(15000)).outcome, "all_done", "unchanged for 10 seconds is final");
    // A rewrite at t=8000 restarts the stability window, so the join is still pending at t=15000.
    let t = 0;
    const clock = { now: () => t, delay: async (ms) => { t += ms; if (t === 8000) await writeFile(file, JSON.stringify({ candidateHead: HEAD, siteCoverage: [{ fingerprint: "f" }] })); } };
    assert.equal((await wait(15000, clock)).outcome, "timeout", "a rewrite restarts the window");
  });
});

test("--artifact is a mode of its own: combined with --emit-plan, --judge-plan, --unit or --tmp-root it fails with exit 1", () => {
  assert.deepEqual(Object.keys(parseWaitArgs(["--artifact", "/a.json", "--after", "/b.json", "--timeout", "0"])).slice(0, 3), ["artifact", "after", "timeoutMs"]);
  for (const extra of [["--emit-plan", "p"], ["--judge-plan", "p"], ["--unit", "u"], ["--tmp-root", "t"]]) {
    assert.throws(() => parseWaitArgs(["--artifact", "a.json", "--after", "/b.json", ...extra]), /--artifact excludes/, extra[0]);
    const run = spawnSync(process.execPath, [SCRIPT, "--artifact", "a.json", "--after", "/b.json", ...extra], { encoding: "utf8" });
    assert.equal(run.status, 1, extra[0]);
  }
});

test("--artifact rejects an empty or relative path with exit 1 and an absolute-path message", () => {
  for (const value of ["", "  ", "rel/a.json", " /tmp/x/handback.json", "/tmp/x/handback.json ", "/tmp/x/handback.json\n"]) {
    assert.throws(() => parseWaitArgs(["--artifact", value]), /absolute path/, JSON.stringify(value));
    const run = spawnSync(process.execPath, [SCRIPT, "--artifact", value], { encoding: "utf8" });
    assert.equal(run.status, 1, JSON.stringify(value));
    assert.match(run.stdout, /absolute path/);
  }
});

test("--artifact and --after that are the same file by symlink or hard link are refused", async () => {
  await withDir(async (root) => {
    const after = path.join(root, "plan.json");
    await writeFile(after, "{}");
    const symlinked = path.join(root, "sym.json");
    const hardLinked = path.join(root, "hard.json");
    await symlink(after, symlinked);
    await link(after, hardLinked);
    for (const artifact of [symlinked, hardLinked]) {
      await assert.rejects(waitForUnits({ artifact, after, timeoutMs: 0, ...fakeClock() }), /are the same file/, artifact);
    }
  });
});

test("--after is re-read on every poll: a reference replaced mid-wait makes an older artifact stale", async () => {
  await withDir(async (root) => {
    const file = path.join(root, "report.json");
    const after = path.join(root, "plan.json");
    await writeFile(after, "{}");
    await writeFile(file, JSON.stringify({ interim: true }));
    await setMtime(after, 1000);
    await setMtime(file, 2000);
    const clock = fakeClock();
    let replaced = false;
    const delay = async (ms) => {
      if (!replaced) { replaced = true; await setMtime(after, 3000); }
      await clock.delay(ms);
    };
    const result = await waitForUnits({ artifact: file, after, timeoutMs: 4000, now: clock.now, delay });
    assert.equal(result.outcome, "timeout");
    assert.equal(result.stale, true, "the newer reference made the artifact stale");
  });
});

// Issue 3224 AC3: a long join refreshes the PR runner claim like probe-ci-status.
test("a long plan wait heartbeats the runner claim for the plan's PR", async () => {
  await withDir(async (root) => {
    const { planPath } = await seedPlan(root, [["g", ["a"]]]);
    const plan = JSON.parse(await readFile(planPath, "utf8"));
    await writeJson(planPath, { ...plan, repo: "o/r", pr: 7 });
    const calls = [];
    const env = { DEVLOOPS_RUN_ID: "run-lane" };
    const result = await run(root, planPath, { timeoutMs: 120000, env, ensureOwnership: async (args) => { calls.push(args); return { ok: true }; } });
    assert.equal(result.outcome, "timeout");
    // One refresh per 45 s heartbeat window, never one per 2 s re-check.
    assert.equal(calls.length, 2);
    // Refresh only: a wait with no existing claim must never create one.
    assert.deepEqual(calls[0], { repo: "o/r", pr: 7, env, cwd: root, claimIfMissing: false, requireExisting: false });
    // A failing refresh never affects the wait.
    const failing = await run(root, planPath, { timeoutMs: 120000, ensureOwnership: async () => { throw new Error("lease boom"); } });
    assert.equal(failing.outcome, "timeout");
  });
});

test("a long plan wait refreshes the lane's claim from the run-context file with no env var", async () => {
  await withDir(async (root) => {
    await writeFile(path.join(root, ".git"), "gitdir: ./.git-common/worktrees/lane\n");
    writeRunContext({ runId: "devloops-lane", root });
    const claimed = await claimRunnerOwnership({ repo: "o/r", pr: 7, runId: "devloops-lane", cwd: root, now: "2000-01-01T00:00:00.000Z" });
    const { planPath } = await seedPlan(root, [["g", ["a"]]]);
    const plan = JSON.parse(await readFile(planPath, "utf8"));
    await writeJson(planPath, { ...plan, repo: "o/r", pr: 7 });
    const result = await run(root, planPath, { timeoutMs: 60000, env: {} });
    assert.equal(result.outcome, "timeout");
    const persisted = JSON.parse(await readFile(claimed.filePath, "utf8"));
    assert.equal(persisted.activeRun.runId, "devloops-lane");
    assert.ok(persisted.activeRun.updatedAt > "2000-01-01T00:00:00.000Z", "the aged claim is refreshed");
  });
});

test("the heartbeat passes the caller cwd, not the parent of --tmp-root, to ensureOwnership", async () => {
  await withDir(async (root) => {
    const { planPath } = await seedPlan(root, [["g", ["a"]]]);
    const plan = JSON.parse(await readFile(planPath, "utf8"));
    await writeJson(planPath, { ...plan, repo: "o/r", pr: 7 });
    const calls = [];
    await run(root, planPath, { timeoutMs: 60000, cwd: "/lane/worktree", ensureOwnership: async (args) => { calls.push(args); return { ok: true }; } });
    assert.ok(calls.length > 0);
    assert.ok(calls.every((call) => call.cwd === "/lane/worktree"), "tmpRoot outside the linked worktree does not move the heartbeat cwd");
  });
});

test("a judge-plan wait heartbeats the plan's workOrder target", async () => {
  await withDir(async (root) => {
    const verdict = path.join(root, "tmp", "judge", "judge-verdict.json");
    const identity = { workOrderRef: `judge:o/r#7:${GATE}:${HEAD}:r1`, workOrderDigest: "sha256:j", executionIdentity: "r1" };
    const planPath = path.join(root, "tmp", "judge", "judge-emit-plan.json");
    await writeJson(planPath, { ...identity, workOrder: { target: { repo: "o/r", pr: 7 }, roundIdentity: { gate: GATE, headSha: HEAD }, outputRefs: [verdict, path.join(root, "tmp", "judge", "spec.json")] } });
    const calls = [];
    const result = await waitForUnits({ judgePlan: planPath, tmpRoot: path.join(root, "tmp"), receiptTmpRoot: path.join(root, "tmp"), timeoutMs: 60000, cwd: root, ensureOwnership: async (args) => { calls.push(args); return { ok: true }; }, ...fakeClock() });
    assert.equal(result.outcome, "timeout");
    assert.ok(calls.length > 0);
    assert.ok(calls.every((call) => call.repo === "o/r" && call.pr === 7));
  });
});

test("an emit plan without repo and pr never heartbeats", async () => {
  await withDir(async (root) => {
    const { planPath } = await seedPlan(root, [["g", ["a"]]]);
    let calls = 0;
    const result = await run(root, planPath, { timeoutMs: 60000, ensureOwnership: async () => { calls += 1; return { ok: true }; } });
    assert.equal(result.outcome, "timeout");
    assert.equal(calls, 0);
  });
});

test("the join used by both the Pi blocking join and the Claude Code join resolves the plan's worktree tmp root from the plan path when --tmp-root is omitted", async () => {
  await withDir(async (main) => {
    const worktree = path.join(main, "tmp", "worktrees", "x");
    const { planPath } = await seedPlan(worktree, [["g", ["a"]], ["h", ["b"]]]);
    await setMtime(planPath, 100);
    const wtTmp = path.join(worktree, "tmp");
    await writeJson(path.join(wtTmp, `checkpoint-context-sentinel-g-${HEAD}.json`), {});
    const parsed = parseWaitArgs(["--emit-plan", planPath, "--unit", "g"]);
    assert.equal(parsed.tmpRoot, wtTmp);
    assert.equal(parseWaitArgs(["--judge-plan", planPath]).tmpRoot, wtTmp);
    const opts = { ...parsed, receiptTmpRoot: wtTmp, ...fakeClock() };
    const running = await waitForUnits({ ...opts, timeoutMs: 1 });
    assert.equal(running.outcome, "timeout");
    assert.equal(running.missing[0].state, "running");
    await writeJson(path.join(wtTmp, "retired-gate-rounds", HEAD, "round-1", "retirement.json"), { gate: GATE, retiredAt: new Date(200000).toISOString() });
    assert.equal((await waitForUnits(opts)).outcome, "round_retired");
  });
});

test("a plan with no tmp ancestor falls back to the cwd gate tmp root; an explicit --tmp-root wins", () => {
  assert.equal(parseWaitArgs(["--emit-plan", "/no-such-root/plan.json"]).tmpRoot, resolveGateArtifactTmpRoot(process.cwd()));
  for (const root of ["t", "/repo/tmp/worktrees/x/tmp"]) assert.equal(parseWaitArgs(["--emit-plan", "a", "--tmp-root", root]).tmpRoot, root);
});

test("an empty, whitespace-only or padded --tmp-root is refused", () => {
  for (const value of ["", "  ", " /repo/tmp ", "/repo/tmp "]) assert.throws(() => parseWaitArgs(["--emit-plan", "a", "--tmp-root", value]), /--tmp-root must be a non-empty path/, JSON.stringify(value));
  assert.equal(parseWaitArgs(["--emit-plan", "a", "--tmp-root", "/repo/tmp"]).tmpRoot, "/repo/tmp");
});

const REPO = fileURLToPath(new URL("../", import.meta.url));
const tmpRootRefusals = (root) => ["scripts/loop", "scripts/github"].flatMap((dir) => readdirSync(path.join(root, dir))
  .filter((name) => /\.m[jt]s$/.test(name) && /--tmp-root is required/.test(readFileSync(path.join(root, dir, name), "utf8")))
  .map((name) => `${dir}/${name}`));

test("no script refuses a missing --tmp-root", () => {
  assert.deepEqual(tmpRootRefusals(REPO), []);
});

test("a .mts script that refuses a missing --tmp-root is reported", () =>
  withDir(async (root) => {
    for (const dir of ["scripts/loop", "scripts/github"]) await mkdir(path.join(root, dir), { recursive: true });
    await writeFile(path.join(root, "scripts/loop/x.mts"), "--tmp-root is required");
    assert.deepEqual(tmpRootRefusals(root), ["scripts/loop/x.mts"]);
  }));

test("a standalone review-gate wait never heartbeats the runner claim (PR 3235)", async () => {
  await withDir(async (root) => {
    const { planPath } = await seedPlan(root, [["g", ["a"]]]);
    const plan = JSON.parse(await readFile(planPath, "utf8"));
    await writeJson(planPath, { ...plan, gate: "review", repo: "o/r", pr: 7 });
    let calls = 0;
    const result = await run(root, planPath, { timeoutMs: 120000, env: { DEVLOOPS_RUN_ID: "run-lane" }, ensureOwnership: async () => { calls += 1; return { ok: true }; } });
    assert.equal(result.outcome, "timeout");
    assert.equal(calls, 0);
  });
});
