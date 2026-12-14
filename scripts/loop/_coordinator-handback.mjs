// Typed coordinator hand-back check (COORDINATOR-ROUND-BOUNDARY-HANDBACK, issue 3069).
import { FULL_HEAD_SHA_RE } from "../lib/head-sha.mjs";

const FIELD_CHECKS = {
  pr: (v) => Number.isInteger(v) && v > 0,
  head: (v) => typeof v === "string" && FULL_HEAD_SHA_RE.test(v),
  nextAction: (v) => typeof v === "string" && v.trim() !== "",
  workerRunning: (v) => typeof v === "boolean",
};

// A round whose verdict post was refused for red CI hands back the CI route.
export const CI_ROUTE_NEXT_ACTION = "fix_ci_failure";

// Issue 3097 (ADR 0325): a round-boundary packet with one of these nextActions continues in the same run until the cap.
export const ROUTINE_NEXT_ACTIONS = ["run_draft_gate", "address_review_feedback", "mark_ready_for_review", "run_pre_approval_gate", "wait_for_ci"];
export const ROUTINE_BOUNDARY_CAP = 3;
const ROUND_BOUNDARY_STATUSES = ["gate_round_end", "fix_pass_end", "gate_verdict_posted"];

// The pre-fan-out CI stop (GATE-EXEC-GATE-COORDINATOR): a wait-pr-checks result that is not settled green at the head stops the round with this observation.
export const CI_NOT_GREEN_OBSERVATION = "ci_not_green";
/** Returns null for settled green CI at headSha, else { observation, nextAction: "fix_ci_failure"|"wait_for_ci", ciStatus }. */
export function preFanoutCiObservation(ci, headSha) {
  if (ci?.ok === true && ci.headSha === headSha && ci.settled === true && ci.ciStatus === "success") return null;
  const red = ci?.ciStatus === "failure" && ci.headSha === headSha;
  return { observation: CI_NOT_GREEN_OBSERVATION, nextAction: red ? CI_ROUTE_NEXT_ACTION : "wait_for_ci", ciStatus: ci?.ciStatus ?? "unknown" };
}
// The closed scope tokens of MAIN-AGENT-OPERATOR-QUESTION-SCOPE; a hand-back question carries one.
export const OPERATOR_QUESTION_SCOPES = ["operator_owned_line", "adr_acceptance", "scope_departure", "mechanism_choice", "destructive_action", "denial", "spec_cannot_decide", "conflicting_state"];
const OPEN_QUESTIONS_RECOVERY = `Answer the question from the contracts, apply the answer, name the source in the hand-back evidence and continue. Keep in openQuestions only a question with a listed scope (${OPERATOR_QUESTION_SCOPES.join(", ")}), as { question, scope }.`;
const VERDICT_REFUSAL_RECOVERY = `Hand back verdictRefusal { reason: "ci_red", actListPath: <the round's judge-pass act list> } with nextAction "${CI_ROUTE_NEXT_ACTION}"; the fixer order then takes the act list and the CI failure together: dev-loops-run scripts/loop/emit-fixer-work-order.mjs --repo <owner/name> --pr <n> --head-sha <sha> --harness <claude|pi|codex> --phase full --ci-file <wait-pr-checks JSON> --act-list-file <tmp/gate-judge/<repo-slug>/pr-<N>/<gate>-<head>/act-list.json> --gate <gate>.`;
const BASE_REFRESH_RECOVERY = `Run \`dev-loops-run scripts/loop/resolve-pr-conflicts.mjs --push\` from the lane worktree. On success, wait for CI and re-run \`loop gate-coordination --pr <n> --repo <owner/name>\`, then continue. When the resolver fails closed, hand back with resolverResult (its ok:false output, with its error) and recovery (the command that resolves the failure).`;

