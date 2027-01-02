// Path-triggered browser test requirement: a changed path that matches
// `uiE2e.pages` needs a passed browser test for the head. The repository owns
// the policy in `.devloops`; without it nothing is required.

import { matchesGlob } from "../analysis/diff-analyzer.mts";

/** The `uiE2e` key of `.devloops`. */
export interface UiE2ePolicy {
  pages: readonly string[];
  checks: readonly string[];
}

/**
 * @param changedPaths - PR changed-file paths.
 * @param options.policy - `uiE2e` of the base branch; absent means no requirement.
 * @param options.uiE2ePassed - whether the policy's checks passed for this head;
 *   null means "not run / unknown" and fails closed.
 */
export function evaluateUiE2eScoping(changedPaths: string[] = [], { uiE2ePassed = null, policy = null }: { uiE2ePassed?: boolean | null; policy?: UiE2ePolicy | null } = {}) {
  const paths = (Array.isArray(changedPaths) ? changedPaths : []).map((p) => String(p ?? "").trim().replace(/^\.\/+/u, ""));
  const pages = policy ? [...new Set(paths.filter((p) => p && policy.pages.some((pattern) => matchesGlob(p, pattern))))] : [];
  if (!policy || pages.length === 0 || uiE2ePassed === true) {
    return { required: pages.length > 0, pages, satisfied: true, reason: null };
  }
  return {
    required: true,
    pages,
    satisfied: false,
    reason:
      `UI e2e coverage is required: this PR changes page(s) ${pages.join(", ")}, but the browser test ` +
      `check(s) ${policy.checks.join(", ")} (\`uiE2e\` in .devloops) have not passed for this head ` +
      `(uiE2ePassed=${String(uiE2ePassed)}). Let them pass before this gate can proceed.`,
  };
}
