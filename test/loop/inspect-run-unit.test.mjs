import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "bun:test";

import {
  ACTIVE_STATE_FAMILY,
  composeRunInspectionSnapshot,
  mapOuterActionToStatusClass,
  SCHEMA_VERSION,
  SOURCE_MODE,
  STATUS_CLASS,
  TRUST,
} from "../../packages/core/src/loop/run-inspection.mts";
import { STATE as COPILOT_STATE } from "../../packages/core/src/loop/copilot-loop-state.mts";
import { interpretReviewerLoopState } from "../../packages/core/src/loop/reviewer-loop-state.mts";
import { inspectRun, inspectRunLoopIterations } from "../../scripts/loop/_inspect-run.mts";
import { parseInspectRunCliArgs } from "../../scripts/loop/inspect-run.mts";
import {
  makeCopilotEvidence,
  makeReviewerEvidence,
  withTempDir,
  writeJson,
} from "./inspect-run-test-helpers.mjs";
import { useGhBridge } from "../_helpers.mjs";
test("mapOuterActionToStatusClass: continue_wait → waiting", () => {
  assert.equal(mapOuterActionToStatusClass("continue_wait"), STATUS_CLASS.WAITING);
});

test("mapOuterActionToStatusClass: reenter_copilot_loop → active", () => {
  assert.equal(mapOuterActionToStatusClass("reenter_copilot_loop"), STATUS_CLASS.ACTIVE);
});

test("mapOuterActionToStatusClass: reenter_reviewer_loop → active", () => {
  assert.equal(mapOuterActionToStatusClass("reenter_reviewer_loop"), STATUS_CLASS.ACTIVE);
});

test("mapOuterActionToStatusClass: stop → blocked", () => {
  assert.equal(mapOuterActionToStatusClass("stop"), STATUS_CLASS.BLOCKED);
});

test("mapOuterActionToStatusClass: done → done", () => {
  assert.equal(mapOuterActionToStatusClass("done"), STATUS_CLASS.DONE);
});

test("mapOuterActionToStatusClass: unknown value → unknown", () => {
  assert.equal(mapOuterActionToStatusClass("not_a_real_action"), STATUS_CLASS.UNKNOWN);
  assert.equal(mapOuterActionToStatusClass(undefined), STATUS_CLASS.UNKNOWN);
});

// ---------------------------------------------------------------------------
// Unit tests: composeRunInspectionSnapshot — complete live evidence
// ---------------------------------------------------------------------------

test("composeRunInspectionSnapshot: complete live evidence returns all required fields", () => {
  const copilotEvidence = makeCopilotEvidence("waiting_for_copilot_review");
  const reviewerEvidence = makeReviewerEvidence("waiting_for_author_followup");

  const snapshot = composeRunInspectionSnapshot({
    target: { repo: "owner/repo", pr: 55 },
    inspectedAt: "2026-05-18T12:00:00Z",
    outerState: "continue_current_wait",
    outerAllowedTransitions: ["continue_current_wait", "handoff_to_copilot_loop"],
    outerAction: "continue_wait",
    outerReason: undefined,
    copilotEvidence,
    reviewerEvidence,
    existingCheckpoint: {},
    liveAvailability: { copilot: "ok", reviewer: "ok" },
    steeringLocatorPath: null,
    steeringEvidence: null,
    steeringLoadFailed: false,
  });

  // Always-present fields
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.schemaVersion, SCHEMA_VERSION);
  assert.deepEqual(snapshot.target, { repo: "owner/repo", pr: 55 });
  assert.equal(snapshot.inspectedAt, "2026-05-18T12:00:00Z");
  assert.equal(snapshot.activeStateFamily, ACTIVE_STATE_FAMILY);
  assert.equal(snapshot.outerState, "continue_current_wait");
  assert.deepEqual(snapshot.allowedTransitions, ["continue_current_wait", "handoff_to_copilot_loop"]);
  assert.equal(snapshot.outerAction, "continue_wait");
  assert.equal(snapshot.activeFamilyState, "continue_wait");
  assert.equal(snapshot.statusClass, STATUS_CLASS.WAITING);
  assert.equal(snapshot.needsAttention, false);
  assert.equal(snapshot.sourceMode, SOURCE_MODE.LIVE_DETECTOR_BACKED);
  assert.equal(snapshot.trust, TRUST.AUTHORITATIVE);

  // Evidence
  assert.ok(typeof snapshot.evidence.summary === "string" && snapshot.evidence.summary.length > 0);
  assert.ok(Array.isArray(snapshot.evidence.authoritative));
  assert.ok(snapshot.evidence.authoritative.length > 0);
  assert.ok(Array.isArray(snapshot.evidence.checkpoint));

  // Markers
  assert.deepEqual(snapshot.markers.missing, []);
  assert.deepEqual(snapshot.markers.stale, []);
  assert.deepEqual(snapshot.markers.conflicts, []);

  // Layers (best-effort)
  assert.deepEqual(snapshot.loopIterations, {
    available: false,
    source: "github_pr_timeline",
    reason: "unavailable",
  });
  assert.equal(snapshot.layers.copilot.currentState, "waiting_for_copilot_review");
  assert.equal(snapshot.layers.copilot.sameHeadCleanConverged, false);
  assert.equal(snapshot.layers.copilot.loopDisposition, "pending");
  assert.equal(snapshot.layers.copilot.terminal, false);
  assert.equal(snapshot.layers.reviewer.currentState, "waiting_for_author_followup");
  assert.equal(snapshot.layers.reviewer.submittedReviewState, "COMMENTED");
  assert.equal(snapshot.layers.reviewer.approvedOnCurrentHead, false);
  assert.equal(snapshot.layers.steering.status, "unavailable");
  assert.equal(snapshot.layers.steering.reason, "no_steering_locator");

  // Lifecycle fields
  assert.equal(snapshot.lifecyclePhase, "feedback_resolution");
  assert.deepEqual(snapshot.lifecycleAllowedTransitions, ["implementation", "pre_approval_gate"]);
});

test("composeRunInspectionSnapshot: live evidence + done → statusClass done, needsAttention false", () => {
  const copilotEvidence = makeCopilotEvidence("done");
  copilotEvidence.snapshot.prMerged = true;
  const reviewerEvidence = makeReviewerEvidence("waiting_for_review_request");

  const snapshot = composeRunInspectionSnapshot({
    target: { repo: "owner/repo", pr: 55 },
    inspectedAt: "2026-05-18T12:00:00Z",
    outerState: "done_terminal",
    outerAllowedTransitions: [],
    outerAction: "done",
    copilotEvidence,
    reviewerEvidence,
    existingCheckpoint: null,
    liveAvailability: { copilot: "ok", reviewer: "ok" },
    steeringLocatorPath: null,
    steeringEvidence: null,
    steeringLoadFailed: false,
  });

  assert.equal(snapshot.statusClass, STATUS_CLASS.DONE);
  assert.equal(snapshot.needsAttention, false);
  assert.equal(snapshot.sourceMode, SOURCE_MODE.LIVE_DETECTOR_BACKED);
  assert.equal(snapshot.trust, TRUST.AUTHORITATIVE);
});

