/**
 * The single statement of the review-round cap (GATE-EXEC-ROUND-CAP, ADR 0208) and, in `decideCapRound`, of the cap brakes (GATE-EXEC-CAP-BRAKES).
 * Pure and dependency-free. `draft_gate` and `pre_approval_gate` use it; Copilot rounds use the two predicates.
 *
 * Rounds 1..cap run, including the cap round (count equal to the cap). A clean round stops early.
 * A cap of 0 (or less) disables the cap. The two rounds after the cap round are scoped rounds and a later round is refused, all decided by `decideCapRound`.
 */

/** Round `round` is the cap round. */
export const isCapRound = (round, cap) => cap > 0 && round === cap;

/** Round `round` is beyond the cap (round N+1). */
export const isRoundRefused = (round, cap) => cap > 0 && round > cap;

/** A head whose wholeLogicLoc is above this multiple of the forecast wloc stops the lane (GATE-EXEC-CAP-BRAKES). */
export const GROWTH_FACTOR = 2;

/**
 * The cap brakes of draft_gate and pre_approval_gate (GATE-EXEC-CAP-BRAKES): the one policy that decides
 * whether round `round` (1-based, the round about to run) is a full round, the scoped final round, or goes to the operator.
 * Rounds cap+1 and cap+2 are the scoped rounds; a round past cap+2 goes to the operator. A null `forecastWloc` never trips growth.
 * `bodyOnlyRerun` marks the same-head rerun of the body-reading units after a PR-body edit: it is a full round at any round count (growth still stops it).
 * @returns {{action: "full_round"|"scoped_final_round"}|{action: "operator", reason: string, numbers: object}}
 */
export function decideCapRound({ round, cap, wholeLogicLoc, forecastWloc, bodyOnlyRerun = false }) {
  const operator = (reason, numbers) => ({ action: "operator", reason, numbers });
  if (forecastWloc > 0 && wholeLogicLoc > GROWTH_FACTOR * forecastWloc) return operator("growth_past_forecast", { wholeLogicLoc, forecastWloc });
  // A body-only rerun (GATE-EXEC-BODY-ONLY-RERUN) re-reviews a PR-body edit at the same head: it is no cap round.
  if (!(cap > 0) || round <= cap || bodyOnlyRerun) return { action: "full_round" };
  if (round > cap + 2) return operator("round_cap_reached", { round, cap });
  return { action: "scoped_final_round" };
}

/** Round cap+3 is the one round a decided operator focus file opens past the ceiling (GATE-EXEC-CAP-BRAKES). */
export const isOperatorClearRound = (round, cap) => round === cap + 3;

/** A round past cap+3 stays refused: a focus file no longer clears it, and the exits are the config key or the route retirement. */
export const isFocusFileSpent = (round, cap) => cap > 0 && round > cap + 3;

const CAP_STOP_TEXT = {
  round_cap_reached: ({ round, cap }) => `round ${round} is past the round ceiling of ${cap + 2} (the cap ${cap} and its two scoped rounds)`,
  growth_past_forecast: ({ wholeLogicLoc, forecastWloc }) => `wholeLogicLoc ${wholeLogicLoc} is above ${GROWTH_FACTOR} times the forecast wloc ${forecastWloc}`,
};

/** The commands that take `--operator-focus-file`: a cap stop names every one (GATE-EXEC-OPERATOR-FOCUS). */
export const OPERATOR_FOCUS_COMMANDS = "loop gate-coordination, write-gate-context.mjs, upsert-checkpoint-verdict.mjs and emit-fixer-work-order.mjs";

const CAP_STOP_EXIT ="the operator clears it with an operator focus item whose decision names the act items by fingerprint";
/** The exact exit rule of a refusal past the ceiling: one focus file clears once, then the config key is the exit (GATE-EXEC-CAP-BRAKES). */
export const ROUND_CAP_ONCE_RULE = "a focus file that decides each open act fingerprint of the latest closed round allows one more scoped round once; a round after it is refused again, and the operator raises `gates.<draft|preApproval>.maxReviewRounds` (`0` disables the ceiling) or retires the PR route";
/** The lead of a refusal past cap+3, where a focus file clears nothing (GATE-EXEC-NO-DEAD-END). */
export const FOCUS_FILE_SPENT_TEXT = "an operator focus file no longer clears this round; the exits are raising `gates.<draft|preApproval>.maxReviewRounds` (`0` disables the ceiling) or retiring the PR route";
const GROWTH_EXIT = "or approves raising the forecast line under `## Size forecast` of the linked issue to the accepted wholeLogicLoc once for the PR; the brake then stops again only above twice that value";

/** One sentence naming the numbers of an `operator` decision and its exits, for the refusal and the `report_blocked` reason. */
export const describeCapStop = ({ reason, numbers }) => `${reason}: ${CAP_STOP_TEXT[reason](numbers)}; ${CAP_STOP_EXIT}${reason === "growth_past_forecast" ? `, ${GROWTH_EXIT}` : `; ${ROUND_CAP_ONCE_RULE}`} (GATE-EXEC-CAP-BRAKES)`;
