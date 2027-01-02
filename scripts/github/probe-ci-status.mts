#!/usr/bin/env node
import { setTimeout as delay } from "node:timers/promises";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parseCommandArgs, parsePrNumber, runChild as defaultRunChild } from "../_cli-primitives.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { COMMIT_RUN_LIMIT, listCommitRuns, readPrHead, readRateLimit } from "@dev-loops/core/github/ci-reads";
import { isRateLimitError, rateLimitedResult, withGraphqlRateLimitWait } from "@dev-loops/core/github/gh";
import { loadDevLoopConfigStrict } from "@dev-loops/core/config";
import { WAIT_CAP_MS, capWait, freshWaitCommand, parseBaselineSha, pendingFields, resolveTimeoutMs, scriptCommand } from "../lib/timeout-flag.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_ERROR_ENVELOPE, JQ_OUTPUT_USAGE, runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import {
  normalizeHeadScopedCiContract,
  LOOP_DERIVED_CI_CHECK_NAMES,
  classifyWorkflowRuns,
} from "@dev-loops/core/loop/copilot-ci-status";
import {
  DEFAULT_POLL_INTERVAL_MS,
  COPILOT_REVIEW_WAIT_TIMEOUT_MS,
} from "@dev-loops/core/loop/policy-constants";
import { assertWaitClaimLive, ensureAsyncRunnerOwnership } from "../loop/_pr-runner-coordination.mts";
import { resolveRepoRoot } from "../loop/_repo-root-resolver.mts";
import { hasUnfinishedActionsSuite, observeHeadCiSignals, type CountedRunChild } from "./observe-head-ci.mts";
import { rerunCommand } from "./rerun-failed-ci.mts";
import { WATCH_HEARTBEAT_MS, waitWithHeartbeat } from "./_watch-heartbeat.mts";
const USAGE = `Usage: probe-ci-status.mjs --repo <owner/name> (--pr <number> | --commit <oid>) [--timeout <seconds>] [--poll-interval-ms <n>]
Block-wait on a PR's combined CI check/status state (GitHub Actions + CircleCI +
any external commit-status / check-run) for the current head SHA, until terminal
or timeout. Provider-agnostic — unlike \`gh run watch\`, which is Actions-only.
Required:
  --repo <owner/name>           Repository slug (e.g. owner/repo)
  --pr <number>                 Pull request number (PR-scoped mode)
  --commit <oid>                Commit SHA (commit-scoped mode; e.g. a merge
                                 commit on the default branch). Mutually
                                 exclusive with --pr.
Optional:
  --timeout <seconds>           Total watch budget (default 1800; 0 = single check, no wait)
  --poll-interval-ms <n>        Delay between polls (default 60000)
One call waits at most ${WAIT_CAP_MS / 1000} seconds (GATE-EXEC-BOUNDED-WAIT-CAP); a longer --timeout returns
"timeout" with outcome "pending" and a "reissue" command (carrying the internal
--baseline-sha and --stall-started-at-ms plus the remaining --timeout); run it.
Output (stdout, JSON):
  PR-scoped (--pr):
  { "ok": true, "status": "success"|"failure"|"pending"|"timeout"|"changed"|"stuck",
    "settled": bool, "ciStatus": "success"|"failure"|"pending"|"none",
    "failedChecks": [{ "name": "...", "conclusion"?: "..." }], "headSha": "...", "attempts": N,
    "excludedFailureDetails": ["gate-evidence", ...] }
  Optional PR field: "checkStateMismatches": [{ "name": "...", "status": "in_progress",
    "conclusion": "success", "completed_at": "...", "reason": "..." }].
  Present only for visible, non-loop-derived mixed check states. Diagnostic only:
  GitHub still reports in_progress, so the check remains pending. An entry carries
  "runId" when its details_url names a GitHub Actions run. An unsettled "pending" or
  "timeout" result with such an entry also carries "recovery": the rerun-failed-ci.mjs
  --check-state-mismatch command for that run; run it once per head, then wait again.
  Commit-scoped (--commit): the COMBINED GitHub Actions workflow-run state for
  that commit (e.g. the post-merge "main jobs green" check) — any run failure
  is "failure"; a run still queued/in_progress, a completed run without a known
  conclusion, no run, or a run list at the read limit (100) is "pending"; otherwise
  "success". A full list stays full: when runCount is 100, read each required
  workflow with gh-read.mjs runs --repo <owner/name> --workflow <file>
  --commit <full sha>. The loop's own "Gate evidence" run is left out of the
  state and of failedRuns; runCount counts every run read.
  { "ok": true, "status": "success"|"failure"|"pending"|"timeout",
    "settled": bool, "ciStatus": "success"|"failure"|"pending",
    "failedRuns": [{ "name": "...", "conclusion": "..." }], "commit": "...",
    "runCount": N, "attempts": N }
Replaced workflow runs (PR-scoped; skills/docs/copilot-ci-status-contract.md):
  A check of a replaced workflow run does not count. Only the newest later run
  of the same workflow and event replaces a cancelled run: unfinished, or green.
  A failed check still counts if that green run did not run its job, and so does
  a cancelled one, unless a same-name check is not cancelled: then it is dropped.
  An unfinished run at the head, except a Gate evidence run, keeps it pending
  unless a failed check counts; recovery for a run that never starts: cancel it,
  then re-run it.
Statuses:
  success    Combined CI is green (or no checks present — see no-checks rule)
  failure    At least one check/status failed (failedChecks populated)
  pending    Timed-out single check (--timeout 0) found CI still in flight
  timeout    Watch budget elapsed while CI was still pending
  changed    Head SHA advanced during the wait; caller must re-baseline
  stuck      Zero-allocation stall bail (#1631): every check-run stayed QUEUED
             with zero jobs allocated (no runner picked up) and no other provider
             actively progressing (commit-status absent or already terminal, i.e.
             not pending) for ~5 min; treated as a stuck GitHub Actions queue and
             bailed early instead of burning the full watch budget
No-checks rule (grace, race-safe):
  Zero check-runs AND zero commit-statuses is NOT settled green on the first
  poll — a provider (CircleCI/Actions) may post its first check a beat after a
  fresh push, and settling early would report green before any CI ran. Instead
  the watcher awaits 2 consecutive zero-check polls (a ~2-poll-interval grace)
  before settling success (ciStatus "none"): a genuinely check-less repo still
  settles instead of hanging, while a late first check is awaited. If the PR's
  statusCheckRollup lists EXPECTED checks while the APIs still report zero, that
  is pending (checks expected, not yet reported), never none. A failed or
  unusable read is never treated as empty — it forces pending so the watch keeps
  polling, and a persistent error settles as "timeout", never fabricated green.
  A rate limit is no such failure: the PR-scoped wait sits it out inside --timeout,
  as wait-pr-checks does (see "Rate limit" in its --help), and otherwise returns
  { "ok": false, "code": "RATE_LIMITED", "resetAt", "budget" } (exit 1). A "changed"
  result carries "recovery", the command that waits for the new head. A wait whose
  own runner claim expired stops and names the claim command as "recovery".
  A claim file that cannot be read stops the wait of a caller with a run id too;
  "recovery" names the file and the claim command.
  Exception: when the GraphQL head read is rate limited, the head is read over
  REST, expected checks are unknown, and a check-less head stays pending (no
  grace settle and no --timeout 0 settle).
  (--timeout 0 single check has no waiting budget, so a clean no-checks head
  settles immediately.)
  Exception: an unfinished GitHub Actions workflow run keeps a check-less head
  pending, also while the run has no job; a failed check-suites read does the
  same for that poll. Recovery for a run that never starts: cancel it, then
  re-run it. A cancel alone leaves the head check-less, and it then settles
  success.
  Exception: with ci.headsNeverCheckless: true in .devloops, a check-less head
  never settles success; the watch runs to timeout and a --timeout 0 check stays
  unsettled. ci.headsNeverCheckless covers a head whose run never registers.
Diagnostic output (stderr):
  { "ok": true, "type": "watch_heartbeat", "elapsedMs": N, "totalBudgetMs": N, "poll": N, "maxPolls": N }
  ${JQ_OUTPUT_ERROR_ENVELOPE}
${JQ_OUTPUT_USAGE}
Exit codes:
  0  Success
  1  Argument error or gh failure
  2  Invalid --jq filter`.trim();
