/**
 * Harness adapter interface.
 *
 * Abstracts runtime concerns that vary between agent harnesses (Pi, Claude,
 * local CLI, test) so the dev-loop dispatch and handoff path stays harness-agnostic.
 *
 * This slice is intentionally minimal. Add methods only when the dispatch/handoff
 * path needs them; do not turn the adapter into a generic process wrapper.
 */

export interface HarnessAdapter {
  /** Current working directory for the active session. */
  getCwd: () => string;
  /** Active environment variables. */
  getEnv: () => NodeJS.ProcessEnv;
  /** Whether the session is interactive (vs batch/automated). */
  isInteractive: () => boolean;
  /** Whether the session is running inside the Pi agent harness. */
  isInsidePi: () => boolean;
  /** Best-effort repository root; falls back to cwd. */
  getRepoRoot: () => string;
}

const REQUIRED_METHODS = ["getCwd", "getEnv", "isInteractive", "isInsidePi", "getRepoRoot"] as const;

/**
 * Validate and freeze a harness-adapter implementation.
 *
 * @param {Partial<HarnessAdapter>} impl
 * @returns {HarnessAdapter}
 */
export function createHarnessAdapter(impl: Partial<HarnessAdapter>): Readonly<HarnessAdapter> {
  if (!impl || typeof impl !== "object") {
    throw new TypeError("createHarnessAdapter: impl must be an object");
  }

  for (const method of REQUIRED_METHODS) {
    if (typeof impl[method] !== "function") {
      throw new TypeError(`createHarnessAdapter: missing required method "${method}"`);
    }
  }

  // cast: the frozen object holds each member of HarnessAdapter.
  return Object.freeze({
    getCwd: impl.getCwd,
    getEnv: impl.getEnv,
    isInteractive: impl.isInteractive,
    isInsidePi: impl.isInsidePi,
    getRepoRoot: impl.getRepoRoot,
  }) as Readonly<HarnessAdapter>;
}

/**
 * Type guard for adapter values.
 *
 * @param {*} value
 * @returns {value is HarnessAdapter}
 */
export function isHarnessAdapter(value: unknown): value is HarnessAdapter {
  if (!value || typeof value !== "object") {
    return false;
  }
  // cast: each member is read as unknown; only its type of "function" counts.
  return REQUIRED_METHODS.every((method) => typeof (value as Partial<HarnessAdapter>)[method] === "function");
}
