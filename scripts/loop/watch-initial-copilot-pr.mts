#!/usr/bin/env node
import { setTimeout as delay } from "node:timers/promises";
import { takeGhSlot } from "@dev-loops/core/github/gh-throttle";
import { withSecondaryLimitBackoff } from "@dev-loops/core/github/gh";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parseCommandArgs, parseIssueNumber } from "../_cli-primitives.mts";
import { spawnRecorded } from "@dev-loops/core/github/gh-call-log";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import { detectInitialCopilotPrState, LINKED_PR_STATE } from "./detect-initial-copilot-pr-state.mts";
import { WAIT_CAP_MS, capWait, pendingFields, resolveTimeoutMs, scriptCommand } from "../lib/timeout-flag.mts";
import { enforcePersistentInternalWaitTimeout, PERSISTENT_INTERNAL_WAIT_TIMEOUT_POLICY } from "@dev-loops/core/loop/timeout-policy";
import {
  DEFAULT_POLL_INTERVAL_MS,
  COPILOT_FIRST_DURABLE_WAIT_TIMEOUT_MS,
} from "@dev-loops/core/loop/policy-constants";
const USAGE = `Usage: watch-initial-copilot-pr.mjs --repo <owner/name> --issue <number> [--timeout <seconds>]
Wait for the Copilot-first bootstrap-only draft PR to become substantive.
Polls detect-initial-copilot-pr-state in a durable loop until the linked PR
leaves the bootstrap-only draft shape or the watch budget is exhausted.
Both waiting_for_initial_copilot_implementation, copilot_session_active, and
no_linked_pr are healthy non-terminal wait states for this seam.  Quiet poll
cycles do not surface as errors.  The 1-hour default watch budget matches the
Copilot-first durable-wait seam from the public dev-loop contract.
prior_linked_pr_closed_unmerged is a terminal non-wait state: the loop exits
immediately so callers can surface a reconcile/block reason.
Required:
  --repo <owner/name>           Repository slug (e.g. owner/repo)
  --issue <number>              Issue number
Optional:
  --timeout <seconds>           Watch budget; 0 = single immediate check. A positive value
                                must be at least 3600 (persistent-wait floor).
One call waits at most ${WAIT_CAP_MS / 1000} seconds (GATE-EXEC-BOUNDED-WAIT-CAP); a longer --timeout
returns "timed_out" with outcome "pending" and a "reissue" command (it carries the
internal --resumed flag and the remaining --timeout); run it.
Output (stdout, JSON):
  { "ok": true, "status": "ready_for_followup"|"timed_out"|"prior_linked_pr_closed_unmerged",
    "repo": "...", "issue": N, "prNumber": N|null, "prUrl": "..."|null,
    "attempts": N, "elapsedMs": N }
Status values:
  ready_for_followup               Linked PR has left the bootstrap-only draft shape;
                                   proceed with PR follow-up using the returned prNumber
  timed_out                        Watch budget exhausted while linked PR was still
                                   bootstrap-only; this is an explicit still-waiting timeout
                                   outcome, not an implementation failure
  prior_linked_pr_closed_unmerged  A prior linked PR was closed without merging; the issue
                                   needs human reconciliation before the loop can continue
Error output (stderr, JSON):
  Argument/usage errors:
    { "ok": false, "error": "...", "usage": "..." }
  gh/runtime failures:
    { "ok": false, "error": "..." }
${JQ_OUTPUT_USAGE}
Exit codes:
  0  Success (ready_for_followup, timed_out, and prior_linked_pr_closed_unmerged are all ok:true)
  1  Argument error or gh failure
  2  Invalid --jq filter`.trim();
// The poll interval flag has its own refusal.
const parseError = (message: string) => buildParseError(USAGE)(message === "Unknown argument: --poll-interval-ms"
  ? "--poll-interval-ms has been removed. The poll interval is a centralized policy constant. Omit the flag."
  : message);

interface WatchResult {
  status: string;
}

interface SpawnRequest {
  repo: string;
  runId: number;
  timeoutMs?: number | null;
}

interface SpawnDeps {
  env: NodeJS.ProcessEnv;
  ghCommand: string;
  spawnImpl?: typeof spawnRecorded;
  setTimeoutImpl?: typeof setTimeout;
  clearTimeoutImpl?: typeof clearTimeout;
}

