#!/usr/bin/env node
import path from "node:path";
import { parseCommandArgs } from "../_cli-primitives.mts";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { summarizeGhCallLog } from "@dev-loops/core/github/gh-call-log";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";

const USAGE = `Usage:
  dev-loops loop gh-calls [--log <path>]
Read-only summary of the shared gh call log: calls per script, per PR and per
minute, the GraphQL share and the rate-limit refusals. Prints JSON.
Optional:
  --log <path>  Log file; a relative path resolves against the current directory
                (default: <main checkout>/tmp/gh-calls.jsonl)
  --help, -h    Show this help
Environment:
  DEVLOOPS_GH_CALL_LOG  Absolute path that replaces the default log file for the
                recorders; a blank or relative value is ignored. The --log flag
                takes precedence over it when this command reads the log.

${JQ_OUTPUT_USAGE}

Exit codes:
  0  Success
  1  Argument error or runtime failure`.trim();

const parseError = (message: string) => buildParseError(USAGE)(message);

interface Options extends OutputOptions {
  log?: string;
}

const OPTIONS: Record<string, OptionSpec> = { ...COMMAND_OPTIONS, log: { type: "string" } };

function parse(argv: string[]) {
  const options = parseCommandArgs<Options>(argv, OPTIONS, parseError, { positionalLabel: null });
  if (!options.help && options.log !== undefined && options.log.trim() === "") throw parseError("--log requires a non-empty path");
  return options;
}

const SHELL: CommandShell<Options, object> = {
  usage: `${USAGE}\n`,
  parse,
  operate: ({ log }) => ({ ok: true, ...summarizeGhCallLog(log === undefined ? undefined : path.resolve(log.trim())) }),
  formatError: formatCliError,
  strictPaths: false,
};

export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
