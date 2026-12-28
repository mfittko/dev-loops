/**
 * Conductor routing contract: deterministic routing and handoff decisions above
 * family-local state machines. See skills/docs/conductor-routing-contract.md.
 *
 * Policy source: conductor-routing-statechart.json (next to this file). The chart
 * lists the routing rules in first-match order; evaluateConductorRouting runs it
 * with the guard predicates defined below and builds the handoff envelope.
 *
 * Contract guarantees:
 * - One deterministic routing outcome per normalized input set.
 * - Ambiguous, conflicting, or insufficient inputs return `needs_reconcile`
 *   rather than a guessed handoff.
 * - The evaluator is purely functional; no I/O or side effects.
 * - evaluateConductorRouting is the single routing authority.
 *
 * Integration boundary:
 * - Starts after active-run identity and ownership are already resolved; it
 *   consumes already-detected family-local lifecycle states as inputs.
 * - Derives the routing outcome directly from states; it does not take a
 *   pre-computed outer-loop action as an input.
 * - Emits routing decisions and handoff envelopes; it does not perform handoff.
 * - Ownership/idempotency rules remain in conductor-ownership.mjs; family-local
 *   state machine semantics remain in copilot-loop-state.mts etc.
 */

import routingChart from "./conductor-routing-statechart.json" with { type: "json" };
import { copilotStateRow } from "./copilot-loop-state.mts";

// ---------------------------------------------------------------------------
// Exported constants
// ---------------------------------------------------------------------------

/**
 * Closed routing outcome taxonomy constants.
 *
 * Covers all possible routing decisions for an already-targeted active run.
 */
export const ROUTING_OUTCOME = Object.freeze({
  /** Outer-loop wait; re-enter after a bounded wait interval. No handoff needed yet. */
  CONTINUE_CURRENT_WAIT: "continue_current_wait",
  /** Copilot inner loop should handle the next step. */
  HANDOFF_TO_COPILOT_LOOP: "handoff_to_copilot_loop",
  /** Reviewer inner loop should handle the next step. */
  HANDOFF_TO_REVIEWER_LOOP: "handoff_to_reviewer_loop",
  /** A live owner already has control; no new handoff is needed at this cycle. */
  STAY_WITH_CURRENT_LIVE_OWNER: "stay_with_current_live_owner",
  /** Blocked state requiring human intervention before any loop can proceed. */
  STOP_NEEDS_HUMAN: "stop_needs_human",
  /** PR is merged, closed, or fully done; no further loop action is needed. */
  DONE_TERMINAL: "done_terminal",
  /** Ambiguous, conflicting, stale, or insufficient signals; reconcile before routing. */
  NEEDS_RECONCILE: "needs_reconcile",
});

/**
 * Loop family identifier constants.
 */
export const LOOP_FAMILY = Object.freeze({
  /** Copilot review/fix inner loop. */
  COPILOT_LOOP: "copilot_loop",
  /** Reviewer-side inner loop. */
  REVIEWER_LOOP: "reviewer_loop",
  /** Outer conductor loop (wait/checkpoint). */
  OUTER_LOOP: "outer_loop",
  /** No loop family (terminal, blocked, or reconcile states). */
  NONE: null,
});

/**
 * Source/confidence mode constants for routing inputs.
 */
export const SOURCE_MODE = Object.freeze({
  /** State derived from authoritative remote signals. */
  AUTHORITATIVE: "authoritative",
  /** State derived from local records only. */
  LOCAL: "local",
  /** State from a pre-captured snapshot (snapshot-mode testing or replay). */
  SNAPSHOT: "snapshot",
});

/**
 * Handoff entrypoint identifier constants.
 *
 * These identify the specific handler/script that the conductor should invoke
 * for each loop family, without requiring prose to restate the branch logic.
 */
export const ENTRYPOINT = Object.freeze({
  /** copilot-pr-handoff.mjs — main copilot loop re-entry handler. */
  COPILOT_PR_HANDOFF: "copilot_pr_handoff",
  /** reviewer loop handler — reviewer-side inner loop re-entry. */
  REVIEWER_LOOP_HANDLER: "reviewer_loop_handler",
  /** outer-loop.mjs — outer wait/checkpoint re-run. */
  OUTER_LOOP_WAIT: "outer_loop_wait",
  /** No automated entrypoint; human intervention required. */
  NONE: null,
});