const parseError = (message: string) => buildParseError(USAGE)(message);

interface Parsed extends OutputOptions {
  repo?: string;
  pr?: string;
  commit?: string;
  timeout?: string;
  pollIntervalMs?: string;
  baselineSha?: string;
  stallStartedAtMs?: string;
}

interface WatchTarget {
  repo: string;
  timeoutMs: number;
  pollIntervalMs: number;
}

/** The options of the PR-scoped watch. */
interface PrWatchOptions extends WatchTarget {
  pr?: number;
  baselineSha?: string;
  stallStartedAtMs?: number | null;
  stallBailMs?: number;
}

interface Options extends OutputOptions, PrWatchOptions {
  commit?: string;
}

/** The claim refresh that a heartbeat of a wait runs. */
export type EnsureOwnership = (request: { repo: string; pr?: number; env: NodeJS.ProcessEnv; cwd: string; claimIfMissing: boolean; requireExisting: boolean }) => unknown;

interface Seams {
  delayImpl?: (ms: number) => Promise<unknown>;
  now?: () => number;
  ensureOwnershipImpl?: EnsureOwnership;
  runChild?: CountedRunChild;
  headsNeverCheckless?: boolean;
}

interface ReadRuntime {
  env: NodeJS.ProcessEnv;
  ghCommand: string;
  runChild?: CountedRunChild;
}

const OPTIONS: Record<string, OptionSpec> = {
  ...COMMAND_OPTIONS,
  repo: { type: "string" },
  pr: { type: "string" },
  commit: { type: "string" },
  timeout: { type: "string" },
  "poll-interval-ms": { type: "string" },
  "baseline-sha": { type: "string" },
  "stall-started-at-ms": { type: "string" },
};

