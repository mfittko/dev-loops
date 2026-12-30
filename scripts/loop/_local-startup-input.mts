// The startup input of the two local artifacts: a plan file and a spike file.
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  evaluatePlanFileIntakeState,
  PLAN_FILE_REFINEMENT_SECTIONS,
} from "@dev-loops/core/loop/plan-file-intake-contract";
import { evaluateSpikeIntakeState } from "@dev-loops/core/loop/spike-intake-contract";
import { validatePlanFile } from "../refine/_plan-file-validator.mts";
import {
  validateSpikeExplorationSections,
  SPIKE_FILE_EXIT_MARKER_SECTION,
} from "../refine/_spike-file-validator.mts";
import { extractSection } from "../refine/_refine-helpers.mts";

/**
 * Read + validate a `--plan-file` path and build a local_phase startup input.
 *
 * Read-only: no tracker mutation, no GitHub calls, no issue/PR number. A
 * missing/unreadable file, or one failing the base-section validator, throws so
 * the CLI fails closed (exit 1, no readiness bundle). The plan-file path is
 * carried as the target `phase` and is exempt from the worktree-isolation guard
 * because there is no issue to key a worktree on before promotion.
 *
 * @returns {object} startup input with a `planFileIntakeState` field threaded onto output
 */
export function buildPlanFileInput({ planFilePath }: { planFilePath: string }) {
  const resolvedPath = path.resolve(planFilePath);
  let markdownText;
  try {
    markdownText = readFileSync(resolvedPath, "utf8");
  } catch (err) {
    throw new Error(`Plan file is missing or unreadable: ${resolvedPath} (${err instanceof Error ? err.message : String(err)})`);
  }
  const validation = validatePlanFile(markdownText);
  if (!validation.ok) {
    const codes = validation.errors.map(e => e.code).join(", ");
    throw new Error(`Plan file failed validation (${resolvedPath}): ${codes}`);
  }
  // Refined-vs-needs-refinement: refinement adds Acceptance criteria + Definition
  // of done on top of the base authoring sections. Detect each via extractSection
  // (non-null trimmed body == present and non-empty), then classify with the pure
  // intake evaluator.
  const [acHeading, dodHeading] = PLAN_FILE_REFINEMENT_SECTIONS;
  const hasAcceptanceCriteria = extractSection(markdownText, acHeading) ? true : false;
  const hasDefinitionOfDone = extractSection(markdownText, dodHeading) ? true : false;
  const { state: planFileIntakeState } = evaluatePlanFileIntakeState({
    baseSectionsValid: true,
    hasAcceptanceCriteria,
    hasDefinitionOfDone,
  });
  return {
    intent: "start_issue_locally",
    mode: "bounded_handoff",
    targetPreference: "prefer_local",
    artifactState: "not_applicable",
    issueLinkageResolution: "not_applicable",
    issueReadiness: "not_applicable",
    issueAssignmentState: "not_applicable",
    loopState: "implementation_pending",
    planFileIntakeState,
    planFileExempt: true,
    currentState: {
      target: { kind: "local_phase", issue: null, pr: null, linkedPr: null, branch: null, phase: resolvedPath },
      ownership: "local",
      nextActor: "local",
      status: "active",
      authorization: "authorized",
    },
  };
}
/**
 * Read + validate a `--spike` path and build a local_phase startup input for a
 * time-boxed exploratory loop.
 *
 * Read-only: no tracker mutation, no GitHub calls, no issue/PR number — a spike
 * is startable from a local question with no GitHub issue and no production-gate
 * ceremony at entry. A missing/unreadable file, or one missing the exploration
 * scaffold (Question/Approach/Findings), throws so the CLI fails closed (exit 1,
 * no readiness bundle). The Recommendation section is filled in during the spike;
 * its presence flips the intake state to spike_ready_for_exit (the seam phase 2's
 * discard/graduate exits consume). The spike path is carried as the target
 * `phase` and is exempt from the worktree-isolation guard because there is no
 * issue to key a worktree on.
 *
 * @returns {object} startup input with a `spikeIntakeState` field threaded onto output
 */
export function buildSpikeInput({ spikeFilePath }: { spikeFilePath: string }) {
  const resolvedPath = path.resolve(spikeFilePath);
  let markdownText;
  try {
    markdownText = readFileSync(resolvedPath, "utf8");
  } catch (err) {
    throw new Error(`Spike file is missing or unreadable: ${resolvedPath} (${err instanceof Error ? err.message : String(err)})`);
  }
  // Entry gate: the exploration scaffold must be present and non-empty. A
  // malformed spike artifact fails closed before any intake classification.
  const validation = validateSpikeExplorationSections(markdownText);
  if (!validation.ok) {
    const codes = validation.errors.map(e => e.code).join(", ");
    throw new Error(`Spike file failed validation (${resolvedPath}): ${codes}`);
  }
  const hasRecommendation = extractSection(markdownText, SPIKE_FILE_EXIT_MARKER_SECTION) ? true : false;
  const { state: spikeIntakeState } = evaluateSpikeIntakeState({
    baseSectionsValid: true,
    hasRecommendation,
  });
  return {
    intent: "start_issue_locally",
    mode: "bounded_handoff",
    targetPreference: "prefer_local",
    artifactState: "not_applicable",
    issueLinkageResolution: "not_applicable",
    issueReadiness: "not_applicable",
    issueAssignmentState: "not_applicable",
    loopState: "implementation_pending",
    spikeIntakeState,
    planFileExempt: true,
    currentState: {
      target: { kind: "local_phase", issue: null, pr: null, linkedPr: null, branch: null, phase: resolvedPath },
      ownership: "local",
      nextActor: "local",
      status: "active",
      authorization: "authorized",
    },
  };
}