/**
 * Stop reason code constants for outer-loop backward-compatibility.
 *
 * Populated in `stopReason` on results whose `outerAction` is "stop".
 */
export const STOP_REASON = Object.freeze({
  PR_NOT_READY: "pr_not_ready",
  COPILOT_BLOCKED: "copilot_blocked",
  REVIEWER_BLOCKED: "reviewer_blocked",
  REVIEW_UNAVAILABLE: "review_unavailable",
  OWNERSHIP_CONFLICT: "ownership_conflict",
  UNKNOWN_STATE: "unknown_state",
});

// ---------------------------------------------------------------------------
// Internal: state classification sets
// ---------------------------------------------------------------------------

// Reviewer active states requiring handoff or isolation check
const REVIEWER_ACTIVE = new Set([
  "review_requested",
  "determine_review_plan",
  "reviews_running",
  "merge_results",
  "draft_review_ready",
  "draft_review_posted",
  "waiting_for_user_submit",
  "review_invalidated",
]);

// Reviewer wait states owned by the orchestrator
const REVIEWER_WAIT = new Set([
  "submitted_review",
  "re_review_needed",
  "waiting_for_author_followup",
  "waiting_for_re_request",
]);

// Ownership state that indicates a live owner is already active
const OWNERSHIP_LIVE_OWNER = "live_owner";

// Ownership state that indicates duplicate local owners (must reconcile)
const OWNERSHIP_DUPLICATE_LOCAL_OWNERS = "duplicate_local_owners";

// ---------------------------------------------------------------------------
// Input normalization helpers
// ---------------------------------------------------------------------------

interface RoutingContext {
  targetValid?: boolean;
  copilotState: string;
  reviewerState: string;
  ownershipState: string | null;
}

/** The fields that this module reads from the statechart JSON. */
interface Arrow {
  target: string;
  guard?: string;
  meta: { rule: string | number; stopReason?: string; preCheck?: boolean };
}

interface ChartState {
  always?: Arrow[];
  meta?: { outerAction: string; loopFamily?: string; entrypoint?: string };
}

interface RoutingFacts {
  // Parsed JSON; `normalizeTarget` validates it.
  target?: any;
  ownershipState?: string | null;
  copilotState: string;
  reviewerState: string;
}

type RoutingInput = RoutingFacts & { sourceMode?: string; requiresLocalIsolation?: boolean };

function normalizeTarget(target: any) {
  if (!target || typeof target !== "object") {
    return null;
  }
  const { repo, pr } = target;
  if (typeof repo !== "string" || repo.trim().length === 0) {
    return null;
  }
  if (typeof pr !== "number" || !Number.isInteger(pr) || pr <= 0) {
    return null;
  }
  return { repo: repo.trim().toLowerCase(), pr };
}

function describeMalformedTarget(target: any) {
  if (!target || typeof target !== "object") {
    return null;
  }

  const repo = typeof target.repo === "string" && target.repo.trim().length > 0
    ? target.repo.trim().toLowerCase()
    : null;
  const pr = typeof target.pr === "number" && Number.isInteger(target.pr) && target.pr > 0
    ? target.pr
    : null;

  return { repo, pr };
}

function resolveConfidence(sourceMode: string | undefined) {
  if (sourceMode === SOURCE_MODE.AUTHORITATIVE) {
    return SOURCE_MODE.AUTHORITATIVE;
  }
  if (sourceMode === SOURCE_MODE.SNAPSHOT) {
    return SOURCE_MODE.SNAPSHOT;
  }
  return SOURCE_MODE.LOCAL;
}

// ---------------------------------------------------------------------------
// Statechart runner: guards and reason texts for conductor-routing-statechart.json
// ---------------------------------------------------------------------------

const isBlank = (value: unknown) => typeof value !== "string" || value.trim().length === 0;
const isLiveOwner = (c: RoutingContext) => c.ownershipState === OWNERSHIP_LIVE_OWNER;
const copilotClass = (c: RoutingContext) => copilotStateRow(c.copilotState)?.routerClass;
const isCopilotDraft = (c: RoutingContext) => copilotClass(c) === "draft";
const isReviewerActive = (c: RoutingContext) => REVIEWER_ACTIVE.has(c.reviewerState);
// Strong active states win over reviewer wait states; weak active states yield to them.
const isCopilotStrongActive = (c: RoutingContext) => copilotClass(c) === "strong_active";
const isCopilotWeakActive = (c: RoutingContext) => copilotClass(c) === "weak_active";

