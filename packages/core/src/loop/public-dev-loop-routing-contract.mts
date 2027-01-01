/**
 * Public dev-loop façade routing contract.
 *
 * This evaluator models the first-slice public entrypoint contract from issue #86:
 * - one public entrypoint: `dev-loop`
 * - one canonical current-state shape
 * - deterministic routing to internal strategy families
 * - no legacy compatibility entrypoint projection in routed results
 *
 * The evaluator is intentionally pure and side-effect free. It does not inspect
 * GitHub or local state itself; callers may provide the authoritative current
 * state they have already detected, or omit it for explicit start intents where
 * the router can synthesize a minimal canonical state from the requested target.
 */

export const PUBLIC_DEV_LOOP_ENTRYPOINT = "dev-loop";

export const DEV_LOOP_PUBLIC_INTENT = Object.freeze({
  START_ON_ISSUE: "start_on_issue",
  CONTINUE_ON_PR: "continue_on_pr",
  START_ISSUE_LOCALLY: "start_issue_locally",
  START_ISSUE_LOCALLY_THEN_CONTINUE: "start_issue_locally_then_continue",
  CONTINUE_CURRENT: "continue_current",
  AUTO_CONTINUE_CURRENT: "auto_continue_current",
  INSPECT_STATE: "inspect_state",
  REVIEW_PR: "review_pr",
  REVIEW_PR_UI: "review_pr_ui",
  REFINE_ISSUE_UX: "refine_issue_ux",
});

export const DEV_LOOP_TARGET_KIND = Object.freeze({
  ISSUE: "issue",
  PR: "pr",
  LOCAL_BRANCH: "local_branch",
  LOCAL_PHASE: "local_phase",
});

export const DEV_LOOP_ACTOR = Object.freeze({
  LOCAL: "local",
  COPILOT: "copilot",
  EXTERNAL_HUMAN: "external_human",
  REVIEWER: "reviewer",
  MAINTAINER: "maintainer",
  USER: "user",
});

export const DEV_LOOP_STATUS = Object.freeze({
  ACTIVE: "active",
  WAITING: "waiting",
  BLOCKED: "blocked",
  APPROVAL_READY: "approval_ready",
  MERGE_READY: "merge_ready",
  DONE: "done",
});

export const DEV_LOOP_AUTHORIZATION = Object.freeze({
  AUTHORIZED: "authorized",
  NEEDS_CONFIRMATION: "needs_confirmation",
  NOT_AUTHORIZED: "not_authorized",
});

export const DEV_LOOP_ROUTE_KIND = Object.freeze({
  ROUTE: "route",
  WAIT: "wait",
  STOP: "stop",
  INSPECT: "inspect",
  NEEDS_RECONCILE: "needs_reconcile",
});

export const DEV_LOOP_GATE = Object.freeze({
  STOP_BLOCKED_OR_NOT_AUTHORIZED: "stop_blocked_or_not_authorized",
  STOP_DONE_TERMINAL: "stop_done_terminal",
  FINAL_APPROVAL: "final_approval",
  WAITING_FOR_MERGE_AUTHORIZATION: "waiting_for_merge_authorization",
  WAIT_WATCH: "wait_watch",
  LOCAL_IMPLEMENTATION: "local_implementation",
  ISSUE_INTAKE: "issue_intake",
  EXTERNAL_PR_FOLLOWUP: "external_pr_followup",
  REVIEWER_FIXER: "reviewer_fixer",
  COPILOT_PR_FOLLOWUP: "copilot_pr_followup",
  UI_REVIEW: "ui_review",
  UX_REFINE: "ux_refine",
  REVIEW: "review",
  FAIL_CLOSED_RECONCILE: "fail_closed_reconcile",
});

export const INTERNAL_DEV_LOOP_STRATEGY = Object.freeze({
  LOCAL_IMPLEMENTATION: "local_implementation",
  ISSUE_INTAKE: "issue_intake",
  COPILOT_PR_FOLLOWUP: "copilot_pr_followup",
  EXTERNAL_PR_FOLLOWUP: "external_pr_followup",
  REVIEWER_FIXER: "reviewer_fixer",
  WAIT_WATCH: "wait_watch",
  FINAL_APPROVAL: "final_approval",
  UI_REVIEW: "ui_review",
  UX_REFINE: "ux_refine",
  REVIEW: "review",
  NONE: null,
});

