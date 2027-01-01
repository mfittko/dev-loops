import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "bun:test";
import { specDigestFromBody } from "@dev-loops/core/loop/spec-authority";
import { shellQuote } from "@dev-loops/core/cli/primitives";
import { initGitFixture, runGitFixture } from "../_helpers.mjs";
import { loadDevLoopConfig } from "@dev-loops/core/config";
import { dropBodyReadingCarriedAngles, prBodySha256, readsPrBody } from "../../scripts/github/_gate-context-reader.mts";
import { parseWriteGateContextCliArgs, resolveFanoutDispatch, resolvePrSpecContext, writeGateContext } from "../../scripts/github/write-gate-context.mts";
import { fingerprintFinding } from "../../scripts/github/_gate-finding-text.mts";
import { bodyOnlySupersededDigest, buildRetireCommand, findUnfinishedSentinels, resumeStoppedRetirement, retireGateRound, retireStaleRound } from "../../scripts/github/_stale-round-retirement.mts";
import { buildGateArtifactPath, buildGateEmitPlanPath, buildGateFaninLedgerPath, buildGateReviewsDir, buildLogPath } from "../../scripts/github/_gate-artifact-paths.mts";

const HEAD = "d".repeat(40);
const KEY = { repo: "owner/repo", pr: 7, gate: "draft_gate", headSha: HEAD };
const FINISHED = JSON.stringify({ angle: "coverage", verdict: "clean", headSha: HEAD, findings: [] });

async function withRound(fn) {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "stale-round-"));
  try {
    await writeFile(path.join(tmpRoot, `checkpoint-context-sentinel-draft-gate-coverage-${HEAD}.json`), "{}");
    await writeFile(path.join(tmpRoot, `checkpoint-dispatch-prompt-draft-gate-coverage-${HEAD}.json`), "{}");
    const dir = buildGateReviewsDir({ ...KEY, tmpRoot });
    await mkdir(dir, { recursive: true });
    // The reviewer finished: a valid artifact newer than the sentinel, so the round is not live.
    await writeFile(path.join(dir, "coverage.json"), FINISHED);
    return await fn(tmpRoot);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
}

test("a partial round at the same head and gate is retired and reported as retiredRound", async () => {
  await withRound(async (tmpRoot) => {
    const { retiredRound } = await retireStaleRound({ ...KEY, tmpRoot });
    assert.equal(retiredRound.retired, 1);
    assert.equal(retiredRound.dispatchPromptRecords.length, 1);
    assert.equal(retiredRound.findingsDirRetired, true);
    assert.equal(existsSync(path.join(tmpRoot, `checkpoint-context-sentinel-draft-gate-coverage-${HEAD}.json`)), false);
    assert.equal(existsSync(buildGateReviewsDir({ ...KEY, tmpRoot })), false);
  });
});

test("a round with a fan-in ledger and no findings log retires on a full call and is left alone under specDecisionOnly", async () => {
  await withRound(async (tmpRoot) => {
    const ledger = buildGateFaninLedgerPath({ ...KEY, tmpRoot });
    await mkdir(path.dirname(ledger), { recursive: true });
    await writeFile(ledger, "{}");
    assert.deepEqual(await retireStaleRound({ ...KEY, tmpRoot, currentSpecDigest: NEW_DIGEST, specDecisionOnly: true }), { retiredRound: null });
    assert.equal(existsSync(path.join(tmpRoot, `checkpoint-context-sentinel-draft-gate-coverage-${HEAD}.json`)), true);
    const result = await retireStaleRound({ ...KEY, tmpRoot });
    assert.equal(result.refusal, undefined);
    assert.equal(result.retiredRound.retired, 1);
    assert.equal(existsSync(path.join(tmpRoot, `checkpoint-context-sentinel-draft-gate-coverage-${HEAD}.json`)), false);
  });
});

test("a fan-in digest key that differs from the sentinel scope only in sanitized characters still counts as consumed", async () => {
  await withRound(async (tmpRoot) => {
    const name = `checkpoint-context-sentinel-draft-gate-input-validation-${HEAD}.json`;
    await writeFile(path.join(tmpRoot, name), "{}");
    const ledger = buildGateFaninLedgerPath({ ...KEY, tmpRoot });
    await mkdir(path.dirname(ledger), { recursive: true });
    await writeFile(ledger, JSON.stringify({ artifactDigests: { input_validation: `sha256:${"a".repeat(64)}` } }));
    assert.deepEqual(await findUnfinishedSentinels({ ...KEY, tmpRoot, names: [name] }), []);
  });
});

test("a fan-in ledger older than the sentinel leaves the reviewer unfinished", async () => {
  await withRound(async (tmpRoot) => {
    const name = `checkpoint-context-sentinel-draft-gate-input-validation-${HEAD}.json`;
    await writeFile(path.join(tmpRoot, name), "{}");
    const ledger = buildGateFaninLedgerPath({ ...KEY, tmpRoot });
    await mkdir(path.dirname(ledger), { recursive: true });
    await writeFile(ledger, JSON.stringify({ artifactDigests: { input_validation: `sha256:${"a".repeat(64)}` } }));
    const old = new Date(Date.now() - 60_000);
    await utimes(ledger, old, old);
    assert.deepEqual(await findUnfinishedSentinels({ ...KEY, tmpRoot, names: [name] }), [name]);
  });
});

test("a round with a posted verdict at the head is refused with a recovery and left in place", async () => {
  await withRound(async (tmpRoot) => {
    const ledger = buildLogPath({ ...KEY, tmpRoot });
    await writeFile(ledger, "{}").catch(async () => { await mkdir(path.dirname(ledger), { recursive: true }); await writeFile(ledger, "{}"); });
    const result = await retireStaleRound({ ...KEY, tmpRoot });
    assert.equal(result.retiredRound, undefined);
    assert.match(result.refusal.recovery, /dev-loops-run scripts\/github\/retire-gate-round\.mjs/);
    assert.ok(result.refusal.recovery.includes(`--tmp-root ${shellQuote(tmpRoot)}`));
    assert.ok(result.refusal.recovery.includes(`--findings-dir ${shellQuote(buildGateReviewsDir({ ...KEY, tmpRoot }))}`));
    assert.doesNotMatch(result.refusal.recovery, /<why>/);
    assert.equal(existsSync(path.join(tmpRoot, `checkpoint-context-sentinel-draft-gate-coverage-${HEAD}.json`)), true);
  });
});

// The operator: recoveries bind their retire command to the round the keyed emit plan records.
async function writeRoundPlan(root, roundId) {
  const planPath = buildGateEmitPlanPath({ ...KEY, tmpRoot: root });
  await mkdir(path.dirname(planPath), { recursive: true });
  await writeFile(planPath, JSON.stringify({ roundId, units: [] }));
}
const postVerdict = async (tmpRoot) => {
  const ledger = buildLogPath({ ...KEY, tmpRoot });
  await mkdir(path.dirname(ledger), { recursive: true });
  await writeFile(ledger, "{}");
};

test("the posted-verdict recovery names --round-id, --repo and --pr from the plan under the same root", async () => {
  await withRound(async (tmpRoot) => {
    await postVerdict(tmpRoot);
    await writeRoundPlan(tmpRoot, "r1700-ab12");
    const { recovery } = (await retireStaleRound({ ...KEY, tmpRoot })).refusal;
    assert.match(recovery, /^operator: /);
    assert.ok(recovery.includes(` --findings-dir ${shellQuote(buildGateReviewsDir({ ...KEY, tmpRoot }))} --repo owner/repo --pr 7 --round-id r1700-ab12`), recovery);
  });
});

test("the live-sentinel recovery names --round-id, --repo and --pr from the plan under the same root", async () => {
  await withRound(async (tmpRoot) => {
    await rm(path.join(buildGateReviewsDir({ ...KEY, tmpRoot }), "coverage.json"));
    await writeRoundPlan(tmpRoot, "r1700-ab12");
    const { recovery } = (await retireStaleRound({ ...KEY, tmpRoot })).refusal;
    assert.match(recovery, /operator: run `dev-loops-run scripts\/github\/retire-gate-round\.mjs .* --repo owner\/repo --pr 7 --round-id r1700-ab12`$/);
  });
});

test("both operator recoveries keep the unbound command with no readable plan roundId or a plan under another root", async () => {
  await withRound(async (tmpRoot) => {
    await postVerdict(tmpRoot);
    const unbound = (await retireStaleRound({ ...KEY, tmpRoot })).refusal.recovery;
    assert.doesNotMatch(unbound, /--round-id/);
    assert.ok(unbound.includes(`--tmp-root ${shellQuote(tmpRoot)} --findings-dir `), unbound);
    assert.doesNotMatch(unbound, /--repo /);
    await writeRoundPlan(tmpRoot, undefined);
    assert.doesNotMatch((await retireStaleRound({ ...KEY, tmpRoot })).refusal.recovery, /--round-id/, "a plan with no roundId");
    await rm(buildGateEmitPlanPath({ ...KEY, tmpRoot }));
    const otherRoot = await mkdtemp(path.join(os.tmpdir(), "stale-round-plan-"));
    try {
      await writeRoundPlan(otherRoot, "r1700-ab12");
      const elsewhere = (await retireStaleRound({ ...KEY, tmpRoot, findingsTmpRoot: otherRoot, verdictRoots: [tmpRoot] })).refusal.recovery;
      assert.doesNotMatch(elsewhere, /--round-id/, "the tool reads the plan under --tmp-root, so a plan elsewhere cannot bind the command");
    } finally {
      await rm(otherRoot, { recursive: true, force: true });
    }
  });
  await withRound(async (tmpRoot) => {
    await rm(path.join(buildGateReviewsDir({ ...KEY, tmpRoot }), "coverage.json"));
    const live = (await retireStaleRound({ ...KEY, tmpRoot })).refusal.recovery;
    assert.doesNotMatch(live, /--round-id/);
  });
});

test("buildRetireCommand adds --round-id only when given, and --repo and --pr beside --findings-dir", () => {
  const base = { gate: "draft_gate", headSha: HEAD, tmpRoot: "/t", repo: "o/r", pr: 1, reason: "why" };
  assert.doesNotMatch(buildRetireCommand({ ...base, findingsDir: "/t/f" }), /--round-id|--repo/);
  assert.ok(buildRetireCommand({ ...base, roundId: "r1" }).endsWith("--tmp-root /t --repo o/r --pr 1 --round-id r1"));
  assert.ok(buildRetireCommand({ ...base, findingsDir: "/t/f", roundId: "r1" }).endsWith("--tmp-root /t --findings-dir /t/f --repo o/r --pr 1 --round-id r1"));
});

test("a recorded verdict with no live round (retired manually) does not refuse", async () => {
  await withRound(async (tmpRoot) => {
    const ledger = buildGateFaninLedgerPath({ ...KEY, tmpRoot });
    await mkdir(path.dirname(ledger), { recursive: true });
    await writeFile(ledger, "{}");
    await rm(path.join(tmpRoot, `checkpoint-context-sentinel-draft-gate-coverage-${HEAD}.json`));
    await rm(path.join(tmpRoot, `checkpoint-dispatch-prompt-draft-gate-coverage-${HEAD}.json`));
    await rm(buildGateReviewsDir({ ...KEY, tmpRoot }), { recursive: true });
    assert.deepEqual(await retireStaleRound({ ...KEY, tmpRoot }), { retiredRound: null });
    assert.equal(existsSync(ledger), true);
  });
});