// Guard predicates named by the chart's `guard` keys.
export const ROUTING_GUARDS = Object.freeze({
  invalidTarget: (c: RoutingContext) => c.targetValid === false,
  missingCopilotState: (c: RoutingContext) => isBlank(c.copilotState),
  missingReviewerState: (c: RoutingContext) => isBlank(c.reviewerState),
  duplicateOwners: (c: RoutingContext) => c.ownershipState === OWNERSHIP_DUPLICATE_LOCAL_OWNERS,
  copilotDone: (c: RoutingContext) => copilotClass(c) === "done",
  copilotNoPr: (c: RoutingContext) => copilotClass(c) === "no_pr",
  reviewUnavailable: (c: RoutingContext) => copilotClass(c) === "review_unavailable",
  copilotBlocked: (c: RoutingContext) => copilotClass(c) === "blocked",
  reviewerBlocked: (c: RoutingContext) => c.reviewerState === "blocked_needs_user_decision",
  copilotDraft: isCopilotDraft,
  copilotDraftAndLiveOwner: (c: RoutingContext) => isCopilotDraft(c) && isLiveOwner(c),
  waitingForCopilotReview: (c: RoutingContext) => copilotClass(c) === "review_wait",
  reviewerActive: isReviewerActive,
  reviewerActiveAndLiveOwner: (c: RoutingContext) => isReviewerActive(c) && isLiveOwner(c),
  copilotStrongActive: isCopilotStrongActive,
  copilotStrongActiveAndLiveOwner: (c: RoutingContext) => isCopilotStrongActive(c) && isLiveOwner(c),
  // `includes` gives false for an undefined class.
  anyWait: (c: RoutingContext) => ["review_wait", "wait"].includes(copilotClass(c)!) || REVIEWER_WAIT.has(c.reviewerState),
  copilotWeakActive: isCopilotWeakActive,
  copilotWeakActiveAndLiveOwner: (c: RoutingContext) => isCopilotWeakActive(c) && isLiveOwner(c),
});

type ReasonContext = { copilotState: string; reviewerState: string };
const liveOwnerReason = ({ copilotState, reviewerState }: ReasonContext) =>
  `A live owner is already active for this scope; no new handoff issued: copilot_state=${copilotState}, reviewer_state=${reviewerState}`;
const waitReason = ({ copilotState, reviewerState }: ReasonContext) =>
  `Outer-loop wait state: copilot_state=${copilotState}, reviewer_state=${reviewerState}`;
const copilotActionReason = ({ copilotState }: ReasonContext) => `Copilot loop requires action: copilot_state=${copilotState}`;

// Reason texts keyed by chart arrow rule.
const REASONS = Object.freeze({
  "0a": () => "Target identity is missing or malformed; cannot route without a resolved target",
  "0b": () => "Copilot state is missing or empty; cannot route without family-local state",
  "0c": () => "Reviewer state is missing or empty; cannot route without family-local state",
  1: () => "Ownership state indicates duplicate local owners; reconcile ownership before routing",
  2: () => "PR is merged or closed; conductor loop is complete",
  3: () => "No open PR exists for this scope; cannot route",
  4: () => "Copilot review request returned unavailable; human intervention required",
  5: () => "Copilot loop is blocked and requires human decision",
  6: () => "Reviewer loop is blocked and requires human decision",
  7: liveOwnerReason,
  8: ({ copilotState }: ReasonContext) => `PR is in draft state; copilot loop required: copilot_state=${copilotState}`,
  9: waitReason,
  10: liveOwnerReason,
  11: ({ reviewerState }: ReasonContext) => `Reviewer loop requires action: reviewer_state=${reviewerState}`,
  12: liveOwnerReason,
  13: copilotActionReason,
  14: waitReason,
  15: liveOwnerReason,
  16: copilotActionReason,
  17: ({ copilotState, reviewerState }: ReasonContext) =>
    `Unrecognized combined state: copilot_state=${copilotState}, reviewer_state=${reviewerState}`,
});