/** The code of the fail-closed `nextAction` of a reconcile bundle and envelope; consumers compare it, never the wording. */
export const RECONCILE_NEXT_ACTION_CODE = "reconcile";
/** The code of a startup stop that no envelope carries: the envelope check refuses it, and a new `loop startup` is the recovery. */
export const STARTUP_REFUSED_NEXT_ACTION_CODE = "startup_refused";

export interface DevLoopStrategyRow {
  /** The startup requires the sole-owner assignee before it starts this strategy. */
  ownershipGate: boolean;
  asyncDispatch: boolean;
  /** `startup_isolated`: startup refuses outside a linked worktree. `bound`: the envelope names the worktree. `provisioned`: the route acquires its own checkout. `none`: no worktree. */
  worktree: "startup_isolated" | "bound" | "provisioned" | "none";
  /** Used when `autonomy.stopAt` is not set. */
  stopRules: readonly string[];
  requiredReads: readonly string[];
  /** Set when the router branch of the strategy has no condition of its own. */
  route?: Readonly<{ nextAction: string; reason: string }>;
}

const PUBLIC_CONTRACT_READ = "skills/docs/public-dev-loop-contract.md";
const PR_FOLLOWUP_READS = Object.freeze([
  PUBLIC_CONTRACT_READ,
  "skills/copilot-pr-followup/SKILL.md",
  "skills/docs/copilot-loop-operations.md",
]);

function strategyRow(row: DevLoopStrategyRow) {
  return Object.freeze({
    ...row,
    stopRules: Object.freeze(row.stopRules),
    requiredReads: Object.freeze(row.requiredReads),
    ...(row.route ? { route: Object.freeze(row.route) } : {}),
  });
}

