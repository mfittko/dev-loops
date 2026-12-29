/**
 * Deterministic mid-flight operator steering contract for active dev loops.
 *
 * The proving target for this first implementation slice is the async Copilot
 * review/fix loop (copilot-loop-state.mts): safe-point rules are defined for
 * that loop's state set, and resolveEffectiveLoopState changes loop behavior
 * when stop_at_next_safe_gate steering is active.
 */

import { normalizeRepoSlug } from "../github/repo-slug.mts";
import { STATE, copilotStateRow, interpretLoopState } from "./copilot-loop-state.mts";
import { trimmedOrNull } from "./normalize.mts";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Steering kind constants. */
export const STEERING_KIND = Object.freeze({
  /** A hard requirement that must be respected by subsequent steps. */
  HARD_CONSTRAINT: "hard_constraint",
  /** A preference that should be followed but is not required. */
  PREFERENCE: "preference",
  /** A clarification that does not change requirements but affects interpretation. */
  CLARIFICATION: "clarification",
  /** Request the loop to stop at the next safe approval/mutation gate. */
  STOP_AT_NEXT_SAFE_GATE: "stop_at_next_safe_gate",
});

/** Acknowledgement/result constants for steering events. */
export const STEERING_RESULT = Object.freeze({
  /** Steering was applied immediately to the current run state. */
  APPLIED_NOW: "applied_now",
  /** Steering was queued; will be applied when the loop reaches the next safe point. */
  QUEUED_FOR_SAFE_POINT: "queued_for_safe_point",
  /** Steering was rejected because applying it now would be unsafe. */
  REJECTED_UNSAFE_NOW: "rejected_unsafe_now",
  /** Steering was rejected because it is invalid, malformed, or conflicts with existing steering. */
  REJECTED_INVALID_OR_CONFLICTING: "rejected_invalid_or_conflicting",
  /** Steering cannot be resolved automatically and requires human decision. */
  NEEDS_HUMAN_DECISION: "needs_human_decision",
});

/** Safe-point category constants for loop states. */
export const SAFE_POINT_CATEGORY = Object.freeze({
  /** Steering can be applied immediately. */
  IMMEDIATE: "immediate",
  /** Steering must be queued for the next safe point. */
  NEXT_POINT: "next_point",
  /** Steering is rejected because the loop is in a terminal or error state. */
  TERMINAL: "terminal",
});

const CURRENT_SCHEMA_VERSION = 1;
const VALID_STEERING_KINDS = new Set(Object.values(STEERING_KIND));
const VALID_STEERING_RESULTS = new Set(Object.values(STEERING_RESULT));
const VALID_APPLY_MODES = new Set(["immediate", "next_safe_point"]);

// ---------------------------------------------------------------------------
// Safe-point classification
// ---------------------------------------------------------------------------

/**
 * Map a copilot loop state to a safe-point category (async Copilot
 * review/fix loop): IMMEDIATE states can apply steering right now; NEXT_POINT
 * states are mid-mutation and queue the event for the next IMMEDIATE state;
 * TERMINAL states reject steering (no active/recoverable run).
 *
 * @param {string} loopState - a copilot loop STATE value
 * @returns {"immediate"|"next_point"|"terminal"}
 */
export function classifySafePoint(loopState: string): string {
  return copilotStateRow(loopState)?.safePoint ?? SAFE_POINT_CATEGORY.TERMINAL;
}

// ---------------------------------------------------------------------------
// Schema normalization
// ---------------------------------------------------------------------------

interface SteeringEvent {
  eventId: string;
  runId: string;
  kind: string;
  directive: string;
  submittedAt: string;
  seq: number;
  applyMode: string;
}

interface SteeringResultEntry {
  eventId: string;
  seq: number;
  result: string;
  reason: string | null;
  acknowledgedAt: string;
}

interface SteeringState {
  runId: string;
  schemaVersion: number;
  target: { repo: string; pr: number } | null;
  events: SteeringEvent[];
  effectiveStack: SteeringEvent[];
  queuedEvents: SteeringEvent[];
  resultHistory: SteeringResultEntry[];
  latestResult: SteeringResultEntry | null;
  nextSeq: number;
}

