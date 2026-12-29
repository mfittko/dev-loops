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
});

test("deriveInboxSignal classifies re_review_needed as waiting", () => {
  assert.equal(deriveInboxSignal(staleReviewSnapshot()), "waiting");
});