test("another gate's round and a head with no round are untouched", async () => {
  await withRound(async (tmpRoot) => {
    assert.equal((await retireStaleRound({ ...KEY, gate: "pre_approval_gate", tmpRoot })).retiredRound, null);
    assert.equal((await retireStaleRound({ ...KEY, headSha: "e".repeat(40), tmpRoot })).retiredRound, null);
    assert.equal(existsSync(path.join(tmpRoot, `checkpoint-context-sentinel-draft-gate-coverage-${HEAD}.json`)), true);
  });
});

test("a findings log at the head also marks a posted verdict and is refused", async () => {
  await withRound(async (tmpRoot) => {
    const log = buildLogPath({ ...KEY, tmpRoot });
    await mkdir(path.dirname(log), { recursive: true });
    await writeFile(log, "{}");
    const result = await retireStaleRound({ ...KEY, tmpRoot });
    assert.match(result.refusal.error, /a verdict is already recorded/);
    assert.equal(existsSync(path.join(tmpRoot, `checkpoint-context-sentinel-draft-gate-coverage-${HEAD}.json`)), true);
  });
});

const RECORDED_SPEC = `sha256:${"a".repeat(64)}`;
const LOADED_SPEC = `sha256:${"b".repeat(64)}`;

async function withSpecLedger(specAuthority, fn) {
  await withRound(async (tmpRoot) => {
    const log = buildLogPath({ ...KEY, tmpRoot });
    await mkdir(path.dirname(log), { recursive: true });
    await writeFile(log, JSON.stringify({ ...KEY, verdict: "clean", findings: [], ...(specAuthority ? { specAuthority } : {}) }));
    await fn({ tmpRoot, log });
  });
}

test("a whole-round rebuild retires a posted verdict whose recorded spec digest is stale and keeps the ledger as a retained round", async () => {
  await withSpecLedger({ specDigest: RECORDED_SPEC }, async ({ tmpRoot, log }) => {
    const result = await retireStaleRound({ ...KEY, tmpRoot, currentSpecDigest: LOADED_SPEC, wholeRound: true });
    assert.equal(result.refusal, undefined);
    assert.equal(result.retiredRound.findingsDirRetired, true);
    assert.equal(existsSync(log), false);
    assert.equal(existsSync(log.replace(/\.json$/, ".round-1.json")), true);
    // The audit record in the retirement dir carries the reason, which names both short digests.
    const recordFiles = (await readdir(result.retiredRound.retirementDir)).filter((name) => name.endsWith(".json"));
    const records = await Promise.all(recordFiles.map((name) => readFile(path.join(result.retiredRound.retirementDir, name), "utf8")));
    assert.ok(records.some((text) => text.includes(`specDigest ${"a".repeat(12)} to ${"b".repeat(12)}`)), records.join("\n"));
  });
});

test("a posted verdict keeps the refusal for an equal, a missing recorded spec digest, or without wholeRound", async () => {
  const cases = [
    { specAuthority: { specDigest: LOADED_SPEC }, wholeRound: true },
    { specAuthority: { specDigest: RECORDED_SPEC }, wholeRound: true, otherSpecDigests: [RECORDED_SPEC] },
    { specAuthority: null, wholeRound: true },
    { specAuthority: {}, wholeRound: true },
    { specAuthority: { specDigest: RECORDED_SPEC }, wholeRound: false },
  ];
  for (const { specAuthority, wholeRound, otherSpecDigests = [] } of cases) {
    await withSpecLedger(specAuthority, async ({ tmpRoot, log }) => {
      const result = await retireStaleRound({ ...KEY, tmpRoot, currentSpecDigest: LOADED_SPEC, otherSpecDigests, wholeRound });
      assert.match(result.refusal.error, /a verdict is already recorded/);
      assert.equal(existsSync(log), true);
    });
  }
});

test("an abbreviated head is never retired automatically", async () => {
  await withRound(async (tmpRoot) => {
    assert.deepEqual(await retireStaleRound({ ...KEY, headSha: HEAD.slice(0, 12), tmpRoot }), { retiredRound: null });
    assert.equal(existsSync(path.join(tmpRoot, `checkpoint-context-sentinel-draft-gate-coverage-${HEAD}.json`)), true);
  });
});

test("the recovery command quotes a tmp root with a space and a findings dir path", async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), "stale-round-"));
  const tmpRoot = path.join(base, "a b", "tmp");
  try {
    await mkdir(buildGateReviewsDir({ ...KEY, tmpRoot }), { recursive: true });
    await writeFile(path.join(tmpRoot, `checkpoint-context-sentinel-draft-gate-coverage-${HEAD}.json`), "{}");
    const ledger = buildGateFaninLedgerPath({ ...KEY, tmpRoot });
    await mkdir(path.dirname(ledger), { recursive: true });
    await writeFile(ledger, "{}");
    const { refusal } = await retireStaleRound({ ...KEY, tmpRoot });
    assert.ok(refusal.recovery.includes(`--tmp-root '${tmpRoot}'`), refusal.recovery);
    assert.ok(refusal.recovery.includes(`--findings-dir '${buildGateReviewsDir({ ...KEY, tmpRoot })}'`), refusal.recovery);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("liveOnly leaves a findings directory with no sentinel or dispatch record in place", async () => {
  await withRound(async (tmpRoot) => {
    await rm(path.join(tmpRoot, `checkpoint-context-sentinel-draft-gate-coverage-${HEAD}.json`));
    await rm(path.join(tmpRoot, `checkpoint-dispatch-prompt-draft-gate-coverage-${HEAD}.json`));
    assert.deepEqual(await retireStaleRound({ ...KEY, tmpRoot, liveOnly: true }), { retiredRound: null });
    assert.equal(existsSync(buildGateReviewsDir({ ...KEY, tmpRoot })), true);
  });
});

test("a dispatch-record-only round is retired under liveOnly, with the findings dir under another root", async () => {
  const sentinelRoot = await mkdtemp(path.join(os.tmpdir(), "stale-round-"));
  const findingsRoot = await mkdtemp(path.join(os.tmpdir(), "stale-round-"));
  try {
    await writeFile(path.join(sentinelRoot, `checkpoint-dispatch-prompt-draft-gate-coverage-${HEAD}.json`), "{}");
    const dir = buildGateReviewsDir({ ...KEY, tmpRoot: findingsRoot });
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "coverage.json"), "{}");
    const { retiredRound } = await retireStaleRound({ ...KEY, tmpRoot: sentinelRoot, findingsTmpRoot: findingsRoot, liveOnly: true });
    assert.equal(retiredRound.dispatchPromptRecords.length, 1);
    assert.equal(retiredRound.findingsDirRetired, true);
    assert.equal(existsSync(dir), false);
  } finally {
    await rm(sentinelRoot, { recursive: true, force: true });
    await rm(findingsRoot, { recursive: true, force: true });
  }
});

const SENTINEL = `checkpoint-context-sentinel-draft-gate-coverage-${HEAD}.json`;