/** A positive finite number floored to an integer, or null. */
function positiveIntOrNull(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
}

/**
 * Normalize a raw steering event into a validated, canonical shape.
 *
 * Schema:
 * - eventId {string} — unique identifier for this event
 * - runId {string} — target run identity
 * - kind {"hard_constraint"|"preference"|"clarification"|"stop_at_next_safe_gate"}
 * - directive {string} — operator payload / directive text
 * - submittedAt {string} — ISO 8601 timestamp
 * - seq {number} — positive integer; monotonically increasing for durable ordering
 * - applyMode {"immediate"|"next_safe_point"} — default "immediate"
 *
 * @param {object} raw
 * @returns {object} normalized event
 * @throws {Error} if required fields are missing or invalid
 */
export function normalizeSteeringEvent(raw: any): SteeringEvent {
  if (!raw || typeof raw !== "object") {
    throw new Error("Steering event must be a non-null object");
  }

  const eventId = trimmedOrNull(raw.eventId);
  if (!eventId) {
    throw new Error("Steering event requires a non-empty eventId");
  }

  const runId = trimmedOrNull(raw.runId);
  if (!runId) {
    throw new Error("Steering event requires a non-empty runId");
  }

  const kind = VALID_STEERING_KINDS.has(raw.kind) ? raw.kind : null;
  if (!kind) {
    throw new Error(`Steering event kind must be one of: ${[...VALID_STEERING_KINDS].join(", ")}`);
  }

  const directive = trimmedOrNull(raw.directive);
  if (!directive) {
    throw new Error("Steering event requires a non-empty directive");
  }

  const submittedAt = trimmedOrNull(raw.submittedAt) ?? new Date().toISOString();

  const seq = positiveIntOrNull(raw.seq);
  if (seq === null) {
    throw new Error("Steering event requires a positive integer seq");
  }

  const applyMode = VALID_APPLY_MODES.has(raw.applyMode) ? raw.applyMode : "immediate";

  return { eventId, runId, kind, directive, submittedAt, seq, applyMode };
}

function normalizeSteeringTarget(raw: any): { repo: string; pr: number } | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  if (!raw || typeof raw !== "object") {
    throw new Error("target must be an object when present");
  }

  const repo = normalizeRepoSlug(raw.repo, {
    errorMessage: "target.repo must be a non-empty owner/name repo slug",
  });

  const pr = positiveIntOrNull(raw.pr);
  if (pr === null) {
    throw new Error("target.pr must be a positive integer");
  }

  return { repo, pr };
}

function normalizeResultEntry(raw: any, fieldName: string): SteeringResultEntry {
  if (!raw || typeof raw !== "object") {
    throw new Error(`${fieldName} entry must be an object`);
  }

  const eventId = trimmedOrNull(raw.eventId);
  if (!eventId) {
    throw new Error(`${fieldName} entry requires a non-empty eventId`);
  }

  const seq = positiveIntOrNull(raw.seq);
  if (seq === null) {
    throw new Error(`${fieldName} entry requires a positive integer seq`);
  }

  const result = VALID_STEERING_RESULTS.has(raw.result) ? raw.result : null;
  if (!result) {
    throw new Error(`${fieldName} entry result must be one of: ${[...VALID_STEERING_RESULTS].join(", ")}`);
  }

  const acknowledgedAt = trimmedOrNull(raw.acknowledgedAt);
  if (!acknowledgedAt) {
    throw new Error(`${fieldName} entry requires a non-empty acknowledgedAt timestamp`);
  }

  let reason = null;
  if (raw.reason !== null && raw.reason !== undefined) {
    if (typeof raw.reason !== "string") {
      throw new Error(`${fieldName} entry reason must be a string or null`);
    }
    reason = raw.reason;
  }

  return { eventId, seq, result, reason, acknowledgedAt };
}

function normalizeEventList(rawList: unknown, fieldName: string) {
  if (!Array.isArray(rawList)) {
    return [];
  }
  return rawList.map((entry, index) => {
    try {
      return normalizeSteeringEvent(entry);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`${fieldName}[${index}] is invalid: ${detail}`);
    }
  });
}

