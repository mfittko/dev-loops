#!/usr/bin/env node
import process from "node:process";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parseCommandArgs, parsePrNumber } from "../_cli-primitives.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { resolveRunId as resolveEnvRunId } from "@dev-loops/core/loop/run-context";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import {
  assertRunnerOwnership,
  buildConflict,
  claimRunnerOwnership,
  handoffRunnerOwnership,
  loadRunnerCoordinationState,
  pinObservedClaim,
  releaseRunnerOwnership,
} from "./_pr-runner-coordination.mts";
import { describeRunnerLiveness, resolveStaleRunnerMaxAgeMs } from "./_stale-runner-detection.mts";
const USAGE = `Usage:
  pr-runner-coordination.mjs status --repo <owner/name> --pr <number>
  pr-runner-coordination.mjs claim --repo <owner/name> --pr <number> [--run-id <id>]
  pr-runner-coordination.mjs takeover --repo <owner/name> --pr <number> [--run-id <id>]
  pr-runner-coordination.mjs assert --repo <owner/name> --pr <number> [--run-id <id>] [--require-existing]
  pr-runner-coordination.mjs release --repo <owner/name> --pr <number> [--run-id <id>]
  pr-runner-coordination.mjs handoff --repo <owner/name> --pr <number> [--run-id <id>]
Durable one-runner-per-PR coordination helper.
If --run-id is omitted for claim/assert/release/takeover, the lane's run id is used:
verified native Codex identity on Codex; otherwise DEVLOOPS_RUN_ID, the Pi run id variable,
the linked worktree's .pi/dev-loop-run-context.json for a native Pi async descendant of the
session whose id the file holds, then the native Pi synthesis. Outside native Pi async contexts,
the file is the fallback after the carriers (never read in the main checkout).
The routed form is \`dev-loops loop runner-coordination <command> ...\`.
status reports stale (true|false) and staleReason for the active owner.
takeover refuses a live (non-stale) foreign owner.
handoff uses the verified runtime identity or the lane's run id when one exists (a
mismatching --run-id is ownership_lost). Without one, --run-id <the id used at claim> is the identity and
releases the claim only when it equals the active owner.
Output:
  stdout: { "ok": true, ... }
  stderr: { "ok": false, "error": "...", ... }
${JQ_OUTPUT_USAGE}
Exit codes:
  0  Success / clean stop-compatible result
  1  Argument error or coordination conflict`.trim();
const parseError = (message: string) => buildParseError(USAGE)(message);
type Target = { repo: string; pr: number };

/** `command`, `repo` and `pr` are set unless `help` is. */
interface Options extends OutputOptions, Target {
  command: string;
  runId?: string;
  requireExisting?: boolean;
}

interface Parsed extends OutputOptions {
  repo?: string;
  pr?: string;
  runId?: string;
  requireExisting?: boolean;
}

interface Result {
  ok: boolean;
}

interface Seams {
  cwd?: string;
}

// The coordination library has no types for its input objects, so each call names them here.
type Coordination<R = Promise<Result>> = (input: Record<string, unknown>) => R;
type Loaded = { filePath: string; state: { target: Target; activeRun: { runId: string } | null; exitSignals: unknown } | null };
const assertOwnership = assertRunnerOwnership as unknown as Coordination;
const claimOwnership = claimRunnerOwnership as unknown as Coordination;
const handoffOwnership = handoffRunnerOwnership as unknown as Coordination;
const releaseOwnership = releaseRunnerOwnership as unknown as Coordination;
const loadState = loadRunnerCoordinationState as unknown as Coordination<Promise<Loaded>>;
const conflict = buildConflict as unknown as Coordination<Result>;