export function parseCiWatchCliArgs(argv: readonly string[]): Options {
  const { repo, pr, commit, timeout, pollIntervalMs, baselineSha, stallStartedAtMs, ...rest } = parseCommandArgs<Parsed>(argv, OPTIONS, parseError, { positionalLabel: null, flagPattern: /^--/u });
  const options: Options = { help: false, pollIntervalMs: DEFAULT_POLL_INTERVAL_MS, timeoutMs: COPILOT_REVIEW_WAIT_TIMEOUT_MS, ...rest, repo: repo?.trim() ?? "" };
  // The runner reads only `help` of a help call.
  if (options.help) return options;
  if (pr !== undefined) options.pr = parsePrNumber(pr, parseError);
  if (commit !== undefined) {
    options.commit = commit.trim();
    if (options.commit.length === 0) throw parseError("--commit must not be empty or whitespace-only");
  }
  if (pollIntervalMs !== undefined) options.pollIntervalMs = parsePositiveMs(pollIntervalMs, "--poll-interval-ms");
  // Internal: a re-issued capped wait carries the first call's baseline head and stall start.
  if (baselineSha !== undefined) options.baselineSha = parseBaselineSha(baselineSha, parseError);
  if (stallStartedAtMs !== undefined) options.stallStartedAtMs = parsePositiveMs(stallStartedAtMs, "--stall-started-at-ms");
  try {
    options.timeoutMs = resolveTimeoutMs({ timeout }) ?? options.timeoutMs;
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  if (repo === undefined || (options.pr === undefined && options.commit === undefined)) {
    throw parseError("Watching CI requires --repo <owner/name> and either --pr <number> or --commit <oid>");
  }
  if (options.pr !== undefined && options.commit !== undefined) {
    throw parseError("--pr and --commit are mutually exclusive");
  }
  try {
    parseRepoSlug(options.repo);
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  return options;
}

function parsePositiveMs(raw: string, flag: string) {
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw parseError(`${flag} must be a positive integer`);
  }
  return value;
}

function extractPrVisibleCheckNames(statusCheckRollup: ({ name?: unknown; context?: unknown } | null)[]) {
  return statusCheckRollup
    .map((entry) => entry?.name || entry?.context)
    .filter((name): name is string => typeof name === "string" && name.length > 0);
}

// A null rollup (REST fallback) keeps prVisibleCheckNames null (expected checks unknown), so
// every non-loop check-run counts and a check-less head stays pending.
async function fetchPrHeadSha({ repo, pr }: { repo: string; pr?: number }, { env, runChild }: ReadRuntime) {
  runChild?.countCalls?.(1);
  const { headSha, statusCheckRollup } = await readPrHead({ repo, pr: Number(pr) }, { env });
  // A null rollup means the REST fallback sent a second request.
  if (statusCheckRollup === null) runChild?.countCalls?.(1);
  return { headSha, prVisibleCheckNames: statusCheckRollup === null ? null : extractPrVisibleCheckNames(statusCheckRollup) };
}

/**
 * Read the combined check-runs + commit-status state for one head SHA.
 * Provider-agnostic: covers GitHub Actions, CircleCI, and any external
 * commit-status / check-run reported against the commit.
 *
 * `fetchError` is true when a read failed or returned an unusable payload. The caller MUST NOT treat a fetchError as
 * a genuine empty (no-checks) state — a transient API error would otherwise
 * fabricate green. On fetchError, ciStatus is forced to "pending" so the watch
 * keeps polling (and a persistent error settles as "timeout", never success).
 *
 * @returns {{ ciStatus: "success"|"failure"|"pending"|"none", noChecks: boolean, fetchError: boolean, failedChecks: Array<{ name: string, conclusion?: string }>, excludedFailureDetails: Array<string>, checkStateMismatches: Array<object> }}
 */
async function fetchHeadCiState(
  { repo, headSha, prVisibleCheckNames }: { repo: string; headSha: string; prVisibleCheckNames: string[] | null },
  { env, ghCommand, runChild = defaultRunChild }: ReadRuntime,
) {
  const { checkRuns, statuses } = await observeHeadCiSignals(
    { repo, headSha, prVisibleCheckNames },
    { env, ghCommand, runChild },
  );

  // A failed request and an answer without the list both read as a failed
  // read (checkRuns.ok / statuses.ok === false). The watcher MUST NOT treat that
  // as a genuine empty (no-checks) state — either failed read forces fetchError,
  // which pins ciStatus to "pending" so the watch keeps polling (a persistent
  // error settles as "timeout", never fabricated green).
  const checkRunsError = !checkRuns.ok;
  // Project the raw check-runs signals into this watcher's shape: visible signal
  // status/failures, with the full-set unsupportedCompleted + allQueued flags.
  const checkRunsSignal = checkRuns.ok
    ? {
        ...checkRuns.visibleSignal,
        unsupportedCompleted: checkRuns.fullSignal.unsupportedCompleted,
        allQueued: checkRuns.fullSignal.allQueued,
      }
    : null;
  // Loop-derived gate-evidence exclusion count (#1531): use the non-loop-derived
  // count so a head whose only checks are gate-evidence reads as check-less.
  const checkRunsCount = checkRuns.ok ? checkRuns.nonLoopDerivedCount : 0;
  const checkRunsExcludedFailureDetails = checkRuns.ok ? checkRuns.loopDerivedFailureDetails : [];

  const statusesError = !statuses.ok;
  const commitStatus = statuses.ok ? statuses.commitStatus : null;
  const statusesCount = statuses.ok ? statuses.nonLoopDerivedCount : 0;
  const statusFailures = statuses.ok ? statuses.statusFailures : [];
  const commitStatusExcludedFailureDetails = statuses.ok ? statuses.excludedFailureDetails : [];

  const fetchError = checkRunsError || statusesError;
  const ciStatus = fetchError
    ? "pending"
    : normalizeHeadScopedCiContract({
        checkRunsStatus: checkRunsSignal?.status ?? "none",
        commitStatus: commitStatus ?? "none",
        checkRunsUnsupportedCompleted: checkRunsSignal?.unsupportedCompleted ?? false,
      }).overallStatus;
  // Provider-agnostic failure reporting: check-runs failures AND failing
  // commit-status contexts (e.g. CircleCI reports via the status API with NO
  // check-runs). Without the status side, a CircleCI failure would surface
  // ciStatus "failure" with an empty failedChecks.
  const failedChecks = fetchError
    ? []
    : [
        ...(checkRunsSignal?.failureDetails ?? []).map((name) => ({ name })),
        ...statusFailures,
      ];
  const excludedFailureDetails = fetchError
    ? []
    : [...new Set([...checkRunsExcludedFailureDetails, ...commitStatusExcludedFailureDetails])];
  // No-checks: zero check-runs AND zero commit-statuses, observed cleanly (no
  // fetchError) AND with no PR-visible expected checks. If statusCheckRollup
  // lists expected checks the providers haven't reported yet, that is pending
  // (checks expected but not yet posted), not a genuinely check-less head.
  // The no-checks settle logic must also exclude loop-derived entries: a head
  // whose only checks are gate-evidence has no REAL CI to wait on, so it should
  // settle (after the grace window) rather than hang to timeout, though watchCiStatus
  // holds it while an Actions suite is unfinished. prVisibleCheckNames
  // from the rollup includes gate-evidence, so filter it out here too (#1531).
  const nonLoopDerivedPrVisibleNames = prVisibleCheckNames?.filter(
    (name) => !LOOP_DERIVED_CI_CHECK_NAMES.includes(name),
  );
  const noChecks =
    !fetchError &&
    checkRunsCount === 0 &&
    statusesCount === 0 &&
    // null = expected checks unknown (every REST head read leaves them unknown): stay pending.
    prVisibleCheckNames !== null &&
    !nonLoopDerivedPrVisibleNames?.length;
  // Zero-allocation stall (#1631): at least one real check-run, ALL of them
  // still `queued` (no runner allocated / no job picked up), and no other
  // provider actively progressing — the stall qualifies only when the
  // commit-status is absent or already terminal (never pending). A commit-status
  // that already reached a terminal state (success/failure) or is absent means
  // nobody is making progress while GitHub Actions sits unallocated, so the
  // watcher bails after ZERO_ALLOCATION_STALL_BAIL_MS of observing this
  // instead of burning its full budget on a stuck queue. A run with any job
  // in_progress/completed, or another provider still pending, never qualifies.
  const allCheckRunsQueued =
    !fetchError &&
    checkRunsCount > 0 &&
    checkRunsSignal?.allQueued === true &&
    commitStatus !== "pending";
  return {
    ciStatus, noChecks, fetchError, failedChecks, excludedFailureDetails, allCheckRunsQueued,
    checkStateMismatches: checkRuns.checkStateMismatches,
  };
}

function buildAttemptBudget(timeoutMs: number, pollIntervalMs: number) {
  if (timeoutMs === 0) {
    return 1;
  }
  // Polls land at t=0, interval, 2*interval, ... so floor(timeout/interval)+1
  // polls fit inside the budget (the first poll costs no delay).
  return Math.max(1, Math.floor(timeoutMs / pollIntervalMs) + 1);
}

// Attempt 1 polls immediately (t=0); attempt N waits (N-1)*pollIntervalMs from
// the watch start, capped by the total timeout budget.
function buildPollDelayMs(watchStartedAtMs: number, timeoutMs: number, pollIntervalMs: number, attempt: number, nowMs: number) {
  if (timeoutMs === 0 || attempt <= 1) {
    return 0;
  }
  const scheduledAtMs = watchStartedAtMs + Math.min(timeoutMs, (attempt - 1) * pollIntervalMs);
  return Math.max(0, scheduledAtMs - nowMs);
}

type Poll = Awaited<ReturnType<typeof fetchHeadCiState>> & { headSha: string; attempts?: number };

// `status` stays `any` until run-watch-cycle is typed: it passes it to a parameter that infers `null`.
function settledResult(state: Poll, { settled, status, recovery }: { settled: boolean; status: any; recovery?: string }) {
  return {
    ok: true,
    status,
    settled,
    ciStatus: state.ciStatus,
    failedChecks: state.failedChecks,
    excludedFailureDetails: state.excludedFailureDetails ?? [],
    ...(state.checkStateMismatches.length > 0 ? { checkStateMismatches: state.checkStateMismatches } : {}),
    ...(recovery ? { recovery } : {}),
    headSha: state.headSha,
    attempts: state.attempts,
  };
}

/** Consecutive clean zero-check polls required before settling none->success.
 *  A provider (CircleCI/Actions) may post its first check a beat after the push;
 *  settling on the FIRST zero-check poll would fabricate green before any CI ran.
 *  So we await this many consecutive zero-check observations (a grace of ~2 poll
 *  intervals) before treating a head as genuinely check-less. A repo that truly
 *  has no CI still settles after the grace instead of hanging to timeout. */
export const NO_CHECKS_GRACE_POLLS = 2;

/** Zero-allocation stall bail budget (#1631): when a CI run is QUEUED with zero
 *  jobs allocated (no runner picked up — every check-run still `queued`, no other
 *  provider actively progressing: commit-status absent or already terminal), the
 *  watcher bails after ~5 min instead of burning the full 30-min watch budget on
 *  a stuck GitHub Actions queue. A run that IS progressing (any check-run
 *  in_progress/completed, or another provider pending) is never bailed early. */
export const ZERO_ALLOCATION_STALL_BAIL_MS = 300_000; // ~5 minutes

/**
 * Map a head CI state to a terminal watcher status, or null when still in flight.
 * - failure / success classify immediately (a check is terminal).
 * - none (zero checks, clean fetch, no expected checks) settles success only
 *   after NO_CHECKS_GRACE_POLLS consecutive observations (see constant), unless
 *   `ci.headsNeverCheckless` is set: then it never settles. watchCiStatus also
 *   holds such a head while an Actions suite is unfinished.
 * - fetchError / expected-but-unreported checks → pending (keep polling).
 */
function terminalStatusFor({ ciStatus, noChecks }: { ciStatus: string; noChecks: boolean }, consecutiveNoChecks: number, graceFloor: number, headsNeverCheckless: boolean) {
  if (ciStatus === "failure") return "failure";
  if (ciStatus === "success") return "success";
  // `ci.headsNeverCheckless`: a head with no run yet is never green; keep polling to the budget.
  if (!headsNeverCheckless && noChecks && consecutiveNoChecks >= graceFloor) return "success";
  return null;
}

type PollSeams = Seams & {
  env?: NodeJS.ProcessEnv;
  ghCommand?: string;
  random?: () => number;
  onBaseline?: (sha: string) => void;
  onStall?: (startedAtMs: number | null) => void;
};

// One pass over the PR-scoped polls; watchCiStatus repeats it after a rate limit.
async function pollCiStatus(
  options: PrWatchOptions,
  {
    env = process.env,
    ghCommand = "gh",
    delayImpl = delay,
    now = Date.now,
    ensureOwnershipImpl = undefined,
    runChild = defaultRunChild,
    onBaseline = undefined,
    onStall = undefined,
    headsNeverCheckless = undefined,
  }: PollSeams = {},
) {
  const leaseCwd = resolveRepoRoot(process.cwd());
  // Strict load: a broken `.devloops` throws instead of reading as off and settling a false green.
  const neverCheckless = headsNeverCheckless
    ?? (await loadDevLoopConfigStrict({ repoRoot: leaseCwd })).config.ci?.headsNeverCheckless === true;
  // options.baselineSha lets a retried watch keep the first watch's baseline, so a
  // push between the two still short-circuits to "changed".
  const baselineSha = options.baselineSha ?? (await fetchPrHeadSha(
    { repo: options.repo, pr: options.pr },
    { env, ghCommand, runChild },
  )).headSha;
  onBaseline?.(baselineSha);
  const attemptBudget = buildAttemptBudget(options.timeoutMs, options.pollIntervalMs);
  const watchStartedAtMs = now();
  // timeout 0 is a single live check with no waiting budget: there is no
  // grace window to await a late first check, so a clean no-checks head settles
  // immediately (preserves single-check semantics). A real watch awaits the grace.
  const graceFloor = options.timeoutMs === 0 ? 1 : NO_CHECKS_GRACE_POLLS;
  let consecutiveNoChecks = 0;
  // Zero-allocation stall bail (#1631): track the first poll that observed a
  // zero-allocation stall (all check-runs queued, no provider actively
  // progressing — commit-status absent or already terminal). The watcher
  // bails once the stall has persisted for stallBailMs instead of
  // burning the full watch budget on a stuck GitHub Actions queue.
  const stallBailMs = options.stallBailMs ?? ZERO_ALLOCATION_STALL_BAIL_MS;
  // options.stallStartedAtMs resumes the stall clock of a capped call (the cap is under the bail budget).
  let stallStartedAtMs = options.stallStartedAtMs ?? null;
  // Attempt 1 always polls, so the budget-exhausted return below always has a last poll.
  let lastPoll: Poll | null = null;
  for (let attempt = 1; attempt <= attemptBudget; attempt += 1) {
    // Attempt 1 polls at t=0 (CI may already be terminal); sleep only between
    // subsequent polls so the watcher never burns a full interval before its
    // first observation.
    if (attempt > 1) {
      // Slow API reads can overrun the deadline: stop polling once elapsed time exceeds the budget (GATE-EXEC-BOUNDED-WAIT-CAP).
      if (options.timeoutMs > 0 && now() - watchStartedAtMs > options.timeoutMs) { break; }
      const pollDelayMs = buildPollDelayMs(
        watchStartedAtMs,
        options.timeoutMs,
        options.pollIntervalMs,
        attempt,
        now(),
      );
      // The blocking CI wait can span the full watch budget, which equals the
      // runner-coordination stale window; an owner passes the renewal of its claim
      // so that the claim stays fresh.
      const renewClaim = ensureOwnershipImpl && (() =>
        ensureOwnershipImpl({
          repo: options.repo,
          pr: options.pr,
          env,
          cwd: leaseCwd,
          claimIfMissing: true,
          requireExisting: false,
        }));
      await waitWithHeartbeat(pollDelayMs, {
        attempt,
        attemptBudget,
        watchStartedAtMs,
        timeoutMs: options.timeoutMs,
        now,
        delayImpl,
        // waitWithHeartbeat swallows any throw, so a lease-refresh failure here never affects the watch.
        onHeartbeat: renewClaim,
      });
      // A delay of one chunk has no heartbeat: renew once per call, failures ignored as above.
      if (attempt === 2 && pollDelayMs <= WATCH_HEARTBEAT_MS) {
        try { await renewClaim?.(); } catch { /* intentionally ignored */ }
      }
    }
    // Re-resolve the head SHA every poll: a new push must short-circuit to
    // "changed" so the caller re-baselines instead of waiting on a stale head.
    const { headSha: currentSha, prVisibleCheckNames: currentNames } = await fetchPrHeadSha(
      { repo: options.repo, pr: options.pr },
      { env, ghCommand, runChild },
    );
    if (currentSha !== baselineSha) {
      const changedState = await fetchHeadCiState(
        { repo: options.repo, headSha: currentSha, prVisibleCheckNames: currentNames },
        { env, ghCommand, runChild },
      );
      return settledResult({ ...changedState, headSha: currentSha, attempts: attempt }, {
        settled: false,
        status: "changed",
      });
    }
    // Use the per-poll currentNames (not the baseline): statusCheckRollup may
    // start empty and later populate expected checks for the SAME head SHA. With
    // the stale baseline names this head would look check-less and wrongly settle
    // none->success; currentNames keeps it pending until the checks report.
    const readState = () => fetchHeadCiState(
      { repo: options.repo, headSha: currentSha, prVisibleCheckNames: currentNames },
      { env, ghCommand, runChild },
    );
    let state = await readState();
    consecutiveNoChecks = state.noChecks ? consecutiveNoChecks + 1 : 0;
    let terminal = terminalStatusFor(state, consecutiveNoChecks, graceFloor, neverCheckless);
    // A head about to settle check-less stays pending while a workflow run of it is unfinished.
    if (terminal === "success" && state.ciStatus === "none") {
      if (await hasUnfinishedActionsSuite({ repo: options.repo, headSha: currentSha }, { env, ghCommand, runChild })) {
        terminal = null;
        state.ciStatus = "pending";
      } else {
        // A run can start and finish between the two reads: decide from checks read after the suites.
        state = await readState();
        consecutiveNoChecks = state.noChecks ? consecutiveNoChecks : 0;
        terminal = terminalStatusFor(state, consecutiveNoChecks, graceFloor, neverCheckless);
      }
    }
    lastPoll = { ...state, headSha: currentSha };
    if (terminal !== null) {
      return settledResult({ ...state, headSha: currentSha, attempts: attempt }, {
        settled: true,
        status: terminal,
      });
    }
    if (state.allCheckRunsQueued) {
      if (stallStartedAtMs === null) stallStartedAtMs = now();
      if (now() - stallStartedAtMs >= stallBailMs) {
        return settledResult({ ...state, headSha: currentSha, attempts: attempt }, {
          settled: false,
          status: "stuck",
        });
      }
    } else {
      stallStartedAtMs = null;
    }
    onStall?.(stallStartedAtMs);
  }
  // Budget exhausted while still pending: report the last poll. A zero-timeout
  // single check reports the live "pending" state; a real watch budget reports "timeout".
  // A mismatch owned by an Actions run names one bounded recovery; the check itself stays pending ("PR wait check-state mismatch diagnostic" in skills/docs/copilot-ci-status-contract.md).
  if (!lastPoll) throw new Error("the watch made no poll");
  const mismatchRunId = lastPoll.checkStateMismatches.find((entry) => entry.runId)?.runId;
  return settledResult({ ...lastPoll, attempts: attemptBudget }, {
    settled: false,
    status: options.timeoutMs === 0 ? "pending" : "timeout",
    ...(mismatchRunId ? { recovery: rerunCommand({ repo: options.repo, pr: options.pr, headSha: lastPoll.headSha, checkStateMismatch: true }, mismatchRunId) } : {}),
  });
}

export const BACKOFF_BASE_MS = 30_000;
export const BACKOFF_MAX_MS = 120_000;

// An out-of-range time is an invalid Date whose toISOString throws; map it to null.
const isoOrNull = (ms: number) => { const d = new Date(ms); return Number.isNaN(d.getTime()) ? null : d.toISOString(); };

/** The result of one wait: a watch result, a rate-limit refusal or a pending reset wait. */
export interface WaitResult extends Record<string, unknown> {
  ok: boolean;
  status?: string;
}

/**
 * The one wait for the CI of a PR head. It polls to a terminal state and goes on after a rate limit.
 * `requestedTimeoutMs` above `timeoutMs` marks a capped call, whose caller re-issues the rest.
 * `ensureOwnershipImpl` renews a runner claim; only a command that owns a run passes it.
 */
export async function watchCiStatus(
  options: PrWatchOptions & { requestedTimeoutMs?: number; noClaim?: boolean },
  seams: PollSeams = {},
): Promise<WaitResult> {
  const { env = process.env, ghCommand = "gh", delayImpl = delay, now = Date.now, runChild = defaultRunChild, random = Math.random, ensureOwnershipImpl, onBaseline, onStall } = seams;
  const requestedTimeoutMs = options.requestedTimeoutMs ?? options.timeoutMs;
  const capped = requestedTimeoutMs > options.timeoutMs;
  const leaseCwd = resolveRepoRoot(process.cwd());
  // A --no-claim wait takes no claim, so an expired one does not stop it.
  if (ensureOwnershipImpl && !options.noClaim && requestedTimeoutMs > 0) {
    await assertWaitClaimLive({ repo: options.repo, pr: Number(options.pr), env, cwd: leaseCwd });
  }
  // Remember the last rate-limit text of the watch: the shared wait helper rethrows its own message, which drops retry-after.
  let lastLimitText = "";
  const startedAt = now();
  const remainingMs = () => options.timeoutMs - (now() - startedAt);
  let isRetry = false;
  // The first watch's baseline head. The retry reuses it, so a push during the
  // reset wait returns "changed" instead of settling an un-baselined head.
  let baselineSha = options.baselineSha;
  let stallStartedAtMs = options.stallStartedAtMs;
  // Refresh the runner lease during a reset wait, as the watch loop does between polls.
  const waitResetWithHeartbeat = (ms: number) => waitWithHeartbeat(ms, {
    attempt: 1, attemptBudget: 1, watchStartedAtMs: startedAt, timeoutMs: options.timeoutMs, now, delayImpl,
    onHeartbeat: ensureOwnershipImpl && (() => ensureOwnershipImpl({
      repo: options.repo, pr: options.pr, env, cwd: leaseCwd, claimIfMissing: true, requireExisting: false,
    })),
  });
  let backoffStep = 0;
  for (;;) try {
    lastLimitText = "";
    return await withGraphqlRateLimitWait(
      () => {
        // The retry after a rate-limit wait only gets the remaining budget. The
        // floor of 1 keeps it a real watch: timeoutMs 0 would switch to
        // single-check semantics and settle a no-checks head green at once.
        const timeoutMs = isRetry ? Math.max(1, remainingMs()) : options.timeoutMs;
        isRetry = true;
        return pollCiStatus(
          { ...options, timeoutMs, baselineSha, stallStartedAtMs },
          {
            ...seams,
            onBaseline: (sha) => { baselineSha = sha; onBaseline?.(sha); },
            onStall: (startedAtMs) => { stallStartedAtMs = startedAtMs; onStall?.(startedAtMs); },
          },
        ).catch((error) => {
          if (isRateLimitError(error)) lastLimitText = error.message;
          throw error;
        });
      },
      {
        maxWaitMs: remainingMs,
        sleep: waitResetWithHeartbeat,
        now,
        env,
        ghCommand,
        runChild,
      },
    );
  } catch (caught) {
    // cast: any thrown value; only the fields of a RATE_LIMITED error are read.
    const error = caught as Error & { code?: string; resetAt?: string | null };
    if (error?.code !== "RATE_LIMITED") throw error;
    const budgetLeftMs = requestedTimeoutMs - (now() - startedAt);
    let budget = "secondary";
    let limits = null;
    try {
      limits = Object(await readRateLimit({ env })).resources;
    } catch {
      // unreadable: treat as a secondary limit, which stays bounded by the budget
    }
    if (limits?.graphql?.remaining === 0) budget = "primary_graphql";
    else if (limits?.core?.remaining === 0) budget = "primary_core";
    if (budget === "primary_core") {
      const resetAt = Number.isFinite(limits.core.reset) ? isoOrNull(limits.core.reset * 1000) : null;
      return { ...rateLimitedResult(Object.assign(new Error(`GitHub core rate limit exhausted; retry after ${resetAt ?? "unknown reset"}`), { resetAt })), budget };
    }
    let resetAt = error.resetAt;
    let resetInMs = Date.parse(resetAt ?? "") - now();
    if (budget === "secondary") {
      // The client keeps no retry-after header, so the plain exponential step applies unless the error text carries one.
      const retryAfter = /retry-after:?\s*(\d+)/i.exec(lastLimitText);
      const stepMs = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** backoffStep);
      resetInMs = Math.max(retryAfter ? Number(retryAfter[1]) * 1000 : 0, stepMs * (0.5 + random() * 0.5));
      backoffStep += 1;
      resetAt = isoOrNull(now() + resetInMs);
      if (resetInMs <= remainingMs()) {
        await waitResetWithHeartbeat(resetInMs);
        continue;
      }
    }
    if (capped && resetInMs > 0 && resetInMs <= budgetLeftMs) {
      // The reset is past this call's cap but inside the requested budget: the re-issue waits it out.
      const pending = { ok: true, status: "timeout", settled: false, repo: options.repo, pr: options.pr, ciStatus: "pending", headSha: baselineSha ?? null, rateLimitResetAt: resetAt };
      // Sleep inside this call's cap first: a re-issue that hits the same limit at once would loop hot.
      await waitResetWithHeartbeat(Math.min(resetInMs, Math.max(0, options.timeoutMs - (now() - startedAt))));
      return pending;
    }
    return budget === "secondary"
      ? { ...rateLimitedResult(Object.assign(new Error(`GitHub secondary rate limit hit; earliest retry ${resetAt ?? "unknown"}`), { resetAt })), budget }
      : { ...rateLimitedResult(error), budget };
  }
}

