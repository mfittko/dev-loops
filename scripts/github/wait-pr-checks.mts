#!/usr/bin/env node
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { WAIT_CAP_MS, capWait, parseBaselineSha, pendingFields, resolveTimeoutMs, scriptCommand } from "../lib/timeout-flag.mts";
import { parseCommandArgs, parsePositiveInteger, parsePrNumber, runChild as defaultRunChild } from "../_cli-primitives.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { COMMAND_OPTIONS, JQ_OUTPUT_ERROR_ENVELOPE, JQ_OUTPUT_USAGE, runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import type { CountedRunChild } from "./observe-head-ci.mts";
import {
  DEFAULT_POLL_INTERVAL_MS,
  COPILOT_REVIEW_WAIT_TIMEOUT_MS,
} from "@dev-loops/core/loop/policy-constants";
// Reuse probe-ci-status.mjs's watch engine verbatim (polling, heartbeats, the
// not-yet-registered-check grace/race guard, head-change detection) instead of
// re-implementing it. This wrapper only adds seconds-based flags and a direct
// process-exit-code contract for shell/scripted callers.
import { watchCiStatus, type EnsureOwnership } from "./probe-ci-status.mts";
import { setTimeout as delay } from "node:timers/promises";
import { isRateLimitError, rateLimitedResult, withGraphqlRateLimitWait } from "@dev-loops/core/github/gh";
import { readRateLimit } from "@dev-loops/core/github/ci-reads";
import { waitWithHeartbeat } from "./_watch-heartbeat.mts";
import { ensureAsyncRunnerOwnership } from "../loop/_pr-runner-coordination.mts";
import { resolveRepoRoot } from "../loop/_repo-root-resolver.mts";

const DEFAULT_TIMEOUT_SECONDS = COPILOT_REVIEW_WAIT_TIMEOUT_MS / 1000;
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_MAX_MS = 120_000;

const DEFAULT_POLL_SECONDS = DEFAULT_POLL_INTERVAL_MS / 1000;