/** One row for each internal strategy. Router, startup and envelope read it. */
export const DEV_LOOP_STRATEGY_TRAITS: Readonly<Record<string, Readonly<DevLoopStrategyRow> | undefined>> = Object.freeze({
  [INTERNAL_DEV_LOOP_STRATEGY.LOCAL_IMPLEMENTATION]: strategyRow({
    ownershipGate: true,
    asyncDispatch: false,
    worktree: "startup_isolated",
    stopRules: [],
    requiredReads: [PUBLIC_CONTRACT_READ, "skills/local-implementation/SKILL.md"],
    route: {
      nextAction: "Run the local implementation strategy for the current branch or phase slice.",
      reason: "Local branch/phase targets stay on the local implementation strategy.",
    },
  }),
  [INTERNAL_DEV_LOOP_STRATEGY.ISSUE_INTAKE]: strategyRow({
    ownershipGate: true,
    asyncDispatch: true,
    worktree: "bound",
    stopRules: ["merge"],
    requiredReads: [...PR_FOLLOWUP_READS, "skills/docs/issue-intake-procedure.md", "skills/docs/pre-pr-review-contract.md"],
  }),
  [INTERNAL_DEV_LOOP_STRATEGY.COPILOT_PR_FOLLOWUP]: strategyRow({
    ownershipGate: true,
    asyncDispatch: true,
    worktree: "bound",
    stopRules: ["draft-pr", "merge"],
    requiredReads: PR_FOLLOWUP_READS,
    route: {
      nextAction: "Run the Copilot PR follow-up strategy for the current PR; treat it as the canonical artifact for the issue and do not open a second PR.",
      reason: "Copilot-owned PR states route to the Copilot PR follow-up strategy; an already-open linked PR must stay canonical until reconciled.",
    },
  }),
  [INTERNAL_DEV_LOOP_STRATEGY.EXTERNAL_PR_FOLLOWUP]: strategyRow({
    ownershipGate: true,
    asyncDispatch: true,
    worktree: "bound",
    stopRules: ["merge"],
    requiredReads: PR_FOLLOWUP_READS,
    route: {
      nextAction: "Run the external-contributor PR follow-up strategy against the current PR state.",
      reason: "External-human PR ownership routes to the external PR follow-up strategy.",
    },
  }),
  [INTERNAL_DEV_LOOP_STRATEGY.REVIEWER_FIXER]: strategyRow({
    ownershipGate: true,
    asyncDispatch: true,
    worktree: "bound",
    stopRules: ["merge"],
    requiredReads: PR_FOLLOWUP_READS,
    route: {
      nextAction: "Run the reviewer/fixer strategy for the current PR.",
      reason: "Reviewer-owned or reviewer-next PR states route to the reviewer/fixer strategy.",
    },
  }),
  [INTERNAL_DEV_LOOP_STRATEGY.WAIT_WATCH]: strategyRow({
    ownershipGate: false,
    asyncDispatch: true,
    worktree: "bound",
    stopRules: ["merge"],
    requiredReads: [PUBLIC_CONTRACT_READ, "skills/docs/wait-watch-procedure.md"],
  }),
  [INTERNAL_DEV_LOOP_STRATEGY.FINAL_APPROVAL]: strategyRow({
    ownershipGate: true,
    asyncDispatch: false,
    worktree: "bound",
    stopRules: ["merge"],
    requiredReads: [
      PUBLIC_CONTRACT_READ,
      "skills/docs/retrospective-checkpoint-contract.md",
      "skills/copilot-pr-followup/SKILL.md",
      "skills/docs/copilot-loop-operations.md",
      "skills/final-approval/SKILL.md",
    ],
  }),
  [INTERNAL_DEV_LOOP_STRATEGY.UI_REVIEW]: strategyRow({
    ownershipGate: false,
    asyncDispatch: false,
    worktree: "provisioned",
    stopRules: ["no-product-code-writes", "worktree-only", "outward-review-pending", "ack-destructive-migrations", "merge"],
    requiredReads: [PUBLIC_CONTRACT_READ, "skills/ui-review/SKILL.md"],
    route: {
      nextAction: "Run the UI-review route for the current PR: prove the change in the running app from an isolated worktree. Do not write product code; keep any outward review pending/draft; acknowledge destructive migrations before running them.",
      reason: "An explicit UI-review request on a PR target routes to the ui_review strategy — the running-app review sibling of the reviewer/fixer route.",
    },
  }),
  [INTERNAL_DEV_LOOP_STRATEGY.UX_REFINE]: strategyRow({
    ownershipGate: false,
    asyncDispatch: false,
    worktree: "none",
    stopRules: ["read-only"],
    requiredReads: ["skills/loop-grill/SKILL.md", "skills/docs/main-agent-contract.md"],
    route: {
      nextAction: "Run the UX-refinement route for the issue: dispatch the persona agents, collect findings and return each owner question as an openQuestions entry. Never claim the issue, write the issue body, create a branch, worktree or PR, or move a board item.",
      reason: "An explicit UX-refinement request on an issue target routes to the read-only ux_refine strategy, part of the grill.",
    },
  }),
  [INTERNAL_DEV_LOOP_STRATEGY.REVIEW]: strategyRow({
    ownershipGate: false,
    asyncDispatch: false,
    worktree: "bound",
    stopRules: ["read-only", "one-review-round", "no-lifecycle-gate-evidence"],
    requiredReads: [PUBLIC_CONTRACT_READ, "skills/review/SKILL.md"],
    route: {
      nextAction: "Run the read-only review route for the current PR: one informational review-gate round; never fix, never flip ready-for-review, never move a board item, and never satisfy lifecycle gate evidence.",
      reason: "An explicit plain-review request on a PR target routes to the read-only review strategy.",
    },
  }),
});

export const DEV_LOOP_ARTIFACT_STATE = Object.freeze({
  OPEN: "open",
  CLOSED: "closed",
  MERGED: "merged",
  NOT_APPLICABLE: "not_applicable",
});

export const DEV_LOOP_CONTRACT_TRACE_CLASSIFICATION = Object.freeze({
  ROUTED_FOLLOWUP: "routed_followup",
  HEALTHY_WAIT: "healthy_wait",
  TERMINAL: "terminal",
  BLOCKED: "blocked",
  AUTHORIZATION_GATED: "authorization_gated",
  RECONCILE: "reconcile",
  INSPECT: "inspect",
});

export const DEV_LOOP_STARTUP_RESUME_BUNDLE_KIND = Object.freeze({
  RESOLVED: "resolved",
  NEEDS_RECONCILE: "needs_reconcile",
});

export const DEV_LOOP_EXECUTION_MODE = Object.freeze({
  BOUNDED_HANDOFF: "bounded_handoff",
  DURABLE_AUTO: "durable_auto",
});

