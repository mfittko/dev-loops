#!/usr/bin/env node
import { setTimeout as delay } from "node:timers/promises";
import { takeGhSlot } from "@dev-loops/core/github/gh-throttle";
import { withSecondaryLimitBackoff } from "@dev-loops/core/github/gh";
import { parseArgs } from "node:util";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mjs";
import { parseIssueNumber, requireTokenValue } from "../_cli-primitives.mjs";
import { spawnRecorded } from "@dev-loops/core/github/gh-call-log";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken } from "../lib/jq-output.mjs";
import { detectInitialCopilotPrState, LINKED_PR_STATE } from "./detect-initial-copilot-pr-state.mjs";
import { WAIT_CAP_MS, capWait, pendingFields, resolveTimeoutMs, scriptCommand } from "../lib/timeout-flag.mjs";
import { enforcePersistentInternalWaitTimeout, PERSISTENT_INTERNAL_WAIT_TIMEOUT_POLICY } from "@dev-loops/core/loop/timeout-policy";
import {
  DEFAULT_POLL_INTERVAL_MS,
  COPILOT_FIRST_DURABLE_WAIT_TIMEOUT_MS,
} from "@dev-loops/core/loop/policy-constants";
const REMOVED_FLAGS = new Set([
  "--poll-interval-ms",
]);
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
const parseError = buildParseError(USAGE);
function rejectRemovedFlag(token) {
  throw parseError(
    `${token} has been removed. The poll interval is a centralized policy constant. Omit the flag.`,
  );
}
export async function watchCopilotRunUntilComplete(
  { repo, runId, timeoutMs = null },
  { env = process.env, ghCommand = "gh", spawn: spawnImpl = spawnWatch, now = Date.now, sleep } = {},
) {
  // One deadline for all attempts: a retry after the backoff gets the remaining budget, never a fresh timeoutMs.
  const deadline = Number.isInteger(timeoutMs) && timeoutMs >= 0 ? now() + timeoutMs : null;
  let attempts = 0;
  let first = null;
  const attempt = async () => {
    attempts += 1;
    const remaining = deadline === null ? timeoutMs : deadline - now();
    // Budget spent during the backoff: replay the first settled outcome unchanged (a thrown error or a resolved failed result), so a transport failure is never reported as RATE_LIMITED or as success.
    if (attempts > 1 && deadline !== null && remaining <= 0) {
      if ("error" in first) throw first.error;
      return first.value;
    }
    if (ghCommand === "gh") await takeGhSlot({ env });
    try {
      const value = await spawnImpl({ repo, runId, timeoutMs: remaining }, { env, ghCommand });
      if (attempts === 1) first = { value };
      return value;
    } catch (error) {
      if (attempts === 1) first = { error };
      throw error;
    }
  };
  return ghCommand === "gh" ? withSecondaryLimitBackoff(attempt, { sleep }) : attempt();
}
// The one bounded `gh run watch` child. A spawn error rejects after `close`; the spawn is synchronous with the call.
export function spawnWatch(
  { repo, runId, timeoutMs },
  {
    env,
    ghCommand,
    spawnImpl = spawnRecorded,
    setTimeoutImpl = setTimeout,
    clearTimeoutImpl = clearTimeout,
  },
) {
  return new Promise((resolve, reject) => {
    const child = spawnImpl(
      ghCommand,
      ["run", "watch", String(runId), "--repo", repo],
      { env, stdio: ["ignore", "ignore", "pipe"] },
    );
    let stderr = "";
    let timedOut = false;
    let spawnError = null;
    let timeoutId = null;
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    if (Number.isInteger(timeoutMs) && timeoutMs >= 0) {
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
export function parseWatchInitialCopilotPrCliArgs(argv) {
  const options = {
    help: false,
    repo: undefined,
    issue: undefined,
    pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
    timeoutMs: COPILOT_FIRST_DURABLE_WAIT_TIMEOUT_MS,
  };
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      repo: { type: "string" },
      issue: { type: "string" },
      timeout: { type: "string" },
      resumed: { type: "boolean" },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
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
    if (REMOVED_FLAGS.has(token.rawName)) {
      rejectRemovedFlag(token.rawName);
    }
    if (token.name === "repo") {
      options.repo = requireTokenValue(token, parseError).trim();
      continue;
    }
    if (token.name === "issue") {
      options.issue = parseIssueNumber(requireTokenValue(token, parseError), parseError);
      continue;
    }
    if (token.name === "timeout") {
      rawTimeout.timeout = requireTokenValue(token, parseError);
      continue;
    }
    if (token.name === "resumed") {
      // Internal: a re-issued capped wait carries the remaining budget, which the floor applies to only on the first call.
      options.resumed = true;
      continue;
    }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    throw parseError(`Unknown argument: ${token.rawName}`);
  }
  if (options.repo === undefined || options.issue === undefined) {
    throw parseError("watch-initial-copilot-pr requires both --repo <owner/name> and --issue <number>");
  }
  try {
    parseRepoSlug(options.repo);
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  try {
    options.timeoutMs = resolveTimeoutMs(rawTimeout) ?? options.timeoutMs;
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
export async function watchInitialCopilotPr(
  options,
  {
    env = process.env,
    ghCommand = "gh",
    delayImpl = delay,
    nowMs = () => Date.now(),
    detectInitialCopilotPrStateImpl = detectInitialCopilotPrState,
    watchCopilotRunUntilCompleteImpl = watchCopilotRunUntilComplete,
    capMs = Infinity,
  } = {},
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
      && Number.isInteger(detection.sessionRunId)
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
export async function runCli(
  argv = process.argv.slice(2),
  { stdout = process.stdout, stderr = process.stderr, env = process.env, ghCommand = "gh", ...watchDeps } = {},
) {
  const options = parseWatchInitialCopilotPrCliArgs(argv);
  if (options.help) {
    stdout.write(`${USAGE}\n`);
    return;
  }
  // GATE-EXEC-BOUNDED-WAIT-CAP: the persistent-wait policy floor applies to the first call's request; one call waits at most the cap.
  const { timeoutMs, remainingMs } = capWait(options.timeoutMs);
  let result = await watchInitialCopilotPr(options, { env, ghCommand, capMs: timeoutMs, ...watchDeps });
  if (result.status === "timed_out" && remainingMs > 0) {
    result = { ...result, ...pendingFields({ remainingMs, command: scriptCommand(import.meta.url), argv, carry: { "--resumed": true } }) };
  }
  process.exitCode = emitResult(result, { jq: options.jq, silent: options.silent, fields: options.fields, stdout, stderr });
}
if (isDirectCliRun(import.meta.url)) {
  runCli().catch((error) => {
    process.stderr.write(`${formatCliError(error)}\n`);
    process.exitCode = 1;
  });
}
