#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { buildParseError, parseJsonText } from "../_core-helpers.mts";
import { parseCommandArgs } from "../_cli-primitives.mts";
import { validatePlanFile } from "./_plan-file-validator.mts";
import { ACTION_SHELL, REFINE_OPTIONS, extractSection, isDirectCliRun, type RefineOptions } from "./_refine-helpers.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import {
  refinePlanFileInPlace,
  PLAN_FILE_REFINE_STOP,
} from "@dev-loops/core/loop/plan-file-refine-contract";
import { PLAN_FILE_REFINEMENT_SECTIONS } from "@dev-loops/core/loop/plan-file-intake-contract";
import { classifyDocsGrillFinding } from "../loop/docs-grill-contract.mjs";
import { JQ_OUTPUT_USAGE, runCommandCli, type CommandIo, type CommandShell } from "../lib/jq-output.mts";

const USAGE = `Usage:
  refine-plan-file.mjs --plan-file <path> --payload <path> [--json]
Refine a local plan file in place: write the refiner-produced Acceptance
criteria, Definition of done, per-phase size estimate, coverage matrix, and
recorded docs-grill findings into the plan file, advance the intake state to
plan_refined_ready_for_promotion, and stop at a local human-review
checkpoint. Read-only against the tracker: no GitHub calls, no issue/PR/
comment, no promotion.

Required:
  --plan-file <path>  Path to the phase-doc-format plan file to refine in place
  --payload <path>    Path to a JSON file with the refiner output
                      ({ acceptanceCriteria, definitionOfDone, coverageMatrix,
                        sizeEstimate?: { logicLoc, sourceFiles?, tier? },
                        grillFindings? })
                      sizeEstimate is optional and uses check-size-budget.mjs's
                      vocabulary (logicLoc, tier: default|t1|t3). It is a
                      review-load signal, never a split or merge obligation
                      (PLAN-SIZE-BAND): an absent estimate is unknown, and a
                      present estimate with an invalid logicLoc or tier fails
                      closed.
Optional:
  --json              Machine-readable JSON output
  --help              Show this help

${JQ_OUTPUT_USAGE}
(--jq/--silent only apply together with --json; the default text output is unaffected.)

Exit codes:
  0  Refinement succeeded; plan written in place; stop for local human review
  1  Argument error, or fail-closed refine/grill/ambiguous state (no write)
  2  Invalid --jq filter`.trim();

const OPTIONS: Record<string, OptionSpec> = { ...REFINE_OPTIONS, "plan-file": { type: "string" }, payload: { type: "string" } };

/** `planFile` and `payload` are set unless `help` is. */
interface Args extends RefineOptions {
  planFile: string;
  payload: string;
}

export function parseRefinePlanFileCliArgs(argv: string[]): Args {
  const parseError = buildParseError(USAGE);
  const options = parseCommandArgs<Args>(argv, OPTIONS, parseError, { positionalLabel: null });
  if (options.help) return options;
  if (typeof options.planFile !== "string" || options.planFile.trim().length === 0) {
    throw parseError("refine-plan-file requires --plan-file <path>");
  }
  if (typeof options.payload !== "string" || options.payload.trim().length === 0) {
    throw parseError("refine-plan-file requires --payload <path>");
  }
  return options;
}

interface Failure {
  ok: false;
  reason?: string;
  planFileIntakeState: string | null;
}

// The core contract types these as optional; a successful refinement always has them.
interface Success {
  ok: true;
  planFile: string;
  planFileIntakeState?: string;
  stop?: { kind: string };
  grillDispositions?: unknown[];
  sizeEstimate?: { logicLoc?: number | null; tier?: string };
}

async function operate(options: Args): Promise<Failure | Success> {
  const planPath = path.resolve(options.planFile);
  const markdownText = await readFile(planPath, "utf8");
  const payload = parseJsonText(await readFile(path.resolve(options.payload), "utf8"));

  // Read the section-presence facts with the P1 surfaces, then hand them to the
  // pure refine contract. The contract owns the state-machine gate and the
  // in-place rewrite; this script owns I/O only.
  // The docs-grill runs as a step of refinement. Classify each finding here (this
  // script owns the scripts/ boundary) with classifyDocsGrillFinding and pass the
  // dispositions to the pure core contract; an invalid finding yields a null
  // disposition, which the contract fails closed on (docs_grill_failed).
  const rawFindings = Array.isArray(payload?.grillFindings) ? payload.grillFindings : [];
  const grillDispositions = rawFindings.map((finding: { kind?: unknown; summary?: unknown } | null | undefined) => {
    const classified = classifyDocsGrillFinding(finding);
    return {
      kind: finding?.kind,
      summary: typeof finding?.summary === "string" ? finding.summary : "",
      disposition: classified.ok ? classified.disposition : null,
    };
  });

  const [acHeading, dodHeading] = PLAN_FILE_REFINEMENT_SECTIONS;
  const result = refinePlanFileInPlace({
    markdownText,
    baseSectionsValid: validatePlanFile(markdownText).ok,
    hasAcceptanceCriteria: extractSection(markdownText, acHeading) ? true : false,
    hasDefinitionOfDone: extractSection(markdownText, dodHeading) ? true : false,
    payload: { ...payload, grillDispositions },
  });

  if (!result.ok) {
    // Fail closed: surface the reason, do not write, do not advance, do not promote.
    return { ok: false, reason: result.reason, planFileIntakeState: result.planFileIntakeState ?? null };
  }

  // Write the refined plan back in place — the single canonical artifact.
  await writeFile(planPath, result.refinedMarkdown!, "utf8");

  return {
    ok: true,
    planFile: planPath,
    planFileIntakeState: result.planFileIntakeState,
    stop: result.stop,
    grillDispositions: result.grillDispositions,
    sizeEstimate: result.sizeEstimate,
  };
}

function renderText(result: Failure | Success, options: Args) {
  if (options.json) return undefined;
  if (!result.ok) {
    return `refine-plan-file: FAIL (${result.reason}${result.reason!.endsWith("_size_estimate_loc") || result.reason!.endsWith("_size_estimate_tier") ? "; PLAN-SIZE-BAND" : ""})\n`;
  }
  const { stop, grillDispositions, sizeEstimate } = result as Required<Success>;
  return [
    "refine-plan-file: PASS",
    `  plan: ${result.planFile}`,
    `  state: ${result.planFileIntakeState}`,
    `  stop: ${stop.kind} (${PLAN_FILE_REFINE_STOP.LOCAL_HUMAN_REVIEW === stop.kind ? "stop for local human review; no tracker artifact created" : stop.kind})`,
    `  grill findings recorded: ${grillDispositions.length}`,
    `  size estimate: ${sizeEstimate.logicLoc ?? "unknown"} logic LOC (tier: ${sizeEstimate.tier})`,
  ].join("\n") + "\n";
}

const SHELL: CommandShell<Args, Failure | Success> = {
  ...ACTION_SHELL,
  usage: `${USAGE}\n`,
  parse: parseRefinePlanFileCliArgs,
  operate,
  render: renderText,
};

export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
