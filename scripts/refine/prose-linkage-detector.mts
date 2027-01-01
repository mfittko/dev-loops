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
import { runProseLinkageDetector } from "./_prose-linkage.mts";

const USAGE = `Usage:
  prose-linkage-detector.mjs --input <path> [--json]
Fail when issue bodies use prose linkage (` + "`Child of #`, `Parent: #`, `Depends on: #`, `sub-issue of #`" + `)
instead of GitHub sub-issue API links, or duplicate a child checklist (duplicate_child_checklist).${"\n"}${DEFAULT_USAGE_SUFFIX}`;

const SHELL: CommandShell<CheckerOptions, CheckResult> = {
  ...CHECKER_SHELL,
  usage: `${USAGE}\n`,
  parse: (argv) => parseCheckerCliArgs(argv, USAGE, "prose-linkage-detector"),
  operate: async (options) => runProseLinkageDetector(await loadTreeFromInput(options.input)),
};

export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
