// Rule catalog of the usability study. The prose of each rule lives in
// skills/docs/usability-study-contract.md under a heading with the rule ID.
// No imports: the config schema reads this module.

// A rule from the repository config has no `consumerApp`; it counts as false.
type UsabilityRule = Readonly<{ id: string; title: string; consumerApp?: boolean }>;

const rule = (id: string, title: string, consumerApp = false): UsabilityRule => Object.freeze({ id, title, consumerApp });

export const USABILITY_RULES = Object.freeze([
  rule("ux-named-heuristics", "Full UX practice with named heuristics"),
  rule("ux-task-rubric", "Rubric per task"),
  rule("ux-instant-ui", "Instant UI", true),
  rule("ux-last-change-wins", "The last change wins", true),
  rule("ux-accessible-standard-features", "Accessibility without dropping standard features"),
  rule("ux-honest-baseline", "Honest testers and a baseline"),
  rule("ux-variants", "Variants when helpful"),
  rule("ux-stand-in-ready", "Ready for a stand-in"),
  rule("ux-simplicity", "Simplicity is rule number one"),
]);

/** The shipped rules, then the repository rules of the `usabilityRules` config key. */
export function resolveUsabilityRuleCatalog(config?: { usabilityRules?: UsabilityRule[] | null } | null): UsabilityRule[] {
  return [...USABILITY_RULES, ...(config?.usabilityRules ?? [])];
}

/** The consumer-app rules that testers rate. */
export const testerRubricRules = (catalog: readonly UsabilityRule[]) => catalog.filter((entry) => entry.consumerApp);

/** The rule IDs a finding can cite. */
export const judgeCitationIds = (catalog: readonly UsabilityRule[]) => catalog.map((entry) => entry.id);