test("composeRunInspectionSnapshot: explicitTargetMissing uses hasLinkedPr false in lifecycle fallback", () => {
  // Use a copilot state not in STATE_TABLE to force fallback
  const copilotEvidence = makeCopilotEvidence("some_unknown_state");
  const reviewerEvidence = makeReviewerEvidence("waiting_for_author_followup");

  // Without explicitTargetMissing: fallback hasLinkedPr true → implementation
  const snapOk = composeRunInspectionSnapshot({
    target: { repo: "owner/repo", pr: 55 },
    inspectedAt: "2026-05-18T12:00:00Z",
    outerState: "continue_current_wait",
    outerAction: "continue_wait",
    explicitTargetMissing: false,
    copilotEvidence,
    reviewerEvidence,
    existingCheckpoint: {},
    liveAvailability: { copilot: "ok", reviewer: "ok" },
    steeringLocatorPath: null,
    steeringEvidence: null,
    steeringLoadFailed: false,
  });
  assert.equal(snapOk.lifecyclePhase, "implementation");

  // With explicitTargetMissing: fallback hasLinkedPr false → issue_intake
  const snapMissing = composeRunInspectionSnapshot({
    target: { repo: "owner/repo", pr: 55 },
    inspectedAt: "2026-05-18T12:00:00Z",
    outerState: "continue_current_wait",
    outerAction: "continue_wait",
    explicitTargetMissing: true,
    copilotEvidence,
    reviewerEvidence,
    existingCheckpoint: {},
    liveAvailability: { copilot: "ok", reviewer: "ok" },
    steeringLocatorPath: null,
    steeringEvidence: null,
    steeringLoadFailed: false,
  });
  assert.equal(snapMissing.lifecyclePhase, "issue_intake");
  assert.deepEqual(snapMissing.lifecycleAllowedTransitions, ["refinement", "implementation"]);
});

test("composeRunInspectionSnapshot: clean-converged Copilot state carries same-head convergence flags", () => {
  const copilotEvidence = makeCopilotEvidence("ready_to_rerequest_review", { sameHeadCleanConverged: true });
  copilotEvidence.snapshot.copilotReviewPresent = true;
  copilotEvidence.snapshot.copilotReviewOnCurrentHead = true;
  const reviewerEvidence = makeReviewerEvidence("waiting_for_author_followup");

  const snapshot = composeRunInspectionSnapshot({
    target: { repo: "owner/repo", pr: 55 },
    inspectedAt: "2026-05-18T12:00:00Z",
    outerState: "continue_current_wait",
    outerAllowedTransitions: ["continue_current_wait", "handoff_to_copilot_loop"],
    outerAction: "continue_wait",
    copilotEvidence,
    reviewerEvidence,
    existingCheckpoint: null,
    liveAvailability: { copilot: "ok", reviewer: "ok" },
    steeringLocatorPath: null,
    steeringEvidence: null,
    steeringLoadFailed: false,
  });

  assert.equal(snapshot.layers.copilot.currentState, "ready_to_rerequest_review");
  assert.equal(snapshot.layers.copilot.sameHeadCleanConverged, true);
  assert.equal(snapshot.layers.copilot.loopDisposition, "clean_converged");
  assert.equal(snapshot.layers.copilot.terminal, true);
});

test("composeRunInspectionSnapshot: approved reviewer verdict on current head is surfaced in reviewer layer", () => {
  const copilotEvidence = makeCopilotEvidence("ready_to_rerequest_review", { sameHeadCleanConverged: true });
  copilotEvidence.snapshot.copilotReviewPresent = true;
  copilotEvidence.snapshot.copilotReviewOnCurrentHead = true;
  const reviewerEvidence = makeReviewerEvidence("waiting_for_author_followup", { submittedReviewState: "APPROVED" });

  const snapshot = composeRunInspectionSnapshot({
    target: { repo: "owner/repo", pr: 55 },
    inspectedAt: "2026-05-18T12:00:00Z",
    outerState: "continue_current_wait",
    outerAllowedTransitions: ["continue_current_wait", "handoff_to_copilot_loop"],
    outerAction: "continue_wait",
    copilotEvidence,
    reviewerEvidence,
    existingCheckpoint: null,
    liveAvailability: { copilot: "ok", reviewer: "ok" },
    steeringLocatorPath: null,
    steeringEvidence: null,
    steeringLoadFailed: false,
  });

  assert.equal(snapshot.layers.reviewer.currentState, "waiting_for_author_followup");
  assert.equal(snapshot.layers.reviewer.submittedReviewState, "APPROVED");
  assert.equal(snapshot.layers.reviewer.approvedOnCurrentHead, true);
});

test("composeRunInspectionSnapshot: approved reviewer verdict without a submitted review does not count as current-head approval", () => {
  const copilotEvidence = makeCopilotEvidence("ready_to_rerequest_review", { sameHeadCleanConverged: true });
  const reviewerEvidence = makeReviewerEvidence("waiting_for_author_followup", {
    submittedReviewState: "APPROVED",
    submittedReviewPresent: false,
  });

  const snapshot = composeRunInspectionSnapshot({
    target: { repo: "owner/repo", pr: 55 },
    inspectedAt: "2026-05-18T12:00:00Z",
    outerState: "continue_current_wait",
    outerAllowedTransitions: ["continue_current_wait", "handoff_to_copilot_loop"],
    outerAction: "continue_wait",
    copilotEvidence,
    reviewerEvidence,
    existingCheckpoint: null,
    liveAvailability: { copilot: "ok", reviewer: "ok" },
    steeringLocatorPath: null,
    steeringEvidence: null,
    steeringLoadFailed: false,
  });

  assert.equal(snapshot.layers.reviewer.submittedReviewState, "APPROVED");
  assert.equal(snapshot.layers.reviewer.approvedOnCurrentHead, false);
});

test("composeRunInspectionSnapshot: live evidence + stop → statusClass blocked, needsAttention true", () => {
  const copilotEvidence = makeCopilotEvidence("blocked_needs_user_decision");
  const reviewerEvidence = makeReviewerEvidence("waiting_for_author_followup");

  const snapshot = composeRunInspectionSnapshot({
    target: { repo: "owner/repo", pr: 55 },
    inspectedAt: "2026-05-18T12:00:00Z",
    outerState: "stop_needs_human",
    outerAllowedTransitions: [],
    outerAction: "stop",
    outerReason: "copilot_blocked",
    copilotEvidence,
    reviewerEvidence,
    existingCheckpoint: null,
    liveAvailability: { copilot: "ok", reviewer: "ok" },
    steeringLocatorPath: null,
    steeringEvidence: null,
    steeringLoadFailed: false,
  });

  assert.equal(snapshot.statusClass, STATUS_CLASS.BLOCKED);
  assert.equal(snapshot.needsAttention, true);
  assert.ok(snapshot.evidence.summary.includes("blocked"));
});

