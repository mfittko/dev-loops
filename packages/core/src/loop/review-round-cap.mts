/**
 * The single statement of the review-round cap (GATE-EXEC-ROUND-CAP, ADR 0208) and, in `decideCapRound`, of the cap brakes (GATE-EXEC-CAP-BRAKES).
 * Pure; its one import is the grant question builder. `draft_gate` and `pre_approval_gate` use it; Copilot rounds use the two predicates.
 *
 * Rounds 1..cap run, including the cap round (count equal to the cap). A clean round stops early.
 * A cap of 0 (or less) disables the cap. The two rounds after the cap round are scoped rounds and a later round is refused, all decided by `decideCapRound`.
 */
import { ASK_APPROVAL_KEY_RECOVERY, GRANT_OPTIONS_TEXT, GRANT_QUESTION_TEMPLATE, buildGrantQuestion } from "../github/ask-merge-approval.mjs";

/** Round `round` is the cap round. */
export const isCapRound = (round: number, cap: number) => cap > 0 && round === cap;

/** Round `round` is beyond the cap (round N+1). */
export const isRoundRefused = (round: number, cap: number) => cap > 0 && round > cap;

/** A head whose wholeLogicLoc is above this multiple of the forecast wloc stops the lane (GATE-EXEC-CAP-BRAKES). */
export const GROWTH_FACTOR = 2;

/**
 * The cap brakes of draft_gate and pre_approval_gate (GATE-EXEC-CAP-BRAKES): the one policy that decides
 * whether round `round` (1-based, the round about to run) is a full round, the scoped final round, or goes to the operator.
 * Rounds cap+1 and cap+2 are the scoped rounds; a round past cap+2 goes to the operator. A null `forecastWloc` never trips growth.
 * `bodyOnlyRerun` marks the same-head body-only rerun after a PR-body edit: it is a full round at any round count (growth still stops it).
 * @returns {{action: "full_round"|"scoped_final_round"}|{action: "operator", reason: string, numbers: object}}
 */
export function decideCapRound({ round, cap, wholeLogicLoc, forecastWloc, bodyOnlyRerun = false }: {
  round: number;
  cap: number;
  wholeLogicLoc?: number | null;
  forecastWloc?: number | null;
  bodyOnlyRerun?: boolean;
}): { action: "full_round" | "scoped_final_round"; reason?: undefined; numbers?: undefined } | { action: "operator"; reason: CapStopReason; numbers: CapNumbers } {
  const operator = (reason: CapStopReason, numbers: CapNumbers) => ({ action: "operator" as const, reason, numbers });
  // `forecastWloc! > 0` is false for null and undefined; a missing `wholeLogicLoc` compares false.
  if (forecastWloc! > 0 && wholeLogicLoc! > GROWTH_FACTOR * forecastWloc!) return operator("growth_past_forecast", { wholeLogicLoc, forecastWloc });
  // A body-only rerun (GATE-EXEC-BODY-ONLY-RERUN) re-reviews a PR-body edit at the same head: it is no cap round.
  if (!(cap > 0) || round <= cap || bodyOnlyRerun) return { action: "full_round" };
  if (round > cap + 2) return operator("round_cap_reached", { round, cap });
  return { action: "scoped_final_round" };
}

/** Round cap+3 is the one round a decided operator focus file opens past the ceiling (GATE-EXEC-CAP-BRAKES). */
export const isOperatorClearRound = (round: number, cap: number) => round === cap + 3;

/** A round past cap+3 stays refused: a focus file no longer clears it, and the exits are the config key or the route retirement. */
export const isFocusFileSpent = (round: number, cap: number) => cap > 0 && round > cap + 3;

type CapStopReason = "round_cap_reached" | "growth_past_forecast";

/** The numbers of an `operator` decision; each reason fills the two that its text reads. */
interface CapNumbers {
  round?: number;
  cap?: number;
  wholeLogicLoc?: number | null;
  forecastWloc?: number | null;
}

const CAP_STOP_TEXT: Record<CapStopReason, (numbers: CapNumbers) => string> = {
  round_cap_reached: ({ round, cap }) => `round ${round} is past the round ceiling of ${cap! + 2} (the cap ${cap} and its two scoped rounds)`,
  growth_past_forecast: ({ wholeLogicLoc, forecastWloc }) => `wholeLogicLoc ${wholeLogicLoc} is above ${GROWTH_FACTOR} times the forecast wloc ${forecastWloc}`,
};

