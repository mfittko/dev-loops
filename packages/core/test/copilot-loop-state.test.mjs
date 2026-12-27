import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "bun:test";
import { summarizeCopilotReviews } from "../src/github/copilot-helpers.mjs";

import {
  DISPOSITION,
  STATE,
  TRANSITIONS,
  normalizeSnapshot,
  interpretLoopState,
  applyConfirmedReviewRequest,
  summarizeLoopInterpretation,
  isCopilotRoundCapReached,
  toSharedRequestStatus,
  buildSnapshotFromPrFacts,
  STATE_TABLE,
  classifyMergeability,
} from "../src/loop/copilot-loop-state.mjs";
import { LIFECYCLE_STATE } from "../src/loop/lifecycle-state.mjs";

const pick = (actual, expected) => Object.fromEntries(Object.keys(expected).map((key) => [key, actual[key]]));

test("each state has one table row with a value in every column", () => {
  assert.deepEqual(Object.keys(STATE_TABLE).sort(), Object.values(STATE).sort());
  const routerClasses = ["no_pr", "draft", "weak_active", "strong_active", "review_wait", "wait", "review_unavailable", "blocked", "done", "round_capped"];
  for (const [state, row] of Object.entries(STATE_TABLE)) {
    assert.ok(row.nextAction, state);
    assert.ok(routerClasses.includes(row.routerClass), state);
    assert.ok(["immediate", "next_point", "terminal"].includes(row.safePoint), state);
    assert.ok(Object.values(LIFECYCLE_STATE).includes(row.lifecyclePhase), state);
  }
});

test("classifyMergeability returns one of five values", () => {
  for (const [facts, expected] of [
    [{ mergeable: "CONFLICTING" }, "conflict"],
    [{ mergeStateStatus: "DIRTY" }, "conflict"],
    [{ mergeStateStatus: "BEHIND" }, "behind"],
    [{ mergeStateStatus: "BLOCKED" }, "blocked"],
    [{ mergeable: "UNKNOWN", mergeStateStatus: "CLEAN" }, "unknown"],
    [{ mergeable: "MERGEABLE", mergeStateStatus: "UNKNOWN" }, "unknown"],
    [{ mergeable: "MERGEABLE" }, "clean"],
    [{ mergeStateStatus: "UNSTABLE" }, "unknown"],
    [{ mergeStateStatus: "something_else" }, "unknown"],
    [{}, "unknown"],
  ]) {
    assert.equal(classifyMergeability(facts), expected, JSON.stringify(facts));
  }
});

// ---------------------------------------------------------------------------
// normalizeSnapshot
// ---------------------------------------------------------------------------

test("normalizeSnapshot rejects non-object input", () => {
  for (const input of [null, undefined, "string", 42]) {
    assert.throws(() => normalizeSnapshot(input), /Snapshot must be a non-null object/);
  }
});

test("normalizeSnapshot returns safe defaults for an empty object", () => {
  assert.deepEqual(normalizeSnapshot({}), {
    prExists: false,
    prNumber: null,
    prDraft: false,
    prMerged: false,
    prClosed: false,
    currentHeadSha: null,
    copilotReviewRequestStatus: "none",
    copilotReviewPresent: false,
    copilotReviewOnCurrentHead: false,
    unresolvedThreadCount: 0,
    actionableThreadCount: 0,
    copilotReviewRoundCount: 0,
    ciStatus: "none",
    lastCopilotRoundMaxSignal: null,
    agentFixStatus: null,
    failureDetails: [],
    excludedFailureDetails: [],
    copilotBodyFeedbackUnresolved: false,
    copilotPriorHeadBodyFeedbackUnresolved: false,
    copilotRequestNotObservable: false,
    copilotErrorReviewCountOnCurrentHead: 0,
  });
});

for (const [name, input, expected] of [
  ["coerces boolean-like fields", { prExists: 1, prDraft: "yes", prMerged: 0, prClosed: "", copilotReviewPresent: "true" }, { prExists: true, prDraft: true, prMerged: false, prClosed: false, copilotReviewPresent: true }],
  ["keeps prNumber of an existing PR", { prExists: true, prNumber: 17 }, { prNumber: 17 }],
  ["drops prNumber without a PR", { prExists: false, prNumber: 17 }, { prNumber: null }],
  ["drops a negative prNumber", { prExists: true, prNumber: -5 }, { prNumber: null }],
  ["drops a zero prNumber", { prExists: true, prNumber: 0 }, { prNumber: null }],
  ["floors a fractional prNumber", { prExists: true, prNumber: 7.9 }, { prNumber: 7 }],
  ...["requested", "already-requested", "unavailable", "none", "failed"].map((status) => [`accepts copilotReviewRequestStatus ${status}`, { copilotReviewRequestStatus: status }, { copilotReviewRequestStatus: status }]),
  ["replaces unknown copilotReviewRequestStatus with none", { copilotReviewRequestStatus: "bogus" }, { copilotReviewRequestStatus: "none" }],
  ["floors fractional thread counts", { unresolvedThreadCount: 2.9, actionableThreadCount: 1.1 }, { unresolvedThreadCount: 2, actionableThreadCount: 1 }],
  ["rejects negative thread counts", { unresolvedThreadCount: -1, actionableThreadCount: -2 }, { unresolvedThreadCount: 0, actionableThreadCount: 0 }],
  ["floors a fractional copilotReviewRoundCount", { copilotReviewRoundCount: 3.9 }, { copilotReviewRoundCount: 3 }],
  ["rejects a negative copilotReviewRoundCount", { copilotReviewRoundCount: -1 }, { copilotReviewRoundCount: 0 }],
  ...["success", "failure", "pending", "none", "crediblyGreen"].map((status) => [`accepts ciStatus ${status}`, { ciStatus: status }, { ciStatus: status }]),
  ["replaces unknown ciStatus with none", { ciStatus: "unknown" }, { ciStatus: "none" }],
  ["accepts agentFixStatus applied", { agentFixStatus: "applied" }, { agentFixStatus: "applied" }],
  ["defaults another agentFixStatus to null", { agentFixStatus: "pending" }, { agentFixStatus: null }],
  ["defaults a missing agentFixStatus to null", {}, { agentFixStatus: null }],
]) {
  test(`normalizeSnapshot ${name}`, () => {
    assert.deepEqual(pick(normalizeSnapshot(input), expected), expected);
  });
}

