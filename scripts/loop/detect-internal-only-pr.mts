#!/usr/bin/env node
import { detectInternalOnly } from "./_internal-only.mts";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parseCommandArgs, parsePrNumber } from "../_cli-primitives.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";

interface Options extends OutputOptions {
  repo?: string;
  pr?: number | string;
}

/** The repository and PR number that the parser requires. */
interface Target {
  repo: string;
  pr: number;
}

const USAGE = `Usage: detect-internal-only-pr.mjs --repo <owner/name> --pr <number>
Detect whether a PR only touches internal tooling files (scripts, docs, tests, config)
and should suppress external Copilot review. The patterns come from internalPathPatterns
in the loaded dev-loop config (.devloops over the shipped defaults).

Required:
  --repo <owner/name>   Repository slug (e.g. owner/repo)
  --pr <number>         Pull request number
Output (stdout, JSON):
  { "ok": true, "internalOnly": true|false, "files": ["path1", "path2", ...],
    "reason": "...", "repo": "...", "pr": N }
${JQ_OUTPUT_USAGE}
Exit codes:
  0  Success
  1  Argument error or gh failure
  2  Invalid --jq filter`.trim();

const OPTIONS: Record<string, OptionSpec> = { ...COMMAND_OPTIONS, repo: { type: "string" }, pr: { type: "string" } };

export function parseCliArgs(argv: string[]): Options {
  const parseError = buildParseError(USAGE);
  const options = parseCommandArgs<Options>(argv, OPTIONS, parseError, { positionalLabel: null });
  if (options.help) return options;
  if (options.repo !== undefined) options.repo = options.repo.trim();
  if (options.pr !== undefined) options.pr = parsePrNumber(String(options.pr), parseError);
  if (options.repo === undefined || options.pr === undefined) {
    throw parseError("detect-internal-only-pr requires both --repo <owner/name> and --pr <number>");
  }
  try {
    parseRepoSlug(options.repo);
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  return options;
}

const SHELL: CommandShell<Options, unknown> = {
  usage: `${USAGE}\n`,
  parse: parseCliArgs,
  // cast: the parser refuses a call without a repository and a PR number.
  operate: (options, { env, ghCommand }) => detectInternalOnly(options as Target, { env, ghCommand }),
  formatError: formatCliError,
  strictPaths: false,
};

export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