// Freeze the shared JSON arrows so a consumer of selectRoutingArrow cannot mutate routing.
// The chart is our own JSON file; its final states hold the `meta` that the evaluator reads.
// The casts name the chart fields that this module reads; the initial state holds `always`.
const ROUTE_ARROWS = (routingChart.states as Record<string, ChartState>)[routingChart.initial].always!;
for (const arrow of ROUTE_ARROWS) {
  Object.freeze(arrow.meta);
  Object.freeze(arrow);
}
Object.freeze(ROUTE_ARROWS);

// First `always` arrow whose guard holds wins; the last arrow is unguarded.
// Exported so tests can see which rule fired.
export function selectRoutingArrow({ target, ownershipState, copilotState, reviewerState }: RoutingFacts): Arrow {
  const context = {
    targetValid: normalizeTarget(target) !== null,
    copilotState,
    reviewerState,
    ownershipState: ownershipState ?? null,
  };
  // `hasOwn` is the check for the guard key.
  return ROUTE_ARROWS.find((arrow) => arrow.guard === undefined || (Object.hasOwn(ROUTING_GUARDS, arrow.guard) && ROUTING_GUARDS[arrow.guard as keyof typeof ROUTING_GUARDS](context)))!; // the last arrow is unguarded
}

// ---------------------------------------------------------------------------
// Shared evaluator / policy entrypoint
// ---------------------------------------------------------------------------

/**
 * Evaluate deterministic conductor routing for an already-targeted active run.
 *
 * This is the single routing authority above family-local state machines.
 * The routing outcome is derived directly from the normalized inputs (states +
 * ownership + isolation); it does NOT take a pre-computed outer-loop action.
 *
 * Returns a closed routing outcome, a derived outer-loop action (for backward
 * compat), and a machine-readable handoff envelope. Ambiguous, conflicting,
 * or insufficient inputs return `needs_reconcile` rather than a guessed handoff.
 *
 * @param {object} input
 * @param {{ repo: string, pr: number }} input.target
 *   Explicit target identity (already resolved by the caller).
 * @param {string} [input.ownershipState]
 *   Settled ownership/idempotency classification from conductor-ownership.
 *   "live_owner" → stay_with_current_live_owner (no new handoff this cycle).
 *   "duplicate_local_owners" → needs_reconcile.
 *   Other values or omission → routing continues from states.
 * @param {string} input.copilotState
 *   Already-detected copilot loop lifecycle state (from copilot-loop-state.mts STATE).
 * @param {string} input.reviewerState
 *   Already-detected reviewer loop lifecycle state (from reviewer-loop-state.mts REVIEWER_STATE).
 * @param {string} [input.sourceMode]
 *   Source/confidence mode: "authoritative" | "local" | "snapshot".
 *   Defaults to "local".
 * @param {boolean} [input.requiresLocalIsolation]
 *   Whether the checkout is dirty or detached; blocks states that need local execution.
 *   Defaults to false.
 * @returns {{ routingOutcome: string, outerAction: string, stopReason: string|null, handoffEnvelope: object }}
 */
export function evaluateConductorRouting({
  target,
  ownershipState,
  copilotState,
  reviewerState,
  sourceMode,
  requiresLocalIsolation = false,
}: RoutingInput) {
  const confidence = resolveConfidence(sourceMode);
  const normalizedTarget = normalizeTarget(target);
  const context = { copilotState, reviewerState };

  const arrow = selectRoutingArrow({ target, ownershipState, copilotState, reviewerState });
  // An arrow target names a state of the chart.
  // A state that an arrow targets holds `meta`.
  const final = (routingChart.states as Record<string, ChartState>)[arrow.target] as Required<Pick<ChartState, "meta">>;
  return {
    routingOutcome: arrow.target,
    outerAction: final.meta.outerAction,
    stopReason: arrow.meta.stopReason ?? null,
    handoffEnvelope: {
      targetIdentity: normalizedTarget ?? describeMalformedTarget(target),
      loopFamily: final.meta.loopFamily ?? LOOP_FAMILY.NONE,
      entrypoint: final.meta.entrypoint ?? ENTRYPOINT.NONE,
      // Each chart arrow names a rule of REASONS.
      reason: REASONS[arrow.meta.rule as keyof typeof REASONS](context),
      // pre-check arrows carry no requiredArgs
      requiredArgs: arrow.meta.preCheck ? {} : { ...normalizedTarget },
      requiresLocalIsolation,
      confidence,
    },
  };
}


