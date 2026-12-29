// One table for how the viewer reads each run state, and the one rule for the inbox signal.
import { OUTER_STATE } from "@dev-loops/core/loop/conductor-routing";
import type { STATE } from "@dev-loops/core/loop/copilot-loop-state";
import type { REVIEWER_STATE } from "@dev-loops/core/loop/reviewer-loop-state";

import { formatStateToken, humanizeStateToken, normalizeInboxSignal, titleCaseWords } from "./shared.mts";
import type { InboxSignal, ViewerSnapshot } from "./shared.mts";

export interface StatusText {
  label: string;
  summary: string;
  nextAction: string;
}

interface StateRow extends StatusText {
  // "handoff" shows attention, but yields to the gate and waiting signals.
  signal: "attention" | "waiting" | "pending" | "ready" | "handoff" | null;
  mode?: "waiting" | "active";
}

type Rows<T extends Record<string, string>> = Record<T[keyof T], StateRow>;

const PR_COMPLETE: StatusText = {
  label: "PR complete",
  summary: "The current inspection says this PR is in a terminal done state.",
  nextAction: "Confirm merge/readiness context or inspect the raw snapshot for terminal evidence.",
};

const OUTER_ROWS: Rows<typeof OUTER_STATE> = {
  needs_reconcile: {
    label: "Needs reconcile",
    summary: "The authoritative outer state is needs_reconcile, which means the current inputs are ambiguous, conflicting, or insufficient.",
    nextAction: "Reconcile the conflicting state before trusting the current routing result.",
    signal: "attention",
  },
  stay_with_current_live_owner: {
    label: "Live owner already active",
    summary: "The authoritative outer state is stay_with_current_live_owner, so the loop should not issue a new handoff yet.",
    nextAction: "Wait for the live owner to progress the run, then refresh the inspection.",
    signal: null,
    mode: "waiting",
  },
  stop_needs_human: {
    label: "Needs attention",
    summary: "The authoritative outer state is stop_needs_human, so automated progress should stop until a human resolves the blocking condition.",
    nextAction: "Read the stop reason, trust markers, and layer summaries before proceeding.",
    signal: "attention",
  },
  done_terminal: { ...PR_COMPLETE, signal: "ready" },
  continue_current_wait: {
    label: "Waiting for follow-up",
    summary: "The authoritative outer state is continue_current_wait, so the loop should remain in its durable wait path for now.",
    nextAction: "Refresh after new review, CI, or author activity lands.",
    signal: null,
    mode: "waiting",
  },
  handoff_to_copilot_loop: {
    label: "Copilot loop needs action",
    summary: "The authoritative outer state is handoff_to_copilot_loop, so the next meaningful work is in the Copilot lane.",
    nextAction: "Inspect the Copilot state and act on the requested follow-up.",
    signal: "handoff",
    mode: "active",
  },
  handoff_to_reviewer_loop: {
    label: "Reviewer loop needs action",
    summary: "The authoritative outer state is handoff_to_reviewer_loop, so the next meaningful work is in the reviewer lane.",
    nextAction: "Inspect the reviewer state and act on the requested follow-up.",
    signal: "handoff",
    mode: "active",
  },
};