export async function watchCopilotRunUntilComplete(
  { repo, runId, timeoutMs = null }: SpawnRequest,
  { env = process.env, ghCommand = "gh", spawn: spawnImpl = spawnWatch, now = Date.now, sleep }: {
    env?: NodeJS.ProcessEnv;
    ghCommand?: string;
    spawn?: (request: SpawnRequest, deps: SpawnDeps) => Promise<WatchResult>;
    now?: () => number;
    sleep?: (ms: number) => Promise<unknown>;
  } = {},
): Promise<WatchResult> {
  // One deadline for all attempts: a retry after the backoff gets the remaining budget, never a fresh timeoutMs.
  const deadline = typeof timeoutMs === "number" && Number.isInteger(timeoutMs) && timeoutMs >= 0 ? now() + timeoutMs : null;
  let attempts = 0;
  const first: { value?: WatchResult; error?: unknown } = {};
  const attempt = async () => {
    attempts += 1;
    const remaining = deadline === null ? timeoutMs : deadline - now();
    // Budget spent during the backoff: replay the first settled outcome unchanged (a thrown error or a resolved failed result), so a transport failure is never reported as RATE_LIMITED or as success.
    if (attempts > 1 && deadline !== null && typeof remaining === "number" && remaining <= 0) {
      if (first.value === undefined) throw first.error;
      return first.value;
    }
    if (ghCommand === "gh") await takeGhSlot({ env });
    try {
      const value = await spawnImpl({ repo, runId, timeoutMs: remaining }, { env, ghCommand });
      if (attempts === 1) first.value = value;
      return value;
    } catch (error) {
      if (attempts === 1) first.error = error;
      throw error;
    }
  };
  return ghCommand === "gh" ? withSecondaryLimitBackoff(attempt, { sleep }) : attempt();
}
// The one bounded `gh run watch` child. A spawn error rejects after `close`; the spawn is synchronous with the call.
export function spawnWatch(
  { repo, runId, timeoutMs }: SpawnRequest,
  {
    env,
    ghCommand,
    spawnImpl = spawnRecorded,
    setTimeoutImpl = setTimeout,
    clearTimeoutImpl = clearTimeout,
  }: SpawnDeps,
) {
  return new Promise<WatchResult>((resolve, reject) => {
    const child = spawnImpl(
      ghCommand,
      ["run", "watch", String(runId), "--repo", repo],
      { env, stdio: ["ignore", "ignore", "pipe"] },
    );
    let stderr = "";
    let timedOut = false;
    let spawnError: Error | null = null;
    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    if (typeof timeoutMs === "number" && Number.isInteger(timeoutMs) && timeoutMs >= 0) {
      timeoutId = setTimeoutImpl(() => {
        timedOut = true;
        child.kill("SIGTERM");
      }, timeoutMs);
    }
    child.on("error", (error) => {
      spawnError = error;
    });
    child.on("close", (code) => {
      if (timeoutId !== null) {
        clearTimeoutImpl(timeoutId);
      }
      if (timedOut) {
        resolve({ status: "timed_out" });
        return;
      }
      if (spawnError !== null) {
        reject(spawnError);
        return;
      }
      if (code !== 0) {
        const detail = stderr.trim() || `exit code ${code}`;
        reject(new Error(`gh command failed: ${detail}`));
        return;
      }
      resolve({ status: "completed" });
    });
  });
}
const OPTIONS: Record<string, OptionSpec> = {
  ...COMMAND_OPTIONS,
  repo: { type: "string" },
  issue: { type: "string" },
  timeout: { type: "string" },
  // Internal: a re-issued capped wait carries the remaining budget, which the floor applies to only on the first call.
  resumed: { type: "boolean", inline: "ignore" },
};

interface Options extends OutputOptions {
  repo: string;
  issue: number;
  pollIntervalMs: number;
  timeoutMs: number;
  resumed?: boolean;
}

interface Parsed extends OutputOptions {
  repo?: string;
  issue?: string;
  timeout?: string;
  resumed?: boolean;
}

