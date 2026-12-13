import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runChild } from "@dev-loops/core/cli/primitives";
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
    assert.deepEqual(parseDecisionWatch(watch), target);
    assert.throws(() => parseDecisionWatch("example/project,1,merge,short,missing,owner"), /full head and base SHA/i);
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

  it("polls again with default timings and only passes accepted comments to the verifier", async () => {
    let time = 0;
    const user = { login: target.owner, type: "User" };
    const ordinary = { user, body: "Looks good" };
    const accepted = { user, body: "Simulated accepted evidence" };
    const checks = [];
    const refs = [];
    const result = await watchSignedDecision(target, {
      now: () => time,
      delayImpl: async (ms) => { time += ms; },
      readImpl: async (args) => {
        if (args[0] === "pr") {
          refs.push(time);
          return facts;
        }
        if (args.at(-1) === "repos/example/project/pulls/1/reviews?per_page=100") {
          return [[{ user, state: "COMMENTED", commit_id: headSha, submitted_at: "2026-01-01T00:00:00Z" }]];
        }
        assert.equal(args.at(-1), "repos/example/project/issues/1/comments?per_page=100");
        return time ? [[ordinary], [accepted]] : [[ordinary]];
      },
      filterComments: ({ comments, currentHeadSha, currentPatchId }) => {
        assert.equal(currentHeadSha, headSha);
        assert.equal(currentPatchId, patchId);
        assert.deepEqual(comments, time ? [ordinary, accepted] : [ordinary]);
        return { comments: comments.filter((item) => item === accepted), refusals: [], codexRecovery: "Retry" };
      },
      verifyApproval: ({ approvedBy, reviews, comments }) => {
        assert.equal(approvedBy, target.owner);
        assert.equal(reviews.length, 1);
        checks.push(comments);
        return { satisfied: comments.length > 0 };
      },
    });
    assert.deepEqual(result, { status: "observed" });
    assert.deepEqual(checks, [[], [{ ...user, body: accepted.body }]]);
    assert.deepEqual(refs, [0, 10_000, 10_000]);
  });

  it("detects an external merge and refreshes the independent second lane after a base move", async () => {
    const first = fixture([facts, { ...facts, state: "MERGED" }], [{ satisfied: false }], 45_000);
    const second = fixture([{ ...facts, baseRefOid: newBase }], [true]);
    assert.deepEqual(await watchSignedDecision(target, { ...first, timeoutMs: undefined, pollIntervalMs: undefined }), { status: "completed", state: "MERGED" });
    assert.deepEqual(await watchSignedDecision({ ...target, pr: 2 }, second), { status: "stale", headSha, baseSha: newBase });
    assert.deepEqual(first.reads, [1]);
    assert.deepEqual(second.reads, []);
  });

  it("recognizes an externally readied draft after restart", async () => {
    const runtime = fixture([facts]);
    assert.deepEqual(await watchSignedDecision({ ...target, operation: "ready", patchId: null }, runtime), { status: "completed", state: "READY" });
    assert.deepEqual(runtime.reads, []);
  });

  it("stops a closed target and bounds an unanswered wait", async () => {
    const closed = await watchSignedDecision(target, fixture([{ ...facts, state: "CLOSED" }]));
    assert.equal(closed.status, "blocked");
    assert.equal(closed.reason, "The PR is closed.");
    assert.match(closed.recovery, /stop waiting.*startup if the PR reopens/i);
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
    const root = await mkdtemp(path.join(os.tmpdir(), "dev-loops-watch-child-"));
    const id = "01a15519-285b-74b3-8f36-01e51619bba3";
    const directory = path.join(root, "sessions/2026/10/19");
    let reads = 0;
    try {
      await mkdir(directory, { recursive: true });
      await writeFile(path.join(directory, `rollout-child-${id}.jsonl`), JSON.stringify({
        type: "session_meta", payload: { id, parent_thread_id: "parent", source: {
          subagent: { thread_spawn: { parent_thread_id: "parent", depth: 1, agent_path: null, agent_role: null } },
        } },
      }) + "\n");
      const runtime = {
        env: { CODEX_HOME: root, CODEX_THREAD_ID: id },
        runHandoffImpl: () => { throw new Error("The observation ran the ordinary handoff."); },
        ensureOwnershipImpl: async () => ({ ok: true }),
        recordWatchClaimImpl: async ({ runId, head, waitKind }) => {
          assert.equal(runId, `codex-thread-${id}`);
          assert.equal(waitKind, "approval");
          return { ok: true, watch: { head, waitKind, updatedAt: new Date().toISOString() } };
        },
        runChild: async () => {
          reads++;
          return { code: 0, stdout: JSON.stringify({ state: "MERGED" }) };
        },
      };
      for (const otherTarget of [{ repo, pr: 2 }, { repo: "example/other", pr: 1 }]) {
        await assert.rejects(() => runWatchCycle({ ...options, ...otherTarget }, runtime), /handoff belongs to example\/project#1/i);
      }
      const refused = await runWatchCycle(options, {
        ...runtime,
        recordWatchClaimImpl: async () => ({ ok: false, error: "ownership_lost", message: "Another runner owns the watch." }),
      });
      assert.equal(refused.approval.status, "blocked");
      assert.equal(refused.watcherExclusivity.reason, "ownership_lost");
      assert.equal(reads, 0);
      const result = await runWatchCycle(options, runtime);
      assert.deepEqual(result, { ok: true, repo, pr: 1, approval: { status: "completed", state: "MERGED" } });
      for (const env of [{ CLAUDECODE: "1" }, {}, { GITHUB_ACTIONS: "true" }]) {
        await assert.rejects(() => runWatchCycle(options, { ...runtime, env }), /for Codex sessions/);
      }
      assert.equal(reads, 1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("discards a late completed, stale or observed result at the same deadline", async () => {
    for (const lateFacts of [{ state: "MERGED" }, { ...facts, baseRefOid: newBase }, facts]) {
      let time = 0;
      let refsReads = 0;
      const result = await watchSignedDecision(target, {
        now: () => time, timeoutMs: 20,
        readImpl: async (_args, { remainingMs }) => {
          assert.equal(remainingMs(), 20);
          if (++refsReads === 1 && lateFacts === facts) return facts;
          time = 20;
          return lateFacts;
        },
        readDecision: async () => ({ satisfied: true }),
      });
      assert.equal(result.status, "timeout");
    }
  });

  it("fails an expired child deadline before attempting to execute a command", async () => {
    await assert.rejects(
      () => runChild("unused-watch-fixture-command", [], {}, undefined, { remainingMs: () => 0 }),
      { code: "GH_TIMEOUT" },
    );
  });
});
