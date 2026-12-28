#!/usr/bin/env node
import { readFile } from "node:fs/promises";

import {
  CHECKER_SHELL,
  DEFAULT_USAGE_SUFFIX,
  checkBaseSections,
  parseCheckerCliArgs,
  isDirectCliRun,
  type CheckResult,
  type CheckerOptions,
} from "./_refine-helpers.mts";
import { runCommandCli, type CommandIo, type CommandShell } from "../lib/jq-output.mts";

const USAGE = `Usage:
  validate-plan-file.mjs --input <path> [--json]
Validate the base authoring sections of a phase-doc-format plan file: Status, Objective, In scope, Explicit non-goals.${"\n"}${DEFAULT_USAGE_SUFFIX}`;

/**
 * Base authoring sections a phase doc carries before refinement adds AC/DoD.
 * Heading → distinct missing_* error code.
 */
const SECTION_CODES = {
  Status: "missing_status",
  Objective: "missing_objective",
  "In scope": "missing_in_scope",
  "Explicit non-goals": "missing_explicit_non_goals",
};

/**
 * Pure validator. Reports whether a plan file (phase-doc format) carries every
 * base authoring section with a non-empty body. An absent or empty-body section
 * is reported under that section's distinct missing_* code. No side effects.
 *
 * @param {string} markdownText
 * @returns {{ checker: "validate-plan-file", ok: boolean, errors: { code: string, message: string }[] }}
 */
export function validatePlanFile(markdownText: string) {
  // checkBaseSections reports each absent/empty section under its distinct
  // missing_* code; an empty-body section is malformed here too.
  return checkBaseSections(markdownText, "validate-plan-file", SECTION_CODES);
}

const SHELL: CommandShell<CheckerOptions, CheckResult> = {
  ...CHECKER_SHELL,
  usage: `${USAGE}\n`,
  parse: (argv) => parseCheckerCliArgs(argv, USAGE, "validate-plan-file"),
  operate: async (options) => validatePlanFile(await readFile(options.input, "utf8")),
};

export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
