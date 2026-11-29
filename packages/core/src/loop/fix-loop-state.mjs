/**
 * Deterministic state machine for one gate fix sequence at PR head H (issue 2787, ADR 0166).
 *
 * Shape mirrors `refinement-grill-state.mjs`: a frozen state vocabulary, a frozen
 * transition table, a snapshot normalizer and a pure interpreter. Every fail-closed
 * state has a sanctioned exit, and the conformance harness proves each state reaches
 * a terminal (`full_gate_round` or `stopped`). Evidence binds to the live head whichever
 * role made the commit: a foreign commit enters the `head_moved` state, which exits to a
 * full gate round.
 */

export const FIX_LOOP_STATE = Object.freeze({
  ACT_PENDING: "act_pending",
  FULL_EMITTED: "full_emitted",
  NO_COMMIT: "no_commit",
  PUSHED: "pushed",
  CI_RED: "ci_red",
  CI_GREEN: "ci_green",
  DELIVERY_INCOMPLETE: "delivery_incomplete",
  DISPOSITION_COMPLETE: "disposition_complete",
  HEAD_MOVED: "head_moved",
  FULL_GATE_ROUND: "full_gate_round",
  STOPPED: "stopped",
});

const S = FIX_LOOP_STATE;

export const FIX_LOOP_TRANSITIONS = Object.freeze({
  [S.ACT_PENDING]: [S.FULL_EMITTED],
  [S.FULL_EMITTED]: [S.PUSHED, S.NO_COMMIT, S.HEAD_MOVED],
  [S.NO_COMMIT]: [S.FULL_GATE_ROUND],
  [S.PUSHED]: [S.CI_GREEN, S.CI_RED, S.HEAD_MOVED],
  [S.CI_RED]: [S.ACT_PENDING, S.HEAD_MOVED],
  [S.CI_GREEN]: [S.DISPOSITION_COMPLETE, S.DELIVERY_INCOMPLETE, S.HEAD_MOVED],
  [S.DELIVERY_INCOMPLETE]: [S.DISPOSITION_COMPLETE, S.FULL_GATE_ROUND, S.HEAD_MOVED],
  [S.DISPOSITION_COMPLETE]: [S.FULL_GATE_ROUND, S.HEAD_MOVED],
  [S.HEAD_MOVED]: [S.FULL_GATE_ROUND, S.DISPOSITION_COMPLETE],
  [S.FULL_GATE_ROUND]: [],
  [S.STOPPED]: [],
});

const NEXT_ACTIONS = Object.freeze({
  [S.ACT_PENDING]: "Emit a full-phase fixer work order for the act items, unresolved threads or red CI",
  [S.FULL_EMITTED]: "Wait for the fixer to commit and push the candidate, and confirm the remote head equals it",
  [S.NO_COMMIT]: "Run a full gate round on the unchanged head",
  [S.PUSHED]: "Wait for CI to settle on the pushed candidate",
  [S.CI_RED]: "Route the failing checks into a fixer order as a CI-failure source",
  [S.CI_GREEN]: "Run the verifier with --construct, then verify the tool-built report",
  [S.DELIVERY_INCOMPLETE]: "Re-enter delivery with --completion-only at the live head, or run a full gate round",
  [S.DISPOSITION_COMPLETE]: "Run a full gate round on the live head",
  [S.HEAD_MOVED]: "Run a full gate round on the live head",
  [S.FULL_GATE_ROUND]: "The gate reviews the live head in full",
  [S.STOPPED]: "Operator stop; no further fix actions",
});

const CI_STATUSES = new Set(["pending", "green", "red"]);
const REPORT_STATUSES = new Set(["none", "complete", "stale", "superseded"]);

/**
 * @param {object} raw
 * @returns {object}
 */
export function normalizeFixLoopSnapshot(raw) {
  if (!raw || typeof raw !== "object") {
    throw new Error("Snapshot must be a non-null object");
  }
  return {
    stopped: Boolean(raw.stopped),
    // a commit the active order did not make landed (developer, CI fix, base merge, amend)
    headMoved: Boolean(raw.headMoved),
    // the head is routed on to a full gate round
    sequenceClosed: Boolean(raw.sequenceClosed),
    // a complete checkpoint carries to a descendant head (ahead only)
    dispositionCarried: Boolean(raw.dispositionCarried),
    fullGateStarted: Boolean(raw.fullGateStarted),
    // a posted verdict holds act items, unresolved threads or a red CI result
    actPending: Boolean(raw.actPending),
    noCommit: Boolean(raw.noCommit),
    fullEmitted: Boolean(raw.fullEmitted),
    pushed: Boolean(raw.pushed),
    ciStatus: CI_STATUSES.has(raw.ciStatus) ? raw.ciStatus : "pending",
    reportStatus: REPORT_STATUSES.has(raw.reportStatus) ? raw.reportStatus : "none",
  };
}

/**
 * Interpret one fix-sequence snapshot as exactly one state plus its sanctioned exits.
 * `reason` is `descendant_carry` or null.
 *
 * @param {object} snapshot
 * @returns {{state: string, allowedTransitions: string[], nextAction: string, reason: string|null}}
 */
export function interpretFixLoopState(snapshot) {
  const s = normalizeFixLoopSnapshot(snapshot);
  let state;
  let reason = null;

  if (s.stopped) {
    state = S.STOPPED;
  } else if (s.fullGateStarted) {
    state = S.FULL_GATE_ROUND;
  } else if (s.headMoved) {
    if (s.dispositionCarried) {
      state = S.DISPOSITION_COMPLETE;
      reason = "descendant_carry";
    } else {
      state = s.sequenceClosed ? S.FULL_GATE_ROUND : S.HEAD_MOVED;
    }
  } else if (s.noCommit) {
    state = s.sequenceClosed ? S.FULL_GATE_ROUND : S.NO_COMMIT;
  } else if (s.pushed) {
    if (s.ciStatus === "red") state = S.CI_RED;
    else if (s.ciStatus === "pending") state = S.PUSHED;
    else if (s.reportStatus === "complete") state = S.DISPOSITION_COMPLETE;
    else if (s.reportStatus === "none") state = S.CI_GREEN;
    else state = S.DELIVERY_INCOMPLETE;
  } else if (s.fullEmitted) {
    state = S.FULL_EMITTED;
  } else {
    // ponytail: nothing to fix and no open order is the full-gate fallback authority.
    state = s.actPending ? S.ACT_PENDING : S.FULL_GATE_ROUND;
  }

  return { state, allowedTransitions: [...FIX_LOOP_TRANSITIONS[state]], nextAction: NEXT_ACTIONS[state], reason };
}
