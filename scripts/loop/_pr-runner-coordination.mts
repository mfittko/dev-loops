import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { normalizeRepoSlug as coreNormalizeRepoSlug, parseRepoSlugParts } from "@dev-loops/core/github/repo-slug";
import { clearRunContextForRun, isOtherSessionOfLane, resolveRunId, resolveRuntimeHarness } from "@dev-loops/core/loop/run-context";
import { renderCliText } from "@dev-loops/core/loop/cli-command";
import { WATCH_KINDS } from "@dev-loops/core/loop/watcher-exclusivity";
import {
  loadStateFile as loadSharedStateFile,
  saveStateFile as saveSharedStateFile,
  withStateFileLock as withSharedStateFileLock,
} from "./_steering-state-file.mts";
import { shellQuote } from "../lib/checkout-delegation-refusal.mts";
import { describeRunnerLiveness, detectStaleRunner, findStaleRunnerMatch, resolveStaleRunnerMaxAgeMs, STALE_RUNNER_ERROR } from "./_stale-runner-detection.mts";
import { shellWord } from "../lib/timeout-flag.mts";
import { resolveRepoRoot } from "../lib/repo-root.mts";
export const RUNNER_COORDINATION_SCHEMA_VERSION = 2;
export const RUNNER_COORDINATION_SUPPORTED_SCHEMA_VERSIONS = Object.freeze([1, 2]);
export const RUNNER_COORDINATION_HISTORY_LIMIT = 50; // cap audit trail; heartbeats append per-round, keep the most recent 50 events
export const RUNNER_OWNERSHIP_ERROR = Object.freeze({
  ACTIVE_RUN_EXISTS: "active_run_exists",
  OWNERSHIP_LOST: "ownership_lost",
  OWNERSHIP_MISSING: "ownership_missing",
  RUN_ID_REQUIRED: "run_id_required",
  EXIT_SIGNAL_RECORDED: "exit_signal_recorded",
  WATCH_HEAD_REQUIRED: "watch_head_required",
  WATCH_KIND_INVALID: "watch_kind_invalid",
});
type WatchClaim = { head: string; waitKind: string; updatedAt: string };
type ActiveRun = { runId: string; claimedAt: string | null; updatedAt: string | null; watch?: WatchClaim };
type ExitSignal = { runId: string; at: string | null; reason: string | null };
/** The normalized coordination record; `history` entries are the parsed JSON as stored. */
export interface CoordinationState {
  schemaVersion: number;
  target: { repo: string; pr: number };
  activeRun: ActiveRun | null;
  previousRun: { runId: string; replacedAt: string | null; replacedByRunId: string | null } | null;
  history: any[];
  exitSignals: ExitSignal[];
}
/** The result of one ownership call: a success carries `status`, a refusal carries `error` and `message`. */
export interface RunnerResult {
  ok: boolean;
  status?: string;
  error?: string;
  message?: string;
  repo: string;
  pr: number;
  runId: string | null;
  activeRun: ActiveRun | null;
  previousRun?: CoordinationState["previousRun"];
  exitSignals?: ExitSignal[];
  filePath: string | null;
  /** The stored watch claim (parsed JSON); a caller reads it after `ok`. */
  watch?: any;
  recovery?: { evidence: string; displacedRunId: string; maxAgeMs?: number };
  remedy?: string;
  skippedReason?: string;
}
/** The fields of a claim that the liveness readers use. */
export type ClaimState = Pick<CoordinationState, "activeRun"> & { exitSignals?: ExitSignal[] };
type Liveness = { now?: string; maxAgeMs?: number; env?: NodeJS.ProcessEnv };
/** The target options of one ownership call; `repo` and `pr` are validated at run time. */
type TargetOptions = { repo?: string; pr?: number | string; cwd?: string; filePath?: string | null };
type RunOptions = TargetOptions & { runId?: string | null; now?: string };

const normalizeRepoSlug = (repo: unknown): string => coreNormalizeRepoSlug(repo as string, { // cast: the core function refuses a non-slug value.
  errorMessage: `Invalid repo slug for coordination target path: ${JSON.stringify(repo)}`,
});
function normalizePr(pr: unknown) {
  const number = typeof pr === "number" ? pr : Number(pr);
  if (!Number.isInteger(number) || number <= 0) {
    throw new Error(`Invalid pull request number for runner coordination: ${JSON.stringify(pr)}`);
  }
  return number;
}
function normalizeRunId(runId: unknown) {
  return typeof runId === "string" && runId.trim().length > 0
    ? runId.trim()
    : null;
}
function normalizeClaimGeneration(claim: any) {
  return {
    claimedAt: typeof claim?.claimedAt === "string" ? claim.claimedAt : null,
    updatedAt: typeof claim?.updatedAt === "string" ? claim.updatedAt : null,
  };
}
/**
 * Whether a supplied takeover expectation can name a claim generation: a plain
 * object carrying `claimedAt` and `updatedAt`, each a string or null. Any other
 * object-typed value (a `Date`, a `Map`, an array), an absent member or a
 * non-string member would normalize to the all-null generation and surface as a
 * lost-race `active_run_exists` for input the caller never sent.
 */
