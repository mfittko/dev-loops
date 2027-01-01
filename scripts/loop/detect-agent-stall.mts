#!/usr/bin/env node
/**
 * Agent-level stall probe.
 *
 * Detects whether a dev-loop child (subagent) has stalled — no turn progress
 * for N minutes with no pending supervisor request — while NOT falsely bailing
 * a sanctioned long watch (an active tool call that heartbeats its runner
 * claim). Emits a structured verdict plus a recovery brief for a fresh-context
 * dispatch.
 *
 * Signal sources (all optional where stated):
 *   - Turn progress: the async run's `status.json` `lastActivityAt` /
 *     `lastUpdate`, or the session `session.jsonl` file mtime.
 *   - Sanctioned-watch heartbeat: runner-coordination `activeRun.updatedAt`
 *     (only sanctioned long waits refresh that claim).
 *   - Pending request: explicit `--pending-request` flag or a marker file.
 *
 * Verdict statuses: stalled | not_stalled | no_evidence.
 */
import { stat } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import {
  detectAgentStall,
  resolveAgentStallThresholdMs,
  buildAgentStallRecoveryBrief,
  AGENT_STALL_REASON,
  DEFAULT_AGENT_STALL_THRESHOLD_MS,
} from "@dev-loops/core/loop/agent-stall";
import { loadSettingsForReport, resolveWorkflowConfig } from "@dev-loops/core/config";
import { buildParseError, isDirectCliRun } from "../_core-helpers.mts";
import { parseCommandArgs } from "../_cli-primitives.mts";
import { resolveRepoRoot } from "./_repo-root-resolver.mts";
import { loadRunnerCoordinationState } from "./_pr-runner-coordination.mts";

const USAGE = `Usage: detect-agent-stall.mjs --repo <owner/name> [--pr <n>] [--status <path> | --session <path>] [--threshold-min <n>] [--pending-request]
Detect whether a dev-loop child has stalled (no turn progress for N minutes, no pending request).
Required:
  --repo <owner/name>   Repository slug (owner/name)
Optional:
  --pr <n>              PR number; enables the sanctioned-watch heartbeat read
                        from runner-coordination state.
  --status <path>       Path to the async run status.json (turn-progress signal).
  --session <path>      Path to a session.jsonl (mtime used as turn signal when --status absent).
  --threshold-min <n>   No-turn-progress window in minutes (default 5).
  --pending-request     Mark the child as blocked on a pending supervisor request (never a stall).
  --pending-marker <path>  Path to a file whose existence marks a pending request.
  --run-id <id>         Async run id (included in the recovery brief).
  --cwd <path>          Worktree directory (included in the recovery brief).
  --last-action <text>  Last known action (included in the recovery brief).
  --help, -h            Show this help.

${JQ_OUTPUT_USAGE}

Exit codes:
  0   Success
  1   Error
  2   Invalid --jq filter
`;
const parseError = (message: string) => ({ ok: false, error: message, usage: USAGE });

interface Options extends OutputOptions {
  repo?: string;
  pr?: string;
  status?: string;
  session?: string;
  thresholdMin?: string;
  pendingRequest?: boolean;
  pendingMarker?: string;
  runId?: string;
  cwd?: string;
  lastAction?: string;
}

const OPTIONS: Record<string, OptionSpec> = {
  ...COMMAND_OPTIONS,
  repo: { type: "string" },
  pr: { type: "string" },
  status: { type: "string" },
  session: { type: "string" },
  "threshold-min": { type: "string" },
  // An inline value such as `=false` still marks the request as pending.
  "pending-request": { type: "boolean", inline: "ignore" },
  "pending-marker": { type: "string" },
  "run-id": { type: "string" },
  cwd: { type: "string" },
  "last-action": { type: "string" },
};

function parseCliArgs(argv: string[]): Options {
  return parseCommandArgs<Options>(argv, OPTIONS, buildParseError(USAGE), { positionalLabel: null });
}

function coercePositiveInt(text: string | null | undefined) {
  if (text === null || text === undefined) return null;
  const n = Number(text);
  return Number.isInteger(n) && n > 0 ? n : null;
}