const USAGE = `Usage: wait-pr-checks.mjs --repo <owner/name> --pr <number> [--timeout <seconds>] [--poll <seconds>] [--no-claim]
Block until the current head SHA's CI checks/statuses settle, or the wait
budget elapses. Replaces hand-rolled \`until [ "$(gh pr checks | grep -c pending)" = 0 ]\`
shell loops with a single deterministic call.
Required:
  --repo <owner/name>     Repository slug (e.g. owner/repo)
  --pr <number>           Pull request number
Optional:
  --timeout <seconds>     Total wait budget (default ${DEFAULT_TIMEOUT_SECONDS}; 0 = single
                          immediate check, no wait; fractions allowed)
  --poll <seconds>        Delay between polls (default ${DEFAULT_POLL_SECONDS})
  --no-claim              Heartbeats refresh the caller's own runner claim but never take
                          a missing one. A fixer passes it so it leaves no claim for its
                          conductor to hit; recovery for a fixer that still owns the claim:
                          resume that worker to run pr-runner-coordination.mjs handoff.
One call waits at most ${WAIT_CAP_MS / 1000} seconds (GATE-EXEC-BOUNDED-WAIT-CAP). A longer --timeout
returns status "timeout" with outcome "pending" (exit 2) and a "reissue" command
carrying the internal --baseline-sha and --stall-started-at-ms plus the remaining
--timeout; run it.
Not-yet-registered-check race guard:
  A freshly pushed head with zero registered checks does NOT settle green on
  the first poll — a provider may post its first check a beat after the push.
  The watcher requires either an observed check/status, or a stable empty
  result across two consecutive polls, before treating the head as genuinely
  check-less. A repo with no CI at all still settles after that grace instead
  of hanging to timeout. Exception: when the GraphQL head read is rate limited,
  the head is read over REST, expected checks are unknown, and a check-less head
  stays pending (no grace settle). Exception: an unfinished GitHub Actions
  workflow run keeps a check-less head pending, also while the run has no job; a
  failed check-suites read does the same for that poll. Recovery for a run that
  never starts: cancel it, then re-run it. A cancel alone leaves the head
  check-less, and it then settles success.
  Exception: with ci.headsNeverCheckless: true in .devloops, a check-less head
  never settles and the wait ends in timeout (exit 2).
  ci.headsNeverCheckless covers a head whose run never registers.
Output (stdout, JSON, the final per-check summary):
  { "ok": true, "status": "success"|"failure"|"pending"|"timeout"|"changed"|"stuck",
    "settled": bool, "ciStatus": "success"|"failure"|"pending"|"none",
    "failedChecks": [{ "name": "...", "conclusion"?: "..." }], "headSha": "...", "attempts": N,
    "excludedFailureDetails": ["gate-evidence", ...] }
Optional "checkStateMismatches": [{ "name": "...", "status": "in_progress",
  "conclusion": "success", "completed_at": "...", "reason": "..." }].
Only visible, non-loop-derived current-head checks with a valid completion time
are reported. This diagnostic grants no settlement or approval authority: the
check remains pending because GitHub still reports in_progress. Omitted when empty.
An entry carries "runId" when its details_url names a GitHub Actions run. A "pending"
or "timeout" result with such an entry also carries "recovery": the
rerun-failed-ci.mjs --check-state-mismatch command for that run. Run it once per head,
then wait again. When the result carries both "reissue" and "recovery", run the
"recovery" first.
"changed" means the head SHA advanced during the wait; re-baseline and re-run.
"stuck" means a zero-allocation stall bail (#1631): every check-run stayed
QUEUED with zero jobs allocated for ~5 min; bailed early instead of the full
budget.
Diagnostic output (stderr):
  { "ok": true, "type": "watch_heartbeat", "elapsedMs": N, "totalBudgetMs": N, "poll": N, "maxPolls": N }
  ${JQ_OUTPUT_ERROR_ENVELOPE}
Rate limit (JSON, exit 1):
  { "ok": false, "code": "RATE_LIMITED", "error": "...", "resetAt": "<ISO 8601>"|null,
    "budget": "primary_graphql"|"primary_core"|"secondary" }
For budget "secondary", resetAt is the earliest retry time the backoff computed (null when out of range), not a GitHub reset.
"budget" names the limit that was hit, read from \`gh api rate_limit\`: GraphQL
remaining 0 is "primary_graphql", core remaining 0 is "primary_core" (returned at
once with the core reset as resetAt), anything else is a "secondary" burst limit.
A rate limit is never reported as CI success or failure.
The RATE_LIMITED envelope is written to stdout when output is unfiltered, and
always to stderr.
A GraphQL limit alone switches the head read to REST and the watch continues
(see the race-guard exception). Only when the REST head read also fails does the
tool wait for the GraphQL reset inside the remaining --timeout budget
(heartbeats continue) and retry once, with budget "primary_graphql". A
GraphQL reset past the requested budget, or a core limit, returns RATE_LIMITED at once.
On a secondary limit the tool backs off and retries inside
--timeout: the delay is the exponential step, raised to the error's retry-after seconds
when that is longer (the step has jitter: ${BACKOFF_BASE_MS / 1000} s base, doubling, capped at ${BACKOFF_MAX_MS / 1000} s, each delay drawn from
50 to 100 percent of the step). A delay past the requested budget returns
RATE_LIMITED; a delay past the cap that fits the budget is returned like a reset
past the cap (see below). When the reset falls past this call's ~${WAIT_CAP_MS / 1000} s
cap but inside the requested budget, it sleeps within the cap and returns
status "timeout" with outcome "pending", ciStatus "pending", the baseline
headSha (null when none was read yet), "rateLimitResetAt" (ISO 8601) and a
"reissue" command; run that command unchanged. On a secondary limit the reissue
retries at once and starts a fresh backoff; rateLimitResetAt is advisory.
${JQ_OUTPUT_USAGE}
Exit codes (default output, no --jq/--silent):
  0  Green (status "success")
  1  Red (status "failure"), or an argument/gh/runtime error
  2  Not settled (status "timeout"/"changed"/"pending"/"stuck")
With --jq/--silent, the standard jq-output contract above applies instead
(0/1 by result truthiness; 2 reserved for an invalid --jq filter).`.trim();

const parseError = (message: string) => buildParseError(USAGE)(message);

interface Parsed extends OutputOptions {
  repo?: string;
  pr?: string;
  timeout?: string;
  poll?: string;
  noClaim?: boolean;
  baselineSha?: string;
  stallStartedAtMs?: string;
}

interface Options extends OutputOptions {
  repo: string;
  pr: number;
  timeoutMs: number;
  pollIntervalMs: number;
  noClaim?: boolean;
  baselineSha?: string;
  stallStartedAtMs?: number | null;
}

interface Seams {
  delayImpl?: (ms: number) => Promise<unknown>;
  now?: () => number;
  runChild?: CountedRunChild;
  random?: () => number;
  ensureOwnershipImpl?: EnsureOwnership;
  headsNeverCheckless?: boolean;
}