test("composeRunInspectionSnapshot: live evidence + reenter_copilot_loop → active", () => {
  const copilotEvidence = makeCopilotEvidence("unresolved_feedback_present");
  const reviewerEvidence = makeReviewerEvidence("waiting_for_author_followup");

  const snapshot = composeRunInspectionSnapshot({
    target: { repo: "owner/repo", pr: 55 },
    inspectedAt: "2026-05-18T12:00:00Z",
    outerState: "handoff_to_copilot_loop",
    outerAllowedTransitions: ["continue_current_wait", "handoff_to_copilot_loop"],
    outerAction: "reenter_copilot_loop",
    copilotEvidence,
    reviewerEvidence,
    existingCheckpoint: null,
    liveAvailability: { copilot: "ok", reviewer: "ok" },
    steeringLocatorPath: null,
    steeringEvidence: null,
    steeringLoadFailed: false,
  });

  assert.equal(snapshot.statusClass, STATUS_CLASS.ACTIVE);
  assert.equal(snapshot.needsAttention, false);
  assert.equal(snapshot.sourceMode, SOURCE_MODE.LIVE_DETECTOR_BACKED);
});

test("composeRunInspectionSnapshot: evidence summary preserves stay_with_current_live_owner", () => {
  const snapshot = composeRunInspectionSnapshot({
    target: { repo: "owner/repo", pr: 55 },
    inspectedAt: "2026-05-18T12:00:00Z",
    outerState: "stay_with_current_live_owner",
    outerAllowedTransitions: ["continue_current_wait"],
    outerAction: "continue_wait",
    copilotEvidence: makeCopilotEvidence("ready_to_rerequest_review"),
    reviewerEvidence: makeReviewerEvidence("waiting_for_review_request"),
    existingCheckpoint: null,
    liveAvailability: { copilot: "ok", reviewer: "ok" },
    steeringLocatorPath: null,
    steeringEvidence: null,
    steeringLoadFailed: false,
  });

  assert.match(snapshot.evidence.summary, /live owner already controls this run/i);
  assert.doesNotMatch(snapshot.evidence.summary, /outerAction: continue_wait/i);
});


test("composeRunInspectionSnapshot: evidence summary preserves needs_reconcile", () => {
  const snapshot = composeRunInspectionSnapshot({
    target: { repo: "owner/repo", pr: 55 },
    inspectedAt: "2026-05-18T12:00:00Z",
    outerState: "needs_reconcile",
    outerAllowedTransitions: [],
    outerAction: "stop",
    outerReason: "ownership_conflict",
    copilotEvidence: makeCopilotEvidence("waiting_for_copilot_review"),
    reviewerEvidence: makeReviewerEvidence("waiting_for_review_request"),
    existingCheckpoint: null,
    liveAvailability: { copilot: "ok", reviewer: "ok" },
    steeringLocatorPath: null,
    steeringEvidence: null,
    steeringLoadFailed: false,
  });

  assert.match(snapshot.evidence.summary, /must reconcile before continuing/i);
  assert.doesNotMatch(snapshot.evidence.summary, /blocked\/stop state/i);
});

test("composeRunInspectionSnapshot: invalid outerState normalizes to unknown and hides allowedTransitions", () => {
  const snapshot = composeRunInspectionSnapshot({
    target: { repo: "owner/repo", pr: 55 },
    inspectedAt: "2026-05-18T12:00:00Z",
    outerState: "not_a_real_outer_state",
    outerAllowedTransitions: ["continue_current_wait", "handoff_to_copilot_loop"],
    outerAction: "continue_wait",
    copilotEvidence: makeCopilotEvidence("waiting_for_copilot_review"),
    reviewerEvidence: makeReviewerEvidence("waiting_for_author_followup"),
    existingCheckpoint: null,
    liveAvailability: { copilot: "ok", reviewer: "ok" },
    steeringLocatorPath: null,
    steeringEvidence: null,
    steeringLoadFailed: false,
  });

  assert.equal(snapshot.outerState, "unknown");
  assert.equal("allowedTransitions" in snapshot, false);
  assert.equal(snapshot.outerAction, "continue_wait");
  assert.equal(snapshot.statusClass, STATUS_CLASS.WAITING);
  assert.match(snapshot.evidence.summary, /only the compatibility outerAction could be determined/i);
});

// ---------------------------------------------------------------------------
// Unit tests: checkpoint-only fixture
// ---------------------------------------------------------------------------

test("composeRunInspectionSnapshot: checkpoint-only stays advisory and leaves top-level state unknown", () => {
  const existingCheckpoint = {
    pr: 55,
    repo: "owner/repo",
    outerAction: "continue_wait",
    copilotState: "waiting_for_copilot_review",
    reviewerState: "waiting_for_author_followup",
    reason: null,
    timestamp: "2026-05-17T10:00:00Z",
    waitCycles: 3,
  };

  const snapshot = composeRunInspectionSnapshot({
    target: { repo: "owner/repo", pr: 55 },
    inspectedAt: "2026-05-18T12:00:00Z",
    outerAction: undefined,
    copilotEvidence: null,
    reviewerEvidence: null,
    existingCheckpoint,
    checkpointEvidencePath: "tmp/copilot-loop/owner/repo/pr-55/outer-loop-state.json",
    liveAvailability: { copilot: "failed", reviewer: "failed" },
    steeringLocatorPath: null,
    steeringEvidence: null,
    steeringLoadFailed: false,
  });

  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.sourceMode, SOURCE_MODE.CHECKPOINT_ONLY);
  assert.equal(snapshot.trust, TRUST.CHECKPOINT);
  assert.equal(snapshot.needsAttention, true);
  assert.equal(snapshot.outerAction, "unknown");
  assert.equal(snapshot.activeFamilyState, "unknown");
  assert.equal(snapshot.statusClass, STATUS_CLASS.UNKNOWN);
  assert.match(snapshot.evidence.summary, /advisory/i);
  assert.match(snapshot.evidence.summary, /could not be determined|could not be confirmed/i);

  // Checkpoint layer is populated
  assert.equal(snapshot.layers.copilot.currentState, "waiting_for_copilot_review");
  assert.equal(snapshot.layers.copilot.source, "checkpoint");
  assert.equal(snapshot.layers.reviewer.currentState, "waiting_for_author_followup");
  assert.equal(snapshot.layers.reviewer.source, "checkpoint");

  // Missing markers present because live detection failed
  assert.ok(snapshot.markers.missing.length > 0);

  // Checkpoint listed in evidence.checkpoint
  assert.ok(snapshot.evidence.checkpoint.length > 0);
  assert.equal(snapshot.evidence.checkpoint[0], "tmp/copilot-loop/owner/repo/pr-55/outer-loop-state.json");
});

