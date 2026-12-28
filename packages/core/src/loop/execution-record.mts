/**
 * execution-record.mts — compact per-execution-unit telemetry record, the
 * dev-loop execution-cap effort's final telemetry slice.
 *
 * Earlier execution-cap slices bounded the dev-loop's execution units (child
 * launch, reviewer unit, role budget) and enforced single watcher ownership.
 * None of them measure what a unit actually cost. This module adds one
 * compact, honesty-gated telemetry RECORD per execution unit (coordinator
 * phase, reviewer unit, judge round, fixer pass, watch cycle).
 *
 * LOCAL/harness-observable metrics (prompt/context bytes, turns, tool calls,
 * local tool time) are always measured — a genuine local zero is a real zero. PROVIDER-owned
 * metrics (input/output/cache-read tokens) are honesty-gated: a harness
 * that cannot observe a dimension must report it `{ available:false,
 * reason }`, NEVER a coerced/estimated zero, and — the core fidelity guard
 * — must never be handed a numeric value for a dimension its profile marks
 * unavailable (fail closed). Child wall time (childWallTimeMs) is a
 * wall-clock measurement, not provider telemetry: any harness may report
 * it, regardless of its provider-token profile — measured when a finite
 * non-negative value is supplied, else `{ available:false, reason }`,
 * never a coerced zero.
 *
 * Pure and offline: no GitHub, no clock, no file access.
 */
import { HARNESS_VALUES } from "./reviewer-unit-bound.mts";
import { deepFreeze, isNonEmptyString } from "./normalize.mts";

export const EXECUTION_RECORD_SCHEMA_VERSION = 1;

/** The five execution-unit kinds this record covers. */
export const EXECUTION_UNIT_ROLES = Object.freeze([
  "coordinator_phase",
  "reviewer_unit",
  "judge_round",
  "fixer_pass",
  "watch_cycle",
]);

/**
 * Per-harness provider-token-telemetry capability. Conservative honest
 * defaults: `claude` observes provider token usage; `pi` and `codex` do not
 * — we have no ground truth that either exposes per-unit provider token
 * usage, so a record for them must never claim a measured token value (the
 * dev-loop execution-cap telemetry non-goal: never claim telemetry a harness
 * does not expose).
 */
export const TELEMETRY_HARNESS_PROFILES = Object.freeze({
  claude: Object.freeze({ providerTokens: "available" }),
  codex: Object.freeze({ providerTokens: "unavailable" }),
  pi: Object.freeze({ providerTokens: "unavailable" }),
});

const profileKeys = Object.keys(TELEMETRY_HARNESS_PROFILES).slice().sort();
const harnessKeys = HARNESS_VALUES.slice().sort();
if (profileKeys.length !== harnessKeys.length || profileKeys.some((k, i) => k !== harnessKeys[i])) {
  throw new Error("execution-record.mts: TELEMETRY_HARNESS_PROFILES must cover exactly HARNESS_VALUES");
}

/** @param {unknown} value @returns {boolean} */
function isHexHeadSha(value: unknown): boolean {
  return typeof value === "string" && /^[0-9a-f]{7,64}$/i.test(value.trim());
}
/** @param {unknown} value @returns {boolean} discrete non-negative counter. */
function isNonNegativeInteger(value: unknown): boolean {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}
/** @param {unknown} value @returns {boolean} a genuine measurable non-negative duration/count. */
function isNonNegativeFiniteNumber(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}
/**
 * Resolve one PROVIDER-token dimension's honesty-gated value. `null` means
 * "not observed" and is recorded as `{available:false, reason}` — never
 * coerced to 0. A non-null value is only accepted when the harness profile
 * marks the dimension observable; otherwise this is the core fidelity guard
 * and fails closed (a harness that cannot observe the metric must never
 * report a number for it).
 */
