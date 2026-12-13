import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  buildDecisionHandoff,
  parseDecisionWatch,
  watchSignedDecision,
} from "../../scripts/github/_signed-decision-handoff.mjs";
import { parseWatchCycleCliArgs, runWatchCycle } from "../../scripts/loop/run-watch-cycle.mjs";

const repo = "example/project";
const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
const patchId = "c".repeat(40);
const newBase = "d".repeat(40);
const target = { repo, pr: 1, headSha, baseSha, patchId, owner: "owner", operation: "merge" };
const facts = { state: "OPEN", headRefOid: headSha, baseRefOid: baseSha, isDraft: false };

function fixture(prFacts, decisions = [], timeoutMs = 20) {
  let time = 0;
  const reads = [];
  return {
    reads,
    now: () => time,
    delayImpl: async (ms) => { time += ms; },
    timeoutMs,
    pollIntervalMs: 10,
    readImpl: async (_args, options) => {
      assert.equal(options?.timeoutMs, timeoutMs - time);
      return prFacts.shift();
    },
    readDecision: async (item) => {
      reads.push(item.pr);
      return decisions.shift();
    },
  };
}

describe("signed decision handoff", () => {
  it("explains the unsupported policy-ready request and never asks for merge consent", () => {
    const result = buildDecisionHandoff({ ...target, operation: "ready", patchId: null, sizeClass: "escalate", recovery: "Reader could not load signing trust." });
    assert.match(result.text, /https:\/\/github\.com\/example\/project\/pull\/1/);
    assert.match(result.text, /standing authorization/i);
    assert.match(result.text, /mark ready/i);
    assert.match(result.text, new RegExp(headSha));
    assert.match(result.text, /escalate/);
    assert.match(result.text, /Reader could not load signing trust/);
    assert.match(result.text, /ready-specific/);
    assert.doesNotMatch(result.text, /Approve merge|Patch ID/);
  });

  it("renders a separate post-ready handoff bound to the current head, patch and live base", () => {
    const result = buildDecisionHandoff({ ...target, sizeClass: "ok", mergeClass: "escalated", recovery: "A verified alternate is required." });
    assert.match(result.text, /fresh owner consent/i);
    assert.match(result.text, new RegExp(patchId));
    assert.match(result.text, /escalated/);
    assert.doesNotMatch(result.text, /Approve merge/);
    const { watch } = result;
    assert.deepEqual(parseDecisionWatch(watch), { operation: "merge", headSha, baseSha, owner: "owner", patchId });
    assert.throws(() => parseDecisionWatch("merge,short,missing,owner"), /full head and base SHA/i);
  });

  it("waits for the simulated consuming reader, then rechecks the refs", async () => {
    const runtime = fixture([facts, facts, facts, facts], [
      { satisfied: false, reason: "Unsigned GitHub comment." },
      { satisfied: false, reason: "No associated GitHub evidence." },
      { satisfied: true },
    ], 30);
    assert.deepEqual(await watchSignedDecision(target, runtime), { status: "observed" });
    assert.deepEqual(runtime.reads, [1, 1, 1]);
    const moved = fixture([facts, { ...facts, baseRefOid: newBase }], [{ satisfied: true }]);
    assert.deepEqual(await watchSignedDecision(target, moved), { status: "stale", headSha, baseSha: newBase });
  });

  it("detects an external merge and refreshes the independent second lane after a base move", async () => {
    const first = fixture([{ ...facts, state: "MERGED" }]);
    const second = fixture([{ ...facts, baseRefOid: newBase }], [true]);
    assert.deepEqual(await watchSignedDecision(target, first), { status: "completed", state: "MERGED" });
    assert.deepEqual(await watchSignedDecision({ ...target, pr: 2 }, second), { status: "stale", headSha, baseSha: newBase });
    assert.deepEqual(first.reads, []);
    assert.deepEqual(second.reads, []);
  });

  it("recognizes an externally readied draft after restart", async () => {
    const runtime = fixture([facts]);
    assert.deepEqual(await watchSignedDecision({ ...target, operation: "ready", patchId: null }, runtime), { status: "completed", state: "READY" });
    assert.deepEqual(runtime.reads, []);
  });

  it("stops a closed target and bounds an unanswered wait", async () => {
    assert.deepEqual(await watchSignedDecision(target, fixture([{ ...facts, state: "CLOSED" }])), { status: "blocked", reason: "The PR is closed." });
    const pending = fixture([facts, facts], [{ satisfied: false }, { satisfied: false, reason: "Signing trust unavailable." }]);
    const result = await watchSignedDecision(target, pending);
    assert.equal(result.status, "timeout");
    assert.match(result.reason, /accepted evidence.*owner/i);
    assert.match(result.reason, /Signing trust unavailable/);
    assert.match(result.recovery, /preflight/i);
    assert.deepEqual(pending.reads, [1, 1]);
  });

  it("re-enters a completed transition through the Codex watch-cycle without calling the ordinary handoff", async () => {
    const { watch } = buildDecisionHandoff(target);
    const options = parseWatchCycleCliArgs(["--repo", repo, "--pr", "1", "--approval-watch", watch]);
    let reads = 0;
    const runtime = {
      env: { CODEX_THREAD_ID: "watch-fixture" },
      runHandoffImpl: () => { throw new Error("The observation ran the ordinary handoff."); },
      runChild: async () => {
        reads++;
        return { code: 0, stdout: JSON.stringify({ state: "MERGED" }) };
      },
    };
    const result = await runWatchCycle(options, runtime);
    assert.deepEqual(result, { ok: true, repo, pr: 1, approval: { status: "completed", state: "MERGED" } });
    for (const env of [{ CLAUDECODE: "1" }, {}, { GITHUB_ACTIONS: "true" }]) {
      await assert.rejects(() => runWatchCycle(options, { ...runtime, env }), /for Codex sessions/);
    }
    assert.equal(reads, 1);
  });
});
