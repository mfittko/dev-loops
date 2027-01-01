import {
  loadRunnerCoordinationState,
} from "./_pr-runner-coordination.mts";
import type { ClaimState, CoordinationState } from "./_pr-runner-coordination.mts";
export const STALE_RUNNER_ERROR = Object.freeze({
  STALE_RUNNER: "stale_runner",
  EXIT_SIGNAL_RECORDED: "exit_signal_recorded",
});
export const STALE_RUNNER_DEFAULT_MAX_AGE_MS = 30 * 60 * 1000;
function parsePositiveIntegerMs(value: unknown, fallback: number) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return Math.floor(parsed);
}
export function resolveStaleRunnerMaxAgeMs(options: { staleRunnerMaxAgeMs?: number } = {}, env: NodeJS.ProcessEnv = process.env) {
  const explicit = options?.staleRunnerMaxAgeMs;
  if (Number.isFinite(explicit) && explicit! > 0) { // cast: a finite value is a number.
    return Math.floor(explicit!);
  }
  const fromEnv = parsePositiveIntegerMs(env?.DEVLOOPS_STALE_RUNNER_MAX_AGE_MS, NaN);
  if (Number.isFinite(fromEnv) && fromEnv > 0) {
    return fromEnv;
  }
  return STALE_RUNNER_DEFAULT_MAX_AGE_MS;
}
function normalizeRunIdForSignal(runId: unknown) {
  return typeof runId === "string" && runId.trim().length > 0 ? runId.trim() : null;
}
function isExitSignalForClaim(entry: CoordinationState["exitSignals"][number], active: CoordinationState["activeRun"]) {
  return active?.runId && normalizeRunIdForSignal(entry?.runId) === active.runId
    && Date.parse(entry.at!) >= Date.parse(active.claimedAt!); // cast: `Date.parse` gives NaN for null, and the comparison is false.
}
export function findStaleRunnerMatch(state: ClaimState | null | undefined, { now, maxAgeMs }: { now: number; maxAgeMs: number }) {
  if (!state || !state.activeRun) return null;
  const active = state.activeRun;
  if (!active.runId) return null;
  const claimedAt = typeof active.claimedAt === "string" ? Date.parse(active.claimedAt) : NaN;
  const updatedAt = typeof active.updatedAt === "string" ? Date.parse(active.updatedAt) : NaN;
  const claimedCorrupt = !Number.isFinite(claimedAt);
  const updatedCorrupt = !Number.isFinite(updatedAt);
  if (claimedCorrupt || updatedCorrupt) {
    return {
      runId: active.runId,
      claimedAt: active.claimedAt ?? "(corrupt)",
      updatedAt: active.updatedAt ?? "(corrupt)",
      claimedAgeMs: claimedCorrupt ? -1 : now - claimedAt,
      updatedAgeMs: updatedCorrupt ? -1 : now - updatedAt,
      maxAgeMs,
      corruptedTimestamp: true,
    };
  }
  const claimedAgeMs = now - claimedAt;
  const updatedAgeMs = now - updatedAt;
  if (claimedAgeMs > maxAgeMs && updatedAgeMs > maxAgeMs) {
    return {
      runId: active.runId,
      claimedAt: active.claimedAt,
      updatedAt: active.updatedAt,
      claimedAgeMs,
      updatedAgeMs,
      maxAgeMs,
    };
  }
  return null;
}
export async function detectStaleRunner({ repo, pr, now = Date.now(), maxAgeMs, cwd = process.cwd() }: { repo?: string; pr?: number | string | null; now?: number; maxAgeMs?: number; cwd?: string } = {}) {
  if (!repo || typeof repo !== "string") {
    throw new Error("detectStaleRunner requires a non-empty repo slug");
  }
  if (pr === undefined || pr === null) {
    throw new Error("detectStaleRunner requires a PR number");
  }
  const effectiveMaxAgeMs = resolveStaleRunnerMaxAgeMs({ staleRunnerMaxAgeMs: maxAgeMs });
  const loaded = await loadRunnerCoordinationState({ repo, pr, cwd });
  if (loaded.state === null) {
    return {
      ok: true,
      status: "no_owner_record",
      repo,
      pr,
      activeRun: null,
      staleRunner: null,
      exitSignal: null,
      filePath: loaded.filePath,
      maxAgeMs: effectiveMaxAgeMs,
    };
  }
  const state = loaded.state;
  const active = state.activeRun;
  const staleMatch = findStaleRunnerMatch(state, { now, maxAgeMs: effectiveMaxAgeMs });
  const signals = (state.exitSignals || []).filter((entry) => isExitSignalForClaim(entry, active));
  const exitSignal = signals.length > 0
    ? {
        runId: active!.runId, // cast: a signal matches only an active run.
        signals,
      }
    : null;
  if (exitSignal !== null) {
    return {
      ok: false,
      error: STALE_RUNNER_ERROR.EXIT_SIGNAL_RECORDED,
      status: "exit_signal_recorded",
      repo,
      pr,
      activeRun: active,
      staleRunner: null,
      exitSignal,
      filePath: loaded.filePath,
      maxAgeMs: effectiveMaxAgeMs,
      message: `Run ${active!.runId} has an exit signal recorded for ${repo}#${pr}; refuse to proceed with merge.`,
    };
  }
  if (staleMatch !== null) {
    return {
      ok: false,
      error: STALE_RUNNER_ERROR.STALE_RUNNER,
      status: "stale_runner",
      repo,
      pr,
      activeRun: active,
      staleRunner: staleMatch,
      exitSignal: null,
      filePath: loaded.filePath,
      maxAgeMs: effectiveMaxAgeMs,
      message: `Active run ${staleMatch.runId} for ${repo}#${pr} is stale (claimed ${staleMatch.claimedAgeMs}ms ago, last updated ${staleMatch.updatedAgeMs}ms ago, max age ${staleMatch.maxAgeMs}ms).`,
    };
  }
  return {
    ok: true,
    status: "fresh_runner",
    repo,
    pr,
    activeRun: active,
    staleRunner: null,
    exitSignal: null,
    filePath: loaded.filePath,
    maxAgeMs: effectiveMaxAgeMs,
  };
}
/** Pure live/stale verdict for the active claim, with a reason naming the owner run. */
export function describeRunnerLiveness(state: ClaimState | null | undefined, { now = Date.now(), maxAgeMs = resolveStaleRunnerMaxAgeMs() } = {}) {
  const active = state?.activeRun;
  if (!active?.runId) return { stale: false, staleReason: "no active owner" };
  // cast: an active run implies a state.
  if ((state!.exitSignals || []).some((entry) => isExitSignalForClaim(entry, active))) {
    return { stale: true, staleReason: `owner run ${active.runId} recorded an exit signal` };
  }
  const match = findStaleRunnerMatch(state, { now, maxAgeMs });
  if (match !== null) {
    return { stale: true, staleReason: `stale owner run ${active.runId} (${match.corruptedTimestamp ? "corrupt timestamp" : `last updated ${match.updatedAgeMs}ms ago`}, max age ${maxAgeMs}ms)` };
  }
  return { stale: false, staleReason: `owner run ${active.runId} is live (updated ${now - Date.parse(active.updatedAt!)}ms ago)` }; // cast: a corrupt timestamp is a stale match above.
}