// ---------------------------------------------------------------------------
// TRANSITIONS graph completeness
// ---------------------------------------------------------------------------

test("TRANSITIONS covers every STATE value", () => {
  for (const stateName of Object.values(STATE)) {
    assert.ok(Object.prototype.hasOwnProperty.call(TRANSITIONS, stateName), `missing transition entry for ${stateName}`);
  }
});

test("TRANSITIONS only references valid STATE values", () => {
  const validStates = new Set(Object.values(STATE));
  for (const [from, targets] of Object.entries(TRANSITIONS)) {
    assert.ok(validStates.has(from), `unknown source state: ${from}`);
    for (const target of targets) {
      assert.ok(validStates.has(target), `unknown target state ${target} in transitions from ${from}`);
    }
  }
});

test("terminal states have empty transition arrays", () => {
  for (const terminal of [STATE.NO_PR, STATE.REVIEW_REQUEST_UNAVAILABLE, STATE.BLOCKED_NEEDS_USER_DECISION, STATE.DONE, STATE.LOW_SIGNAL_CONVERGED, STATE.ROUND_CAP_REACHED, STATE.ROUND_CAP_CLEAN_FALLBACK]) {
    assert.deepEqual(TRANSITIONS[terminal], [], `expected no transitions from ${terminal}`);
  }
});

// ---------------------------------------------------------------------------
// interpretLoopState
// ---------------------------------------------------------------------------

const pr = (extra = {}) => ({ prExists: true, prNumber: 17, ...extra });
// Reviewed, thread-clean, green-CI PR five rounds in; each row states what differs.
const reviewed = (overrides = {}) => pr({
  copilotReviewRequestStatus: "none",
  copilotReviewPresent: true,
  copilotReviewOnCurrentHead: false,
  unresolvedThreadCount: 0,
  actionableThreadCount: 0,
  copilotReviewRoundCount: 5,
  ciStatus: "success",
  ...overrides,
});
// Pre-approval CI opt-out: the interpreter must honor preApprovalRequireCi.
const convergedZeroCi = (ciStatus) => pr({
  prNumber: 1337,
  prDraft: false,
  copilotReviewRequestStatus: "none",
  copilotReviewPresent: true,
  unresolvedThreadCount: 0,
  actionableThreadCount: 0,
  ciStatus,
});
const lowSignal = (extra = {}) => ({ stopOnLowSignal: true, lowSignalRoundThreshold: 3, lowSignalMaxComments: 2, ...extra });
const cap = (maxCopilotRounds = 5) => ({ maxCopilotRounds });
const bodyFinding = (extra = {}) => pr({
  copilotReviewRequestStatus: "none",
  copilotReviewPresent: true,
  copilotReviewOnCurrentHead: true,
  unresolvedThreadCount: 0,
  actionableThreadCount: 0,
  ciStatus: "success",
  copilotBodyFeedbackUnresolved: true,
  ...extra,
});
const unobservable = (extra = {}) => ({
  prExists: true,
  prDraft: false,
  copilotReviewRequestStatus: "none",
  copilotReviewRoundCount: 0,
  ciStatus: "success",
  copilotRequestNotObservable: true,
  ...extra,
});

