#!/usr/bin/env node
import { parseCommandArgs, parsePrNumber } from "../_cli-primitives.mts";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { inspectRun } from "./_inspect-run.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import { loadCommentTrustConfigOrExit } from "../github/_comment-trust-config.mts";
const USAGE = `Usage: inspect-run.mjs --repo <owner/name> --pr <number>
Read-only run inspection for the Copilot PR outer-loop family.
Produces a single JSON snapshot describing the current state of one
explicitly targeted run without attaching to a live worker process or
rewriting any local artifacts.
Required:
  --repo <owner/name>                   Repository slug (e.g. owner/repo)
  --pr <number>                         Pull request number
Optional:
  --steering-state-file <path>          Path to a durable steering state JSON
                                        file (as written by steer-loop.mjs).
                                        When absent, steering is reported as
                                        unavailable (no_steering_locator).
Test / snapshot-mode flags:
  --copilot-input <path>                Pre-built copilot snapshot JSON
                                        (skips live copilot detection)
  --reviewer-input <path>               Pre-built reviewer snapshot JSON
                                        (skips live reviewer detection)
Output (stdout, JSON):
  Always-present fields:
    ok, schemaVersion, target, inspectedAt, activeStateFamily,
    outerState, outerAction, activeFamilyState, statusClass, needsAttention,
    sourceMode, trust, evidence, markers, loopIterations
  Best-effort fields:
    allowedTransitions (when authoritative outerState is available),
    layers (copilot, reviewer, steering drill-down)
statusClass values:
  active    Orchestrator needs to re-enter an inner loop
  waiting   Orchestrator is waiting on an external event
  blocked   Orchestrator is stopped and requires attention
  done      PR is merged or closed; loop complete
  unknown   Cannot determine state from available evidence
sourceMode values:
  live-detector-backed   All facts from live detectors (authoritative)
  checkpoint-only        Checkpoint drill-down only; top-level state stays unknown
  partial                Degraded mode. Mixed live + checkpoint fallback keeps top-level
                         state unknown; complete current-state input supplied by the
                         caller (including mixed live + input coverage) can still derive
                         a top-level state.
  unavailable            No usable evidence available
Error output (stderr, JSON):
  Argument/usage errors:
    { "ok": false, "error": "...", "usage": "..." }
  Runtime failures:
    { "ok": false, "error": "..." }
${JQ_OUTPUT_USAGE}
Exit codes:
  0  Success
  1  Argument error or unexpected runtime failure
  2  Invalid --jq filter
  3  Comment trust config refused (stderr JSON with a state field)`.trim();
const parseError = (message: string) => buildParseError(USAGE)(message);

interface Parsed extends OutputOptions {
  repo?: string;
  pr?: string;
  steeringStateFile?: string;
  copilotInput?: string;
  reviewerInput?: string;
}

interface Options extends OutputOptions {
  help: boolean;
  repo?: string;
  pr?: number;
  steeringStateFile?: string;
  copilotInputPath?: string;
  reviewerInputPath?: string;
}

const OPTIONS: Record<string, OptionSpec> = {
  ...COMMAND_OPTIONS,
  repo: { type: "string" },
  pr: { type: "string" },
  "steering-state-file": { type: "string" },
  "copilot-input": { type: "string" },
  "reviewer-input": { type: "string" },
};

export function parseInspectRunCliArgs(argv: string[]): Options {
  const { repo, pr, copilotInput, reviewerInput, ...parsed } = parseCommandArgs<Parsed>(argv, OPTIONS, parseError, { positionalLabel: null });
  const options = {
    help: false,
    ...parsed,
    repo: repo?.trim(),
    pr: pr === undefined ? undefined : parsePrNumber(pr, parseError),
    copilotInputPath: copilotInput,
    reviewerInputPath: reviewerInput,
  };
  if (!options.help) {
    if (options.repo === undefined || options.pr === undefined) {
      throw parseError("inspect-run requires both --repo <owner/name> and --pr <number>");
    }
    try {
      parseRepoSlug(options.repo);
    } catch (error) {
      throw parseError(error instanceof Error ? error.message : String(error));
    }
  }
  return options;
}
const SHELL: CommandShell<Options, object> = {
  usage: `${USAGE}\n`,
  parse: parseInspectRunCliArgs,
  // The parser requires both outside `--help`.
  operate: (options, { env, ghCommand }) => inspectRun({ ...options, repo: options.repo!, pr: options.pr! }, { env, ghCommand }),
  loadTrust: () => loadCommentTrustConfigOrExit(undefined),
  formatError: formatCliError,
  strictPaths: false,
};

export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}
if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