const OPTIONS: Record<string, OptionSpec> = {
  ...COMMAND_OPTIONS,
  repo: { type: "string" },
  pr: { type: "string" },
  "run-id": { type: "string" },
  "require-existing": { type: "boolean", inline: "ignore" },
};
function parseCliArgs(argv: string[]): Options {
  const [command, ...args] = argv;
  // cast: a help call reads no other field.
  if (command === undefined || command === "--help" || command === "-h") return { help: true } as Options;
  const { repo, pr, runId, ...parsed } = parseCommandArgs<Parsed>(args, OPTIONS, parseError, { positionalLabel: null });
  if (parsed.help) return { help: true } as Options;
  const options = { requireExisting: false, ...parsed, command, repo: repo?.trim(), pr: pr === undefined ? undefined : parsePrNumber(pr, parseError), runId: runId?.trim() };
  const validCommands = new Set(["status", "claim", "takeover", "assert", "release", "handoff"]);
  if (!validCommands.has(options.command)) {
    throw parseError(`Unknown subcommand: ${options.command}`);
  }
  if (options.repo === undefined || options.pr === undefined) {
    throw parseError("pr-runner-coordination requires both --repo <owner/name> and --pr <number>");
  }
  try {
    parseRepoSlug(options.repo);
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  // cast: the check above sets repo and pr.
  return options as Options;
}
function resolveRunId(explicitRunId: string | undefined, env: NodeJS.ProcessEnv, cwd: string) {
  return typeof explicitRunId === "string" && explicitRunId.trim().length > 0
    ? explicitRunId.trim()
    : resolveEnvRunId(env, { cwd });
}
export async function runPrRunnerCoordination(options: Options, { env = process.env, cwd = process.cwd() }: { env?: NodeJS.ProcessEnv; cwd?: string } = {}): Promise<Result> {
  if (options.command === "status") {
    const { filePath, state } = await loadState({ repo: options.repo, pr: options.pr, cwd });
    const { stale, staleReason } = describeRunnerLiveness(state, { maxAgeMs: resolveStaleRunnerMaxAgeMs({}, env) });
    return {
      ok: true,
      command: "status",
      repo: options.repo.trim().toLowerCase(),
      pr: options.pr,
      filePath,
      state,
      stale,
      staleReason,
    } as Result;
  }
  if (options.command === "handoff") {
    return handoffOwnership({ repo: options.repo, pr: options.pr, runId: options.runId, env, cwd });
  }
  const runId = resolveRunId(options.runId, env, cwd);
  const maxAgeMs = resolveStaleRunnerMaxAgeMs({}, env);
  if (options.command === "claim") {
    return claimOwnership({ repo: options.repo, pr: options.pr, runId, mode: "claim", cwd, maxAgeMs });
  }
  if (options.command === "takeover") {
    // A missing run id is refused before the liveness pre-check, so the error does not depend on owner state.
    if (!runId) {
      return claimOwnership({ repo: options.repo, pr: options.pr, runId, mode: "takeover", cwd });
    }
    // Refuse a live non-stale foreign owner before any write (no history entry).
    const { state, filePath } = await loadState({ repo: options.repo, pr: options.pr, cwd });
    const active = state?.activeRun;
    const { stale, staleReason } = describeRunnerLiveness(state, { maxAgeMs });
    if (active && active.runId !== runId && !stale) {
      // `!`: an active run comes from a state.
      return conflict({
        error: "active_run_exists",
        repo: state!.target.repo,
        pr: state!.target.pr,
        runId,
        activeRun: active,
        filePath,
        exitSignals: state!.exitSignals,
        message: `Takeover refused: ${staleReason}. Wait for it or ask the operator.`,
      });
    }
    // No owner at the pre-read: claim mode refuses an owner that appears before the locked write.
    if (!active) {
      return claimOwnership({ repo: options.repo, pr: options.pr, runId, mode: "claim", cwd, maxAgeMs });
    }
    // The observed owner (foreign or own) is pinned (run id and generation; a missing timestamp pins as null)
    // so a heartbeat or a new claim before the locked write is not displaced.
    return claimOwnership({
      repo: options.repo,
      pr: options.pr,
      runId,
      mode: "takeover",
      cwd,
      maxAgeMs,
      ...pinObservedClaim(active),
    });
  }
  if (options.command === "assert") {
    return assertOwnership({
      repo: options.repo,
      pr: options.pr,
      runId,
      requireExisting: options.requireExisting,
      cwd,
      maxAgeMs,
    });
  }
  if (options.command === "release") {
    return releaseOwnership({ repo: options.repo, pr: options.pr, runId, cwd });
  }
  throw new Error(`Unhandled runner coordination command: ${options.command}`);
}
const formatError = (error: unknown) => formatCliError(error, { usage: USAGE });

const refusedResult = (error: unknown) => (error as { result?: Result }).result;

const SHELL: CommandShell<Options, Result, Seams> = {
  usage: `${USAGE}\n`,
  parse: parseCliArgs,
  operate: async (options, { env, cwd }) => {
    const result = await runPrRunnerCoordination(options, { env, cwd });
    // Without --jq or --silent, a refusal is the result line on stderr.
    if (!result.ok && options.jq === undefined && !options.silent) throw Object.assign(new Error("coordination refused"), { result });
    return result;
  },
  formatArgumentError: formatError,
  formatError: (error) => (refusedResult(error) ? JSON.stringify(refusedResult(error)) : formatError(error)),
  strictPaths: false,
};

export async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}
if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