function resolveProviderTokenDimension({ harness, dim, value, reason, role, observable }: { harness: string; dim: string; value: unknown; reason: unknown; role: string; observable: boolean }) {
  if (value === null || value === undefined) {
    const defaultReason = observable
      ? `harness ${harness} exposes token telemetry but no value was reported for this ${role}`
      : `harness ${harness} does not expose provider token usage telemetry`;
    // isNonEmptyString checks that it is a string.
    return Object.freeze({ available: false, value: null, reason: isNonEmptyString(reason) ? (reason as string).trim() : defaultReason });
  }
  if (!observable) {
    throw new Error(`GATE-EXEC-EXECUTION-RECORD: execution-unit record failed validation; refusing to proceed (harness ${harness} does not expose provider token usage telemetry — providerTokens.${dim} must never report a value, got ${JSON.stringify(value)})`);
  }
  if (!isNonNegativeFiniteNumber(value)) {
    throw new TypeError(`providerTokens.${dim} must be a finite non-negative number or null, got ${JSON.stringify(value)}`);
  }
  return Object.freeze({ available: true, value, reason: null });
}

/**
 * Resolve childWallTimeMs. Any harness may report it (a wall-clock
 * measurement, not provider telemetry) — measured-or-unavailable-with-reason,
 * never gated on the provider-token profile.
 */
function resolveChildWallTime({ value, reason, role }: { value: unknown; reason: unknown; role: string }) {
  if (value === null || value === undefined) {
    const defaultReason = `child wall time not reported by harness for this ${role}`;
    return Object.freeze({ available: false, value: null, reason: isNonEmptyString(reason) ? (reason as string).trim() : defaultReason });
  }
  if (!isNonNegativeFiniteNumber(value)) {
    throw new TypeError(`childWallTimeMs must be a finite non-negative number or null, got ${JSON.stringify(value)}`);
  }
  return Object.freeze({ available: true, value, reason: null });
}

/**
 * Build one compact per-execution-unit telemetry record.
 *
 * @param {object} input
 * @param {"pi"|"claude"|"codex"} input.harness
 * @param {"coordinator_phase"|"reviewer_unit"|"judge_round"|"fixer_pass"|"watch_cycle"} input.role
 * @param {{headSha:string, phase?, round?, unit?, unitId?}} input.identity
 * @param {number} input.promptBytes @param {number} input.contextBytes
 * @param {number} input.turns @param {number} input.toolCalls
 * @param {{input:number|null, output:number|null, cacheRead:number|null, reasons?:object}} input.providerTokens
 * @param {number} input.localToolTimeMs @param {number|null} input.childWallTimeMs
 * @param {string|null} input.waitOwner @param {string} input.outcome
 * @returns {object} frozen record.
 */