test("a live reviewer sentinel (no valid artifact newer than it) is refused with a recovery and left in place", async () => {
  for (const artifact of [null, "{}", JSON.stringify({ angle: "coverage", verdict: "clean", headSha: "e".repeat(40), findings: [] })]) {
    await withRound(async (tmpRoot) => {
      const file = path.join(buildGateReviewsDir({ ...KEY, tmpRoot }), "coverage.json");
      if (artifact === null) await rm(file); else await writeFile(file, artifact);
      const result = await retireStaleRound({ ...KEY, tmpRoot });
      assert.equal(result.retiredRound, undefined);
      assert.match(result.refusal.error, /reviewer sentinel\(s\) have no findings artifact newer than them/);
      assert.match(result.refusal.recovery, /--pending/);
      assert.match(result.refusal.recovery, /operator: run `dev-loops-run scripts\/github\/retire-gate-round\.mjs/);
      assert.match(result.refusal.recovery, /retire-gate-round\.mjs/);
      assert.equal(existsSync(path.join(tmpRoot, SENTINEL)), true);
    });
  }
});

test("an artifact older than the sentinel belongs to an earlier round, so the sentinel is live", async () => {
  await withRound(async (tmpRoot) => {
    const old = new Date(Date.now() - 60_000);
    await utimes(path.join(buildGateReviewsDir({ ...KEY, tmpRoot }), "coverage.json"), old, old);
    assert.match((await retireStaleRound({ ...KEY, tmpRoot })).refusal.error, /still be running/);
  });
});

// Two group units: group-a (angle alpha) and group-b (angle beta). The persisted emit plan maps each scope to its angles.
async function withGroupRound(planUnits, fn) {
  await withRound(async (tmpRoot) => {
    await rm(path.join(tmpRoot, SENTINEL));
    for (const g of ["a", "b"]) await writeFile(path.join(tmpRoot, `checkpoint-context-sentinel-draft-gate-group-${g}-${HEAD}.json`), "{}");
    const dir = buildGateReviewsDir({ ...KEY, tmpRoot });
    await rm(path.join(dir, "coverage.json"));
    if (planUnits) {
      const plan = buildGateEmitPlanPath({ ...KEY, tmpRoot });
      await mkdir(path.dirname(plan), { recursive: true });
      await writeFile(plan, JSON.stringify({ units: planUnits }));
    }
    return fn(tmpRoot, dir);
  });
}
const finishedArtifact = (angle) => JSON.stringify({ angle, verdict: "clean", headSha: HEAD, findings: [] });
const GROUP_UNITS = [{ scope: "draft-gate-group-a", angles: ["alpha"] }, { scope: "draft-gate-group-b", angles: ["beta"] }];

test("a group unit that finished does not make another running group unit finished: the round is refused and nothing moves", async () => {
  await withGroupRound(GROUP_UNITS, async (tmpRoot, dir) => {
    await writeFile(path.join(dir, "alpha.json"), finishedArtifact("alpha")); // group-a finished; group-b still reviewing
    const result = await retireStaleRound({ ...KEY, tmpRoot });
    assert.equal(result.retiredRound, undefined);
    assert.match(result.refusal.error, /1 reviewer sentinel\(s\)[^]*group-b/);
    assert.equal(existsSync(path.join(tmpRoot, `checkpoint-context-sentinel-draft-gate-group-a-${HEAD}.json`)), true);
    assert.equal(existsSync(path.join(dir, "alpha.json")), true);
  });
});

test("group units retire once every angle of each unit has a valid newer artifact", async () => {
  await withGroupRound(GROUP_UNITS, async (tmpRoot, dir) => {
    for (const angle of ["alpha", "beta"]) await writeFile(path.join(dir, `${angle}.json`), finishedArtifact(angle));
    assert.equal((await retireStaleRound({ ...KEY, tmpRoot })).retiredRound.retired, 2);
  });
});

test("a group sentinel with no emit plan, no plan entry or a plan that is not JSON stays live", async () => {
  for (const planUnits of [null, [{ scope: "draft-gate-group-a", angles: ["alpha"] }]]) {
    await withGroupRound(planUnits, async (tmpRoot, dir) => {
      for (const angle of ["alpha", "beta"]) await writeFile(path.join(dir, `${angle}.json`), finishedArtifact(angle));
      assert.match((await retireStaleRound({ ...KEY, tmpRoot })).refusal.error, /still be running/);
    });
  }
  await withGroupRound(GROUP_UNITS, async (tmpRoot, dir) => {
    for (const angle of ["alpha", "beta"]) await writeFile(path.join(dir, `${angle}.json`), finishedArtifact(angle));
    await writeFile(buildGateEmitPlanPath({ ...KEY, tmpRoot }), "{ truncated");
    assert.match((await retireStaleRound({ ...KEY, tmpRoot })).refusal.error, /still be running/);
  });
});

test("a distinct records root retires the dispatch records the emitter wrote there", async () => {
  const sentinelRoot = await mkdtemp(path.join(os.tmpdir(), "stale-round-"));
  const recordsRoot = await mkdtemp(path.join(os.tmpdir(), "stale-round-"));
  try {
    await writeFile(path.join(recordsRoot, `checkpoint-dispatch-prompt-draft-gate-coverage-${HEAD}.json`), "{}");
    const { retiredRound } = await retireStaleRound({ ...KEY, tmpRoot: sentinelRoot, recordsTmpRoot: recordsRoot, liveOnly: true });
    assert.deepEqual(retiredRound.dispatchPromptRecords, [`checkpoint-dispatch-prompt-draft-gate-coverage-${HEAD}.json`]);
    assert.equal(existsSync(path.join(recordsRoot, `checkpoint-dispatch-prompt-draft-gate-coverage-${HEAD}.json`)), false);
  } finally {
    await rm(sentinelRoot, { recursive: true, force: true });
    await rm(recordsRoot, { recursive: true, force: true });
  }
});

test("an error other than ENOENT reading a verdict marker fails closed instead of retiring (ENOTDIR, EACCES, EIO share one path)", async () => {
  // ENOTDIR: the ledger's parent is a file, so access() fails with ENOTDIR, not ENOENT.
  await withRound(async (tmpRoot) => {
    const ledger = buildLogPath({ ...KEY, tmpRoot });
    let parent = path.dirname(ledger);
    while (path.dirname(parent) !== tmpRoot) parent = path.dirname(parent);
    await writeFile(parent, "not a directory");
    await assert.rejects(retireStaleRound({ ...KEY, tmpRoot }), (err) => err.code === "ENOTDIR");
    assert.equal(existsSync(path.join(tmpRoot, SENTINEL)), true);
  });
  // EACCES: the ledger's parent lacks search permission (a no-op check as root, which ignores modes).
  if (process.getuid?.() !== 0) {
    await withRound(async (tmpRoot) => {
      const ledger = buildLogPath({ ...KEY, tmpRoot });
      await mkdir(path.dirname(ledger), { recursive: true });
      await writeFile(ledger, "{}");
      await chmod(path.dirname(ledger), 0o000);
      try {
        await assert.rejects(retireStaleRound({ ...KEY, tmpRoot }), (err) => err.code === "EACCES");
        assert.equal(existsSync(path.join(tmpRoot, SENTINEL)), true);
      } finally {
        await chmod(path.dirname(ledger), 0o755);
      }
    });
  }
});

test("an unreadable tmp root (ENOTDIR) is not treated as an empty round", async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), "stale-round-"));
  try {
    const tmpRoot = path.join(base, "file");
    await writeFile(tmpRoot, "x");
    await assert.rejects(retireStaleRound({ ...KEY, tmpRoot }), (err) => err.code === "ENOTDIR");
    assert.deepEqual(await retireStaleRound({ ...KEY, tmpRoot: path.join(base, "missing") }), { retiredRound: null });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("buildRetireCommand single-quotes a path so the shell keeps $, backticks and quotes literal (issue 3416)", () => {
  const command = (tmpRoot) => buildRetireCommand({ gate: "draft_gate", headSha: HEAD, tmpRoot, repo: "o/r", pr: 1, reason: "why not" });
  assert.ok(command("/work/proj/tmp").includes("--tmp-root /work/proj/tmp"));
  assert.ok(command("/work/my proj/tmp").includes("--tmp-root '/work/my proj/tmp'"));
  assert.ok(command("/work/$proj/tmp").includes("--tmp-root '/work/$proj/tmp'"));
  assert.ok(command("/work/o'brien/tmp").includes("--tmp-root '/work/o'\\''brien/tmp'"));
  assert.ok(command("/work/$proj/tmp").includes("--reason 'why not'"));
  assert.doesNotMatch(command("/work/$proj/tmp"), /"/);
  assert.doesNotMatch(command("/work/`id`/tmp"), /"/);
});

test("a missing sentinel root with dispatch records and a findings dir under another root still retires (issue 3416)", async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), "stale-round-"));
  const tmpRoot = path.join(base, "no-such-tmp");
  const recordsRoot = path.join(base, "records");
  try {
    await mkdir(recordsRoot, { recursive: true });
    await writeFile(path.join(recordsRoot, `checkpoint-dispatch-prompt-draft-gate-coverage-${HEAD}.json`), "{}");
    const dir = buildGateReviewsDir({ ...KEY, tmpRoot: recordsRoot });
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "coverage.json"), FINISHED);
    const { retiredRound } = await retireStaleRound({ ...KEY, tmpRoot, findingsTmpRoot: recordsRoot, recordsTmpRoot: recordsRoot });
    assert.equal(retiredRound.dispatchPromptRecords.length, 1);
    assert.equal(retiredRound.findingsDirRetired, true);
    assert.equal(existsSync(dir), false);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

const OLD_DIGEST = `sha256:${"a".repeat(64)}`;
const NEW_DIGEST = `sha256:${"b".repeat(64)}`;
const SENTINEL_FILE = `checkpoint-context-sentinel-draft-gate-coverage-${HEAD}.json`;
const STOPPED = { decisions: [{ index: 0, outcome: "spec_cannot_decide" }] };

// A round that stopped at the human-spec-decision state: ledger, sentinel and record, a judge plan and verdict, no findings log.
async function writeStoppedFiles(tmpRoot, { verdict = STOPPED, plan = true } = {}) {
  await writeFile(path.join(tmpRoot, SENTINEL_FILE), "{}");
  await writeFile(path.join(tmpRoot, `checkpoint-dispatch-prompt-draft-gate-coverage-${HEAD}.json`), "{}");
  const findingsDir = buildGateReviewsDir({ ...KEY, tmpRoot });
  await mkdir(findingsDir, { recursive: true });
  await writeFile(path.join(findingsDir, "coverage.json"), FINISHED);
  const ledger = buildGateFaninLedgerPath({ ...KEY, tmpRoot });
  await mkdir(path.dirname(ledger), { recursive: true });
  await writeFile(ledger, "{}");
  const dir = buildGateArtifactPath({ ...KEY, tmpRoot, dir: "gate-judge" });
  await mkdir(dir, { recursive: true });
  const verdictFile = path.join(dir, "spec-authority-verdict.json");
  if (verdict !== null) await writeFile(verdictFile, typeof verdict === "string" ? verdict : JSON.stringify(verdict));
  if (plan) await writeFile(path.join(dir, "judge-emit-plan.json"), typeof plan === "string" ? plan : JSON.stringify({ workOrder: { authority: { specDigest: OLD_DIGEST }, outputRefs: [path.join(dir, "judge-verdict.json"), verdictFile] } }));
  // The sentinel and record predate the plan by a clear margin: same-millisecond writes tie, and a tie counts as a newer fan-out.
  const old = new Date(Date.now() - 60_000);
  for (const f of [SENTINEL_FILE, `checkpoint-dispatch-prompt-draft-gate-coverage-${HEAD}.json`]) await utimes(path.join(tmpRoot, f), old, old);
}

async function withStoppedRound(fn, setup) {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "stale-round-"));
  try {
    await writeStoppedFiles(tmpRoot, setup);
    return await fn(tmpRoot);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
}
const decided = { currentSpecDigest: NEW_DIGEST, liveOnly: true };

test("a stopped spec-decision round with a changed spec digest retires past its fan-in ledger and names both digests", async () => {
  await withStoppedRound(async (tmpRoot) => {
    const { retiredRound, refusal } = await retireStaleRound({ ...KEY, tmpRoot, ...decided });
    assert.equal(refusal, undefined);
    assert.equal(retiredRound.retired, 1);
    assert.equal(existsSync(path.join(tmpRoot, SENTINEL_FILE)), false);
    const record = JSON.parse(await readFile(path.join(retiredRound.retirementDir, "retirement.json"), "utf8"));
    assert.match(record.reason, /SPEC-AUTHORITY-HUMAN-DECISION-LAST-RESORT/);
    assert.ok(record.reason.includes(`${"a".repeat(12)} to ${"b".repeat(12)})`), record.reason);
    // A second rebuild finds no live round.
    assert.deepEqual(await retireStaleRound({ ...KEY, tmpRoot, ...decided }), { retiredRound: null });
    // A second stop at the same head retires again.
    await writeStoppedFiles(tmpRoot);
    assert.equal((await retireStaleRound({ ...KEY, tmpRoot, ...decided })).retiredRound.retired, 1);
    // A findings log from the new round is a posted verdict.
    await writeStoppedFiles(tmpRoot);
    const log = buildLogPath({ ...KEY, tmpRoot });
    await mkdir(path.dirname(log), { recursive: true });
    await writeFile(log, "{}");
    assert.match((await retireStaleRound({ ...KEY, tmpRoot, ...decided })).refusal.recovery, /^operator: /);
  });
});

test("a plan written at the same instant as a sentinel is stale: the tie counts as a newer fan-out", async () => {
  await withStoppedRound(async (tmpRoot) => {
    const t = new Date(Date.now() + 60_000);
    await utimes(path.join(tmpRoot, SENTINEL_FILE), t, t);
    await utimes(path.join(buildGateArtifactPath({ ...KEY, tmpRoot, dir: "gate-judge" }), "judge-emit-plan.json"), t, t);
    assert.deepEqual(await retireStaleRound({ ...KEY, tmpRoot, ...decided, specDecisionOnly: true }), { retiredRound: null });
    assert.equal(existsSync(path.join(tmpRoot, SENTINEL_FILE)), true);
  });
});

test("a stopped round reports rejudge under specDecisionOnly, retires nothing and still refuses a live sentinel on a full call", async () => {
  await withStoppedRound(async (tmpRoot) => {
    assert.deepEqual(await retireStaleRound({ ...KEY, tmpRoot, ...decided, specDecisionOnly: true }), { retiredRound: null, rejudge: { pinnedDigest: OLD_DIGEST } });
    assert.equal(existsSync(path.join(tmpRoot, SENTINEL_FILE)), true);
    await rm(path.join(buildGateReviewsDir({ ...KEY, tmpRoot }), "coverage.json"));
    assert.deepEqual(await retireStaleRound({ ...KEY, tmpRoot, ...decided, specDecisionOnly: true }), { retiredRound: null, rejudge: { pinnedDigest: OLD_DIGEST } });
    const result = await retireStaleRound({ ...KEY, tmpRoot, ...decided });
    assert.match(result.refusal.error, /may still be running/);
  });
});

test("specDecisionOnly leaves an ordinary posted-verdict round alone instead of refusing", async () => {
  await withRound(async (tmpRoot) => {
    const ledger = buildGateFaninLedgerPath({ ...KEY, tmpRoot });
    await mkdir(path.dirname(ledger), { recursive: true });
    await writeFile(ledger, "{}");
    assert.deepEqual(await retireStaleRound({ ...KEY, tmpRoot, currentSpecDigest: NEW_DIGEST, specDecisionOnly: true }), { retiredRound: null });
    assert.equal(existsSync(path.join(tmpRoot, SENTINEL_FILE)), true);
  });
});

test("an unchanged or missing digest, a missing or unparsable plan or verdict, or no spec_cannot_decide leaves the round in place without a retirement under specDecisionOnly", async () => {
  const cases = [
    { name: "unchanged digest", opts: { currentSpecDigest: OLD_DIGEST } },
    { name: "no digest", opts: { currentSpecDigest: null } },
    { name: "pinned digest equals another candidate digest", opts: { otherSpecDigests: [OLD_DIGEST] } },
    { name: "decisions is not an array", setup: { verdict: { decisions: "spec_cannot_decide" } } },
    { name: "missing plan", setup: { plan: false } },
    { name: "unparsable plan", setup: { plan: "{not json" } },
    { name: "missing verdict", setup: { verdict: null } },
    { name: "unparsable verdict", setup: { verdict: "{not json" } },
    { name: "no spec_cannot_decide", setup: { verdict: { decisions: [{ index: 0, outcome: "valid_compliant" }] } } },
  ];
  for (const { name, setup, opts } of cases) {
    await withStoppedRound(async (tmpRoot) => {
      const result = await retireStaleRound({ ...KEY, tmpRoot, ...decided, ...opts, specDecisionOnly: true });
      assert.deepEqual(result, { retiredRound: null }, name);
      assert.equal(result.rejudge, undefined, name);
      assert.equal(existsSync(path.join(tmpRoot, SENTINEL_FILE)), true, name);
    }, setup);
  }
});

test("a findings log at the head keeps the refusal even when the spec decision facts hold", async () => {
  await withStoppedRound(async (tmpRoot) => {
    const log = buildLogPath({ ...KEY, tmpRoot });
    await mkdir(path.dirname(log), { recursive: true });
    await writeFile(log, "{}");
    const result = await retireStaleRound({ ...KEY, tmpRoot, ...decided });
    assert.match(result.refusal.error, /a verdict is already recorded/);
    assert.match(result.refusal.recovery, /^operator: /);
  });
});

// Builder-level shape: the lane worktree is one git checkout, the builder scans its tmp/ and the guard creates sentinels there.
const SPEC_BODY = (nonGoal) => `## Acceptance criteria\n\n- [ ] a\n\n## Definition of done\n- b\n\n\n## Non-goals\n- ${nonGoal}`;
const BUILDER_SCOPE = "draft-gate-scope";
const GUARD = path.resolve("scripts/github/verify-fresh-review-context.mts");

async function withLaneWorktree(fn) {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "stale-round-lane-"));
  try {
    initGitFixture(repoRoot, { branch: "main" });
    const head = runGitFixture(repoRoot, ["rev-parse", "HEAD"]);
    const key = { repo: "owner/repo", pr: 9, gate: "draft_gate", headSha: head, tmpRoot: path.join(repoRoot, "tmp") };
    // A fixed --prefix-file keeps the prefix bytes identical while the spec body changes.
    await writeFile(path.join(repoRoot, "prefix.md"), "briefing prefix\n");
    const build = async (nonGoal) => writeGateContext(parseWriteGateContextCliArgs(["--repo", "owner/repo", "--pr", "9", "--gate", "draft_gate", "--head-sha", head, "--angles", '["scope"]', "--acceptance-criteria", "#9", "--prefix-file", "prefix.md", "--issue-body", SPEC_BODY(nonGoal)]), { repoRoot });
    const guard = (prefixHash) => {
      const result = spawnSync("node", [GUARD, "--scope", BUILDER_SCOPE, "--prefix-hash", prefixHash], { cwd: repoRoot, encoding: "utf8", timeout: 30_000, env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined } });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    return await fn({ repoRoot, head, key, build, guard });
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
}
const later = async (file, seconds) => { const t = new Date(Date.now() + seconds * 1000); await utimes(file, t, t); };

// The stopped round's files at the builder's scan root: sentinel (made by the guard), record, finished artifact, ledger, plan and verdict.
async function leaveStoppedRound({ key, head, body, guard, prefixHash, pinnedDigest = specDigestFromBody(SPEC_BODY(body)) }) {
  assert.equal(guard(prefixHash).fresh, true);
  await writeFile(path.join(key.tmpRoot, `checkpoint-dispatch-prompt-${BUILDER_SCOPE}-${head}.json`), "{}");
  const dir = buildGateReviewsDir(key);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "scope.json"), JSON.stringify({ angle: "scope", verdict: "clean", headSha: head, findings: [] }));
  await later(path.join(dir, "scope.json"), 5);
  const ledger = buildGateFaninLedgerPath(key);
  await mkdir(path.dirname(ledger), { recursive: true });
  await writeFile(ledger, "{}");
  const judgeDir = buildGateArtifactPath({ ...key, dir: "gate-judge" });
  await mkdir(judgeDir, { recursive: true });
  const verdictFile = path.join(judgeDir, "spec-authority-verdict.json");
  await writeFile(verdictFile, JSON.stringify(STOPPED));
  const planFile = path.join(judgeDir, "judge-emit-plan.json");
  await writeFile(planFile, JSON.stringify({ workOrder: { authority: { specDigest: pinnedDigest }, outputRefs: [verdictFile] } }));
  await later(planFile, 10);
}

test("builder: identical prefix bytes after a spec-decision stop keep the round and report rejudge with the pinned digest", async () => {
  await withLaneWorktree(async ({ repoRoot, head, key, build, guard }) => {
    const first = await build("a");
    const sentinel = path.join(repoRoot, "tmp", `checkpoint-context-sentinel-${BUILDER_SCOPE}-${head}.json`);
    const record = path.join(repoRoot, "tmp", `checkpoint-dispatch-prompt-${BUILDER_SCOPE}-${head}.json`);
    await leaveStoppedRound({ key, head, body: "a", guard, prefixHash: first.prefixHash });
    assert.equal(existsSync(sentinel), true, "the sentinel the guard created is in the builder scan root");
    const rebuilt = await build("a, edited after the decision");
    assert.equal(rebuilt.prefixHash, first.prefixHash, "the prefix bytes are identical");
    assert.deepEqual(rebuilt.rejudge, { pinnedDigest: specDigestFromBody(SPEC_BODY("a")) });
    assert.equal(rebuilt.retiredRound, undefined);
    assert.equal(existsSync(sentinel), true);
    assert.equal(existsSync(record), true);
    assert.equal(existsSync(path.join(buildGateReviewsDir(key), "scope.json")), true);
    assert.equal(existsSync(buildGateFaninLedgerPath(key)), true);
    assert.equal(existsSync(path.join(repoRoot, "tmp", "retired-gate-rounds")), false);
  });
});

test("builder: changed prefix bytes after a spec-decision stop with a ledger and no findings log retire the round and name the new PR body digest", async () => {
  await withLaneWorktree(async ({ repoRoot, head, key, guard }) => {
    const issueBody = SPEC_BODY("issue body spec");
    const oldPrBody = SPEC_BODY("pr body spec");
    const newPrBody = SPEC_BODY("pr body spec, edited after the decision");
    const build = (prBody) => writeGateContext(parseWriteGateContextCliArgs(["--repo", "owner/repo", "--pr", "9", "--gate", "draft_gate", "--head-sha", head, "--angles", '["scope"]', "--acceptance-criteria", "#9", "--prefix-file", "prefix.md", "--issue-body", issueBody, "--pr-body", prBody]), { repoRoot });
    const first = await build(oldPrBody);
    await leaveStoppedRound({ key, head, body: "unused", guard, prefixHash: first.prefixHash, pinnedDigest: specDigestFromBody(oldPrBody, { prDescription: true }) });
    const sentinel = path.join(repoRoot, "tmp", `checkpoint-context-sentinel-${BUILDER_SCOPE}-${head}.json`);
    await writeFile(path.join(repoRoot, "prefix.md"), "a different briefing prefix\n");
    const rebuilt = await build(newPrBody);
    assert.equal(rebuilt.rejudge, undefined);
    assert.equal(rebuilt.retiredRound.retired, 1);
    assert.equal(existsSync(sentinel), false);
    const dir = rebuilt.retiredRound.retirementDir;
    assert.equal(path.dirname(path.dirname(dir)), path.join(repoRoot, "tmp", "retired-gate-rounds"));
    assert.equal(existsSync(path.join(dir, path.basename(sentinel))), true);
    assert.equal(existsSync(path.join(dir, `checkpoint-dispatch-prompt-${BUILDER_SCOPE}-${head}.json`)), true);
    const { reason } = JSON.parse(await readFile(path.join(dir, "retirement.json"), "utf8"));
    const short = (d) => d.replace(/^sha256:/, "").slice(0, 12);
    assert.ok(reason.includes(short(specDigestFromBody(oldPrBody, { prDescription: true }))), reason);
    assert.ok(reason.includes(short(specDigestFromBody(newPrBody, { prDescription: true }))), reason);
  });
});

test("builder: a self-rendered rebuild where the PR body is the spec reports rejudge, keeps the sentinels and does not refuse", async () => {
  await withLaneWorktree(async ({ repoRoot, head, key, guard }) => {
    // No --prefix-file and no issue body: the builder reads the PR body (prBodyRead) and the planned fan-out runs the body-only block, as on the runbook path.
    const unit = { name: "scope", angles: ["scope"] };
    const build = async (prBody) => {
      // resolvePrSpecContext is the main() step that marks a PR body without a closing keyword as the spec; it runs no gh call here.
      const options = await resolvePrSpecContext(parseWriteGateContextCliArgs(["--repo", "owner/repo", "--pr", "9", "--gate", "draft_gate", "--head-sha", head, "--angles", '["scope"]', "--acceptance-criteria", "#9", "--pr-body", prBody]));
      options.fanoutDispatch = { groups: [unit], pendingGroups: [unit], unitBound: 5 };
      return writeGateContext(options, { repoRoot });
    };
    const oldPrBody = SPEC_BODY("pr body spec");
    const first = await build(oldPrBody);
    await leaveStoppedRound({ key, head, body: "unused", guard, prefixHash: first.prefixHash, pinnedDigest: specDigestFromBody(oldPrBody, { prDescription: true }) });
    const sentinel = path.join(repoRoot, "tmp", `checkpoint-context-sentinel-${BUILDER_SCOPE}-${head}.json`);
    const rebuilt = await build(SPEC_BODY("pr body spec, edited after the decision"));
    assert.deepEqual(rebuilt.rejudge, { pinnedDigest: specDigestFromBody(oldPrBody, { prDescription: true }) });
    assert.equal(rebuilt.retiredRound, undefined);
    assert.equal(existsSync(sentinel), true);
    assert.equal(existsSync(buildGateFaninLedgerPath(key)), true);
  });
});

test("builder: under issue authority a changed PR body after a spec-decision stop reports no rejudge and retires the body-reading unit only", async () => {
  await withLaneWorktree(async ({ repoRoot, head, key, guard }) => {
    const unit = { name: "scope", angles: ["scope"] };
    const issueBody = SPEC_BODY("issue body spec");
    // No resolvePrSpecContext call, so the PR body is not the spec and the issue is the authority. The self-rendered prefix excludes the PR body, so the prefix bytes stay identical.
    const build = async (prBody) => {
      const options = parseWriteGateContextCliArgs(["--repo", "owner/repo", "--pr", "9", "--gate", "draft_gate", "--head-sha", head, "--angles", '["scope"]', "--acceptance-criteria", "#9", "--issue-body", issueBody, "--pr-body", prBody]);
      options.fanoutDispatch = { groups: [unit], pendingGroups: [unit], unitBound: 5 };
      return writeGateContext(options, { repoRoot });
    };
    const oldPrBody = SPEC_BODY("pr body");
    const first = await build(oldPrBody);
    await leaveStoppedRound({ key, head, body: "unused", guard, prefixHash: first.prefixHash, pinnedDigest: specDigestFromBody(oldPrBody, { prDescription: true }) });
    const sentinel = path.join(repoRoot, "tmp", `checkpoint-context-sentinel-${BUILDER_SCOPE}-${head}.json`);
    const rebuilt = await build(SPEC_BODY("pr body, edited after the decision"));
    assert.equal(rebuilt.rejudge, undefined, "the changed PR body clears rejudge so the body-reading unit re-runs");
    assert.equal(existsSync(sentinel), false, "the body-reading unit's sentinel retires");
    assert.equal(existsSync(path.join(buildGateReviewsDir(key), "scope.json")), false, "its findings artifact retires");
    assert.equal(existsSync(buildGateFaninLedgerPath(key)), true, "the body-only rerun keeps the fan-in ledger; the judge re-runs after the next fan-in");
  });
});

test("builder: a pinned digest equal to the PR body digest keeps the refusal even when the issue body digest differs", async () => {
  await withLaneWorktree(async ({ repoRoot, head, key, guard }) => {
    const prBody = SPEC_BODY("pr body spec");
    const build = (issueBody) => writeGateContext(parseWriteGateContextCliArgs(["--repo", "owner/repo", "--pr", "9", "--gate", "draft_gate", "--head-sha", head, "--angles", '["scope"]', "--acceptance-criteria", "#9", "--prefix-file", "prefix.md", "--issue-body", issueBody, "--pr-body", prBody]), { repoRoot });
    const first = await build(SPEC_BODY("issue body spec"));
    await leaveStoppedRound({ key, head, body: "unused", guard, prefixHash: first.prefixHash, pinnedDigest: specDigestFromBody(prBody, { prDescription: true }) });
    const sentinel = path.join(repoRoot, "tmp", `checkpoint-context-sentinel-${BUILDER_SCOPE}-${head}.json`);
    assert.equal((await build(SPEC_BODY("issue body spec"))).retiredRound ?? null, null);
    assert.equal(existsSync(sentinel), true, "no candidate digest differs from the pinned one, so the round stays");
  });
});

test("builder: a second stop reports rejudge again on the same round and a findings log reports none", async () => {
  await withLaneWorktree(async ({ repoRoot, head, key, build, guard }) => {
    const first = await build("a");
    await leaveStoppedRound({ key, head, body: "a", guard, prefixHash: first.prefixHash });
    const sentinel = path.join(repoRoot, "tmp", `checkpoint-context-sentinel-${BUILDER_SCOPE}-${head}.json`);
    assert.equal((await build("b")).rejudge.pinnedDigest, specDigestFromBody(SPEC_BODY("a")));
    // The re-judge pinned the digest of "b" and stopped again: the next spec edit reports rejudge with the newer digest on the same ledger.
    const planFile = path.join(buildGateArtifactPath({ ...key, dir: "gate-judge" }), "judge-emit-plan.json");
    const plan = JSON.parse(await readFile(planFile, "utf8"));
    plan.workOrder.authority.specDigest = specDigestFromBody(SPEC_BODY("b"));
    await writeFile(planFile, JSON.stringify(plan));
    await later(planFile, 20);
    const again = await build("c");
    assert.deepEqual(again.rejudge, { pinnedDigest: specDigestFromBody(SPEC_BODY("b")) });
    assert.equal(again.retiredRound ?? null, null);
    assert.equal(existsSync(sentinel), true);
    assert.equal(existsSync(buildGateFaninLedgerPath(key)), true);
    // A findings log from the re-judged round is a posted verdict: no rejudge, no retirement, no refusal.
    const log = buildLogPath(key);
    await mkdir(path.dirname(log), { recursive: true });
    await writeFile(log, "{}");
    const posted = await build("d");
    assert.equal(posted.retiredRound ?? null, null);
    assert.equal(posted.rejudge, undefined);
    assert.equal(existsSync(sentinel), true);
    // A changed prefix reaches the refusal with its operator recovery.
    await writeFile(path.join(repoRoot, "prefix.md"), "a different briefing prefix\n");
    await assert.rejects(build("d"), (err) => /a verdict is already recorded/.test(err.message) && /^operator: /.test(err.recovery));
  });
});

// Issue 3604: a posted round whose open act items are all PR-body items retires automatically once the PR body digest differs from the one the round read.
const OLD_BODY = "a".repeat(64);
const NEW_BODY = "b".repeat(64);
const bodyItem = { angle: "scope", severity: "medium", summary: "body", judgeDisposition: "act", remedyKind: "pr_body" };
const codeItem = { angle: "correctness", severity: "medium", summary: "code", file: "src/a.mjs", judgeDisposition: "act" };

// Issue 4819: a mixed list leaves out the items the operator closed. The digest is returned only when the rerun may start.
const closedSet = (...items) => new Set(items.map(fingerprintFinding));
const superseded = (findings, closed, current = NEW_BODY) => bodyOnlySupersededDigest({ prBodySha256: OLD_BODY, findings }, current, closed);

test("4819: a mixed list whose code item the operator closed is superseded by a body edit", () => {
  for (const severity of ["medium", "low", "nit", "question"]) {
    const item = { ...codeItem, severity };
    assert.equal(superseded([bodyItem, item], closedSet(item)), OLD_BODY, severity);
  }
});

for (const [name, findings, closed, current] of [
  ["an open code item has no operator decision", [bodyItem, codeItem, { ...codeItem, summary: "other" }], closedSet(codeItem)],
  ["no focus file supplies decisions", [bodyItem, codeItem], undefined],
  ["the PR body did not change", [bodyItem, codeItem], closedSet(codeItem), OLD_BODY],
  ["the left-out item is high", [bodyItem, { ...codeItem, severity: "high" }], closedSet(codeItem)],
  ["a cluster member of the left-out item is high", [bodyItem, { ...codeItem, clusterSeverities: ["medium", "high"] }], closedSet(codeItem)],
  ["the left-out item is fail-open", [bodyItem, { ...codeItem, failOpen: true }], closedSet(codeItem)],
  ["the left-out item has an unknown severity", [bodyItem, { ...codeItem, severity: "urgent" }], closedSet(codeItem)],
  ["the left-out item has no severity", [bodyItem, { ...codeItem, severity: undefined }], closedSet(codeItem)],
  ["the closed item has a pending human decision", [bodyItem, { ...codeItem, pendingHumanDecision: true }], closedSet(codeItem)],
  ["the operator closed every item of a mixed list", [bodyItem, codeItem], closedSet(bodyItem, codeItem)],
  ["a remaining PR-body item of a mixed list has a pending human decision", [{ ...bodyItem, pendingHumanDecision: true }, codeItem], closedSet(codeItem)],
]) {
  test(`4819: no body-only rerun when ${name}`, () => {
    assert.equal(superseded(findings, closed, current), null);
  });
}

test("4819: a fully decided list with only PR-body items and a changed body is still superseded", () => {
  const high = { ...bodyItem, severity: "high", failOpen: true };
  assert.equal(superseded([high], closedSet(high)), OLD_BODY);
});

test("4819: a mixed posted round retires the body-reading units and the units of the PR-body items, and keeps the unit of the closed code item", async () => {
  const findings = [{ ...bodyItem, angle: "coverage" }, codeItem];
  await withPostedRound("pre_approval_gate", findings, async ({ key, tmpRoot, prefix, dir, bodyReadingUnits, log }) => {
    const units = [...bodyReadingUnits, ...["coverage", "correctness"].map((angle) => ({ scope: `${prefix}-${angle}`, angles: [angle] }))];
    const args = { ...key, tmpRoot, currentPrBodySha256: NEW_BODY, bodyReadingUnits, units };
    // Without the decision the refusal of the earlier release stays.
    assert.match((await retireStaleRound(args)).refusal.recovery, /^operator: /);
    assert.equal(existsSync(log), true);
    const result = await retireStaleRound({ ...args, operatorClosed: closedSet(codeItem) });
    assert.deepEqual(result.bodyOnlyScopes, [`${prefix}-scope`, `${prefix}-coverage`]);
    assert.equal(existsSync(path.join(dir, "coverage.json")), false);
  });
});

// Two units: `coverage` reads no PR body and keeps its artifacts, `scope` reads it and reruns.
const unitsOf = (gate) => {
  const prefix = gate === "draft_gate" ? "draft-gate" : "pre-approval-gate";
  return { prefix, bodyReadingUnits: [{ scope: `${prefix}-scope`, angles: ["scope"] }] };
};

async function withPostedRound(gate, findings, fn, prBodySha256 = OLD_BODY) {
  const { prefix, bodyReadingUnits } = unitsOf(gate);
  const key = { ...KEY, gate };
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "stale-round-"));
  try {
    const dir = buildGateReviewsDir({ ...key, tmpRoot });
    await mkdir(dir, { recursive: true });
    for (const angle of ["coverage", "scope"]) {
      await writeFile(path.join(tmpRoot, `checkpoint-context-sentinel-${prefix}-${angle}-${HEAD}.json`), "{}");
      await writeFile(path.join(tmpRoot, `checkpoint-dispatch-prompt-${prefix}-${angle}-${HEAD}.json`), "{}");
      await writeFile(path.join(dir, `${angle}.json`), JSON.stringify({ angle, verdict: "clean", headSha: HEAD, findings: [] }));
    }
    const log = buildLogPath({ ...key, tmpRoot });
    await mkdir(path.dirname(log), { recursive: true });
    await writeFile(log, JSON.stringify({ repo: key.repo, pr: key.pr, gate, headSha: HEAD, verdict: "findings_present", prBodySha256, findings }));
    return await fn({ key, tmpRoot, log, prefix, dir, bodyReadingUnits });
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
}

for (const gate of ["pre_approval_gate", "draft_gate"]) {
  test(`${gate}: a posted round with only PR-body act items retires only its body-reading units when the body digest changed, keeping the ledger as a retained round`, async () => {
    await withPostedRound(gate, [bodyItem], async ({ key, tmpRoot, log, prefix, dir, bodyReadingUnits }) => {
      const result = await retireStaleRound({ ...key, tmpRoot, currentPrBodySha256: NEW_BODY, bodyReadingUnits });
      assert.equal(result.refusal, undefined);
      assert.equal(result.retiredRound.retired, 1);
      assert.deepEqual(result.bodyOnlyScopes, [`${prefix}-scope`]);
      assert.match(JSON.parse(await readFile(path.join(result.retiredRound.retirementDir, "retirement.json"), "utf8")).reason, /GATE-EXEC-BODY-ONLY-RERUN.*aaaaaaaaaaaa.*bbbbbbbbbbbb/);
      assert.equal(existsSync(log), false);
      assert.equal(existsSync(log.replace(/\.json$/, ".round-1.json")), true);
      // The body-reading unit's sentinel, dispatch record and artifact moved; the other unit keeps all three.
      assert.equal(existsSync(path.join(tmpRoot, `checkpoint-context-sentinel-${prefix}-scope-${HEAD}.json`)), false);
      assert.equal(existsSync(path.join(tmpRoot, `checkpoint-dispatch-prompt-${prefix}-scope-${HEAD}.json`)), false);
      assert.equal(existsSync(path.join(dir, "scope.json")), false);
      assert.equal(existsSync(path.join(tmpRoot, `checkpoint-context-sentinel-${prefix}-coverage-${HEAD}.json`)), true);
      assert.equal(existsSync(path.join(tmpRoot, `checkpoint-dispatch-prompt-${prefix}-coverage-${HEAD}.json`)), true);
      assert.equal(existsSync(path.join(dir, "coverage.json")), true);
    });
  });
}

test("a body-only retirement without the caller's body-reading units keeps the refusal", async () => {
  await withPostedRound("pre_approval_gate", [bodyItem], async ({ key, tmpRoot, log }) => {
    const result = await retireStaleRound({ ...key, tmpRoot, currentPrBodySha256: NEW_BODY });
    assert.match(result.refusal.recovery, /^operator: /);
    assert.equal(existsSync(log), true);
  });
});

test("a body-only retirement with zero body-reading units keeps the refusal and retires nothing (issue 3667)", async () => {
  const coverageItem = { ...bodyItem, angle: "coverage" };
  for (const findings of [[bodyItem], [bodyItem, coverageItem]]) {
    await withPostedRound("pre_approval_gate", findings, async ({ key, tmpRoot, log, prefix }) => {
      const units = [{ scope: `${prefix}-coverage`, angles: ["coverage"] }];
      const result = await retireStaleRound({ ...key, tmpRoot, currentPrBodySha256: NEW_BODY, bodyReadingUnits: [], units });
      assert.match(result.refusal.recovery, /^operator: /);
      assert.equal(existsSync(log), true);
    });
  }
});

test("a body-only retirement also retires each unit that holds an angle of an open PR-body act item and keeps the rest", async () => {
  // The delta suffix and the case differ from the unit's angle name.
  // `bodyItem`'s unit is in both lists and must be retired once.
  const findings = [bodyItem, { ...bodyItem, angle: "Coverage-delta-at-abc1234" }, { ...bodyItem, angle: "dry", judgeDisposition: "reject" }];
  await withPostedRound("pre_approval_gate", findings, async ({ key, tmpRoot, prefix, dir, bodyReadingUnits }) => {
    const sentinelOf = (scope) => path.join(tmpRoot, `checkpoint-context-sentinel-${prefix}-${scope}-${HEAD}.json`);
    const recordOf = (scope) => path.join(tmpRoot, `checkpoint-dispatch-prompt-${prefix}-${scope}-${HEAD}.json`);
    await writeFile(sentinelOf("dry"), "{}");
    await writeFile(recordOf("dry"), "{}");
    await writeFile(path.join(dir, "dry.json"), JSON.stringify({ angle: "dry", verdict: "clean", headSha: HEAD, findings: [] }));
    const units = [...bodyReadingUnits, ...["coverage", "dry"].map((angle) => ({ scope: `${prefix}-${angle}`, angles: [angle] }))];
    const result = await retireStaleRound({ ...key, tmpRoot, currentPrBodySha256: NEW_BODY, bodyReadingUnits, units });
    assert.deepEqual(result.bodyOnlyScopes, [`${prefix}-scope`, `${prefix}-coverage`]);
    assert.equal(existsSync(path.join(dir, "coverage.json")), false);
    assert.equal(existsSync(sentinelOf("coverage")), false);
    assert.equal(existsSync(recordOf("coverage")), false);
    for (const file of [sentinelOf("dry"), recordOf("dry"), path.join(dir, "dry.json")]) assert.equal(existsSync(file), true);
  });
});

test("with two verdict roots that each hold a superseded ledger, both ledgers become retained rounds", async () => {
  await withPostedRound("pre_approval_gate", [bodyItem], async ({ key, tmpRoot, log, bodyReadingUnits }) => {
    const otherRoot = await mkdtemp(path.join(os.tmpdir(), "stale-round-other-"));
    try {
      const otherLog = buildLogPath({ ...key, tmpRoot: otherRoot });
      await mkdir(path.dirname(otherLog), { recursive: true });
      await writeFile(otherLog, JSON.stringify({ repo: key.repo, pr: key.pr, gate: key.gate, headSha: HEAD, verdict: "findings_present", prBodySha256: OLD_BODY, findings: [bodyItem] }));
      const result = await retireStaleRound({ ...key, tmpRoot, verdictRoots: [tmpRoot, otherRoot], currentPrBodySha256: NEW_BODY, bodyReadingUnits });
      assert.equal(result.refusal, undefined);
      for (const ledger of [log, otherLog]) {
        assert.equal(existsSync(ledger), false);
        assert.equal(existsSync(ledger.replace(/\.json$/, ".round-1.json")), true);
      }
    } finally {
      await rm(otherRoot, { recursive: true, force: true });
    }
  });
});

test("one verdict root named as a relative and an absolute path claims its ledger once and still retires only the body-reading units", async () => {
  await withPostedRound("pre_approval_gate", [{ ...bodyItem, file: "README.md" }], async ({ key, tmpRoot, log, prefix, bodyReadingUnits }) => {
    const result = await retireStaleRound({ ...key, tmpRoot, verdictRoots: [tmpRoot, path.relative(process.cwd(), tmpRoot)], currentPrBodySha256: NEW_BODY, bodyReadingUnits });
    assert.equal(result.refusal, undefined);
    assert.deepEqual(result.bodyOnlyScopes, [`${prefix}-scope`]);
    assert.equal(existsSync(log.replace(/\.json$/, ".round-1.json")), true);
    assert.equal(existsSync(log.replace(/\.json$/, ".round-2.json")), false);
  });
});

test("a posted round with a non-PR-body open act item, no open act item, an unchanged, malformed or missing body digest still refuses with the operator recovery", async () => {
  const cases = [
    { findings: [bodyItem, codeItem], digest: NEW_BODY },
    { findings: [bodyItem], digest: OLD_BODY },
    { findings: [bodyItem], digest: undefined },
    // Every open item closed: the only PR-body item is not act-disposed, so nothing is open.
    { findings: [{ ...bodyItem, judgeDisposition: "reject" }], digest: NEW_BODY },
    { findings: [bodyItem], digest: "not-a-hex-digest" },
    // A fileless item, or one that is not remedyKind pr_body, is a code finding that a body edit cannot fix.
    { findings: [{ ...bodyItem, remedyKind: undefined }], digest: NEW_BODY },
    { findings: [{ ...bodyItem, remedyKind: undefined, file: null }], digest: NEW_BODY },
    { findings: [{ ...bodyItem, remedyKind: "code" }], digest: NEW_BODY },
  ];
  for (const { findings, digest } of cases) {
    await withPostedRound("pre_approval_gate", findings, async ({ key, tmpRoot, log, bodyReadingUnits }) => {
      const result = await retireStaleRound({ ...key, tmpRoot, currentPrBodySha256: digest, bodyReadingUnits });
      assert.match(result.refusal.recovery, /^operator: /);
      assert.equal(existsSync(log), true);
    });
  }
});

test("after the automatic retirement a second rebuild resumes without refusing", async () => {
  await withPostedRound("pre_approval_gate", [bodyItem], async ({ key, tmpRoot, bodyReadingUnits }) => {
    assert.equal((await retireStaleRound({ ...key, tmpRoot, currentPrBodySha256: NEW_BODY, bodyReadingUnits })).retiredRound.retired, 1);
    // The ledger is retained, so the second rebuild refuses nothing and retires the units the scoped retirement kept as an ordinary stale round.
    const again = await retireStaleRound({ ...key, tmpRoot, currentPrBodySha256: NEW_BODY, bodyReadingUnits });
    assert.equal(again.refusal, undefined);
    assert.equal(again.retiredRound.retired, 1);
  });
  // A crash after the ledger moved but before the sentinels did leaves a round with no live ledger; the next rebuild retires it without refusing.
  await withPostedRound("pre_approval_gate", [bodyItem], async ({ key, tmpRoot, log, bodyReadingUnits }) => {
    await rename(log, log.replace(/\.json$/, ".round-1.json"));
    const again = await retireStaleRound({ ...key, tmpRoot, currentPrBodySha256: NEW_BODY, bodyReadingUnits });
    assert.equal(again.refusal, undefined);
    assert.equal(again.retiredRound.retired, 2);
  });
});

test("a judge plan older than a sentinel of a newer fan-out is stale: the new round is left alone", async () => {
  await withStoppedRound(async (tmpRoot) => {
    const t = new Date(Date.now() + 60_000);
    await utimes(path.join(tmpRoot, SENTINEL_FILE), t, t);
    const result = await retireStaleRound({ ...KEY, tmpRoot, ...decided, specDecisionOnly: true });
    assert.deepEqual(result, { retiredRound: null });
    assert.equal(existsSync(path.join(tmpRoot, SENTINEL_FILE)), true);
  });
});

// Review thread PRRT_kwDOScHU786_37dn: runbook step 3 passes the carry set (--carried-angles from the stopped round's carry plan) on the judge-only rebuild.
// Without it the rebuild plans a different dispatch membership, rewrites the prior-dispositions read under the live sentinel and refuses before `rejudge` reaches stdout.
test("builder: a judge-only rebuild keeps the stopped round's membership, carry metadata and disposition read only with the carry set (--carried-angles)", async () => {
  await withLaneWorktree(async ({ repoRoot, head, key }) => {
    await writeFile(path.join(repoRoot, ".devloops"), "version: 1\ngates:\n  draft:\n    angles:\n      - name: pr-description\n        enabled: false\n      - name: holistic\n        enabled: false\n", "utf8");
    const { config, errors } = await loadDevLoopConfig({ repoRoot });
    assert.deepEqual(errors, []);
    const angles = ["scope", "coverage"];
    const carry = ["coverage"];
    // A closed prior round of this gate rejected one finding per angle, so the carry set decides which dispositions the read lists.
    const prevHead = "a".repeat(40);
    const prevLog = path.resolve(repoRoot, buildLogPath({ ...key, headSha: prevHead }));
    await mkdir(path.dirname(prevLog), { recursive: true });
    await writeFile(prevLog, JSON.stringify({ repo: key.repo, pr: key.pr, gate: key.gate, headSha: prevHead, verdict: "findings_present", findings: angles.map((angle) => ({ angle, severity: "low", summary: `prior ${angle} nit`, judgeDisposition: "reject" })) }), "utf8");
    // The caller's fan-out plan, as main() derives it from the --carried-angles flag.
    const build = (nonGoal, carried) => {
      const argv = ["--repo", key.repo, "--pr", "9", "--gate", key.gate, "--head-sha", head, "--angles", JSON.stringify(angles), "--acceptance-criteria", "#9", "--prefix-file", "prefix.md", "--issue-body", SPEC_BODY(nonGoal), ...(carried ? ["--carried-angles", JSON.stringify(carried)] : [])];
      const options = parseWriteGateContextCliArgs(argv);
      options.config = config;
      options.fanoutDispatch = resolveFanoutDispatch(config, "draft", angles, { carriedAngles: carried ?? null, singleWave: true });
      return writeGateContext(options, { repoRoot });
    };
    const first = await build("a", carry);
    const readOf = (result, kind) => result.artifact.requiredReads.find((r) => r.kind === kind);
    assert.deepEqual(first.artifact.fanout.preflight.carriedAngles, carry);
    const priorRead = readOf(first, "prior-dispositions");
    assert.equal(priorRead.entries, 1, "the carried angle contributes no disposition");
    // The stopped round: sentinel, record, finished artifact, ledger, plan and a spec-decision verdict.
    const guard = (prefixHash) => {
      const result = spawnSync("node", [GUARD, "--scope", BUILDER_SCOPE, "--prefix-hash", prefixHash], { cwd: repoRoot, encoding: "utf8", timeout: 30_000, env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined } });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    await leaveStoppedRound({ key, head, body: "a", guard, prefixHash: first.prefixHash });
    const sentinel = path.join(repoRoot, "tmp", `checkpoint-context-sentinel-${BUILDER_SCOPE}-${head}.json`);
    assert.equal(existsSync(sentinel), true);

    // The pre-7fd62d7e0 command form: the rebuild drops the carry set, so the disposition read changes under the live sentinel and the guard refuses before `rejudge` is reported.
    await assert.rejects(build("a, edited after the decision", null), /Refusing to rewrite required read\(s\)/);

    // The runbook form: --carried-angles keeps the plan, the carry metadata and the read bytes, and reports rejudge.
    const rebuilt = await build("a, edited after the decision", carry);
    assert.deepEqual(rebuilt.rejudge, { pinnedDigest: specDigestFromBody(SPEC_BODY("a")) });
    assert.equal(rebuilt.retiredRound, undefined);
    assert.deepEqual(rebuilt.artifact.fanout, first.artifact.fanout, "the dispatch membership of the stopped round");
    assert.deepEqual(rebuilt.artifact.fanout.preflight.carriedAngles, carry);
    assert.deepEqual(readOf(rebuilt, "prior-dispositions"), priorRead);
    assert.equal(existsSync(sentinel), true);
    assert.equal(existsSync(buildGateFaninLedgerPath(key)), true);
  });
});

// Gate round 2 (ac:5): under pr_body authority main() drops a carried body-reading angle on a PR body edit; the rejudge rebuild must still keep the stopped round's disposition read.
test("builder: a pr_body rejudge rebuild keeps the prior-dispositions read when the body edit drops a carried body-reading angle", async () => {
  await withLaneWorktree(async ({ repoRoot, head, key }) => {
    await writeFile(path.join(repoRoot, ".devloops"), "version: 1\ngates:\n  draft:\n    angles:\n      - name: pr-description\n        enabled: false\n      - name: holistic\n        enabled: false\n", "utf8");
    const { config, errors } = await loadDevLoopConfig({ repoRoot });
    assert.deepEqual(errors, []);
    const angles = ["scope", "coverage"];
    const carry = ["scope"];
    assert.equal(readsPrBody("scope", config), true, "the carried angle reads the PR body");
    const prevHead = "a".repeat(40);
    const prevLog = path.resolve(repoRoot, buildLogPath({ ...key, headSha: prevHead }));
    await mkdir(path.dirname(prevLog), { recursive: true });
    await writeFile(prevLog, JSON.stringify({ repo: key.repo, pr: key.pr, gate: key.gate, headSha: prevHead, verdict: "findings_present", findings: angles.map((angle) => ({ angle, severity: "low", summary: `prior ${angle} nit`, judgeDisposition: "reject" })) }), "utf8");
    // main(): resolvePrSpecContext, then the body-aware carry drop, then the fan-out plan over the adjusted carry set.
    // The first build has no baseline yet, so it keeps the carry set the way the stopped round did; the rebuild drops it.
    const build = async (prBody, drop) => {
      const options = await resolvePrSpecContext(parseWriteGateContextCliArgs(["--repo", key.repo, "--pr", "9", "--gate", key.gate, "--head-sha", head, "--angles", JSON.stringify(angles), "--acceptance-criteria", "#9", "--pr-body", prBody, "--carried-angles", JSON.stringify(carry)]));
      options.config = config;
      if (drop) options.carriedAngles = await dropBodyReadingCarriedAngles(options.carriedAngles, { repo: key.repo, pr: key.pr, gate: key.gate, headSha: head, tmpRoot: key.tmpRoot, prBodySha256: prBodySha256(prBody) }, { repoRoot, config });
      options.fanoutDispatch = resolveFanoutDispatch(config, "draft", angles, { carriedAngles: options.carriedAngles, singleWave: true });
      return writeGateContext(options, { repoRoot });
    };
    const oldPrBody = SPEC_BODY("pr body spec");
    const first = await build(oldPrBody);
    const readOf = (result, kind) => result.artifact.requiredReads.find((r) => r.kind === kind);
    const priorRead = readOf(first, "prior-dispositions");
    assert.equal(priorRead.entries, 1, "the carried angle contributes no disposition");
    const guard = (prefixHash) => {
      const result = spawnSync("node", [GUARD, "--scope", BUILDER_SCOPE, "--prefix-hash", prefixHash], { cwd: repoRoot, encoding: "utf8", timeout: 30_000, env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined } });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    await leaveStoppedRound({ key, head, body: "unused", guard, prefixHash: first.prefixHash, pinnedDigest: specDigestFromBody(oldPrBody, { prDescription: true }) });
    const sentinel = path.join(repoRoot, "tmp", `checkpoint-context-sentinel-${BUILDER_SCOPE}-${head}.json`);
    const rebuilt = await build(SPEC_BODY("pr body spec, edited after the decision"), true);
    assert.deepEqual(rebuilt.rejudge, { pinnedDigest: specDigestFromBody(oldPrBody, { prDescription: true }) });
    assert.equal(rebuilt.retiredRound, undefined);
    assert.deepEqual(readOf(rebuilt, "prior-dispositions"), priorRead);
    assert.equal(existsSync(sentinel), true);
    // A second rebuild at the same head, before the judge re-emission, starts from the same stopped carry set.
    const again = await build(SPEC_BODY("pr body spec, edited again after the decision"), true);
    assert.deepEqual(again.rejudge, { pinnedDigest: specDigestFromBody(oldPrBody, { prDescription: true }) });
    assert.deepEqual(readOf(again, "prior-dispositions"), priorRead);
  });
});

// ctx-body-only record: what retireStaleRound retires, names and refuses on a posted round of PR-body act items.
const treeOf = async (root) => (await readdir(root, { recursive: true, withFileTypes: true }))
  .filter((entry) => entry.isFile()).map((entry) => path.relative(root, path.join(entry.parentPath, entry.name))).sort();

async function recordRow({ gate = "pre_approval_gate", findings = [bodyItem], args = () => ({}), arrange = async () => {} }) {
  return withPostedRound(gate, findings, async (ctx) => {
    const { key, tmpRoot, bodyReadingUnits } = ctx;
    await arrange(ctx);
    const text = (value) => value.split(tmpRoot).join("<tmp>");
    const before = await treeOf(tmpRoot);
    const result = await retireStaleRound({ ...key, tmpRoot, currentPrBodySha256: NEW_BODY, bodyReadingUnits, ...args(ctx) });
    const after = await treeOf(tmpRoot);
    const dir = result.retiredRound?.retirementDir;
    return {
      ...(result.refusal ? { error: text(result.refusal.error), recovery: text(result.refusal.recovery) } : {}),
      ...(result.bodyOnlyScopes === undefined ? {} : { scopes: result.bodyOnlyScopes }),
      ...(dir ? { retired: result.retiredRound.retired, reason: JSON.parse(await readFile(path.join(dir, "retirement.json"), "utf8")).reason } : {}),
      gone: before.filter((file) => !after.includes(file)),
    };
  });
}

const RECORD_ROWS = {
  "draft_gate, only PR-body items": { gate: "draft_gate" },
  "pre_approval_gate, only PR-body items": {},
  "mixed list, code item closed by the operator": { findings: [bodyItem, codeItem], args: () => ({ operatorClosed: closedSet(codeItem) }) },
  "whole round": { args: () => ({ wholeRound: true, bodyReadingUnits: null }) },
  "no body-reading units": { args: () => ({ bodyReadingUnits: [] }) },
  "unchanged digest": { args: () => ({ currentPrBodySha256: OLD_BODY }) },
  "open code item": { findings: [bodyItem, codeItem] },
  "live reviewer": { arrange: async ({ dir }) => rm(path.join(dir, "scope.json")) },
};

for (const [name, setup] of Object.entries(RECORD_ROWS)) {
  test(`body-only record, retirement: ${name}`, async () => {
    assert.deepEqual(await recordRow(setup), RECORD_EXPECTED[name]);
  });
}

// tmp/ without write permission stops the move after the ledger and the findings file: the sentinel rename fails.
// `allMoved`: every planned file is then at its destination, as after a stop between the last rename and the last record write.
for (const allMoved of [false, true]) test(`body-only record, retirement: a retirement stopped between two files is completed by the next call${allMoved ? ", also when every planned file already moved" : ""}`, { skip: process.getuid?.() === 0 }, async () => {
  await withPostedRound("pre_approval_gate", [bodyItem], async ({ key, tmpRoot, prefix, dir, bodyReadingUnits }) => {
    const call = () => retireStaleRound({ ...key, tmpRoot, currentPrBodySha256: NEW_BODY, bodyReadingUnits });
    await mkdir(path.join(tmpRoot, "retired-gate-rounds", HEAD), { recursive: true });
    await chmod(tmpRoot, 0o555);
    try {
      await assert.rejects(call(), /partial retirement: 0\/1 sentinel\(s\).* 1\/1 findings file\(s\)/s);
    } finally {
      await chmod(tmpRoot, 0o755);
    }
    if (allMoved) {
      const round = path.join(tmpRoot, "retired-gate-rounds", HEAD, "round-1");
      for (const { from, to } of JSON.parse(await readFile(path.join(round, "retirement.json"), "utf8")).planned) if (existsSync(from)) await rename(from, to);
    }
    const result = await call();
    assert.equal(result.refusal, undefined);
    assert.deepEqual(result.bodyOnlyScopes, [`${prefix}-scope`]);
    assert.equal(result.retiredRound.retired, 1);
    assert.deepEqual((await treeOf(result.retiredRound.retirementDir)).filter((file) => file !== "retirement.json"), [
      `checkpoint-context-sentinel-${prefix}-scope-${HEAD}.json`,
      `checkpoint-dispatch-prompt-${prefix}-scope-${HEAD}.json`,
      "findings-artifacts/scope.json",
    ]);
    // The unit the body edit did not touch keeps all three files.
    for (const file of [path.join(tmpRoot, `checkpoint-context-sentinel-${prefix}-coverage-${HEAD}.json`), path.join(tmpRoot, `checkpoint-dispatch-prompt-${prefix}-coverage-${HEAD}.json`), path.join(dir, "coverage.json")]) assert.equal(existsSync(file), true);
  });
});

// The context rebuild's record names only the units with a sentinel, but also moves the artifact of a unit without one.
test("a resumed scoped retirement also returns a unit whose artifact moved without a sentinel", { skip: process.getuid?.() === 0 }, async () => {
  await withPostedRound("pre_approval_gate", [bodyItem], async ({ key, tmpRoot, log, prefix, dir, bodyReadingUnits }) => {
    await rm(log);
    await rm(path.join(tmpRoot, `checkpoint-context-sentinel-${prefix}-coverage-${HEAD}.json`));
    const units = [...bodyReadingUnits, { scope: `${prefix}-coverage`, angles: ["coverage"] }, { scope: `${prefix}-dry`, angles: ["dry"] }];
    await mkdir(path.join(tmpRoot, "retired-gate-rounds", HEAD), { recursive: true });
    await chmod(tmpRoot, 0o555);
    try {
      await assert.rejects(retireGateRound({ gate: key.gate, headSha: HEAD, reason: "test", scopes: [`${prefix}-scope`], findingsFiles: [path.join(dir, "scope.json"), path.join(dir, "coverage.json")], noFindingsArtifacts: true, tmpRoot }), /partial retirement/);
    } finally {
      await chmod(tmpRoot, 0o755);
    }
    const result = await retireStaleRound({ ...key, tmpRoot, units });
    assert.deepEqual(result.bodyOnlyScopes, [`${prefix}-scope`, `${prefix}-coverage`]);
  });
});

test("a resumed retirement leaves a file that changed since the plan, which a later round owns", async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "stale-round-resume-"));
  try {
    const scope = "draft-gate-scope";
    const sentinel = path.join(tmpRoot, `checkpoint-context-sentinel-${scope}-${HEAD}.json`);
    const record = path.join(tmpRoot, `checkpoint-dispatch-prompt-${scope}-${HEAD}.json`);
    for (const file of [sentinel, record]) await writeFile(file, "{}");
    // A missing findings file stops the retirement before the sentinel moves.
    await assert.rejects(retireGateRound({ gate: "draft_gate", headSha: HEAD, reason: "test", scopes: [scope], findingsFiles: [path.join(tmpRoot, "missing.json")], noFindingsArtifacts: true, tmpRoot }), /partial retirement/);
    await utimes(sentinel, new Date(0), new Date(0));
    const resumed = await resume(tmpRoot);
    assert.deepEqual([resumed.sentinels, resumed.dispatchPromptRecords], [[], [path.basename(record)]]);
    assert.equal(existsSync(sentinel), true);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

const resume = (tmpRoot) => resumeStoppedRetirement({ repo: KEY.repo, pr: KEY.pr, gate: "draft_gate", headSha: HEAD, roots: [tmpRoot] });

// A hand-written record of a retirement that stopped before its first rename.
async function stoppedRecord(tmpRoot, round, { name = `${round}.json`, to = name, scopes, planned } = {}) {
  const retirementDir = path.join(tmpRoot, "retired-gate-rounds", HEAD, round);
  await mkdir(retirementDir, { recursive: true });
  const from = path.join(tmpRoot, name);
  await mkdir(path.dirname(from), { recursive: true });
  await writeFile(from, "{}");
  const move = { kind: "sentinel", source: from, from, to: path.resolve(retirementDir, to), mtimeMs: (await stat(from)).mtimeMs };
  await writeFile(path.join(retirementDir, "retirement.json"), JSON.stringify({ gate: "draft_gate", headSha: HEAD, reason: "test", retiredAt: "2026-06-01T00:00:00.000Z", findingsDir: null, ...(scopes ? { scopes } : {}), partial: true, planned: planned ?? [move] }));
  return from;
}

async function withTmpRoot(fn) {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "stale-round-records-"));
  try {
    return await fn(tmpRoot);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
}