test("composeRunInspectionSnapshot: no live and no checkpoint → unavailable, unknown statusClass", () => {
  const snapshot = composeRunInspectionSnapshot({
    target: { repo: "owner/repo", pr: 55 },
    inspectedAt: "2026-05-18T12:00:00Z",
    outerAction: undefined,
    copilotEvidence: null,
    reviewerEvidence: null,
    existingCheckpoint: null,
    liveAvailability: { copilot: "failed", reviewer: "failed" },
    steeringLocatorPath: null,
    steeringEvidence: null,
    steeringLoadFailed: false,
  });

  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.sourceMode, SOURCE_MODE.UNAVAILABLE);
  assert.equal(snapshot.trust, TRUST.UNAVAILABLE);
  assert.equal(snapshot.statusClass, STATUS_CLASS.UNKNOWN);
  assert.equal(snapshot.needsAttention, true);
  assert.equal(snapshot.outerAction, "unknown");
  assert.equal(snapshot.activeFamilyState, "unknown");
});

// ---------------------------------------------------------------------------
// Unit tests: stale checkpoint vs fresher live fact
// ---------------------------------------------------------------------------

test("composeRunInspectionSnapshot: live wins over stale checkpoint; conflict marker added", () => {
  const copilotEvidence = makeCopilotEvidence("ready_to_rerequest_review");
  const reviewerEvidence = makeReviewerEvidence("waiting_for_author_followup");

  // Checkpoint says continue_wait but live says reenter_copilot_loop
  const existingCheckpoint = {
    pr: 55,
    repo: "owner/repo",
    outerAction: "continue_wait",           // stale: was waiting
    copilotState: "waiting_for_copilot_review", // stale
    reviewerState: "waiting_for_author_followup",
    reason: null,
    timestamp: "2026-05-17T10:00:00Z",
    waitCycles: 1,
  };

  const snapshot = composeRunInspectionSnapshot({
    target: { repo: "owner/repo", pr: 55 },
    inspectedAt: "2026-05-18T12:00:00Z",
    outerAction: "reenter_copilot_loop",   // live-derived
    copilotEvidence,
    reviewerEvidence,
    existingCheckpoint,
    liveAvailability: { copilot: "ok", reviewer: "ok" },
    steeringLocatorPath: null,
    steeringEvidence: null,
    steeringLoadFailed: false,
  });

  // Live wins
  assert.equal(snapshot.outerAction, "reenter_copilot_loop");
  assert.equal(snapshot.statusClass, STATUS_CLASS.ACTIVE);
  assert.equal(snapshot.sourceMode, SOURCE_MODE.LIVE_DETECTOR_BACKED);
  assert.equal(snapshot.trust, TRUST.AUTHORITATIVE);

  // Conflicts are recorded
  assert.ok(snapshot.markers.conflicts.length > 0);
  assert.ok(snapshot.markers.conflicts.some((c) => c.includes("continue_wait")));
  assert.ok(snapshot.markers.conflicts.some((c) => c.includes("reenter_copilot_loop")));

  // needsAttention because of conflict
  assert.equal(snapshot.needsAttention, true);

  // Summary mentions conflict
  assert.ok(snapshot.evidence.summary.includes("conflict") || snapshot.evidence.summary.includes("Checkpoint state conflicts"));
});

test("composeRunInspectionSnapshot: live copilot state matches checkpoint — no conflict", () => {
  const copilotEvidence = makeCopilotEvidence("waiting_for_copilot_review");
  const reviewerEvidence = makeReviewerEvidence("waiting_for_author_followup");

  const existingCheckpoint = {
    pr: 55,
    repo: "owner/repo",
    outerAction: "continue_wait",
    copilotState: "waiting_for_copilot_review",   // same as live
    reviewerState: "waiting_for_author_followup", // same as live
    reason: null,
    timestamp: "2026-05-17T10:00:00Z",
    waitCycles: 1,
  };

  const snapshot = composeRunInspectionSnapshot({
    target: { repo: "owner/repo", pr: 55 },
    inspectedAt: "2026-05-18T12:00:00Z",
    outerAction: "continue_wait",
    copilotEvidence,
    reviewerEvidence,
    existingCheckpoint,
    liveAvailability: { copilot: "ok", reviewer: "ok" },
    steeringLocatorPath: null,
    steeringEvidence: null,
    steeringLoadFailed: false,
  });

  assert.deepEqual(snapshot.markers.conflicts, []);
  assert.equal(snapshot.needsAttention, false);
  assert.equal(snapshot.sourceMode, SOURCE_MODE.LIVE_DETECTOR_BACKED);
});

// ---------------------------------------------------------------------------
// Unit tests: partial live evidence
// ---------------------------------------------------------------------------

test("composeRunInspectionSnapshot: mixed live + checkpoint stays advisory and leaves top-level state unknown", () => {
  const copilotEvidence = makeCopilotEvidence("waiting_for_copilot_review");

  const existingCheckpoint = {
    pr: 55,
    repo: "owner/repo",
    outerAction: "continue_wait",
    copilotState: "waiting_for_copilot_review",
    reviewerState: "waiting_for_author_followup",
    reason: null,
    timestamp: "2026-05-17T10:00:00Z",
    waitCycles: 1,
  };

  const snapshot = composeRunInspectionSnapshot({
    target: { repo: "owner/repo", pr: 55 },
    inspectedAt: "2026-05-18T12:00:00Z",
    outerAction: undefined,
    copilotEvidence,
    reviewerEvidence: null,
    existingCheckpoint,
    liveAvailability: { copilot: "ok", reviewer: "failed" },
    steeringLocatorPath: null,
    steeringEvidence: null,
    steeringLoadFailed: false,
  });

  assert.equal(snapshot.sourceMode, SOURCE_MODE.PARTIAL);
  assert.equal(snapshot.trust, TRUST.DEGRADED);
  assert.equal(snapshot.needsAttention, true);
  assert.equal(snapshot.outerAction, "unknown");
  assert.equal(snapshot.activeFamilyState, "unknown");
  assert.equal(snapshot.statusClass, STATUS_CLASS.UNKNOWN);
  assert.match(snapshot.evidence.summary, /insufficient|advisory/i);
  assert.ok(snapshot.markers.missing.length > 0 || snapshot.markers.stale.length > 0);

  // Copilot layer from live
  assert.equal(snapshot.layers.copilot.currentState, "waiting_for_copilot_review");
  assert.equal(snapshot.layers.copilot.source, undefined); // live source has no "source" field

  // Reviewer layer from checkpoint
  assert.equal(snapshot.layers.reviewer.currentState, "waiting_for_author_followup");
  assert.equal(snapshot.layers.reviewer.source, "checkpoint");
});