// ---------------------------------------------------------------------------
// Commit-scoped mode (--commit): the post-merge "main jobs green" read. Unlike
// the PR-scoped path above, a commit is a fixed target (no advancing head, no
// PR-visible rollup to race against), so this reads the workflow runs of the
// commit (GitHub Actions, the provider that gates main pushes) rather
// than the PR path's check-run/commit-status APIs. Kept separate from the
// PR-scoped fetch/terminal-state functions above so neither path's semantics
// leak into the other; only the generic attempt-budget/heartbeat plumbing and
// the --jq/--silent output contract are shared.
// ---------------------------------------------------------------------------

/**
 * Read the combined GitHub Actions workflow-run state for one commit.
 * ponytail: an empty run list reads as "pending" (no grace window) — a run
 * that never appears bails out via the watch's own --timeout budget rather
 * than a bespoke settle-on-genuinely-none heuristic like the PR path's.
 *
 * @returns {{ ciStatus: "success"|"failure"|"pending", failedRuns: Array<{ name: string, conclusion: string }>, runCount: number }}
 */
async function fetchCommitCiState({ repo, commit }: { repo: string; commit: string }, { env }: { env: NodeJS.ProcessEnv }) {
  return classifyWorkflowRuns(await listCommitRuns({ repo, commit }, { env }), { noChecks: "pending", limit: COMMIT_RUN_LIMIT });
}