// Row: [name, snapshot, config, expected result fields, checks]. checks: includes/excludes on
// allowedTransitions, action on nextAction, notState.
const {
  NO_PR, DONE, PR_DRAFT, PR_READY_NO_FEEDBACK, WAITING_FOR_CI, WAITING_FOR_COPILOT_REVIEW, READY_TO_REREQUEST_REVIEW,
  REVIEW_REQUEST_UNAVAILABLE, BLOCKED_NEEDS_USER_DECISION, UNRESOLVED_FEEDBACK_PRESENT, ALREADY_FIXED_NEEDS_REPLY_RESOLVE,
  LOW_SIGNAL_CONVERGED, ROUND_CAP_REACHED, ROUND_CAP_CLEAN_FALLBACK, COPILOT_UNAVAILABLE,
} = STATE;
for (const [name, snapshot, config, expected, checks = {}] of [
  ["no PR", { prExists: false }, undefined, { state: NO_PR, allowedTransitions: [] }, { action: /./ }],
  ["merged PR", pr({ prMerged: true }), undefined, { state: DONE }],
  ["closed PR", pr({ prClosed: true }), undefined, { state: DONE }],
  ["draft PR", pr({ prDraft: true }), undefined, { state: PR_DRAFT, allowedTransitions: [PR_READY_NO_FEEDBACK] }],
  ["unavailable request status", pr({ copilotReviewRequestStatus: "unavailable" }), undefined, { state: REVIEW_REQUEST_UNAVAILABLE, allowedTransitions: [] }, { action: /stop/i }],
  ["failed review request", pr({ copilotReviewRequestStatus: "failed" }), undefined, { state: BLOCKED_NEEDS_USER_DECISION, allowedTransitions: [] }],
  ["unresolved threads win over a recent request, never a wait", pr({ copilotReviewRequestStatus: "already-requested", copilotReviewPresent: true, unresolvedThreadCount: 2, actionableThreadCount: 1 }), undefined, { state: UNRESOLVED_FEEDBACK_PRESENT }, { includes: [ALREADY_FIXED_NEEDS_REPLY_RESOLVE], excludes: [WAITING_FOR_COPILOT_REVIEW] }],
  ["preApprovalRequireCi:false routes zero-check CI to ready", convergedZeroCi("none"), { preApprovalRequireCi: false }, { state: READY_TO_REREQUEST_REVIEW }],
  ["default still routes zero-check CI to waiting_for_ci", convergedZeroCi("none"), undefined, { state: WAITING_FOR_CI }],
  ["preApprovalRequireCi:false ignores a real CI failure", convergedZeroCi("failure"), { preApprovalRequireCi: false }, { state: READY_TO_REREQUEST_REVIEW }],
  ["default still blocks on a real CI failure", convergedZeroCi("failure"), undefined, { state: BLOCKED_NEEDS_USER_DECISION }],
  ...["requested", "already-requested", "none"].map((status) => [`unresolved threads with request status ${status}`, pr({ copilotReviewRequestStatus: status, copilotReviewPresent: true, unresolvedThreadCount: 3, actionableThreadCount: 2 }), undefined, { state: UNRESOLVED_FEEDBACK_PRESENT }]),
  ["applied fix needs reply/resolve before a re-request", pr({ copilotReviewPresent: true, unresolvedThreadCount: 2, actionableThreadCount: 2, agentFixStatus: "applied" }), undefined, { state: ALREADY_FIXED_NEEDS_REPLY_RESOLVE, allowedTransitions: [READY_TO_REREQUEST_REVIEW] }, { action: /reply/i }],
  ["applied fix with a pending request needs reply/resolve", pr({ copilotReviewRequestStatus: "requested", copilotReviewPresent: true, unresolvedThreadCount: 1, actionableThreadCount: 1, agentFixStatus: "applied" }), undefined, { state: ALREADY_FIXED_NEEDS_REPLY_RESOLVE, allowedTransitions: [READY_TO_REREQUEST_REVIEW] }],
  ["ready PR without a review", pr({ prDraft: false, copilotReviewRequestStatus: "none", copilotReviewPresent: false, unresolvedThreadCount: 0, ciStatus: "success" }), undefined, { state: PR_READY_NO_FEEDBACK, allowedTransitions: [WAITING_FOR_COPILOT_REVIEW] }],
  ["no review and no CI status waits for CI", pr({ prDraft: false, copilotReviewRequestStatus: "none", copilotReviewPresent: false, unresolvedThreadCount: 0, ciStatus: "none" }), undefined, { state: WAITING_FOR_CI }],
  ...["requested", "already-requested"].flatMap((status) => [
    [`${status} without a review waits for Copilot`, pr({ copilotReviewRequestStatus: status, copilotReviewPresent: false, copilotReviewOnCurrentHead: false, unresolvedThreadCount: 0 }), undefined, { state: WAITING_FOR_COPILOT_REVIEW }],
    [`${status} with a current-head review keeps waiting`, pr({ copilotReviewRequestStatus: status, copilotReviewPresent: true, copilotReviewOnCurrentHead: true, unresolvedThreadCount: 0, ciStatus: "success" }), undefined, { state: WAITING_FOR_COPILOT_REVIEW, autoRerequestEligible: false, sameHeadCleanConverged: false }],
  ]),
  ["active request keeps waiting while CI is pending", pr({ copilotReviewRequestStatus: "requested", copilotReviewPresent: true, copilotReviewOnCurrentHead: true, unresolvedThreadCount: 0, ciStatus: "pending" }), undefined, { state: WAITING_FOR_COPILOT_REVIEW }],
  ["reviewed with all threads resolved may re-request", pr({ copilotReviewRequestStatus: "none", copilotReviewPresent: true, unresolvedThreadCount: 0, ciStatus: "success" }), undefined, { state: READY_TO_REREQUEST_REVIEW, autoRerequestEligible: true, sameHeadCleanConverged: false }, { includes: [WAITING_FOR_COPILOT_REVIEW, DONE] }],
  ["crediblyGreen is a gate-eligible CI state", pr({ copilotReviewRequestStatus: "none", copilotReviewPresent: true, copilotReviewOnCurrentHead: true, unresolvedThreadCount: 0, actionableThreadCount: 0, ciStatus: "crediblyGreen" }), undefined, { state: READY_TO_REREQUEST_REVIEW, autoRerequestEligible: false, sameHeadCleanConverged: true }],
  ["pending CI without a review", pr({ copilotReviewPresent: false, unresolvedThreadCount: 0, ciStatus: "pending" }), undefined, { state: WAITING_FOR_CI }],
  ["pending CI with a review", pr({ copilotReviewPresent: true, unresolvedThreadCount: 0, ciStatus: "pending" }), undefined, { state: WAITING_FOR_CI }],
  ["CI failure without unresolved threads blocks", pr({ copilotReviewPresent: true, unresolvedThreadCount: 0, ciStatus: "failure" }), undefined, { state: BLOCKED_NEEDS_USER_DECISION, allowedTransitions: [] }],
  ["unresolved threads win over a CI failure", pr({ copilotReviewPresent: true, unresolvedThreadCount: 2, actionableThreadCount: 2, ciStatus: "failure" }), undefined, { state: UNRESOLVED_FEEDBACK_PRESENT }],

  ["low-signal heuristic applies", reviewed({ actionableThreadCount: 1 }), lowSignal(), { state: LOW_SIGNAL_CONVERGED, allowedTransitions: [], autoRerequestEligible: false, sameHeadCleanConverged: false }, { action: /Low-signal/i }],
  ["no low-signal when stopOnLowSignal is false", reviewed({ actionableThreadCount: 1 }), lowSignal({ stopOnLowSignal: false }), { state: READY_TO_REREQUEST_REVIEW }],
  ["no low-signal below the round threshold", reviewed({ copilotReviewRoundCount: 2 }), lowSignal(), { state: READY_TO_REREQUEST_REVIEW }],
  ["no low-signal above the actionable thread limit", reviewed({ actionableThreadCount: 5 }), lowSignal(), { state: READY_TO_REREQUEST_REVIEW }],
  ["no low-signal outside ready_to_rerequest_review", reviewed({ copilotReviewOnCurrentHead: undefined, unresolvedThreadCount: 2, actionableThreadCount: 2 }), lowSignal(), { state: UNRESOLVED_FEEDBACK_PRESENT }],
  ["low-signal uses default thresholds (3 rounds, 2 comments)", reviewed({ copilotReviewRoundCount: 4 }), { stopOnLowSignal: true }, { state: LOW_SIGNAL_CONVERGED }],
  ["low-signal suppresses on a mid last-round signal", reviewed({ actionableThreadCount: 2, lastCopilotRoundMaxSignal: "mid" }), lowSignal(), { state: LOW_SIGNAL_CONVERGED }],
  ["low-signal suppresses on a low last-round signal", reviewed({ copilotReviewRoundCount: 4, lastCopilotRoundMaxSignal: "low" }), lowSignal(), { state: LOW_SIGNAL_CONVERGED }],
  ["low-signal does not suppress on a high last-round signal", reviewed({ lastCopilotRoundMaxSignal: "high" }), lowSignal({ lowSignalRoundThreshold: 1 }), { state: READY_TO_REREQUEST_REVIEW }],
  ["null signal falls back to actionableThreadCount", reviewed({ copilotReviewRoundCount: 4, lastCopilotRoundMaxSignal: null }), lowSignal(), { state: LOW_SIGNAL_CONVERGED }],

  ["cap reached with unresolved threads is a hard stop", reviewed({ unresolvedThreadCount: 2, actionableThreadCount: 2 }), cap(), { state: ROUND_CAP_REACHED, roundCapCleanEligible: false }],
  ["cap reached on a clean advanced head is the clean fallback", reviewed(), cap(), { state: ROUND_CAP_CLEAN_FALLBACK, allowedTransitions: [], autoRerequestEligible: false, sameHeadCleanConverged: false, roundCapCleanEligible: true }, { action: /pre_approval_gate/i }],
  ["cap reached with crediblyGreen CI is the clean fallback", reviewed({ ciStatus: "crediblyGreen" }), cap(), { state: ROUND_CAP_CLEAN_FALLBACK, autoRerequestEligible: false, roundCapCleanEligible: true }],
  ["cap reached without a current-head review signal is the clean fallback", reviewed({ copilotReviewOnCurrentHead: undefined }), cap(), { state: ROUND_CAP_CLEAN_FALLBACK, autoRerequestEligible: false, roundCapCleanEligible: true }],
  ["cap reached with a current-head review is the clean fallback", reviewed({ copilotReviewOnCurrentHead: true }), cap(), { state: ROUND_CAP_CLEAN_FALLBACK, allowedTransitions: [], autoRerequestEligible: false, sameHeadCleanConverged: false, roundCapCleanEligible: true }, { action: /pre_approval_gate/i }],
  ["cap reached with failing CI is a hard stop", reviewed({ ciStatus: "failure" }), cap(), { state: ROUND_CAP_REACHED, roundCapCleanEligible: false }],
  ["cap reached with pending CI is a hard stop", reviewed({ ciStatus: "pending" }), cap(), { state: ROUND_CAP_REACHED, roundCapCleanEligible: false }],
  ["rounds below the cap", reviewed({ copilotReviewRoundCount: 3 }), cap(), { state: READY_TO_REREQUEST_REVIEW, roundCapCleanEligible: false, autoRerequestEligible: true }],
  ["no refinement config applies neither the cap nor low-signal", reviewed({ copilotReviewRoundCount: 10 }), undefined, { state: READY_TO_REREQUEST_REVIEW, roundCapCleanEligible: false }],
  ["a cap of 0 is off", reviewed(), cap(0), { state: READY_TO_REREQUEST_REVIEW }],
  ["a negative cap is off", reviewed(), cap(-1), { state: READY_TO_REREQUEST_REVIEW }],
  ["exceeded cap wins over unresolved-thread routing", reviewed({ copilotReviewOnCurrentHead: undefined, unresolvedThreadCount: 3, actionableThreadCount: 3 }), cap(3), { state: ROUND_CAP_REACHED, roundCapCleanEligible: false }],
  // A lingering reviewer assignment must not dead-end the loop past the cap.
  ["clean fallback beats a lingering already-requested assignment", reviewed({ prNumber: 847, copilotReviewRequestStatus: "already-requested" }), cap(), { state: ROUND_CAP_CLEAN_FALLBACK, roundCapCleanEligible: true, autoRerequestEligible: false }],
  ["clean fallback beats a lingering requested assignment on crediblyGreen CI", reviewed({ prNumber: 847, copilotReviewRequestStatus: "requested", ciStatus: "crediblyGreen" }), cap(), { state: ROUND_CAP_CLEAN_FALLBACK, roundCapCleanEligible: true, autoRerequestEligible: false }],
  ["clean fallback beats a lingering requested assignment", reviewed({ copilotReviewRequestStatus: "requested" }), cap(), { state: ROUND_CAP_CLEAN_FALLBACK, roundCapCleanEligible: true }],
  ["below the cap an already-requested assignment keeps waiting", reviewed({ prNumber: 847, copilotReviewRequestStatus: "already-requested", copilotReviewPresent: false, copilotReviewRoundCount: 2 }), cap(), { state: WAITING_FOR_COPILOT_REVIEW, roundCapCleanEligible: false }],
  ["unresolved threads with an in-flight request at the cap are no clean fallback", reviewed({ prNumber: 847, copilotReviewRequestStatus: "already-requested", unresolvedThreadCount: 2, actionableThreadCount: 2 }), cap(), { state: UNRESOLVED_FEEDBACK_PRESENT, roundCapCleanEligible: false }],
  ["failing CI with an in-flight request at the cap waits", reviewed({ prNumber: 847, copilotReviewRequestStatus: "already-requested", ciStatus: "failure" }), cap(), { state: WAITING_FOR_COPILOT_REVIEW, roundCapCleanEligible: false }],
  ["pending CI with an in-flight request at the cap waits", reviewed({ copilotReviewRequestStatus: "requested", ciStatus: "pending" }), cap(), { state: WAITING_FOR_COPILOT_REVIEW, roundCapCleanEligible: false }],
  ["cap does not mask a failed review request", reviewed({ copilotReviewRequestStatus: "failed" }), cap(), { state: BLOCKED_NEEDS_USER_DECISION, roundCapCleanEligible: false }],
  ["clean fallback beats the low-signal heuristic at the cap", reviewed({ lastCopilotRoundMaxSignal: "low" }), lowSignal(cap()), { state: ROUND_CAP_CLEAN_FALLBACK, roundCapCleanEligible: true }],
  ["normal ready state is not round-cap clean eligible", reviewed({ copilotReviewRoundCount: 2 }), cap(), { state: READY_TO_REREQUEST_REVIEW, roundCapCleanEligible: false }],

  // A review-body finding with zero inline threads is unresolved feedback too.
  ["body-only finding is unresolved feedback", bodyFinding(), undefined, { state: UNRESOLVED_FEEDBACK_PRESENT, sameHeadCleanConverged: false }],
  ["body-only finding at the cap is a hard stop", bodyFinding({ copilotReviewRoundCount: 5 }), cap(2), { state: ROUND_CAP_REACHED }],
  ["no body finding at the cap stays the clean fallback", bodyFinding({ copilotReviewRoundCount: 5, copilotBodyFeedbackUnresolved: false }), cap(2), { state: ROUND_CAP_CLEAN_FALLBACK }],
  ["no body finding converges", bodyFinding({ copilotBodyFeedbackUnresolved: false }), undefined, { state: READY_TO_REREQUEST_REVIEW, autoRerequestEligible: false, sameHeadCleanConverged: true }],

  ["two unobservable requests report copilot_unavailable", unobservable(), cap(3), { state: COPILOT_UNAVAILABLE, copilotUnavailableReason: "request_not_observable" }],
  ["a request that becomes observable waits", unobservable({ copilotReviewRequestStatus: "requested" }), cap(3), { state: WAITING_FOR_COPILOT_REVIEW, copilotUnavailableReason: null }],
  ["an observed review is a normal round", unobservable({ copilotReviewPresent: true, copilotReviewOnCurrentHead: true, copilotReviewRoundCount: 1 }), cap(3), { state: READY_TO_REREQUEST_REVIEW }],
  ["a dropped request in round 2+ reports copilot_unavailable", unobservable({ copilotReviewPresent: true, copilotReviewOnCurrentHead: false, copilotReviewRoundCount: 1 }), cap(3), { state: COPILOT_UNAVAILABLE }],
  ["an unjudged earlier-head body finding blocks copilot_unavailable", unobservable({ copilotPriorHeadBodyFeedbackUnresolved: true }), cap(3), {}, { notState: COPILOT_UNAVAILABLE }],
  ["unresolved threads win over copilot_unavailable", unobservable({ unresolvedThreadCount: 2 }), cap(3), { state: UNRESOLVED_FEEDBACK_PRESENT }],
  ["an unresolved body finding wins over copilot_unavailable", unobservable({ copilotBodyFeedbackUnresolved: true }), cap(3), { state: UNRESOLVED_FEEDBACK_PRESENT }],
]) {
  test(`interpretLoopState: ${name}`, () => {
    const result = interpretLoopState(snapshot, config);
    assert.deepEqual(pick(result, expected), expected);
    for (const state of checks.includes ?? []) assert.ok(result.allowedTransitions.includes(state), state);
    for (const state of checks.excludes ?? []) assert.ok(!result.allowedTransitions.includes(state), state);
    if (checks.action) assert.match(result.nextAction, checks.action);
    if (checks.notState) assert.notEqual(result.state, checks.notState);
  });
}