// ---------------------------------------------------------------------------
// Unit tests: steering layer
// ---------------------------------------------------------------------------

test("composeRunInspectionSnapshot: no steering locator → steering unavailable, no_steering_locator", () => {
  const snapshot = composeRunInspectionSnapshot({
    target: { repo: "owner/repo", pr: 55 },
    inspectedAt: "2026-05-18T12:00:00Z",
    outerAction: "continue_wait",
    copilotEvidence: makeCopilotEvidence("waiting_for_copilot_review"),
    reviewerEvidence: makeReviewerEvidence("waiting_for_author_followup"),
    existingCheckpoint: null,
    liveAvailability: { copilot: "ok", reviewer: "ok" },
    steeringLocatorPath: null,
    steeringEvidence: null,
    steeringLoadFailed: false,
  });

  assert.equal(snapshot.layers.steering.status, "unavailable");
  assert.equal(snapshot.layers.steering.reason, "no_steering_locator");
  assert.equal(snapshot.layers.steering.locatorPath, undefined);
});

test("composeRunInspectionSnapshot: steering locator given but file missing → no_steering_file", () => {
  const snapshot = composeRunInspectionSnapshot({
    target: { repo: "owner/repo", pr: 55 },
    inspectedAt: "2026-05-18T12:00:00Z",
    outerAction: "continue_wait",
    copilotEvidence: makeCopilotEvidence("waiting_for_copilot_review"),
    reviewerEvidence: makeReviewerEvidence("waiting_for_author_followup"),
    existingCheckpoint: null,
    liveAvailability: { copilot: "ok", reviewer: "ok" },
    steeringLocatorPath: "/tmp/nonexistent/steering.json",
    steeringEvidence: null,
    steeringLoadFailed: false,
  });

  assert.equal(snapshot.layers.steering.status, "unavailable");
  assert.equal(snapshot.layers.steering.reason, "no_steering_file");
  assert.equal(snapshot.layers.steering.locatorPath, undefined);
});

test("composeRunInspectionSnapshot: steering locator given and file loads → available", () => {
  const snapshot = composeRunInspectionSnapshot({
    target: { repo: "owner/repo", pr: 55 },
    inspectedAt: "2026-05-18T12:00:00Z",
    outerAction: "continue_wait",
    copilotEvidence: makeCopilotEvidence("waiting_for_copilot_review"),
    reviewerEvidence: makeReviewerEvidence("waiting_for_author_followup"),
    existingCheckpoint: null,
    liveAvailability: { copilot: "ok", reviewer: "ok" },
    steeringLocatorPath: "/tmp/run-1-steering.json",
    steeringEvidence: {
      runId: "run-1",
      schemaVersion: 1,
      effectiveStack: [],
      queuedEvents: [],
    },
    steeringLoadFailed: false,
    steeringReadback: {
      latestAcknowledgement: null,
      effectiveConstraints: { hardConstraints: [], preferences: [], clarifications: [], stopAtNextSafeGate: false, unknownConstraints: [] },
      pendingSummary: { queuedCount: 0, queuedKinds: [], stopAtNextSafeGateQueued: false },
      stopAtNextSafeGate: { effective: false, queued: false, terminal: false, safePointCategory: "immediate" },
    },
  });

  assert.equal(snapshot.layers.steering.status, "available");
  assert.equal(snapshot.layers.steering.liveSteering.status, "available");
  assert.equal(snapshot.layers.steering.liveSteering.reason, null);
  assert.equal(snapshot.layers.steering.locatorPath, undefined);
  assert.equal(snapshot.layers.steering.latestAcknowledgement, null);
  assert.equal(snapshot.layers.steering.pendingSummary.queuedCount, 0);
  assert.equal(snapshot.layers.steering.stopAtNextSafeGate.effective, false);
  assert.equal("state" in snapshot.layers.steering, false);
});

test("composeRunInspectionSnapshot: steering file exists but snapshot-mode evidence does not advertise live steering", () => {
  const snapshot = composeRunInspectionSnapshot({
    target: { repo: "owner/repo", pr: 55 },
    inspectedAt: "2026-05-18T12:00:00Z",
    outerAction: "continue_wait",
    copilotEvidence: makeCopilotEvidence("waiting_for_copilot_review"),
    reviewerEvidence: makeReviewerEvidence("waiting_for_author_followup"),
    existingCheckpoint: null,
    liveAvailability: { copilot: "ok", reviewer: "ok" },
    evidenceSourceKinds: { copilot: "input", reviewer: "input" },
    steeringLocatorPath: "/tmp/run-1-steering.json",
    steeringEvidence: {
      runId: "run-1",
      schemaVersion: 1,
      effectiveStack: [],
      queuedEvents: [],
    },
    steeringLoadFailed: false,
    steeringReadback: {
      latestAcknowledgement: null,
      effectiveConstraints: { hardConstraints: [], preferences: [], clarifications: [], stopAtNextSafeGate: false, unknownConstraints: [] },
      pendingSummary: { queuedCount: 0, queuedKinds: [], stopAtNextSafeGateQueued: false },
      stopAtNextSafeGate: { effective: false, queued: false, terminal: false, safePointCategory: "immediate" },
    },
  });

  assert.equal(snapshot.layers.steering.status, "unavailable");
  assert.equal(snapshot.layers.steering.reason, "live_steering_unavailable_source_mode");
  assert.equal(snapshot.layers.steering.liveSteering.status, "unavailable");
  assert.equal(snapshot.layers.steering.liveSteering.reason, "live_steering_unavailable_source_mode");
  assert.equal("latestAcknowledgement" in snapshot.layers.steering, false);
});

test("composeRunInspectionSnapshot: a waiting run at a terminal safe point does not advertise live steering", () => {
  const snapshot = composeRunInspectionSnapshot({
    target: { repo: "owner/repo", pr: 55 },
    inspectedAt: "2026-05-18T12:00:00Z",
    outerState: "continue_current_wait",
    outerAllowedTransitions: [],
    outerAction: "continue_wait",
    copilotEvidence: makeCopilotEvidence("review_request_unavailable"),
    reviewerEvidence: makeReviewerEvidence("submitted_review"),
    existingCheckpoint: null,
    liveAvailability: { copilot: "ok", reviewer: "ok" },
    steeringLocatorPath: "/tmp/run-1-steering.json",
    steeringEvidence: { runId: "pr-55", schemaVersion: 1, effectiveStack: [], queuedEvents: [] },
  });

  assert.equal(snapshot.layers.steering.reason, "live_steering_unavailable_terminal_state");
});