/**
 * Compare the local checkout with the PR head before PR-local follow-up.
 * `branchMatches`/`headMatches` are null when the PR fact was not read, and no
 * mismatch follows from it. A local fact that was not read counts as a mismatch.
 */
export function evaluatePrLocalIdentity({ localBranch, localHeadSha, prBranch, prHeadSha }: { localBranch?: string | null; localHeadSha?: string | null; prBranch?: string | null; prHeadSha?: string | null }) {
  const branchMatches = typeof prBranch === "string" && prBranch.length > 0
    ? localBranch === prBranch
    : null;
  const headMatches = typeof prHeadSha === "string" && prHeadSha.length > 0
    ? localHeadSha === prHeadSha
    : null;
  const mismatchReason = branchMatches === false
    ? "unsafe_local_branch_mismatch_requires_reconcile"
    : (headMatches === false ? "unsafe_local_head_mismatch_requires_reconcile" : null);
  return {
    localBranch,
    localHeadSha,
    prBranch,
    prHeadSha,
    branchMatches,
    headMatches,
    mismatchReason,
  };
}

/** The stop routing that replaces the router result on a local identity mismatch. */
export function buildPrLocalIdentityStopRouting({ repo, pr, branchIdentity }: { repo: string; pr: number; branchIdentity: ReturnType<typeof evaluatePrLocalIdentity> }) {
  const reason = branchIdentity.mismatchReason === "unsafe_local_branch_mismatch_requires_reconcile"
    ? `Local branch '${branchIdentity.localBranch ?? "(unknown)"}' does not match PR head branch '${branchIdentity.prBranch ?? "(unknown)"}'; reconcile local branch/worktree before PR-local follow-up.`
    : `Local HEAD '${branchIdentity.localHeadSha ?? "(unknown)"}' does not match PR head '${branchIdentity.prHeadSha ?? "(unknown)"}'; reconcile local branch/worktree before PR-local follow-up.`;
  return {
    routingOutcome: ROUTING_OUTCOME.STOP_NEEDS_HUMAN,
    outerAction: "stop",
    stopReason: branchIdentity.mismatchReason,
    handoffEnvelope: {
      targetIdentity: { repo, pr },
      loopFamily: LOOP_FAMILY.NONE,
      entrypoint: ENTRYPOINT.NONE,
      reason,
      requiredArgs: { repo, pr },
      requiresLocalIsolation: false,
      confidence: SOURCE_MODE.LOCAL,
    },
  };
}


/**
 * Deterministic outer-loop graph contract above family-local state machines.
 *
 * This module reuses conductor routing as the single source of truth for
 * authoritative outer runtime states. It does not invent a separate outer
 * taxonomy; instead it exposes routing outcomes as the outer state vocabulary,
 * adds graph metadata (semantic Start / End), and provides a stable inspection-
 * and viewer-friendly interpreter surface.
 */

export const OUTER_STATE = ROUTING_OUTCOME;

const OUTER_STATE_VALUES = Object.freeze(Object.values(OUTER_STATE));
const OUTER_STATE_SET: Set<string> = new Set(OUTER_STATE_VALUES);
type OuterState = (typeof OUTER_STATE)[keyof typeof OUTER_STATE];

export const OUTER_TERMINAL_STATES = Object.freeze([
  OUTER_STATE.STOP_NEEDS_HUMAN,
  OUTER_STATE.DONE_TERMINAL,
  OUTER_STATE.NEEDS_RECONCILE,
]);

const OUTER_TERMINAL_STATE_SET: Set<string> = new Set(OUTER_TERMINAL_STATES);

export const OUTER_GRAPH = Object.freeze({
  start: Object.freeze({ id: "outer_start", label: "Start", semantic: true }),
  end: Object.freeze({ id: "outer_end", label: "End", semantic: true }),
  entryStates: Object.freeze([...OUTER_STATE_VALUES]),
  terminalStates: OUTER_TERMINAL_STATES,
});

