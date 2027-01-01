import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { claimRunnerOwnership } from "../../scripts/loop/_pr-runner-coordination.mts";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { writeGhStub as writeGhStubHelper } from "../_helpers.mjs";

import { resolveRunId } from "@dev-loops/core/loop/run-context";
import { watchCopilotReview } from "../../scripts/github/probe-copilot-review.mts";
import { runIdFreeEnv, withLaneRunContext } from "../_helpers.mjs";

function emptyActivityPayload() {
  return {
    data: {
      repository: {
        pullRequest: {
          reviewThreads: { nodes: [] },
          reviews: { nodes: [] },
          comments: { nodes: [] },
        },
      },
    },
  };
}

async function withGhStub(fn) {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-copilot-lease-hb-"));
  try {
    // Every poll returns the same empty activity, so the watch runs its full
    // budget and times out -> the inter-poll heartbeat loop runs on each poll.
    const { env } = await writeGhStubHelper(tempDir, [{ stdout: JSON.stringify(emptyActivityPayload()) + "\n" }], {
      repeatLastOnOverflow: true,
    });
    return await fn(env);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

// No real sleeping: a no-op delay that advances the injected clock by less than
// a heartbeat chunk, so the inter-poll loop always leaves remainingMs > 0 for at
// least one iteration and the co-located lease heartbeat fires.
function advancingClockDeps(env, extra = {}) {
  let nowMs = 1_000;
  return {
    env,
    ghCommand: "gh",
    delayImpl: async (ms) => { nowMs += Math.min(ms, 1_000); },
    now: () => nowMs,
    ...extra,
  };
}

test("watchCopilotReview heartbeats the runner-coordination lease during the inter-poll wait", async () => {
  await withGhStub(async (env) => {
    let ownershipCalls = 0;
    const result = await watchCopilotReview(
      { repo: "owner/repo", pr: 17, pollIntervalMs: 60_000, timeoutMs: 120_000 },
      advancingClockDeps(env, {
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
});

test("watchCopilotReview treats a rejecting lease heartbeat as non-fatal", async () => {
  await withGhStub(async (env) => {
    const result = await watchCopilotReview(
      { repo: "owner/repo", pr: 17, pollIntervalMs: 60_000, timeoutMs: 120_000 },
      advancingClockDeps(env, {
        ensureOwnershipImpl: async () => { throw new Error("lease boom"); },
      }),
    );
    // The watch still returns its normal terminal result despite the failure.
    assert.equal(result.status, "timeout");
  });
});

test("watchCopilotReview heartbeats under the run id from the run-context file with no env var (issue 3224)", async () => {
  await withLaneRunContext(async ({ runId }) => {
    await withGhStub(async (env) => {
      const calls = [];
      await watchCopilotReview(
        { repo: "owner/repo", pr: 17, pollIntervalMs: 60_000, timeoutMs: 120_000 },
        advancingClockDeps(runIdFreeEnv(env), {
          ensureOwnershipImpl: async (args) => { calls.push(resolveRunId(args.env, { cwd: args.cwd })); return { ok: true }; },
        }),
      );
      assert.ok(calls.length >= 1);
      assert.ok(calls.every((resolved) => resolved === runId));
    });
  });
});

test("watchCopilotReview of an owner with an expired claim stops before it renews the claim", async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "dev-loops-probe-expired-"));
  const previous = process.cwd();
  try {
    process.chdir(cwd);
    const claim = await claimRunnerOwnership({ repo: "owner/repo", pr: 17, runId: "lane", cwd, now: "2020-01-01T00:00:00.000Z" });
    const before = await readFile(claim.filePath, "utf8");
    let renewals = 0;
    await assert.rejects(
      watchCopilotReview(
        { repo: "owner/repo", pr: 17, pollIntervalMs: 60_000, timeoutMs: 120_000 },
        { env: { DEVLOOPS_RUN_ID: "lane" }, ensureOwnershipImpl: async () => { renewals += 1; } },
      ),
      (error) => /expired/.test(error.message) && / claim --repo owner\/repo --pr 17 --run-id lane$/.test(error.recovery),
    );
    assert.equal(renewals, 0);
    assert.equal(await readFile(claim.filePath, "utf8"), before);
  } finally {
    process.chdir(previous);
    await rm(cwd, { recursive: true, force: true });
  }
});