/** The result of one call: a watch result, a rate-limit refusal or a pending reset wait. */
interface WaitResult extends Record<string, unknown> {
  ok: boolean;
  status?: string;
}

const OPTIONS: Record<string, OptionSpec> = {
  ...COMMAND_OPTIONS,
  repo: { type: "string" },
  pr: { type: "string" },
  timeout: { type: "string" },
  poll: { type: "string" },
  "no-claim": { type: "boolean", inline: "ignore" },
  "baseline-sha": { type: "string" },
  "stall-started-at-ms": { type: "string" },
};

export function parseWaitPrChecksCliArgs(argv: readonly string[]): Options {
  const { repo, pr, timeout, poll, baselineSha, stallStartedAtMs, ...rest } = parseCommandArgs<Parsed>(argv, OPTIONS, parseError, { positionalLabel: null, flagPattern: /^--/u });
  const options: Options = { help: false, timeoutMs: DEFAULT_TIMEOUT_SECONDS * 1000, pollIntervalMs: DEFAULT_POLL_SECONDS * 1000, ...rest, repo: repo?.trim() ?? "", pr: 0 };
  // The runner reads only `help` of a help call.
  if (options.help) return options;
  if (pr !== undefined) options.pr = parsePrNumber(pr, parseError);
  if (poll !== undefined) options.pollIntervalMs = parsePositiveInteger(poll, "--poll", parseError) * 1000;
  // Internal: a re-issued capped wait carries the first call's baseline head and stall start.
  if (baselineSha !== undefined) options.baselineSha = parseBaselineSha(baselineSha, parseError);
  if (stallStartedAtMs !== undefined) options.stallStartedAtMs = parsePositiveInteger(stallStartedAtMs, "--stall-started-at-ms", parseError);
  try {
    options.timeoutMs = resolveTimeoutMs({ timeout }) ?? options.timeoutMs;
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  if (repo === undefined || pr === undefined) {
    throw parseError("Waiting on PR checks requires both --repo <owner/name> and --pr <number>");
  }
  try {
    parseRepoSlug(options.repo);
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  return options;
}

// Direct process-exit-code contract for shell/scripted callers — this is the
// tool's reason to exist alongside `dev-loops loop watch-ci`, whose CLI always
// exits 0 and expects callers to branch on the JSON `status` field instead.
export function exitCodeForWaitResult(result: WaitResult) {
  if (result.ok === false) return 1;
  if (result.status === "success") return 0;
  if (result.status === "failure") return 1;
  return 2;
}

// An out-of-range time is an invalid Date whose toISOString throws; map it to null.
const isoOrNull = (ms: number) => { const d = new Date(ms); return Number.isNaN(d.getTime()) ? null : d.toISOString(); };

async function waitPrChecks(
  requested: Options & { argv: string[] },
  {
    stderr,
    env,
    ghCommand,
    delayImpl = delay,
    now = Date.now,
    runChild = defaultRunChild,
    random = Math.random,
    ensureOwnershipImpl: ensureOwnershipBase = ensureAsyncRunnerOwnership,
    headsNeverCheckless = undefined,
  }: CommandContext & Seams,
): Promise<WaitResult> {
  const { argv } = requested;
  // --no-claim: heartbeats refresh the caller's own claim but never take a missing one.
  const ensureOwnershipImpl = requested.noClaim
    ? (args: Parameters<EnsureOwnership>[0]) => ensureOwnershipBase({ ...args, claimIfMissing: false })
    : ensureOwnershipBase;
  // One call waits at most the cap (GATE-EXEC-BOUNDED-WAIT-CAP); a longer request returns a pending result.
  const { timeoutMs: cappedMs, remainingMs: capRemainingMs } = capWait(requested.timeoutMs);
  const options = { ...requested, timeoutMs: cappedMs };
  // Remember the last rate-limit text of the watch: the shared wait helper rethrows its own message, which drops retry-after.
  let lastLimitText = "";
  const startedAt = now();
  const remainingMs = () => options.timeoutMs - (now() - startedAt);
  let result: WaitResult;
  let isRetry = false;
  // The first watch's baseline head. The retry reuses it, so a push during the
  // reset wait returns "changed" instead of settling an un-baselined head.
  let baselineSha = options.baselineSha;
  let stallStartedAtMs = options.stallStartedAtMs;
  let pendingRemainingMs: number | undefined; // set by the rate-limit path; otherwise derived from actual elapsed time below
  // Refresh the runner lease during a reset wait, as the watch loop does between polls.
  const waitResetWithHeartbeat = (ms: number) => waitWithHeartbeat(ms, {
    attempt: 1, attemptBudget: 1, watchStartedAtMs: startedAt, timeoutMs: options.timeoutMs, now, delayImpl,
    onHeartbeat: () => ensureOwnershipImpl({
      repo: options.repo, pr: options.pr, env, cwd: resolveRepoRoot(process.cwd()), claimIfMissing: true, requireExisting: false,
    }),
  });
  let backoffStep = 0;
  for (;;) try {
    lastLimitText = "";
    result = await withGraphqlRateLimitWait(
      () => {
        // The retry after a rate-limit wait only gets the remaining budget. The
        // floor of 1 keeps it a real watch: timeoutMs 0 would switch to
        // single-check semantics and settle a no-checks head green at once.
        const timeoutMs = isRetry ? Math.max(1, remainingMs()) : options.timeoutMs;
        isRetry = true;
        return watchCiStatus(
          { repo: options.repo, pr: options.pr, timeoutMs, pollIntervalMs: capRemainingMs > 0 ? Math.min(options.pollIntervalMs, options.timeoutMs) : options.pollIntervalMs, baselineSha, stallStartedAtMs },
          {
            env, ghCommand, delayImpl, now, ensureOwnershipImpl, runChild, headsNeverCheckless,
            onBaseline: (sha) => { baselineSha = sha; },
            onStall: (startedAtMs) => { stallStartedAtMs = startedAtMs; },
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
    break;
  } catch (caught) {
    // cast: any thrown value; only the fields of a RATE_LIMITED error are read.
    const error = caught as Error & { code?: string; resetAt?: string | null };
    if (error?.code !== "RATE_LIMITED") throw error;
    const budgetLeftMs = requested.timeoutMs - (now() - startedAt);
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
      result = { ...rateLimitedResult(Object.assign(new Error(`GitHub core rate limit exhausted; retry after ${resetAt ?? "unknown reset"}`), { resetAt })), budget };
      stderr.write(`${JSON.stringify(result)}\n`);
      break;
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
    if (capRemainingMs > 0 && resetInMs > 0 && resetInMs <= budgetLeftMs) {
      // The reset is past this call's cap but inside the requested budget: the re-issue waits it out.
      result = { ok: true, status: "timeout", settled: false, repo: options.repo, pr: options.pr, ciStatus: "pending", headSha: baselineSha ?? null, rateLimitResetAt: resetAt };
      // Sleep inside this call's cap first: a re-issue that hits the same limit at once would loop hot.
      await waitResetWithHeartbeat(Math.min(resetInMs, Math.max(0, options.timeoutMs - (now() - startedAt))));
      pendingRemainingMs = requested.timeoutMs - (now() - startedAt);
      break;
    } else {
      result = budget === "secondary"
        ? { ...rateLimitedResult(Object.assign(new Error(`GitHub secondary rate limit hit; earliest retry ${resetAt ?? "unknown"}`), { resetAt })), budget }
        : { ...rateLimitedResult(error), budget };
      // --jq/--silent would filter the envelope away; always keep code/resetAt on stderr.
      stderr.write(`${JSON.stringify(result)}\n`);
      break;
    }
  }
  pendingRemainingMs ??= capRemainingMs > 0 ? requested.timeoutMs - (now() - startedAt) : 0;
  if (result.status === "timeout" && pendingRemainingMs > 0) {
    const carry = { "--baseline-sha": baselineSha, "--stall-started-at-ms": stallStartedAtMs };
    result = { ...result, ...pendingFields({ remainingMs: pendingRemainingMs, command: scriptCommand(import.meta.url), argv, carry }) };
  }
  return result;
}

// Default output has its own exit codes; with --jq or --fields the runner's code is mapped to the status.
function waitExitCode(result: WaitResult, options: Options, code: number) {
  if (options.jq === undefined && !options.silent && options.fields === undefined) return exitCodeForWaitResult(result);
  if (code === 2 || (options.silent && options.jq !== undefined)) return code;
  return result.status === "success" ? 0 : 1;
}

const SHELL: CommandShell<Options & { argv: string[] }, WaitResult, Seams> = {
  usage: `${USAGE}\n`,
  parse: (argv) => ({ ...parseWaitPrChecksCliArgs(argv), argv }),
  operate: waitPrChecks,
  exitCode: waitExitCode,
  formatError: formatCliError,
  strictPaths: false,
};

async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { runCli };