test("interpretLoopState always returns state, allowedTransitions array, and non-empty nextAction", () => {
  const snapshots = [
    {},
    { prExists: true, prNumber: 1 },
    { prExists: true, prNumber: 1, prDraft: true },
    { prExists: true, prNumber: 1, copilotReviewRequestStatus: "requested" },
    { prExists: true, prNumber: 1, unresolvedThreadCount: 2 },
    { prExists: true, prNumber: 1, prMerged: true },
  ];

  for (const snapshot of snapshots) {
    const result = interpretLoopState(snapshot);
    assert.ok(typeof result.state === "string" && result.state.length > 0, "state must be non-empty string");
    assert.ok(Array.isArray(result.allowedTransitions), "allowedTransitions must be array");
    assert.ok(typeof result.nextAction === "string" && result.nextAction.length > 0, "nextAction must be non-empty string");
  }
});

test("interpretLoopState allowedTransitions array is a fresh copy each call", () => {
  const result1 = interpretLoopState({ prExists: true, prNumber: 1 });
  const result2 = interpretLoopState({ prExists: true, prNumber: 1 });
  result1.allowedTransitions.push("mutated");
  assert.notDeepEqual(result1.allowedTransitions, result2.allowedTransitions);
});

// ---------------------------------------------------------------------------
// Request confirmation
// ---------------------------------------------------------------------------