function normalizeResultList(rawList: unknown, fieldName: string) {
  if (!Array.isArray(rawList)) {
    return [];
  }
  return rawList.map((entry, index) => normalizeResultEntry(entry, `${fieldName}[${index}]`));
}

/**
 * Normalize a raw steering state object into a validated, canonical shape.
 *
 * Durable steering state schema:
 * - runId {string} — identifies the target run
 * - schemaVersion {1} — version discriminator for future migration
 * - events {object[]} — ordered log of all submitted events
 * - effectiveStack {object[]} — events currently in effect
 * - queuedEvents {object[]} — events waiting for the next safe point
 * - resultHistory {object[]} — ordered log of all acknowledgement results
 * - latestResult {object|null} — most recent acknowledgement result
 * - nextSeq {number} — next expected seq value for ordering validation
 *
 * @param {object} raw
 * @returns {object} normalized steering state
 * @throws {Error} if required fields are missing
 */
export function normalizeSteeringState(raw: any): SteeringState {
  if (!raw || typeof raw !== "object") {
    throw new Error("Steering state must be a non-null object");
  }

  const runId = trimmedOrNull(raw.runId);
  if (!runId) {
    throw new Error("Steering state requires a non-empty runId");
  }

  if (raw.schemaVersion !== undefined && raw.schemaVersion !== CURRENT_SCHEMA_VERSION) {
    throw new Error(`Unsupported steering state schemaVersion '${raw.schemaVersion}'; expected ${CURRENT_SCHEMA_VERSION}`);
  }

  const events = normalizeEventList(raw.events, "events");
  const effectiveStack = normalizeEventList(raw.effectiveStack, "effectiveStack");
  const queuedEvents = normalizeEventList(raw.queuedEvents, "queuedEvents");
  const resultHistory = normalizeResultList(raw.resultHistory, "resultHistory");

  let latestResult = null;
  if (raw.latestResult !== null && raw.latestResult !== undefined) {
    latestResult = normalizeResultEntry(raw.latestResult, "latestResult");
  }

  let target = null;
  if (raw.target !== undefined) {
    try {
      target = normalizeSteeringTarget(raw.target);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`target is invalid: ${detail}`);
    }
  }

  return {
    runId,
    schemaVersion: CURRENT_SCHEMA_VERSION,
    target,
    events,
    effectiveStack,
    queuedEvents,
    resultHistory,
    latestResult,
    nextSeq: positiveIntOrNull(raw.nextSeq) ?? 1,
  };
}

/**
 * Create a fresh steering state for a new run.
 *
 * @param {string} runId
 * @param {{repo:string,pr:number}|null} [target]
 * @returns {object}
 */
export function createSteeringState(runId: string, target: { repo: string; pr: number } | null = null): SteeringState {
  if (typeof runId !== "string" || runId.trim().length === 0) {
    throw new Error("createSteeringState requires a non-empty runId");
  }
  return {
    runId: runId.trim(),
    schemaVersion: CURRENT_SCHEMA_VERSION,
    target: target ? normalizeSteeringTarget(target) : null,
    events: [],
    effectiveStack: [],
    queuedEvents: [],
    resultHistory: [],
    latestResult: null,
    nextSeq: 1,
  };
}

// ---------------------------------------------------------------------------
// Conflict detection
// ---------------------------------------------------------------------------

/**
 * Check if a new steering event conflicts with the existing effective stack.
 *
 * Conflict rules for v1:
 * - Exact duplicate hard_constraint directives (case-insensitive) are rejected.
 *   Two hard constraints with different content are allowed (additive stacking).
 *
 * @param {object} event - normalized steering event
 * @param {object[]} effectiveStack - current effective steering events
 * @param {object[]} queuedEvents - current queued steering events
 * @returns {string|null} conflict reason string, or null if no conflict
 */