test("composeRunInspectionSnapshot: live steering is not refused as terminal for the five handed-off states", () => {
  for (const state of ["low_signal_converged", "round_cap_reached","round_cap_clean_fallback", "internal_tooling_direct_gate", "copilot_unavailable"]) {
    const snapshot = composeRunInspectionSnapshot({
      target: { repo: "owner/repo", pr: 55 },
      inspectedAt: "2026-05-18T12:00:00Z",
      outerState: "handoff_to_copilot_loop",
      outerAllowedTransitions: [],
      outerAction: "reenter_copilot_loop",
      copilotEvidence: makeCopilotEvidence(state),
      reviewerEvidence: makeReviewerEvidence("submitted_review"),
      existingCheckpoint: null,
      liveAvailability: { copilot: "ok", reviewer: "ok" },
      steeringLocatorPath: "/tmp/run-1-steering.json",
      steeringEvidence: { runId: "pr-55", schemaVersion: 1, effectiveStack: [], queuedEvents: [] },
    });

    assert.notEqual(snapshot.layers.steering.reason, "live_steering_unavailable_terminal_state", state);
    assert.equal(snapshot.layers.steering.liveSteering.status, "available", state);
  }
});

test("composeRunInspectionSnapshot: live authoritative terminal state does not advertise live steering", () => {
  const copilotEvidence = makeCopilotEvidence("done");
  copilotEvidence.snapshot.prMerged = true;

  const snapshot = composeRunInspectionSnapshot({
    target: { repo: "owner/repo", pr: 55 },
    inspectedAt: "2026-05-18T12:00:00Z",
    outerState: "done_terminal",
    outerAllowedTransitions: [],
    outerAction: "done",
    copilotEvidence,
    reviewerEvidence: makeReviewerEvidence("waiting_for_review_request"),
    existingCheckpoint: null,
    liveAvailability: { copilot: "ok", reviewer: "ok" },
    steeringLocatorPath: "/tmp/run-1-steering.json",
    steeringEvidence: {
      runId: "pr-55",
      schemaVersion: 1,
      effectiveStack: [],
      queuedEvents: [],
    },
    steeringLoadFailed: false,
    steeringReadback: {
      latestAcknowledgement: null,
      effectiveConstraints: { hardConstraints: [], preferences: [], clarifications: [], stopAtNextSafeGate: false, unknownConstraints: [] },
      pendingSummary: { queuedCount: 0, queuedKinds: [], stopAtNextSafeGateQueued: false },
      stopAtNextSafeGate: { effective: false, queued: false, terminal: true, safePointCategory: "terminal" },
    },
  });

  assert.equal(snapshot.statusClass, STATUS_CLASS.DONE);
  assert.equal(snapshot.layers.steering.status, "unavailable");
  assert.equal(snapshot.layers.steering.reason, "live_steering_unavailable_terminal_state");
  assert.equal(snapshot.layers.steering.liveSteering.status, "unavailable");
  assert.equal(snapshot.layers.steering.liveSteering.reason, "live_steering_unavailable_terminal_state");
  assert.equal("latestAcknowledgement" in snapshot.layers.steering, false);
});

test("composeRunInspectionSnapshot: steering load failed → load_failed reason", () => {
  const snapshot = composeRunInspectionSnapshot({
    target: { repo: "owner/repo", pr: 55 },
    inspectedAt: "2026-05-18T12:00:00Z",
    outerAction: "continue_wait",
    copilotEvidence: makeCopilotEvidence("waiting_for_copilot_review"),
    reviewerEvidence: makeReviewerEvidence("waiting_for_author_followup"),
    existingCheckpoint: null,
    liveAvailability: { copilot: "ok", reviewer: "ok" },
    steeringLocatorPath: "/tmp/bad-steering.json",
    steeringEvidence: null,
    steeringLoadFailed: true,
  });

  assert.equal(snapshot.layers.steering.status, "unavailable");
  assert.equal(snapshot.layers.steering.reason, "load_failed");
  assert.equal(snapshot.layers.steering.locatorPath, undefined);
});

// ---------------------------------------------------------------------------
// Unit tests: schema contract
// ---------------------------------------------------------------------------

test("composeRunInspectionSnapshot: output has stable required top-level fields", () => {
  const snapshot = composeRunInspectionSnapshot({
    target: { repo: "owner/repo", pr: 55 },
    inspectedAt: "2026-05-18T12:00:00Z",
    outerState: "continue_current_wait",
    outerAllowedTransitions: ["continue_current_wait"],
    outerAction: "continue_wait",
    copilotEvidence: makeCopilotEvidence("waiting_for_copilot_review"),
    reviewerEvidence: makeReviewerEvidence("waiting_for_author_followup"),
    existingCheckpoint: null,
    liveAvailability: { copilot: "ok", reviewer: "ok" },
    steeringLocatorPath: null,
    steeringEvidence: null,
    steeringLoadFailed: false,
  });

  const requiredFields = [
    "ok", "schemaVersion", "target", "inspectedAt",
    "activeStateFamily", "outerState", "outerAction", "activeFamilyState",
    "statusClass", "needsAttention", "sourceMode", "trust",
    "evidence", "markers", "loopIterations",
  ];

  for (const field of requiredFields) {
    assert.ok(
      Object.prototype.hasOwnProperty.call(snapshot, field),
      `Missing required field: ${field}`,
    );
  }

  assert.ok(typeof snapshot.evidence.summary === "string");
  assert.ok(Array.isArray(snapshot.evidence.authoritative));
  assert.ok(Array.isArray(snapshot.evidence.checkpoint));
  assert.ok(Array.isArray(snapshot.markers.missing));
  assert.ok(Array.isArray(snapshot.markers.stale));
  assert.ok(Array.isArray(snapshot.markers.conflicts));
});

test("composeRunInspectionSnapshot: outerAction always equals activeFamilyState", () => {
  for (const outerAction of ["continue_wait", "done", "stop", "reenter_copilot_loop", "reenter_reviewer_loop"]) {
    const snapshot = composeRunInspectionSnapshot({
      target: { repo: "owner/repo", pr: 55 },
      inspectedAt: "2026-05-18T12:00:00Z",
      outerAction,
      copilotEvidence: makeCopilotEvidence("waiting_for_copilot_review"),
      reviewerEvidence: makeReviewerEvidence("waiting_for_author_followup"),
      existingCheckpoint: null,
      liveAvailability: { copilot: "ok", reviewer: "ok" },
      steeringLocatorPath: null,
      steeringEvidence: null,
      steeringLoadFailed: false,
    });

    assert.equal(
      snapshot.outerAction,
      snapshot.activeFamilyState,
      `outerAction and activeFamilyState must match for outerAction=${outerAction}`,
    );
  }
});

// ---------------------------------------------------------------------------
// CLI argument parsing unit tests
// ---------------------------------------------------------------------------

