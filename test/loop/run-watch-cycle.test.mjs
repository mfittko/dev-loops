import { afterAll, beforeAll, test } from "bun:test";
import { runIdFreeEnv, withLaneRunContext, runNode as runNodeHelper, writeJson as writeJsonHelper } from "../_helpers.mjs";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import {
  formatWatchCycleConcise,
  parseWatchCycleCliArgs,
  runWatchCycle as runWatchCycleAtCwd,
  watchWorkflowRun,
} from "../../scripts/loop/run-watch-cycle.mjs";
import { runHandoff } from "../../scripts/loop/copilot-pr-handoff.mjs";
import { EXTERNAL_HEALTHY_WAIT_TIMEOUT_POLICY } from "@dev-loops/core/loop/timeout-policy";

// Config-hermeticity (issue #2055): the integration tests that exercise the real
// runHandoff resolve the Copilot round cap from a fixture repoRoot mirroring the
// real .devloops with maxCopilotRounds pinned to 2, not the ambient .devloops
// (the fixture owns its cap for test isolation). Assertions are
// unchanged. runWatchCycle does not
// forward a repoRoot to runHandoff, so inject it through a runHandoffImpl wrapper.
let capFixtureRepoRoot = null;
// Issue 3224: the lease cwd defaults to an isolated checkout with no run-context file, so a lane
// worktree that holds `.pi/dev-loop-run-context.json` cannot change which run id these cycles resolve.
let isolatedCheckout = null;
const runWatchCycle = (options, deps = {}) => runWatchCycleAtCwd(options, { cwd: isolatedCheckout, ...deps });
beforeAll(async () => {
  isolatedCheckout = await mkdtemp(path.join(os.tmpdir(), "dev-loops-watch-cycle-checkout-"));
  await mkdir(path.join(isolatedCheckout, ".git"));
  capFixtureRepoRoot = await mkdtemp(path.join(os.tmpdir(), "dev-loops-watch-cycle-cap-fixture-"));
  const realDevloops = await readFile(path.resolve(".devloops"), "utf8");
  await writeFile(path.join(capFixtureRepoRoot, ".devloops"), realDevloops.replace(/maxCopilotRounds: *\d+/, "maxCopilotRounds: 2"), "utf8");
});
afterAll(async () => {
  if (capFixtureRepoRoot) await rm(capFixtureRepoRoot, { recursive: true, force: true });
  if (isolatedCheckout) await rm(isolatedCheckout, { recursive: true, force: true });
});
const capPinnedHandoff = (opts, ctx) => runHandoff(opts, { ...ctx, repoRoot: capFixtureRepoRoot });

// These cycles run in-process, so an omitted `env` defaults to `process.env`. Under a Pi
// async-subagent session that env carries the native pi-subagents >= 0.65 markers, which
// resolve to a synthesized run id and would engage the watcher-exclusivity lease gate — a
// different path than the single-runner harness these tests model. Pass a marker-free env
// explicitly instead of depending on the ambient one.
const SINGLE_RUNNER_ENV = runIdFreeEnv({ DEVLOOPS_RUN_ID: "" });

const EMPTY_THREADS = JSON.stringify({
  data: {
    repository: {
      pullRequest: {
        reviewThreads: { nodes: [] },
      },
    },
  },
});

function makeWatchCycleGhRunner({ requested = false, reviews = [], workflowRuns = [] } = {}) {
  let reviewRequested = requested;
  return async (_command, args) => {
    const has = (value) => args.includes(value);
    const contains = (value) => args.some((arg) => arg.includes(value));
    const success = (payload = "") => ({
      code: 0,
      stdout: typeof payload === "string" ? payload : `${JSON.stringify(payload)}\n`,
      stderr: "",
    });
    if (has("graphql")) return success(JSON.parse(EMPTY_THREADS));
    if (contains("requested_reviewers")) {
      if (has("POST")) {
        reviewRequested = true;
        return success({ requested_reviewers: [{ login: "copilot-pull-request-reviewer[bot]" }] });
      }
      return success({ users: reviewRequested ? [{ login: "Copilot" }] : [], teams: [] });
    }
    if (contains("/issues/17/comments") || contains("/pulls/17/reviews")) return success([]);
    if (contains("/commits/newsha/check-runs")) {
      return success({ check_runs: [{ status: "COMPLETED", conclusion: "SUCCESS", name: "ci" }] });
    }
    if (contains("/commits/newsha/status")) return success({ statuses: [] });
    if (args[0] === "pr" && args[1] === "view") {
      if (args.some((arg) => arg.includes("headRefName"))) {
        return success({ headRefName: "copilot/session-branch" });
      }
      return success({
        isDraft: false,
        state: "OPEN",
        number: 17,
        headRefOid: "newsha",
        reviews,
        statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS", name: "ci" }],
      });
    }
    if (args[0] === "run" && args[1] === "list") return success(workflowRuns);
    if (args[0] === "run" && args[1] === "watch") return success();
    return { code: 97, stdout: "", stderr: `unexpected gh args: ${args.join(" ")}\n` };
  };
}

test("watchWorkflowRun waits for close after a spawn error", async () => {
  const child = new EventEmitter();
  child.stderr = new PassThrough();
  child.kill = () => true;
  let settled = false;

  const result = watchWorkflowRun(
    { repo: "owner/repo", runId: 42 },
    {
      env: { DEV_LOOPS_GH_STUB: "1" },
      ghCommand: "gh",
      spawnImpl: () => child,
    },
  ).finally(() => {
    settled = true;
  });

  child.emit("error", new Error("spawn failed"));
  await Promise.resolve();
  assert.equal(settled, false);

  child.emit("close", -1);
  await assert.rejects(result, /spawn failed/);
  assert.equal(settled, true);
});

test("watchWorkflowRun terminates a timed-out child and waits for close", async () => {
  const child = new EventEmitter();
  child.stderr = new PassThrough();
  const killSignals = [];
  child.kill = (signal) => {
    killSignals.push(signal);
    return true;
  };
  let timeoutCallback;
  let settled = false;

  const result = watchWorkflowRun(
    { repo: "owner/repo", runId: 42, timeoutMs: 10 },
    {
      env: { DEV_LOOPS_GH_STUB: "1" },
      ghCommand: "gh",
      spawnImpl: () => child,
      setTimeoutImpl: (callback) => {
        timeoutCallback = callback;
        return 7;
      },
      clearTimeoutImpl: () => {},
    },
  ).finally(() => {
    settled = true;
  });

  timeoutCallback();
  await Promise.resolve();
  assert.deepEqual(killSignals, ["SIGTERM"]);
  assert.equal(settled, false);

  child.emit("close", null);
  assert.deepEqual(await result, { status: "timed_out" });
  assert.equal(settled, true);
});

test("parseWatchCycleCliArgs rejects --probe-only as a removed policy flag", () => {
  assert.throws(
    () => parseWatchCycleCliArgs(["--repo", "owner/repo", "--pr", "17", "--probe-only"]),
    /--probe-only has been removed/,
  );
});

