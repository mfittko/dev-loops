#!/usr/bin/env node
import {
  CHECKER_SHELL,
  DEFAULT_USAGE_SUFFIX,
  loadTreeFromInput,
  parseCheckerCliArgs,
  isDirectCliRun,
  type CheckResult,
  type CheckerOptions,
} from "./_refine-helpers.mts";
import { runCommandCli, type CommandIo, type CommandShell } from "../lib/jq-output.mts";
import { MAX_DEPTH, runTreeIntegrityValidator } from "./_tree-integrity.mts";

const USAGE = `Usage:
  tree-integrity-validator.mjs --input <path> [--json]
Validate sub-issue tree integrity: parent links, orphaned issues, cycles, and depth <= ${MAX_DEPTH}.${"\n"}${DEFAULT_USAGE_SUFFIX}`;

const SHELL: CommandShell<CheckerOptions, CheckResult> = {
  ...CHECKER_SHELL,
  usage: `${USAGE}\n`,
  parse: (argv) => parseCheckerCliArgs(argv, USAGE, "tree-integrity-validator"),
  operate: async (options) => runTreeIntegrityValidator(await loadTreeFromInput(options.input)),
};

export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