export const DEV_LOOP_WAIT_SEMANTICS = Object.freeze({
  DEFAULT: "default",
  AUTO_HEALTHY_WAIT: "auto_healthy_wait",
});

export const DEV_LOOP_ISSUE_LINKAGE_RESOLUTION = Object.freeze({
  RESOLVED_LINKED_PR: "resolved_linked_pr",
  RESOLVED_NO_OPEN_PR: "resolved_no_open_pr",
  NOT_APPLICABLE: "not_applicable",
});

export const DEV_LOOP_ISSUE_READINESS = Object.freeze({
  READY: "ready",
  NEEDS_CLARIFICATION: "needs_clarification",
  NOT_APPLICABLE: "not_applicable",
});

/**
 * Bounded first-slice target preference values for the `targetPreference` variation parameter.
 *
 * `prefer_local` steers routing toward local implementation when no authoritative
 * PR/linked-PR active-artifact truth has already decided the route.
 * It must not override authoritative state — if the canonical state already resolves
 * to an active PR or linked-PR path, that PR route is kept (`FACADE-LINKED-PR-SINGLE-ARTIFACT`).
 */
export const DEV_LOOP_TARGET_PREFERENCE = Object.freeze({
  PREFER_GITHUB_FIRST: "prefer_github_first",
  PREFER_LOCAL: "prefer_local",
});

/**
 * First-slice bounded variation parameter contract for the public `dev-loop` entrypoint.
 *
 * Variation parameters may **steer** `dev-loop` behavior, but must not replace
 * authoritative routing. Precedence order (highest to lowest):
 *   1. authoritative current state — primary routing source of truth
 *   2. explicit user intent and API parameters — choose variation mode within the entrypoint
 *   3. settings/preferences — provide defaults only when (1) and (2) have not decided
 *
 * Ambiguous or conflicting parameter combinations fail closed instead of silently
 * overriding authoritative state.
 */
export const DEV_LOOP_VARIATION_PARAMETER_CONTRACT = Object.freeze({
  /** Allowed first-slice variation parameter names. */
  allowedParameters: Object.freeze(["mode", "intent", "targetPreference"]),
  /** Allowed values for the `mode` parameter. */
  allowedModeValues: Object.freeze([DEV_LOOP_EXECUTION_MODE.BOUNDED_HANDOFF, DEV_LOOP_EXECUTION_MODE.DURABLE_AUTO]),
  /** Allowed values for the `targetPreference` parameter. */
  allowedTargetPreferenceValues: Object.freeze(Object.values(DEV_LOOP_TARGET_PREFERENCE)),
  /**
   * Disallowed variation categories for this slice.
   * These must not become public variation knobs.
   */
  disallowedCategories: Object.freeze([
    "arbitrary_ownership_override",
    "arbitrary_strategy_override",
    "arbitrary_gate_override",
    "issue_pr_linkage_bypass",
    "expert_mode_flags",
  ]),
  /**
   * Precedence order for variation inputs (index 0 = highest authority).
   */
  precedenceOrder: Object.freeze([
    "authoritative_current_state",
    "explicit_intent_and_parameters",
    "settings_and_preferences",
  ]),
});