/** Returns {ok:true}, or {ok:false, refusal, message[, missing, recovery]} for a malformed or premature hand-back. */
export function validateCoordinatorHandback(handback) {
  const status = typeof handback?.status === "string" ? handback.status.trim() : "";
  const prePrStop = status !== "" && !ROUND_BOUNDARY_STATUSES.includes(status) && handback.pr == null && handback.head == null;
  const missing = Object.keys(FIELD_CHECKS).filter((key) => !(prePrStop && (key === "pr" || key === "head")) && !FIELD_CHECKS[key](handback?.[key]));
  if (missing.length) {
    return {
      ok: false,
      refusal: "missing_fields",
      missing,
      message: `Hand-back refused: missing or invalid ${missing.join(", ")} (required by COORDINATOR-ROUND-BOUNDARY-HANDBACK).`,
      recovery: `Set ${missing.join(", ")} in the packet. A pre-PR decision stop omits both pr and head and uses a non-round-boundary status (not ${ROUND_BOUNDARY_STATUSES.join(", ")}). Then run \`dev-loops-run scripts/loop/validate-coordinator-handback.mjs --packet <path> --execution <executionIdentity>\` again.`,
    };
  }
  if (handback.workerRunning) {
    return { ok: false, refusal: "worker_running", message: "Hand-back refused: a dispatched worker is still running; join it first (required by COORDINATOR-ROUND-BOUNDARY-HANDBACK)." };
  }
  const refusal = handback.verdictRefusal;
  if (refusal !== undefined) {
    const valid = refusal?.reason === "ci_red" && typeof refusal.actListPath === "string" && refusal.actListPath.trim() !== "";
    if (!valid || handback.nextAction !== CI_ROUTE_NEXT_ACTION) {
      return { ok: false, refusal: "verdict_refusal_route", message: `Hand-back refused: a verdict post refused for red CI needs verdictRefusal { reason: "ci_red", actListPath } and nextAction "${CI_ROUTE_NEXT_ACTION}" (required by COORDINATOR-ROUND-BOUNDARY-HANDBACK).`, recovery: VERDICT_REFUSAL_RECOVERY };
    }
  }
  const questions = handback.openQuestions;
  if (questions !== undefined) {
    const valid = Array.isArray(questions) && questions.every((q) => typeof q?.question === "string" && q.question.trim() !== "" && OPERATOR_QUESTION_SCOPES.includes(q.scope));
    if (!valid) {
      return { ok: false, refusal: "question_not_operator_scope", message: "Hand-back refused: openQuestions must be an array of { question, scope } with a non-empty question and a scope from OPERATOR_QUESTION_SCOPES (required by MAIN-AGENT-OPERATOR-QUESTION-SCOPE).", recovery: OPEN_QUESTIONS_RECOVERY };
    }
  }
  // A null, empty or non-string status counts as missing, so as a round-boundary packet; any other status is another run-ending case.
  const statusMissing = typeof handback.status !== "string" || handback.status.trim() === "";
  const crossed = Number.isInteger(handback.routineBoundaries) && handback.routineBoundaries > 0 ? handback.routineBoundaries : 0;
  if ((statusMissing || ROUND_BOUNDARY_STATUSES.includes(handback.status.trim())) && ROUTINE_NEXT_ACTIONS.includes(handback.nextAction) && crossed < ROUTINE_BOUNDARY_CAP) {
    return {
      ok: false,
      refusal: "routine_boundary",
      message: `Hand-back refused: nextAction "${handback.nextAction}" is routine and this run crossed ${crossed} of ${ROUTINE_BOUNDARY_CAP} routine boundaries (required by COORDINATOR-ROUND-BOUNDARY-HANDBACK).`,
      recovery: `Run \`loop gate-coordination --pr ${handback.pr} --repo <owner/name>\` and run its routine nextAction "${handback.nextAction}" in this run with the runner claim you hold; hand back at the first non-routine nextAction or at ${ROUTINE_BOUNDARY_CAP} routine boundaries, with routineBoundaries set to the count crossed.`,
    };
  }
  // Issue 4033: below the cap, resolve_merge_conflicts hands back only after the coordinator's own refresh failed closed, with its failure and a recovery.
  if (handback.nextAction === "resolve_merge_conflicts" && crossed < ROUTINE_BOUNDARY_CAP) {
    const result = handback.resolverResult;
    const failed = result !== null && typeof result === "object" && result.ok === false && typeof result.error === "string" && result.error.trim() !== "";
    const hasRecovery = typeof handback.recovery === "string" && handback.recovery.trim() !== "";
    if (!failed || !hasRecovery) {
      return {
        ok: false,
        refusal: "base_refresh_not_run",
        message: `Hand-back refused: nextAction "resolve_merge_conflicts" needs a refresh that failed closed, as resolverResult { ok: false, error } plus a non-empty recovery (required by COORDINATOR-ROUND-BOUNDARY-HANDBACK).`,
        recovery: BASE_REFRESH_RECOVERY,
      };
    }
  }
  return { ok: true };
}