for (const [name, facts, expected] of [
  ["preserves review presence for a fresh request", { copilotReviewPresent: false, copilotReviewOnCurrentHead: false }, { copilotReviewRequestStatus: "requested", copilotReviewOnCurrentHead: false, copilotReviewPresent: false }],
  ["clears current-head convergence without inventing a review", { copilotReviewPresent: true, copilotReviewOnCurrentHead: true }, { copilotReviewRequestStatus: "requested", copilotReviewOnCurrentHead: false, copilotReviewPresent: true }],
]) {
  test(`applyConfirmedReviewRequest ${name}`, () => {
    const result = applyConfirmedReviewRequest(pr({ ...facts, copilotReviewRequestStatus: "none" }), "requested");
    assert.deepEqual(pick(result, expected), expected);
  });
}

test("applyConfirmedReviewRequest maps copilot_unavailable to request status none with copilotRequestNotObservable", () => {
  const result = applyConfirmedReviewRequest(pr({
    copilotReviewPresent: false,
    copilotReviewOnCurrentHead: false,
    copilotReviewRequestStatus: "none",
    unresolvedThreadCount: 0,
  }), "copilot_unavailable");

  assert.equal(result.copilotReviewRequestStatus, "none");
  assert.equal(result.copilotRequestNotObservable, true);
  assert.equal(interpretLoopState(result).state, "copilot_unavailable");
  assert.equal(toSharedRequestStatus("copilot_unavailable"), "none");
});

