// One artifact state per row, and the answer each of the three callers gives to "is this unit delivered".
import assert from "node:assert/strict";
import { mkdir, readFile, realpath, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "bun:test";
import { pullReceiptPath, templateReceiptPath } from "../../scripts/github/_work-order-protocol.mts";
import { main as emitMain } from "../../scripts/github/emit-fanout-dispatch.mts";
import { consolidateGateFanin } from "../../scripts/loop/consolidate-fanin.mts";
import { waitForUnits } from "../../scripts/loop/wait-for-gate-units.mts";
import { runInProcess, withTempDir } from "../_helpers.mjs";

const HEAD = "c".repeat(40);
const GATE = "review";
const ARGS = ["--repo", "o/r", "--pr", "7", "--gate", GATE, "--head-sha", HEAD];
const writeJson = async (file, value) => { await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, JSON.stringify(value)); };

// A real emission of one unit, then the receipts and the result of `state` on top of it.
async function seedState(root, { receipt = {}, template = true, result = {}, resultMtime, listed }) {
  const unit = { name: "coverage", angles: ["coverage"] };
  const dir = path.join(root, "tmp", "gate-context", "o-r", "pr-7");
  const context = (pendingGroups) => writeJson(path.join(dir, `${GATE}-${HEAD}.json`), { fanout: { groups: [unit], pendingGroups } });
  await context(listed ? [unit] : []);
  await writeFile(path.join(dir, `${GATE}-${HEAD}.briefing-prefix.txt`), "## Invariant prefix\nrepo: o/r\nhead: c\n");
  await writeFile(path.join(dir, `${GATE}-${HEAD}.briefing-volatile.txt`), "# volatile tail\n");
  const emitted = await runInProcess(() => emitMain(ARGS), { cwd: root });
  assert.equal(emitted.status, 0, emitted.stderr || emitted.stdout);
  const planPath = path.join(dir, `${GATE}-${HEAD}.emit-plan.json`);
  const [planned] = JSON.parse(await readFile(planPath, "utf8")).units;
  const { workOrderRef, workOrderDigest, executionIdentity } = planned;
  const tmpRoot = path.join(root, "tmp");
  const pulledAt = new Date(Date.now() - 60_000);
  const receipts = [
    ...(receipt === null ? [] : [pullReceiptPath(tmpRoot, workOrderRef, executionIdentity)]),
    ...(receipt !== null && template ? [templateReceiptPath(tmpRoot, workOrderRef, executionIdentity)] : []),
  ];
  for (const file of receipts) {
    await writeJson(file, { role: "review", workOrderRef, workOrderDigest, executionIdentity, templateDigest: "sha256:template", ...receipt });
    await utimes(file, pulledAt, pulledAt);
  }
  const [resultPath] = planned.workOrder.outputRefs;
  if (result !== null) {
    await writeJson(resultPath, { angle: "coverage", verdict: "clean", findings: [], headSha: HEAD, executionIdentity, ...result });
    if (resultMtime !== undefined) await utimes(resultPath, resultMtime, resultMtime);
  }
  return { tmpRoot, planPath, findingsDir: path.dirname(resultPath) };
}

const withState = (state, listed, fn) => withTempDir(async (dir) => {
  const root = await realpath(dir);
  return fn(root, await seedState(root, { ...state, listed }));
}, { prefix: "dev-loops-unit-delivery-" });

const askWait = (state) => withState(state, false, async (root, { tmpRoot, planPath }) => {
  const answer = await waitForUnits({ emitPlan: planPath, tmpRoot, receiptTmpRoot: tmpRoot, timeoutMs: 0, cwd: root });
  return answer.outcome === "all_done" ? "done" : answer.missing[0].state;
});

const FANIN_ANSWERS = [
  [/incomplete delivery evidence for unit \S+: (\w+)/, (match) => match[1]],
  [/interrupted reviewer/, () => "interrupted"],
  [/was not stamped by it/, () => "not_stamped"],
  [/contains no \*\.json findings/, () => "no_artifacts"],
  [/blocked/, () => "blocked"],
];
const askFanin = (state) => withState(state, false, async (root, { tmpRoot, planPath, findingsDir }) => {
  await mkdir(findingsDir, { recursive: true });
  try {
    await consolidateGateFanin({ findingsDir, emitPlan: planPath, gate: GATE, headSha: HEAD, tmpRoot, receiptTmpRoot: tmpRoot, repoRoot: root });
    return "accepted";
  } catch (error) {
    for (const [pattern, answer] of FANIN_ANSWERS) {
      const match = error.message.match(pattern);
      if (match) return answer(match);
    }
    throw error;
  }
});

// `listed` tells whether the rebuilt context still lists the unit in pendingGroups.
const askEmitter = (state, listed) => withState(state, listed, async (root) => {
  const emitted = await runInProcess(() => emitMain([...ARGS, "--pending"]), { cwd: root });
  if (emitted.status === 0) return "dispatch";
  assert.match(emitted.stdout, /every pending unit already finished/, emitted.stderr || emitted.stdout);
  return "finished";
});

const rows = [
  // state, artifacts, wait, fan-in, emitter (unit listed), emitter (unit not listed)
  ["delivered", {}, "done", "accepted", "finished", "finished"],
  ["no pull receipt", { receipt: null }, "not_started", "receipt_missing", "dispatch", "dispatch"],
  ["receipt of another digest", { receipt: { workOrderDigest: "sha256:other" } }, "running", "digest_mismatch", "dispatch", "dispatch"],
  ["no template receipt", { template: false }, "running", "template_receipt_missing", "dispatch", "dispatch"],
  ["no result", { result: null }, "running", "no_artifacts", "dispatch", "dispatch"],
  ["result older than the pull", { resultMtime: new Date(0) }, "running", "interrupted", "dispatch", "dispatch"],
  ["result of another execution", { result: { executionIdentity: "r0-u9" } }, "running", "not_stamped", "dispatch", "dispatch"],
  ["result without a stamp", { result: { executionIdentity: undefined } }, "running", "not_stamped", "dispatch", "dispatch"],
  ["blocked result without a stamp", { result: { verdict: "blocked", executionIdentity: undefined } }, "done", "blocked", "dispatch", "dispatch"],
];

for (const [name, state, wait, fanin, listed, unlisted] of rows) {
  test(`unit delivery, ${name}: wait, fan-in and emitter keep their answers`, async () => {
    assert.deepEqual(
      { wait: await askWait(state), fanin: await askFanin(state), listed: await askEmitter(state, true), unlisted: await askEmitter(state, false) },
      { wait, fanin, listed, unlisted },
    );
  });
}