const COPILOT_ROWS: Rows<typeof STATE> = {
  no_pr: {
    label: "No pull request",
    summary: "No open pull request exists for this work.",
    nextAction: "Open a pull request, then refresh the inspection.",
    signal: null,
  },
  pr_draft: {
    label: "Draft pull request",
    summary: "The pull request is still a draft, so no Copilot review is due yet.",
    nextAction: "Run the draft_gate, then mark the pull request ready for review.",
    signal: null,
  },
  pr_ready_no_feedback: {
    label: "Ready for first review",
    summary: "The pull request is ready for review and has no Copilot review request or feedback yet.",
    nextAction: "Request a Copilot review.",
    signal: null,
  },
  waiting_for_copilot_review: {
    label: "Waiting for Copilot review",
    summary: "Copilot review has been requested and the PR is waiting for new review activity.",
    nextAction: "Wait for Copilot review or refresh the snapshot after review activity lands.",
    signal: "waiting",
    mode: "waiting",
  },
  unresolved_feedback_present: {
    label: "Needs author fixes",
    summary: "Copilot has unresolved feedback on the current PR head.",
    nextAction: "Address the feedback, then reply to and resolve each addressed thread.",
    signal: "attention",
  },
  already_fixed_needs_reply_resolve: {
    label: "Fixes applied; threads still need resolution",
    summary: "Local fixes appear applied, but GitHub review threads still need reply/resolve follow-up.",
    nextAction: "Reply to and resolve the addressed review threads before requesting another Copilot pass.",
    signal: "attention",
  },
  ready_to_rerequest_review: {
    label: "Ready to re-request Copilot review",
    summary: "The current head looks clean enough for another Copilot pass or final confirmation.",
    nextAction: "Re-request Copilot review only after the smallest honest local validation is green, or confirm the PR is done.",
    signal: null,
  },
  low_signal_converged: {
    label: "Review rounds converged",
    summary: "Recent Copilot rounds produced little actionable feedback, so the loop stops re-requesting review.",
    nextAction: "Run or confirm the current-head pre_approval_gate.",
    signal: null,
  },
  review_request_unavailable: {
    label: "Copilot review unavailable",
    summary: "The Copilot review request returned unavailable.",
    nextAction: "Stop and report. Do not wait for a Copilot review.",
    signal: null,
  },
  waiting_for_ci: {
    label: "Waiting for CI",
    summary: "The current head has progressed past review but is still waiting on CI readiness.",
    nextAction: "Wait for CI to complete or become available.",
    signal: "pending",
    mode: "waiting",
  },
  blocked_needs_user_decision: {
    label: "Blocked on a user decision",
    summary: "An unexpected failure stopped the loop, and it needs a user decision.",
    nextAction: "Read the stop reason, then decide how to continue.",
    signal: null,
  },
  done: { ...PR_COMPLETE, signal: null },
  round_cap_reached: {
    label: "Round cap reached",
    summary: "Copilot review rounds are exhausted for this PR head while unresolved feedback or CI problems still block convergence, so no further Copilot re-requests are possible.",
    nextAction: "Resolve the remaining feedback or CI blockers without requesting another Copilot review.",
    signal: null,
  },
  round_cap_clean_fallback: {
    label: "Round cap reached",
    summary: "Copilot review rounds are exhausted for this clean PR head, so the loop should move to pre_approval_gate instead of requesting another Copilot review.",
    nextAction: "Run or confirm the current-head pre_approval_gate rather than re-requesting Copilot review.",
    signal: null,
  },
  internal_tooling_direct_gate: {
    label: "Direct to the pre-approval gate",
    summary: "This internal-tooling pull request skips the Copilot review.",
    nextAction: "Run or confirm the current-head pre_approval_gate.",
    signal: null,
  },
  copilot_unavailable: {
    label: "Copilot unavailable",
    summary: "Copilot accepted review requests that never became observable.",
    nextAction: "Run or confirm the current-head pre_approval_gate without Copilot.",
    signal: null,
  },
};

function activeReviewerRow(state: string): StateRow {
  return {
    label: "Reviewer loop active",
    summary: `Reviewer lane is currently at ${humanizeStateToken(state)}.`,
    nextAction: "Follow the reviewer lane details below and refresh after the next review event.",
    signal: null,
    mode: "active",
  };
}

const REVIEWER_ROWS: Rows<typeof REVIEWER_STATE> = {
  waiting_for_review_request: {
    label: "Waiting for a review request",
    summary: "No review request is active for this pull request.",
    nextAction: "Refresh after a review request arrives.",
    signal: null,
  },
  review_requested: activeReviewerRow("review_requested"),
  determine_review_plan: activeReviewerRow("determine_review_plan"),
  reviews_running: activeReviewerRow("reviews_running"),
  merge_results: activeReviewerRow("merge_results"),
  draft_review_ready: activeReviewerRow("draft_review_ready"),
  draft_review_posted: activeReviewerRow("draft_review_posted"),
  waiting_for_user_submit: activeReviewerRow("waiting_for_user_submit"),
  submitted_review: activeReviewerRow("submitted_review"),
  re_review_needed: {
    label: "Re-review needed",
    summary: "The latest submitted review predates the current head commit.",
    nextAction: "Request a fresh review on the current head.",
    signal: "waiting",
    mode: "waiting",
  },
  waiting_for_author_followup: {
    label: "Waiting for author follow-up",
    summary: "Reviewer work is done for this round and the PR is waiting on author-side changes.",
    nextAction: "Wait for author commits or refresh after follow-up lands.",
    signal: "waiting",
    mode: "waiting",
  },
  waiting_for_re_request: {
    label: "Waiting for reviewer re-request",
    summary: "Reviewer work is paused until a new explicit review request arrives.",
    nextAction: "Wait for a reviewer re-request after follow-up commits.",
    signal: "waiting",
    mode: "waiting",
  },
  review_invalidated: activeReviewerRow("review_invalidated"),
  blocked_needs_user_decision: {
    label: "Reviewer loop blocked",
    summary: "The reviewer loop stopped, and it needs a user decision.",
    nextAction: "Read the reviewer lane details, then decide how to continue.",
    signal: null,
  },
};

