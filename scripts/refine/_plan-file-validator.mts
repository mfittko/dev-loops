import { checkBaseSections } from "./_refine-helpers.mts";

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
