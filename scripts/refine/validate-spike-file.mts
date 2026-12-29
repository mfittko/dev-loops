#!/usr/bin/env node
import { readFile } from "node:fs/promises";

import {
  CHECKER_SHELL,
  DEFAULT_USAGE_SUFFIX,
  parseCheckerCliArgs,
  isDirectCliRun,
  type CheckResult,
  type CheckerOptions,
} from "./_refine-helpers.mts";
import { runCommandCli, type CommandIo, type CommandShell } from "../lib/jq-output.mts";
import { validateSpikeFile } from "./_spike-file-validator.mts";

const USAGE = `Usage:
  validate-spike-file.mjs --input <path> [--json]
Validate the base authoring sections of a spike artifact: Question, Approach, Findings, Recommendation.${"\n"}${DEFAULT_USAGE_SUFFIX}`;

const SHELL: CommandShell<CheckerOptions, CheckResult> = {
  ...CHECKER_SHELL,
  usage: `${USAGE}\n`,
  parse: (argv) => parseCheckerCliArgs(argv, USAGE, "validate-spike-file"),
  operate: async (options) => validateSpikeFile(await readFile(options.input, "utf8")),
};

export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