function rowOf<K extends string>(rows: Record<K, StateRow>, state: string): StateRow | undefined {
  return Object.hasOwn(rows, state) ? rows[state as K] : undefined;
}

function readStates(snapshot: ViewerSnapshot) {
  const copilotState = formatStateToken(snapshot.layers?.copilot?.currentState);
  const reviewerState = formatStateToken(snapshot.layers?.reviewer?.currentState);
  const outerState = formatStateToken(snapshot.outerState, "unknown");
  const outer = rowOf(OUTER_ROWS, outerState);
  const copilot = rowOf(COPILOT_ROWS, copilotState);
  const reviewer = rowOf(REVIEWER_ROWS, reviewerState);
  return {
    copilotState,
    reviewerState,
    outerState,
    outerAction: formatStateToken(snapshot.outerAction, "unknown"),
    statusClass: formatStateToken(snapshot.statusClass, "unknown"),
    converged: snapshot.layers?.copilot?.sameHeadCleanConverged === true
      || formatStateToken(snapshot.layers?.copilot?.loopDisposition) === "clean_converged",
    outer,
    copilot,
    reviewer,
    rows: [outer, copilot, reviewer],
  };
}

export function inboxSignalFromListFacts({ state, isDraft, attention, pending, ready }: {
  state: string;
  isDraft: boolean;
  attention: boolean;
  pending: boolean;
  ready: boolean;
}): InboxSignal {
  if (state === "closed" || state === "merged") return "closed";
  if (attention) return "attention";
  if (pending || isDraft) return "pending";
  if (ready) return "ready";
  return "waiting";
}

// The list and the detail both call this: the snapshot facts win, and the signal
// from the list facts stands in while no snapshot exists.
export function deriveInboxSignal(snapshot: ViewerSnapshot | null | undefined, listSignal?: string | null): InboxSignal {
  if (!snapshot) {
    return normalizeInboxSignal(listSignal);
  }

  const { outerAction, statusClass, converged, rows } = readStates(snapshot);
  const has = (signal: StateRow["signal"]) => rows.some((row) => row?.signal === signal);

  if (snapshot.needsAttention === true || outerAction === "stop" || statusClass === "blocked" || has("attention")) {
    return "attention";
  }
  if (converged) return "gate";
  if (has("waiting")) return "waiting";
  if (has("handoff") || outerAction === "reenter_copilot_loop" || outerAction === "reenter_reviewer_loop") return "attention";
  if (has("pending")) return "pending";
  if (has("ready") || statusClass === "done") return "ready";
  return snapshot.sourceMode === "unavailable" ? "unknown" : "waiting";
}

export function summarizeCurrentPrMode(snapshot: ViewerSnapshot | null | undefined) {
  if (!snapshot) {
    return null;
  }
  if (deriveInboxSignal(snapshot) === "ready") {
    return { emoji: "✅", label: "Approved" };
  }
  const { outerAction, rows } = readStates(snapshot);
  if (outerAction === "continue_wait" || rows.some((row) => row?.mode === "waiting")) {
    return { emoji: "⏳", label: "Waiting state" };
  }
  if (outerAction === "reenter_copilot_loop" || outerAction === "reenter_reviewer_loop" || rows.some((row) => row?.mode === "active")) {
    return { emoji: "🔁", label: "Active loop" };
  }
  return null;
}

// These outer states speak for the run before any inner-loop state does.
const LEADING_OUTER_STATES: ReadonlySet<string> = new Set([
  OUTER_STATE.NEEDS_RECONCILE,
  OUTER_STATE.STAY_WITH_CURRENT_LIVE_OWNER,
  OUTER_STATE.STOP_NEEDS_HUMAN,
  OUTER_STATE.DONE_TERMINAL,
]);

function statusText({ label, summary, nextAction }: StatusText): StatusText {
  return { label, summary, nextAction };
}

