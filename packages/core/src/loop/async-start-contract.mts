/**
 * Async-start contract enforcement for the dev-loop startup path.
 *
 * This module enforces the requirement that dev-loop execution scripts
 * (outer-loop, watch-cycle, etc.) must run within a visible harness-managed async
 * context rather than as detached local processes (nohup, disowned shell jobs,
 * tmux/screen sessions, ad hoc while/sleep loops, etc.).
 *
 * The enforcement seam is a startup check that verifies the presence of an
 * async context marker. When the marker is absent, the check fails closed
 * and returns a machine-readable rejection rather than silently proceeding.
 *
 * Async context marker (required when workflow.asyncStartMode is `required`)
 * — see `@dev-loops/core/loop/run-context`:
 * - DEVLOOPS_RUN_ID env var (neutral, harness-agnostic)
 * - PI_SUBAGENT_RUN_ID env var (legacy alias injected by pi-subagents <= 0.64)
 * - the native Pi async-runner markers (pi-subagents >= 0.65): PI_SUBAGENT_CHILD=1 together
 *   with a non-empty PI_SUBAGENT_PARENT_SESSION
 *
 * Allowed modes:
 * - workflow.asyncStartMode: required | allowed
 * - Snapshot/test mode (when both --copilot-input and --reviewer-input are provided)
 *   implicitly skips the check since no real async ownership is needed
 *
 * This module is intentionally pure and side-effect free.
 */

import {
  NATIVE_PI_CHILD_MARKER,
  NATIVE_PI_PARENT_SESSION_MARKER,
  RUN_ID_MARKERS,
  isClaudeHarness,
  isNativePiAsyncContext,
  resolveRuntimeHarness,
} from "./run-context.mjs";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * Environment variable names that carry an async-context run id.
 * Sourced from the shared run-context contract so the markers stay in one place.
 * The native Pi async-runner markers are checked separately (they carry no run id — see
 * `validateAsyncStartContext`).
 */
export const ASYNC_CONTEXT_MARKERS = RUN_ID_MARKERS;

/** Supported workflow async-start modes. */
export const ASYNC_START_MODE = Object.freeze({
  REQUIRED: "required",
  ALLOWED: "allowed",
});

/** Async-start validation result status values. */
export const ASYNC_START_STATUS = Object.freeze({
  /** A valid harness-managed async context was detected. */
  VALID: "valid",
  /** The workflow explicitly allows non-async startup for this context. */
  ALLOWED: "allowed",
  /** The check was skipped because the caller is in snapshot/test mode. */
  SNAPSHOT_MODE: "snapshot_mode",
  /** No harness-managed async context was detected; fail closed. */
  REJECTED: "rejected",
});

/**
 * Resolve the effective async-start mode for the current harness.
 *
 * The async-start contract is configurable via `workflow.asyncStartMode`
 * (`required` | `allowed`) — see defaults.yaml. It exists to stop the Pi
 * harness from running the loop as a detached, uninspectable background
 * process. Claude Code's Agent tool has no detached-process variant (each
 * subagent run is visible and inspectable), so under the Claude harness a
 * *recognized* mode is relaxed to `allowed` at runtime. An unrecognized
 * (e.g. typo'd) `configuredMode` is returned verbatim — not relaxed — so
 * `validateAsyncStartContext` still rejects it and the config error surfaces
 * even under Claude. Pi behavior is unchanged: outside Claude the configured
 * mode is always returned verbatim.
 *
 * @param {string} configuredMode - Mode from workflow config; normally
 *   `"required"` | `"allowed"`, but any value is accepted and an unrecognized
 *   one is passed through unchanged for downstream validation.
 * @param {Record<string, string|undefined>} [env]
 * @returns {string} The effective mode (`"allowed"` when a recognized mode is
 *   relaxed under Claude; otherwise `configuredMode` verbatim).
 */
