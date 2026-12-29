import { BLOCKED_ON, PR_CHECKPOINT_ACTION } from "./pr-gate-coordination.mts";

interface GateResult {
  reason: string;
  nextAction?: string;
  blockedOn?: string | null;
  agentRemedy?: { command?: unknown } | null;
}

// Issue 3105: no-dead-end invariant. Each entry names the slice that removes it.
// `input` is undefined when the caller has no evaluator input (the conformance validator).
export const KNOWN_GAPS = [
  {
    id: "copilot-cap-ci",
    slice: "9",
    matches: (_input: unknown, result: GateResult) => result.reason.startsWith("round_cap_reached at"),
  },
  {
    id: "unmappable-state-default",
    slice: "9",
    matches: (_input: unknown, result: GateResult) => result.reason.includes("could not map lifecycle state"),
  },
];

// A placeholder is any unfilled `<...>` token outside single-quoted text (`<n>`, `<owner/name>`, `<40-hex>`); quoted user text (a PR title) is inert.
// The strip consumes the `'\''` escape that shellQuote emits for an apostrophe.
// `<dev-loops-package-root>` is the canonical package-root token the contracts and renderCliText resolve, so it is not a placeholder.
export const hasRunnableCommand = (command: unknown) => typeof command === "string"
  && command.trim().length > 0
  && !/<[^<>\s]+>/.test(command.replace(/<dev-loops-package-root>/g, "").replace(/'(?:[^']|'\\'')*'/g, ""));

// The single definition of a typed blocked result; the walker test and the safety rule share it.
// Only the element type widens; `includes` is false for a missing value.
export const isTyped = (result: GateResult) => (Object.values(BLOCKED_ON) as string[]).includes(result.blockedOn!)
  || hasRunnableCommand(result.agentRemedy?.command);

export const isTypedOrKnownGap = (input: unknown, result: GateResult) => result.nextAction !== PR_CHECKPOINT_ACTION.REPORT_BLOCKED
  || isTyped(result)
  || KNOWN_GAPS.some((gap) => gap.matches(input, result));
