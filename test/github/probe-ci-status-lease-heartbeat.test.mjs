import assert from "node:assert/strict";
import { test } from "bun:test";

import { resolveRunId } from "@dev-loops/core/loop/run-context";
import { watchCiStatus } from "../../scripts/github/probe-ci-status.mjs";
import { runIdFreeEnv, useGhBridge, withLaneRunContext } from "../_helpers.mjs";

function prView(headSha, checkNames = []) {
  return JSON.stringify({
    headRefOid: headSha,
    statusCheckRollup: checkNames.map((name) => ({ name })),
  });
}
function checkRuns(runs) {
  return JSON.stringify({ check_runs: runs });
}
function statuses(items) {
  return JSON.stringify({ statuses: items });
}

// gh runner that keeps CI pending for every poll so the watch runs its full budget
// (>=2 polls) and exercises the inter-poll heartbeat loop before timing out.
async function pendingRunChild(_command, args) {
  const argv = args.join(" ");
  const ok = (stdout) => ({ code: 0, stdout, stderr: "" });
  if (argv.startsWith("pr view")) return ok(prView("sha-a", ["build"]));
  if (argv.includes("check-runs")) return ok(checkRuns([{ status: "in_progress", conclusion: null, name: "build" }]));
  if (argv.includes("/status")) return ok(statuses([]));
  return { code: 97, stdout: "", stderr: `unexpected gh args: ${argv}\n` };
}

// Frozen clock advanced by delayImpl so the inter-poll heartbeat loop runs (the
// heartbeat only writes when time remains in the chunked delay) without sleeping.
function advancingClockDeps(env, extra = {}) {
  let nowMs = 1_000;
  return {
    env,
    ghCommand: "gh",
    runChild: useGhBridge(pendingRunChild),
    // Advance the clock by less than the chunk so remainingMs stays > 0 for at
    // least one iteration, guaranteeing the co-located heartbeat fires.
    delayImpl: async (ms) => { nowMs += Math.min(ms, 1_000); },
    now: () => nowMs,
    // Pinned off so the repo's own `.devloops` opt-in does not leak into these tests.
    headsNeverCheckless: false,
    ...extra,
  };
}

test("watchCiStatus heartbeats the runner-coordination lease during the inter-poll wait", async () => {
  let ownershipCalls = 0;
  const result = await watchCiStatus(
    { repo: "owner/repo", pr: 7, pollIntervalMs: 60_000, timeoutMs: 120_000 },
    advancingClockDeps(process.env, {
      ensureOwnershipImpl: async () => {
        ownershipCalls += 1;
        return { ok: true, status: "owner_confirmed" };
      },
    }),
  );
  assert.equal(result.status, "timeout");
  // Fails if the engine-level lease heartbeat is removed.
  assert.ok(ownershipCalls >= 1, `expected >= 1 lease heartbeat during the wait, got ${ownershipCalls}`);
});

test("watchCiStatus treats a rejecting lease heartbeat as non-fatal", async () => {
  const result = await watchCiStatus(
    { repo: "owner/repo", pr: 7, pollIntervalMs: 60_000, timeoutMs: 120_000 },
    advancingClockDeps(process.env, {
      ensureOwnershipImpl: async () => { throw new Error("lease boom"); },
    }),
  );
  // The watch still returns its normal terminal result despite the failure.
  assert.equal(result.status, "timeout");
  assert.equal(result.settled, false);
});

test("watchCiStatus heartbeats under the run id from the run-context file with no env var (issue 3224)", async () => {
  await withLaneRunContext(async ({ runId }) => {
    const calls = [];
    await watchCiStatus(
      { repo: "owner/repo", pr: 7, pollIntervalMs: 60_000, timeoutMs: 120_000 },
      advancingClockDeps(runIdFreeEnv(process.env), {
        ensureOwnershipImpl: async (args) => { calls.push(resolveRunId(args.env, { cwd: args.cwd })); return { ok: true }; },
      }),
    );
    assert.ok(calls.length >= 1);
    assert.ok(calls.every((resolved) => resolved === runId));
  });
});
