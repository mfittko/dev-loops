#!/usr/bin/env node
/**
 * run-queue.mjs — `queue run`: a public command without an effect.
 *
 * Usage:
 *   dev-loops queue run --repo <owner/name> [--merge-authorized] [--parallel [--max-parallel <n>]] [--redispatch-max-retries <n>]
 *
 * No orchestrator is wired in, so the command checks its options and prints a
 * constant no-op result. It reads no board and writes no file.
 */

import { parsePositiveInteger } from "@dev-loops/core/cli/primitives";
import { parseCommandArgs } from "../_cli-primitives.mts";
import { formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import { runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";

const USAGE = `Usage:
  dev-loops queue run --repo <owner/name> [--merge-authorized] [--parallel [--max-parallel <n>]] [--redispatch-max-retries <n>]

Has no effect: no orchestrator is wired in. It reads no board, writes no file and prints a no-op result.
The options besides --repo are checked and ignored.
Exit codes: 0 success, 1 wrong option`.trim();

const RESULT = {
  ok: true,
  noop: true,
  reason: "no-orchestrator",
  message: "queue run has no effect: no orchestrator is wired in. It reads no board and writes no file.",
  results: [],
};

interface Options extends OutputOptions {
  repo?: string;
  redispatchMaxRetries?: string;
  maxParallel?: string;
}

const OPTIONS: Record<string, OptionSpec> = {
  help: { type: "boolean", short: "h", inline: "refuse" },
  repo: { type: "string" },
  "merge-authorized": { type: "boolean", inline: "refuse" },
  parallel: { type: "boolean", inline: "refuse" },
  "redispatch-max-retries": { type: "string" },
  "max-parallel": { type: "string" },
};

const REPO_REQUIRED = "Error: --repo <owner/name> is required";

function parse(argv: string[]) {
  const options = parseCommandArgs<Options>(argv, OPTIONS, null, { positionalLabel: null });
  if (options.help) return options;
  if (options.redispatchMaxRetries !== undefined) parsePositiveInteger(options.redispatchMaxRetries, "--redispatch-max-retries");
  if (options.maxParallel !== undefined) parsePositiveInteger(options.maxParallel, "--max-parallel");
  if (!options.repo) throw new Error(REPO_REQUIRED);
  return options;
}

const SHELL: CommandShell<Options, typeof RESULT> = {
  usage: `${USAGE}\n`,
  parse,
  // The missing --repo has its own plain-text line.
  formatArgumentError: (error) => (error instanceof Error && error.message === REPO_REQUIRED ? REPO_REQUIRED : formatCliError(error)),
  operate: () => RESULT,
  render: (result) => `${JSON.stringify(result, null, 2)}\n`,
};

export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