test("runWatchCycle uses emitted non-zero watchArgs for normal async waiting", async () => {
  let watcherOptions;

  const result = await runWatchCycle(
    {
      repo: "owner/repo",
      pr: 17,
      forceRerequestReview: false,
      probeOnly: false,
    },
    {
      env: SINGLE_RUNNER_ENV,
      runHandoffImpl: async () => ({
        ok: true,
        action: "watch",
        state: "waiting_for_copilot_review",
        allowedTransitions: ["unresolved_feedback_present"],
        nextAction: "Wait for Copilot review via scripts/github/probe-copilot-review.mjs",
        snapshot: { repo: "owner/repo", pr: 17 },
        loopDisposition: "pending",
        terminal: false,
        requestWatchContract: {
          action: "watch",
          nextAction: "Wait for Copilot review via scripts/github/probe-copilot-review.mjs",
          requestStatus: "requested",
          routingState: "copilot_request_confirmed_waiting",
          watchEntryConfirmed: true,
          watchArgs: {
            repo: "owner/repo",
            pr: 17,
            pollIntervalMs: 60_000,
            timeoutMs: 1_800_000,
          },
        },
        watchArgs: {
          repo: "owner/repo",
          pr: 17,
          pollIntervalMs: 60_000,
          timeoutMs: 1_800_000,
        },
      }),
      watchCopilotReviewImpl: async (options) => {
        watcherOptions = options;
        return {
          ok: true,
          status: "timeout",
          repo: options.repo,
          pr: options.pr,
          attempts: 30,
          newComments: [],
          newReviews: [],
          newIssueComments: [],
        };
      },
    },
  );

  assert.equal(watcherOptions.timeoutMs, 1_800_000);
  assert.notEqual(watcherOptions.timeoutMs, 0);
  assert.equal(result.watchTimeoutPolicy.minimumTimeoutMs, 1_800_000);
  assert.equal(result.loopDisposition, "pending");
  assert.equal(result.cycleDisposition, "pending");
  assert.equal(result.terminal, false);
  assert.equal(result.watchStatus, "timeout");
  assert.equal(result.state, "waiting_for_copilot_review");
  assert.equal(result.requestWatchContract.routingState, "copilot_request_confirmed_waiting");
  assert.equal(result.contractTrace.waitStrategy.mode, "persistent_watch");
  assert.equal(result.contractTrace.waitStrategy.effectiveTimeoutMs, 1_800_000);
  assert.equal(result.contractTrace.waitStrategy.effectivePollIntervalMs, 60_000);
  assert.equal(result.contractTrace.orchestration.emittedWatchArgs.timeoutMs, 1_800_000);
  assert.equal(result.contractTrace.orchestration.effectiveWatchArgs.timeoutMs, 1_800_000);
  assert.equal(result.contractTrace.stateRefresh.boundaryKind, "post_watch_or_probe");
  assert.equal(result.contractTrace.stopReason.classification, "healthy_wait");
});

test("runWatchCycle rejects persistent watch budgets below the unattended external minimum", async () => {
  await assert.rejects(
    () => runWatchCycle(
      {
        repo: "owner/repo",
        pr: 17,
        forceRerequestReview: false,
        probeOnly: false,
      },
      {
        runHandoffImpl: async () => ({
          ok: true,
          action: "watch",
          state: "waiting_for_copilot_review",
          allowedTransitions: ["unresolved_feedback_present"],
          nextAction: "Wait for Copilot review via scripts/github/probe-copilot-review.mjs",
          snapshot: { repo: "owner/repo", pr: 17 },
          loopDisposition: "pending",
          terminal: false,
          watchArgs: {
            repo: "owner/repo",
            pr: 17,
            pollIntervalMs: 60_000,
            timeoutMs: 60_000,
          },
        }),
      },
    ),
    /requires at least 1800000 ms/i,
  );
});

test("runWatchCycle keeps shared loopDisposition and reports needs_followup in cycleDisposition when fresh Copilot activity appears", async () => {
  const result = await runWatchCycle(
    {
      repo: "owner/repo",
      pr: 17,
      forceRerequestReview: false,
      probeOnly: false,
    },
    {
      env: SINGLE_RUNNER_ENV,
      runHandoffImpl: async () => ({
        ok: true,
        action: "watch",
        state: "waiting_for_copilot_review",
        allowedTransitions: ["unresolved_feedback_present"],
        nextAction: "Wait for Copilot review via scripts/github/probe-copilot-review.mjs",
        snapshot: { repo: "owner/repo", pr: 17 },
        loopDisposition: "pending",
        terminal: false,
        watchArgs: {
          repo: "owner/repo",
          pr: 17,
          pollIntervalMs: 60_000,
          timeoutMs: 1_800_000,
        },
      }),
      watchCopilotReviewImpl: async (options) => ({
        ok: true,
        status: "changed",
        repo: options.repo,
        pr: options.pr,
        attempts: 3,
        newComments: [{ id: "comment-1" }],
        newReviews: [],
        newIssueComments: [],
      }),
    },
  );

  assert.equal(result.loopDisposition, "pending");
  assert.equal(result.cycleDisposition, "needs_followup");
  assert.equal(result.terminal, false);
  assert.equal(result.watchStatus, "changed");
  assert.equal(result.contractTrace.stopReason.classification, "routed_followup");
  assert.match(result.contractTrace.stopReason.reason, /Fresh watcher activity requires follow-up/i);
});

// #2437 item 4: no_review_pending means no further poll can turn up a Copilot
// review — it is a followup disposition like "changed", never the quiet
// "keep waiting" pending outcome that timeout/idle report.
test("runWatchCycle reports needs_followup in cycleDisposition when the watch returns no_review_pending", async () => {
  const result = await runWatchCycle(
    {
      repo: "owner/repo",
      pr: 17,
      forceRerequestReview: false,
      probeOnly: false,
    },
    {
      env: SINGLE_RUNNER_ENV,
      runHandoffImpl: async () => ({
        ok: true,
        action: "watch",
        state: "waiting_for_copilot_review",
        allowedTransitions: ["unresolved_feedback_present"],
        nextAction: "Wait for Copilot review via scripts/github/probe-copilot-review.mjs",
        snapshot: { repo: "owner/repo", pr: 17 },
        loopDisposition: "pending",
        terminal: false,
        watchArgs: {
          repo: "owner/repo",
          pr: 17,
          pollIntervalMs: 60_000,
          timeoutMs: 1_800_000,
        },
      }),
      watchCopilotReviewImpl: async (options) => ({
        ok: true,
        status: "no_review_pending",
        repo: options.repo,
        pr: options.pr,
        attempts: 1,
        newComments: [],
        newReviews: [],
        newIssueComments: [],
      }),
    },
  );

  assert.equal(result.loopDisposition, "pending");
  assert.equal(result.watchStatus, "no_review_pending");
  assert.equal(result.cycleDisposition, "needs_followup");
  assert.equal(result.terminal, false);
  assert.equal(result.contractTrace.stopReason.classification, "routed_followup");
});

test("runWatchCycle preserves unresolved_feedback loopDisposition for fix states without invoking the watcher", async () => {
  let watcherCalled = false;

  const result = await runWatchCycle(
    {
      repo: "owner/repo",
      pr: 17,
      forceRerequestReview: false,
      probeOnly: false,
    },
    {
      runHandoffImpl: async () => ({
        ok: true,
        action: "fix",
        state: "unresolved_feedback_present",
        allowedTransitions: ["already_fixed_needs_reply_resolve"],
        nextAction: "Address unresolved feedback",
        snapshot: { repo: "owner/repo", pr: 17 },
        loopDisposition: "unresolved_feedback",
        terminal: false,
      }),
      watchCopilotReviewImpl: async () => {
        watcherCalled = true;
        return { ok: true, status: "timeout", repo: "owner/repo", pr: 17, attempts: 1, newComments: [], newReviews: [], newIssueComments: [] };
      },
    },
  );

  assert.equal(watcherCalled, false);
  assert.equal(result.loopDisposition, "unresolved_feedback");
  assert.equal(result.cycleDisposition, "needs_followup");
  assert.equal(result.terminal, false);
  assert.equal(result.watchStatus, undefined);
});