function detectConflict(event: SteeringEvent, effectiveStack: SteeringEvent[], queuedEvents: SteeringEvent[] = []) {
  if (event.kind !== STEERING_KIND.HARD_CONSTRAINT) {
    return null;
  }

  const existingEvents = [...effectiveStack, ...queuedEvents];
  for (const existing of existingEvents) {
    if (
      existing.kind === STEERING_KIND.HARD_CONSTRAINT
      && existing.directive.toLowerCase() === event.directive.toLowerCase()
    ) {
      const location = effectiveStack.includes(existing) ? "effective stack" : "queued events";
      return `Duplicate hard_constraint directive already present in ${location} (seq ${existing.seq})`;
    }
  }
  return null;
}

function hasStopAtNextSafeGate(events: SteeringEvent[]) {
  return events.some((event) => event.kind === STEERING_KIND.STOP_AT_NEXT_SAFE_GATE);
}

// ---------------------------------------------------------------------------
// Steering submission
// ---------------------------------------------------------------------------

/**
 * Process a steering event against current run state and produce an
 * acknowledgement/result plus updated steering state. Main entry point for
 * operators submitting mid-flight corrections; see {@link STEERING_RESULT}
 * for the possible outcomes.
 *
 * @param {object} event - normalized steering event (from normalizeSteeringEvent)
 * @param {object} steeringState - current steering state (from normalizeSteeringState)
 * @param {string} loopState - current copilot loop state (a STATE constant value)
 * @returns {{ steeringState: object, result: object }}
 */
export function submitSteering(event: SteeringEvent, steeringState: SteeringState, loopState: string): { steeringState: SteeringState; result: SteeringResultEntry } {
  const acknowledgedAt = new Date().toISOString();

  // One acknowledgement for every branch. `record: false` (out-of-order seq)
  // leaves the event log and nextSeq untouched; `extra` adds queue/stack changes.
  const reply = (result: string, reason: string | null, { record = true, ...extra }: Partial<SteeringState> & { record?: boolean } = {}) => {
    const ackResult = { eventId: event.eventId, seq: event.seq, result, reason, acknowledgedAt };
    return {
      steeringState: {
        ...steeringState,
        latestResult: ackResult,
        resultHistory: [...steeringState.resultHistory, ackResult],
        ...(record && {
          events: [...steeringState.events, event],
          nextSeq: Math.max(steeringState.nextSeq, event.seq + 1),
        }),
        ...extra,
      },
      result: ackResult,
    };
  };

  // Validate seq ordering
  if (event.seq < steeringState.nextSeq) {
    return reply(
      STEERING_RESULT.REJECTED_INVALID_OR_CONFLICTING,
      `Sequence number ${event.seq} is out of order; expected >= ${steeringState.nextSeq}`,
      { record: false },
    );
  }

  // Check for conflicts with existing effective stack
  const conflictReason = detectConflict(event, steeringState.effectiveStack, steeringState.queuedEvents);
  if (conflictReason) {
    return reply(STEERING_RESULT.REJECTED_INVALID_OR_CONFLICTING, conflictReason);
  }

  const safePointCategory = classifySafePoint(loopState);

  if (event.kind === STEERING_KIND.STOP_AT_NEXT_SAFE_GATE) {
    if (hasStopAtNextSafeGate(steeringState.effectiveStack)) {
      return reply(STEERING_RESULT.APPLIED_NOW, "stop_at_next_safe_gate is already effective for this run");
    }

    if (hasStopAtNextSafeGate(steeringState.queuedEvents)) {
      return reply(STEERING_RESULT.QUEUED_FOR_SAFE_POINT, "stop_at_next_safe_gate is already queued for the next safe point");
    }
  }

  // Terminal loop states: reject or route to human decision
  if (safePointCategory === SAFE_POINT_CATEGORY.TERMINAL) {
    let result;
    let reason;

    if (loopState === STATE.BLOCKED_NEEDS_USER_DECISION) {
      result = STEERING_RESULT.NEEDS_HUMAN_DECISION;
      reason = "Loop is in blocked_needs_user_decision; human decision is required before steering can be applied";
    } else if (loopState === STATE.DONE) {
      result = STEERING_RESULT.REJECTED_UNSAFE_NOW;
      reason = "Loop run is already complete (done); steering has no effect";
    } else if (loopState === STATE.REVIEW_REQUEST_UNAVAILABLE) {
      result = STEERING_RESULT.REJECTED_UNSAFE_NOW;
      reason = "Loop is in review_request_unavailable terminal state; steering cannot be applied";
    } else {
      result = STEERING_RESULT.REJECTED_UNSAFE_NOW;
      reason = `Loop state '${loopState}' does not have an active run to steer`;
    }

    return reply(result, reason);
  }

  // Non-safe states or caller-requested deferred application: queue the event
  if (safePointCategory === SAFE_POINT_CATEGORY.NEXT_POINT || event.applyMode === "next_safe_point") {
    return reply(
      STEERING_RESULT.QUEUED_FOR_SAFE_POINT,
      `Loop is in '${loopState}' (not a safe point for immediate application); steering queued for next safe point`,
      { queuedEvents: [...steeringState.queuedEvents, event] },
    );
  }

  // Safe point and immediate mode: apply now
  return reply(STEERING_RESULT.APPLIED_NOW, null, { effectiveStack: [...steeringState.effectiveStack, event] });
}

