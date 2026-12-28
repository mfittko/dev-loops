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
import { runScopeBoundaryCrossChecker } from "./_scope-boundary.mts";

const USAGE = `Usage:
  scope-boundary-cross-checker.mjs --input <path> [--json]
Cross-check sibling scopes and non-goal handoffs to detect scope gaps and duplicate ownership.${"\n"}${DEFAULT_USAGE_SUFFIX}`;

const SHELL: CommandShell<CheckerOptions, CheckResult> = {
  ...CHECKER_SHELL,
  usage: `${USAGE}\n`,
  parse: (argv) => parseCheckerCliArgs(argv, USAGE, "scope-boundary-cross-checker"),
  operate: async (options) => runScopeBoundaryCrossChecker(await loadTreeFromInput(options.input)),
};

export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