test("toSharedRequestStatus keeps shared enum members and collapses non-shared request outcomes to none", () => {
  for (const shared of ["requested", "already-requested", "unavailable", "none", "failed"]) {
    assert.equal(toSharedRequestStatus(shared), shared);
  }
  for (const nonShared of [
    "suppressed_post_convergence",
    "round_cap_reached",
    "no_changes_since_last_review",
    "suppressed_same_head_clean",
    "suppressed_draft",
    "blocked_by_copilot_comment",
    undefined,
  ]) {
    assert.equal(toSharedRequestStatus(nonShared), "none");
  }
});

test("a suppressed_post_convergence request routes to the round-cap converged/proceed disposition, never a Copilot wait", () => {
  // At the cap, the suppression means "no fresh request was placed; the prior converged review stands".
  const snapshot = applyConfirmedReviewRequest(reviewed({ copilotReviewOnCurrentHead: true }), "suppressed_post_convergence");

  // Non-shared status collapses to "none": nothing leaks into the shared contract.
  assert.equal(snapshot.copilotReviewRequestStatus, "none");

  const interpretation = interpretLoopState(snapshot, cap(2));
  assert.equal(interpretation.state, ROUND_CAP_CLEAN_FALLBACK);

  const summary = summarizeLoopInterpretation(interpretation, cap(2));
  assert.equal(summary.loopDisposition, DISPOSITION.DONE);
  assert.equal(summary.terminal, true);
});