test("a resumed unscoped retirement makes the merged result unscoped, in either order", async () => {
  for (const order of [[["scope"], undefined], [undefined, ["scope"]]]) {
    await withTmpRoot(async (tmpRoot) => {
      for (const [index, scopes] of order.entries()) await stoppedRecord(tmpRoot, `round-${index + 1}`, { scopes });
      assert.equal((await resume(tmpRoot)).scopes, null);
    });
  }
});

test("a stopped record whose round continued or whose moves are malformed moves nothing", async () => {
  const rows = {
    "keyed emit plan newer than retiredAt": { arrange: async (tmpRoot) => {
      const plan = buildGateEmitPlanPath({ ...KEY, tmpRoot });
      await mkdir(path.dirname(plan), { recursive: true });
      await writeFile(plan, "{}");
    } },
    "a null move": { record: { planned: [null] } },
    "a destination outside the retirement directory": { record: { to: "../../../escaped.json" } },
  };
  for (const [name, { record, arrange }] of Object.entries(rows)) {
    await withTmpRoot(async (tmpRoot) => {
      const from = await stoppedRecord(tmpRoot, "round-1", record);
      await arrange?.(tmpRoot);
      assert.equal(await resume(tmpRoot), null, name);
      assert.equal(existsSync(from), true, name);
    });
  }
});