function commitSettledResult(commit: string, state: Awaited<ReturnType<typeof fetchCommitCiState>>, { settled, status, attempts }: { settled: boolean; status: string; attempts: number }) {
  return {
    ok: true,
    status,
    settled,
    ciStatus: state.ciStatus,
    failedRuns: state.failedRuns,
    runCount: state.runCount,
    commit,
    attempts,
  };
}

export async function watchCommitCiStatus(
  options: WatchTarget & { commit: string },
  { env = process.env, delayImpl = delay, now = Date.now }: Seams & { env?: NodeJS.ProcessEnv } = {},
) {
  const attemptBudget = buildAttemptBudget(options.timeoutMs, options.pollIntervalMs);
  const watchStartedAtMs = now();
  let lastState: Awaited<ReturnType<typeof fetchCommitCiState>> | null = null;
  for (let attempt = 1; attempt <= attemptBudget; attempt += 1) {
    if (attempt > 1) {
      if (options.timeoutMs > 0 && now() - watchStartedAtMs > options.timeoutMs) { break; }
      const pollDelayMs = buildPollDelayMs(
        watchStartedAtMs,
        options.timeoutMs,
        options.pollIntervalMs,
        attempt,
        now(),
      );
      await waitWithHeartbeat(pollDelayMs, {
        attempt,
        attemptBudget,
        watchStartedAtMs,
        timeoutMs: options.timeoutMs,
        now,
        delayImpl,
        onHeartbeat: undefined,
      });
    }
    lastState = await fetchCommitCiState({ repo: options.repo, commit: options.commit }, { env });
    if (lastState.ciStatus === "failure" || lastState.ciStatus === "success") {
      return commitSettledResult(options.commit, lastState, {
        settled: true,
        status: lastState.ciStatus,
        attempts: attempt,
      });
    }
  }
  if (!lastState) throw new Error("the watch made no poll");
  return commitSettledResult(options.commit, lastState, {
    settled: false,
    status: options.timeoutMs === 0 ? "pending" : "timeout",
    attempts: attemptBudget,
  });
}