async function readStatusTimestamp(statusPath: string | undefined) {
  if (!statusPath) return null;
  const { readFile } = await import("node:fs/promises");
  let raw;
  try {
    raw = await readFile(statusPath, "utf8");
  } catch {
    return null;
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  const candidate = Array.isArray(data)
    ? null
    : [data.lastActivityAt, data.lastUpdate, data.endedAt, data.startedAt]
      .find((v) => typeof v === "number" || (typeof v === "string" && v.trim().length > 0));
  if (candidate === undefined || candidate === null) return null;
  const ms = typeof candidate === "number" ? candidate : Date.parse(candidate);
  return Number.isFinite(ms) ? ms : null;
}

async function readSessionMtime(sessionPath: string | undefined) {
  if (!sessionPath) return null;
  try {
    const s = await stat(sessionPath);
    return Math.floor(s.mtimeMs);
  } catch {
    return null;
  }
}

async function runDetectAgentStall(options: Options) {
  const {
    repo,
    pr = null,
    status: statusPath,
    session: sessionPath,
    thresholdMin,
    pendingRequest,
    pendingMarker,
    runId = null,
    cwd = null,
    lastAction = null,
  } = options;

  if (!repo || typeof repo !== "string") {
    return parseError("detect-agent-stall requires a non-empty repo slug");
  }
  const prNumber = pr === null ? null : coercePositiveInt(pr);
  if (pr !== null && prNumber === null) {
    return parseError(`Invalid PR number: ${JSON.stringify(pr)}`);
  }

  // Consume the workflow.stallDetection config surface: resolve
  // enabled + thresholdMinutes from the repo .devloops so a repo may disable
  // auto-bail (enabled: false -> never report a stall) or tune the window
  // without re-hardcoding. Falls back to built-in defaults when no config
  // exists; an explicit --threshold-min still overrides the configured window.
  let stallEnabled = true;
  let configuredThresholdMs = null;
  try {
    // Report read: a stall must be detected while settings are broken.
    const { config } = await loadSettingsForReport({ repoRoot: resolveRepoRoot(process.cwd()) });
    // cast: this key resolves to the stall settings and to no other member of the union.
    const stallDetection = resolveWorkflowConfig(config, "stallDetection") as { enabled: boolean; thresholdMinutes: number };
    stallEnabled = stallDetection.enabled !== false;
    configuredThresholdMs = resolveAgentStallThresholdMs(stallDetection.thresholdMinutes);
  } catch {
    // config load never throws for config problems; keep defaults on any error.
  }
  const explicitThreshold = coercePositiveInt(thresholdMin);
  const effectiveConfigThresholdMs =
    explicitThreshold !== null ? resolveAgentStallThresholdMs(explicitThreshold) : configuredThresholdMs;
  const thresholdMs = effectiveConfigThresholdMs ?? DEFAULT_AGENT_STALL_THRESHOLD_MS;
  const nowMs = Date.now();

  let pending = Boolean(pendingRequest);
  if (!pending && pendingMarker) {
    try {
      const { access } = await import("node:fs/promises");
      await access(pendingMarker);
      pending = true;
    } catch {
      pending = false;
    }
  }

  const turnMs = (await readStatusTimestamp(statusPath)) ?? (await readSessionMtime(sessionPath));

  // Sanctioned-watch heartbeat: runner-coordination activeRun.updatedAt.
  let watchMs = null;
  if (prNumber !== null) {
    // cast: the reader is untyped; its defaults alone do not name repo and pr.
    const target = { repo, pr: prNumber, cwd: process.cwd() } as Parameters<typeof loadRunnerCoordinationState>[0];
    const loaded = await loadRunnerCoordinationState(target).catch(() => null);
    const updated = loaded?.state?.activeRun?.updatedAt;
    if (typeof updated === "string" && updated.trim().length > 0) {
      const ms = Date.parse(updated);
      if (Number.isFinite(ms)) watchMs = ms;
    }
  }

  const verdict = detectAgentStall({
    lastActivityAt: turnMs,
    sanctionedWatchAt: watchMs,
    pendingRequest: pending,
    now: nowMs,
    thresholdMs,
  });

  // workflow.stallDetection.enabled:false (or unset -> default true) disables
  // auto-bail: never report a stall, record a distinct disabled reason.
  const effectVerdict = !stallEnabled
    ? { ...verdict, status: "not_stalled", stalled: false, reason: AGENT_STALL_REASON.DISABLED }
    : verdict;

  const brief = buildAgentStallRecoveryBrief({
    runId,
    cwd,
    lastAction,
    reason: effectVerdict.reason,
  });

  return {
    ok: true,
    repo,
    pr: prNumber,
    checkedAt: new Date(nowMs).toISOString(),
    status: effectVerdict.status,
    stalled: effectVerdict.stalled,
    reason: effectVerdict.reason,
    thresholdMs: effectVerdict.thresholdMs,
    thresholdMinutes: Math.floor(effectVerdict.thresholdMs / 60000),
    turnAgeMs: effectVerdict.turnAgeMs,
    watchAgeMs: effectVerdict.watchAgeMs,
    pendingRequest: pending,
    sources: {
      turnSignal: turnMs !== null ? new Date(turnMs).toISOString() : null,
      watchHeartbeat: watchMs !== null ? new Date(watchMs).toISOString() : null,
    },
    recoveryBrief: brief.brief,
  };
}

const SHELL: CommandShell<Options, unknown> = {
  usage: USAGE,
  parse: parseCliArgs,
  // A failed probe is a result on stdout, and not a line on stderr.
  operate: (options) => runDetectAgentStall(options).catch((error) => parseError(error instanceof Error ? error.message : String(error))),
  strictPaths: false,
};

async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { runCli };
