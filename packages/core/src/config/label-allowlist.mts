/**
 * Label check: the effective label allowlist of a checkout and the refusal of a label outside it.
 */
import { DEFAULT_LABEL_ALLOWLIST, loadDevLoopConfigStrict } from "./config.mts";
import type { ConfigInput } from "./config.mts";

/** The effective label allowlist: the configured `workflow.labelAllowlist`, else the default. */
export function resolveLabelAllowlist(config: ConfigInput): readonly string[] {
  return config?.workflow?.labelAllowlist ?? DEFAULT_LABEL_ALLOWLIST;
}

/** Load the effective label allowlist for a checkout; a config load error throws (CONFIG-LOAD-FAIL-CLOSED). */
export async function loadLabelAllowlist({ repoRoot }: { repoRoot?: string }) {
  try {
    return resolveLabelAllowlist((await loadDevLoopConfigStrict({ repoRoot })).config);
  } catch (error: any) {
    if (error?.code !== "config_load_failed") throw error;
    error.recovery = "fix the .devloops errors named in the message, or the .pi/dev-loop/defaults errors when the message names that file";
    throw error;
  }
}

/**
 * Refuse a label outside `workflow.labelAllowlist`, before any `gh` call.
 * The thrown error carries a `recovery` text (RECOVERY-COMMAND-REQUIRED).
 */
export function assertLabelsAllowed(labels: string[], allowlist: readonly string[]) {
  // gh splits label arguments as CSV lists, so a comma or quote would smuggle extra labels past the check.
  const unsafe = labels.find((label) => /[",]/.test(label));
  if (unsafe !== undefined) {
    const error: Error & { recovery?: string } = new Error(`label "${unsafe}" is not allowed; label names with a comma or double quote are unsupported`);
    error.recovery = "pass one label per flag, without a comma or double quote in the name";
    throw error;
  }
  // GitHub matches label names case-insensitively.
  const allowed = new Set(allowlist.map((label) => label.toLowerCase()));
  const refused = labels.find((label) => !allowed.has(label.toLowerCase()));
  if (refused === undefined) return;
  const listText = allowlist.length === 0 ? "no labels are allowed" : `allowed labels: ${allowlist.join(", ")}`;
  const error: Error & { recovery?: string } = new Error(
    `label "${refused}" is not allowed; ${listText}; the allowlist is the workflow.labelAllowlist key in .devloops`,
  );
  error.recovery = `use an allowed label, or operator: add "${refused}" to workflow.labelAllowlist in .devloops (a configured list replaces the default; copy the default labels into it)`;
  throw error;
}