test("a resumed move that cannot be made names the record and an operator recovery", async () => {
  await withTmpRoot(async (tmpRoot) => {
    await stoppedRecord(tmpRoot, "round-1", { to: "missing-dir/file.json" });
    await assert.rejects(resume(tmpRoot), (error) => /round-1.*ENOENT/s.test(error.message) && error.recovery.startsWith("operator: "));
  });
});

test("a resumed retirement fails on an unreadable source instead of closing the record", { skip: process.getuid?.() === 0 }, async () => {
  await withTmpRoot(async (tmpRoot) => {
    await stoppedRecord(tmpRoot, "round-1", { name: "locked/file.json", to: "file.json" });
    await chmod(path.join(tmpRoot, "locked"), 0o000);
    try {
      await assert.rejects(resume(tmpRoot), /EACCES/);
    } finally {
      await chmod(path.join(tmpRoot, "locked"), 0o755);
    }
  });
});

test("a scoped resume keeps the posted-verdict refusal when a verdict stands at the head", async () => {
  await withPostedRound("pre_approval_gate", [codeItem], async ({ key, tmpRoot, bodyReadingUnits }) => {
    await stoppedRecord(tmpRoot, "round-1", { scopes: ["pre-approval-gate-scope"] });
    // The record belongs to the gate of the round.
    const file = path.join(tmpRoot, "retired-gate-rounds", HEAD, "round-1", "retirement.json");
    await writeFile(file, (await readFile(file, "utf8")).replace("draft_gate", "pre_approval_gate"));
    const result = await retireStaleRound({ ...key, tmpRoot, currentPrBodySha256: NEW_BODY, bodyReadingUnits });
    assert.match(result.refusal.error, /a verdict is already recorded/);
  });
});

