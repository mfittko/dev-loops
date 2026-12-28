import { checkBaseSections } from "./_refine-helpers.mts";

/**
 * Base authoring sections a spike artifact carries.
 * Heading → distinct missing_* error code.
 */
const SECTION_CODES: Record<string, string> = {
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
export const SPIKE_FILE_EXPLORATION_SECTIONS = SPIKE_FILE_BASE_SECTIONS.filter(
  (h) => h !== SPIKE_FILE_EXIT_MARKER_SECTION,
);

const EXPLORATION_SECTION_CODES = Object.fromEntries(
  SPIKE_FILE_EXPLORATION_SECTIONS.map((h) => [h, SECTION_CODES[h]]),
);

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