// ---------------------------------------------------------------------------
// Queued steering promotion
// ---------------------------------------------------------------------------

/**
 * Promote queued steering events to the effective stack when the loop reaches
 * a safe point.
 *
 * Call this whenever the loop transitions to a new state. If the new state is
 * an IMMEDIATE safe point and there are queued events, they are moved to the
 * effective stack and their results updated to applied_now.
 *
 * @param {object} steeringState
 * @param {string} loopState - current loop state after the transition
 * @returns {{ steeringState: object, promoted: object[] }}
 */
export function promoteQueuedSteering(steeringState: SteeringState, loopState: string): { steeringState: SteeringState; promoted: SteeringEvent[] } {
  if (steeringState.queuedEvents.length === 0) {
    return { steeringState, promoted: [] };
  }

  const category = classifySafePoint(loopState);
  if (category !== SAFE_POINT_CATEGORY.IMMEDIATE) {
    return { steeringState, promoted: [] };
  }

  const promoted = [...steeringState.queuedEvents];
  const now = new Date().toISOString();

  const newResults = promoted.map((event) => ({
    eventId: event.eventId,
    seq: event.seq,
    result: STEERING_RESULT.APPLIED_NOW,
    reason: `Promoted from queue at safe point '${loopState}'`,
    acknowledgedAt: now,
  }));

  const updatedState = {
    ...steeringState,
    queuedEvents: [],
    effectiveStack: [...steeringState.effectiveStack, ...promoted],
    resultHistory: [...steeringState.resultHistory, ...newResults],
    latestResult: newResults.length > 0 ? newResults[newResults.length - 1] : steeringState.latestResult,
  };

  return { steeringState: updatedState, promoted };
}

// ---------------------------------------------------------------------------
// Effective constraints query
// ---------------------------------------------------------------------------

/**
 * Get the current effective steering constraints for a run.
 *
 * Returns a structured view over the effective stack, split by kind.
 *
 * @param {object} steeringState
 * @returns {{ hardConstraints: string[], preferences: string[], clarifications: string[], stopAtNextSafeGate: boolean, unknownConstraints: object[] }}
 */
export function getEffectiveConstraints(steeringState: SteeringState) {
  const hardConstraints: string[] = [];
  const preferences: string[] = [];
  const clarifications: string[] = [];
  const unknownConstraints: { kind: string; directive: string; seq: number }[] = [];
  let stopAtNextSafeGate = false;

  for (const event of steeringState.effectiveStack) {
    switch (event.kind) {
      case STEERING_KIND.HARD_CONSTRAINT:
        hardConstraints.push(event.directive);
        break;
      case STEERING_KIND.PREFERENCE:
        preferences.push(event.directive);
        break;
      case STEERING_KIND.CLARIFICATION:
        clarifications.push(event.directive);
        break;
      case STEERING_KIND.STOP_AT_NEXT_SAFE_GATE:
        stopAtNextSafeGate = true;
        break;
      default:
        unknownConstraints.push({
          kind: event.kind,
          directive: event.directive,
          seq: event.seq,
        });
        break;
    }
  }

  return { hardConstraints, preferences, clarifications, stopAtNextSafeGate, unknownConstraints };
}