// ---------------------------------------------------------------------------
// summarizeLoopInterpretation takes a snapshot or an interpretation
// ---------------------------------------------------------------------------

const interpretation = (state, nextAction, roundCapCleanEligible) => ({
  state,
  allowedTransitions: [],
  nextAction,
  autoRerequestEligible: false,
  sameHeadCleanConverged: false,
  roundCapCleanEligible,
});

for (const [name, input, config, loopDisposition, terminal] of [
  ["pending requested review", pr({ copilotReviewRequestStatus: "requested", unresolvedThreadCount: 0, ciStatus: "success" }), undefined, DISPOSITION.PENDING, false],
  ["unresolved feedback", pr({ copilotReviewPresent: true, unresolvedThreadCount: 1, actionableThreadCount: 1, ciStatus: "success" }), undefined, DISPOSITION.UNRESOLVED_FEEDBACK, false],
  ["same-head clean convergence", pr({ copilotReviewRequestStatus: "none", copilotReviewPresent: true, copilotReviewOnCurrentHead: true, unresolvedThreadCount: 0, actionableThreadCount: 0, ciStatus: "success" }), undefined, DISPOSITION.CLEAN_CONVERGED, true],
  ["blocked state", pr({ copilotReviewPresent: true, unresolvedThreadCount: 0, ciStatus: "failure" }), undefined, DISPOSITION.BLOCKED, true],
  ["low-signal convergence", reviewed({ actionableThreadCount: 1 }), lowSignal(), DISPOSITION.DONE, true],
  ["round_cap_reached", interpretation(ROUND_CAP_REACHED, "Stop", false), undefined, DISPOSITION.BLOCKED, true],
  ["round_cap_clean_fallback", interpretation(ROUND_CAP_CLEAN_FALLBACK, "Continue to pre_approval_gate", true), undefined, DISPOSITION.DONE, true],
  ["copilot_unavailable", unobservable(), cap(3), DISPOSITION.DONE, true],
  ["body-only finding", bodyFinding(), undefined, DISPOSITION.UNRESOLVED_FEEDBACK, false],
  ["converged without a body finding", bodyFinding({ copilotBodyFeedbackUnresolved: false }), undefined, DISPOSITION.CLEAN_CONVERGED, true],
]) {
  test(`summarizeLoopInterpretation: ${name}`, () => {
    assert.deepEqual(summarizeLoopInterpretation(input, config), { loopDisposition, terminal });
  });
}

// ---------------------------------------------------------------------------
// isCopilotRoundCapReached: the one shared cap predicate (handoff and coordination)
// ---------------------------------------------------------------------------

for (const [rounds, maxCopilotRounds, expected] of [[2, 2, true], [3, 2, true], [1, 2, false], [5, null, false], [5, 0, false], [5, undefined, false]]) {
  test(`isCopilotRoundCapReached(${rounds} rounds, cap ${maxCopilotRounds}) is ${expected}`, () => {
    assert.equal(isCopilotRoundCapReached({ copilotReviewRoundCount: rounds, maxCopilotRounds }), expected);
  });
}

// ---------------------------------------------------------------------------
// buildSnapshotFromPrFacts: currentHeadSha threading
// ---------------------------------------------------------------------------

for (const [name, prData, expected] of [
  ["headRefOid", { headRefOid: "abc123", number: 17, state: "OPEN", isDraft: false }, "abc123"],
  ["a missing headRefOid", { number: 17, state: "OPEN" }, null],
  ["a blank headRefOid", { headRefOid: "   ", number: 17, state: "OPEN" }, null],
]) {
  test(`buildSnapshotFromPrFacts currentHeadSha from ${name}`, () => {
    assert.equal(buildSnapshotFromPrFacts({ prData, prNumber: 17 }).currentHeadSha, expected);
  });
}

// ---------------------------------------------------------------------------
// Copilot error review on the current head (ADR 0114)
// ---------------------------------------------------------------------------