/** The commands that take `--operator-focus-file`: a cap stop names every one (GATE-EXEC-OPERATOR-FOCUS). */
export const OPERATOR_FOCUS_COMMANDS = "loop gate-coordination, write-gate-context.mjs, upsert-checkpoint-verdict.mjs and emit-fixer-work-order.mjs";

const CAP_STOP_EXIT ="the operator clears it with an operator focus item whose decision names the act items by fingerprint";
/** The operator grant, as every refusal past the ceiling names it (GATE-EXEC-CAP-BRAKES). */
const ROUND_GRANT_TEXT = `an operator grant (the orchestrator asks the operator \`${GRANT_QUESTION_TEMPLATE}\` with ${GRANT_OPTIONS_TEXT}; an exact Yes opens that one round)`;
const CONFIG_KEY_EXIT = "raises `gates.<draft|preApproval>.maxReviewRounds` (`0` disables the ceiling)";
/** The exact exit rule of a refusal past the ceiling: one focus file clears once, the config key is the keyless exit, and a grant opens one round per answer (GATE-EXEC-CAP-BRAKES). */
export const ROUND_CAP_ONCE_RULE = `a focus file that decides each open act fingerprint of the latest closed round allows one more scoped round once; a round after it is refused again, and the operator ${CONFIG_KEY_EXIT} or retires the PR route; on a machine that holds the hook key the operator also grants any one round with ${ROUND_GRANT_TEXT}`;
/** The lead of a refusal past cap+3, where a focus file clears nothing (GATE-EXEC-NO-DEAD-END). */
export const FOCUS_FILE_SPENT_TEXT = `an operator focus file no longer clears this round; the exits are raising \`gates.<draft|preApproval>.maxReviewRounds\` (\`0\` disables the ceiling) or retiring the PR route, or, on a machine that holds the hook key, ${ROUND_GRANT_TEXT}`;

/** Follows the key recovery in a grant refusal: the recovery text names the merge approval question, which records no grant. */
export const GRANT_KEY_RECOVERY_TEXT = "After the key fix, ask the grant question again (not the merge approval question), and run the script that printed the refusal where it can read the approval directory.";

// Pi and Codex have no ask hook. Names no command (ADR 4223), and has no trailing period because a caller appends one.
export const CLAUDE_SESSION_GRANT_ROUTE = "On Pi or Codex, on a host that holds the approval key, the operator answers that filled question in a Claude Code session with the dev-loops hooks on the same host and account, and the lane then reruns the refused step";

/**
 * The grant and keyless exits of a refusal, with every fact filled in. `headSha` is null when the head is not known yet (the round after a fix push).
 * `focusFile` adds the focus-file exit of round cap+3. `keyProblem` names the hook key recovery.
 */
export function describeGrantExit({ gate, round, repo, pr, headSha = null, focusFile = false, keyProblem = null }: {
  gate: string;
  round: number;
  repo: string;
  pr: number | string;
  headSha?: string | null;
  focusFile?: boolean;
  keyProblem?: string | null;
}): string {
  const question = buildGrantQuestion({ gate, round, repo, pr, headSha: headSha ?? "<40-hex>" });
  return `Grant exit: ask the operator \`${question}\` with ${GRANT_OPTIONS_TEXT}; the hook records an exact Yes for this one round, the next round needs a new grant, and a missing grant (a hook crash leaves none) is asked again. ${CLAUDE_SESSION_GRANT_ROUTE}. Keyless exit: without the hook key (a keyless Pi or Codex host, the CI gate-evidence runner) the operator ${CONFIG_KEY_EXIT}${focusFile ? ", or passes an operator focus file that decides each open act fingerprint" : ""}.${keyProblem ? ` The hook key is unusable (${keyProblem}). ${ASK_APPROVAL_KEY_RECOVERY} ${GRANT_KEY_RECOVERY_TEXT}` : ""}`;
}
const GROWTH_EXIT = "or the orchestrator raises the forecast line under `## Size forecast` of the linked issue to this wholeLogicLoc once per PR when the forecast raise rule holds, or the operator approves that raise; the brake then stops again only above twice that value";

/** One sentence naming the numbers of an `operator` decision and its exits, for the refusal and the `report_blocked` reason. */
export const describeCapStop = ({ reason, numbers }: { reason: CapStopReason; numbers: CapNumbers }) => `${reason}: ${CAP_STOP_TEXT[reason](numbers)}; ${CAP_STOP_EXIT}${reason === "growth_past_forecast" ? `, ${GROWTH_EXIT}` : `; ${ROUND_CAP_ONCE_RULE}`} (GATE-EXEC-CAP-BRAKES)`;