// ---------------------------------------------------------------------------
// Loop state augmentation with effective steering
// ---------------------------------------------------------------------------

/**
 * Get the loop interpretation augmented with any active steering directives.
 *
 * This is the main integration point between the steering contract and the
 * async Copilot review/fix loop (the first proving target). Call this instead
 * of interpretLoopState when the run may have active steering state.
 *
 * Behavioral change applied by this function:
 * - When stop_at_next_safe_gate is effective and the loop is at an IMMEDIATE
 *   safe point, the nextAction is overridden to direct the loop to stop rather
 *   than continue to the next step.
 *
 * The steeringApplied flag lets callers know whether active steering changed
 * the default interpretation. The effectiveConstraints field exposes all
 * current steering for downstream use (e.g. injecting hard constraints into
 * agent context before a fix step).
 *
 * @param {object} snapshot - raw or normalized loop snapshot
 * @param {object} steeringState - current steering state for this run
 * @param {object} [refinementConfig] - interpreter refinement config; pass a config-derived
 *   `resolveRefinement(config)` so the base interpretation honors gates.preApproval.requireCi:false.
 * @returns {{ state: string, allowedTransitions: string[], nextAction: string, steeringApplied: boolean, pendingStopAtNextSafeGate: boolean, terminalStopAtNextSafeGate: boolean, effectiveConstraints: object }}
 */
export function resolveEffectiveLoopState(snapshot: unknown, steeringState: SteeringState, refinementConfig?: Parameters<typeof interpretLoopState>[1]) {
  const base = interpretLoopState(snapshot, refinementConfig);
  const constraints = getEffectiveConstraints(steeringState);
  const category = classifySafePoint(base.state);

  const steeringApplied = constraints.stopAtNextSafeGate
    || constraints.hardConstraints.length > 0
    || constraints.preferences.length > 0
    || constraints.clarifications.length > 0
    || constraints.unknownConstraints.length > 0;
  const pendingStopAtNextSafeGate = constraints.stopAtNextSafeGate && category === SAFE_POINT_CATEGORY.NEXT_POINT;
  const terminalStopAtNextSafeGate = constraints.stopAtNextSafeGate && category === SAFE_POINT_CATEGORY.TERMINAL;

  let nextAction = base.nextAction;

  if (constraints.stopAtNextSafeGate && category === SAFE_POINT_CATEGORY.IMMEDIATE) {
    nextAction = "Stop at this safe gate: a stop_at_next_safe_gate steering directive is active. Do not proceed to the next loop step.";
  } else if (pendingStopAtNextSafeGate) {
    nextAction = `Pending stop_at_next_safe_gate: stop at the next safe gate. Until then, current state remains '${base.state}' and the immediate action is: ${base.nextAction}`;
  } else if (terminalStopAtNextSafeGate) {
    nextAction = `stop_at_next_safe_gate is currently inactive because the loop is in terminal state '${base.state}'. Current action remains: ${base.nextAction}`;
  }

  return {
    ...base,
    nextAction,
    steeringApplied,
    pendingStopAtNextSafeGate,
    terminalStopAtNextSafeGate,
    effectiveConstraints: constraints,
  };
}

// ---------------------------------------------------------------------------
// Status/inspection output
// ---------------------------------------------------------------------------

/**
 * Get full inspection output for a run's steering state (event counts,
 * effective constraints, result history, and next expected seq).
 *
 * @param {object} steeringState
 * @returns {object}
 */
export function getSteeringStatus(steeringState: SteeringState) {
  const effectiveConstraints = getEffectiveConstraints(steeringState);
  return {
    runId: steeringState.runId,
    ...(steeringState.target ? { target: steeringState.target } : {}),
    schemaVersion: steeringState.schemaVersion,
    eventCount: steeringState.events.length,
    queuedCount: steeringState.queuedEvents.length,
    effectiveStackCount: steeringState.effectiveStack.length,
    effectiveConstraints,
    latestResult: steeringState.latestResult,
    resultHistory: steeringState.resultHistory,
    history: steeringState.events,
    nextSeq: steeringState.nextSeq,
  };
}
