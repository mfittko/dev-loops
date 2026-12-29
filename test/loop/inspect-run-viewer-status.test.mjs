import assert from "node:assert/strict";
import { test } from "bun:test";

import { deriveInboxSignal, summarizeCurrentPrStatus } from "../../scripts/loop/inspect-run-viewer/run-state.mts";

function staleReviewSnapshot() {
  return {
    ok: true,
    outerState: "continue_current_wait",
    outerAction: "continue_wait",
    lifecyclePhase: "unknown",
    lifecycleAllowedTransitions: [],
    layers: {
      copilot: { currentState: "pr_ready_no_feedback" },
      reviewer: { currentState: "re_review_needed", submittedReviewState: "COMMENTED", approvedOnCurrentHead: false },
    },
  };
}

test("summarizeCurrentPrStatus surfaces re_review_needed as a re-review headline", () => {
  const summary = summarizeCurrentPrStatus(staleReviewSnapshot());
  assert.equal(summary.label, "Re-review needed");
  assert.equal(summary.summary, "The latest submitted review predates the current head commit.");
  assert.equal(summary.nextAction, "Request a fresh review on the current head.");
});

test("summarizeCurrentPrStatus names a state that had the general text", () => {
  const snapshot = {
    outerState: "handoff_to_copilot_loop",
    outerAction: "reenter_copilot_loop",
    layers: { copilot: { currentState: "pr_draft" } },
  };
  assert.equal(summarizeCurrentPrStatus(snapshot).label, "Draft pull request");
  assert.equal(summarizeCurrentPrStatus({ layers: { copilot: { currentState: "pr_draft" } } }).label, "Draft pull request");
});

test("summarizeCurrentPrStatus names the stop states that the outer text would hide", () => {
  const stop = { outerState: "stop_needs_human", outerAction: "stop", needsAttention: true };
  const rows = [
    [{ ...stop, layers: { copilot: { currentState: "review_request_unavailable" } } }, "Copilot review unavailable"],
    [{ ...stop, layers: { copilot: { currentState: "blocked_needs_user_decision" } } }, "Blocked on a user decision"],
    [{ ...stop, layers: { copilot: { currentState: "waiting_for_ci" }, reviewer: { currentState: "blocked_needs_user_decision" } } }, "Reviewer loop blocked"],
    [{ ...stop, layers: { copilot: { currentState: "pr_draft" } } }, "Needs attention"],
    [{ needsAttention: true, layers: { copilot: { currentState: "no_pr" }, reviewer: { currentState: "waiting_for_review_request" } } }, "No pull request"],
  ];
  for (const [snapshot, label] of rows) assert.equal(summarizeCurrentPrStatus(snapshot).label, label);
});

test("deriveInboxSignal classifies re_review_needed as waiting", () => {
  assert.equal(deriveInboxSignal(staleReviewSnapshot()), "waiting");
});
