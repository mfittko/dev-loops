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
  validate-spike-file.mjs --input <path> [--json]
Validate the base authoring sections of a spike artifact: Question, Approach, Findings, Recommendation.${"\n"}${DEFAULT_USAGE_SUFFIX}`;

/**
 * Base authoring sections a spike artifact carries.
 * Heading → distinct missing_* error code.
 */
const SECTION_CODES = {
  Question: "missing_question",
  Approach: "missing_approach",
  Findings: "missing_findings",
  Recommendation: "missing_recommendation",
};

export const SPIKE_FILE_BASE_SECTIONS = Object.keys(SECTION_CODES);

/**
 * Recommendation is the exit-marker section: present + non-empty means the
 * spike has reached a recommendation and is ready for a discard/graduate exit
 * decision. The exploration scaffold (Question/Approach/Findings) is what an
 * in-progress spike must carry for `--spike` entry. (Mirrors the plan-file
 * base-vs-refinement-section split.)
 */
export const SPIKE_FILE_EXIT_MARKER_SECTION = "Recommendation";
// Literals: a command may not call code at the top level.
export const SPIKE_FILE_EXPLORATION_SECTIONS = ["Question", "Approach", "Findings"];

const EXPLORATION_SECTION_CODES = {
  Question: SECTION_CODES.Question,
  Approach: SECTION_CODES.Approach,
  Findings: SECTION_CODES.Findings,
};

/**
 * Pure validator. Reports whether a spike artifact carries every base authoring
 * section with a non-empty body. An absent or empty-body section is reported
 * under that section's distinct missing_* code. No side effects.
 *
 * @param {string} markdownText
 * @returns {{ checker: "validate-spike-file", ok: boolean, errors: { code: string, message: string }[] }}
 */
export function validateSpikeFile(markdownText: string) {
  return checkBaseSections(markdownText, "validate-spike-file", SECTION_CODES);
}

/**
 * Entry-gate validator for `--spike`: a spike is startable as soon as it carries
 * the exploration scaffold (Question/Approach/Findings) with non-empty bodies;
 * the Recommendation is filled in DURING the spike, not required to begin one.
 *
 * @param {string} markdownText
 * @returns {{ checker: "validate-spike-file", ok: boolean, errors: { code: string, message: string }[] }}
 */
export function validateSpikeExplorationSections(markdownText: string) {
  return checkBaseSections(markdownText, "validate-spike-file", EXPLORATION_SECTION_CODES);
}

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
