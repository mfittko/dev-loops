#!/usr/bin/env node
import { setTimeout as delay } from "node:timers/promises";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mjs";
import { parseArgs } from "node:util";
import { parsePrNumber, requireTokenValue, runChild as defaultRunChild } from "../_cli-primitives.mjs";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { ghJson, isRateLimitError } from "@dev-loops/core/github/gh";
import { loadDevLoopConfigStrict } from "@dev-loops/core/config";
import { WAIT_CAP_MS, capWait, parseBaselineSha, pendingFields, resolveTimeoutMs, scriptCommand } from "../lib/timeout-flag.mjs";
import { JQ_OUTPUT_ERROR_ENVELOPE, JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken } from "../lib/jq-output.mjs";
import {
  normalizeHeadScopedCiContract,
  LOOP_DERIVED_CI_CHECK_NAMES,
} from "@dev-loops/core/loop/copilot-ci-status";
import {
  DEFAULT_POLL_INTERVAL_MS,
  COPILOT_REVIEW_WAIT_TIMEOUT_MS,
} from "@dev-loops/core/loop/policy-constants";
import { ensureAsyncRunnerOwnership } from "../loop/_pr-runner-coordination.mjs";
import { resolveRepoRoot } from "../loop/_repo-root-resolver.mjs";
import { hasUnfinishedActionsSuite, observeHeadCiSignals } from "./observe-head-ci.mjs";
import { rerunCommand } from "./rerun-failed-ci.mjs";
import { waitWithHeartbeat } from "./_watch-heartbeat.mjs";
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
  is "failure", any run still queued/in_progress is "pending", otherwise "success".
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
  is pending (checks expected, not yet reported), never none. A gh-api / parse
  failure is never treated as empty — it forces pending so the watch keeps
  polling, and a persistent error settles as "timeout", never fabricated green.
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
const parseError = buildParseError(USAGE);