test("runWatchCycle routes a waiting_for_ci boundary to the provider-agnostic CI watcher", async () => {
  let copilotWatcherCalled = false;
  let ciWatchArgs = null;

  const result = await runWatchCycle(
    { repo: "owner/repo", pr: 17 },
    {
      env: SINGLE_RUNNER_ENV,
      runHandoffImpl: async () => ({
        ok: true,
        action: "stop",
        state: "waiting_for_ci",
        allowedTransitions: ["ready_to_rerequest_review"],
        nextAction: "Wait for CI checks to complete or become available",
        snapshot: { repo: "owner/repo", pr: 17, ciStatus: "pending" },
        loopDisposition: "pending",
        terminal: false,
      }),
      watchCopilotReviewImpl: async () => {
        copilotWatcherCalled = true;
        return { ok: true, status: "timeout" };
      },
      watchCiStatusImpl: async (args) => {
        ciWatchArgs = args;
        return { ok: true, status: "failure", settled: true, ciStatus: "failure", failedChecks: [{ name: "circleci/build" }], headSha: "sha-a", attempts: 1 };
      },
    },
  );

  assert.equal(copilotWatcherCalled, false);
  assert.equal(ciWatchArgs.repo, "owner/repo");
  assert.equal(ciWatchArgs.pr, 17);
  // CI wait path uses the external-healthy-wait policy default (CI-specific
  // label only changes diagnostics; the effective budget is unchanged).
  assert.equal(ciWatchArgs.timeoutMs, 1_800_000);
  assert.equal(result.watchStatus, "failure");
  assert.equal(result.ciWatch.status, "failure");
  assert.deepEqual(result.ciWatch.failedChecks, [{ name: "circleci/build" }]);
  assert.equal(result.cycleDisposition, "needs_followup");
  assert.equal(result.terminal, false);
});

test("runWatchCycle keeps a pending CI watch boundary non-terminal", async () => {
  const result = await runWatchCycle(
    { repo: "owner/repo", pr: 17 },
    {
      env: SINGLE_RUNNER_ENV,
      runHandoffImpl: async () => ({
        ok: true,
        action: "stop",
        state: "waiting_for_ci",
        allowedTransitions: ["ready_to_rerequest_review"],
        nextAction: "Wait for CI checks to complete or become available",
        snapshot: { repo: "owner/repo", pr: 17, ciStatus: "pending" },
        loopDisposition: "pending",
        terminal: false,
      }),
      watchCiStatusImpl: async () => ({ ok: true, status: "timeout", settled: false, ciStatus: "pending", failedChecks: [], headSha: "sha-a", attempts: 3 }),
    },
  );

  assert.equal(result.watchStatus, "timeout");
  assert.equal(result.cycleDisposition, "pending");
  assert.equal(result.terminal, false);
  // A quiet CI-watch timeout is a HEALTHY_WAIT (mirrors the Copilot-watch
  // timeout), and the trace records the CI watcher helper + ciWatchArgs.
  assert.equal(result.contractTrace.stopReason.classification, "healthy_wait");
  assert.equal(result.contractTrace.waitStrategy.helper, "scripts/github/probe-ci-status.mjs");
  assert.equal(result.contractTrace.waitStrategy.mode, "persistent_watch");
  assert.equal(result.contractTrace.waitStrategy.effectiveTimeoutMs, 1_800_000);
  assert.equal(result.contractTrace.stateRefresh.observedStatus, "timeout");
  assert.equal(result.contractTrace.orchestration.ciWatchArgs.repo, "owner/repo");
  assert.equal(result.contractTrace.orchestration.ciWatchArgs.pr, 17);
  assert.equal(result.contractTrace.orchestration.effectiveWatchArgs.timeoutMs, 1_800_000);
});

test("runWatchCycle preserves done loopDisposition for stop states without invoking the watcher", async () => {
  let watcherCalled = false;

  const result = await runWatchCycle(
    {
      repo: "owner/repo",
      pr: 17,
      forceRerequestReview: false,
      probeOnly: false,
    },
    {
      runHandoffImpl: async () => ({
        ok: true,
        action: "stop",
        state: "done",
        allowedTransitions: [],
        nextAction: "Report completion",
        snapshot: { repo: "owner/repo", pr: 17 },
        loopDisposition: "done",
        terminal: true,
      }),
      watchCopilotReviewImpl: async () => {
        watcherCalled = true;
        return { ok: true, status: "timeout", repo: "owner/repo", pr: 17, attempts: 1, newComments: [], newReviews: [], newIssueComments: [] };
      },
    },
  );

  assert.equal(watcherCalled, false);
  assert.equal(result.loopDisposition, "done");
  assert.equal(result.cycleDisposition, "terminal");
  assert.equal(result.terminal, true);
  assert.equal(result.watchStatus, undefined);
  assert.equal(result.contractTrace.stopReason.classification, "terminal");
});

test("runWatchCycle preserves blocked classification for stop states without invoking the watcher", async () => {
  let watcherCalled = false;

  const result = await runWatchCycle(
    {
      repo: "owner/repo",
      pr: 17,
      forceRerequestReview: false,
      probeOnly: false,
    },
    {
      runHandoffImpl: async () => ({
        ok: true,
        action: "stop",
        state: "blocked_needs_user_decision",
        allowedTransitions: [],
        nextAction: "Stop for a human decision",
        snapshot: { repo: "owner/repo", pr: 17 },
        loopDisposition: "blocked",
        terminal: true,
      }),
      watchCopilotReviewImpl: async () => {
        watcherCalled = true;
        return { ok: true, status: "timeout", repo: "owner/repo", pr: 17, attempts: 1, newComments: [], newReviews: [], newIssueComments: [] };
      },
    },
  );

  assert.equal(watcherCalled, false);
  assert.equal(result.loopDisposition, "blocked");
  assert.equal(result.cycleDisposition, "terminal");
  assert.equal(result.terminal, true);
  assert.equal(result.contractTrace.stopReason.classification, "blocked");
});