export function isClaimGeneration(value: unknown) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  // cast: a plain object, and both members are tested below.
  return [(value as { claimedAt?: unknown }).claimedAt, (value as { updatedAt?: unknown }).updatedAt].every(
    (member) => member === null || typeof member === "string",
  );
}
function normalizeSignalReason(reason: unknown) {
  if (typeof reason !== "string") return null;
  const trimmed = reason.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 500) : null;
}
async function loadRunnerStateFile(filePath: string) {
  try {
    return await loadSharedStateFile(filePath);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to read runner coordination state file '${filePath}': ${message}`);
  }
}
async function saveRunnerStateFile(filePath: string, state: CoordinationState) {
  try {
    const capped = Array.isArray(state.history) && state.history.length > RUNNER_COORDINATION_HISTORY_LIMIT
      ? { ...state, history: state.history.slice(-RUNNER_COORDINATION_HISTORY_LIMIT) }
      : state;
    return await saveSharedStateFile(filePath, capped);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to write runner coordination state file '${filePath}': ${message}`);
  }
}
async function withRunnerStateFileLock<T>(filePath: string, callback: () => Promise<T>): Promise<T> {
  try {
    return await withSharedStateFileLock(filePath, callback);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to acquire runner coordination state lock for '${filePath}': ${message}`);
  }
}
const coordinationRootCache = new Map<string, string>();
/**
 * Resolve the single stable coordination root for a checkout, independent of CWD.
 *
 * Walks up from `cwd` to the first `.git` entry and starts no git process. A
 * `.git` directory marks the root. A `.git` file of a linked worktree points at
 * `<main>/.git/worktrees/<name>`, so its root is the main checkout. A worktree
 * runner and a repo-root detector then read one `.pi/runner-coordination` file,
 * which prevents the split-copy false-stale stall. Without a `.git` entry the root
 * is the canonicalized (realpath'd) `cwd`.
 *
 * `cwd` is realpath'd once at entry: a linked worktree's `.git` file holds a
 * realpath'd path, so a symlinked cwd (e.g. macOS /tmp -> /private/tmp) would
 * give a second root for the same repo. The canonical path is also the cache key.
 * Cached per canonical cwd for the process.
 */
export function resolveRepoCoordinationRoot(cwd: string): string {
  let canonicalCwd = cwd;
  try {
    canonicalCwd = fs.realpathSync(cwd);
  } catch (err) {
    // realpathSync on an existing checkout dir virtually never fails;
    // warn (don't throw) so the rare transient failure — which can desync the
    // coordination path across worktrees — is diagnosable instead of silent.
    console.warn(
      `[runner-coordination] realpathSync(${cwd}) failed; using raw cwd, coordination path may diverge across worktrees: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (coordinationRootCache.has(canonicalCwd)) return coordinationRootCache.get(canonicalCwd)!; // cast: `has` on the same key.
  let root = canonicalCwd;
  let cursor = canonicalCwd;
  while (true) {
    const marker = path.join(cursor, ".git");
    try {
      const stat = fs.statSync(marker);
      if (stat.isDirectory()) {
        root = cursor;
        break;
      }
      if (stat.isFile()) {
        const match = /^gitdir:\s*(.+)\s*$/i.exec(fs.readFileSync(marker, "utf8"));
        if (match) {
          const gitDir = path.resolve(cursor, match[1]!); // cast: the group always matches.
          const worktreesDir = path.dirname(gitDir);
          root = path.basename(worktreesDir) === "worktrees"
            ? path.dirname(path.dirname(worktreesDir))
            : cursor;
        }
        break;
      }
    } catch (error: any) {
      if (error?.code !== "ENOENT") break;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  coordinationRootCache.set(canonicalCwd, root);
  return root;
}
export function defaultRunnerCoordinationFilePathForTarget({ repo, pr }: { repo?: string; pr?: number | string }, cwd = process.cwd()) {
  const { owner, name } = parseRepoSlugParts(repo!, { // cast: the parser refuses a missing slug.
    errorMessage: `Invalid repo slug for coordination target path: ${JSON.stringify(repo)}`,
    lowercase: true,
  });
  const normalizedPr = normalizePr(pr);
  const root = resolveRepoCoordinationRoot(cwd);
  return path.join(root, ".pi", "runner-coordination", owner, name, `pr-${normalizedPr}.json`);
}
export function createRunnerCoordinationState({ repo, pr, runId = null, now = new Date().toISOString() }: { repo: string; pr: number | string; runId?: string | null; now?: string }): CoordinationState {
  const normalizedRepo = normalizeRepoSlug(repo);
  const normalizedPr = normalizePr(pr);
  const normalizedRunId = normalizeRunId(runId);
  return {
    schemaVersion: RUNNER_COORDINATION_SCHEMA_VERSION,
    target: {
      repo: normalizedRepo,
      pr: normalizedPr,
    },
    activeRun: normalizedRunId === null
      ? null
      : {
        runId: normalizedRunId,
        claimedAt: now,
        updatedAt: now,
      },
    previousRun: null,
    history: normalizedRunId === null
      ? []
      : [{ type: "claim", runId: normalizedRunId, at: now }],
    exitSignals: [],
  };
}
/**
 * Normalize the optional per-run watch claim recorded on `activeRun.watch` by
 * {@link recordWatchClaim}: the (head, wait-kind) boundary this run is the sole
 * sanctioned owner of. Additive/optional — a lease written before this field
 * existed (or with a malformed watch) normalizes to `null`. Every field must be
 * present and valid or the whole claim is dropped (fail-closed: a partial claim
 * never masquerades as ownership evidence).
 */
function normalizeWatch(raw: any) {
  if (!raw || typeof raw !== "object") return null;
  const head = typeof raw.head === "string" && raw.head.trim().length > 0 ? raw.head.trim() : null;
  const waitKind = WATCH_KINDS.includes(raw.waitKind) ? raw.waitKind : null;
  const rawUpdatedAt = typeof raw.updatedAt === "string" && raw.updatedAt.trim().length > 0 ? raw.updatedAt.trim() : null;
  // resolveWatchOwnership requires a Date.parse-able owner.updatedAt (see
  // validateOwner in watcher-exclusivity.mts); an unparseable timestamp here
  // fails closed like every other partial/malformed watch field.
  const updatedAt = rawUpdatedAt !== null && !Number.isNaN(Date.parse(rawUpdatedAt)) ? rawUpdatedAt : null;
  if (head === null || waitKind === null || updatedAt === null) return null;
  return { head, waitKind, updatedAt };
}
function normalizeExitSignals(raw: unknown) {
  if (!Array.isArray(raw)) return [];
  const out: ExitSignal[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const runId = normalizeRunId(entry.runId);
    if (runId === null) continue;
    out.push({
      runId,
      at: typeof entry.at === "string" ? entry.at : null,
      reason: normalizeSignalReason(entry.reason),
    });
  }
  return out;
}
export function normalizeRunnerCoordinationState(raw: any, { repo, pr }: { repo?: string; pr?: number | string } = {}): CoordinationState {
  if (!raw || typeof raw !== "object") {
    throw new Error("Runner coordination state must be a non-null object");
  }
  if (!RUNNER_COORDINATION_SUPPORTED_SCHEMA_VERSIONS.includes(raw.schemaVersion)) {
    throw new Error(
      `Unsupported runner coordination schemaVersion ${JSON.stringify(raw.schemaVersion)}; expected one of ${JSON.stringify(RUNNER_COORDINATION_SUPPORTED_SCHEMA_VERSIONS)}`,
    );
  }
  const target = raw.target;
  if (!target || typeof target !== "object") {
    throw new Error("Runner coordination state target is missing");
  }
  const normalizedRepo = normalizeRepoSlug(target.repo);
  const normalizedPr = normalizePr(target.pr);
  if (repo !== undefined && normalizeRepoSlug(repo) !== normalizedRepo) {
    throw new Error(
      `Runner coordination target repo ${JSON.stringify(normalizedRepo)} does not match expected ${JSON.stringify(normalizeRepoSlug(repo))}`,
    );
  }
  if (pr !== undefined && normalizePr(pr) !== normalizedPr) {
    throw new Error(
      `Runner coordination target pr ${JSON.stringify(normalizedPr)} does not match expected ${JSON.stringify(normalizePr(pr))}`,
    );
  }
  const activeRun = raw.activeRun && typeof raw.activeRun === "object"
    ? {
      runId: normalizeRunId(raw.activeRun.runId),
      claimedAt: typeof raw.activeRun.claimedAt === "string" ? raw.activeRun.claimedAt : null,
      updatedAt: typeof raw.activeRun.updatedAt === "string" ? raw.activeRun.updatedAt : null,
      watch: normalizeWatch(raw.activeRun.watch),
    }
    : null;
  const previousRun = raw.previousRun && typeof raw.previousRun === "object"
    ? {
      runId: normalizeRunId(raw.previousRun.runId),
      replacedAt: typeof raw.previousRun.replacedAt === "string" ? raw.previousRun.replacedAt : null,
      replacedByRunId: normalizeRunId(raw.previousRun.replacedByRunId),
    }
    : null;
  return {
    schemaVersion: RUNNER_COORDINATION_SCHEMA_VERSION,
    target: {
      repo: normalizedRepo,
      pr: normalizedPr,
    },
    activeRun: activeRun?.runId
      ? {
        runId: activeRun.runId,
        claimedAt: activeRun.claimedAt,
        updatedAt: activeRun.updatedAt,
        ...(activeRun.watch ? { watch: activeRun.watch } : {}),
      }
      : null,
    previousRun: previousRun?.runId
      ? {
        runId: previousRun.runId,
        replacedAt: previousRun.replacedAt,
        replacedByRunId: previousRun.replacedByRunId,
      }
      : null,
    history: Array.isArray(raw.history) ? raw.history : [],
    exitSignals: normalizeExitSignals(raw.exitSignals),
  };
}
function ownerLiveness(state: ClaimState, { now, maxAgeMs, env }: Liveness = {}) {
  return describeRunnerLiveness(state, {
    now: Number.isFinite(Date.parse(now!)) ? Date.parse(now!) : Date.now(), // cast: `Date.parse` gives NaN for an unset value.
    maxAgeMs: resolveStaleRunnerMaxAgeMs({ staleRunnerMaxAgeMs: maxAgeMs }, env),
  });
}
// Owner and caller are two Claude Code session ids of one worktree: a second session, or one lane whose session id changed.
function otherSessionRemedy(state: ClaimState, repo: string, pr: number, runId: string, liveness: Liveness = {}) {
  const ownerRunId = state.activeRun!.runId; // cast: each caller tests for an active run first.
  if (!isOtherSessionOfLane(ownerRunId, runId) || ownerLiveness(state, liveness).stale) return "";
  return ` The owner is another Claude Code session id of this worktree. If the operator confirms that the other session has ended, or if an earlier accepted loop startup --claim of your own lane reported run ${ownerRunId}, run pr-runner-coordination.mjs release --repo ${shellQuote(repo)} --pr ${pr} --run-id ${shellQuote(ownerRunId)}, then loop startup --claim. Otherwise stop: your lane does not own the PR.`;
}
// Foreign-owner refusals name whether the owner is live and the agent-runnable remedy.
export function ownerVerdictSuffix(state: ClaimState, repo: string, pr: number, runId: string, liveness: Liveness = {}) {
  const { stale, staleReason } = ownerLiveness(state, liveness);
  return stale
    ? ` ${staleReason}. Run: pr-runner-coordination.mjs takeover --repo ${shellQuote(repo)} --pr ${pr} --run-id ${shellQuote(runId)}.`
    : ` ${staleReason}.${otherSessionRemedy(state, repo, pr, runId, liveness) || ` Wait for it or ask the operator. When the owner is a worker you dispatched and joined, resume that worker to run pr-runner-coordination.mjs handoff --repo ${shellQuote(repo)} --pr ${pr}, then retry.`}`;
}
export function buildConflict({ error, repo, pr, runId, activeRun, filePath, message, exitSignals = null }: { error: string; repo: string; pr: number; runId: string | null; activeRun: ActiveRun | null; filePath: string | null; message: string; exitSignals?: ExitSignal[] | null }): RunnerResult {
  const payload: RunnerResult = {
    ok: false,
    error,
    repo,
    pr,
    runId,
    activeRun,
    filePath,
    message,
  };
  if (exitSignals !== null) {
    payload.exitSignals = exitSignals;
  }
  return payload;
}
export async function loadRunnerCoordinationState({ repo, pr, cwd = process.cwd(), filePath = null }: TargetOptions = {}) {
  const normalizedRepo = normalizeRepoSlug(repo);
  const normalizedPr = normalizePr(pr);
  const resolvedPath = filePath ?? defaultRunnerCoordinationFilePathForTarget({ repo: normalizedRepo, pr: normalizedPr }, cwd);
  const raw = await loadRunnerStateFile(resolvedPath);
  if (raw === null) {
    return { filePath: resolvedPath, state: null };
  }
  return {
    filePath: resolvedPath,
    state: normalizeRunnerCoordinationState(raw, { repo: normalizedRepo, pr: normalizedPr }),
  };
}
// The normalized target of one ownership call, spread into its refusals.
function resolveRunnerTarget({ repo, pr, runId, filePath, cwd }: RunOptions) {
  const normalizedRepo = normalizeRepoSlug(repo);
  const normalizedPr = normalizePr(pr);
  return {
    repo: normalizedRepo,
    pr: normalizedPr,
    runId: normalizeRunId(runId),
    filePath: filePath ?? defaultRunnerCoordinationFilePathForTarget({ repo: normalizedRepo, pr: normalizedPr }, cwd),
  };
}

export async function claimRunnerOwnership({
  repo,
  pr,
  runId,
  cwd = process.cwd(),
  filePath = null,
  mode = "claim",
  now = new Date().toISOString(),
  expectPreviousRunId = null,
  expectPreviousClaim = null,
  maxAgeMs,
}: RunOptions & { mode?: string; expectPreviousRunId?: string | null; expectPreviousClaim?: unknown; maxAgeMs?: number } = {}): Promise<RunnerResult> {
  const target = resolveRunnerTarget({ repo, pr, runId, filePath, cwd });
  const { repo: normalizedRepo, pr: normalizedPr, runId: normalizedRunId, filePath: resolvedPath } = target;
  // Normalized once, like every other run-id input: an absent, null or padded
  // expectation behaves like the rest of this module rather than refusing raw.
  const expectedPreviousRunId = normalizeRunId(expectPreviousRunId);
  // The claim generation the recovery-authorizing read observed, compared
  // literally under the lock: a member the record normalizes to `null` (an
  // absent or non-string timestamp) stays `null` here too, so it can never
  // silently match a different generation.
  const expectedPreviousClaim = expectPreviousClaim === null || expectPreviousClaim === undefined
    ? null
    : normalizeClaimGeneration(expectPreviousClaim);
  if (normalizedRunId === null) {
    return buildConflict({
      ...target,
      error: RUNNER_OWNERSHIP_ERROR.RUN_ID_REQUIRED,
      activeRun: null,
      message: "Runner coordination claim requires a non-empty run id.",
    });
  }
  // A supplied expectation is caller input in either mode, so a malformed one
  // refuses here: before the lock, with no state write, and with a message that
  // names the OPTION rather than the mode so a claim and a takeover call read the
  // same. Only an absent, null or undefined expectation is inactive.
  //
  // A run id that collapses to null would silently disable the takeover race
  // guards below.
  if (expectPreviousRunId !== null && expectPreviousRunId !== undefined && expectedPreviousRunId === null) {
    return buildConflict({
      ...target,
      error: RUNNER_OWNERSHIP_ERROR.RUN_ID_REQUIRED,
      activeRun: null,
      message: "Runner coordination requires a non-empty expectPreviousRunId when one is supplied.",
    });
  }
  // A supplied value that cannot describe a claim generation refuses here: coercing
  // a non-generation (a string, an array, a `Date`) or a non-string member to an
  // all-null generation would surface as a lost-race `active_run_exists` for input
  // the caller never sent, so it refuses as malformed instead.
  if (expectPreviousClaim !== null && expectPreviousClaim !== undefined && !isClaimGeneration(expectPreviousClaim)) {
    return buildConflict({
      ...target,
      error: RUNNER_OWNERSHIP_ERROR.RUN_ID_REQUIRED,
      activeRun: null,
      message: "Runner coordination requires an expectPreviousClaim object carrying claimedAt and updatedAt when one is supplied.",
    });
  }
  return withRunnerStateFileLock(resolvedPath, async () => {
    const raw = await loadRunnerStateFile(resolvedPath);
    const state = raw === null
      ? createRunnerCoordinationState({ repo: normalizedRepo, pr: normalizedPr })
      : normalizeRunnerCoordinationState(raw, { repo: normalizedRepo, pr: normalizedPr });
    const activeRun = state.activeRun;
    if (activeRun === null) {
      const nextState = {
        ...state,
        // Prior evidence cannot belong to a new claim, even when wall-clock timestamps overlap.
        exitSignals: state.exitSignals.filter((entry) => entry.runId !== normalizedRunId),
        activeRun: {
          runId: normalizedRunId,
          claimedAt: now,
          updatedAt: now,
        },
        history: [...state.history, { type: "claim", runId: normalizedRunId, at: now }],
      };
      await saveRunnerStateFile(resolvedPath, nextState);
      return {
        ok: true,
        status: "claimed_new",
        repo: normalizedRepo,
        pr: normalizedPr,
        runId: normalizedRunId,
        activeRun: nextState.activeRun,
        previousRun: nextState.previousRun,
        exitSignals: nextState.exitSignals,
        filePath: resolvedPath,
      };
    }
    if (activeRun.runId === normalizedRunId) {
      const nextState = {
        ...state,
        activeRun: {
          ...activeRun,
          claimedAt: activeRun.claimedAt ?? now,
          updatedAt: now,
        },
        history: [...state.history, { type: "refresh", runId: normalizedRunId, at: now }],
      };
      await saveRunnerStateFile(resolvedPath, nextState);
      return {
        ok: true,
        status: "refreshed",
        repo: normalizedRepo,
        pr: normalizedPr,
        runId: normalizedRunId,
        activeRun: nextState.activeRun,
        previousRun: nextState.previousRun,
        exitSignals: nextState.exitSignals,
        filePath: resolvedPath,
      };
    }
    if (mode !== "takeover") {
      return buildConflict({
        ...target,
        error: RUNNER_OWNERSHIP_ERROR.ACTIVE_RUN_EXISTS,
        activeRun,
        exitSignals: state.exitSignals,
        message: `PR ${normalizedRepo}#${normalizedPr} is already owned by run ${activeRun.runId}. Claim failed closed.${ownerVerdictSuffix(state, normalizedRepo, normalizedPr, normalizedRunId, { now, maxAgeMs })}`,
      });
    }
    // A recovery is authorized by evidence read before this lock. Refuse when the
    // owner changed in between, so a takeover never displaces a run whose death
    // was not the one observed.
    if (expectedPreviousRunId !== null && activeRun.runId !== expectedPreviousRunId) {
      return buildConflict({
        ...target,
        error: RUNNER_OWNERSHIP_ERROR.ACTIVE_RUN_EXISTS,
        activeRun,
        exitSignals: state.exitSignals,
        message: `PR ${normalizedRepo}#${normalizedPr} is owned by ${activeRun.runId}, not the displaced run ${expectedPreviousRunId}. Takeover failed closed.`,
      });
    }
    // The same run id is not the same claim: a heartbeat keeps the run id and
    // bumps only `updatedAt`, and a same-run release plus re-claim retires that
    // claim's exit signals while keeping the id. Refuse when the generation the
    // detector judged dead is no longer the locked one, so the takeover can never
    // displace a live owner the detection read did not observe.
    if (expectedPreviousClaim !== null
      && (activeRun.claimedAt !== expectedPreviousClaim.claimedAt || activeRun.updatedAt !== expectedPreviousClaim.updatedAt)) {
      return buildConflict({
        ...target,
        error: RUNNER_OWNERSHIP_ERROR.ACTIVE_RUN_EXISTS,
        activeRun,
        exitSignals: state.exitSignals,
        message: `PR ${normalizedRepo}#${normalizedPr} is owned by a claim of run ${activeRun.runId} that changed after the stale read (claimed ${JSON.stringify(activeRun.claimedAt)}, updated ${JSON.stringify(activeRun.updatedAt)}). Takeover failed closed.`,
      });
    }
    const nextState = {
      ...state,
      exitSignals: state.exitSignals.filter((entry) => entry.runId !== normalizedRunId),
      activeRun: {
        runId: normalizedRunId,
        claimedAt: now,
        updatedAt: now,
      },
      previousRun: {
        runId: activeRun.runId,
        replacedAt: now,
        replacedByRunId: normalizedRunId,
      },
      history: [...state.history, {
        type: "takeover",
        runId: normalizedRunId,
        previousRunId: activeRun.runId,
        at: now,
      }],
    };
    await saveRunnerStateFile(resolvedPath, nextState);
    return {
      ok: true,
      status: "taken_over",
      repo: normalizedRepo,
      pr: normalizedPr,
      runId: normalizedRunId,
      activeRun: nextState.activeRun,
      previousRun: nextState.previousRun,
      exitSignals: nextState.exitSignals,
      filePath: resolvedPath,
    };
  });
}
/**
 * A wait of an owner stops when that owner's claim expired by age, the one reason a new claim clears.
 * Reads only. A caller without a run id, and a caller that another run's claim stands against, owns
 * nothing here and passes. A claim file that cannot be read stops a caller with a run id too, since
 * its claim may have expired; `recovery` names the file and the claim command.
 */
export async function assertWaitClaimLive({ repo, pr, env = process.env, cwd = process.cwd() }: { repo: string; pr: number; env?: NodeJS.ProcessEnv; cwd?: string }) {
  const runId = normalizeRunId(resolveRunId(env, { cwd }));
  if (runId === null) return;
  const claim = `dev-loops-run --repo-root ${shellWord(resolveRepoRoot(cwd))} scripts/loop/pr-runner-coordination.mjs claim --repo ${shellWord(repo)} --pr ${pr} --run-id ${shellWord(runId)}`;
  let state;
  try {
    ({ state } = await loadRunnerCoordinationState({ repo, pr, cwd }));
  } catch (error) {
    const { filePath } = resolveRunnerTarget({ repo, pr, cwd });
    throw Object.assign(error as Error, { recovery: `Inspect or remove ${shellWord(filePath)}, then run: ${claim}` }); // cast: the loader throws errors.
  }
  if (state?.activeRun?.runId !== runId) return;
  const match = findStaleRunnerMatch(state, { now: Date.now(), maxAgeMs: resolveStaleRunnerMaxAgeMs({}, env) });
  if (match === null || match.corruptedTimestamp) return;
  throw Object.assign(
    new Error(`The runner claim of run ${runId} on ${repo}#${pr} expired (last updated ${match.updatedAgeMs}ms ago, max age ${match.maxAgeMs}ms); the wait stops. Claim it again, then run this wait again.`),
    { recovery: claim },
  );
}

/**
 * Verify the caller still owns the PR's runner claim.
 *
 * A successful owner-confirmed assert (the active owner's runId matches the
 * caller's) refreshes `activeRun.updatedAt` — it acts as a heartbeat. Every
 * other outcome (no record, no active run, ownership lost, missing run id)
 * is a pure lock-free read with no write. Long-running loops must assert (or
 * claim) at least once within the stale-max-age window
 * (`STALE_RUNNER_DEFAULT_MAX_AGE_MS`, 30 minutes by default, overridable via
 * `DEVLOOPS_STALE_RUNNER_MAX_AGE_MS`; see `_stale-runner-detection.mjs`) to
 * avoid being seen as stale during a long multi-round gate cycle.
 */
export async function assertRunnerOwnership({
  repo,
  pr,
  runId,
  cwd = process.cwd(),
  filePath = null,
  requireExisting = false,
  readOnly = false,
  now = new Date().toISOString(),
  maxAgeMs,
}: RunOptions & { requireExisting?: boolean; readOnly?: boolean; maxAgeMs?: number } = {}): Promise<RunnerResult> {
  const target = resolveRunnerTarget({ repo, pr, runId, filePath, cwd });
  const { repo: normalizedRepo, pr: normalizedPr, runId: normalizedRunId, filePath: resolvedPath } = target;
  if (normalizedRunId === null) {
    return buildConflict({
      ...target,
      error: RUNNER_OWNERSHIP_ERROR.RUN_ID_REQUIRED,
      activeRun: null,
      message: "Runner coordination ownership check requires a non-empty run id.",
    });
  }
  const raw = await loadRunnerStateFile(resolvedPath);
  if (raw === null) {
    if (!requireExisting) {
      return {
        ok: true,
        status: "no_owner_record",
        repo: normalizedRepo,
        pr: normalizedPr,
        runId: normalizedRunId,
        activeRun: null,
        exitSignals: [],
        filePath: resolvedPath,
      };
    }
    return buildConflict({
      ...target,
      error: RUNNER_OWNERSHIP_ERROR.OWNERSHIP_MISSING,
      activeRun: null,
      message: `PR ${normalizedRepo}#${normalizedPr} has no runner ownership record for async run ${normalizedRunId}.`,
    });
  }
  const state = normalizeRunnerCoordinationState(raw, { repo: normalizedRepo, pr: normalizedPr });
  if (state.activeRun === null) {
    if (!requireExisting) {
      return {
        ok: true,
        status: "no_owner_record",
        repo: normalizedRepo,
        pr: normalizedPr,
        runId: normalizedRunId,
        activeRun: null,
        previousRun: state.previousRun,
        exitSignals: state.exitSignals,
        filePath: resolvedPath,
      };
    }
    return buildConflict({
      ...target,
      error: RUNNER_OWNERSHIP_ERROR.OWNERSHIP_MISSING,
      activeRun: null,
      message: `PR ${normalizedRepo}#${normalizedPr} has no active runner ownership record for async run ${normalizedRunId}.`,
    });
  }
  if (state.activeRun.runId === normalizedRunId && readOnly) {
    // Read-only callers (merge-pr --check) confirm the owner without a heartbeat write.
    return { ok: true, status: "owner_confirmed", repo: normalizedRepo, pr: normalizedPr, runId: normalizedRunId, activeRun: state.activeRun, previousRun: state.previousRun, exitSignals: state.exitSignals, filePath: resolvedPath };
  }
  if (state.activeRun.runId === normalizedRunId) {
    return withRunnerStateFileLock(resolvedPath, async () => {
      const lockedRaw = await loadRunnerStateFile(resolvedPath);
      const lockedState = lockedRaw === null
        ? null
        : normalizeRunnerCoordinationState(lockedRaw, { repo: normalizedRepo, pr: normalizedPr });
      if (lockedState?.activeRun?.runId !== normalizedRunId) {
        // Ownership changed hands between the lockless read above and acquiring
        // the lock (a concurrent takeover) — don't write; report the new owner.
        return buildConflict({
          ...target,
          error: RUNNER_OWNERSHIP_ERROR.OWNERSHIP_LOST,
          activeRun: lockedState?.activeRun ?? null,
          exitSignals: lockedState?.exitSignals ?? [],
          message: lockedState?.activeRun?.runId
            ? `PR ${normalizedRepo}#${normalizedPr} is now owned by run ${lockedState.activeRun.runId}; run ${normalizedRunId} must stop.${ownerVerdictSuffix(lockedState, normalizedRepo, normalizedPr, normalizedRunId, { now, maxAgeMs })}`
            : `PR ${normalizedRepo}#${normalizedPr} no longer has an active runner ownership record; run ${normalizedRunId} must stop.`,
        });
      }
      const nextState = {
        ...lockedState,
        activeRun: {
          ...lockedState.activeRun,
          updatedAt: now,
        },
        history: [...lockedState.history, { type: "heartbeat", runId: normalizedRunId, at: now }],
      };
      await saveRunnerStateFile(resolvedPath, nextState);
      return {
        ok: true,
        status: "owner_confirmed",
        repo: normalizedRepo,
        pr: normalizedPr,
        runId: normalizedRunId,
        activeRun: nextState.activeRun,
        previousRun: nextState.previousRun,
        exitSignals: nextState.exitSignals,
        filePath: resolvedPath,
      };
    });
  }
  return buildConflict({
    ...target,
    error: RUNNER_OWNERSHIP_ERROR.OWNERSHIP_LOST,
    activeRun: state.activeRun,
    exitSignals: state.exitSignals,
    message: `PR ${normalizedRepo}#${normalizedPr} is now owned by run ${state.activeRun.runId}; run ${normalizedRunId} must stop.${ownerVerdictSuffix(state, normalizedRepo, normalizedPr, normalizedRunId, { now, maxAgeMs })}`,
  });
}
/**
 * Record this run's claimed (head, wait-kind) watch boundary onto the active
 * runner-coordination lease, so the boundary has exactly one sanctioned
 * external-wait owner (watcher-exclusivity live enforcement, issue 2157).
 *
 * Fails closed exactly like the write path of {@link assertRunnerOwnership}: the
 * claim is only written when THIS run is the current active owner. No record,
 * no active run, or an active run owned by another run all return an
 * `ownership_*` conflict and write nothing — a run that does not own the PR
 * lease can never register itself as the boundary's watch owner.
 *
 * On success `activeRun.watch = { head, waitKind, updatedAt }` and
 * `activeRun.updatedAt` is refreshed (the write doubles as a heartbeat). The
 * returned `watch` is the exact evidence a caller feeds to
 * `resolveWatchOwnership` as `evidence.owner` (with runId + `<repo>#<pr>` target)
 * before starting the single sanctioned watcher.
 */
export async function recordWatchClaim({
  repo,
  pr,
  runId,
  head,
  waitKind,
  cwd = process.cwd(),
  filePath = null,
  now = new Date().toISOString(),
}: RunOptions & { head?: string; waitKind?: string } = {}): Promise<RunnerResult> {
  const target = resolveRunnerTarget({ repo, pr, runId, filePath, cwd });
  const { repo: normalizedRepo, pr: normalizedPr, runId: normalizedRunId, filePath: resolvedPath } = target;
  if (normalizedRunId === null) {
    return buildConflict({
      ...target,
      error: RUNNER_OWNERSHIP_ERROR.RUN_ID_REQUIRED,
      activeRun: null,
      message: "Recording a watch claim requires a non-empty run id.",
    });
  }
  const normalizedHead = typeof head === "string" ? head.trim() : "";
  if (normalizedHead.length === 0) {
    return buildConflict({
      ...target,
      error: RUNNER_OWNERSHIP_ERROR.WATCH_HEAD_REQUIRED,
      activeRun: null,
      message: "Recording a watch claim requires a non-empty head.",
    });
  }
  if (!WATCH_KINDS.includes(waitKind!)) { // cast: a missing kind is in no list.
    return buildConflict({
      ...target,
      error: RUNNER_OWNERSHIP_ERROR.WATCH_KIND_INVALID,
      activeRun: null,
      message: `Watch claim waitKind must be one of ${WATCH_KINDS.join(", ")}, got ${JSON.stringify(waitKind)}.`,
    });
  }
  return withRunnerStateFileLock(resolvedPath, async () => {
    const raw = await loadRunnerStateFile(resolvedPath);
    if (raw === null) {
      return buildConflict({
        ...target,
        error: RUNNER_OWNERSHIP_ERROR.OWNERSHIP_MISSING,
        activeRun: null,
        message: `Cannot record watch claim: PR ${normalizedRepo}#${normalizedPr} has no runner coordination record.`,
      });
    }
    const state = normalizeRunnerCoordinationState(raw, { repo: normalizedRepo, pr: normalizedPr });
    if (state.activeRun === null || state.activeRun.runId !== normalizedRunId) {
      return buildConflict({
        ...target,
        error: RUNNER_OWNERSHIP_ERROR.OWNERSHIP_LOST,
        activeRun: state.activeRun,
        exitSignals: state.exitSignals,
        message: state.activeRun?.runId
          ? `Cannot record watch claim: PR ${normalizedRepo}#${normalizedPr} is owned by ${state.activeRun.runId}, not ${normalizedRunId}.${otherSessionRemedy(state, normalizedRepo, normalizedPr, normalizedRunId, { now })}`
          : `Cannot record watch claim: PR ${normalizedRepo}#${normalizedPr} has no active owner.`,
      });
    }
    const watch = { head: normalizedHead, waitKind, updatedAt: now } as WatchClaim; // cast: `waitKind` passed the list test above.
    const nextState = {
      ...state,
      activeRun: {
        ...state.activeRun,
        updatedAt: now,
        watch,
      },
      history: [...state.history, { type: "watch_claim", runId: normalizedRunId, head: normalizedHead, waitKind, at: now }],
    };
    await saveRunnerStateFile(resolvedPath, nextState);
    return {
      ok: true,
      status: "watch_claim_recorded",
      repo: normalizedRepo,
      pr: normalizedPr,
      runId: normalizedRunId,
      activeRun: nextState.activeRun,
      watch,
      previousRun: nextState.previousRun,
      exitSignals: nextState.exitSignals,
      filePath: resolvedPath,
    };
  });
}
export async function releaseRunnerOwnership({
  repo,
  pr,
  runId,
  cwd = process.cwd(),
  filePath = null,
  now = new Date().toISOString(),
}: RunOptions = {}): Promise<RunnerResult> {
  const target = resolveRunnerTarget({ repo, pr, runId, filePath, cwd });
  const { repo: normalizedRepo, pr: normalizedPr, runId: normalizedRunId, filePath: resolvedPath } = target;
  if (normalizedRunId === null) {
    return buildConflict({
      ...target,
      error: RUNNER_OWNERSHIP_ERROR.RUN_ID_REQUIRED,
      activeRun: null,
      message: "Runner coordination release requires a non-empty run id.",
    });
  }
  return withRunnerStateFileLock(resolvedPath, async () => {
    const raw = await loadRunnerStateFile(resolvedPath);
    if (raw === null) {
      return {
        ok: true,
        status: "release_noop",
        repo: normalizedRepo,
        pr: normalizedPr,
        runId: normalizedRunId,
        activeRun: null,
        exitSignals: [],
        filePath: resolvedPath,
      };
    }
    const state = normalizeRunnerCoordinationState(raw, { repo: normalizedRepo, pr: normalizedPr });
    if (state.activeRun?.runId !== normalizedRunId) {
      return buildConflict({
        ...target,
        error: RUNNER_OWNERSHIP_ERROR.OWNERSHIP_LOST,
        activeRun: state.activeRun,
        exitSignals: state.exitSignals,
        message: state.activeRun?.runId
          ? `Cannot release PR ${normalizedRepo}#${normalizedPr}: active owner is ${state.activeRun.runId}, not ${normalizedRunId}.${otherSessionRemedy(state, normalizedRepo, normalizedPr, normalizedRunId, { now })}`
          : `Cannot release PR ${normalizedRepo}#${normalizedPr}: no active owner record remains for ${normalizedRunId}.`,
      });
    }
    const nextState = {
      ...state,
      activeRun: null,
      previousRun: {
        runId: normalizedRunId,
        replacedAt: now,
        replacedByRunId: null,
      },
      history: [...state.history, { type: "release", runId: normalizedRunId, at: now }],
    };
    await saveRunnerStateFile(resolvedPath, nextState);
    return {
      ok: true,
      status: "released",
      repo: normalizedRepo,
      pr: normalizedPr,
      runId: normalizedRunId,
      activeRun: null,
      previousRun: nextState.previousRun,
      exitSignals: nextState.exitSignals,
      filePath: resolvedPath,
    };
  });
}
export async function handoffRunnerOwnership({
  repo, pr, runId, env = process.env, cwd = process.cwd(), filePath = null,
  now = new Date().toISOString(),
}: RunOptions & { env?: NodeJS.ProcessEnv } = {}): Promise<RunnerResult> {
  const normalizedRepo = normalizeRepoSlug(repo);
  const normalizedPr = normalizePr(pr);
  const envRunId = normalizeRunId(resolveRunId(env, { cwd }));
  const requestedRunId = normalizeRunId(runId);
  // RUNNER-HANDOFF-TEARDOWN: without a verified identity the explicit run id is the identity (owner-only below).
  // Native Codex keeps its verified-identity requirement.
  const verifiedRunId = envRunId ?? (resolveRuntimeHarness(env) === "codex" ? null : requestedRunId);
  const resolvedPath = filePath ?? defaultRunnerCoordinationFilePathForTarget({ repo: normalizedRepo, pr: normalizedPr }, cwd);
  const target = { repo: normalizedRepo, pr: normalizedPr, runId: verifiedRunId, filePath: resolvedPath };
  if (verifiedRunId === null) {
    return buildConflict({ ...target, error: RUNNER_OWNERSHIP_ERROR.RUN_ID_REQUIRED, activeRun: null,
      message: resolveRuntimeHarness(env) !== "codex"
        ? "Runner coordination handoff requires a run id (required by RUNNER-HANDOFF-TEARDOWN). Pass --run-id <the id used at claim>."
        : "Runner coordination handoff on native Codex requires the verified thread identity; an explicit --run-id is not accepted." });
  }
  if (envRunId !== null && requestedRunId !== null && requestedRunId !== envRunId) {
    return buildConflict({ ...target, error: RUNNER_OWNERSHIP_ERROR.OWNERSHIP_LOST, activeRun: null,
      message: "Requested handoff run id does not match the verified runtime identity." });
  }
  return withRunnerStateFileLock(resolvedPath, async () => {
    const raw = await loadRunnerStateFile(resolvedPath);
    const state = raw === null ? null : normalizeRunnerCoordinationState(raw, { repo: normalizedRepo, pr: normalizedPr });
    if (!state?.activeRun) {
      // Without the caller's own release, only the file's literal id counts: another session's lane file stays.
      clearRunContextForRun({ runId: verifiedRunId, cwd, env: state?.previousRun?.runId === verifiedRunId ? env : {} });
      return { ok: true, status: "handoff_noop", ...target, activeRun: null,
        previousRun: state?.previousRun ?? null, exitSignals: state?.exitSignals ?? [] };
    }
    if (state.activeRun.runId !== verifiedRunId) {
      return buildConflict({ ...target, error: RUNNER_OWNERSHIP_ERROR.OWNERSHIP_LOST,
        activeRun: state.activeRun, exitSignals: state.exitSignals,
        message: `Cannot hand off PR ${normalizedRepo}#${normalizedPr}: active owner is ${state.activeRun.runId}, not ${verifiedRunId}.${otherSessionRemedy(state, normalizedRepo, normalizedPr, verifiedRunId, { now, env })}` });
    }
    // Preserve unrelated raw authority and schema fields; normalize only to validate ownership.
    const nextState = {
      ...raw,
      activeRun: null,
      previousRun: { runId: verifiedRunId, replacedAt: now, replacedByRunId: null },
      exitSignals: [...state.exitSignals, { runId: verifiedRunId, at: now, reason: "handoff" }],
      history: [...state.history, { type: "handoff", runId: verifiedRunId, at: now }],
    };
    await saveRunnerStateFile(resolvedPath, nextState);
    clearRunContextForRun({ runId: verifiedRunId, cwd, env });
    return { ok: true, status: "handoff_recorded", ...target, activeRun: null,
      previousRun: nextState.previousRun, exitSignals: nextState.exitSignals };
  });
}
export async function recordExitSignalForRunner({
  repo,
  pr,
  runId,
  reason = null,
  cwd = process.cwd(),
  filePath = null,
  now = new Date().toISOString(),
  requireActiveOwner = true,
}: RunOptions & { reason?: string | null; requireActiveOwner?: boolean } = {}): Promise<RunnerResult> {
  const target = resolveRunnerTarget({ repo, pr, runId, filePath, cwd });
  const { repo: normalizedRepo, pr: normalizedPr, runId: normalizedRunId, filePath: resolvedPath } = target;
  if (normalizedRunId === null) {
    return buildConflict({
      ...target,
      error: RUNNER_OWNERSHIP_ERROR.RUN_ID_REQUIRED,
      activeRun: null,
      message: "Recording an exit signal requires a non-empty run id.",
    });
  }
  return withRunnerStateFileLock(resolvedPath, async () => {
    const raw = await loadRunnerStateFile(resolvedPath);
    if (raw === null) {
      return buildConflict({
        ...target,
        error: RUNNER_OWNERSHIP_ERROR.OWNERSHIP_MISSING,
        activeRun: null,
        message: `Cannot record exit signal: PR ${normalizedRepo}#${normalizedPr} has no runner coordination record.`,
      });
    }
    const state = normalizeRunnerCoordinationState(raw, { repo: normalizedRepo, pr: normalizedPr });
    if (requireActiveOwner && (state.activeRun === null || state.activeRun.runId !== normalizedRunId)) {
      return buildConflict({
        ...target,
        error: RUNNER_OWNERSHIP_ERROR.OWNERSHIP_LOST,
        activeRun: state.activeRun,
        exitSignals: state.exitSignals,
        message: state.activeRun?.runId
          ? `Cannot record exit signal: PR ${normalizedRepo}#${normalizedPr} is owned by ${state.activeRun.runId}, not ${normalizedRunId}.`
          : `Cannot record exit signal: PR ${normalizedRepo}#${normalizedPr} no longer has an active owner.`,
      });
    }
    const nextSignal = {
      runId: normalizedRunId,
      at: now,
      reason: normalizeSignalReason(reason),
    };
    const nextState = {
      ...state,
      exitSignals: [...(state.exitSignals || []), nextSignal],
    };
    await saveRunnerStateFile(resolvedPath, nextState);
    return {
      ok: true,
      status: "exit_signal_recorded",
      repo: normalizedRepo,
      pr: normalizedPr,
      runId: normalizedRunId,
      activeRun: state.activeRun,
      previousRun: state.previousRun,
      exitSignals: nextState.exitSignals,
      filePath: resolvedPath,
    };
  });
}
/**
 * Map a stale-runner detector verdict onto the typed recovery evidence it
 * authorizes.
 *
 * The detector returns exactly two recoverable verdicts; anything else maps to
 * `null`, so a takeover can never report a successful recovery it cannot name.
 * A claim whose `claimedAt`/`updatedAt` do not parse arrives as the ordinary
 * `stale_runner` verdict carrying `staleRunner.corruptedTimestamp`, and no clock
 * comparison produced it: corruption maps to `null` rather than to a max-age
 * recovery the evidence never supported.
 */
function resolveRecoveryEvidence(stale: { error?: string; staleRunner?: { corruptedTimestamp?: boolean } | null } | null | undefined) {
  if (stale?.error === STALE_RUNNER_ERROR.EXIT_SIGNAL_RECORDED) return "exit_signal";
  if (stale?.error === STALE_RUNNER_ERROR.STALE_RUNNER && stale.staleRunner?.corruptedTimestamp !== true) {
    return "stale_max_age";
  }
  return null;
}
export async function ensureAsyncRunnerOwnership({
  repo,
  pr,
  env = process.env,
  cwd = process.cwd(),
  claimIfMissing = true,
  requireExisting = false,
  readOnly = false,
  supersedeStale = false,
  // The detection read this handoff authorizes a takeover with; tests inject a
  // verdict to exercise the production wiring without a live stale claim.
  detectStale = detectStaleRunner,
}: TargetOptions & { env?: NodeJS.ProcessEnv; claimIfMissing?: boolean; requireExisting?: boolean; readOnly?: boolean; supersedeStale?: boolean; detectStale?: typeof detectStaleRunner } = {}): Promise<RunnerResult> {
  const runId = normalizeRunId(resolveRunId(env, { cwd }));
  if (runId === null) {
    if ((claimIfMissing || requireExisting) && resolveRuntimeHarness(env) === "codex") {
      return buildConflict({
        error: RUNNER_OWNERSHIP_ERROR.RUN_ID_REQUIRED,
        repo: normalizeRepoSlug(repo),
        pr: normalizePr(pr),
        runId: null,
        activeRun: null,
        filePath: null,
        message: "Native Codex async context could not be verified for runner ownership.",
      });
    }
    return {
      ok: true,
      status: "skipped_no_async_run_id",
      repo: normalizeRepoSlug(repo),
      pr: normalizePr(pr),
      runId: null,
      activeRun: null,
      exitSignals: [],
      filePath: null,
    };
  }
  const asserted = await assertRunnerOwnership({ repo, pr, runId, cwd, requireExisting, readOnly });
  if (asserted.ok && asserted.status !== "no_owner_record") {
    return asserted;
  }
  if (!claimIfMissing) {
    return asserted;
  }
  if (asserted.ok && asserted.status === "no_owner_record") {
    return claimRunnerOwnership({ repo, pr, runId, cwd, mode: "claim" });
  }
  if (asserted.error !== RUNNER_OWNERSHIP_ERROR.OWNERSHIP_MISSING) {
    // A competing run holds the claim. With supersedeStale (handoff), a
    // confirmed-dead owner — its run has a recorded exit signal, or its claim
    // has gone stale past the max-age window — is taken over so the next
    // legitimately-dispatched run proceeds instead of standing down on a
    // leaked lock. A genuinely live owner stays fail-closed: the
    // one-runner-per-PR invariant for active work is preserved.
    if (supersedeStale) {
      const stale = await detectStale({
        repo,
        pr,
        cwd,
        maxAgeMs: resolveStaleRunnerMaxAgeMs({}, { ...process.env, ...env }),
      });
      const evidence = resolveRecoveryEvidence(stale);
      // A verdict this recovery cannot name is not evidence to take over on:
      // fail closed on the original conflict instead of an untyped takeover.
      if (!stale.ok && evidence !== null) {
        const takenOver = await claimRunnerOwnership({
          repo,
          pr,
          runId,
          cwd,
          mode: "takeover",
          ...pinObservedClaim(stale.activeRun),
        });
        if (!takenOver.ok || takenOver.status !== "taken_over") {
          return takenOver;
        }
        return {
          ...takenOver,
          recovery: {
            evidence,
            displacedRunId: takenOver.previousRun!.runId, // cast: a takeover records the displaced run.
            maxAgeMs: stale.maxAgeMs,
          },
        };
      }
    }
    return asserted;
  }
  return claimRunnerOwnership({ repo, pr, runId, cwd, mode: "claim" });
}
/**
 * Takeover pin for an observed claim (run id and generation). A non-string member pins as
 * null, because claimRunnerOwnership refuses a non-string member as malformed.
 */
export function pinObservedClaim(activeRun: { runId?: unknown; claimedAt?: unknown; updatedAt?: unknown } | null | undefined) {
  const str = (value: unknown) => (typeof value === "string" ? value : null);
  return {
    expectPreviousRunId: str(activeRun?.runId),
    expectPreviousClaim: { claimedAt: str(activeRun?.claimedAt), updatedAt: str(activeRun?.updatedAt) },
  };
}
/**
 * Env-aware, best-effort release for the run-completion/stop path.
 *
 * Mirrors {@link ensureAsyncRunnerOwnership}: a no-op when no async run id is
 * present, so it is harness-agnostic — Claude Code with no DEVLOOPS_RUN_ID yields
 * `skipped_no_async_run_id` and never touches the coordination file.
 *
 * Non-fatal by contract: a release conflict (the claim is owned by another run,
 * or no record remains) is swallowed into an `ok:true` result so a failed release
 * can never block a stop/checkpoint. Fail-closed competitor semantics are
 * preserved — {@link releaseRunnerOwnership} only clears a claim THIS run owns, so
 * a genuinely active competing run's claim is left intact.
 *
 * Resolves to one of `skipped_no_async_run_id` (no run id present),
 * `release_skipped` (release conflict swallowed), `release_error` (release threw),
 * or the passthrough `releaseRunnerOwnership` result — `released` when this run's
 * claim was cleared, or `release_noop` when the target has no coordination record.
 */
export async function releaseAsyncRunnerOwnership({
  repo,
  pr,
  env = process.env,
  cwd = process.cwd(),
}: { repo?: string; pr?: number | string; env?: NodeJS.ProcessEnv; cwd?: string } = {}): Promise<RunnerResult> {
  const runId = normalizeRunId(resolveRunId(env, { cwd }));
  if (runId === null) {
    return {
      ok: true,
      status: "skipped_no_async_run_id",
      repo: normalizeRepoSlug(repo),
      pr: normalizePr(pr),
      runId: null,
      activeRun: null,
      exitSignals: [],
      filePath: null,
      // RUNNER-HANDOFF-TEARDOWN: a terminal stop with no env run id releases nothing (the state is not read).
      remedy: renderCliText(`If you claimed this PR, run node <dev-loops-package-root>/cli/index.mjs loop runner-coordination handoff --repo ${normalizeRepoSlug(repo)} --pr ${normalizePr(pr)} --run-id <the id used at claim> to release the claim (\`handoff_noop\` with no owner, \`ownership_lost\` with a foreign owner; neither writes state).`, { env }),
    };
  }
  const filePath = defaultRunnerCoordinationFilePathForTarget({ repo, pr }, cwd);
  try {
    const released = await releaseRunnerOwnership({ repo, pr, runId, cwd });
    if (released.ok) {
      return released;
    }
    return {
      ok: true,
      status: "release_skipped",
      repo: released.repo ?? normalizeRepoSlug(repo),
      pr: released.pr ?? normalizePr(pr),
      runId,
      activeRun: released.activeRun ?? null,
      exitSignals: released.exitSignals ?? [],
      skippedReason: released.error,
      message: released.message,
      filePath: released.filePath ?? filePath,
    };
  } catch (error) {
    return {
      ok: true,
      status: "release_error",
      repo: normalizeRepoSlug(repo),
      pr: normalizePr(pr),
      runId,
      activeRun: null,
      exitSignals: [],
      skippedReason: "release_threw",
      message: error instanceof Error ? error.message : String(error),
      filePath,
    };
  }
}

/**
 * Deterministic release-on-process-exit: best-effort clear of every
 * runner-coordination claim owned by a run across all PRs under a coordination
 * root.
 *
 * The headless dev-loop driver owns the spawned run's process boundary — when
 * the spawned run terminates (completed, killed, timed out, or crashed) this
 * scans the coordination root and releases each PR claim that THIS run still
 * owns, so a dead run never leaves a leaky claim that blocks the next
 * legitimately-dispatched run. Fail-closed competitor semantics are preserved:
 * only claims owned by {@link runId} are cleared; a genuinely live competing
 * run's claim is left intact.
 */
/**
 * True for the "directory just isn't there" readdir errors that mean a normal
 * nothing-to-sweep exit (no coordination claims were ever written). Any other
 * readdir failure is a real scan problem and must not be treated as an absent
 * coordination dir.
 */
function isMissingDirError(error: any) {
  const code = error?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * Coordination files live at `.pi/runner-coordination/<owner>/<name>/pr-<n>.json`.
 * Best-effort/non-fatal by contract (mirrors {@link releaseAsyncRunnerOwnership}):
 * an unreadable/parsing/lock failure is swallowed and reported, never thrown.
 */
export async function releaseRunClaimsOnExit({
  runId,
  root = process.cwd(),
  resolveCoordinationRoot = resolveRepoCoordinationRoot,
  readDir = fs.promises.readdir,
  readFile = fs.promises.readFile,
  releaseFn = releaseRunnerOwnership,
}: { runId?: string | null; root?: string; resolveCoordinationRoot?: (cwd: string) => string; readDir?: typeof fs.promises.readdir; readFile?: typeof fs.promises.readFile; releaseFn?: typeof releaseRunnerOwnership } = {}) {
  const normalizedRunId = normalizeRunId(runId);
  if (normalizedRunId === null) {
    return { ok: true, status: "skipped_no_async_run_id", released: [], failed: [] };
  }
  // Anchor at the same git-common-dir root the claims are stored under: in a
  // linked worktree the coordination dir lives in the MAIN repo's .pi (git
  // common dir), not under the worktree cwd, so a naive
  // path.join(root, ".pi", ...) would scan the wrong location and miss the
  // run's own claims. resolveRepoCoordinationRoot handles the common-dir
  // anchoring and falls back to the canonicalized cwd for non-git dirs.
  const repoBase = resolveCoordinationRoot(root);
  const coordinationRoot = path.join(repoBase, ".pi", "runner-coordination");
  let entries: unknown;
  try {
    entries = await readDir(coordinationRoot, { recursive: true });
  } catch (error) {
    // A missing coordination root (ENOENT/ENOTDIR) is the normal
    // nothing-to-sweep case; ANY other readdir failure (permissions, IO,
    // unsupported options) must not masquerade as that or the sweep looks
    // successful while doing nothing. Surface it as a distinct scan_failed
    // status so the caller can log a non-fatal warning. Non-fatal by contract:
    // never rethrow.
    if (isMissingDirError(error)) {
      return { ok: true, status: "no_coordination_dir", released: [], failed: [], root };
    }
    return {
      ok: true,
      status: "scan_failed",
      released: [],
      failed: [],
      root,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  const released: { filePath: string; prNumber: number; status: string }[] = [];
  const failed: { filePath: string; prNumber: number | null; reason: string }[] = [];
  const prFiles = (Array.isArray(entries) ? entries : [])
    .filter((entry) => typeof entry === "string" && /pr-\d+\.json$/.test(path.basename(entry)))
    .map((entry) => path.join(coordinationRoot, entry));
  for (const filePath of prFiles) {
    let raw: string;
    try {
      raw = await readFile(filePath, "utf8");
    } catch {
      failed.push({ filePath, prNumber: null, reason: "read_failed" });
      continue;
    }
    let state;
    try {
      state = JSON.parse(raw);
    } catch {
      failed.push({ filePath, prNumber: null, reason: "parse_failed" });
      continue;
    }
    if (state?.activeRun?.runId !== normalizedRunId) {
      continue;
    }
    const relToRoot = path.relative(repoBase, filePath);
    const prMatch = path.basename(filePath).match(/^pr-(\d+)\.json$/);
    const prNumber = prMatch ? Number(prMatch[1]) : null;
    const parts = relToRoot.split(path.sep);
    const repo = parts.length >= 4 && parts[0] === ".pi" && parts[1] === "runner-coordination"
      ? `${parts[2]}/${parts[3]}`
      : null;
    if (repo === null || prNumber === null) {
      failed.push({ filePath, prNumber, reason: "bad_path" });
      continue;
    }
    try {
      const result = await releaseFn({ repo, pr: prNumber, runId: normalizedRunId, cwd: root, filePath });
      released.push({ filePath, prNumber, status: result?.status ?? "released" });
    } catch {
      failed.push({ filePath, prNumber, reason: "release_failed" });
    }
  }
  return { ok: true, status: "released", released, failed, root };
}
