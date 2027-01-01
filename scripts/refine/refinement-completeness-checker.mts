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
import { runRefinementCompletenessChecker } from "./_refinement-completeness.mts";

const USAGE = `Usage:
  refinement-completeness-checker.mjs --input <path> [--json]
Validate required refinement artifacts (#1951): the AC / DoD mapping matrix (a valid semantic table), an explicit Non-goals section, and scope-boundary ownership prose (missing_scope_boundary). Interactive issue-side Acceptance criteria / Definition of done checklists are not required — the matrix is the authoritative AC→DoD artifact.${"\n"}${DEFAULT_USAGE_SUFFIX}`;

const SHELL: CommandShell<CheckerOptions, CheckResult> = {
  ...CHECKER_SHELL,
  usage: `${USAGE}\n`,
  parse: (argv) => parseCheckerCliArgs(argv, USAGE, "refinement-completeness-checker"),
  operate: async (options) => runRefinementCompletenessChecker(await loadTreeFromInput(options.input)),
};

export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