const ERROR_HEAD = "e".repeat(40);
const errorBody = () => readFileSync(new URL("./fixtures/copilot-overview/review-error.md", import.meta.url), "utf8");
const review = (id, submittedAt, extra = {}) => ({ id, author: { login: "copilot-pull-request-reviewer" }, state: "COMMENTED", body: errorBody(), commit: { oid: ERROR_HEAD }, submittedAt, ...extra });
const openPr = (reviews) => ({ number: 17, state: "OPEN", headRefOid: ERROR_HEAD, reviews });
const errorReviewSnapshot = (errorCount, extraReviews = []) => {
  const reviews = Array.from({ length: errorCount }, (_, i) => review(`R_err${i}`, `2026-09-27T20:2${i}:00Z`)).concat(extraReviews);
  const summary = summarizeCopilotReviews(reviews, { headSha: ERROR_HEAD });
  return buildSnapshotFromPrFacts({
    prData: openPr(reviews),
    prNumber: 17,
    copilotReviewPresent: summary.copilotReviewPresent,
    copilotReviewOnCurrentHead: summary.hasSubmittedReviewOnCurrentHead,
    copilotReviewRoundCount: summary.completedCopilotReviewRounds,
    ciStatus: "success",
  });
};

test("one current-head Copilot error review allows one same-head re-request", () => {
  const snapshot = errorReviewSnapshot(1);
  assert.equal(snapshot.copilotErrorReviewCountOnCurrentHead, 1);
  const result = interpretLoopState(snapshot, cap(3));
  assert.equal(result.state, READY_TO_REREQUEST_REVIEW);
  assert.equal(result.sameHeadCleanConverged, false);
  assert.equal(result.autoRerequestEligible, true);
});

test("two current-head Copilot error reviews block for an operator decision", () => {
  const result = interpretLoopState(errorReviewSnapshot(2), cap(3));
  assert.equal(result.state, BLOCKED_NEEDS_USER_DECISION);
  assert.equal(result.sameHeadCleanConverged, false);
});

test("two current-head error reviews plus one real clean current-head review converge", () => {
  const cleanReview = review("R_clean", "2026-09-27T20:30:00Z", { body: "### 🟢 Approval recommended\n\nNo issues found." });
  const snapshot = { ...errorReviewSnapshot(2, [cleanReview]), copilotReviewRequestStatus: "none" };
  assert.equal(snapshot.copilotErrorReviewCountOnCurrentHead, 2);
  const result = interpretLoopState(snapshot, cap(3));
  assert.notEqual(result.state, BLOCKED_NEEDS_USER_DECISION);
  assert.equal(result.sameHeadCleanConverged, true);
});

test("two current-head error reviews with an outstanding request wait for Copilot", () => {
  const snapshot = { ...errorReviewSnapshot(2), copilotReviewRequestStatus: "requested" };
  assert.equal(interpretLoopState(snapshot, cap(3)).state, WAITING_FOR_COPILOT_REVIEW);
});

test("error reviews on an earlier head or from a non-Copilot author do not count", () => {
  const oldHead = { commit: { oid: "f".repeat(40) } };
  const reviews = [
    review("R_old0", "2026-09-27T20:20:00Z", oldHead),
    review("R_old1", "2026-09-27T20:21:00Z", oldHead),
    review("R_human", "2026-09-27T20:22:00Z", { author: { login: "someone" } }),
  ];
  const snapshot = buildSnapshotFromPrFacts({ prData: openPr(reviews), prNumber: 17, ciStatus: "success" });
  assert.equal(snapshot.copilotErrorReviewCountOnCurrentHead, 0);
  assert.notEqual(interpretLoopState(snapshot, cap(3)).state, BLOCKED_NEEDS_USER_DECISION);
});

test("a REST-shaped current-head error review counts once", () => {
  const reviews = [{ id: 1, user: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", body: errorBody(), commit_id: ERROR_HEAD, submitted_at: "2026-09-27T20:20:00Z" }];
  const snapshot = buildSnapshotFromPrFacts({ prData: openPr(reviews), prNumber: 17 });
  assert.equal(snapshot.copilotErrorReviewCountOnCurrentHead, 1);
});

test("an error review before the draft-gate reset does not count toward the block", () => {
  const reviews = [review("R_pre", "2026-09-27T20:00:00Z"), review("R_post", "2026-09-27T21:00:00Z")];
  const summary = summarizeCopilotReviews(reviews, { headSha: ERROR_HEAD, draftGateResetAtMs: Date.parse("2026-09-27T20:30:00Z") });
  assert.equal(summary.errorReviewCountOnCurrentHead, 1);
  const snapshot = buildSnapshotFromPrFacts({
    prData: openPr(reviews),
    prNumber: 17,
    copilotReviewPresent: summary.copilotReviewPresent,
    copilotReviewRoundCount: summary.completedCopilotReviewRounds,
    copilotErrorReviewCountOnCurrentHead: summary.errorReviewCountOnCurrentHead,
    ciStatus: "success",
  });
  assert.equal(snapshot.copilotErrorReviewCountOnCurrentHead, 1);
  assert.equal(interpretLoopState(snapshot, cap(3)).state, READY_TO_REREQUEST_REVIEW);
});