test("parseInspectRunCliArgs: parses required flags", () => {
  const opts = parseInspectRunCliArgs(["--repo", "owner/repo", "--pr", "55"]);
  assert.equal(opts.repo, "owner/repo");
  assert.equal(opts.pr, 55);
  assert.equal(opts.steeringStateFile, undefined);
  assert.equal(opts.copilotInputPath, undefined);
  assert.equal(opts.reviewerInputPath, undefined);
  assert.equal(opts.reviewerLogin, undefined);
});

test("parseInspectRunCliArgs: parses all optional flags", () => {
  const opts = parseInspectRunCliArgs([
    "--repo", "owner/repo",
    "--pr", "55",
    "--steering-state-file", "/tmp/steering.json",
    "--copilot-input", "/tmp/copilot.json",
    "--reviewer-input", "/tmp/reviewer.json",
  ]);
  assert.equal(opts.steeringStateFile, "/tmp/steering.json");
  assert.equal(opts.copilotInputPath, "/tmp/copilot.json");
  assert.equal(opts.reviewerInputPath, "/tmp/reviewer.json");
});

test("parseInspectRunCliArgs: missing --repo throws", () => {
  assert.throws(
    () => parseInspectRunCliArgs(["--pr", "55"]),
    /inspect-run requires both --repo <owner\/name> and --pr <number>/,
  );
});

test("parseInspectRunCliArgs: missing --pr throws", () => {
  assert.throws(
    () => parseInspectRunCliArgs(["--repo", "owner/repo"]),
    /inspect-run requires both --repo <owner\/name> and --pr <number>/,
  );
});

test("parseInspectRunCliArgs: invalid --pr (non-numeric) throws", () => {
  assert.throws(
    () => parseInspectRunCliArgs(["--repo", "owner/repo", "--pr", "abc"]),
    /--pr must be a positive integer/,
  );
});

test("parseInspectRunCliArgs: invalid --pr (zero) throws", () => {
  assert.throws(
    () => parseInspectRunCliArgs(["--repo", "owner/repo", "--pr", "0"]),
    /--pr must be a positive integer/,
  );
});

test("parseInspectRunCliArgs: invalid repo slug throws", () => {
  assert.throws(
    () => parseInspectRunCliArgs(["--repo", "notavalidslug", "--pr", "55"]),
    /--repo must match <owner\/name>/,
  );
});


// ---------------------------------------------------------------------------
// Unit tests: lifecycle phase is independent of the loop-iteration fan-out
// ---------------------------------------------------------------------------

// The viewer's page render defers the loop-iteration fan-out while /snapshot.json
// does not, so the two MUST agree on lifecyclePhase or the dashboard contradicts
// its own raw payload on every load. These pin that agreement at the composer.

function composeWithLoopIterations(loopIterations, { copilotEvidence, liveAvailability }) {
  return composeRunInspectionSnapshot({
    target: { repo: "owner/repo", pr: 55 },
    inspectedAt: "2026-05-18T12:00:00Z",
    outerState: "continue_current_wait",
    outerAllowedTransitions: ["continue_current_wait"],
    outerAction: "continue_wait",
    outerReason: undefined,
    copilotEvidence,
    reviewerEvidence: makeReviewerEvidence("waiting_for_author_followup"),
    existingCheckpoint: {},
    liveAvailability,
    steeringLocatorPath: null,
    steeringEvidence: null,
    steeringLoadFailed: false,
    loopIterations,
  });
}

const DEFERRED_LOOP_ITERATIONS = Object.freeze({
  available: false,
  source: "github_pr_timeline",
  reason: "deferred_by_caller",
});

test("composeRunInspectionSnapshot: a deferred fan-out yields the same lifecyclePhase as a full one, for every copilot state", () => {
  const fullIterations = {
    available: true,
    source: "github_pr_timeline",
    unresolvedReviewThreads: 3,
    completedCopilotReviewRounds: 2,
  };

  for (const copilotState of Object.values(COPILOT_STATE)) {
    const evidenceArgs = {
      copilotEvidence: makeCopilotEvidence(copilotState),
      liveAvailability: { copilot: "ok", reviewer: "ok" },
    };
    const deferred = composeWithLoopIterations(DEFERRED_LOOP_ITERATIONS, evidenceArgs);
    const full = composeWithLoopIterations(fullIterations, evidenceArgs);

    assert.equal(
      deferred.lifecyclePhase,
      full.lifecyclePhase,
      `${copilotState}: deferring the fan-out changed the lifecycle phase`,
    );
    assert.deepEqual(deferred.lifecycleAllowedTransitions, full.lifecycleAllowedTransitions);
    // Present evidence resolves the phase from the state map, never from the
    // fan-out — which is why deferring it is safe.
    assert.equal(typeof deferred.lifecyclePhase, "string");
  }
});

test("composeRunInspectionSnapshot: with copilot evidence absent, a deferred fan-out still matches a full one", () => {
  // The only path that reaches the fallback. There is no thread count from any
  // source here, so a deferred and a full inspection must land identically
  // rather than one of them inventing a phase the other does not see.
  const evidenceArgs = { copilotEvidence: null, liveAvailability: { copilot: "failed", reviewer: "ok" } };
  const deferred = composeWithLoopIterations(DEFERRED_LOOP_ITERATIONS, evidenceArgs);
  const unavailable = composeWithLoopIterations(
    { available: false, source: "github_pr_timeline", reason: "requires_live_github_facts" },
    evidenceArgs,
  );

  assert.equal(deferred.lifecyclePhase, unavailable.lifecyclePhase);
  assert.deepEqual(deferred.lifecycleAllowedTransitions, unavailable.lifecycleAllowedTransitions);
});

test("composeRunInspectionSnapshot: the fallback still honors a real unresolved-thread count", () => {
  // Guard against over-simplifying the fallback away: when the caller DID supply
  // a numeric count and evidence is absent, it must still drive the phase.
  const evidenceArgs = { copilotEvidence: null, liveAvailability: { copilot: "failed", reviewer: "ok" } };
  const withThreads = composeWithLoopIterations(
    { available: true, source: "github_pr_timeline", unresolvedReviewThreads: 4 },
    evidenceArgs,
  );
  const withoutThreads = composeWithLoopIterations(
    { available: true, source: "github_pr_timeline", unresolvedReviewThreads: 0 },
    evidenceArgs,
  );

  assert.notEqual(withThreads.lifecyclePhase, withoutThreads.lifecyclePhase);
});