export function resolveEffectiveAsyncStartMode(configuredMode: string, env: Record<string, string | undefined> = process.env): string {
  // Only relax a recognized mode. An unrecognized configuredMode must pass through
  // verbatim so validateAsyncStartContext still rejects it (surfacing the config
  // error) rather than having the Claude relaxation silently mask a typo'd value.
  const isRecognizedMode =
    configuredMode === ASYNC_START_MODE.REQUIRED || configuredMode === ASYNC_START_MODE.ALLOWED;
  if (isRecognizedMode && isClaudeHarness(env)) {
    return ASYNC_START_MODE.ALLOWED;
  }
  return configuredMode;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/**
 * Validate that the current execution context is a visible harness-managed async run.
 *
 * Returns a result object describing whether the check passed, was allowed by
 * config, or was rejected. Callers should treat `rejected` as a hard stop.
 *
 * @param {object} params
 * @param {Record<string, string|undefined>} [params.env] - Environment variables to inspect.
 * @param {boolean} [params.isSnapshotMode] - True when running in snapshot/test input mode.
 * @param {"required"|"allowed"} [params.asyncStartMode] - Settings-driven async-start mode.
 * @param {object|null} [params.nativeCodexContext] - Explicit identity evidence resolved by the caller; no IO here.
 * @returns {{ status: string, reason: string, detectedMarker: string|null }}
 */
export function validateAsyncStartContext({
  env = process.env,
  isSnapshotMode = false,
  asyncStartMode = ASYNC_START_MODE.REQUIRED,
  nativeCodexContext = null,
}: {
  env?: Record<string, string | undefined>;
  isSnapshotMode?: boolean;
  asyncStartMode?: string;
  nativeCodexContext?: { status?: string; threadId?: string; reason?: string } | null;
} = {}) {
  // Snapshot/test mode implicitly skips — no real async ownership needed
  if (isSnapshotMode) {
    return {
      status: ASYNC_START_STATUS.SNAPSHOT_MODE,
      reason: "Snapshot/test input mode; async-start check not required.",
      detectedMarker: null,
    };
  }

  if (
    asyncStartMode !== ASYNC_START_MODE.REQUIRED &&
    asyncStartMode !== ASYNC_START_MODE.ALLOWED
  ) {
    return {
      status: ASYNC_START_STATUS.REJECTED,
      reason:
        `Unrecognized workflow.asyncStartMode value ${JSON.stringify(asyncStartMode)}. ` +
        `Expected ${ASYNC_START_MODE.REQUIRED} or ${ASYNC_START_MODE.ALLOWED}.`,
      detectedMarker: null,
    };
  }

  if (resolveRuntimeHarness(env) === "codex") {
    const valid = env.DEVLOOPS_DETACHED !== "1" && nativeCodexContext?.status === "valid" &&
      nativeCodexContext.threadId === env.CODEX_THREAD_ID;
    return {
      status: valid ? ASYNC_START_STATUS.VALID : ASYNC_START_STATUS.REJECTED,
      reason: valid ? "Async context verified via native Codex thread_spawn metadata." :
        `Native Codex async context rejected: ${env.DEVLOOPS_DETACHED === "1" ? "detached execution" : nativeCodexContext?.reason ?? "verified native child metadata required; CODEX_THREAD_ID alone is not evidence"}.`,
      detectedMarker: valid ? "CODEX_THREAD_ID" : null,
    };
  }

  // Check for any async context marker (DEVLOOPS_RUN_ID)
  for (const marker of ASYNC_CONTEXT_MARKERS) {
    const value = env[marker];
    if (typeof value === "string" && value.trim().length > 0) {
      return {
        status: ASYNC_START_STATUS.VALID,
        reason: `Async context detected via ${marker}.`,
        detectedMarker: marker,
      };
    }
  }

  // Native Pi async-runner markers (pi-subagents >= 0.65). They carry no run id, so they are
  // checked after the run-id carriers: a real run id stays the preferred evidence, while the
  // native markers keep the contract satisfiable now that the legacy alias is gone.
  if (isNativePiAsyncContext(env)) {
    return {
      status: ASYNC_START_STATUS.VALID,
      reason:
        `Async context detected via ${NATIVE_PI_CHILD_MARKER}=1 + ${NATIVE_PI_PARENT_SESSION_MARKER}.`,
      detectedMarker: NATIVE_PI_CHILD_MARKER,
    };
  }

  if (asyncStartMode === ASYNC_START_MODE.ALLOWED) {
    return {
      status: ASYNC_START_STATUS.ALLOWED,
      reason: "Async-start check allowed by workflow.asyncStartMode=allowed.",
      detectedMarker: null,
    };
  }

  if (env.DEVLOOPS_DETACHED === "1") {
    return {
      status: ASYNC_START_STATUS.REJECTED,
      reason:
        "Detected detached local background execution; detached/local fallback is diagnostic-only " +
        "and does not satisfy the async-start contract. Restart via harness-managed async mode. " +
        "Any relaxed posture must come from repository-maintained workflow policy.",
      detectedMarker: null,
    };
  }

  // No complete async-context evidence found — fail closed. Keep the run-id carrier
  // names sourced from the contract and describe native Pi evidence as harness-supplied,
  // never as markers to set manually in a detached process.
  const [primaryMarker, ...aliasMarkers] = ASYNC_CONTEXT_MARKERS;
  const carrierHint = aliasMarkers.length
    ? `${primaryMarker} (or the legacy ${aliasMarkers.join("/")} alias)`
    : primaryMarker;
  const markerHint =
    `A harness-managed run may carry ${carrierHint}; native Pi async subagents supply ` +
    `${NATIVE_PI_CHILD_MARKER}=1 together with a non-blank ${NATIVE_PI_PARENT_SESSION_MARKER}. ` +
    "Restart via a harness-managed async subagent; do not set these markers in a detached process. ";
  return {
    status: ASYNC_START_STATUS.REJECTED,
    reason:
      "No async context detected. " +
      "The dev-loop must run within a visible async subagent session, " +
      "not as a detached local process. " +
      markerHint +
      "Repository-maintained workflow policy controls any exceptions.",
    detectedMarker: null,
  };
}

/**
 * Build a fail-closed error payload for rejected async-start validation.
 *
 * This returns the same JSON error shape used by the CLI scripts so callers
 * can emit it on stderr and exit non-zero.
 *
 * @param {{ status: string, reason: string }} validationResult
 * @returns {{ ok: false, error: string, asyncStartContract: string }}
 */
export function buildAsyncStartRejection(validationResult: { status: string; reason: string }) {
  return {
    ok: false,
    error: validationResult.reason,
    asyncStartContract: "rejected",
  };
}