export const PUBLIC_DEV_LOOP_GATE_CONTRACT = Object.freeze([
  Object.freeze({
    gate: DEV_LOOP_GATE.STOP_BLOCKED_OR_NOT_AUTHORIZED,
    routeKind: DEV_LOOP_ROUTE_KIND.STOP,
    selectedStrategy: INTERNAL_DEV_LOOP_STRATEGY.NONE,
    summary: "blocked or not-authorized canonical state stops for a human decision",
  }),
  Object.freeze({
    gate: DEV_LOOP_GATE.STOP_DONE_TERMINAL,
    routeKind: DEV_LOOP_ROUTE_KIND.STOP,
    selectedStrategy: INTERNAL_DEV_LOOP_STRATEGY.NONE,
    summary: "done canonical state stops as terminal work",
  }),
  Object.freeze({
    gate: DEV_LOOP_GATE.FINAL_APPROVAL,
    routeKind: DEV_LOOP_ROUTE_KIND.ROUTE,
    selectedStrategy: INTERNAL_DEV_LOOP_STRATEGY.FINAL_APPROVAL,
    summary: "approval-ready canonical state routes to final approval; merge-ready routes here only when merge authorization is explicit; requires explicit current-head pre_approval_gate evidence — clean-looking signals are not substitutes",
  }),
  Object.freeze({
    gate: DEV_LOOP_GATE.WAITING_FOR_MERGE_AUTHORIZATION,
    routeKind: DEV_LOOP_ROUTE_KIND.STOP,
    selectedStrategy: INTERNAL_DEV_LOOP_STRATEGY.NONE,
    summary: "merge-ready canonical state without explicit merge authorization stops and waits for merge authorization",
  }),
  Object.freeze({
    gate: DEV_LOOP_GATE.WAIT_WATCH,
    routeKind: DEV_LOOP_ROUTE_KIND.WAIT,
    selectedStrategy: INTERNAL_DEV_LOOP_STRATEGY.WAIT_WATCH,
    summary: "waiting canonical state routes to the shared wait/watch strategy",
  }),
  Object.freeze({
    gate: DEV_LOOP_GATE.LOCAL_IMPLEMENTATION,
    routeKind: DEV_LOOP_ROUTE_KIND.ROUTE,
    selectedStrategy: INTERNAL_DEV_LOOP_STRATEGY.LOCAL_IMPLEMENTATION,
    summary: "local branch or phase canonical state stays on local implementation",
  }),
  Object.freeze({
    gate: DEV_LOOP_GATE.ISSUE_INTAKE,
    routeKind: DEV_LOOP_ROUTE_KIND.ROUTE,
    selectedStrategy: INTERNAL_DEV_LOOP_STRATEGY.ISSUE_INTAKE,
    summary: "issue canonical state without a linked PR routes to issue intake",
  }),
  Object.freeze({
    gate: DEV_LOOP_GATE.EXTERNAL_PR_FOLLOWUP,
    routeKind: DEV_LOOP_ROUTE_KIND.ROUTE,
    selectedStrategy: INTERNAL_DEV_LOOP_STRATEGY.EXTERNAL_PR_FOLLOWUP,
    summary: "external-human PR ownership routes to external PR follow-up",
  }),
  Object.freeze({
    gate: DEV_LOOP_GATE.REVIEWER_FIXER,
    routeKind: DEV_LOOP_ROUTE_KIND.ROUTE,
    selectedStrategy: INTERNAL_DEV_LOOP_STRATEGY.REVIEWER_FIXER,
    summary: "reviewer-owned or reviewer-next PR state routes to reviewer/fixer",
  }),
  Object.freeze({
    gate: DEV_LOOP_GATE.COPILOT_PR_FOLLOWUP,
    routeKind: DEV_LOOP_ROUTE_KIND.ROUTE,
    selectedStrategy: INTERNAL_DEV_LOOP_STRATEGY.COPILOT_PR_FOLLOWUP,
    summary: "Copilot-owned PR state routes to Copilot PR follow-up; an already-linked open PR stays the canonical artifact for that issue until reconciled",
  }),
  Object.freeze({
    gate: DEV_LOOP_GATE.UI_REVIEW,
    routeKind: DEV_LOOP_ROUTE_KIND.ROUTE,
    selectedStrategy: INTERNAL_DEV_LOOP_STRATEGY.UI_REVIEW,
    summary: "an explicit UI-review request on a PR target routes to the ui_review running-app review strategy",
  }),
  Object.freeze({
    gate: DEV_LOOP_GATE.UX_REFINE,
    routeKind: DEV_LOOP_ROUTE_KIND.ROUTE,
    selectedStrategy: INTERNAL_DEV_LOOP_STRATEGY.UX_REFINE,
    summary: "an explicit UX-refinement request on an issue target routes to the read-only ux_refine strategy",
  }),
  Object.freeze({
    gate: DEV_LOOP_GATE.REVIEW,
    routeKind: DEV_LOOP_ROUTE_KIND.ROUTE,
    selectedStrategy: INTERNAL_DEV_LOOP_STRATEGY.REVIEW,
    summary: "an explicit plain-review request on a PR target routes to the read-only review strategy",
  }),
  Object.freeze({
    gate: DEV_LOOP_GATE.FAIL_CLOSED_RECONCILE,
    routeKind: DEV_LOOP_ROUTE_KIND.NEEDS_RECONCILE,
    selectedStrategy: INTERNAL_DEV_LOOP_STRATEGY.NONE,
    summary: "ambiguous, conflicting, or unsupported canonical state fails closed to reconcile",
  }),
]);