test("inspectRunLoopIterations answers the deferred fragment without a live GitHub fact capture", async () => {
  // The only production path behind /round-metrics.html: both the adapter and
  // the server tests inject over it, so nothing else executes it. A file-backed
  // copilot input costs no `gh` call and still exercises the swallowed evidence
  // load plus the delegation to resolveLoopIterationMetrics.
  assert.deepEqual(
    await inspectRunLoopIterations({ repo: "owner/repo", pr: 1, copilotInputPath: "/nonexistent" }),
    { available: false, source: "github_pr_timeline", reason: "requires_live_github_facts" },
  );

  await assert.rejects(
    inspectRunLoopIterations({ repo: "owner/repo/extra", pr: 1, copilotInputPath: "/nonexistent" }),
    /--repo must match <owner\/name>/,
  );
});

test("a configuration refusal ends the inspection", async () => {
  await withTempDir(async (tempDir) => {
    const env = { ...process.env, GH_HOST: "bad host" };
    const copilotInputPath = path.join(tempDir, "copilot.json");
    await writeJson(copilotInputPath, { prExists: true, prNumber: 7 });
    await assert.rejects(inspectRun({ repo: "o/r", pr: 7 }, { env }), /GH_HOST is not a host name/);
    // With a file for the copilot evidence, the reviewer read is the first request.
    await assert.rejects(inspectRun({ repo: "o/r", pr: 7, copilotInputPath }, { env }), /GH_HOST is not a host name/);
    await assert.rejects(inspectRunLoopIterations({ repo: "o/r", pr: 7 }, { env }), /GH_HOST is not a host name/);
  });
});

test("inspectRun honors includeLoopIterations:false and keeps the full fan-out on by default", async () => {
  // The viewer's page render is the only caller that passes the flag, and the
  // server test asserts what the ADAPTER received, not what inspectRun does with
  // it. Without this, deleting `includeLoopIterations` from the destructure
  // leaves the suite green while every render re-pays the 6-call fan-out.
  await withTempDir(async (tempDir) => {
    const copilotPath = path.join(tempDir, "copilot.json");
    const reviewerPath = path.join(tempDir, "reviewer.json");
    await writeJson(copilotPath, {
      prExists: true,
      prNumber: 55,
      prDraft: false,
      copilotReviewRequestStatus: "requested",
      unresolvedThreadCount: 0,
      ciStatus: "success",
    });
    await writeJson(reviewerPath, { prExists: true, prNumber: 55, prHeadSha: "abc123" });

    // A file-backed copilot input keeps both branches gh-free and still
    // distinguishable: deferred_by_caller vs requires_live_github_facts.
    const options = { repo: "owner/repo", pr: 55, copilotInputPath: copilotPath, reviewerInputPath: reviewerPath };
    const context = { ghCommand: path.join(tempDir, "gh-must-not-run") };

    const deferred = await inspectRun({ ...options, includeLoopIterations: false }, context);
    assert.equal(deferred.loopIterations.reason, "deferred_by_caller");
    assert.equal(deferred.loopIterations.available, false);

    const full = await inspectRun(options, context);
    assert.notEqual(full.loopIterations.reason, "deferred_by_caller");
  });
});

test("inspectRun names config_load_failed instead of a fetch failure when .devloops has an unknown key", async () => {
  await withTempDir(async (tempDir) => {
    const copilotPath = path.join(tempDir, "copilot.json");
    await writeJson(copilotPath, { prExists: true, prNumber: 55, prDraft: false, copilotReviewRequestStatus: "requested", unresolvedThreadCount: 0, ciStatus: "success" });
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\nnot_a_real_key: true\n", "utf8");
    // The package reads answer here too, so none asks for a login.
    useGhBridge(async () => ({ code: 1, stdout: "", stderr: "gh must not run" }));
    const originalCwd = process.cwd();
    process.chdir(tempDir);
    try {
      const snapshot = await inspectRun({ repo: "owner/repo", pr: 55, copilotInputPath: copilotPath, includeLoopIterations: false }, { ghCommand: path.join(tempDir, "gh-must-not-run") });
      assert.equal(snapshot.copilotEvidence, undefined);
      assert.ok(snapshot.markers.missing.includes("live Copilot loop state (config_load_failed)"), JSON.stringify(snapshot.markers));
      const deferred = await inspectRunLoopIterations({ repo: "owner/repo", pr: 55, copilotInputPath: copilotPath }, { ghCommand: path.join(tempDir, "gh-must-not-run") });
      assert.equal(deferred.reason, "config_load_failed");
      const full = await inspectRun({ repo: "owner/repo", pr: 55, copilotInputPath: copilotPath }, { ghCommand: path.join(tempDir, "gh-must-not-run") });
      assert.equal(full.loopIterations.reason, "config_load_failed");
    } finally {
      process.chdir(originalCwd);
    }
  });
});

// ---------------------------------------------------------------------------
// Unit tests: fail-closed lifecycle phase and stale-review state (#2660)
// ---------------------------------------------------------------------------

function composeNonDevLoopStalePr({ existingCheckpoint = null, steeringEvidence = null } = {}) {
  const reviewerSnapshot = {
    prExists: true,
    prNumber: 55,
    prHeadSha: "def456",
    reviewRequested: false,
    submittedReviewPresent: true,
    submittedReviewCommitSha: "abc123",
    submittedReviewState: "COMMENTED",
  };
  const reviewerEvidence = makeReviewerEvidence();
  reviewerEvidence.snapshot = { ...reviewerEvidence.snapshot, ...reviewerSnapshot };
  reviewerEvidence.interpretation = interpretReviewerLoopState(reviewerSnapshot);
  return composeRunInspectionSnapshot({
    target: { repo: "owner/repo", pr: 55 },
    inspectedAt: "2026-05-18T12:00:00Z",
    outerState: "continue_current_wait",
    outerAllowedTransitions: ["continue_current_wait"],
    outerAction: "continue_wait",
    copilotEvidence: makeCopilotEvidence("pr_ready_no_feedback"),
    reviewerEvidence,
    existingCheckpoint,
    liveAvailability: { copilot: "ok", reviewer: "ok" },
    steeringLocatorPath: null,
    steeringEvidence,
    steeringLoadFailed: false,
  });
}

test("composeRunInspectionSnapshot: a ready non-dev-loop PR with a stale review is lifecycle unknown and re_review_needed", () => {
  const snapshot = composeNonDevLoopStalePr();
  assert.equal(snapshot.lifecyclePhase, "unknown");
  assert.deepEqual(snapshot.lifecycleAllowedTransitions, []);
  assert.equal(snapshot.layers.reviewer.currentState, "re_review_needed");
});

test("composeRunInspectionSnapshot: checkpoint or steering evidence keeps the mapped lifecycle phase", () => {
  for (const evidence of [{ existingCheckpoint: {} }, { steeringEvidence: {} }]) {
    const snapshot = composeNonDevLoopStalePr(evidence);
    assert.equal(snapshot.lifecyclePhase, "draft_gate");
    assert.deepEqual(snapshot.lifecycleAllowedTransitions, ["implementation", "feedback_resolution"]);
  }
});