export function parseWatchInitialCopilotPrCliArgs(argv: readonly string[]): Options {
  const parsed = parseCommandArgs<Parsed>(argv, OPTIONS, parseError, { positionalLabel: null, flagPattern: /^--/u });
  const { timeout, repo, issue, ...rest } = parsed;
  const options: Options = { help: false, pollIntervalMs: DEFAULT_POLL_INTERVAL_MS, timeoutMs: COPILOT_FIRST_DURABLE_WAIT_TIMEOUT_MS, ...rest, repo: repo?.trim() ?? "", issue: 0 };
  // The runner reads only `help` of a help call.
  if (parsed.help) return options;
  if (issue !== undefined) options.issue = parseIssueNumber(issue, parseError);
  if (repo === undefined || issue === undefined) {
    throw parseError("watch-initial-copilot-pr requires both --repo <owner/name> and --issue <number>");
  }
  try {
    parseRepoSlug(options.repo);
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  try {
    options.timeoutMs = resolveTimeoutMs({ timeout }) ?? options.timeoutMs;
    if (options.resumed) return options;
    if (options.timeoutMs !== 0 && options.timeoutMs < PERSISTENT_INTERNAL_WAIT_TIMEOUT_POLICY.minimumTimeoutMs) {
      throw new Error(`--timeout must be 0 or at least ${PERSISTENT_INTERNAL_WAIT_TIMEOUT_POLICY.minimumTimeoutMs / 1000} seconds for persistent waits`);
    }
    options.timeoutMs = options.timeoutMs === 0
      ? 0
      : enforcePersistentInternalWaitTimeout({
        timeoutMs: options.timeoutMs,
        contextLabel: "watch-initial-copilot-pr persistent wait",
      });
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  return options;
}
interface Seams {
  delayImpl?: (ms: number) => Promise<unknown>;
  nowMs?: () => number;
  detectInitialCopilotPrStateImpl?: typeof detectInitialCopilotPrState;
  watchCopilotRunUntilCompleteImpl?: typeof watchCopilotRunUntilComplete;
}

export async function watchInitialCopilotPr(
  options: Pick<Options, "repo" | "issue" | "pollIntervalMs" | "timeoutMs" | "resumed">,
  {
    env = process.env,
    ghCommand = "gh",
    delayImpl = delay,
    nowMs = () => Date.now(),
    detectInitialCopilotPrStateImpl = detectInitialCopilotPrState,
    watchCopilotRunUntilCompleteImpl = watchCopilotRunUntilComplete,
    capMs = Infinity,
  }: Seams & { env?: NodeJS.ProcessEnv; ghCommand?: string; capMs?: number } = {},
) {
  const effectiveTimeoutMs = options.timeoutMs === 0
    ? 0
    : Math.min(capMs, options.resumed ? options.timeoutMs : enforcePersistentInternalWaitTimeout({
      timeoutMs: options.timeoutMs,
      contextLabel: "watch-initial-copilot-pr persistent wait",
    }));
  const { repo, issue, pollIntervalMs } = options;
  const startMs = nowMs();
  let attempts = 0;
  while (true) {
    attempts += 1;
    const detection = await detectInitialCopilotPrStateImpl({ repo, issue }, { env, ghCommand });
    const elapsedMs = nowMs() - startMs;
    if (detection.state === LINKED_PR_STATE.LINKED_PR_READY_FOR_FOLLOWUP) {
      return {
        ok: true,
        status: "ready_for_followup",
        repo,
        issue,
        prNumber: detection.prNumber,
        prUrl: detection.prUrl,
        attempts,
        elapsedMs,
      };
    }
    if (detection.state === LINKED_PR_STATE.PRIOR_LINKED_PR_CLOSED_UNMERGED) {
      return {
        ok: true,
        status: "prior_linked_pr_closed_unmerged",
        repo,
        issue,
        prNumber: detection.prNumber,
        prUrl: detection.prUrl,
        attempts,
        elapsedMs,
      };
    }
    if (effectiveTimeoutMs === 0 || elapsedMs >= effectiveTimeoutMs) {
      return {
        ok: true,
        status: "timed_out",
        repo,
        issue,
        prNumber: detection.prNumber,
        prUrl: detection.prUrl,
        attempts,
        elapsedMs,
      };
    }
    if (
      detection.state === LINKED_PR_STATE.COPILOT_SESSION_ACTIVE
      && detection.sessionRunId !== null && Number.isInteger(detection.sessionRunId)
    ) {
      const watchResult = await watchCopilotRunUntilCompleteImpl(
        {
          repo,
          runId: detection.sessionRunId,
          timeoutMs: effectiveTimeoutMs - elapsedMs,
        },
        { env, ghCommand },
      );
      if (watchResult?.status === "timed_out") {
        return {
          ok: true,
          status: "timed_out",
          repo,
          issue,
          prNumber: detection.prNumber,
          prUrl: detection.prUrl,
          attempts,
          elapsedMs: nowMs() - startMs,
        };
      }
      continue;
    }
    const remaining = effectiveTimeoutMs - (nowMs() - startMs);
    if (remaining > 0) {
      await delayImpl(Math.min(pollIntervalMs, remaining));
    }
  }
}
async function watchInitial(options: Options & { argv: string[] }, { env, ghCommand, ...watchDeps }: CommandContext & Seams) {
  // GATE-EXEC-BOUNDED-WAIT-CAP: the persistent-wait policy floor applies to the first call's request; one call waits at most the cap.
  const { timeoutMs, remainingMs } = capWait(options.timeoutMs);
  const result = await watchInitialCopilotPr(options, { env, ghCommand, capMs: timeoutMs, ...watchDeps });
  if (result.status === "timed_out" && remainingMs > 0) {
    return { ...result, ...pendingFields({ remainingMs, command: scriptCommand(import.meta.url), argv: options.argv, carry: { "--resumed": true } }) };
  }
  return result;
}

const SHELL: CommandShell<Options & { argv: string[] }, Awaited<ReturnType<typeof watchInitial>>, Seams> = {
  usage: `${USAGE}\n`,
  parse: (argv) => ({ ...parseWatchInitialCopilotPrCliArgs(argv), argv }),
  operate: watchInitial,
  formatError: formatCliError,
  strictPaths: false,
};

async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { runCli };