export const OUTER_NEXT_ACTIONS = Object.freeze({
  [OUTER_STATE.CONTINUE_CURRENT_WAIT]: "Remain in outer wait and re-inspect after the bounded interval.",
  [OUTER_STATE.HANDOFF_TO_COPILOT_LOOP]: "Re-enter the Copilot loop.",
  [OUTER_STATE.HANDOFF_TO_REVIEWER_LOOP]: "Re-enter the reviewer loop.",
  [OUTER_STATE.STAY_WITH_CURRENT_LIVE_OWNER]: "Do not issue a new handoff; wait because a live owner is already active.",
  [OUTER_STATE.STOP_NEEDS_HUMAN]: "Stop and require human intervention before continuing.",
  [OUTER_STATE.DONE_TERMINAL]: "End the orchestrator; no further automated action is needed.",
  [OUTER_STATE.NEEDS_RECONCILE]: "Stop and reconcile conflicting or insufficient state before resuming.",
});

export const OUTER_TRANSITIONS = Object.freeze({
  [OUTER_STATE.CONTINUE_CURRENT_WAIT]: OUTER_STATE_VALUES,
  [OUTER_STATE.HANDOFF_TO_COPILOT_LOOP]: OUTER_STATE_VALUES,
  [OUTER_STATE.HANDOFF_TO_REVIEWER_LOOP]: OUTER_STATE_VALUES,
  [OUTER_STATE.STAY_WITH_CURRENT_LIVE_OWNER]: OUTER_STATE_VALUES,
  [OUTER_STATE.STOP_NEEDS_HUMAN]: Object.freeze([]),
  [OUTER_STATE.DONE_TERMINAL]: Object.freeze([]),
  [OUTER_STATE.NEEDS_RECONCILE]: Object.freeze([]),
});

export function getAllowedOuterTransitions(state: string): string[] {
  // `Array.isArray` is the check for an unknown state.
  return Array.isArray(OUTER_TRANSITIONS[state as OuterState]) ? [...OUTER_TRANSITIONS[state as OuterState]] : [];
}

function normalizeOuterState(routingOutcome: string): OuterState {
  // `has` is the check for the cast.
  return OUTER_STATE_SET.has(routingOutcome) ? routingOutcome as OuterState : OUTER_STATE.NEEDS_RECONCILE;
}

export function isKnownOuterState(value: string): boolean {
  return OUTER_STATE_SET.has(value);
}

export function interpretOuterLoopState({
  target,
  ownershipState,
  copilotState,
  reviewerState,
  sourceMode,
  requiresLocalIsolation = false,
  routing = null,
}: Partial<RoutingInput> & { routing?: ReturnType<typeof evaluateConductorRouting> | null } = {}) {
  const effectiveRouting = routing && typeof routing === "object" && typeof routing.routingOutcome === "string"
    ? routing
    : evaluateConductorRouting({
      target,
      ownershipState,
      copilotState,
      reviewerState,
      sourceMode,
      requiresLocalIsolation,
      // A missing state routes to the fail-closed rules 0b and 0c.
    } as RoutingInput);

  const state = normalizeOuterState(effectiveRouting.routingOutcome);
  const allowedTransitions = getAllowedOuterTransitions(state);
  const nextAction = OUTER_NEXT_ACTIONS[state] ?? OUTER_NEXT_ACTIONS[OUTER_STATE.NEEDS_RECONCILE];
  const isTerminal = OUTER_TERMINAL_STATE_SET.has(state);

  if (state === OUTER_STATE.NEEDS_RECONCILE && effectiveRouting.routingOutcome !== OUTER_STATE.NEEDS_RECONCILE) {
    return {
      state,
      allowedTransitions: [],
      nextAction,
      isTerminal,
      routingOutcome: OUTER_STATE.NEEDS_RECONCILE,
      outerAction: "stop",
      stopReason: STOP_REASON.UNKNOWN_STATE,
      handoffEnvelope: effectiveRouting.handoffEnvelope,
    };
  }

  return {
    state,
    allowedTransitions,
    nextAction,
    isTerminal,
    routingOutcome: effectiveRouting.routingOutcome,
    outerAction: effectiveRouting.outerAction,
    stopReason: effectiveRouting.stopReason,
    handoffEnvelope: effectiveRouting.handoffEnvelope,
  };
}
