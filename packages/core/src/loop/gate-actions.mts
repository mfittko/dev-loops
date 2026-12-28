// The gate actions and what each one means outside the gate decision. A leaf: it imports nothing.

export const PR_CHECKPOINT_ACTION = Object.freeze({
  RUN_DRAFT_GATE: "run_draft_gate",
  MARK_READY_FOR_REVIEW: "mark_ready_for_review",
  RESOLVE_ADR_TRIPWIRE: "resolve_adr_tripwire",
  REQUEST_COPILOT_REVIEW: "request_copilot_review",
  WAIT_FOR_COPILOT_REVIEW: "wait_for_copilot_review",
  WAIT_FOR_CI: "wait_for_ci",
  ADDRESS_REVIEW_FEEDBACK: "address_review_feedback",
  REPLY_RESOLVE_REVIEW_THREADS: "reply_resolve_review_threads",
  REREQUEST_COPILOT_REVIEW: "rerequest_copilot_review",
  RESOLVE_MERGE_CONFLICTS: "resolve_merge_conflicts",
  RUN_PRE_APPROVAL_GATE: "run_pre_approval_gate",
  AWAIT_FINAL_HUMAN_APPROVAL: "await_final_human_approval",
  DECLARE_MERGE_READY: "declare_merge_ready",
  RECONCILE_DRAFT_GATE: "reconcile_draft_gate",
  REPORT_BLOCKED: "report_blocked",
  REPORT_DONE: "report_done",
  RUN_UI_E2E_SUITE: "run_ui_e2e_suite",
  RECORD_DESIGNER_REVIEW: "record_designer_review",
  // The hand-back route for red CI; the evaluator never returns it.
  FIX_CI_FAILURE: "fix_ci_failure",
  // GATE-EXEC-FIXER-DISPOSITION-BOUNDARY: the action name the pure evaluator
  // and verify-fixer-disposition.mjs report. Gate coordination no longer routes
  // on it (advisory, ADR 0155).
  COMPLETE_FIXER_DISPOSITION: "complete_fixer_disposition",
});

export type GateAction = (typeof PR_CHECKPOINT_ACTION)[keyof typeof PR_CHECKPOINT_ACTION];

export interface GateActionTraits {
  /** The operator wait that the loop board shows; null when the operator has nothing to do. `report_blocked` shows it only with a `blockedOn`. */
  boardLabel: string | null;
  /** An accepted coordinator hand-back with this action parks the board card. */
  park: boolean;
  /** A coordinator runs this action in the same run at a round boundary. */
  routine: boolean;
  /** `loop gate-coordination` releases the runner claim at this action. */
  releasesClaim: boolean;
}

const traits = (boardLabel: string | null, park: boolean, routine: boolean, releasesClaim: boolean): GateActionTraits =>
  Object.freeze({ boardLabel, park, routine, releasesClaim });

// The type requires one row for each action.
export const GATE_ACTION_TRAITS: Readonly<Record<GateAction, GateActionTraits>> = Object.freeze({
  //                            board label              park   routine releasesClaim
  run_draft_gate:               traits(null,                    false, true,  false),
  mark_ready_for_review:        traits(null,                    false, true,  false),
  resolve_adr_tripwire:         traits("ADR tripwire decision", false, false, true),
  request_copilot_review:       traits(null,                    false, false, false),
  wait_for_copilot_review:      traits(null,                    false, false, false),
  wait_for_ci:                  traits(null,                    false, true,  false),
  address_review_feedback:      traits(null,                    false, true,  false),
  reply_resolve_review_threads: traits(null,                    false, false, false),
  rerequest_copilot_review:     traits(null,                    false, false, false),
  resolve_merge_conflicts:      traits(null,                    false, false, false),
  run_pre_approval_gate:        traits(null,                    false, true,  false),
  await_final_human_approval:   traits("approve merge",         true,  false, true),
  declare_merge_ready:          traits(null,                    false, false, true),
  reconcile_draft_gate:         traits(null,                    false, false, false),
  report_blocked:               traits("unblock",               true,  false, true),
  report_done:                  traits(null,                    false, false, true),
  run_ui_e2e_suite:             traits(null,                    false, false, false),
  record_designer_review:       traits(null,                    false, false, false),
  fix_ci_failure:               traits(null,                    false, false, false),
  complete_fixer_disposition:   traits(null,                    false, false, false),
} satisfies Record<GateAction, GateActionTraits>);

/** The actions whose trait `flag` is set, in the order of the table. */
export const gateActionsWith = (flag: "park" | "routine" | "releasesClaim"): GateAction[] =>
  (Object.keys(GATE_ACTION_TRAITS) as GateAction[]).filter((action) => GATE_ACTION_TRAITS[action][flag]);
