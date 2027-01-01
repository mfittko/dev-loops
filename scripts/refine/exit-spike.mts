#!/usr/bin/env node
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { buildParseError } from "../_core-helpers.mts";
import { parseCommandArgs } from "../_cli-primitives.mts";
import { ACTION_SHELL, REFINE_OPTIONS, extractSection, isDirectCliRun, type RefineOptions } from "./_refine-helpers.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import {
  validateSpikeExplorationSections,
  SPIKE_FILE_EXIT_MARKER_SECTION,
} from "./_spike-file-validator.mts";
import { evaluateSpikeIntakeState } from "@dev-loops/core/loop/spike-intake-contract";
import {
  evaluateSpikeExit,
  buildGraduatedPlanBody,
  SPIKE_EXIT_DISPOSITION,
} from "@dev-loops/core/loop/spike-exit-contract";
import { JQ_OUTPUT_USAGE, runCommandCli, type CommandIo, type CommandShell } from "../lib/jq-output.mts";

const USAGE = `Usage:
  exit-spike.mjs --spike-file <path> --disposition <discard|graduate> [--plan-file <path>] [--json]
Conclude a spike that has reached a Recommendation (spike_ready_for_exit).
  discard   The recommendation is "don't pursue": drop the spike with ZERO
            tracker artifacts. The findings doc is the whole record.
  graduate  Emit a #947-consumable local-first plan file (Status/Objective/
            In scope/Explicit non-goals) built from the spike's
            Question/Approach/Findings/Recommendation. The plan then enters the
            existing plan->PR promotion path (scripts/refine/promote-plan.mjs).
            --plan-file is required and graduation is idempotent (re-running
            reproduces the same plan file).

Fail-closed: a spike that is not ready for exit (no Recommendation) or an
unknown disposition makes ZERO tracker mutation and exits 1. No GitHub artifact
is created on any path; graduation only writes a local plan file.

Required:
  --spike-file <path>    Path to the spike findings artifact
  --disposition <which>  discard | graduate
Optional:
  --plan-file <path>     Output plan-file path (required for graduate)
  --json                 Machine-readable JSON output
  --help                 Show this help

${JQ_OUTPUT_USAGE}
(--jq/--silent only apply together with --json; the default text output is unaffected.)

Exit codes:
  0  Exit succeeded (discard recorded; or plan file written for graduate)
  1  Argument error, or fail-closed (not ready / unknown disposition)
  2  Invalid --jq filter`.trim();

const OPTIONS: Record<string, OptionSpec> = { ...REFINE_OPTIONS, "spike-file": { type: "string" }, disposition: { type: "string" }, "plan-file": { type: "string" } };

/** `spikeFile` and `disposition` are set unless `help` is; graduate also sets `planFile`. */
interface Args extends RefineOptions {
  spikeFile: string;
  disposition: string;
  planFile?: string;
}

interface Result {
  ok: boolean;
  reason?: string;
  spikeIntakeState?: string;
  action?: string;
  spikeFile?: string;
  planFile?: string;
}

export function parseExitSpikeCliArgs(argv: string[]): Args {
  const parseError = buildParseError(USAGE);
  const options = parseCommandArgs<Args>(argv, OPTIONS, parseError, { positionalLabel: null });
  if (options.help) return options;
  if (typeof options.spikeFile !== "string" || options.spikeFile.trim().length === 0) {
    throw parseError("exit-spike requires --spike-file <path>");
  }
  if (typeof options.disposition !== "string" || options.disposition.trim().length === 0) {
    throw parseError("exit-spike requires --disposition <discard|graduate>");
  }
  // graduate emits a plan file; the destination must be explicit so we never
  // guess a path. discard writes nothing, so --plan-file is irrelevant there.
  if (options.disposition === SPIKE_EXIT_DISPOSITION.GRADUATE
    && (typeof options.planFile !== "string" || options.planFile.trim().length === 0)) {
    throw parseError("exit-spike --disposition graduate requires --plan-file <path>");
  }
  return options;
}

async function operate(options: Args): Promise<Result> {
  const spikePath = path.resolve(options.spikeFile);
  const markdownText = await readFile(spikePath, "utf8");

  // Compute the intake-state facts with the P1 surfaces, then hand them to the
  // pure exit decision. Per spike-intake-contract, `baseSectionsValid` is the
  // exploration scaffold (Question/Approach/Findings); the Recommendation is the
  // separate exit-marker that flips in-progress -> ready-for-exit. So a
  // scaffold-valid spike without a Recommendation classifies as in-progress
  // (fail-closed reason `not_ready_for_exit`), not ambiguous.
  const baseSectionsValid = validateSpikeExplorationSections(markdownText).ok;
  const hasRecommendation = Boolean(extractSection(markdownText, SPIKE_FILE_EXIT_MARKER_SECTION));
  const { state: spikeIntakeState } = evaluateSpikeIntakeState({ baseSectionsValid, hasRecommendation });
  const decision = evaluateSpikeExit({ spikeIntakeState, disposition: options.disposition });

  if (!decision.ok) {
    // Fail closed: no tracker artifact, no plan file — surface the reason.
    return { ok: false, reason: decision.reason, spikeIntakeState: decision.spikeIntakeState ?? spikeIntakeState };
  }

  // DISCARD: zero artifacts. The findings doc on disk is the whole record.
  if (decision.action === SPIKE_EXIT_DISPOSITION.DISCARD) {
    return { ok: true, action: SPIKE_EXIT_DISPOSITION.DISCARD, spikeFile: spikePath };
  }

  // GRADUATE: build a base-valid plan body from the spike sections and write it.
  // Pure builder owns the section mapping + fail-closed on empty sections; this
  // script owns the file I/O only. Overwriting the same path is idempotent.
  const planPath = path.resolve(options.planFile!);
  const planBody = buildGraduatedPlanBody({
    question: extractSection(markdownText, "Question"),
    approach: extractSection(markdownText, "Approach"),
    findings: extractSection(markdownText, "Findings"),
    recommendation: extractSection(markdownText, SPIKE_FILE_EXIT_MARKER_SECTION),
  });
  await mkdir(path.dirname(planPath), { recursive: true });
  await writeFile(planPath, planBody, "utf8");

  return {
    ok: true,
    action: SPIKE_EXIT_DISPOSITION.GRADUATE,
    spikeFile: spikePath,
    planFile: planPath,
  };
}

function renderText(result: Result, options: Args) {
  if (options.json) return undefined;
  if (!result.ok) return `exit-spike: FAIL (${result.reason})\n`;
  const lines = result.action === SPIKE_EXIT_DISPOSITION.DISCARD
    ? ["exit-spike: PASS (discard)", `  spike: ${result.spikeFile}`, "  no tracker artifact created (findings doc is the record)"]
    : ["exit-spike: PASS (graduate)", `  spike: ${result.spikeFile}`, `  plan:  ${result.planFile} (local-first; promote with scripts/refine/promote-plan.mjs)`];
  return `${lines.join("\n")}\n`;
}

const SHELL: CommandShell<Args, Result> = {
  ...ACTION_SHELL,
  usage: `${USAGE}\n`,
  parse: parseExitSpikeCliArgs,
  operate,
  render: renderText,
};

export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