export function summarizeCurrentPrStatus(snapshot: ViewerSnapshot | null | undefined): StatusText {
  if (!snapshot) {
    return {
      label: "Snapshot unavailable",
      summary: "Unable to determine the current PR state yet.",
      nextAction: "Reload the snapshot or open /snapshot.json for the raw error payload.",
    };
  }

  const { copilotState, reviewerState, outerState, outerAction, statusClass, converged, outer, copilot, reviewer } = readStates(snapshot);

  // The router maps these inner stop states to stop_needs_human, so their rows say more than the outer text.
  if (outerState === OUTER_STATE.STOP_NEEDS_HUMAN) {
    if (copilot && (copilotState === "review_request_unavailable" || copilotState === "blocked_needs_user_decision")) return statusText(copilot);
    if (reviewer && reviewerState === "blocked_needs_user_decision") return statusText(reviewer);
  }
  if (outer && LEADING_OUTER_STATES.has(outerState)) return statusText(outer);
  if (copilot && (copilotState === "round_cap_clean_fallback" || copilotState === "round_cap_reached")) return statusText(copilot);
  if (statusClass === "done" || outerAction === "done" || copilotState === "done") return { ...PR_COMPLETE };
  if (copilot && (copilotState === "unresolved_feedback_present"
    || copilotState === "already_fixed_needs_reply_resolve"
    || copilotState === "waiting_for_copilot_review")) {
    return statusText(copilot);
  }

  if (copilotState === "ready_to_rerequest_review" && (converged || snapshot.layers?.copilot?.terminal === true)) {
    return snapshot.layers?.reviewer?.approvedOnCurrentHead === true
      ? {
        label: "Clean reviews present; gate evidence still required",
        summary: "The current head has both a clean submitted Copilot review and an approved human review, but approval or merge suggestions still require explicit current-head pre_approval_gate evidence.",
        nextAction: "Confirm or rerun the current-head pre_approval_gate before any approval or merge recommendation.",
      }
      : {
        label: "Copilot pass complete; gate evidence still required",
        summary: "The current head already has a clean submitted Copilot review with no unresolved feedback, but that alone is not enough for an approval or merge suggestion.",
        nextAction: "Confirm or rerun the current-head pre_approval_gate before any approval or merge recommendation, or wait for a meaningful remediation event before requesting another Copilot pass.",
      };
  }
  if (copilot && copilotState === "ready_to_rerequest_review") return statusText(copilot);

  if (reviewer && reviewerState !== "waiting_for_review_request" && reviewerState !== "blocked_needs_user_decision") {
    return statusText(reviewer);
  }
  if (copilot && copilotState === "waiting_for_ci") return statusText(copilot);

  // A missing PR has no outer state.
  if (outerState === "unknown" && copilot && copilotState === "no_pr") return statusText(copilot);
  if (outerState === "unknown" && snapshot.needsAttention) {
    return {
      label: "Needs attention",
      summary: "The current snapshot is not authoritative enough to collapse to one trusted outer state.",
      nextAction: "Check trust markers and layer summaries before acting on this snapshot.",
    };
  }
  if (outerAction === "stop" || statusClass === "blocked") {
    return {
      label: "Needs attention",
      summary: "The inspection found a blocked or stop-like state, but the authoritative outer state was not specific enough to classify it more narrowly here.",
      nextAction: "Read the stop reason, trust markers, and layer summaries before proceeding.",
    };
  }
  // A named Copilot state says more than the outer wait or handoff text below.
  if (copilot && copilotState !== "blocked_needs_user_decision") return statusText(copilot);
  if (outerState === OUTER_STATE.CONTINUE_CURRENT_WAIT || outerAction === "continue_wait") {
    return statusText(OUTER_ROWS.continue_current_wait);
  }
  if (outerState === OUTER_STATE.HANDOFF_TO_COPILOT_LOOP || outerAction === "reenter_copilot_loop") {
    return statusText(OUTER_ROWS.handoff_to_copilot_loop);
  }
  if (outerState === OUTER_STATE.HANDOFF_TO_REVIEWER_LOOP || outerAction === "reenter_reviewer_loop") {
    return statusText(OUTER_ROWS.handoff_to_reviewer_loop);
  }

  const late = copilot ?? (copilotState === "not present" ? reviewer : undefined);
  if (late) return statusText(late);

  const fallbackState = copilotState === "not present" ? (outerState === "unknown" ? outerAction : outerState) : copilotState;
  return {
    label: titleCaseWords(humanizeStateToken(fallbackState)),
    summary: "The viewer could not collapse this to a narrower plain-English status than the current exported loop states.",
    nextAction: "Use the current-state banner fields plus the graph and summaries below.",
  };
}
