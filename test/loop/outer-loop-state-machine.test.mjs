import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";

import { ASYNC_CONTEXT_ENV_MARKERS } from "@dev-loops/core/loop/run-context";
import { runCli, runOuterLoop } from "../../scripts/loop/outer-loop.mts";
import { ensureTrustConfigCheckout } from "../_helpers.mjs";
import {
  MINIMAL_COPILOT_SNAPSHOT,
  runNode,
  writeGhStub,
  writeGitStub,
  writeJson,
} from "./outer-loop-test-helpers.mjs";
// In-process runs resolve the config from process.cwd(); run them from a temp dir so they never read the checkout's .devloops.
async function inCwd(dir, fn) {
  // The command loads the trust config from the default branch of the cwd checkout.
  ensureTrustConfigCheckout(dir);
  const previous = process.cwd();
  process.chdir(dir);
  try {
    return await fn();
  } finally {
    process.chdir(previous);
  }
}

// ---------------------------------------------------------------------------
// One row per Copilot loop state: exit code, structured result, order of writes
// ---------------------------------------------------------------------------

const ROUTES = {
  wait: { routingOutcome: "continue_current_wait", outerAction: "continue_wait", loopFamily: "outer_loop", entrypoint: "outer_loop_wait" },
  copilot: { routingOutcome: "handoff_to_copilot_loop", outerAction: "reenter_copilot_loop", loopFamily: "copilot_loop", entrypoint: "copilot_pr_handoff" },
  human: { routingOutcome: "stop_needs_human", outerAction: "stop", loopFamily: null, entrypoint: null },
  done: { routingOutcome: "done_terminal", outerAction: "done", loopFamily: null, entrypoint: null },
};
const IDLE = "waiting_for_review_request";
const SUBMITTED = "submitted_review";
const waitText = (state, reviewer = IDLE) => `Outer-loop wait state: copilot_state=${state}, reviewer_state=${reviewer}`;
const actionText = (state) => `Copilot loop requires action: copilot_state=${state}`;
const capped = { copilotReviewPresent: true, copilotReviewRoundCount: 10 };

// [state, snapshot patch, route, stop reason, envelope reason]
// internal_tooling_direct_gate has no row: no snapshot input produces it.
const STATE_ROWS = [
  ["no_pr", { prExists: false }, "human", "pr_not_ready", "No open PR exists for this scope; cannot route"],
  ["pr_draft", { prDraft: true }, "copilot", null, "PR is in draft state; copilot loop required: copilot_state=pr_draft"],
  ["pr_ready_no_feedback", {}, "copilot", null, actionText("pr_ready_no_feedback")],
  ["waiting_for_copilot_review", { copilotReviewRequestStatus: "requested" }, "wait", null, waitText("waiting_for_copilot_review")],
  ["unresolved_feedback_present", { unresolvedThreadCount: 1 }, "copilot", null, actionText("unresolved_feedback_present")],
  ["already_fixed_needs_reply_resolve", { unresolvedThreadCount: 1, agentFixStatus: "applied" }, "copilot", null, actionText("already_fixed_needs_reply_resolve")],
  ["ready_to_rerequest_review", { copilotReviewPresent: true }, "copilot", null, actionText("ready_to_rerequest_review")],
  ["low_signal_converged", { copilotReviewPresent: true, copilotReviewRoundCount: 4 }, "copilot", null, actionText("low_signal_converged")],
  ["review_request_unavailable", { copilotReviewRequestStatus: "unavailable" }, "human", "review_unavailable", "Copilot review request returned unavailable; human intervention required"],
  ["waiting_for_ci", { ciStatus: "pending" }, "wait", null, waitText("waiting_for_ci")],
  ["blocked_needs_user_decision", { copilotReviewRequestStatus: "failed" }, "human", "copilot_blocked", "Copilot loop is blocked and requires human decision"],
  ["done", { prMerged: true }, "done", null, "PR is merged or closed; conductor loop is complete"],
  ["round_cap_reached", { ...capped, unresolvedThreadCount: 1 }, "copilot", null, actionText("round_cap_reached")],
  ["round_cap_clean_fallback", capped, "copilot", null, actionText("round_cap_clean_fallback")],
  ["copilot_unavailable", { copilotRequestNotObservable: true }, "copilot", null, actionText("copilot_unavailable")],
  // A submitted review puts the reviewer in a wait, which these states yield to.
  ["low_signal_converged", { copilotReviewPresent: true, copilotReviewRoundCount: 4 }, "wait", null, waitText("low_signal_converged", SUBMITTED), SUBMITTED],
  ["round_cap_clean_fallback", capped, "wait", null, waitText("round_cap_clean_fallback", SUBMITTED), SUBMITTED],
  ["round_cap_reached", { ...capped, unresolvedThreadCount: 1 }, "wait", null, waitText("round_cap_reached", SUBMITTED), SUBMITTED],
];