async function watchCi(requested: Options & { argv: string[] }, { env, ghCommand, stderr, ensureOwnershipImpl = ensureAsyncRunnerOwnership, ...watchDeps }: CommandContext & Seams) {
  // GATE-EXEC-BOUNDED-WAIT-CAP: one call waits at most the cap; a longer request returns a pending result.
  const { timeoutMs, remainingMs } = capWait(requested.timeoutMs);
  // Only a capped call clamps: a poll interval above the cap would leave one poll per call, so the no-checks grace never accrues.
  const options = { ...requested, timeoutMs, pollIntervalMs: remainingMs > 0 ? Math.min(requested.pollIntervalMs, timeoutMs) : requested.pollIntervalMs };
  const startedAtMs = (watchDeps.now ?? Date.now)();
  const carry: Record<string, string | number | null | undefined> = { "--baseline-sha": options.baselineSha, "--stall-started-at-ms": options.stallStartedAtMs };
  const { commit } = options;
  const result = commit !== undefined
    ? await watchCommitCiStatus({ ...options, commit }, { env, ...watchDeps })
    : await watchCiStatus({ ...options, requestedTimeoutMs: requested.timeoutMs }, {
      env,
      ghCommand,
      ensureOwnershipImpl,
      ...watchDeps,
      onBaseline: (sha) => { carry["--baseline-sha"] = sha; },
      onStall: (startedAtMs) => { carry["--stall-started-at-ms"] = startedAtMs; },
    });
  // --jq/--silent would filter the refusal away; always keep code/resetAt on stderr.
  if (commit === undefined && !result.ok) stderr.write(`${JSON.stringify(result)}\n`);
  if (result.status === "changed") return { ...result, recovery: freshWaitCommand(scriptCommand(import.meta.url), requested.argv) };
  const leftMs = remainingMs > 0 ? requested.timeoutMs - ((watchDeps.now ?? Date.now)() - startedAtMs) : 0;
  if (result.status === "timeout" && leftMs > 0) {
    // The re-issue deducts actual elapsed time, not the cap: a default-poll slice ends before the cap.
    return { ...result, ...pendingFields({ remainingMs: leftMs, command: scriptCommand(import.meta.url), argv: requested.argv, carry: commit !== undefined ? {} : carry }) };
  }
  return result;
}

const SHELL: CommandShell<Options & { argv: string[] }, Awaited<ReturnType<typeof watchCi>>, Seams> = {
  usage: `${USAGE}\n`,
  parse: (argv) => ({ ...parseCiWatchCliArgs(argv), argv }),
  operate: watchCi,
  formatError: formatCliError,
  strictPaths: false,
};

async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { runCli };