test("runWatchCycle integration keeps initial request-review -> waiting_for_copilot_review non-terminal", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-watch-cycle-initial-request-"));
  let watcherOptions;

  try {
    const runChild = makeWatchCycleGhRunner();
    const env = runIdFreeEnv({ DEVLOOPS_RUN_ID: "" });

    const result = await runWatchCycle(
      {
        repo: "owner/repo",
        pr: 17,
        forceRerequestReview: false,
        probeOnly: false,
      },
      {
        env,
        runChild,
        runHandoffImpl: capPinnedHandoff,
        detectSessionActivity: false,
        watchCopilotReviewImpl: async (options) => {
          watcherOptions = options;
          return {
            ok: true,
            status: "timeout",
            repo: options.repo,
            pr: options.pr,
            attempts: 30,
            newComments: [],
            newReviews: [],
            newIssueComments: [],
          };
        },
      },
    );

    assert.equal(result.handoffAction, "watch");
    assert.equal(result.state, "waiting_for_copilot_review");
    assert.equal(result.reviewRequestStatus, "requested");
    assert.equal(result.loopDisposition, "pending");
    assert.equal(result.terminal, false);
    assert.equal(result.watchStatus, "timeout");
    assert.equal(watcherOptions.timeoutMs, 1_800_000);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("runWatchCycle integration keeps re-requested newer-head wait state non-terminal", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-watch-cycle-rerequest-"));
  let watcherOptions;

  try {
    const runChild = makeWatchCycleGhRunner({
      reviews: [{
        id: "r-1",
        author: { login: "copilot-pull-request-reviewer[bot]" },
        state: "COMMENTED",
        body: "### 🟡 Changes recommended\n\nfix it.",
        commit: { oid: "oldsha" },
      }],
    });
    const env = runIdFreeEnv({ DEVLOOPS_RUN_ID: "" });

    const result = await runWatchCycle(
      {
        repo: "owner/repo",
        pr: 17,
        forceRerequestReview: false,
        probeOnly: false,
      },
      {
        env,
        runChild,
        runHandoffImpl: capPinnedHandoff,
        detectSessionActivity: false,
        watchCopilotReviewImpl: async (options) => {
          watcherOptions = options;
          return {
            ok: true,
            status: "timeout",
            repo: options.repo,
            pr: options.pr,
            attempts: 30,
            newComments: [],
            newReviews: [],
            newIssueComments: [],
          };
        },
      },
    );

    assert.equal(result.handoffAction, "watch");
    assert.equal(result.state, "waiting_for_copilot_review");
    assert.equal(result.reviewRequestStatus, "requested");
    assert.equal(result.loopDisposition, "pending");
    assert.equal(result.terminal, false);
    assert.equal(result.watchStatus, "timeout");
    assert.equal(watcherOptions.timeoutMs, 1_800_000);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("runWatchCycle integration keeps checks non-blocking with active Copilot workflow run", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-watch-cycle-session-active-"));
  let watcherOptions;

  try {
    const env = runIdFreeEnv({ DEVLOOPS_RUN_ID: "" });
    const runChild = makeWatchCycleGhRunner({
      requested: true,
      workflowRuns: [{
        databaseId: 444,
        name: "Addressing comment on PR owner/repo#17",
        status: "in_progress",
        conclusion: "",
        createdAt: "2026-05-27T13:08:48Z",
      }],
    });

    const result = await runWatchCycle(
      { repo: "owner/repo", pr: 17 },
      {
        env,
        runChild,
        runHandoffImpl: capPinnedHandoff,
        detectSessionActivity: true,
        watchWorkflowRunImpl: async () => ({ status: "completed" }),
        watchCopilotReviewImpl: async (options) => {
          watcherOptions = options;
          return {
            ok: true,
            status: "idle",
            repo: options.repo,
            pr: options.pr,
            attempts: 1,
            newComments: [],
            newReviews: [],
            newIssueComments: [],
          };
        },
      },
    );

    assert.equal(result.handoffAction, "watch");
    assert.equal(result.sessionActivity.activity, "active");
    assert.equal(result.sessionActivity.runId, 444);
    assert.equal(result.watchStatus, "idle");
    assert.equal(watcherOptions.repo, "owner/repo");
    assert.equal(watcherOptions.pr, 17);
    assert.equal(watcherOptions.timeoutMs, 1_800_000);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
test("runWatchCycle integration bounds active Copilot workflow waits by the emitted watch budget", async () => {
  let receivedTimeoutMs = null;

  const result = await runWatchCycle(
    {
      repo: "owner/repo",
      pr: 17,
      forceRerequestReview: false,
      probeOnly: false,
    },
    {
      env: SINGLE_RUNNER_ENV,
      runHandoffImpl: async () => ({
        ok: true,
        action: "watch",
        state: "waiting_for_copilot_review",
        allowedTransitions: ["unresolved_feedback_present"],
        nextAction: "Wait for Copilot review via scripts/github/probe-copilot-review.mjs",
        snapshot: { repo: "owner/repo", pr: 17 },
        loopDisposition: "pending",
        terminal: false,
        watchArgs: {
          repo: "owner/repo",
          pr: 17,
          pollIntervalMs: 60_000,
          timeoutMs: 1_800_000,
        },
      }),
      detectSessionActivity: true,
      fetchPrHeadBranchImpl: async () => "copilot/session-branch",
      detectCopilotSessionActivityImpl: async () => ({
        ok: true,
        activity: "active",
        runId: 444,
        runName: "Addressing comment on PR owner/repo#17",
        runStatus: "in_progress",
        runConclusion: null,
        runCreatedAt: "2026-05-27T13:08:48Z",
        branch: "copilot/session-branch",
        confidence: "high",
      }),
      watchWorkflowRunImpl: async ({ timeoutMs }) => {
        receivedTimeoutMs = timeoutMs;
        return { status: "timed_out" };
      },
      watchCopilotReviewImpl: async (options) => ({
        ok: true,
        status: "idle",
        repo: options.repo,
        pr: options.pr,
        attempts: 1,
        newComments: [],
        newReviews: [],
        newIssueComments: [],
      }),
    },
  );

  assert.equal(receivedTimeoutMs, 1_800_000);
  assert.equal(result.sessionActivity.activity, "active");
  assert.equal(result.watchStatus, "idle");
  assert.equal(result.contractTrace.orchestration.workflowRunWatch.attempted, true);
  assert.equal(result.contractTrace.orchestration.workflowRunWatch.timeoutMs, 1_800_000);
  assert.equal(result.contractTrace.orchestration.workflowRunWatch.runId, 444);
  assert.equal(result.contractTrace.orchestration.workflowRunWatch.status, "timed_out");
});

test("runWatchCycle integration keeps the full persistent watch timeout after active Copilot workflow waits", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-watch-cycle-session-active-"));
  let watcherOptions;

  try {
    const env = runIdFreeEnv({ DEVLOOPS_RUN_ID: "" });
    const runChild = makeWatchCycleGhRunner({
      requested: true,
      workflowRuns: [{
        databaseId: 444,
        name: "Addressing comment on PR owner/repo#17",
        status: "in_progress",
        conclusion: "",
        createdAt: "2026-05-27T13:08:48Z",
      }],
    });

    const result = await runWatchCycle(
      {
        repo: "owner/repo",
        pr: 17,
        forceRerequestReview: false,
        probeOnly: false,
      },
      {
        env,
        runChild,
        runHandoffImpl: capPinnedHandoff,
        detectSessionActivity: true,
        watchWorkflowRunImpl: async () => ({ status: "completed" }),
        watchCopilotReviewImpl: async (options) => {
          watcherOptions = options;
          return {
            ok: true,
            status: "idle",
            repo: options.repo,
            pr: options.pr,
            attempts: 1,
            newComments: [],
            newReviews: [],
            newIssueComments: [],
          };
        },
      },
    );

    assert.equal(result.handoffAction, "watch");
    assert.equal(result.sessionActivity.activity, "active");
    assert.equal(watcherOptions.timeoutMs, 1_800_000);
    assert.equal(result.watchStatus, "idle");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("runWatchCycle stops with round cap clean fallback when maxCopilotRounds is exceeded with clean PR", async () => {
  let watcherCalled = false;

  const result = await runWatchCycle(
    {
      repo: "owner/repo",
      pr: 17,
      forceRerequestReview: false,
      probeOnly: false,
    },
    {
      runHandoffImpl: async () => ({
        ok: true,
        action: "stop",
        state: "round_cap_clean_fallback",
        allowedTransitions: [],
        nextAction: "Round cap reached with clean PR; continue to pre_approval_gate instead of re-requesting Copilot review",
        snapshot: {
          prExists: true,
          prNumber: 17,
          copilotReviewRoundCount: 5,
          unresolvedThreadCount: 0,
          ciStatus: "success",
        },
        loopDisposition: "done",
        terminal: true,
        roundCapCleanEligible: true,
      }),
      watchCopilotReviewImpl: async () => {
        watcherCalled = true;
        return { ok: true, status: "timeout" };
      },
    },
  );

  assert.equal(watcherCalled, false);
  assert.equal(result.handoffAction, "stop");
  assert.equal(result.state, "round_cap_clean_fallback");
  assert.equal(result.loopDisposition, "done");
  assert.equal(result.cycleDisposition, "terminal");
  assert.equal(result.terminal, true);
  assert.equal(result.roundCapCleanEligible, true);
});

test("runWatchCycle stops with round cap reached when maxCopilotRounds is exceeded with unresolved threads", async () => {
  let watcherCalled = false;

  const result = await runWatchCycle(
    {
      repo: "owner/repo",
      pr: 17,
      forceRerequestReview: false,
      probeOnly: false,
    },
    {
      runHandoffImpl: async () => ({
        ok: true,
        action: "stop",
        state: "round_cap_reached",
        allowedTransitions: [],
        nextAction: "Stop: Copilot review round limit reached with unresolved threads or failing CI",
        snapshot: {
          prExists: true,
          prNumber: 17,
          copilotReviewRoundCount: 5,
          unresolvedThreadCount: 3,
          ciStatus: "success",
        },
        loopDisposition: "blocked",
        terminal: true,
        roundCapCleanEligible: false,
      }),
      watchCopilotReviewImpl: async () => {
        watcherCalled = true;
        return { ok: true, status: "timeout" };
      },
    },
  );

  assert.equal(watcherCalled, false);
  assert.equal(result.handoffAction, "stop");
  assert.equal(result.state, "round_cap_reached");
  assert.equal(result.loopDisposition, "blocked");
  assert.equal(result.cycleDisposition, "terminal");
  assert.equal(result.terminal, true);
  assert.equal(result.roundCapCleanEligible, false);
});

test("run-watch-cycle parses --concise/--summary, --jq, --silent flags", () => {
  assert.equal(parseWatchCycleCliArgs(["--repo", "o/r", "--pr", "1", "--concise"]).concise, true);
  assert.equal(parseWatchCycleCliArgs(["--repo", "o/r", "--pr", "1", "--summary"]).concise, true);
  assert.equal(parseWatchCycleCliArgs(["--repo", "o/r", "--pr", "1", "--jq", ".state"]).jq, ".state");
  assert.equal(parseWatchCycleCliArgs(["--repo", "o/r", "--pr", "1", "--silent"]).silent, true);
  assert.equal(parseWatchCycleCliArgs(["--repo", "o/r", "--pr", "1", "-s"]).silent, true);
});

test("formatWatchCycleConcise surfaces loop state, rounds, threads, CI, round-cap, next action, and new bodies", () => {
  const text = formatWatchCycleConcise({
    ok: true,
    state: "waiting_for_copilot_review",
    handoffAction: "watch",
    roundCapCleanEligible: false,
    loopDisposition: "pending",
    cycleDisposition: "needs_followup",
    watchStatus: "changed",
    terminal: false,
    nextAction: "address feedback",
    snapshot: {
      prNumber: 17,
      copilotReviewRoundCount: 3,
      unresolvedThreadCount: 2,
      actionableThreadCount: 1,
      ciStatus: "pending",
    },
    watch: { newComments: [{ body: "line 12 still wrong" }], newReviews: [], newIssueComments: [] },
  });
  assert.match(text, /loop state:\s+waiting_for_copilot_review/);
  assert.match(text, /copilot rounds:\s+3/);
  assert.match(text, /unresolved threads:\s+2/);
  assert.match(text, /actionable threads:\s+1/);
  assert.match(text, /round-cap clean:\s+no/);
  assert.match(text, /CI status:\s+pending/);
  assert.match(text, /next action:\s+address feedback/);
  assert.match(text, /new Copilot comment bodies this round:/);
  assert.match(text, /line 12 still wrong/);
});

// --- watcher-exclusivity live enforcement gate (issue 2157) ---

const RUN_ID_ENV = { DEVLOOPS_RUN_ID: "run-1" };

function copilotWatchHandoffWithHead(head) {
  return async () => ({
    ok: true,
    action: "watch",
    state: "waiting_for_copilot_review",
    allowedTransitions: [],
    nextAction: "Wait for Copilot review via scripts/github/probe-copilot-review.mjs",
    snapshot: { repo: "owner/repo", pr: 17, ...(head === null ? {} : { currentHeadSha: head }) },
    loopDisposition: "pending",
    terminal: false,
    watchArgs: { repo: "owner/repo", pr: 17, pollIntervalMs: 60_000, timeoutMs: 1_800_000 },
  });
}

for (const invalidation of ["missing", "malformed"]) {
  test(`watcher-exclusivity refuses ${invalidation} Codex metadata after a valid watch`, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "watch-codex-"));
    try {
      const id = "01a15519-285b-74b3-8f36-01e51619bba3";
      const directory = path.join(root, "sessions/2026/10/19");
      await mkdir(directory, { recursive: true });
      const file = path.join(directory, `rollout-child-${id}.jsonl`);
      await writeFile(file, `${JSON.stringify({ type: "session_meta", payload: { id, parent_thread_id: "parent", source: {
        subagent: { thread_spawn: { parent_thread_id: "parent", depth: 1, agent_path: null, agent_role: null } },
      } } })}\n`);
      let claims = 0;
      let watches = 0;
      const context = {
        env: { CODEX_HOME: root, CODEX_THREAD_ID: id, DEVLOOPS_RUN_ID: "inherited" },
        runHandoffImpl: copilotWatchHandoffWithHead("abc123"),
        recordWatchClaimImpl: async ({ runId, head, waitKind }) => {
          claims++;
          assert.equal(runId, `codex-thread-${id}`);
          return { ok: true, watch: { head, waitKind, updatedAt: new Date().toISOString() } };
        },
        watchCopilotReviewImpl: async () => {
          watches++;
          return { ok: true, status: "idle", attempts: 1, newComments: [], newReviews: [], newIssueComments: [] };
        },
      };
      await runWatchCycle({ repo: "owner/repo", pr: 17 }, context);
      assert.equal(watches, 1);
      if (invalidation === "missing") await rm(file);
      else await writeFile(file, "invalid metadata\n");
      const result = await runWatchCycle({ repo: "owner/repo", pr: 17 }, context);
      assert.equal(watches, 1, "invalid context must never start a watcher without a lease");
      assert.equal(claims, 1, "invalid context must never claim with an inherited identity");
      assert.equal(result.watcherExclusivity.blocked, true);
      assert.equal(result.watcherExclusivity.reason, "unverified_codex_context");
    } finally { await rm(root, { recursive: true, force: true }); }
  });
}

test("watcher-exclusivity gate blocks the copilot watch when another run owns the boundary (no second observer)", async () => {
  let watcherCalled = false;
  const result = await runWatchCycle(
    { repo: "owner/repo", pr: 17 },
    {
      env: RUN_ID_ENV,
      runHandoffImpl: copilotWatchHandoffWithHead("abc123"),
      recordWatchClaimImpl: async () => ({ ok: false, error: "ownership_lost", message: "owned by run-2" }),
      watchCopilotReviewImpl: async () => {
        watcherCalled = true;
        return { ok: true, status: "changed", repo: "owner/repo", pr: 17, attempts: 1, newComments: [], newReviews: [], newIssueComments: [] };
      },
    },
  );
  assert.equal(watcherCalled, false, "no second watcher started while another run owns the boundary");
  assert.equal(result.watcherExclusivity.blocked, true);
  assert.equal(result.watcherExclusivity.reason, "ownership_lost");
  assert.equal(result.watcherExclusivity.waitKind, "copilot_review");
  assert.match(result.watcherExclusivity.prohibition, /prohibited under watcher exclusivity: start_watcher/);
  assert.equal(result.cycleDisposition, "pending");
  assert.equal(result.terminal, false);
  assert.deepEqual(result.watchTimeoutPolicy, EXTERNAL_HEALTHY_WAIT_TIMEOUT_POLICY, "a blocked exclusivity result still carries the healthy-wait timeout policy for coordinator escalation");
});

test("watcher-exclusivity gate blocks the copilot watch when the head is unresolved", async () => {
  let watcherCalled = false;
  const result = await runWatchCycle(
    { repo: "owner/repo", pr: 17 },
    {
      env: RUN_ID_ENV,
      runHandoffImpl: copilotWatchHandoffWithHead(null),
      recordWatchClaimImpl: async () => { throw new Error("must not record without a head"); },
      watchCopilotReviewImpl: async () => { watcherCalled = true; return { ok: true, status: "changed", newComments: [], newReviews: [], newIssueComments: [] }; },
    },
  );
  assert.equal(watcherCalled, false);
  assert.equal(result.watcherExclusivity.blocked, true);
  assert.equal(result.watcherExclusivity.reason, "missing_head");
});

test("watcher-exclusivity gate permits the copilot watch when this run owns the boundary and produces no false-advance transition marker", async () => {
  // copilot_review watch results carry no headSha, so a post-watch
  // current-head-validated transition would fall back to the pre-watch owned
  // head and fabricate a validated advance. The copilot path therefore only
  // enforces the pre-watch gate and never emits a watcherExclusivity marker.
  let recordedWaitKind = null;
  let watcherCalled = false;
  const result = await runWatchCycle(
    { repo: "owner/repo", pr: 17 },
    {
      env: RUN_ID_ENV,
      runHandoffImpl: copilotWatchHandoffWithHead("abc123"),
      recordWatchClaimImpl: async ({ head, waitKind }) => {
        recordedWaitKind = waitKind;
        return { ok: true, status: "watch_claim_recorded", watch: { head, waitKind, updatedAt: new Date().toISOString() } };
      },
      watchCopilotReviewImpl: async (options) => {
        watcherCalled = true;
        return { ok: true, status: "changed", repo: options.repo, pr: options.pr, attempts: 1, newComments: [{ id: "c1" }], newReviews: [], newIssueComments: [] };
      },
    },
  );
  assert.equal(recordedWaitKind, "copilot_review");
  assert.equal(watcherCalled, true, "the copilot watch ran once this run owned the boundary");
  assert.equal(result.watchStatus, "changed");
  assert.equal(result.watcherExclusivity ?? null, null, "no post-watch transition marker on the copilot path (no watcher-reported head to validate against)");
});

test("watcher-exclusivity claims under the run id from the run-context file with no env var (issue 3224)", async () => {
  await withLaneRunContext(async ({ runId }) => {
    const claimed = [];
    const result = await runWatchCycle(
      { repo: "owner/repo", pr: 17 },
      {
        env: {},
        cwd: process.cwd(),
        runHandoffImpl: copilotWatchHandoffWithHead("abc123"),
        ensureOwnershipImpl: async () => ({ ok: true }),
        recordWatchClaimImpl: async ({ runId: id, head, waitKind }) => {
          claimed.push(id);
          return { ok: true, status: "watch_claim_recorded", watch: { head, waitKind, updatedAt: new Date().toISOString() } };
        },
        watchCopilotReviewImpl: async () => ({ ok: true, status: "idle", attempts: 1, newComments: [], newReviews: [], newIssueComments: [] }),
      },
    );
    assert.deepEqual(claimed, [runId]);
    assert.equal(result.watcherExclusivity?.blocked ?? false, false);
  });
});

test("watcher-exclusivity CI settled success maps to the resolver's completed transition, carrying the watcher head", async () => {
  const result = await runWatchCycle(
    { repo: "owner/repo", pr: 17 },
    {
      env: RUN_ID_ENV,
      runHandoffImpl: async () => ({
        ok: true,
        action: "stop",
        state: "waiting_for_ci",
        allowedTransitions: [],
        nextAction: "Wait for CI",
        snapshot: { repo: "owner/repo", pr: 17, currentHeadSha: "abc123" },
        loopDisposition: "pending",
        terminal: false,
      }),
      recordWatchClaimImpl: async ({ head, waitKind }) => ({ ok: true, status: "watch_claim_recorded", watch: { head, waitKind, updatedAt: new Date().toISOString() } }),
      watchCiStatusImpl: async () => ({ ok: true, status: "success", settled: true, ciStatus: "success", failedChecks: [], headSha: "abc123", attempts: 3 }),
    },
  );
  assert.equal(result.watchStatus, "success");
  assert.equal(result.watcherExclusivity.blocked, false);
  assert.equal(result.watcherExclusivity.waitKind, "ci");
  assert.equal(result.watcherExclusivity.transitionStatus, "completed");
  assert.equal(result.watcherExclusivity.advancePhaseAuthorized, true);
});

test("watcher-exclusivity gate is a no-op with no async run id (single-runner harness)", async () => {
  let watcherCalled = false;
  const result = await runWatchCycle(
    { repo: "owner/repo", pr: 17 },
    {
      env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }),
      runHandoffImpl: copilotWatchHandoffWithHead("abc123"),
      recordWatchClaimImpl: async () => { throw new Error("must not record without a run id"); },
      watchCopilotReviewImpl: async (options) => { watcherCalled = true; return { ok: true, status: "idle", repo: options.repo, pr: options.pr, attempts: 1, newComments: [], newReviews: [], newIssueComments: [] }; },
    },
  );
  assert.equal(watcherCalled, true);
  assert.equal(result.watchStatus, "idle");
  assert.equal(result.watcherExclusivity ?? null, null, "no exclusivity marker when the gate did not engage");
});

// --- watcher-exclusivity: workflow_run boundary + head-divergence + CI failure ---

function sessionActiveWatchHandoff() {
  return {
    ok: true,
    action: "watch",
    state: "waiting_for_copilot_review",
    allowedTransitions: [],
    nextAction: "Wait for Copilot review via scripts/github/probe-copilot-review.mjs",
    snapshot: { repo: "owner/repo", pr: 17, currentHeadSha: "abc123" },
    loopDisposition: "pending",
    terminal: false,
    watchArgs: { repo: "owner/repo", pr: 17, pollIntervalMs: 60_000, timeoutMs: 1_800_000 },
  };
}

test("watcher-exclusivity gates the workflow_run boundary: a foreign owner blocks before the workflow watch starts", async () => {
  let workflowWatchCalled = false;
  const result = await runWatchCycle(
    { repo: "owner/repo", pr: 17 },
    {
      env: RUN_ID_ENV,
      detectSessionActivity: true,
      runHandoffImpl: async () => sessionActiveWatchHandoff(),
      fetchPrHeadBranchImpl: async () => "feature-branch",
      detectCopilotSessionActivityImpl: async () => ({ activity: "active", runId: 4242 }),
      recordWatchClaimImpl: async ({ waitKind }) => ({ ok: false, error: "ownership_lost", message: `owned by run-2 (${waitKind})` }),
      watchWorkflowRunImpl: async () => { workflowWatchCalled = true; return { status: "completed" }; },
      ensureOwnershipImpl: async () => ({ ok: true, status: "owner_confirmed" }),
      watchCopilotReviewImpl: async () => { throw new Error("copilot watch must not start after a workflow_run block"); },
    },
  );
  assert.equal(workflowWatchCalled, false, "no workflow_run watcher started while another run owns the boundary");
  assert.equal(result.watcherExclusivity.blocked, true);
  assert.equal(result.watcherExclusivity.waitKind, "workflow_run");
  assert.match(result.watcherExclusivity.prohibition, /prohibited under watcher exclusivity: start_watcher/);
});

test("watcher-exclusivity permits the workflow_run boundary when this run owns it", async () => {
  let workflowWatchCalled = false;
  const recordedKinds = [];
  const result = await runWatchCycle(
    { repo: "owner/repo", pr: 17 },
    {
      env: RUN_ID_ENV,
      detectSessionActivity: true,
      runHandoffImpl: async () => sessionActiveWatchHandoff(),
      fetchPrHeadBranchImpl: async () => "feature-branch",
      detectCopilotSessionActivityImpl: async () => ({ activity: "active", runId: 4242 }),
      recordWatchClaimImpl: async ({ head, waitKind }) => {
        recordedKinds.push(waitKind);
        return { ok: true, status: "watch_claim_recorded", watch: { head, waitKind, updatedAt: new Date().toISOString() } };
      },
      watchWorkflowRunImpl: async () => { workflowWatchCalled = true; return { status: "completed" }; },
      ensureOwnershipImpl: async () => ({ ok: true, status: "owner_confirmed" }),
      watchCopilotReviewImpl: async (options) => ({ ok: true, status: "idle", repo: options.repo, pr: options.pr, attempts: 1, newComments: [], newReviews: [], newIssueComments: [] }),
    },
  );
  assert.equal(workflowWatchCalled, true, "workflow_run watcher started once this run owns the boundary");
  assert.ok(recordedKinds.includes("workflow_run"), "the workflow_run boundary was claimed before its watch");
  assert.equal(result.watchStatus, "idle");
});

test("watcher-exclusivity blocks phase advance when the watcher-reported head diverges from the owned boundary head (re-baseline)", async () => {
  const result = await runWatchCycle(
    { repo: "owner/repo", pr: 17 },
    {
      env: RUN_ID_ENV,
      runHandoffImpl: async () => ({
        ok: true,
        action: "stop",
        state: "waiting_for_ci",
        allowedTransitions: [],
        nextAction: "Wait for CI",
        snapshot: { repo: "owner/repo", pr: 17, currentHeadSha: "abc123" },
        loopDisposition: "pending",
        terminal: false,
      }),
      recordWatchClaimImpl: async ({ head, waitKind }) => ({ ok: true, status: "watch_claim_recorded", watch: { head, waitKind, updatedAt: new Date().toISOString() } }),
      // A fresh push landed during the wait: the watcher reports a DIFFERENT head.
      watchCiStatusImpl: async () => ({ ok: true, status: "success", settled: true, ciStatus: "success", failedChecks: [], headSha: "def456", attempts: 3 }),
    },
  );
  assert.equal(result.watcherExclusivity.transitionStatus, "completed");
  assert.equal(result.watcherExclusivity.head, "def456");
  assert.equal(result.watcherExclusivity.advancePhaseAuthorized, false, "a head divergence re-baselines instead of advancing");
  assert.equal(result.watcherExclusivity.blocked, true, "a blocked resolver verdict must surface as blocked:true on the transition marker");
});

test("watcher-exclusivity CI settled FAILURE also maps to the resolver's completed transition", async () => {
  const result = await runWatchCycle(
    { repo: "owner/repo", pr: 17 },
    {
      env: RUN_ID_ENV,
      runHandoffImpl: async () => ({
        ok: true,
        action: "stop",
        state: "waiting_for_ci",
        allowedTransitions: [],
        nextAction: "Wait for CI",
        snapshot: { repo: "owner/repo", pr: 17, currentHeadSha: "abc123" },
        loopDisposition: "pending",
        terminal: false,
      }),
      recordWatchClaimImpl: async ({ head, waitKind }) => ({ ok: true, status: "watch_claim_recorded", watch: { head, waitKind, updatedAt: new Date().toISOString() } }),
      watchCiStatusImpl: async () => ({ ok: true, status: "failure", settled: true, ciStatus: "failure", failedChecks: [{ name: "build" }], headSha: "abc123", attempts: 3 }),
    },
  );
  assert.equal(result.watchStatus, "failure");
  assert.equal(result.watcherExclusivity.transitionStatus, "completed");
  assert.equal(result.watcherExclusivity.advancePhaseAuthorized, true);
});

test("watcher-exclusivity CI settled:true with a non-terminal status never authorizes a completed transition (fail-closed)", async () => {
  const result = await runWatchCycle(
    { repo: "owner/repo", pr: 17 },
    {
      env: RUN_ID_ENV,
      runHandoffImpl: async () => ({
        ok: true,
        action: "stop",
        state: "waiting_for_ci",
        allowedTransitions: [],
        nextAction: "Wait for CI",
        snapshot: { repo: "owner/repo", pr: 17, currentHeadSha: "abc123" },
        loopDisposition: "pending",
        terminal: false,
      }),
      recordWatchClaimImpl: async ({ head, waitKind }) => ({ ok: true, status: "watch_claim_recorded", watch: { head, waitKind, updatedAt: new Date().toISOString() } }),
      // Malformed observation: settled:true but a non-terminal status.
      watchCiStatusImpl: async () => ({ ok: true, status: "pending", settled: true, ciStatus: "pending", failedChecks: [], headSha: "abc123", attempts: 3 }),
    },
  );
  assert.equal(result.watchStatus, "pending");
  assert.equal(result.watcherExclusivity ?? null, null, "no completed transition marker for a malformed settled:true/status:pending observation");
});

test("watcher-exclusivity CI result with ok:false never authorizes a completed transition even when status/settled look terminal (fail-closed)", async () => {
  const result = await runWatchCycle(
    { repo: "owner/repo", pr: 17 },
    {
      env: RUN_ID_ENV,
      runHandoffImpl: async () => ({
        ok: true,
        action: "stop",
        state: "waiting_for_ci",
        allowedTransitions: [],
        nextAction: "Wait for CI",
        snapshot: { repo: "owner/repo", pr: 17, currentHeadSha: "abc123" },
        loopDisposition: "pending",
        terminal: false,
      }),
      recordWatchClaimImpl: async ({ head, waitKind }) => ({ ok: true, status: "watch_claim_recorded", watch: { head, waitKind, updatedAt: new Date().toISOString() } }),
      // Malformed/failure observation: ok:false but status/settled look terminal.
      watchCiStatusImpl: async () => ({ ok: false, status: "success", settled: true, ciStatus: "success", failedChecks: [], headSha: "abc123", attempts: 3 }),
    },
  );
  assert.equal(result.watcherExclusivity ?? null, null, "no completed transition marker when the watcher result is not ok, regardless of status/settled");
});

test("watcher-exclusivity post-watch re-gate blocks the transition when this run's lease is lost during the wait (CI)", async () => {
  let calls = 0;
  const result = await runWatchCycle(
    { repo: "owner/repo", pr: 17 },
    {
      env: RUN_ID_ENV,
      runHandoffImpl: async () => ({
        ok: true,
        action: "stop",
        state: "waiting_for_ci",
        allowedTransitions: [],
        nextAction: "Wait for CI",
        snapshot: { repo: "owner/repo", pr: 17, currentHeadSha: "abc123" },
        loopDisposition: "pending",
        terminal: false,
      }),
      recordWatchClaimImpl: async ({ head, waitKind }) => {
        calls += 1;
        if (calls === 1) {
          return { ok: true, status: "watch_claim_recorded", watch: { head, waitKind, updatedAt: new Date().toISOString() } };
        }
        return { ok: false, error: "ownership_lost", message: "owned by run-2" };
      },
      watchCiStatusImpl: async () => ({ ok: true, status: "success", settled: true, ciStatus: "success", failedChecks: [], headSha: "abc123", attempts: 3 }),
    },
  );
  assert.equal(calls, 2, "expected a pre-watch and a post-watch exclusivity gate call");
  assert.equal(result.watcherExclusivity.blocked, true);
  assert.equal(result.watcherExclusivity.advancePhaseAuthorized, false, "a lease lost during the wait must never authorize a phase advance");
});

test("watcher-exclusivity copilot path has no post-watch re-gate (only the pre-watch gate enforces this boundary)", async () => {
  // Slice b1 scope: the copilot_review boundary is gated pre-watch only (see
  // AC 3, which restricts the current-head-validated post-watch transition to
  // CI). A lease lost mid-wait on this path is not detected here; continuous
  // exclusivity enforcement across the wait is tracked for slice b2.
  let calls = 0;
  const result = await runWatchCycle(
    { repo: "owner/repo", pr: 17 },
    {
      env: RUN_ID_ENV,
      runHandoffImpl: copilotWatchHandoffWithHead("abc123"),
      recordWatchClaimImpl: async ({ head, waitKind }) => {
        calls += 1;
        return { ok: true, status: "watch_claim_recorded", watch: { head, waitKind, updatedAt: new Date().toISOString() } };
      },
      watchCopilotReviewImpl: async (options) => ({ ok: true, status: "changed", repo: options.repo, pr: options.pr, attempts: 1, newComments: [{ id: "c1" }], newReviews: [], newIssueComments: [] }),
    },
  );
  assert.equal(calls, 1, "only the pre-watch exclusivity gate call happens on the copilot path");
  assert.equal(result.watcherExclusivity ?? null, null, "no post-watch transition marker is produced on the copilot path");
});

test("execution-record telemetry (issue 2157 slice b2): a real watch_cycle record is attached, sourced from the cycle's own owner/disposition", async () => {
  const headSha = "a".repeat(40);
  const result = await runWatchCycle(
    { repo: "owner/repo", pr: 17 },
    {
      env: RUN_ID_ENV,
      runHandoffImpl: copilotWatchHandoffWithHead(headSha),
      recordWatchClaimImpl: async ({ head, waitKind }) => ({ ok: true, status: "watch_claim_recorded", watch: { head, waitKind, updatedAt: new Date().toISOString() } }),
      watchCopilotReviewImpl: async (options) => ({ ok: true, status: "timeout", repo: options.repo, pr: options.pr, attempts: 1, newComments: [], newReviews: [], newIssueComments: [] }),
    },
  );
  assert.equal(result.executionRecord.role, "watch_cycle");
  assert.equal(result.executionRecord.headSha, headSha);
  assert.equal(result.executionRecord.unitId, "run-1");
  assert.equal(result.executionRecord.waitOwner, "run-1");
  assert.equal(result.executionRecord.outcome, result.cycleDisposition);
  assert.equal(result.executionRecord.metrics.turns, 0);
  assert.equal(result.executionRecord.providerTokens.input.available, false);
  assert.match(result.executionRecord.providerTokens.input.reason, /performs no model turn/);
});

test("execution-record telemetry is skipped, not thrown, when the cycle has no usable head (never breaks the cycle)", async () => {
  const result = await runWatchCycle(
    { repo: "owner/repo", pr: 17 },
    { env: RUN_ID_ENV, runHandoffImpl: copilotWatchHandoffWithHead(null) },
  );
  assert.equal(result.executionRecord, undefined);
});

test("execution-record telemetry: toolCalls counts the real gh/network calls the cycle issues, never a hardcoded zero", async () => {
  const headSha = "b".repeat(40);
  const result = await runWatchCycle(
    { repo: "owner/repo", pr: 17 },
    {
      env: RUN_ID_ENV,
      runChild: async () => ({ code: 0, stdout: "{}", stderr: "" }),
      runHandoffImpl: async (options, ctx) => {
        await ctx.runChild("gh", ["pr", "view"], ctx.env);
        await ctx.runChild("gh", ["pr", "view", "--json", "headRefOid"], ctx.env);
        return copilotWatchHandoffWithHead(headSha)();
      },
      recordWatchClaimImpl: async ({ head, waitKind }) => ({ ok: true, status: "watch_claim_recorded", watch: { head, waitKind, updatedAt: new Date().toISOString() } }),
      watchCopilotReviewImpl: async (options) => ({ ok: true, status: "timeout", repo: options.repo, pr: options.pr, attempts: 1, newComments: [], newReviews: [], newIssueComments: [] }),
    },
  );
  assert.equal(result.executionRecord.metrics.toolCalls, 2, "toolCalls must reflect the gh calls actually issued via the shared runChild seam, never a hardcoded zero");
  assert.equal(typeof result.executionRecord.metrics.localToolTimeMs, "number");
  assert.ok(result.executionRecord.metrics.localToolTimeMs >= 0);
});

test("execution-record telemetry: toolCalls counts the workflow-run watcher's `gh run watch` spawn on the session-activity branch, not just the runChild seam", async () => {
  // Round-2 Copilot finding: watchWorkflowRun spawns `gh run watch` directly
  // (it needs a persistent streaming child with timeout-triggered SIGTERM,
  // which the buffered runChild seam cannot provide), so it must be counted
  // through its own spawnImpl seam. This exercises the real watchWorkflowRun
  // (not a watchWorkflowRunImpl stub) to prove the spawn itself is counted.
  const headSha = "d".repeat(40);
  const spawnCalls = [];
  const spawnImpl = (...args) => {
    spawnCalls.push(args);
    const child = new EventEmitter();
    child.stderr = new PassThrough();
    child.kill = () => true;
    // Resolve the watch on the next microtask, after watchWorkflowRun has
    // synchronously attached its "close" listener within this same call.
    queueMicrotask(() => child.emit("close", 0));
    return child;
  };

  const result = await runWatchCycle(
    { repo: "owner/repo", pr: 17 },
    {
      env: RUN_ID_ENV,
      runHandoffImpl: copilotWatchHandoffWithHead(headSha),
      detectSessionActivity: true,
      spawnImpl,
      fetchPrHeadBranchImpl: async () => "copilot/session-branch",
      detectCopilotSessionActivityImpl: async () => ({
        ok: true,
        activity: "active",
        runId: 444,
        runName: "Addressing comment on PR owner/repo#17",
        runStatus: "in_progress",
        runConclusion: null,
        runCreatedAt: "2026-05-27T13:08:48Z",
        branch: "copilot/session-branch",
        confidence: "high",
      }),
      recordWatchClaimImpl: async ({ head, waitKind }) => ({ ok: true, status: "watch_claim_recorded", watch: { head, waitKind, updatedAt: new Date().toISOString() } }),
      watchCopilotReviewImpl: async (options) => ({ ok: true, status: "timeout", repo: options.repo, pr: options.pr, attempts: 1, newComments: [], newReviews: [], newIssueComments: [] }),
    },
  );

  assert.equal(spawnCalls.length, 1, "the real watchWorkflowRun must have spawned `gh run watch` exactly once");
  assert.equal(spawnCalls[0][1][0], "run", "the counted spawn must be the `gh run watch` call, not some other process");
  assert.equal(spawnCalls[0][1][1], "watch");
  assert.equal(
    result.executionRecord.metrics.toolCalls,
    1,
    "toolCalls must include the workflow-run watcher's gh run watch spawn, not under-count it to zero",
  );
});

test("execution-record telemetry: a blocked CI gate attaches a record whose outcome matches the final pending disposition, not the initial terminal guess", async () => {
  const headSha = "c".repeat(40);
  const result = await runWatchCycle(
    { repo: "owner/repo", pr: 17 },
    {
      env: RUN_ID_ENV,
      runHandoffImpl: async () => ({
        ok: true,
        action: "stop",
        state: "waiting_for_ci",
        allowedTransitions: [],
        nextAction: "Wait for CI",
        snapshot: { repo: "owner/repo", pr: 17, currentHeadSha: headSha },
        loopDisposition: "pending",
        terminal: false,
      }),
      recordWatchClaimImpl: async () => ({ ok: false, error: "ownership_lost", message: "owned by run-2" }),
      watchCiStatusImpl: async () => { throw new Error("must not start a second CI watcher while another run owns the boundary"); },
    },
  );
  assert.equal(result.cycleDisposition, "pending");
  assert.equal(
    result.executionRecord.outcome,
    "pending",
    "the record's outcome must reflect the FINAL disposition (pending) set by the exclusivity block, not the initial terminal guess made before the gate resolved",
  );
  assert.equal(result.executionRecord.outcome, result.cycleDisposition);
});

test("execution-record telemetry: toolCalls counts each gh call of the real Copilot watch", async () => {
  const gh = makeWatchCycleGhRunner();
  const calls = [];
  const result = await runWatchCycle(
    { repo: "owner/repo", pr: 17 },
    {
      env: SINGLE_RUNNER_ENV,
      runChild: async (command, args, env) => { calls.push(args); return gh(command, args, env); },
      runHandoffImpl: copilotWatchHandoffWithHead("e".repeat(40)),
    },
  );
  assert.equal(result.watchStatus, "no_review_pending");
  // Two activity reads of two calls each, plus the two request-status reads.
  assert.equal(calls.length, 6);
  assert.equal(result.executionRecord.metrics.toolCalls, calls.length);
});

test("execution-record telemetry: the record names the codex, claude and pi harness", async () => {
  for (const [env, harness] of [
    [{ CODEX_THREAD_ID: "thread-1" }, "codex"],
    [{ CLAUDECODE: "1" }, "claude"],
    [{}, "pi"],
  ]) {
    const result = await runWatchCycle(
      { repo: "owner/repo", pr: 17 },
      {
        env: { DEVLOOPS_RUN_ID: "", ...env },
        runHandoffImpl: async () => ({ ...(await copilotWatchHandoffWithHead("f".repeat(40))()), action: "stop" }),
      },
    );
    assert.equal(result.executionRecord.harness, harness);
  }
});