const RECORD_REASON = "automatic: GATE-EXEC-BODY-ONLY-RERUN, every open act item the operator did not close is a PR-body item and the PR body changed (prBodySha256 aaaaaaaaaaaa to bbbbbbbbbbbb); the ledger is kept as a retained round";
const recordLedger = (gate) => `gate-findings/owner-repo/pr-7/${gate}-${HEAD}.json`;
const recordReviews = (gate) => `gate-reviews/owner-repo/pr-7/${gate}-${HEAD}`;
const recordFiles = (gate, scopes, artifacts) => {
  const { prefix } = unitsOf(gate);
  return [
    ...scopes.map((scope) => `checkpoint-context-sentinel-${prefix}-${scope}-${HEAD}.json`),
    ...scopes.map((scope) => `checkpoint-dispatch-prompt-${prefix}-${scope}-${HEAD}.json`),
    recordLedger(gate),
    ...artifacts.map((angle) => `${recordReviews(gate)}/${angle}.json`),
  ];
};
const recordScoped = (gate) => ({ scopes: [`${unitsOf(gate).prefix}-scope`], retired: 1, reason: RECORD_REASON, gone: recordFiles(gate, ["scope"], ["scope"]) });
const postedRefusal = {
  error: `GATE-EXEC-ROUND-RETIREMENT: refusing to retire the pre_approval_gate round at head ${HEAD}: a verdict is already recorded at <tmp>/${recordLedger("pre_approval_gate")}. A posted verdict is never retired automatically.`,
  recovery: `operator: confirm the verdict at <tmp>/${recordLedger("pre_approval_gate")} is superseded, then run \`dev-loops-run scripts/github/retire-gate-round.mjs --gate pre_approval_gate --head-sha ${HEAD} --reason 'operator confirmed the verdict at ${HEAD} is superseded' --tmp-root <tmp> --findings-dir <tmp>/${recordReviews("pre_approval_gate")}\``,
  gone: [],
};
const RECORD_EXPECTED = {
  "draft_gate, only PR-body items": recordScoped("draft_gate"),
  "pre_approval_gate, only PR-body items": recordScoped("pre_approval_gate"),
  "mixed list, code item closed by the operator": recordScoped("pre_approval_gate"),
  "whole round": { scopes: null, retired: 2, reason: RECORD_REASON, gone: recordFiles("pre_approval_gate", ["coverage", "scope"], ["coverage", "scope"]) },
  "no body-reading units": postedRefusal,
  "unchanged digest": postedRefusal,
  "open code item": postedRefusal,
  "live reviewer": {
    error: `GATE-EXEC-ROUND-RETIREMENT: refusing to retire the pre_approval_gate round at head ${HEAD}: 1 reviewer sentinel(s) have no findings artifact newer than them, so their reviewers may still be running (checkpoint-context-sentinel-pre-approval-gate-scope-${HEAD}.json). Retiring now would orphan them.`,
    recovery: `wait for the running reviewers to write their findings, then run emit-fanout-dispatch.mjs --pending (it drops the units whose artifacts are newer than the context and whose pull receipt verifies); for a crashed unit, run emit-fanout-dispatch.mjs --pending with --retry-crashed and the unit name; for a rebuilt briefing, operator: run \`dev-loops-run scripts/github/retire-gate-round.mjs --gate pre_approval_gate --head-sha ${HEAD} --reason 'operator confirmed the reviewers of ${HEAD} are no longer running' --tmp-root <tmp> --findings-dir <tmp>/${recordReviews("pre_approval_gate")}\``,
    gone: [],
  },
};