export function parseCiWatchCliArgs(argv) {
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      repo: { type: "string" },
      pr: { type: "string" },
      commit: { type: "string" },
      timeout: { type: "string" },
      "poll-interval-ms": { type: "string" },
      "baseline-sha": { type: "string" },
      "stall-started-at-ms": { type: "string" },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  const options = {
    help: false,
    repo: undefined,
    pr: undefined,
    commit: undefined,
    pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
    timeoutMs: COPILOT_REVIEW_WAIT_TIMEOUT_MS,
  };
  const rawTimeout = {};
  for (const token of tokens) {
    if (token.kind === "positional") {
      throw parseError(`Unknown argument: ${token.value}`);
    }
    if (token.kind !== "option") {
      continue;
    }
    if (token.name === "help") {
      options.help = true;
      return options;
    }
    if (token.name === "repo") {
      options.repo = requireTokenValue(token, parseError).trim();
      continue;
    }
    if (token.name === "pr") {
      options.pr = parsePrNumber(requireTokenValue(token, parseError), parseError);
      continue;
    }
    if (token.name === "commit") {
      const commit = requireTokenValue(token, parseError).trim();
      if (commit.length === 0) {
        throw parseError("--commit must not be empty or whitespace-only");
      }
      options.commit = commit;
      continue;
    }
    if (token.name === "timeout") {
      rawTimeout.timeout = requireTokenValue(token, parseError);
      continue;
    }
    if (token.name === "poll-interval-ms") {
      options.pollIntervalMs = parsePositiveMs(requireTokenValue(token, parseError), "--poll-interval-ms");
      continue;
    }
    // Internal: a re-issued capped wait carries the first call's baseline head and stall start.
    if (token.name === "baseline-sha") {
      options.baselineSha = parseBaselineSha(requireTokenValue(token, parseError), parseError);
      continue;
    }
    if (token.name === "stall-started-at-ms") {
      options.stallStartedAtMs = parsePositiveMs(requireTokenValue(token, parseError), "--stall-started-at-ms");
      continue;
    }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    throw parseError(`Unknown argument: ${token.rawName}`);
  }
  try {
    options.timeoutMs = resolveTimeoutMs(rawTimeout) ?? options.timeoutMs;
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  if (options.repo === undefined || (options.pr === undefined && options.commit === undefined)) {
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

function parsePositiveMs(raw, flag) {
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw parseError(`${flag} must be a positive integer`);
  }
  return value;
}

function extractPrVisibleCheckNames(statusCheckRollup) {
  if (!Array.isArray(statusCheckRollup)) return [];
  return statusCheckRollup
    .map((entry) => entry?.name || entry?.context)
    .filter((name) => typeof name === "string" && name.length > 0);
}

// A rate-limited GraphQL read falls back to the REST pulls endpoint, which has no
// statusCheckRollup: prVisibleCheckNames stays null (expected checks unknown), so
// every non-loop check-run counts and a check-less head stays pending.
async function fetchPrHeadSha({ repo, pr }, { env, ghCommand, runChild }) {
  let headSha;
  let prVisibleCheckNames = null;
  try {
    const payload = await ghJson(
      ["pr", "view", String(pr), "--repo", repo, "--json", "headRefOid,statusCheckRollup"],
      { env, ghCommand, runChild },
    );
    headSha = typeof payload.headRefOid === "string" ? payload.headRefOid.trim() : "";
    prVisibleCheckNames = extractPrVisibleCheckNames(payload.statusCheckRollup);
  } catch (error) {
    if (!isRateLimitError(error)) throw error;
    // A failed REST read surfaces the original rate-limit error so the caller's wait path engages.
    const rest = await ghJson(["api", `repos/${repo}/pulls/${pr}`], { env, ghCommand, runChild }).catch(() => { throw error; });
    headSha = typeof rest?.head?.sha === "string" ? rest.head.sha.trim() : "";
  }
  if (headSha.length === 0) {
    throw new Error("Missing required PR facts: headRefOid");
  }
  return { headSha, prVisibleCheckNames };
}

/**
 * Read the combined check-runs + commit-status state for one head SHA.
 * Provider-agnostic: covers GitHub Actions, CircleCI, and any external
 * commit-status / check-run reported against the commit.
 *
 * `fetchError` is true when a `gh api` call failed (non-zero exit) or returned
 * an unparseable / malformed payload. The caller MUST NOT treat a fetchError as
 * a genuine empty (no-checks) state — a transient API error would otherwise
 * fabricate green. On fetchError, ciStatus is forced to "pending" so the watch
 * keeps polling (and a persistent error settles as "timeout", never success).
 *
 * @returns {{ ciStatus: "success"|"failure"|"pending"|"none", noChecks: boolean, fetchError: boolean, failedChecks: Array<{ name: string, conclusion?: string }>, excludedFailureDetails: Array<string>, checkStateMismatches: Array<object> }}
 */
async function fetchHeadCiState(
  { repo, headSha, prVisibleCheckNames },
  { env, ghCommand, runChild = defaultRunChild },
) {
  const { checkRuns, statuses } = await observeHeadCiSignals(
    { repo, headSha, prVisibleCheckNames },
    { env, ghCommand, runChild },
  );

  // A non-zero exit, unparseable payload, or missing array all read as a failed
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
    !(nonLoopDerivedPrVisibleNames?.length > 0);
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

function buildAttemptBudget(timeoutMs, pollIntervalMs) {
  if (timeoutMs === 0) {
    return 1;
  }
  // Polls land at t=0, interval, 2*interval, ... so floor(timeout/interval)+1
  // polls fit inside the budget (the first poll costs no delay).
  return Math.max(1, Math.floor(timeoutMs / pollIntervalMs) + 1);
}

// Attempt 1 polls immediately (t=0); attempt N waits (N-1)*pollIntervalMs from
// the watch start, capped by the total timeout budget.
function buildPollDelayMs(watchStartedAtMs, timeoutMs, pollIntervalMs, attempt, nowMs) {
  if (timeoutMs === 0 || attempt <= 1) {
    return 0;
  }
  const scheduledAtMs = watchStartedAtMs + Math.min(timeoutMs, (attempt - 1) * pollIntervalMs);
  return Math.max(0, scheduledAtMs - nowMs);
}

function settledResult(state, { settled, status, recovery }) {
  return {
    ok: true,
    status,
    settled,
    ciStatus: state.ciStatus,
    failedChecks: state.failedChecks,
    excludedFailureDetails: state.excludedFailureDetails ?? [],
    ...(state.checkStateMismatches?.length > 0 ? { checkStateMismatches: state.checkStateMismatches } : {}),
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
function terminalStatusFor({ ciStatus, noChecks }, consecutiveNoChecks, graceFloor, headsNeverCheckless) {
  if (ciStatus === "failure") return "failure";
  if (ciStatus === "success") return "success";
  // `ci.headsNeverCheckless`: a head with no run yet is never green; keep polling to the budget.
  if (!headsNeverCheckless && noChecks && consecutiveNoChecks >= graceFloor) return "success";
  return null;
}

export async function watchCiStatus(
  options,
  {
    env = process.env,
    ghCommand = "gh",
    delayImpl = delay,
    now = Date.now,
    ensureOwnershipImpl = ensureAsyncRunnerOwnership,
    runChild = defaultRunChild,
    onBaseline = undefined,
    onStall = undefined,
    headsNeverCheckless = undefined,
  } = {},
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
  let lastPoll = null;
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
      await waitWithHeartbeat(pollDelayMs, {
        attempt,
        attemptBudget,
        watchStartedAtMs,
        timeoutMs: options.timeoutMs,
        now,
        delayImpl,
        // The blocking CI wait can span the full watch budget, which equals the
        // runner-coordination stale window; refresh the lease alongside each
        // heartbeat so the claim stays fresh for every caller of this engine.
        // No-ops without DEVLOOPS_RUN_ID; waitWithHeartbeat swallows any throw,
        // so a lease-refresh failure here never affects the watch.
        onHeartbeat: () =>
          ensureOwnershipImpl({
            repo: options.repo,
            pr: options.pr,
            env,
            cwd: leaseCwd,
            claimIfMissing: true,
            requireExisting: false,
          }),
      });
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
  const mismatchRunId = lastPoll.checkStateMismatches?.find((entry) => entry.runId)?.runId;
  return settledResult({ ...lastPoll, attempts: attemptBudget }, {
    settled: false,
    status: options.timeoutMs === 0 ? "pending" : "timeout",
    ...(mismatchRunId ? { recovery: rerunCommand({ repo: options.repo, pr: options.pr, headSha: lastPoll.headSha, checkStateMismatch: true }, mismatchRunId) } : {}),
  });
}

// ---------------------------------------------------------------------------
// Commit-scoped mode (--commit): the post-merge "main jobs green" read. Unlike
// the PR-scoped path above, a commit is a fixed target (no advancing head, no
// PR-visible rollup to race against), so this combines `gh run list --commit`
// (GitHub Actions workflow runs, the provider that gates main pushes) rather
// than the PR path's check-run/commit-status APIs. Kept separate from the
// PR-scoped fetch/terminal-state functions above so neither path's semantics
// leak into the other; only the generic attempt-budget/heartbeat plumbing and
// the --jq/--silent output contract are shared.
// ---------------------------------------------------------------------------

// Terminal (non-queued/in_progress) run conclusions that count as a failure.
// ponytail: any other terminal conclusion (success/neutral/skipped) reads as
// success — a narrower explicit success allowlist would need to grow every
// time GitHub adds a conclusion value.
const FAILURE_RUN_CONCLUSIONS = new Set([
  "failure",
  "cancelled",
  "timed_out",
  "action_required",
  "startup_failure",
  "stale",
]);

/**
 * Read the combined GitHub Actions workflow-run state for one commit.
 * ponytail: an empty run list reads as "pending" (no grace window) — a run
 * that never appears bails out via the watch's own --timeout budget rather
 * than a bespoke settle-on-genuinely-none heuristic like the PR path's.
 *
 * @returns {{ ciStatus: "success"|"failure"|"pending", failedRuns: Array<{ name: string, conclusion: string }>, runCount: number }}
 */
async function fetchCommitCiState({ repo, commit }, { env, ghCommand }) {
  const runs = await ghJson(
    ["run", "list", "--repo", repo, "--commit", commit, "--limit", "100", "--json", "name,status,conclusion"],
    { env, ghCommand, label: "gh run list" },
  );
  if (!Array.isArray(runs)) {
    throw new Error("gh run list did not return a JSON array");
  }
  const failedRuns = runs
    .filter((run) => FAILURE_RUN_CONCLUSIONS.has(run?.conclusion))
    .map((run) => ({ name: typeof run?.name === "string" ? run.name : "unknown", conclusion: run.conclusion }));
  const stillRunning = runs.some((run) => run?.status !== "completed");
  let ciStatus;
  if (failedRuns.length > 0) {
    ciStatus = "failure";
  } else if (runs.length === 0 || stillRunning) {
    ciStatus = "pending";
  } else {
    ciStatus = "success";
  }
  return { ciStatus, failedRuns, runCount: runs.length };
}

function commitSettledResult(commit, state, { settled, status, attempts }) {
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
  options,
  { env = process.env, ghCommand = "gh", delayImpl = delay, now = Date.now } = {},
) {
  const attemptBudget = buildAttemptBudget(options.timeoutMs, options.pollIntervalMs);
  const watchStartedAtMs = now();
  let lastState = null;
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
      });
    }
    lastState = await fetchCommitCiState({ repo: options.repo, commit: options.commit }, { env, ghCommand });
    if (lastState.ciStatus === "failure" || lastState.ciStatus === "success") {
      return commitSettledResult(options.commit, lastState, {
        settled: true,
        status: lastState.ciStatus,
        attempts: attempt,
      });
    }
  }
  return commitSettledResult(options.commit, lastState, {
    settled: false,
    status: options.timeoutMs === 0 ? "pending" : "timeout",
    attempts: attemptBudget,
  });
}

export async function runCli(
  argv = process.argv.slice(2),
  {
    stdout = process.stdout,
    stderr = process.stderr,
    env = process.env,
    ghCommand = "gh",
    ...watchDeps
  } = {},
) {
  const requested = parseCiWatchCliArgs(argv);
  if (requested.help) {
    stdout.write(`${USAGE}\n`);
    return;
  }
  // GATE-EXEC-BOUNDED-WAIT-CAP: one call waits at most the cap; a longer request returns a pending result.
  const { timeoutMs, remainingMs } = capWait(requested.timeoutMs);
  // Only a capped call clamps: a poll interval above the cap would leave one poll per call, so the no-checks grace never accrues.
  const options = { ...requested, timeoutMs, pollIntervalMs: remainingMs > 0 ? Math.min(requested.pollIntervalMs, timeoutMs) : requested.pollIntervalMs };
  const startedAtMs = (watchDeps.now ?? Date.now)();
  const carry = { "--baseline-sha": options.baselineSha, "--stall-started-at-ms": options.stallStartedAtMs };
  let result = options.commit !== undefined
    ? await watchCommitCiStatus(options, { env, ghCommand, ...watchDeps })
    : await watchCiStatus(options, {
      env,
      ghCommand,
      ...watchDeps,
      onBaseline: (sha) => { carry["--baseline-sha"] = sha; },
      onStall: (startedAtMs) => { carry["--stall-started-at-ms"] = startedAtMs; },
    });
  const leftMs = remainingMs > 0 ? requested.timeoutMs - ((watchDeps.now ?? Date.now)() - startedAtMs) : 0;
  if (result.status === "timeout" && leftMs > 0) {
    // The re-issue deducts actual elapsed time, not the cap: a default-poll slice ends before the cap.
    result = { ...result, ...pendingFields({ remainingMs: leftMs, command: scriptCommand(import.meta.url), argv, carry: options.commit !== undefined ? {} : carry }) };
  }
  process.exitCode = emitResult(result, { jq: options.jq, silent: options.silent, fields: options.fields, stdout, stderr });
}

if (isDirectCliRun(import.meta.url)) {
  runCli().catch((error) => {
    process.stderr.write(`${formatCliError(error)}\n`);
    process.exitCode = 1;
  });
}