async function withStateDir(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-outer-states-"));
  try {
    await writeFile(path.join(dir, ".devloops"), JSON.stringify({ version: 1, refinement: { maxCopilotRounds: 10, lowSignal: { enabled: true, roundThreshold: 2 } } }));
    await writeJson(path.join(dir, "reviewer.json"), { prExists: true, prNumber: 47, prHeadSha: "abc123" });
    const env = await writeGitStub(dir, { porcelainOutput: "", headRef: "main" });
    return await fn(dir, env);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const cliArgs = (dir) => [
  "--repo", "owner/repo", "--pr", "47",
  "--copilot-input", path.join(dir, "copilot.json"),
  "--reviewer-input", path.join(dir, "reviewer.json"),
  "--checkpoint-dir", path.join(dir, "checkpoint"),
];

test("outer-loop: recorded exit code, result and write order for each Copilot loop state", async () => {
  await withStateDir(async (dir, env) => {
    const checkpointPath = path.join(dir, "checkpoint", "outer-loop-state.json");
    for (const [state, patch, route, stopReason, reason, reviewerState = IDLE] of STATE_ROWS) {
      await rm(path.join(dir, "checkpoint"), { recursive: true, force: true });
      await writeJson(path.join(dir, "reviewer.json"), {
        prExists: true, prNumber: 47, prHeadSha: "abc123",
        ...(reviewerState === SUBMITTED ? { submittedReviewPresent: true, submittedReviewCommitSha: "abc123" } : {}),
      });
      await writeJson(path.join(dir, "copilot.json"), { ...MINIMAL_COPILOT_SNAPSHOT, ciStatus: "success", ...patch });
      const writes = [];
      let text = "";
      const stdout = {
        write(chunk) {
          if (writes.length === 0 && existsSync(checkpointPath)) writes.push("checkpoint");
          writes.push("stdout");
          text += chunk;
        },
      };
      const previousExitCode = process.exitCode;
      await inCwd(dir, () => runCli(cliArgs(dir), { stdout, stderr: stdout, env, gitCommand: path.join(dir, "git") }));
      const exitCode = process.exitCode;
      process.exitCode = previousExitCode ?? 0;

      const { routingOutcome, outerAction, loopFamily, entrypoint } = ROUTES[route];
      const result = JSON.parse(text);
      const { timestamp: _timestamp, ...checkpoint } = result.checkpoint;
      assert.equal(exitCode, 0, state);
      assert.deepEqual(writes, ["checkpoint", "stdout"], state);
      assert.deepEqual(JSON.parse(await readFile(checkpointPath, "utf8")), result.checkpoint, state);
      assert.deepEqual({ ...result, checkpoint }, {
        ok: true,
        outerAction,
        copilotState: state,
        reviewerState,
        reviewerScope: { mode: "all_reviewers", reviewerLogin: null },
        ...(stopReason !== null ? { reason: stopReason } : {}),
        conductorRouting: {
          routingOutcome,
          outerAction,
          stopReason,
          handoffEnvelope: {
            targetIdentity: { repo: "owner/repo", pr: 47 },
            loopFamily,
            entrypoint,
            reason,
            requiredArgs: { repo: "owner/repo", pr: 47 },
            requiresLocalIsolation: false,
            confidence: "snapshot",
          },
        },
        checkpoint: {
          pr: 47,
          repo: "owner/repo",
          outerAction,
          copilotState: state,
          reviewerState,
          reviewerScope: "all_reviewers",
          reviewerLogin: null,
          reason: stopReason,
          waitCycles: outerAction === "continue_wait" ? 1 : 0,
          headSha: "abc123",
        },
        conductorModel: null,
        autonomyStopAt: null,
      }, state);
    }
  });
});

test("outer-loop: unreadable and refused inputs exit 1 and write no checkpoint", async () => {
  await withStateDir(async (dir, env) => {
    for (const [label, snapshot, extraArgs, message] of [
      ["missing snapshot file", undefined, [], /ENOENT/],
      ["snapshot is not JSON", "not json", [], /JSON/],
      ["snapshot is not an object", "null", [], /Snapshot must be a non-null object/],
      ["refused argument", "{}", ["--bogus"], /Unknown argument: --bogus/],
    ]) {
      await rm(path.join(dir, "copilot.json"), { force: true });
      if (snapshot !== undefined) await writeFile(path.join(dir, "copilot.json"), snapshot);
      const run = await runNode([...cliArgs(dir), ...extraArgs], { env, cwd: dir });
      assert.equal(run.code, 1, label);
      assert.equal(run.stdout, "", label);
      assert.match(JSON.parse(run.stderr).error, message, label);
      assert.equal(existsSync(path.join(dir, "checkpoint")), false, label);
    }
  });
});

// ---------------------------------------------------------------------------
// CLI: false-positive prevention — wait wakeup with no state change → still continue_wait
// ---------------------------------------------------------------------------

test("outer-loop: wait cycles accumulate correctly across multiple re-detect runs", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "pi-outer-wait-cycles-"));

  try {
    const copilotSnapshotPath = path.join(tempDir, "copilot-snapshot.json");
    const reviewerSnapshotPath = path.join(tempDir, "reviewer-snapshot.json");

    await writeJson(copilotSnapshotPath, {
      prExists: true,
      prNumber: 47,
      prDraft: false,
      prMerged: false,
      prClosed: false,
      copilotReviewRequestStatus: "requested",
      copilotReviewPresent: false,
      unresolvedThreadCount: 0,
      actionableThreadCount: 0,
      ciStatus: "success",
    });

    await writeJson(reviewerSnapshotPath, {
      prExists: true,
      prNumber: 47,
      prHeadSha: "abc123",
    });

    const env = await writeGitStub(tempDir, { porcelainOutput: "", headRef: "main" });

    const baseArgs = [
      "--repo", "owner/repo",
      "--pr", "47",
      "--copilot-input", copilotSnapshotPath,
      "--reviewer-input", reviewerSnapshotPath,
      "--checkpoint-dir", tempDir,
    ];

    // First run: waitCycles should be 1
    const run1 = await runNode(baseArgs, { env, cwd: tempDir });
    assert.equal(run1.code, 0);
    const out1 = JSON.parse(run1.stdout);
    assert.equal(out1.outerAction, "continue_wait");
    assert.equal(out1.checkpoint.waitCycles, 1);

    // Second run (same state, state still unchanged): waitCycles should be 2
    const run2 = await runNode(baseArgs, { env, cwd: tempDir });
    assert.equal(run2.code, 0);
    const out2 = JSON.parse(run2.stdout);
    assert.equal(out2.outerAction, "continue_wait");
    assert.equal(out2.checkpoint.waitCycles, 2);

    // Third run (still same): waitCycles should be 3
    const run3 = await runNode(baseArgs, { env, cwd: tempDir });
    assert.equal(run3.code, 0);
    const out3 = JSON.parse(run3.stdout);
    assert.equal(out3.outerAction, "continue_wait");
    assert.equal(out3.checkpoint.waitCycles, 3);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("outer-loop: default checkpoint path is repo-qualified", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "pi-outer-default-checkpoint-path-"));

  try {
    const copilotSnapshotPath = path.join(tempDir, "copilot-snapshot.json");
    const reviewerSnapshotPath = path.join(tempDir, "reviewer-snapshot.json");

    await writeJson(copilotSnapshotPath, {
      prExists: true,
      prNumber: 47,
      prDraft: false,
      prMerged: false,
      prClosed: false,
      copilotReviewRequestStatus: "requested",
      copilotReviewPresent: false,
      unresolvedThreadCount: 0,
      actionableThreadCount: 0,
      ciStatus: "success",
    });
    await writeJson(reviewerSnapshotPath, {
      prExists: true,
      prNumber: 47,
      prHeadSha: "abc123",
    });

    const env = await writeGitStub(tempDir, { porcelainOutput: "", headRef: "main" });
    const result = await runNode([
      "--repo", "Owner/Repo", "--pr", "47",
      "--copilot-input", copilotSnapshotPath,
      "--reviewer-input", reviewerSnapshotPath,
    ], { env, cwd: tempDir });

    assert.equal(result.code, 0);
    const output = JSON.parse(result.stdout);
    const checkpointPath = path.join(tempDir, "tmp", "copilot-loop", "owner", "repo", "pr-47", "outer-loop-state.json");
    const { readFile: rf } = await import("node:fs/promises");
    const checkpointText = await rf(checkpointPath, "utf8");
    assert.ok(checkpointText.includes('"repo": "owner/repo"'));
    assert.equal(output.checkpoint.headSha, "abc123");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("outer-loop: cross-repo default checkpoints do not share waitCycles", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "pi-outer-repo-qualified-wait-"));

  try {
    const copilotSnapshotPath = path.join(tempDir, "copilot-snapshot.json");
    const reviewerSnapshotPath = path.join(tempDir, "reviewer-snapshot.json");

    await writeJson(copilotSnapshotPath, {
      prExists: true,
      prNumber: 47,
      prDraft: false,
      prMerged: false,
      prClosed: false,
      copilotReviewRequestStatus: "requested",
      copilotReviewPresent: false,
      unresolvedThreadCount: 0,
      actionableThreadCount: 0,
      ciStatus: "success",
    });
    await writeJson(reviewerSnapshotPath, {
      prExists: true,
      prNumber: 47,
      prHeadSha: "abc123",
    });

    const env = await writeGitStub(tempDir, { porcelainOutput: "", headRef: "main" });

    const run1 = await runNode([
      "--repo", "owner/repo-a", "--pr", "47",
      "--copilot-input", copilotSnapshotPath,
      "--reviewer-input", reviewerSnapshotPath,
    ], { env, cwd: tempDir });
    assert.equal(JSON.parse(run1.stdout).checkpoint.waitCycles, 1);

    const run2 = await runNode([
      "--repo", "owner/repo-b", "--pr", "47",
      "--copilot-input", copilotSnapshotPath,
      "--reviewer-input", reviewerSnapshotPath,
    ], { env, cwd: tempDir });
    assert.equal(JSON.parse(run2.stdout).checkpoint.waitCycles, 1);

    const { readFile: rf } = await import("node:fs/promises");
    const repoACheckpoint = JSON.parse(await rf(path.join(tempDir, "tmp", "copilot-loop", "owner", "repo-a", "pr-47", "outer-loop-state.json"), "utf8"));
    const repoBCheckpoint = JSON.parse(await rf(path.join(tempDir, "tmp", "copilot-loop", "owner", "repo-b", "pr-47", "outer-loop-state.json"), "utf8"));
    assert.equal(repoACheckpoint.repo, "owner/repo-a");
    assert.equal(repoBCheckpoint.repo, "owner/repo-b");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("outer-loop: wait cycles carry forward on same repo/pr/head using the default checkpoint path", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "pi-outer-default-path-same-head-"));

  try {
    const copilotSnapshotPath = path.join(tempDir, "copilot-snapshot.json");
    const reviewerSnapshotPath = path.join(tempDir, "reviewer-snapshot.json");

    await writeJson(copilotSnapshotPath, {
      prExists: true,
      prNumber: 47,
      prDraft: false,
      prMerged: false,
      prClosed: false,
      copilotReviewRequestStatus: "requested",
      copilotReviewPresent: false,
      unresolvedThreadCount: 0,
      actionableThreadCount: 0,
      ciStatus: "success",
    });
    await writeJson(reviewerSnapshotPath, {
      prExists: true,
      prNumber: 47,
      prHeadSha: "abc123",
    });

    const env = await writeGitStub(tempDir, { porcelainOutput: "", headRef: "main" });
    const baseArgs = [
      "--repo", "owner/repo", "--pr", "47",
      "--copilot-input", copilotSnapshotPath,
      "--reviewer-input", reviewerSnapshotPath,
    ];

    const run1 = await runNode(baseArgs, { env, cwd: tempDir });
    assert.equal(JSON.parse(run1.stdout).checkpoint.waitCycles, 1);

    const run2 = await runNode(baseArgs, { env, cwd: tempDir });
    assert.equal(JSON.parse(run2.stdout).checkpoint.waitCycles, 2);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("outer-loop: wait cycles reset to 1 when head changes but outer action stays continue_wait", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "pi-outer-wait-head-reset-"));

  try {
    const copilotSnapshotPath = path.join(tempDir, "copilot-snapshot.json");
    const reviewerSnapshotPath = path.join(tempDir, "reviewer-snapshot.json");

    await writeJson(copilotSnapshotPath, {
      prExists: true,
      prNumber: 47,
      prDraft: false,
      prMerged: false,
      prClosed: false,
      copilotReviewRequestStatus: "requested",
      copilotReviewPresent: false,
      unresolvedThreadCount: 0,
      actionableThreadCount: 0,
      ciStatus: "success",
    });
    await writeJson(reviewerSnapshotPath, {
      prExists: true,
      prNumber: 47,
      prHeadSha: "abc123",
    });

    const env = await writeGitStub(tempDir, { porcelainOutput: "", headRef: "main" });
    const baseArgs = [
      "--repo", "owner/repo", "--pr", "47",
      "--copilot-input", copilotSnapshotPath,
      "--reviewer-input", reviewerSnapshotPath,
    ];

    const run1 = await runNode(baseArgs, { env, cwd: tempDir });
    assert.equal(JSON.parse(run1.stdout).checkpoint.waitCycles, 1);

    await writeJson(reviewerSnapshotPath, {
      prExists: true,
      prNumber: 47,
      prHeadSha: "def456",
    });

    const run2 = await runNode(baseArgs, { env, cwd: tempDir });
    const out2 = JSON.parse(run2.stdout);
    assert.equal(out2.checkpoint.waitCycles, 1);
    assert.equal(out2.checkpoint.headSha, "def456");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("outer-loop: wait cycles reset to 0 when outer action changes from continue_wait to reenter_copilot_loop", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "pi-outer-wait-reset-"));

  try {
    const copilotSnapshotPath = path.join(tempDir, "copilot-snapshot.json");
    const reviewerSnapshotPath = path.join(tempDir, "reviewer-snapshot.json");

    const env = await writeGitStub(tempDir, { porcelainOutput: "", headRef: "main" });

    // First run: copilot waiting → waitCycles = 1
    await writeJson(copilotSnapshotPath, {
      prExists: true,
      prNumber: 47,
      prDraft: false,
      prMerged: false,
      prClosed: false,
      copilotReviewRequestStatus: "requested",
      copilotReviewPresent: false,
      unresolvedThreadCount: 0,
      actionableThreadCount: 0,
      ciStatus: "success",
    });
    await writeJson(reviewerSnapshotPath, {
      prExists: true,
      prNumber: 47,
      prHeadSha: "abc123",
    });

    const run1 = await runNode([
      "--repo", "owner/repo", "--pr", "47",
      "--copilot-input", copilotSnapshotPath,
      "--reviewer-input", reviewerSnapshotPath,
      "--checkpoint-dir", tempDir,
    ], { env, cwd: tempDir });
    assert.equal(JSON.parse(run1.stdout).checkpoint.waitCycles, 1);

    // Second run: copilot has review, unresolved threads → reenter_copilot_loop; waitCycles resets to 0
    await writeJson(copilotSnapshotPath, {
      prExists: true,
      prNumber: 47,
      prDraft: false,
      prMerged: false,
      prClosed: false,
      copilotReviewRequestStatus: "none",
      copilotReviewPresent: true,
      unresolvedThreadCount: 1,
      actionableThreadCount: 1,
      ciStatus: "success",
    });

    const run2 = await runNode([
      "--repo", "owner/repo", "--pr", "47",
      "--copilot-input", copilotSnapshotPath,
      "--reviewer-input", reviewerSnapshotPath,
      "--checkpoint-dir", tempDir,
    ], { env, cwd: tempDir });
    assert.equal(run2.code, 0);
    const out2 = JSON.parse(run2.stdout);
    assert.equal(out2.outerAction, "reenter_copilot_loop");
    assert.equal(out2.checkpoint.waitCycles, 0);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// CLI: terminal blocked / final gate precedence
// ---------------------------------------------------------------------------

test("outer-loop: PR merged → done (terminal state, takes precedence)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "pi-outer-merged-"));

  try {
    const copilotSnapshotPath = path.join(tempDir, "copilot-snapshot.json");
    const reviewerSnapshotPath = path.join(tempDir, "reviewer-snapshot.json");

    await writeJson(copilotSnapshotPath, {
      prExists: true,
      prNumber: 47,
      prMerged: true,
      prClosed: false,
    });

    await writeJson(reviewerSnapshotPath, {
      prExists: true,
      prNumber: 47,
      prMerged: true,
      prHeadSha: "abc123",
    });

    const env = await writeGitStub(tempDir, { porcelainOutput: "", headRef: "main" });

    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "47",
      "--copilot-input", copilotSnapshotPath,
      "--reviewer-input", reviewerSnapshotPath,
      "--checkpoint-dir", tempDir,
    ], { env, cwd: tempDir });

    assert.equal(result.code, 0, `stderr: ${result.stderr}`);

    const output = JSON.parse(result.stdout);
    assert.equal(output.ok, true);
    assert.equal(output.outerAction, "done");
    assert.equal(output.copilotState, "done");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("outer-loop: copilot blocked_needs_user_decision → stop / copilot_blocked (beats any wait state)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "pi-outer-copilot-blocked-"));

  try {
    const copilotSnapshotPath = path.join(tempDir, "copilot-snapshot.json");
    const reviewerSnapshotPath = path.join(tempDir, "reviewer-snapshot.json");

    // CI failure maps to blocked_needs_user_decision in copilot state
    await writeJson(copilotSnapshotPath, {
      prExists: true,
      prNumber: 47,
      prDraft: false,
      prMerged: false,
      prClosed: false,
      copilotReviewRequestStatus: "none",
      copilotReviewPresent: true,
      unresolvedThreadCount: 0,
      actionableThreadCount: 0,
      ciStatus: "failure",
    });

    await writeJson(reviewerSnapshotPath, {
      prExists: true,
      prNumber: 47,
      prHeadSha: "abc123",
      submittedReviewPresent: true,
      submittedReviewCommitSha: "abc123",
    });

    const env = await writeGitStub(tempDir, { porcelainOutput: "", headRef: "main" });

    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "47",
      "--copilot-input", copilotSnapshotPath,
      "--reviewer-input", reviewerSnapshotPath,
      "--checkpoint-dir", tempDir,
    ], { env, cwd: tempDir });

    assert.equal(result.code, 0, `stderr: ${result.stderr}`);

    const output = JSON.parse(result.stdout);
    assert.equal(output.ok, true);
    assert.equal(output.outerAction, "stop");
    assert.equal(output.reason, "copilot_blocked");
    assert.equal(output.copilotState, "blocked_needs_user_decision");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// CLI: checkpoint is persisted to disk
// ---------------------------------------------------------------------------

test("outer-loop: checkpoint file is created at default location under --checkpoint-dir", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "pi-outer-checkpoint-"));

  try {
    const copilotSnapshotPath = path.join(tempDir, "copilot-snapshot.json");
    const reviewerSnapshotPath = path.join(tempDir, "reviewer-snapshot.json");
    const checkpointDir = path.join(tempDir, "checkpoint");

    await writeJson(copilotSnapshotPath, {
      prExists: true,
      prNumber: 47,
      prDraft: false,
      prMerged: false,
      prClosed: false,
      copilotReviewRequestStatus: "requested",
      copilotReviewPresent: false,
      unresolvedThreadCount: 0,
      actionableThreadCount: 0,
      ciStatus: "success",
    });

    await writeJson(reviewerSnapshotPath, {
      prExists: true,
      prNumber: 47,
      prHeadSha: "abc123",
    });

    const env = await writeGitStub(tempDir, { porcelainOutput: "", headRef: "main" });

    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "47",
      "--copilot-input", copilotSnapshotPath,
      "--reviewer-input", reviewerSnapshotPath,
      "--checkpoint-dir", checkpointDir,
    ], { env, cwd: tempDir });

    assert.equal(result.code, 0);

    const { readFile: rf } = await import("node:fs/promises");
    const checkpointText = await rf(path.join(checkpointDir, "outer-loop-state.json"), "utf8");
    const checkpoint = JSON.parse(checkpointText);

    assert.equal(checkpoint.pr, 47);
    assert.equal(checkpoint.repo, "owner/repo");
    assert.equal(checkpoint.outerAction, "continue_wait");
    assert.equal(checkpoint.copilotState, "waiting_for_copilot_review");
    assert.equal(checkpoint.waitCycles, 1);
    assert.ok(typeof checkpoint.timestamp === "string");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Async-start contract enforcement in runOuterLoop