export function buildExecutionUnitRecord({
  harness,
  role,
  identity,
  promptBytes,
  contextBytes,
  turns,
  toolCalls,
  providerTokens = {},
  localToolTimeMs,
  childWallTimeMs = null,
  childWallTimeMsReason,
  waitOwner = null,
  outcome,
}: {
  // The function refuses a missing or unknown harness, role or identity.
  harness: string;
  role: string;
  identity: { headSha: string; unitId?: unknown; unit?: unknown; round?: unknown; phase?: unknown };
  promptBytes?: number;
  contextBytes?: number;
  turns?: number;
  toolCalls?: number;
  providerTokens?: { input?: unknown; output?: unknown; cacheRead?: unknown; reasons?: { input?: unknown; output?: unknown; cacheRead?: unknown } };
  localToolTimeMs?: number;
  childWallTimeMs?: number | null;
  childWallTimeMsReason?: string;
  waitOwner?: string | null;
  outcome?: string;
  // The default only keeps the destructure safe; the checks below refuse an empty input.
} = {} as { harness: string; role: string; identity: { headSha: string } }) {
  if (!HARNESS_VALUES.includes(harness)) {
    throw new TypeError(`buildExecutionUnitRecord requires harness to be one of ${HARNESS_VALUES.join(", ")}, got ${JSON.stringify(harness)}`);
  }
  if (!EXECUTION_UNIT_ROLES.includes(role)) {
    throw new TypeError(`buildExecutionUnitRecord requires role to be one of ${EXECUTION_UNIT_ROLES.join(", ")}, got ${JSON.stringify(role)}`);
  }
  if (!identity || typeof identity !== "object" || !isHexHeadSha(identity.headSha)) {
    throw new TypeError("buildExecutionUnitRecord requires identity.headSha to be a hex string (7-64 chars)");
  }
  const headSha = identity.headSha.trim().toLowerCase();
  const derivedUnitId = identity.unitId ?? identity.unit ?? identity.round ?? identity.phase;
  if (derivedUnitId === null || derivedUnitId === undefined || (typeof derivedUnitId === "string" && derivedUnitId.trim().length === 0)) {
    throw new TypeError("buildExecutionUnitRecord requires identity to carry at least one of unitId/unit/round/phase");
  }
  const unitId = String(derivedUnitId).trim();
  if (!isNonEmptyString(outcome)) {
    throw new TypeError("buildExecutionUnitRecord requires a non-empty outcome");
  }
  if (waitOwner !== null && !isNonEmptyString(waitOwner)) {
    throw new TypeError("buildExecutionUnitRecord requires waitOwner to be a non-empty string or null");
  }

  const localMetric = (value: unknown, label: string) => {
    if (!isNonNegativeInteger(value)) {
      throw new TypeError(`${label} must be a finite non-negative integer, got ${JSON.stringify(value)}`);
    }
    return value;
  };
  if (!isNonNegativeFiniteNumber(localToolTimeMs)) {
    throw new TypeError(`localToolTimeMs must be a finite non-negative number, got ${JSON.stringify(localToolTimeMs)}`);
  }
  const metrics = Object.freeze({
    promptBytes: localMetric(promptBytes, "promptBytes"),
    contextBytes: localMetric(contextBytes, "contextBytes"),
    turns: localMetric(turns, "turns"),
    toolCalls: localMetric(toolCalls, "toolCalls"),
    localToolTimeMs,
  });

  // The HARNESS_VALUES check above covers every profile key.
  const observable = TELEMETRY_HARNESS_PROFILES[harness as keyof typeof TELEMETRY_HARNESS_PROFILES].providerTokens === "available";
  const reasons = providerTokens.reasons ?? {};
  const providerTokensNorm = Object.freeze({
    input: resolveProviderTokenDimension({ harness, dim: "input", value: providerTokens.input ?? null, reason: reasons.input, role, observable }),
    output: resolveProviderTokenDimension({ harness, dim: "output", value: providerTokens.output ?? null, reason: reasons.output, role, observable }),
    cacheRead: resolveProviderTokenDimension({ harness, dim: "cacheRead", value: providerTokens.cacheRead ?? null, reason: reasons.cacheRead, role, observable }),
  });
  const childWallTimeNorm = resolveChildWallTime({ value: childWallTimeMs, reason: childWallTimeMsReason, role });

  const availability = Object.freeze({
    providerTokensInput: Object.freeze({ available: providerTokensNorm.input.available, reason: providerTokensNorm.input.reason }),
    providerTokensOutput: Object.freeze({ available: providerTokensNorm.output.available, reason: providerTokensNorm.output.reason }),
    providerTokensCacheRead: Object.freeze({ available: providerTokensNorm.cacheRead.available, reason: providerTokensNorm.cacheRead.reason }),
    childWallTimeMs: Object.freeze({ available: childWallTimeNorm.available, reason: childWallTimeNorm.reason }),
  });
  const hasUnavailableProviderMetric = !providerTokensNorm.input.available
    || !providerTokensNorm.output.available
    || !providerTokensNorm.cacheRead.available;

  return deepFreeze({
    schemaVersion: EXECUTION_RECORD_SCHEMA_VERSION,
    role,
    harness,
    headSha,
    unitId,
    identity: {
      headSha,
      unitId,
      phase: identity.phase ?? null,
      round: identity.round ?? null,
      unit: identity.unit ?? null,
    },
    metrics,
    providerTokens: providerTokensNorm,
    childWallTimeMs: childWallTimeNorm,
    waitOwner,
    outcome,
    availability,
    hasUnavailableProviderMetric,
  });
}