// ---------------------------------------------------------------------------

test("outer-loop: rejects when no Pi-managed async context markers are present", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "outer-loop-async-start-"));
  try {
    const copilotInputPath = path.join(tempDir, "copilot.json");
    await writeJson(copilotInputPath, MINIMAL_COPILOT_SNAPSHOT);

    // Provide only copilot-input (not snapshot mode) with empty env — no Pi markers
    const result = await inCwd(tempDir, () => runOuterLoop(
      { repo: "owner/repo", pr: 47, copilotInputPath, checkpointDir: tempDir },
      { env: {}, ghCommand: "false", gitCommand: "false" },
    ));

    assert.equal(result.ok, false);
    assert.equal(result.asyncStartContract, "rejected");
    assert.ok(result.error.includes("No async context detected"));
    assert.ok(result.error.includes("DEVLOOPS_RUN_ID"));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("outer-loop CLI: async-start rejection exits non-zero and writes JSON error to stderr", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "outer-loop-async-start-cli-"));
  try {
    const copilotInputPath = path.join(tempDir, "copilot.json");
    await writeJson(copilotInputPath, MINIMAL_COPILOT_SNAPSHOT);

    // Clean env with PATH only — no Pi markers, no bypass; only copilot-input so not snapshot mode
    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "47",
      "--copilot-input", copilotInputPath,
      "--checkpoint-dir", tempDir,
    ], { env: { PATH: process.env.PATH }, cwd: tempDir });

    assert.equal(result.code, 1, `stdout=${result.stdout} stderr=${result.stderr}`);
    assert.equal(result.stdout.trim(), "");
    const payload = JSON.parse(result.stderr);
    assert.equal(payload.ok, false);
    assert.equal(payload.asyncStartContract, "rejected");
    assert.ok(payload.error.includes("No async context detected"));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("outer-loop: proceeds when DEVLOOPS_RUN_ID is set (non-snapshot mode)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "outer-loop-async-start-"));
  try {
    const copilotInputPath = path.join(tempDir, "copilot.json");
    await writeJson(copilotInputPath, MINIMAL_COPILOT_SNAPSHOT);
    const gitEnv = await writeGitStub(tempDir);
    const ghEnv = await writeGhStub(tempDir, { repo: "owner/repo", pr: 47 });
    const env = { ...gitEnv, ...ghEnv, DEVLOOPS_RUN_ID: "run-123" };

    const result = await inCwd(tempDir, () => runOuterLoop(
      { repo: "owner/repo", pr: 47, copilotInputPath, checkpointDir: tempDir },
      { env, gitCommand: path.join(tempDir, "git") },
    ));

    assert.equal(result.ok, true);
    assert.ok(result.outerAction);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("outer-loop resolves native Codex evidence before non-snapshot startup", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "outer-codex-"));
  try {
    const id = "01a15519-285b-74b3-8f36-01e51619bba3";
    const directory = path.join(root, "sessions/2026/10/19");
    await mkdir(directory, { recursive: true });
    const file = path.join(directory, `rollout-child-${id}.jsonl`);
    await writeFile(file, `${JSON.stringify({ type: "session_meta", payload: { id, parent_thread_id: "parent", source: {
      subagent: { thread_spawn: { parent_thread_id: "parent", depth: 1, agent_path: null, agent_role: null } },
    } } })}\n`);
    const copilotInputPath = path.join(root, "copilot.json");
    await writeJson(copilotInputPath, MINIMAL_COPILOT_SNAPSHOT);
    const env = { ...await writeGitStub(root), ...await writeGhStub(root, { repo: "owner/repo", pr: 47 }),
      CODEX_HOME: root, CODEX_THREAD_ID: id, CLAUDECODE: undefined, DEVLOOPS_RUN_ID: "inherited" };
    const options = { repo: "owner/repo", pr: 47, copilotInputPath, checkpointDir: root };
    assert.equal((await inCwd(root, () => runOuterLoop(options, { env, gitCommand: path.join(root, "git") }))).ok, true);
    await rm(file);
    assert.equal((await inCwd(root, () => runOuterLoop(options, { env }))).asyncStartContract, "rejected");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("outer-loop: maintainer-controlled asyncStartMode=allowed permits non-snapshot startup", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "outer-loop-async-start-"));
  try {
    const copilotInputPath = path.join(tempDir, "copilot.json");
    await writeJson(copilotInputPath, MINIMAL_COPILOT_SNAPSHOT);
    const gitEnv = await writeGitStub(tempDir);
    const ghEnv = await writeGhStub(tempDir, { repo: "owner/repo", pr: 47 });
    await writeFile(
      path.join(tempDir, ".devloops"),
      "version: 1\nworkflow:\n  asyncStartMode: allowed\n",
      "utf8",
    );

    // copilot-input only — not snapshot mode; repo policy, not agent env, allows this test setup
    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "47",
      "--copilot-input", copilotInputPath,
      "--checkpoint-dir", tempDir,
    ], { env: { ...gitEnv, ...ghEnv }, cwd: tempDir });

    assert.equal(result.code, 0, `stdout=${result.stdout} stderr=${result.stderr}`);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.ok, true);
    assert.ok(parsed.outerAction);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("outer-loop: a config load error keeps asyncStartMode=required and rejects non-snapshot startup", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "outer-loop-async-start-"));
  try {
    const copilotInputPath = path.join(tempDir, "copilot.json");
    await writeJson(copilotInputPath, MINIMAL_COPILOT_SNAPSHOT);
    const gitEnv = await writeGitStub(tempDir);
    const ghEnv = await writeGhStub(tempDir, { repo: "owner/repo", pr: 47 });
    await writeFile(
      path.join(tempDir, ".devloops"),
      "version: 1\nfutureKnob: true\nworkflow:\n  asyncStartMode: allowed\n",
      "utf8",
    );

    const result = await runNode([
      "--repo", "owner/repo",
      "--pr", "47",
      "--copilot-input", copilotInputPath,
      "--checkpoint-dir", tempDir,
    // CLAUDECODE is cleared because Claude relaxes asyncStartMode by design; the pin covers the Pi harness.
    ], {
      env: Object.fromEntries(Object.entries({ ...gitEnv, ...ghEnv, CLAUDECODE: "" }).filter(([k]) => !ASYNC_CONTEXT_ENV_MARKERS.includes(k))),
      cwd: tempDir,
    });

    assert.equal(result.code, 1, `stdout=${result.stdout} stderr=${result.stderr}`);
    assert.equal(JSON.parse(result.stderr).asyncStartContract, "rejected");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("outer-loop: snapshot mode (both inputs provided) bypasses async-start check", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "outer-loop-async-start-"));
  try {
    const copilotInputPath = path.join(tempDir, "copilot.json");
    const reviewerInputPath = path.join(tempDir, "reviewer.json");
    await writeJson(copilotInputPath, MINIMAL_COPILOT_SNAPSHOT);
    await writeJson(reviewerInputPath, {
      prExists: true,
      prState: "OPEN",
      prNumber: 47,
      prHeadSha: "abc123",
      reviewerScope: "all_reviewers",
      reviewerLogin: null,
      submittedReviewPresent: false,
      submittedReviewState: null,
      submittedReviewCommitSha: null,
      pendingReviewRequestPresent: false,
    });
    const gitEnv = await writeGitStub(tempDir);

    // No Pi markers, no bypass — but both inputs provided = snapshot mode
    const result = await inCwd(tempDir, () => runOuterLoop(
      { repo: "owner/repo", pr: 47, copilotInputPath, reviewerInputPath, checkpointDir: tempDir },
      { env: gitEnv, gitCommand: path.join(tempDir, "git") },
    ));

    assert.equal(result.ok, true);
    assert.ok(result.outerAction);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
